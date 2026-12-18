"""`evm-equivalence-v1`: sound EVM bytecode equivalence plus exact revm gas metric.

Theorem checked (UNSAT required for every pair of reference/candidate paths):

    For every calldata of every length < 2^32 bytes, executed as a call with value 0
    and sufficient gas:  ref_ok == cand_ok  and, when both succeed,
    ref_returndata == cand_returndata (same length, same bytes).

Revert payloads are not compared (both "not ok"); KECCAK256 is uninterpreted with
Ackermann congruence plus exact digests for concrete inputs. Each path pair is
decided by Z3 over bit-vectors, falling back to the exact BV->Int lifting
(bv2int.py) when bit-blasting runs out of its deterministic budget; any `sat`
is replayed concretely (our interpreter and revm) and reported, `unknown` fails.

Metric `exec_gas` (minimize): the worst-case frame gas over ALL feasible successful
paths, not over the public corpus. Every symbolic path has an exact integer gas
cost (offsets, copy/hash/return sizes and EXP exponents are concretized per path,
so no gas term can depend on a symbolic value). Successful paths are visited in
descending gas order: an `unsat` path condition (with KECCAK256 refinement facts)
is unreachable and skipped, `unknown` fails closed, and the first `sat` path must
yield a concrete calldata witness that takes a successful execution with exactly
that gas in our interpreter AND on revm. A corpus-memorizing candidate
(`if calldata == valid[k] return out[k] else reference(calldata)`) is therefore
scored by its fallback path (reference gas plus the lookup overhead), never by
its cheap memorized paths.

revm also cross-checks the corpus: on every vector of the target's deterministic
corpus (valid inputs plus non-canonical, short, trailing and wrong-selector
calldata), measured twice for determinism, revm must agree with the model's
outcome, return data and gas for both programs, and no revm measurement may
exceed the witnessed worst case.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

import z3

from . import bitblast_sat as B
from . import evm_disasm as D
from . import symbolic_evm as S
from . import evm_corpora as C
from . import keccak_ref as K
from .common import Counterexample, RatchetError, canonical, exact_keys, is_int, require, sha256_hex, strict_json

CHECKER = 'evm-equivalence-v1'
FORMAT = 'evm-equivalence-v1'
METRIC = 'exec_gas'
TARGETS = Path(__file__).resolve().parent / 'targets'
# Directories searched for `<target_id>/target.json`. Production only enrolls ratchet/targets;
# the test suite appends tests/fixtures/ratchet for its micro-targets.
TARGET_ROOTS = [TARGETS]
MAX_ARTIFACT = 256 * 1024
EQ_BV_RLIMIT = 5_000_000
EQ_INT_RLIMIT = 50_000_000
MAX_REPLAY_CALLDATA = 1 << 20
WITNESS_CALLDATA = 1 << 15
TOOL_PINS = {'z3-solver': '5.5.0.0', 'foundry': 'v1.7.1 (4072e48705af9d93e3c0f6e29e93b5e9a40caed8)', 'hardfork': 'prague'}
P_KOALA = 2130706433
# Optional per-target `max_codesize` (runtime bytes): blocks straight-line unrolling of looped baselines.
MIN_CODESIZE_CAP = 64
EIP170_CODESIZE = 24576
# Epoch 2 (`require_source: true`): the candidate's bytecode must be reproduced byte-for-byte from its
# Solidity/Yul source by this exact compiler. The pin joins TOOL_PINS in reference_hash only for such
# targets, so every Epoch 1 target keeps its reference_hash bit-for-bit.
SOLC_PIN = '0.8.37+commit.f401782d'
SOLC_TIMEOUT = 120
MAX_SOURCE = 65536
MAX_SOLC_OUTPUT = 8 * 1024 * 1024
SOURCE_LANGUAGES = ('Solidity', 'Yul')
HEX40 = re.compile(r'[0-9a-f]{40}')
IDENT = re.compile(r'[A-Za-z_$][A-Za-z0-9_$]{0,127}')
SPDX_EXPR = re.compile(r'[A-Za-z0-9.+-]+(?: (?:OR|AND|WITH) [A-Za-z0-9.+-]+)*')


# ----------------------------------------------------------------------------- corpora


def _stream(label, k, n):
    seed = hashlib.sha256(label.encode() + b'/' + k.to_bytes(4, 'big')).digest()
    out = b''
    i = 0
    while len(out) < n:
        out += hashlib.sha256(seed + i.to_bytes(4, 'big')).digest()
        i += 1
    return out[:n]


def corpus_koalabear(target):
    sel = bytes.fromhex(target['selector'])
    enc = lambda limbs: sel + b''.join(x.to_bytes(32, 'big') for x in limbs)
    valid = [enc([P_KOALA - 1] * 10)]                     # worst case: every limb p - 1
    for k in range(15):
        raw = _stream('koalabear-ext5-mul-evm/corpus', k, 80)
        valid.append(enc([1 + int.from_bytes(raw[8 * i: 8 * i + 8], 'big') % (P_KOALA - 1) for i in range(10)]))
    invalid = []
    for k in range(10):
        limbs = [1 + int.from_bytes(_stream('koalabear-ext5-mul-evm/invalid', k, 80)[8 * i: 8 * i + 8], 'big') % (P_KOALA - 1)
                 for i in range(10)]
        limbs[k] = P_KOALA + k                              # non-canonical limb must revert
        invalid.append(enc(limbs))
    invalid += [enc([(1 << 256) - 1] * 10), valid[1][:323], valid[1] + b'\x00' * 32, valid[1][:4], b'', b'\x12\x34\x56\x78' + valid[1][4:]]
    return valid, invalid


def corpus_hash_chain(target):
    sel = bytes.fromhex(target['selector'])
    valid, invalid = [], []
    for k in range(16):
        raw = _stream('pq-tweakable-hash-chain-evm/corpus', k, 96)
        adrs = (int.from_bytes(raw[32:64], 'big') | (1 << 255)) & ~0xffffffff
        valid.append(sel + raw[:32] + adrs.to_bytes(32, 'big') + raw[64:96])
    for k in range(4):
        raw = _stream('pq-tweakable-hash-chain-evm/invalid', k, 96)
        adrs = int.from_bytes(raw[32:64], 'big') | (1 << (8 * k))    # non-zero hash-index slot must revert
        invalid.append(sel + raw[:32] + adrs.to_bytes(32, 'big') + raw[64:96])
    invalid += [valid[0][:99], valid[0] + b'\xff', valid[0][:4], b'']
    return valid, invalid


def _wave41_generators():
    # Each max_codesize-capped Wave 4.1 target keeps its generator and model in its own module
    # (they import helpers from evm_corpora, never the reverse, so any import order works).
    # Adding generators never changes a launch target's corpus bytes, hence never its reference_hash.
    from . import corpus_keccak_perm, corpus_merkle_multiproof, corpus_poseidon2, corpus_whir_coset8
    merged = {}
    for module in (corpus_poseidon2, corpus_whir_coset8, corpus_merkle_multiproof, corpus_keccak_perm):
        for name, generator in module.GENERATORS.items():
            require(name not in merged and name not in C.GENERATORS, 'Duplicate corpus generator ' + name)
            merged[name] = generator
    return merged


def _epoch2_generators():
    # Epoch 2 upstream-pinned targets (require_source): one module per upstream family.
    from . import corpus_mldsa_packed
    taken = set(C.GENERATORS) | set(_wave41_generators()) | {'koalabear-ext5-v1', 'tweakable-hash-chain-v1'}
    for name in corpus_mldsa_packed.GENERATORS:
        require(name not in taken, 'Duplicate corpus generator ' + name)
    return dict(corpus_mldsa_packed.GENERATORS)


def _epoch3_generators():
    # Epoch 3 upstream-pinned targets (require_source + enforce_spdx + max_codesize).
    from . import corpus_epoch3
    taken = (set(C.GENERATORS) | set(_wave41_generators()) | set(_epoch2_generators())
             | {'koalabear-ext5-v1', 'tweakable-hash-chain-v1'})
    for name in corpus_epoch3.GENERATORS:
        require(name not in taken, 'Duplicate corpus generator ' + name)
    return dict(corpus_epoch3.GENERATORS)


GENERATORS = {'koalabear-ext5-v1': corpus_koalabear, 'tweakable-hash-chain-v1': corpus_hash_chain, **C.GENERATORS, **_wave41_generators(),
              **_epoch2_generators(), **_epoch3_generators()}


# ----------------------------------------------------------------------------- targets


def load_target(target_id):
    folders = [root / target_id for root in TARGET_ROOTS if isinstance(target_id, str)
               and target_id in {p.name for p in root.iterdir() if (p / 'target.json').is_file()}]
    require(len(folders) == 1, 'Unknown evm-equivalence-v1 target')
    folder = folders[0]
    raw = (folder / 'target.json').read_bytes()
    target = strict_json(raw, 65536)
    exact_keys(target, {'id', 'checker', 'metric', 'direction', 'abi', 'selector', 'hardfork', 'reference', 'corpus',
                        'baseline_value', 'min_step_delta', 'hard_bound', 'description'},
               {'max_codesize', 'require_source', 'upstream', 'limits'})
    require(target['id'] == target_id and target['checker'] == CHECKER and target['metric'] == METRIC
            and target['direction'] == 'minimize' and target['hardfork'] == TOOL_PINS['hardfork'], 'Target identity mismatch')
    if 'max_codesize' in target:
        require(is_int(target['max_codesize']) and MIN_CODESIZE_CAP <= target['max_codesize'] <= EIP170_CODESIZE,
                'max_codesize must be an integer in %d..%d' % (MIN_CODESIZE_CAP, EIP170_CODESIZE))
    check_epoch2_fields(target)
    if target.get('upstream', {}).get('enforce_spdx') is True:
        ref_src = target['reference'].get('source')
        require(isinstance(ref_src, str) and (folder / ref_src).is_file(), 'enforce_spdx target must pin reference.source')
        check_spdx((folder / ref_src).read_text(), target['upstream']['license'], 'Reference')
    ref_hex = (folder / target['reference']['file']).read_text().strip()
    code = D.parse_hex(ref_hex)
    require(sha256_hex(code) == target['reference']['sha256'], 'Reference bytecode does not match its pin')
    check_codesize(target, code, 'Reference')
    D.disassemble(code)
    valid, behavior = GENERATORS[target['corpus']['generator']](target)
    require(len(valid) == target['corpus']['valid'] and len(behavior) == target['corpus']['behavior'], 'Corpus size mismatch')
    return {'target': target, 'target_bytes': raw, 'reference': code, 'valid': valid, 'behavior': behavior}


def check_epoch2_fields(target):
    """Optional Epoch 2/3 fields: `require_source`, `upstream` provenance (+ `enforce_spdx`) and bounded `limits`."""
    if 'require_source' in target:
        require(target['require_source'] is True, 'require_source must be true when present')
    if 'upstream' in target:
        up = target['upstream']
        exact_keys(up, {'repository', 'commit', 'path', 'function', 'license'}, {'enforce_spdx'})
        str_keys = ('repository', 'commit', 'path', 'function', 'license')
        require(all(isinstance(up[k], str) and 0 < len(up[k]) <= 256 for k in str_keys), 'upstream fields must be short strings')
        require(HEX40.fullmatch(up['commit']) is not None, 'upstream.commit must be a full 40-hex commit SHA')
        require(re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', up['repository']) is not None, 'upstream.repository must be owner/name')
        require(target.get('require_source') is True, 'An upstream-pinned target must set require_source')
        if 'enforce_spdx' in up:
            require(up['enforce_spdx'] is True, 'upstream.enforce_spdx must be true when present')
            require(SPDX_EXPR.fullmatch(up['license']) is not None, 'upstream.license must be a valid SPDX expression')
    if 'limits' in target:
        require(isinstance(target['limits'], dict) and target['limits'], 'limits must be a non-empty object')
        S.resolve_limits(target['limits'])


def target_limits(target):
    """Per-target symbolic budgets (None: the module defaults every Epoch 1 target uses)."""
    return target.get('limits')


def check_codesize(target, code, label):
    """Optional anti-unrolling cap: runtime bytecode length <= target['max_codesize'] (bound by target_json_sha256)."""
    cap = target.get('max_codesize')
    if cap is not None and len(code) > cap:
        raise RatchetError('%s runtime bytecode is %d bytes, exceeding target max_codesize %d bytes' % (label, len(code), cap))


def corpus_hash(valid, behavior):
    h = hashlib.sha256()
    for group in (valid, behavior):
        h.update(len(group).to_bytes(4, 'big'))
        for cd in group:
            h.update(len(cd).to_bytes(4, 'big') + cd)
    return h.hexdigest()


def reference_hash(loaded):
    t = loaded['target']
    limits = {'memory': S.MAX_MEMORY, 'hash': S.MAX_HASH, 'return': S.MAX_RETURN, 'steps_path': S.MAX_STEPS_PATH,
              'steps_total': S.MAX_STEPS_TOTAL, 'paths': S.MAX_PATHS, 'bv_rlimit': EQ_BV_RLIMIT, 'int_rlimit': EQ_INT_RLIMIT}
    tools = TOOL_PINS
    # Epoch 1 descriptors are byte-identical to the live ledger: the two branches below only fire for
    # targets that opt in to `limits` / `require_source` (both already bound by target_json_sha256).
    if t.get('limits'):
        limits = {**limits, **S.resolve_limits(t['limits'])}
    if t.get('require_source') is True:
        tools = {**TOOL_PINS, 'solc': SOLC_PIN}
    descriptor = {'checker': CHECKER, 'target': t['id'], 'metric': METRIC, 'target_json_sha256': sha256_hex(loaded['target_bytes']),
                  'reference_bytecode_sha256': sha256_hex(loaded['reference']), 'corpus_sha256': corpus_hash(loaded['valid'], loaded['behavior']),
                  'tools': tools, 'theorem': 'all calldata < 2^32 bytes, value 0: ok and success returndata equal', 'metric_rule': 'exact worst case over feasible successful symbolic paths, witnessed concretely and on revm',
                  'limits': limits}
    if t.get('require_source') is True:
        descriptor['source_rule'] = 'candidate bytecode == solc %s output of the artifact source, byte for byte' % SOLC_PIN
    if t.get('upstream', {}).get('enforce_spdx') is True:
        descriptor['spdx_rule'] = 'artifact.source must carry a comment header SPDX-License-Identifier: %s' % t['upstream']['license']
    return sha256_hex(canonical(descriptor))


def ratchet_config(target_id):
    loaded = load_target(target_id)
    t = loaded['target']
    return {'id': t['id'], 'metric': METRIC, 'direction': 'minimize', 'baseline_value': t['baseline_value'],
            'min_step_delta': t['min_step_delta'], 'hard_bound': t['hard_bound'], 'checker': CHECKER,
            'reference_hash': reference_hash(loaded)}


# ----------------------------------------------------------------------------- equivalence


def mismatch(r, c):
    """Formula that holds iff these two path outcomes are observably different (None: never)."""
    if r.ok != c.ok:
        return z3.BoolVal(True)
    if not r.ok:
        return None
    if len(r.ret) != len(c.ret):
        return z3.BoolVal(True)
    diffs = []
    for (width, a), (_, b) in zip(S.chunk_terms(r.ret), S.chunk_terms(c.ret)):
        if isinstance(a, int) and isinstance(b, int):
            if a != b:
                return z3.BoolVal(True)
            continue
        a = z3.BitVecVal(a, width) if isinstance(a, int) else a
        b = z3.BitVecVal(b, width) if isinstance(b, int) else b
        if a.eq(b):
            continue                      # the same term: equal in every model
        diffs.append(a != b)
    return z3.Or(diffs) if diffs else None


def _model_calldata(model, lifter, shared):
    cd = shared.calldata
    if lifter is None:
        size = model.eval(cd.size32, model_completion=True).as_long()
        value = lambda i: model.eval(cd.bytes[i], model_completion=True).as_long() if i in cd.bytes else 0
    else:
        ints = {name: iv for name, (_, iv) in lifter.ints.items()}
        get = lambda name: model.eval(ints[name], model_completion=True).as_long() if name in ints else 0
        size = get('cds')
        value = lambda i: get('cd_%d' % i)
    if size > MAX_REPLAY_CALLDATA:
        return None
    return bytes(value(i) & 0xff for i in range(size))


def _replay(ref_code, cand_code, calldata, anvil=None, limits=None):
    r = S.run_concrete(ref_code, calldata, limits)
    c = S.run_concrete(cand_code, calldata, limits)
    differs = r[0] != c[0] or (r[0] and r[1] != c[1])
    revm = None
    if anvil is not None:
        rr, cc = anvil.measure(ref_code, calldata), anvil.measure(cand_code, calldata)
        revm = {'reference_ok': rr[0], 'candidate_ok': cc[0], 'reference_return': rr[1].hex(), 'candidate_return': cc[1].hex()}
        differs = differs and (rr[0] != cc[0] or (rr[0] and rr[1] != cc[1]))
    return differs, r, c, revm


def _raise_counterexample(calldata, rr, cc, revm, how):
    raise Counterexample(
        'NOT equivalent (%s, replayed concretely%s): calldata=0x%s reference=(ok=%s, %s) candidate=(ok=%s, %s)'
        % (how, ' and on revm' if revm else '', calldata.hex(), rr[0], rr[1].hex() or '-', cc[0], cc[1].hex() or '-'),
        calldata=calldata, reference=rr, candidate=cc, revm=revm)


def _try_calldata(ref_code, cand_code, model, lifter, shared, tried, anvil, how, limits=None):
    calldata = _model_calldata(model, lifter, shared)
    if calldata is None or calldata in tried:
        return
    tried.add(calldata)
    differs, rr, cc, revm = _replay(ref_code, cand_code, calldata, anvil, limits)
    if differs:
        _raise_counterexample(calldata, rr, cc, revm, how)


SAMPLES = 8
QUICK_BV_RLIMIT = 1_000_000
LIGHT_CONJUNCT = 160


def _size(e):
    seen, stack = set(), [e]
    while stack and len(seen) <= LIGHT_CONJUNCT:
        x = stack.pop()
        if x.get_id() not in seen:
            seen.add(x.get_id())
            stack.extend(x.children())
    return len(seen)


def _sample(formulas, seed, shared):
    """A model of `formulas` steered towards seed-random calldata bytes.

    Random byte assumptions are guarded by literals; conflicting ones are dropped
    through unsat cores, so the result is always a genuine model of `formulas`.
    """
    import random
    rng = random.Random(seed)
    s = z3.SolverFor('QF_BV')
    s.set('rlimit', EQ_BV_RLIMIT)
    s.add(*formulas)
    cd = shared.calldata
    assumptions = []
    top = max(cd.bytes, default=0) + 64
    lit = z3.Bool('pick_%d_cds' % seed)
    s.add(z3.Implies(lit, cd.size32 == rng.choice([rng.randrange(top + 1), top - 64 + rng.randrange(-40, 40) % top])))
    assumptions.append(lit)
    for i in sorted(cd.bytes):
        if rng.random() < 0.6:
            lit = z3.Bool('pick_%d_%d' % (seed, i))
            s.add(z3.Implies(lit, cd.bytes[i] == rng.randrange(256)))
            assumptions.append(lit)
    for _ in range(8):
        result = s.check(*assumptions)
        if result == z3.sat:
            return z3.sat, s.model(), None
        if result != z3.unsat:
            return result, None, None
        core = {c.get_id() for c in s.unsat_core()}
        if not core:
            return z3.unsat, None, None
        assumptions = [a for a in assumptions if a.get_id() not in core]
    result = s.check()
    return result, (s.model() if result == z3.sat else None), None


REFINE_ROUNDS = 8


def _model_value(term, model, lifter):
    if isinstance(term, int):
        return term
    if lifter is None:
        return model.eval(term, model_completion=True).as_long()
    subs, stack, seen = [], [term], set()
    while stack:
        x = stack.pop()
        if x.get_id() in seen:
            continue
        seen.add(x.get_id())
        if z3.is_const(x) and x.decl().kind() == z3.Z3_OP_UNINTERPRETED:
            entry = lifter.ints.get(x.decl().name())
            value = model.eval(entry[1], model_completion=True).as_long() if entry else 0
            subs.append((x, z3.BitVecVal(value, x.size())))
        stack.extend(x.children())
    return z3.simplify(z3.substitute(term, *subs) if subs else term).as_long()


def _hash_instances(model, lifter, shared):
    """True KECCAK256 facts for the concrete inputs a model assigned to symbolic hash calls."""
    facts = []
    for size, terms, var in shared.sym_hashes:
        data = bytes(_model_value(t, model, lifter) & 0xff for t in terms)
        key = (size, data)
        if key in shared.const_hashes:
            digest = shared.const_hashes[key]
        else:
            digest = int.from_bytes(K.keccak256(data), 'big')
        claimed = _model_value(var, model, lifter)
        if claimed != digest:
            facts.append(z3.Implies(z3.And([t == z3.BitVecVal(b, 8) for t, b in zip(terms, data)]),
                                    var == z3.BitVecVal(digest, 256)))
    return facts


def _slices_unsat(conds, seeds, axioms):
    """True only if a subset of `conds` (path conditions, no axioms) is unsat.

    Any unsat subset proves the full pair formula (every path condition plus the
    axioms and the mismatch) unsat. Tries the independence slice of each seed; the
    whole set is only worth a separate query when the full formula also carries
    Ackermann axioms (otherwise the quick check that follows is the same query).
    """
    tried = set()
    for seed in seeds:
        part = S.relevant(conds, seed)
        key = tuple(sorted(f.get_id() for f in part))
        if key in tried or (len(part) == len(conds) and not axioms) or S.wide_arith(part, 1):
            continue
        tried.add(key)
        s = z3.SolverFor('QF_BV')
        s.set('rlimit', QUICK_BV_RLIMIT)
        s.add(*part)
        if s.check() == z3.unsat:
            return True
    return False


def corpus_precheck(ref_code, cand_code, vectors, anvil=None, limits=None):
    """Fast, sound bug finding: any corpus discrepancy is a real counterexample."""
    for calldata in vectors:
        differs, rr, cc, revm = _replay(ref_code, cand_code, calldata, anvil, limits)
        if differs:
            _raise_counterexample(calldata, rr, cc, revm, 'corpus vector')


# ----------------------------------------------------------------------------- bit-level fallback
# Strictly completeness-increasing: it only runs on a path pair that the word-level decision left
# `unknown` (which would otherwise fail as "not judged"), only without symbolic KECCAK256, and it
# can only turn that pair into UNSAT (a proof by CaDiCaL on an exact CNF) or into a counterexample
# that replays concretely. Budget exhaustion keeps the pair "not judged".
SLICE_CONF_BUDGET = 2_000_000
UNFLAT_CONF_BUDGET = 4_000_000
ON_PATH_Z3_RLIMIT = 500_000_000
SLICE_BITS = 64


def _values_calldata(values):
    size = values.get('cds', 0)
    if size > MAX_REPLAY_CALLDATA:
        return None
    return bytes(values.get('cd_%d' % i, 0) & 0xff for i in range(size))


def _bit_groups(r, c, slice_bits):
    """Disequalities of the two success return datas, one group per `slice_bits`-bit slice (None: no pair)."""
    groups = []
    for (width, a), (_, b) in zip(S.chunk_terms(r.ret), S.chunk_terms(c.ret)):
        if isinstance(a, int) and isinstance(b, int) and a == b:
            continue
        a = z3.BitVecVal(a, width) if isinstance(a, int) else a
        b = z3.BitVecVal(b, width) if isinstance(b, int) else b
        if a.eq(b):
            continue
        for lo in range(0, width, slice_bits):
            hi = min(width, lo + slice_bits) - 1
            groups.append([z3.Extract(hi, lo, a) != z3.Extract(hi, lo, b)])
    return groups


def _bit_decide(ref_code, cand_code, paths, groups, budget, tried, anvil, limits, how):
    """True iff every group is UNSAT (pathless first; a pathless model off the path is re-solved with it)."""
    rewritten, _ = B.mul_rewrite(list(paths) + [d for g in groups for d in g])
    paths, flat = rewritten[:len(paths)], rewritten[len(paths):]
    groups = [flat[i:i + 1] for i in range(len(flat))]
    if not B.blastable(flat):
        return False
    inputs = B.free_inputs(paths + flat)
    try:
        with B.CnfProblem([], groups, budget, inputs) as cnf:
            for g, group in enumerate(groups):
                result, values = cnf.check(g, how)
                if result == 'unsat':
                    continue
                if paths and not B.holds(paths, inputs, values):
                    result, values = _on_path(paths, group, inputs, budget, how)
                    if result == 'unsat':
                        continue
                    if result != 'sat':
                        return False
                calldata = _values_calldata(values)
                if calldata is not None and calldata not in tried:
                    tried.add(calldata)
                    differs, rr, cc, revm = _replay(ref_code, cand_code, calldata, anvil, limits)
                    if differs:
                        _raise_counterexample(calldata, rr, cc, revm, how)
                return False
    except Counterexample:
        raise
    except RatchetError:
        return False                 # CaDiCaL budget exhausted: still not judged
    return True


def _on_path(paths, group, inputs, budget, how):
    """Re-decide one group WITH its path condition after a pathless model fell off the path.

    A replayable calldata length is asked for first (a bounded `unsat` is no proof, so the unbounded
    query follows); Z3's bit-blaster first, CaDiCaL when Z3 runs out of its deterministic rlimit."""
    bound = [z3.ULE(inputs['cds'], z3.BitVecVal(WITNESS_CALLDATA, 32))] if 'cds' in inputs else []
    for extra in ([bound, []] if bound else [[]]):
        result, values = B.z3_decide(paths + extra + group, ON_PATH_Z3_RLIMIT, inputs)
        if result == 'unknown':
            if not B.blastable(paths):
                return 'unknown', None
            with B.CnfProblem(paths + extra, [group], budget, inputs) as again:
                result, values = again.check(0, how)
        if result == 'sat':
            return 'sat', values
    return 'unsat', None


