"""Prove-and-share for KECCAK256 preimages (symbolic_evm.Shared._share).

A candidate preimage whose canonical bytes differ from every reference preimage is proven equal
to one of them on the candidate's path, window by window, and then reuses the reference digest
variable. Accepted: selects/keeps computed with SHR or MUL, branch-specialized stores, bytes fixed
by the path condition, and the cascade of hashes above them. Never merged: unequal preimages,
and a proof from one path is not reused on a path that lacks its premises.
"""
import gc
from pathlib import Path
import random
import sys
import time

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
z3 = pytest.importorskip('z3')

from ratchet import evm_miter as E, symbolic_evm as S  # noqa: E402
from ratchet.common import Counterexample, RatchetError  # noqa: E402
from ratchet.evm_asm import assemble  # noqa: E402

X, Y, W = '0x04 CALLDATALOAD', '0x24 CALLDATALOAD', '0x44 CALLDATALOAD'
BIT, DG = f'{W} 0x01 AND', f'{W} 0x03 AND'
SIB = [f'{hex(0x64 + 32 * j)} CALLDATALOAD' for j in range(6)]


def prog(body, end=0x40):
    """Size check, `body` (leaves the preimage in memory [0, end)), hash, a second hash over
    (digest, x) so every candidate also exercises the cascade, return the top digest."""
    return assemble(f'{hex(0x64 + 32 * 6)} CALLDATASIZE LT @bad JUMPI ' + body +
                    f' {hex(end)} PUSH0 KECCAK256 PUSH0 MSTORE {X} 0x20 MSTORE 0x40 PUSH0 KECCAK256'
                    ' PUSH0 MSTORE 0x20 PUSH0 RETURN bad: JUMPDEST PUSH0 PUSH0 REVERT')


# select: (left, right) = bit ? (y, x) : (x, y), the reference's mask form d = (x ^ y) & (0 - bit)
SEL_MASK = f'{BIT} PUSH0 SUB {Y} {X} XOR AND DUP1 {X} XOR PUSH0 MSTORE {Y} XOR 0x20 MSTORE'
SEL_SHR = f'{Y} {X} XOR {BIT} 0xff SHL SHR DUP1 {Y} XOR PUSH0 MSTORE {X} XOR 0x20 MSTORE'
SEL_MUL = f'{BIT} {Y} {X} XOR MUL DUP1 {X} XOR PUSH0 MSTORE {Y} XOR 0x20 MSTORE'
SEL_BRANCH = (f'{BIT} @one JUMPI {X} PUSH0 MSTORE {Y} 0x20 MSTORE @join JUMP '
              f'one: JUMPDEST {Y} PUSH0 MSTORE {X} 0x20 MSTORE join: JUMPDEST')


def keep_ref(t):
    """WOTS keep in the reference's form: y' = x ^ ((x ^ y) & (0 - ((t + 4 - dg) >> 2)))."""
    return f'{Y} {X} XOR {DG} {hex(t + 4)} SUB 0x02 SHR PUSH0 SUB AND {X} XOR PUSH0 MSTORE'


KEEP_CAND = {   # the same keep from X = dg << 8: SHR by >= 256 clears, GT gives the 0/1 flag
    0: f'{Y} {X} XOR {DG} 0x08 SHL SHR {X} XOR PUSH0 MSTORE',
    1: f'{Y} {X} XOR {DG} 0x08 SHL 0x0200 AND SHR {X} XOR PUSH0 MSTORE',
    2: f'{Y} {X} XOR {DG} 0x08 SHL 0x0300 GT MUL {X} XOR PUSH0 MSTORE',
}


def merkle_prog(select):
    # node words live on the stack; each level DUPs it (DUP depth stays fixed)
    body = ''
    for j in range(6):
        bit = f'{W} {hex(j)} SHR 0x01 AND' if j else BIT
        s = SIB[j]
        n = X if j == 0 else 'DUP1'
        if select == 'mask':
            lvl = f'{bit} PUSH0 SUB {s} {n if j == 0 else "DUP3"} XOR AND DUP1 {n if j == 0 else "DUP3"} XOR PUSH0 MSTORE {s} XOR 0x20 MSTORE'
        elif select == 'shr':
            lvl = f'{s} {n if j == 0 else "DUP2"} XOR {bit} 0xff SHL SHR DUP1 {s} XOR PUSH0 MSTORE {n if j == 0 else "DUP2"} XOR 0x20 MSTORE'
        else:
            lvl = f'{bit} {s} {n if j == 0 else "DUP3"} XOR MUL DUP1 {n if j == 0 else "DUP3"} XOR PUSH0 MSTORE {s} XOR 0x20 MSTORE'
        body += lvl + (' POP' if j else '') + (' 0x40 PUSH0 KECCAK256 ' if j < 5 else ' ')
    return prog(body)