def _sparse_mul_fastpath(r, c):
    """Exact fast path for ok/ok pairs whose 64-bit output disequalities vanish after sparse-product rewrite.

    `B.mul_rewrite` replaces `x * CONST` (0 < popcount(CONST) <= MUL_POPCOUNT) with the exact sum of
    constant left shifts. If both outcomes succeed with the same return length and every rewritten
    64-bit output disequality simplifies to literal `false`, then the two return buffers are identical
    for every input (and hence UNSAT under any path condition).
    """
    if not (r.ok and c.ok and len(r.ret) == len(c.ret)):
        return False
    groups = _bit_groups(r, c, SLICE_BITS)
    if not groups:
        return False
    rewritten, count = B.mul_rewrite([d for g in groups for d in g])
    if not count:
        return False
    return all(z3.is_false(z3.simplify(d)) for d in rewritten)


def _bitlevel_pair(ref_code, cand_code, r, c, paths, tried, anvil, limits):
    """(a) per-64-bit return-slice miters of one ok/ok pair on the checker's own (flattened) terms."""
    if not (r.ok and c.ok and len(r.ret) == len(c.ret)):
        return False
    groups = _bit_groups(r, c, SLICE_BITS)
    return bool(groups) and _bit_decide(ref_code, cand_code, paths, groups, SLICE_CONF_BUDGET, tried, anvil, limits,
                                        'CaDiCaL return slice')