def proof(cand, ref):
    """prove_equivalent(ref, cand) plus wall time and the reference-vs-itself digest/axiom counts
    (`sharing all` = the candidate adds no digest variable and no axiom of its own)."""
    t0 = time.monotonic()
    out = E.prove_equivalent(ref, cand)
    out['seconds'] = time.monotonic() - t0
    base = E.prove_equivalent(ref, ref)
    out['sharing_all'] = (out['symbolic_hashes'], out['ackermann_axioms']) == (base['symbolic_hashes'], base['ackermann_axioms'])
    return out


# ============================================================================ accepted forms


@pytest.mark.parametrize('form', ['shr', 'mul', 'branch'])
def test_select_forms_share_the_reference_digests(form):
    ref = prog(SEL_MASK)
    cand = prog({'shr': SEL_SHR, 'mul': SEL_MUL, 'branch': SEL_BRANCH}[form])
    out = proof(cand, ref)
    assert out['sharing_all'] and out['shared_hashes']['shared'] >= 1 and out['seconds'] < 20


@pytest.mark.parametrize('t', [0, 1, 2])
def test_wots_keep_from_a_shifted_digit_shares_the_reference_digests(t):
    out = proof(prog(KEEP_CAND[t], 0x20), prog(keep_ref(t), 0x20))
    assert out['sharing_all'] and out['shared_hashes']['shared'] == 1


@pytest.mark.parametrize('select', ['shr', 'mul'])
def test_six_level_cascade_is_proven_hash_by_hash(select):
    out = proof(merkle_prog(select), merkle_prog('mask'))
    assert out['sharing_all'] and out['symbolic_hashes'] == 7
    assert out['shared_hashes']['shared'] == 6 and out['seconds'] < 30


def test_byte_fixed_by_the_path_condition_is_shared():
    # reference hashes (x, w >> 1) for w < 4; the candidate branches on bit 1 and stores a constant
    guard = f'0x04 {W} LT ISZERO @bad JUMPI '
    ref = prog(guard + f'{X} PUSH0 MSTORE {W} 0x01 SHR 0x20 MSTORE')
    cand = prog(guard + f'{X} PUSH0 MSTORE {W} 0x02 AND @hi JUMPI PUSH0 0x20 MSTORE @join JUMP '
                        'hi: JUMPDEST 0x01 0x20 MSTORE join: JUMPDEST')
    out = proof(cand, ref)
    assert out['sharing_all'] and out['shared_hashes']['shared'] == 2


# ============================================================================ never merged


MUTANTS = {
    'shr-swapped-children': prog(f'{Y} {X} XOR {BIT} 0xff SHL SHR DUP1 {X} XOR PUSH0 MSTORE {Y} XOR 0x20 MSTORE'),
    'mul-wrong-bit': prog(f'{W} 0x01 SHR 0x01 AND {Y} {X} XOR MUL DUP1 {X} XOR PUSH0 MSTORE {Y} XOR 0x20 MSTORE'),
    'branch-inverted': prog(f'{BIT} ISZERO @one JUMPI {X} PUSH0 MSTORE {Y} 0x20 MSTORE @join JUMP '
                            f'one: JUMPDEST {Y} PUSH0 MSTORE {X} 0x20 MSTORE join: JUMPDEST'),
    'one-wrong-path': prog(f'{BIT} @one JUMPI {Y} PUSH0 MSTORE {X} 0x20 MSTORE @join JUMP '
                           f'one: JUMPDEST {Y} PUSH0 MSTORE {X} 0x20 MSTORE join: JUMPDEST'),
    'flipped-low-bit': prog(SEL_SHR + ' PUSH0 MLOAD 0x01 XOR PUSH0 MSTORE'),
}


@pytest.mark.parametrize('name', sorted(MUTANTS))
def test_unequal_select_is_a_counterexample(name):
    with pytest.raises(Counterexample):
        E.prove_equivalent(prog(SEL_MASK), MUTANTS[name])


@pytest.mark.parametrize('t,mutant', [
    (0, f'{Y} {X} XOR {DG} 0x07 SHL SHR {X} XOR PUSH0 MSTORE'),                 # dg << 7: dg = 2, 3 still shift < 256
    (1, f'{Y} {X} XOR {DG} 0x08 SHL 0x0100 AND SHR {X} XOR PUSH0 MSTORE'),      # keeps for dg in {0, 2}
    (2, f'{Y} {X} XOR {DG} 0x08 SHL 0x0200 GT MUL {X} XOR PUSH0 MSTORE'),       # off by one: dg <= 1
])
def test_off_by_one_keep_is_a_counterexample(t, mutant):
    with pytest.raises(Counterexample):
        E.prove_equivalent(prog(keep_ref(t), 0x20), prog(mutant, 0x20))


def test_a_proof_is_not_reused_on_a_path_without_its_premises():
    # Both branches hash the same bytes (y, x); only the jump side (bit = 1, explored first) is
    # right. The cached proof used `bit != 0`, which the fall-through path does not contain.
    shared = S.Shared(S.Calldata())
    S.execute(prog(SEL_MASK), shared, 'reference')
    shared.share_reference()
    S.execute(MUTANTS['one-wrong-path'], shared, 'candidate')
    assert shared.share_stats['shared'] == 1 and shared.share_stats['reused'] == 0
    with pytest.raises(Counterexample):
        E.prove_equivalent(prog(SEL_MASK), MUTANTS['one-wrong-path'])


# ============================================================================ fallback and determinism


def test_spent_budget_falls_back_to_fresh_digests(monkeypatch):
    monkeypatch.setattr(S, 'SHARE_BUDGET', 0)
    out = E.prove_equivalent(prog(SEL_MASK), prog(SEL_BRANCH))
    assert out['shared_hashes'] == {'shared': 0, 'reused': 0, 'queries': 0, 'rlimit': 0, 'rlimit_max': 0}
    assert out['symbolic_hashes'] > 2 and out['ackermann_axioms'] > 0
    with pytest.raises(Counterexample):
        E.prove_equivalent(prog(SEL_MASK), MUTANTS['branch-inverted'])


def test_tiny_obligation_rlimit_falls_back_to_fresh_digests(monkeypatch):
    monkeypatch.setattr(S, 'SHARE_RLIMIT', 1)
    out = E.prove_equivalent(prog(SEL_MASK), prog(SEL_MUL))
    assert out['shared_hashes']['shared'] == 0 and out['shared_hashes']['queries'] > 0


def test_reference_run_and_plain_shared_are_unchanged():
    # Without share_reference() (every other user of Shared) no obligation is ever posed.
    shared = S.Shared(S.Calldata())
    S.execute(prog(SEL_MASK), shared, 'reference')
    S.execute(prog(SEL_SHR), shared, 'candidate')
    assert shared.share_stats['queries'] == 0 and len(shared.sym_hashes) == 4


def test_verdict_and_statistics_are_deterministic():
    # Obligations are bounded by rlimit, never by wall time, so the same input gives the same
    # shares. (Their exact rlimit use can vary with the Z3 context's history inside one process.)
    def summary(r):
        return (r['symbolic_hashes'], r['ackermann_axioms'], r['pairs'], r['candidate_paths'],
                {k: r['shared_hashes'][k] for k in ('shared', 'reused', 'queries')})
    runs = [summary(E.prove_equivalent(merkle_prog('mask'), merkle_prog('mul'))) for _ in range(2)]
    assert runs[0] == runs[1] and runs[0][4]['shared'] == 6


def test_a_cached_match_keeps_its_key_terms_alive():
    # Over Canon's budget canon_byte returns the raw byte term, which nothing else retains. The cache
    # key holds bare AST ids, so the entry must own the terms: a freed id could name an unequal byte.
    shared = S.Shared(S.Calldata())
    shared.canon.term = lambda *a, **k: None
    x, d = z3.BitVecs('x d', 256)
    ref = shared.keccak([(x, 31)])
    shared.share_reference()
    assert shared.keccak([((x & d) + (x & ~d), 31)], share_path=[]).eq(ref)
    S._VARS.clear()              # execute() does this before it explores again
    gc.collect()
    (key, entries), = shared.share_cache.items()
    for _, _, canon in entries:
        assert key == tuple(('c', c) if isinstance(c, int) else ('s', c.get_id()) for c in canon)
    for i in range(500):
        assert not shared.keccak([(z3.BitVec('u%d' % i, 256), 31)], share_path=[]).eq(ref)