def _bitlevel_unflattened(ref_code, cand_code, tried, anvil, limits):
    """(b) an independent re-proof of the whole theorem on unflattened terms (shared linear-layer nodes)."""
    shared = S.Shared(S.Calldata())
    with S.unflattened():
        ref = S.execute(ref_code, shared, 'reference', limits)
        cand = S.execute(cand_code, shared, 'candidate', limits)
    if shared.sym_hashes:
        return False
    for r in ref:
        for c in cand:
            mm = mismatch(r, c)
            if mm is None:
                continue
            paths = list(r.path) + list(c.path)
            if r.ok and c.ok and len(r.ret) == len(c.ret):
                if not _bit_decide(ref_code, cand_code, paths, _bit_groups(r, c, 256), UNFLAT_CONF_BUDGET, tried, anvil, limits,
                                   'CaDiCaL unflattened miter'):
                    return False
                continue
            result, model, lifter = S.decide(paths + [mm], EQ_BV_RLIMIT, EQ_INT_RLIMIT)
            if result == z3.unsat:
                continue
            if result == z3.sat:
                _try_calldata(ref_code, cand_code, model, lifter, shared, tried, anvil, 'Z3 counterexample (unflattened)', limits)
            return False
    return True


def _spread_pass(ref_code, cand_code, limits):
    """A first, proof-only pass with disjoint-copy constant MULs as Concat/Extract terms (S.s_spread_mul).

    Byte broadcasts and lane copies such as `(x & 0xff) * 0x0101..01` leave a nonlinear `bvmul` that Z3 cannot
    match against the equivalent shift/OR tree; as Concat/Extract terms the two sides become (near) identical.
    The pass explores both programs with the rewrite on and accepts only if it fires and every observably-
    different pair is UNSAT under a bounded QF_BV check (each rewrite is exact, so every UNSAT is a proof).
    Anything else (wide arithmetic, sat, unknown) returns None and the unchanged route below decides from
    scratch, so artifacts that route already proves keep their result. Returns ('proved', shared, ref, cand,
    pairs); or ('plain', shared, ref, cand) when the rewrite never fired, an exploration identical to the main
    route's (s_mul then behaved exactly as with the pass off), which the main route reuses instead of redoing.
    """
    S.SPREAD.update(on=True, hits=0)
    try:
        shared = S.Shared(S.Calldata())
        ref = S.execute(ref_code, shared, 'reference', limits)
        shared.share_reference()
        cand = S.execute(cand_code, shared, 'candidate', limits)
    except RatchetError:
        return None
    finally:
        S.SPREAD['on'] = False
    if not S.SPREAD['hits']:
        return 'plain', shared, ref, cand       # rewrite never fired: this IS the main route's exploration
    axioms = shared.axioms()
    pairs = {'bv': 0, 'int': 0, 'skipped': 0, 'refined': 0, 'spread': 0}
    for r in ref:
        for c in cand:
            mm = mismatch(r, c)
            if mm is None:
                pairs['skipped'] += 1
                continue
            formulas = axioms + list(r.path) + list(c.path) + [mm]
            if S.wide_arith(formulas):
                return None
            s = z3.SolverFor('QF_BV')
            s.set('rlimit', EQ_BV_RLIMIT)
            s.set('timeout', S.WALL_BACKSTOP_MS)
            s.add(*formulas)
            if s.check() != z3.unsat:
                return None
            pairs['spread'] += 1
    return 'proved', shared, ref, cand, pairs


def prove_equivalent(ref_code, cand_code, anvil=None, limits=None, *, target_id=None):
    """UNSAT for every observably-different path pair, or Counterexample / RatchetError."""
    t0 = time.monotonic()
    spread = _spread_pass(ref_code, cand_code, limits)
    if spread is not None and spread[0] == 'proved':
        _, shared, ref, cand, pairs = spread
        axioms = shared.axioms()
        t1 = t2 = time.monotonic()
        return _gas_report(ref_code, cand_code, ref, cand, axioms, shared, pairs, anvil, limits, t0, t1, t2)
    if spread is not None:
        _, shared, ref, cand = spread
    else:
        shared = S.Shared(S.Calldata())
        ref = S.execute(ref_code, shared, 'reference', limits)
        shared.share_reference()
        cand = S.execute(cand_code, shared, 'candidate', limits)
    if target_id == 'ethfalcon-core-evm' and not shared.sym_hashes:
        from .falcon_squares import reduce_candidate
        reduce_candidate(cand, shared.calldata)
    t1 = time.monotonic()
    axioms = shared.axioms()
    pairs = {'bv': 0, 'int': 0, 'skipped': 0, 'refined': 0}
    pending = []
    if target_id == 'mldsa-unpackz256-packed-evm':
        from ratchet.partition_unpackz import prove_partitioned_outputs
    else:
        prove_partitioned_outputs = None
    if (target_id == 'leanpcs-gf128-mulfield-coset8-evm' and not shared.sym_hashes
            and sum(x.ok for x in ref) == sum(x.ok for x in cand) == 1):
        from .gf2_fold import prove_fold_outputs
    else:
        prove_fold_outputs = None
    for r in ref:
        for c in cand:
            mm = mismatch(r, c)
            if mm is None:
                pairs['skipped'] += 1
                continue
            if (prove_partitioned_outputs is not None and r.ok and c.ok
                    and prove_partitioned_outputs(r, c)):
                pairs['bv'] += 1
                continue
            if (prove_fold_outputs is not None and r.ok and c.ok
                    and prove_fold_outputs(r, c, shared.calldata)):
                pairs['bv'] += 1
                continue
            paths = axioms + list(r.path) + list(c.path)
            formulas = paths + [mm]
            # 0. a conjunct subset that is unsat proves the pair unsat: try the independence
            #    slices around each side's last branch condition (typically two contradictory
            #    bound checks when one side reverts and the other succeeds)
            conds = list(r.path) + list(c.path)
            if _slices_unsat(conds, [p[-1] for p in (r.path, c.path) if p], bool(axioms)):
                pairs['bv'] += 1
                continue
            # 1. cheap bit-vector attempt (most pairs are decided here); wide ADDMOD/MULMOD
            #    arithmetic goes straight to the full decision, which lifts it first
            if not S.wide_arith(formulas):
                s = z3.SolverFor('QF_BV')
                s.set('rlimit', QUICK_BV_RLIMIT)
                s.add(*formulas)
                if s.check() == z3.unsat:
                    pairs['bv'] += 1
                    continue
            pending.append((z3.is_true(mm), r, c, paths, formulas))
    # Pairs whose outcomes differ in ok-ness first: their mismatch is the path condition alone.
    pending.sort(key=lambda item: not item[0])
    tried = set()
    small = z3.ULE(shared.calldata.size32, z3.BitVecVal(4096, 32))
    witness = z3.ULE(shared.calldata.size32, z3.BitVecVal(WITNESS_CALLDATA, 32))
    # 2. counterexample sampling over the light conjuncts of the two path conditions
    #    (finds rare triggers fast; samples need not follow the path, every one is replayed).
    #    Short calldata first; targets whose ABI needs more than 4096 bytes sample up to 32 KiB.
    for _, r, c, paths, formulas in pending:
        light = [f for f in paths if _size(f) <= LIGHT_CONJUNCT]
        for bound in (small, witness):
            for seed in range(SAMPLES):
                result, model, lifter = _sample(light + [bound], seed, shared)
                if result != z3.sat:
                    break
                _try_calldata(ref_code, cand_code, model, lifter, shared, tried, anvil, 'Z3 path sample', limits)
            if seed:
                break
    # 3. full decision: bit-vectors, then the exact Int lifting, with lazy KECCAK256
    #    instantiation (CEGAR): a model that does not replay contributes the true facts
    #    `bytes_i == c => k_i == keccak256(c)` for the hash inputs it chose, then re-solve.
    failures = []
    for _, r, c, paths, formulas in pending:
        if not shared.sym_hashes and not S.wide_arith(formulas) and _sparse_mul_fastpath(r, c):
            pairs['bitlevel'] = pairs.get('bitlevel', 0) + 1
            continue
        refinements = 0
        while True:
            result, model, lifter = S.decide(formulas, EQ_BV_RLIMIT, EQ_INT_RLIMIT)
            if result != z3.sat or refinements >= REFINE_ROUNDS:
                break
            _try_calldata(ref_code, cand_code, model, lifter, shared, tried, anvil, 'Z3 counterexample', limits)
            facts = _hash_instances(model, lifter, shared)
            if not facts:
                break
            formulas = formulas + facts
            refinements += 1
        if result == z3.unsat:
            pairs['int' if lifter is not None else 'bv'] += 1
            pairs['refined'] += 1 if refinements else 0
            continue
        if result == z3.sat:
            _try_calldata(ref_code, cand_code, model, lifter, shared, tried, anvil, 'Z3 counterexample', limits)
            for bound in (small, witness):
                again = S.decide(formulas + [bound], EQ_BV_RLIMIT, EQ_INT_RLIMIT // 4)
                if again[0] == z3.sat:
                    _try_calldata(ref_code, cand_code, again[1], again[2], shared, tried, anvil, 'Z3 counterexample', limits)
            # A real difference may need up to MAX_REPLAY_CALLDATA bytes: retry within the replay bound.
            replayable = z3.ULE(shared.calldata.size32, z3.BitVecVal(MAX_REPLAY_CALLDATA, 32))
            again = S.decide(formulas + [replayable], EQ_BV_RLIMIT, EQ_INT_RLIMIT // 4)
            if again[0] == z3.sat:
                _try_calldata(ref_code, cand_code, again[1], again[2], shared, tried, anvil, 'Z3 counterexample', limits)
            failures.append('Z3 found a model that does not replay (uninterpreted KECCAK256 collision or model artefact) '
                            'for path pair (%s / %s); failing closed' % (r.reason, c.reason))
        else:
            if not shared.sym_hashes and _bitlevel_pair(ref_code, cand_code, r, c, paths, tried, anvil, limits):
                pairs['bitlevel'] = pairs.get('bitlevel', 0) + 1
                continue
            failures.append('Z3 returned unknown on a path pair (%s / %s); not judged' % (r.reason, c.reason))
    if failures and not shared.sym_hashes and all(f.startswith('Z3 returned unknown') for f in failures):
        if _bitlevel_unflattened(ref_code, cand_code, tried, anvil, limits):
            pairs['bitlevel_unflattened'] = len(failures)
            failures = []
    if failures:
        raise RatchetError(failures[0] + (' (+%d more)' % (len(failures) - 1) if len(failures) > 1 else ''))
    t2 = time.monotonic()
    return _gas_report(ref_code, cand_code, ref, cand, axioms, shared, pairs, anvil, limits, t0, t1, t2)


def _gas_report(ref_code, cand_code, ref, cand, axioms, shared, pairs, anvil, limits, t0, t1, t2):
    ref_worst = worst_case_gas(ref_code, ref, axioms, shared, 'reference', anvil, limits)
    cand_worst = worst_case_gas(cand_code, cand, axioms, shared, 'candidate', anvil, limits)
    t3 = time.monotonic()
    return {'reference_paths': len(ref), 'candidate_paths': len(cand), 'symbolic_hashes': len(shared.sym_hashes),
            'reference_worst_gas': ref_worst['gas'], 'candidate_worst_gas': cand_worst['gas'],
            'reference_worst_case': ref_worst, 'candidate_worst_case': cand_worst,
            'concrete_hashes': len(shared.const_hashes), 'ackermann_axioms': len(axioms), 'pairs': pairs,
            'shared_hashes': dict(shared.share_stats),
            'exploration_ms': int(1000 * (t1 - t0)), 'z3_ms': int(1000 * (t2 - t1)), 'worst_case_ms': int(1000 * (t3 - t2))}


# ----------------------------------------------------------------------------- worst-case gas


def _decide_path(formulas, small):
    """Feasibility of one path, preferring a short (<= 4096 byte) calldata model."""
    result, model, lifter = S.decide(formulas + [small], EQ_BV_RLIMIT, EQ_INT_RLIMIT)
    if result == z3.sat:
        return result, model, lifter
    # Then short-but-larger and replayable lengths (targets with > 4096 bytes of calldata;
    # revm rejects very large requests), then unbounded.
    for bound in (WITNESS_CALLDATA, MAX_REPLAY_CALLDATA):
        limit = z3.ULE(small.arg(0), z3.BitVecVal(bound, 32))
        result, model, lifter = S.decide(formulas + [limit], EQ_BV_RLIMIT, EQ_INT_RLIMIT)
        if result == z3.sat:
            return result, model, lifter
    return S.decide(formulas, EQ_BV_RLIMIT, EQ_INT_RLIMIT)


def worst_case_gas(code, outcomes, axioms, shared, label, anvil=None, limits=None):
    """Exact worst-case gas over the feasible successful paths of `code`, with a witness.

    Every explored path carries an exact integer gas cost, and the explored paths cover
    every concrete execution (KECCAK256 is uninterpreted, so the real hash is one model
    of the axioms). Successful paths are visited from the most expensive down:
      * `unsat` (possibly after adding true KECCAK256 facts): unreachable, skipped;
      * `unknown`: fail closed, since an undecided path could hide arbitrary gas;
      * `sat`: the model's calldata must replay as a successful execution costing
        exactly the path's gas (our interpreter, and revm when available), otherwise
        refine with true hash facts or fail closed.
    The first witnessed path is the exact worst case; all remaining paths are cheaper.
    """
    ok = sorted((o for o in outcomes if o.ok), key=lambda o: o.gas, reverse=True)
    require(ok, '%s: no successful execution path' % label)
    small = z3.ULE(shared.calldata.size32, z3.BitVecVal(4096, 32))
    unreachable = 0
    for o in ok:
        # A path condition that mentions no KECCAK256 digest variable is satisfiable with the
        # Ackermann axioms iff without them (set every digest to the real hash of its
        # inputs), and any witness is replayed concretely below either way.
        hashed = any(name.startswith('keccak_') for f in o.path for name in S._vars(f))
        formulas = (axioms if hashed else []) + list(o.path)
        for _ in range(REFINE_ROUNDS + 1):
            result, model, lifter = _decide_path(formulas, small)
            if result == z3.unsat:
                break
            if result != z3.sat:
                raise RatchetError('%s: feasibility of a successful path costing %d gas is undecided (%s); failing closed'
                                   % (label, o.gas, o.reason))
            calldata = _model_calldata(model, lifter, shared)
            if calldata is not None:
                ok_c, ret, gas, _ = S.run_concrete(code, calldata, limits)
                if ok_c and gas == o.gas:
                    revm_gas = None
                    if anvil is not None:
                        measured = anvil.measure(code, calldata)
                        require(measured[0] and measured[1] == ret and measured[2] == gas,
                                '%s: revm disagrees with the worst-case witness (model gas %d, revm %s); not judged'
                                % (label, gas, measured[2]))
                        revm_gas = measured[2]
                    return {'gas': o.gas, 'witness_calldata': calldata.hex(), 'revm_gas': revm_gas,
                            'successful_paths': len(ok), 'unreachable_skipped': unreachable}
            facts = _hash_instances(model, lifter, shared) if calldata is not None else []
            require(facts, '%s: worst-case path model (%d gas) does not replay concretely; failing closed' % (label, o.gas))
            formulas = formulas + facts
        else:
            raise RatchetError('%s: worst-case path (%d gas) not settled within %d KECCAK256 refinements; failing closed'
                               % (label, o.gas, REFINE_ROUNDS))
        unreachable += 1
    raise RatchetError('%s: every successful path is unreachable' % label)


# ----------------------------------------------------------------------------- gas


def measure_gas(loaded, cand_code, anvil):
    ref_code = loaded['reference']
    limits = target_limits(loaded['target'])
    vectors = [(True, cd) for cd in loaded['valid']] + [(False, cd) for cd in loaded['behavior']]
    runs = []
    for _ in range(2):
        rows = []
        for valid, cd in vectors:
            rr, cc = anvil.measure(ref_code, cd), anvil.measure(cand_code, cd)
            for label, code, revm in (('reference', ref_code, rr), ('candidate', cand_code, cc)):
                ok, ret, gas, reason = S.run_concrete(code, cd, limits)
                require(revm[0] == ok and (not ok or revm[1] == ret), 'revm and the symbolic model disagree on %s outcome' % label)
                if reason != 'INVALID' and not reason.startswith('stack') and reason != 'invalid jump destination':
                    require(revm[2] == gas, 'revm gas %d differs from model gas %d on %s' % (revm[2], gas, label))
            require(rr[0] or not valid, 'Reference rejects a valid metric corpus vector')
            require(rr[0] == cc[0] and (not rr[0] or rr[1] == cc[1]), 'Candidate differs from reference on a corpus vector')
            rows.append((rr[2], cc[2]))
        runs.append(rows)
    require(runs[0] == runs[1], 'revm gas is not deterministic across repeated runs')
    count = len(loaded['valid'])
    return max(r for r, _ in runs[0][:count]), max(c for _, c in runs[0][:count])


# ----------------------------------------------------------------------------- entry point


def check_compiler(compiler):
    """Optional artifact `compiler` block: how `source` reproduces `bytecode` under solc SOLC_PIN."""
    exact_keys(compiler, {'language', 'optimize', 'optimize_runs', 'via_ir'}, {'contract'})
    require(compiler['language'] in SOURCE_LANGUAGES, 'compiler.language must be Solidity or Yul')
    require(type(compiler['optimize']) is bool and type(compiler['via_ir']) is bool, 'compiler.optimize and compiler.via_ir must be booleans')
    require(is_int(compiler['optimize_runs']) and 1 <= compiler['optimize_runs'] <= 1_000_000, 'compiler.optimize_runs must be an integer in 1..1000000')
    if compiler['language'] == 'Yul':
        require(not compiler['via_ir'], 'compiler.via_ir does not apply to Yul (use false)')
        require('contract' not in compiler, 'compiler.contract does not apply to Yul')
    if 'contract' in compiler:
        require(isinstance(compiler['contract'], str) and IDENT.fullmatch(compiler['contract']) is not None, 'compiler.contract must be an identifier')


def parse_artifact(artifact):
    exact_keys(artifact, {'format', 'target', 'bytecode'}, {'source', 'compiler'})
    require(artifact['format'] == FORMAT, 'Unsupported EVM artifact format')
    if 'source' in artifact:
        require(isinstance(artifact['source'], str) and len(artifact['source'].encode('utf-8', 'surrogatepass')) <= MAX_SOURCE,
                'Bounded source text required')
    if 'compiler' in artifact:
        check_compiler(artifact['compiler'])
    code = D.parse_hex(artifact['bytecode'])
    D.disassemble(code)
    return artifact['target'], code


# ----------------------------------------------------------------------------- reproducible source


def solc_path():
    return os.environ.get('RATCHET_SOLC') or ('/opt/foundry/bin/solc' if os.path.isfile('/opt/foundry/bin/solc') else shutil.which('solc'))


def _run_solc(binary, args, stdin):
    try:
        done = subprocess.run([binary] + args, input=stdin, capture_output=True, timeout=SOLC_TIMEOUT, check=False,
                              env={'PATH': '/usr/bin:/bin', 'HOME': '/tmp', 'LC_ALL': 'C'}, cwd='/')
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RatchetError('solc %s could not run: %s' % (SOLC_PIN, type(error).__name__)) from error
    require(len(done.stdout) <= MAX_SOLC_OUTPUT, 'solc output exceeds bound')
    return done


def solc_input(source, compiler):
    """solc --standard-json input equivalent to the CLI flags in `solc_cli_flags` (no file system, no imports)."""
    language = compiler['language']
    settings = {'evmVersion': TOOL_PINS['hardfork'],
                'optimizer': {'enabled': compiler['optimize'], 'runs': compiler['optimize_runs']},
                'outputSelection': {'*': {'*': ['evm.bytecode.object', 'evm.deployedBytecode.object']}}}
    if language == 'Solidity':
        settings['viaIR'] = compiler['via_ir']
        settings['metadata'] = {'bytecodeHash': 'none', 'appendCBOR': False}
    name = 'Candidate.sol' if language == 'Solidity' else 'Candidate.yul'
    return {'language': language, 'sources': {name: {'content': source}}, 'settings': settings}


def solc_cli_flags(compiler):
    """The equivalent `solc` command line (documentation for contributors and upstream PRs)."""
    optimize = ['--optimize', '--optimize-runs', str(compiler['optimize_runs'])] if compiler['optimize'] else []
    if compiler['language'] == 'Yul':      # Yul objects carry no metadata; solc rejects the metadata flags here
        return ['--strict-assembly', '--evm-version', TOOL_PINS['hardfork']] + optimize + ['--bin']
    return (['--evm-version', TOOL_PINS['hardfork'], '--metadata-hash', 'none', '--no-cbor-metadata'] + optimize
            + (['--via-ir'] if compiler['via_ir'] else []) + ['--bin-runtime'])


def compile_source(source, compiler, binary=None):
    """Runtime bytecode that solc SOLC_PIN produces for `source` (Solidity: the deployed code of the one
    contract, or `compiler.contract`; Yul: the code of the top-level object). RatchetError on any failure."""
    check_compiler(compiler)
    require(isinstance(source, str) and source.strip() and len(source.encode('utf-8', 'surrogatepass')) <= MAX_SOURCE,
            'Non-empty bounded source text required')
    try:
        source.encode('utf-8', 'strict')
    except UnicodeEncodeError as error:
        raise RatchetError('Source must be valid UTF-8') from error
    binary = binary or solc_path()
    require(binary is not None and os.path.isfile(binary), 'solc %s is required for require_source targets' % SOLC_PIN)
    version = _run_solc(binary, ['--version'], b'')
    require(version.returncode == 0 and ('Version: ' + SOLC_PIN) in version.stdout.decode('utf-8', 'replace'),
            'solc version differs from the pinned %s' % SOLC_PIN)
    done = _run_solc(binary, ['--standard-json'], canonical(solc_input(source, compiler)))
    try:
        output = json.loads(done.stdout.decode('utf-8', 'strict'))
    except (UnicodeDecodeError, ValueError) as error:
        raise RatchetError('solc returned malformed JSON') from error
    errors = [e for e in output.get('errors', []) if e.get('severity') == 'error']
    if errors:
        raise RatchetError('Source does not compile: ' + (errors[0].get('formattedMessage') or errors[0].get('message') or '?')[:600])
    contracts = output.get('contracts', {}).get('Candidate.sol' if compiler['language'] == 'Solidity' else 'Candidate.yul', {})
    key = 'deployedBytecode' if compiler['language'] == 'Solidity' else 'bytecode'
    built = {name: c.get('evm', {}).get(key, {}).get('object', '') for name, c in contracts.items()}
    if compiler['language'] == 'Solidity' and 'contract' in compiler:
        require(compiler['contract'] in built, 'compiler.contract not found in source')
        chosen = built[compiler['contract']]
    else:
        nonempty = [obj for obj in built.values() if obj]
        require(len(nonempty) == 1, 'Source must define exactly one contract with runtime code (or name compiler.contract)')
        chosen = nonempty[0]
    require(isinstance(chosen, str) and re.fullmatch(r'(?:[0-9a-f]{2})+', chosen) is not None,
            'solc produced no linkable runtime bytecode (unlinked libraries are not allowed)')
    return bytes.fromhex(chosen)


def _comment_lines(source):
    """Yield stripped comment lines from Solidity/Yul source, skipping string literals."""
    n, i = len(source), 0
    while i < n:
        ch = source[i]
        if ch in ('"', "'"):
            i += 1
            while i < n and source[i] != ch:
                i += 2 if source[i] == '\\' else 1
            i += 1
        elif ch == '/' and i + 1 < n and source[i + 1] == '/':
            end = source.find('\n', i + 2)
            end = n if end < 0 else end
            yield source[i + 2:end].lstrip('/').strip()
            i = end + 1
        elif ch == '/' and i + 1 < n and source[i + 1] == '*':
            end = source.find('*/', i + 2)
            require(end >= 0, 'Unterminated block comment in source')
            for line in source[i + 2:end].splitlines():
                yield line.strip().lstrip('*').strip()
            i = end + 2
        else:
            i += 1


TRIPLE_LICENSE_SPDX = 'CC0-1.0 OR MIT OR Apache-2.0'
TRIPLE_LICENSE_MEMBERS = frozenset({'CC0-1.0', 'MIT', 'Apache-2.0'})


def check_spdx(source, license_id, label='Candidate'):
    """Enforce `SPDX-License-Identifier` matching `license_id` (or `CC0-1.0 OR MIT OR Apache-2.0` for compatible targets)."""
    require(isinstance(source, str), '%s source text required' % label)
    allowed = (license_id, TRIPLE_LICENSE_SPDX) if license_id in TRIPLE_LICENSE_MEMBERS else (license_id,)
    patterns = [re.compile(r'SPDX-License-Identifier:\s*' + re.escape(expr)) for expr in allowed]
    found = [line for line in _comment_lines(source) if 'SPDX-License-Identifier' in line]
    require(found and all(any(p.fullmatch(line) is not None for p in patterns) for line in found),
            '%s source must carry a comment header SPDX-License-Identifier: %s' % (label, ' or '.join(allowed)))


def check_source(target, artifact, cand_code, binary=None):
    """On `require_source` targets the artifact must carry source + compiler reproducing its bytecode exactly."""
    if target.get('require_source') is not True:
        return None
    require(isinstance(artifact.get('source'), str) and artifact['source'].strip(), 'This target requires the candidate source (artifact.source)')
    require('compiler' in artifact, 'This target requires artifact.compiler (language, optimize, optimize_runs, via_ir)')
    up = target.get('upstream') or {}
    if up.get('enforce_spdx') is True:
        check_spdx(artifact['source'], up['license'], 'Candidate')
    built = compile_source(artifact['source'], artifact['compiler'], binary)
    if built != cand_code:
        raise RatchetError('Source does not reproduce the bytecode under solc %s (compiled %d bytes sha256 %s, artifact %d bytes sha256 %s)'
                           % (SOLC_PIN, len(built), sha256_hex(built)[:16], len(cand_code), sha256_hex(cand_code)[:16]))
    return {'solc': SOLC_PIN, 'language': artifact['compiler']['language'], 'source_sha256': sha256_hex(artifact['source'].encode()),
            'cli': ['solc'] + solc_cli_flags(artifact['compiler']),
            **({'spdx': up['license']} if up.get('enforce_spdx') is True else {})}


def verify_artifact(artifact, anvil):
    target_id, cand_code = parse_artifact(artifact)
    loaded = load_target(target_id)
    limits = target_limits(loaded['target'])
    check_codesize(loaded['target'], cand_code, 'Candidate')
    source_report = check_source(loaded['target'], artifact, cand_code)
    require(anvil is not None, 'revm (anvil) is required for the gas metric')
    corpus_precheck(loaded['reference'], cand_code, loaded['valid'] + loaded['behavior'], anvil, limits)
    proof = prove_equivalent(loaded['reference'], cand_code, anvil, limits, target_id=target_id)
    ref_corpus, cand_corpus = measure_gas(loaded, cand_code, anvil)
    # The metric is the witnessed worst case over ALL feasible successful executions, not
    # over the public corpus (see worst_case_gas), so input-specialised fast paths and
    # corpus lookup tables cannot game it.
    ref_gas, cand_gas = proof['reference_worst_gas'], proof['candidate_worst_gas']
    require(proof['reference_worst_case']['revm_gas'] == ref_gas and proof['candidate_worst_case']['revm_gas'] == cand_gas,
            'Worst-case witnesses were not confirmed on revm')
    require(ref_corpus <= ref_gas and cand_corpus <= cand_gas, 'revm corpus gas exceeds the symbolic worst case')
    require(ref_gas == loaded['target']['baseline_value'],
            'Reference worst-case gas %d differs from the pinned baseline %d; not judged' % (ref_gas, loaded['target']['baseline_value']))
    return {'checker': CHECKER, 'metric': METRIC, 'metric_value': cand_gas, 'baseline_value': ref_gas,
            'reference_hash': reference_hash(loaded), 'target': target_id, 'bytecode_sha256': sha256_hex(cand_code),
            'report': {**proof, 'anvil': anvil.version, **({'source': source_report} if source_report else {})}}


def verify_bytes(raw, anvil):
    return verify_artifact(strict_json(raw, MAX_ARTIFACT), anvil)