def test_snapshot_and_restore_cover_the_sharing_state():
    shared = S.Shared(S.Calldata())
    S.execute(prog(SEL_MASK), shared, 'reference')
    shared.share_reference()
    saved = shared.snapshot()
    S.execute(prog(SEL_MUL), shared, 'candidate')
    S.execute(MUTANTS['mul-wrong-bit'], shared, 'candidate')      # adds fresh digests
    first = dict(shared.share_stats)
    assert shared.share_cache and shared.share_left < S.SHARE_BUDGET and first['shared'] >= 1
    assert len(shared.sym_keys) == len(shared.sym_hashes) > len(saved[0])
    for _ in range(2):                                            # a snapshot can be restored twice
        shared.restore(saved)
        assert not shared.share_cache and shared.share_left == S.SHARE_BUDGET and not any(shared.share_stats.values())
        assert len(shared.sym_keys) == len(shared.sym_hashes) == len(shared.sym_canon) == len(saved[0])
        S.execute(prog(SEL_MUL), shared, 'candidate')
        assert shared.share_stats['shared'] >= 1


# ============================================================================ with the other passes


def two_slot(select):
    """`select` leaves (bit ? y : x, bit ? x : y); two stores at offsets that depend on the bit
    then put the words back in the fixed order (y, x). execute() explores such a program twice."""
    return prog(select + f' PUSH0 MLOAD 0x20 MLOAD {BIT} 0x05 SHL MSTORE {BIT} ISZERO 0x05 SHL MSTORE')


@pytest.mark.parametrize('select', [SEL_MASK, SEL_MUL], ids=['mask', 'mul'])
def test_sharing_works_with_a_multi_valued_offset(select):
    ref = prog(f'{Y} PUSH0 MSTORE {X} 0x20 MSTORE')
    cand = two_slot(select)
    assert _concrete_agree(ref, cand, random.Random(5))
    out = E.prove_equivalent(ref, cand)
    assert out['symbolic_hashes'] == 2 and out['shared_hashes']['shared'] >= 1
    with pytest.raises(Counterexample):          # children in the other order
        E.prove_equivalent(prog(f'{X} PUSH0 MSTORE {Y} 0x20 MSTORE'), cand)
    with pytest.raises(Counterexample):          # the select reads another bit than the stores
        E.prove_equivalent(ref, two_slot(SEL_MUL.replace(BIT, f'{W} 0x01 SHR 0x01 AND')))


def test_sharing_is_on_in_the_spread_pass():
    # No rewrite fires: the main route reuses this exploration, so it must already share.
    kind, shared, *_ = E._spread_pass(prog(SEL_MASK), prog(SEL_MUL), None)
    assert kind == 'plain' and shared.share_stats['shared'] >= 1
    # A rewrite fires: the spread pass decides alone, and the report still has the counters.
    byte = f'{X} 0xff AND'
    out = E.prove_equivalent(prog(f'{byte} DUP1 0x08 SHL OR PUSH0 MSTORE', 0x20), prog(f'{byte} 0x0101 MUL PUSH0 MSTORE', 0x20))
    assert 'spread' in out['pairs'] and set(out['shared_hashes']) == {'shared', 'reused', 'queries', 'rlimit', 'rlimit_max'}


# ============================================================================ fuzz: no unsound share


def _concrete_agree(ref, cand, rng, n=48):
    for _ in range(n):
        data = bytes.fromhex('920c83b2') + bytes(rng.randrange(256) for _ in range(0x60 + 32 * 6))
        r, c = S.run_concrete(ref, data), S.run_concrete(cand, data)
        if (r[0], r[1]) != (c[0], c[1]):
            return False
    return True


def test_fuzz_random_selects_and_keeps_never_share_unequal_preimages():
    rng = random.Random(20261210)
    shifts = [0x07, 0x08, 0x09]
    masks = ['', '0x0100 AND', '0x0200 AND', '0x0300 AND']
    flags = ['0x0100 GT', '0x0200 GT', '0x0300 GT', '0x0301 GT', '0x0400 GT']
    checked = verdicts = 0
    for _ in range(36):
        t = rng.randrange(3)
        sh = rng.choice(shifts)
        if rng.random() < 0.5:
            body = f'{Y} {X} XOR {DG} {hex(sh)} SHL {rng.choice(masks)} SHR {X} XOR PUSH0 MSTORE'
        else:
            body = f'{Y} {X} XOR {DG} {hex(sh)} SHL {rng.choice(flags)} MUL {X} XOR PUSH0 MSTORE'
        ref, cand = prog(keep_ref(t), 0x20), prog(body, 0x20)
        try:
            E.prove_equivalent(ref, cand)
        except Counterexample:
            verdicts += 1
            continue
        except RatchetError:
            continue
        checked += 1
        assert _concrete_agree(ref, cand, rng), body
    assert checked >= 3 and verdicts >= 10
