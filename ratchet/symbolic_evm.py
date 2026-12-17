"""Exact 256-bit symbolic EVM for the pure-static opcode subset of `evm-equivalence-v1`.

Semantics follow the Yellow Paper / execution-specs (Prague) for every admitted
opcode. Values are Python ints when concrete and Z3 256-bit terms otherwise.

Fail-closed rules (raise RatchetError, never a pass):
  * memory offsets, copy/return/hash sizes, calldata offsets and jump targets
    must be concrete or provably single-valued on the path, except the offset of
    MLOAD / MSTORE / MSTORE8, which may take a proven-complete set of at most
    MAX_OFFSET_CASES values (bounded_offsets) whose memory expansion is the same:
    the access becomes a per-byte If over the cases, on one path;
  * memory accesses beyond MAX_MEMORY, hashes over MAX_HASH bytes, symbolic
    exponents, and step/path budgets;
  * any internal inconsistency.

Shared symbolic inputs (one `Shared` per theorem, used by both programs):
  * calldata: symbolic length `cds` (constrained < 2^32, which covers every
    length a transaction or call can carry) and lazily created bytes; byte i
    reads as ite(i < cds, b_i, 0), exactly the EVM zero-padding rule;
  * KECCAK256: exact digests for concrete inputs; for symbolic inputs a fresh
    256-bit variable per distinct input, constrained by Ackermann congruence
    axioms (sym/sym and sym/concrete), which is sound and complete for an
    uninterpreted hash. Once `share_reference()` is called (after the reference
    run), a candidate input that is provably equal on its path to a reference
    input reuses that input's variable instead (prove-and-share, see Shared).
CALLVALUE is the constant 0 (STATICCALL semantics).
"""
import contextlib

import z3

from . import evm_disasm as D
from .bitcanon import Canon, KnownBits
from .common import RatchetError, require
from .keccak_ref import keccak256

U256 = 1 << 256
MASK = U256 - 1
SIGN = 1 << 255
CDS_BOUND = 1 << 32

MAX_MEMORY = 1 << 20
MAX_HASH = 4096
MAX_RETURN = 1 << 16
MAX_STACK = 1024
MAX_STEPS_PATH = 200_000
MAX_STEPS_TOTAL = 2_000_000
MAX_PATHS = 1024
# Most values a symbolic MLOAD / MSTORE / MSTORE8 offset may take on one path (bounded_offsets).
MAX_OFFSET_CASES = 4
# Per-target overrides (target.json `limits`, bound into that target's reference_hash) may only
# raise these budgets, never above the hard caps below. Targets without `limits` use the defaults.
LIMIT_CAPS = {'steps_path': 2_000_000, 'steps_total': 8_000_000, 'hash': 16384, 'memory': 1 << 22}
BRANCH_RLIMIT = 2_000_000
HASH_MATCH_RLIMIT = 20_000_000       # Shared.equal_on_path: one preimage equality per unmatched hash
LIFTED_RLIMIT = 20_000_000
# Verdicts are bounded by deterministic rlimits; this wall-clock backstop can only
# turn a run into `unknown` (not judged), never into a pass.
WALL_BACKSTOP_MS = 60_000
# Prove-and-share (candidate run only, see Shared._share): rlimit of one equality obligation, total
# rlimit of all obligations of one exploration of the candidate (a re-exploration starts from the
# full budget, so its result does not depend on the first), and reference preimages tried per miss.
SHARE_RLIMIT = 5_000_000
SHARE_BUDGET = 200_000_000
SHARE_TRIES = 4

STATIC_GAS = {0x00: 0, 0x01: 3, 0x02: 5, 0x03: 3, 0x04: 5, 0x05: 5, 0x06: 5, 0x07: 5, 0x08: 8, 0x09: 8, 0x0b: 5,
              0x34: 2, 0x35: 3, 0x36: 2, 0x38: 2, 0x50: 2, 0x51: 3, 0x52: 3, 0x53: 3, 0x56: 8, 0x57: 10, 0x58: 2, 0x59: 2, 0x5b: 1, 0x5f: 2,
              0xf3: 0, 0xfd: 0}
for _op in range(0x10, 0x1e):
    STATIC_GAS[_op] = 3
for _op in range(0x60, 0xa0):
    STATIC_GAS[_op] = 3


def words(n):
    return (n + 31) // 32


def mem_cost(w):
    return 3 * w + w * w // 512


def signed(x):
    return x - U256 if x & SIGN else x


# ----------------------------------------------------------------------------- concrete arithmetic


def c_sdiv(a, b):
    sa, sb = signed(a), signed(b)
    if sb == 0:
        return 0
    q = abs(sa) // abs(sb)
    return (q if (sa < 0) == (sb < 0) else -q) & MASK


def c_smod(a, b):
    sa, sb = signed(a), signed(b)
    if sb == 0:
        return 0
    r = abs(sa) % abs(sb)
    return (-r if sa < 0 else r) & MASK


def c_signextend(b, x):
    if b >= 31:
        return x
    bit = 8 * b + 7
    low = (1 << (bit + 1)) - 1
    return (x | (MASK ^ low)) if (x >> bit) & 1 else (x & low)


def c_byte(i, x):
    return 0 if i >= 32 else (x >> (8 * (31 - i))) & 0xff


def c_sar(s, v):
    sv = signed(v)
    if s >= 256:
        return MASK if sv < 0 else 0
    return (sv >> s) & MASK


CONCRETE = {
    0x01: lambda a, b: (a + b) & MASK,
    0x02: lambda a, b: (a * b) & MASK,
    0x03: lambda a, b: (a - b) & MASK,
    0x04: lambda a, b: 0 if b == 0 else a // b,
    0x05: c_sdiv,
    0x06: lambda a, b: 0 if b == 0 else a % b,
    0x07: c_smod,
    0x0b: c_signextend,
    0x10: lambda a, b: int(a < b),
    0x11: lambda a, b: int(a > b),
    0x12: lambda a, b: int(signed(a) < signed(b)),
    0x13: lambda a, b: int(signed(a) > signed(b)),
    0x14: lambda a, b: int(a == b),
    0x16: lambda a, b: a & b,
    0x17: lambda a, b: a | b,
    0x18: lambda a, b: a ^ b,
    0x1a: c_byte,
    0x1b: lambda s, v: 0 if s >= 256 else (v << s) & MASK,
    0x1c: lambda s, v: 0 if s >= 256 else v >> s,
    0x1d: c_sar,
}


# ----------------------------------------------------------------------------- symbolic arithmetic


def bv(x):
    return z3.BitVecVal(x, 256) if isinstance(x, int) else x


# bv_le2extract=False keeps `x < c` as a word-level comparison (instead of byte-level
# bit tests), so bound facts stay visible to the exact Int lifting. `unflattened()` adds
# flat=False for one block: equal meaning, but n-ary XOR/AND/OR trees keep their shape, so
# two programs built from the same sub-terms share Z3 nodes (bit-level SAT routes need this).
SIMPLIFY = {'bv_le2extract': False}


@contextlib.contextmanager
def unflattened():
    previous = dict(SIMPLIFY)
    SIMPLIFY['flat'] = False
    try:
        yield
    finally:
        SIMPLIFY.clear()
        SIMPLIFY.update(previous)


def simp(e):
    if isinstance(e, int):
        return e
    e = z3.simplify(e, **SIMPLIFY)
    return e.as_long() if z3.is_bv_value(e) else e


ONE, ZERO = z3.BitVecVal(1, 256), z3.BitVecVal(0, 256)


def flag(cond):
    return z3.If(cond, ONE, ZERO)


def s_signextend(b, x):
    def ext(k):
        bit = 8 * k + 7
        return z3.SignExt(255 - bit, z3.Extract(bit, 0, x))
    out = x
    for k in range(30, -1, -1):
        out = z3.If(b == k, ext(k), out)
    return out


SPREAD_POPCOUNT = 8
_SPREAD_KB = KnownBits()
SPREAD = {'on': False, 'hits': 0}   # set only by evm_miter._spread_pass, around its own exploration


def s_spread_mul(a, b):
    """`x * C` as the OR of `x << i` (set bits i of C) when no two shifted copies can share a one.

    Pairwise bit-disjoint addends never carry, so their sum modulo 2^256 is their bitwise OR,
    and x * C = sum(x << i) modulo 2^256 for every x. Known-zero bits of x (bitcanon.KnownBits,
    a sound over-approximation of the ones x can take) decide disjointness; otherwise None.
    """
    for c, x in ((a, b), (b, a)):
        if not z3.is_bv_value(c) or z3.is_bv_value(x):
            continue
        k = c.as_long()
        shifts = [i for i in range(256) if (k >> i) & 1]
        if not 1 < len(shifts) <= SPREAD_POPCOUNT:
            return None
        zero, _ = _SPREAD_KB(x)
        ones = MASK & ~zero
        seen = 0
        for i in shifts:
            part = (ones << i) & MASK
            if seen & part:
                return None
            seen |= part
        # Disjoint copies: output bit p is bit p - i of x for the one shift i that can place a one
        # there, else 0. Emit maximal runs of one shift as Extract(h, l, x) (zero runs as
        # constants) in one Concat, the normal form an equivalent shift/mask tree simplifies to.
        src = []
        for p in range(256):
            src.append(next((i for i in shifts if p >= i and (ones >> (p - i)) & 1), None))
        pieces, p = [], 0
        while p < 256:
            q = p
            while q + 1 < 256 and src[q + 1] == src[p]:
                q += 1
            i = src[p]
            pieces.append(z3.BitVecVal(0, q - p + 1) if i is None else z3.Extract(q - i, p - i, x))
            p = q + 1
        return pieces[0] if len(pieces) == 1 else z3.Concat(*reversed(pieces))
    return None


def s_mul(a, b):
    """Normalize the square of a word biased by a binary conditional constant (and, in the
    spread pass only, disjoint-copy products by a sparse constant, see s_spread_mul)."""
    if SPREAD['on']:
        spread = s_spread_mul(a, b)
        if spread is not None:
            SPREAD['hits'] += 1
            return spread
    if not a.eq(b) or a.decl().kind() != z3.Z3_OP_BADD or a.num_args() != 2:
        return a * b
    for x, term in (a.children(), a.children()[::-1]):
        if term.decl().kind() != z3.Z3_OP_BMUL or term.num_args() != 2:
            continue
        for coefficient, bit in (term.children(), term.children()[::-1]):
            if not z3.is_bv_value(coefficient) or not z3.is_app_of(bit, z3.Z3_OP_ITE):
                continue
            _, one, zero = bit.children()
            if not ((one.eq(ONE) and zero.eq(ZERO)) or (one.eq(ZERO) and zero.eq(ONE))):
                continue
            # With bit = 0, y and a both equal x. With bit = 1, y = -a.
            # Thus y*y = a*a even with 256-bit modular overflow.
            q = -coefficient
            y = x + bit * (q - (x + x))
            return y * y
    return a * b


SYMBOLIC = {
    0x01: lambda a, b: a + b,
    0x02: s_mul,
    0x03: lambda a, b: a - b,
    0x04: lambda a, b: z3.If(b == 0, ZERO, z3.UDiv(a, b)),
    0x05: lambda a, b: z3.If(b == 0, ZERO, a / b),          # bvsdiv truncates; -2^255 / -1 wraps to -2^255
    0x06: lambda a, b: z3.If(b == 0, ZERO, z3.URem(a, b)),
    0x07: lambda a, b: z3.If(b == 0, ZERO, z3.SRem(a, b)),   # SRem: sign of dividend (EVM SMOD), not SMod
    0x0b: lambda b, x: s_signextend(b, x),
    0x10: lambda a, b: flag(z3.ULT(a, b)),
    0x11: lambda a, b: flag(z3.UGT(a, b)),
    0x12: lambda a, b: flag(a < b),
    0x13: lambda a, b: flag(a > b),
    0x14: lambda a, b: flag(a == b),
    0x16: lambda a, b: a & b,
    0x17: lambda a, b: a | b,
    0x18: lambda a, b: a ^ b,
    0x1a: lambda i, x: z3.If(z3.ULT(i, 32), z3.LShR(x, (31 - i) * 8) & 0xff, ZERO),
    0x1b: lambda s, v: z3.If(z3.UGE(s, 256), ZERO, v << s),
    0x1c: lambda s, v: z3.If(z3.UGE(s, 256), ZERO, z3.LShR(v, s)),
    0x1d: lambda s, v: z3.If(z3.UGE(s, 256), z3.If(v < 0, z3.BitVecVal(MASK, 256), ZERO), v >> s),
}


def s_addmod(a, b, n):
    wide = z3.ZeroExt(256, a) + z3.ZeroExt(256, b)               # 257+ bits: never overflows
    return z3.If(n == 0, ZERO, z3.Extract(255, 0, z3.URem(wide, z3.ZeroExt(256, n))))


def s_mulmod(a, b, n):
    wide = z3.ZeroExt(256, a) * z3.ZeroExt(256, b)               # exact 512-bit product
    return z3.If(n == 0, ZERO, z3.Extract(255, 0, z3.URem(wide, z3.ZeroExt(256, n))))


# ----------------------------------------------------------------------------- shared inputs


class Calldata:
    def __init__(self, data=None):
        self.concrete = data is not None
        if self.concrete:
            self.data = bytes(data)
            self.size = len(self.data)
        else:
            # A 32-bit length variable zero-extended to 256 bits builds the bound
            # cds < 2^32 into the term itself (every realisable calldata length).
            self.size32 = z3.BitVec('cds', 32)
            self.size = z3.ZeroExt(224, self.size32)
            self.bytes = {}

    def var(self, i):
        if i not in self.bytes:
            self.bytes[i] = z3.BitVec('cd_%d' % i, 8)
        return self.bytes[i]

    def byte(self, i, known=0):
        """Byte i; `known` is a length the current path has proven cds >= known."""
        if self.concrete:
            return self.data[i] if i < len(self.data) else 0
        if i >= CDS_BOUND:
            return 0
        if i < known:
            return self.var(i)
        self.var(i)
        return z3.If(z3.ULT(z3.BitVecVal(i, 32), self.size32), self.bytes[i], z3.BitVecVal(0, 8))

    def assumptions(self):
        return []


class Shared:
    """Inputs and hash tables shared by the reference and candidate runs of one theorem."""

    def __init__(self, calldata):
        self.calldata = calldata
        self.sym_hashes = []      # (size, tuple(byte terms), digest var)
        self.sym_index = {}
        self.const_hashes = {}    # (size, bytes) -> digest int
        self.sym_canon = []       # canonical byte forms (ints or terms), parallel to sym_hashes
        self.sym_keys = []        # canonical keys, parallel to sym_hashes
        self.canon = Canon()
        self.canon_simp = {}
        # Prove-and-share state (off until share_reference()): reference hash indices by input
        # size, proven matches by canonical key, the remaining rlimit, and counters for the report.
        self.reference = None
        self.share_cache = {}     # key -> [(digest var, path conjuncts the proof used, canon)]
        self.share_left = SHARE_BUDGET
        self.share_stats = {'shared': 0, 'reused': 0, 'queries': 0, 'rlimit': 0, 'rlimit_max': 0}

    def share_reference(self):
        """Let later symbolic KECCAK256 calls (the candidate run) reuse a reference digest
        variable when their input provably equals that reference input on their path."""
        self.reference = {}
        for i, (size, _, _) in enumerate(self.sym_hashes):
            self.reference.setdefault(size, []).append(i)

    def snapshot(self):
        return (list(self.sym_hashes), dict(self.sym_index), dict(self.const_hashes), list(self.sym_canon),
                list(self.sym_keys), {k: list(v) for k, v in self.share_cache.items()}, self.share_left,
                dict(self.share_stats))

    def restore(self, saved):
        self.sym_hashes, self.sym_index, self.const_hashes, self.sym_canon = (list(saved[0]), dict(saved[1]),
                                                                              dict(saved[2]), list(saved[3]))
        self.sym_keys, self.share_cache = list(saved[4]), {k: list(v) for k, v in saved[5].items()}
        self.share_left, self.share_stats = saved[6], dict(saved[7])

    def canon_byte(self, entry, b):
        """An int or term equal to byte `b` (from memory `entry`) under every assignment, in a
        normal form shared by differently-built but equal bytes (bitcanon.Canon, then
        z3.simplify, a deterministic function of the AST). Over budget: `b` itself."""
        if isinstance(b, int):
            return b
        if isinstance(entry, tuple):
            c = self.canon.term(entry[0], 255 - 8 * entry[1], 248 - 8 * entry[1])
        else:
            c = self.canon.term(b)
        if c is None:
            return b
        hit = self.canon_simp.get(c.get_id())
        if hit is None:
            out = z3.simplify(c, bv_le2extract=False)
            hit = self.canon_simp[c.get_id()] = (c, out.as_long() if z3.is_bv_value(out) else out)
        return hit[1]

    def keccak(self, entries, path=None, share_path=None):
        """Digest of the memory `entries`: an int for concrete input, else a 256-bit variable. A
        preimage with no syntactic match may reuse the digest of an earlier preimage that is
        provably equal on the caller's path:
          * `share_path` (the path condition so far): prove-and-share against the reference's
            preimages, only after share_reference() (_share);
          * `path` (the same, but only from a machine that accessed memory at a multi-valued
            offset, see execute()): any earlier preimage (equal_on_path), tried second."""
        byts = [byte_term(e) for e in entries]
        if all(isinstance(b, int) for b in byts):
            data = bytes(byts)
            digest = int.from_bytes(keccak256(data), 'big')
            self.const_hashes[(len(data), data)] = digest
            return digest
        # Key by canonical bytes: equal canonical ASTs mean equal preimages in every model,
        # so they share one digest variable and need no congruence axiom.
        canon = [self.canon_byte(e, b) for e, b in zip(entries, byts)]
        if all(isinstance(c, int) for c in canon):
            data = bytes(canon)
            digest = int.from_bytes(keccak256(data), 'big')
            self.const_hashes[(len(data), data)] = digest
            return digest
        key = tuple(('c', c) if isinstance(c, int) else ('s', c.get_id()) for c in canon)
        hit = self.sym_index.get(key)
        if hit is not None:
            return hit
        if share_path is not None and self.reference is not None:
            hit = self._share(key, canon, byts, share_path)
            if hit is not None:
                return hit
        if path is not None:
            hit = self.equal_on_path(byts, path)
            if hit is not None:
                return hit
        var = z3.BitVec('keccak_%d' % len(self.sym_hashes), 256)
        terms = tuple(z3.BitVecVal(b, 8) if isinstance(b, int) else b for b in byts)
        self.sym_hashes.append((len(byts), terms, var))
        self.sym_canon.append(tuple(canon))      # also keeps the key's ASTs alive (ids stay unique)
        self.sym_keys.append(key)
        self.sym_index[key] = var
        return var

    def equal_on_path(self, byts, path):
        """The digest variable of an earlier symbolic preimage equal to `byts` on every execution
        of `path`, or None. Exact on that path: equal preimages have equal digests, and every
        query about a term built on this path conjoins the path (which only grows). The variable
        is not registered under this preimage's key, so no other path can reach it that way.
        A path model filters the earlier preimages; a survivor is proved equal byte by byte."""
        pool = [(terms, var) for size, terms, var in self.sym_hashes if size == len(byts)]
        if not pool:
            return None
        s = z3.SolverFor('QF_BV')
        s.set('rlimit', BRANCH_RLIMIT)
        s.add(*path)
        if s.check() != z3.sat:
            return None
        model = s.model()
        mine = [z3.BitVecVal(b, 8) if isinstance(b, int) else b for b in byts]
        value = lambda ts: model.eval(z3.Concat(ts) if len(ts) > 1 else ts[0], model_completion=True).as_long()
        want = value(mine)
        for terms, var in pool:
            if value(list(terms)) != want:          # differs in a model of the path: not equal on it
                continue
            if self._bytes_equal(mine, terms, path):
                return var
        return None

    @staticmethod
    def _bytes_equal(mine, terms, path):
        """True iff every differing byte pair is proved equal under `path`. One incremental QF_BV
        solver (path and byte differences bit-blasted once), one check per byte under an
        assumption literal: each check is small, where the disjunction of all can be hard."""
        diffs = [a != b for a, b in zip(mine, terms) if not a.eq(b)]
        if not diffs:
            return True
        s = z3.SolverFor('QF_BV')
        s.set('rlimit', HASH_MATCH_RLIMIT)
        s.add(*relevant(path, z3.Or(diffs)))
        marks = [z3.Bool('hash_match_%d' % i) for i in range(len(diffs))]
        s.add(*[z3.Implies(m, d) for m, d in zip(marks, diffs)])
        return all(s.check(m) == z3.unsat for m in marks)

    # Prove-and-share. A canonical miss in the candidate run is often a preimage that equals a
    # reference preimage only semantically (a select or keep computed with SHR or MUL) or only on
    # the candidate's path (a branch on a calldata bit that stores one child directly, or a byte
    # that the path condition fixes). A fresh digest variable then mismatches every later hash
    # (the KECCAK256 cascade), and the pair query must re-derive the equality through Ackermann
    # axioms at the top. Instead, prove the equality here, once, where it is small:
    #   for a reference preimage R of the same size whose constant canonical bytes agree,
    #   every 32-byte window where the canonical bytes differ must satisfy
    #   unsat(relevant(path, cand_w != R_w) + [cand_w != R_w])   (QF_BV, SHARE_RLIMIT);
    #   then the call returns R's digest variable (no new variable, no new axiom).
    # Sound: the slice is a subset of the path condition so far, which every pair query of this
    # path contains, so in every model of the query the two preimages are equal and an
    # uninterpreted hash maps them to one value; the real KECCAK256 is one such model. Otherwise
    # (sat, unknown, budget spent) the call takes a fresh variable exactly as before, so a pair
    # that was decidable stays decidable with the same verdict.
    def _share(self, key, canon, byts, path):
        on_path = None
        for var, used, _ in self.share_cache.get(key, ()):
            if on_path is None:
                on_path = {f.get_id() for f in path}
            if all(f.get_id() in on_path for f in used):    # a proof under conjuncts this path has
                self.share_stats['reused'] += 1
                return var
        ranked = []
        for i in self.reference.get(len(key), ()):
            differ = []
            for pos, (a, b) in enumerate(zip(key, self.sym_keys[i])):
                if a != b:
                    if a[0] == 'c' and b[0] == 'c':
                        break                                # two different constant bytes
                    differ.append(pos)
            else:
                ranked.append((len(differ), 0, i, differ))
        if len(ranked) > SHARE_TRIES:
            # Ties (no constant byte tells the candidates apart): prefer the reference preimage
            # whose differing bytes mention the same inputs and digests as the candidate's.
            terms = lambda ts, ps: frozenset().union(*(_vars(ts[p]) for p in ps if not isinstance(ts[p], int)))
            ranked = [(n, len(terms(byts, d) ^ terms(self.sym_hashes[i][1], d)), i, d) for n, _, i, d in ranked]
        ranked.sort()
        for _, _, i, differ in ranked[:SHARE_TRIES]:
            used = self._prove_windows(byts, self.sym_hashes[i][1], differ, path)
            if used is not None:
                var = self.sym_hashes[i][2]
                # The key holds bare AST ids, and this preimage is not added to sym_canon: keep its
                # canonical ASTs here, or Z3 could give a freed id to an unequal byte.
                self.share_cache.setdefault(key, []).append((var, used, tuple(canon)))
                self.share_stats['shared'] += 1
                return var
        return None

    def _prove_windows(self, byts, ref_terms, differ, path):
        """Path conjuncts that prove byts == ref_terms at the `differ` positions (None: no proof)."""
        windows = {}
        for pos in differ:
            windows.setdefault(pos // 32, []).append(pos)
        used, seen = [], set()
        for w in sorted(windows):
            mine = [z3.BitVecVal(byts[p], 8) if isinstance(byts[p], int) else byts[p] for p in windows[w]]
            theirs = [ref_terms[p] for p in windows[w]]
            ne = z3.simplify(z3.Concat(mine) != z3.Concat(theirs) if len(mine) > 1 else mine[0] != theirs[0], **SIMPLIFY)
            if z3.is_false(ne):
                continue
            part = relevant(path, ne)
            if z3.is_true(ne) or not self._unsat(part + [ne]):
                return None
            for f in part:
                if f.get_id() not in seen:
                    seen.add(f.get_id())
                    used.append(f)
        return used

    def _unsat(self, formulas):
        if self.share_left <= 0:
            return False
        before = _rlimit_count()
        s = z3.SolverFor('QF_BV')
        s.set('rlimit', min(SHARE_RLIMIT, self.share_left))
        s.set('timeout', WALL_BACKSTOP_MS)
        s.add(*formulas)
        result = s.check()
        stats = s.statistics()
        used = max(1, (stats.get_key_value('rlimit count') if 'rlimit count' in stats.keys() else before) - before)
        self.share_left -= used
        self.share_stats['queries'] += 1
        self.share_stats['rlimit'] += used
        self.share_stats['rlimit_max'] = max(self.share_stats['rlimit_max'], used)
        return result == z3.unsat

    @staticmethod
    def _premise(bytes_i, canon_i, other, canon_o):
        """Byte equalities of an axiom premise; pairs with identical canonical forms are valid
        and dropped; None when two canonical bytes are different constants (premise false)."""
        eqs = []
        for a, b, ca, cb in zip(bytes_i, other, canon_i, canon_o):
            if isinstance(ca, int) and isinstance(cb, int):
                if ca != cb:
                    return None
                continue
            if not isinstance(ca, int) and not isinstance(cb, int) and ca.eq(cb):
                continue
            eqs.append(a == b)
        return eqs

    def axioms(self):
        """Ackermann congruence for an uninterpreted KECCAK256 (sound and complete)."""
        out = []
        sym = self.sym_hashes
        for i in range(len(sym)):
            size_i, bytes_i, k_i = sym[i]
            canon_i = self.sym_canon[i]
            for j in range(i + 1, len(sym)):
                size_j, bytes_j, k_j = sym[j]
                if size_i == size_j:
                    eqs = self._premise(bytes_i, canon_i, bytes_j, self.sym_canon[j])
                    if eqs is not None:
                        out.append(z3.Implies(z3.And(eqs) if eqs else z3.BoolVal(True), k_i == k_j))
            for (size_c, data), digest in self.const_hashes.items():
                if size_c == size_i:
                    eqs = self._premise(bytes_i, canon_i, [z3.BitVecVal(c, 8) for c in data], data)
                    if eqs is not None:
                        out.append(z3.Implies(z3.And(eqs) if eqs else z3.BoolVal(True), k_i == z3.BitVecVal(digest, 256)))
        return out


def byte_term(entry):
    """Memory entry -> int byte or 8-bit term."""
    if isinstance(entry, tuple):
        return _extract_byte(*entry)
    return entry


def chunk_terms(entries):
    """Split return-data entries into <=32-byte chunks, each an int or a bit-vector term.

    A chunk that is exactly the 32 big-endian bytes of one stored word becomes that
    word, so comparisons stay word-level; otherwise the chunk is the Concat of its
    bytes. Equality of all chunks is equivalent to byte-wise equality.
    """
    out = []
    for start in range(0, len(entries), 32):
        part = entries[start:start + 32]
        first = part[0]
        if len(part) == 32 and isinstance(first, tuple) and first[1] == 0 and all(
                isinstance(e, tuple) and e[1] == i and e[0].eq(first[0]) for i, e in enumerate(part)):
            out.append((256, first[0]))
            continue
        terms = [byte_term(e) for e in part]
        if all(isinstance(t, int) for t in terms):
            out.append((8 * len(part), int.from_bytes(bytes(terms), 'big')))
        else:
            out.append((8 * len(part), simp(z3.Concat([z3.BitVecVal(t, 8) if isinstance(t, int) else t for t in terms])
                                            if len(terms) > 1 else (z3.BitVecVal(terms[0], 8) if isinstance(terms[0], int) else terms[0]))))
    return out


def _extract_byte(expr, k):
    e = z3.simplify(z3.Extract(255 - 8 * k, 248 - 8 * k, expr), **SIMPLIFY)
    return e.as_long() if z3.is_bv_value(e) else e


# ----------------------------------------------------------------------------- execution


class Outcome:
    __slots__ = ('path', 'ok', 'ret', 'gas', 'reason', 'steps', 'state')

    def __init__(self, path, ok, ret, gas, reason, steps, state=None):
        self.path, self.ok, self.ret, self.gas, self.reason, self.steps = path, ok, ret, gas, reason, steps
        self.state = state       # the live State when a path stopped at a cut (Machine.cut), else None


class State:
    __slots__ = ('pc', 'stack', 'mem', 'msize', 'path', 'gas', 'steps', 'cds_min', 'visits')

    def __init__(self, pc, stack, mem, msize, path, gas, steps, cds_min=0, visits=0):
        self.pc, self.stack, self.mem, self.msize, self.path, self.gas, self.steps = pc, stack, mem, msize, path, gas, steps
        self.cds_min = cds_min   # this path implies calldatasize >= cds_min
        self.visits = visits     # arrivals at Machine.cut's pc so far (after >= 1 step)

    def fork(self):
        return State(self.pc, list(self.stack), dict(self.mem), self.msize, list(self.path), self.gas, self.steps, self.cds_min,
                     self.visits)


class Halt(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


WIDE_ARITH = (z3.Z3_OP_BUREM, z3.Z3_OP_BUREM_I, z3.Z3_OP_BUDIV, z3.Z3_OP_BUDIV_I)
WIDE_LIFT_FIRST = 64


def wide_arith(formulas, threshold=WIDE_LIFT_FIRST):
    """True iff the formulas contain >= `threshold` distinct > 256-bit DIV/REM terms.

    Those are the ADDMOD/MULMOD encoding: bit-blasting many of them is hopeless while
    the exact Int lifting decides them directly (a few are still faster bit-blasted).
    This only chooses which of two exact encodings is tried first.
    """
    seen, stack, count = set(), list(formulas), 0
    while stack:
        x = stack.pop()
        key = x.get_id()
        if key in seen:
            continue
        seen.add(key)
        if z3.is_app(x) and x.decl().kind() in WIDE_ARITH and x.size() > 256:
            count += 1
            if count >= threshold:
                return True
        stack.extend(x.children())
    return False


def _lifted(formulas, int_rlimit):
    from .bv2int import lift
    lifted, lifter = lift(formulas)
    s = z3.Solver()
    s.set('rlimit', int_rlimit or LIFTED_RLIMIT)
    s.set('timeout', WALL_BACKSTOP_MS)
    s.add(*lifted)
    result = s.check()
    return result, (s.model() if result == z3.sat else None), lifter


def decide(formulas, bv_rlimit=None, int_rlimit=None):
    """sat / unsat / unknown for a conjunction, via bit-vectors and the exact Int lifting.

    Both encodings are exact, so either `unsat` is a proof. Formulas with wide
    ADDMOD/MULMOD arithmetic try the lifting first. Returns (result, model, lifter).
    """
    if wide_arith(formulas):
        result, model, lifter = _lifted(formulas, int_rlimit)
        if result != z3.unknown:
            return result, model, lifter
    s = z3.SolverFor('QF_BV')
    s.set('rlimit', bv_rlimit or BRANCH_RLIMIT)
    s.set('timeout', WALL_BACKSTOP_MS)
    s.add(*formulas)
    result = s.check()
    if result != z3.unknown or wide_arith(formulas):
        return result, (s.model() if result == z3.sat else None), None
    return _lifted(formulas, int_rlimit)


def _rlimit_count():
    """Z3's resource counter (cumulative per context, deterministic): an empty check reports it."""
    s = z3.SolverFor('QF_BV')
    s.check()
    stats = s.statistics()
    return stats.get_key_value('rlimit count') if 'rlimit count' in stats.keys() else 0


def concretize(value, path, what):
    """Return the unique concrete value of `value` on this path, or fail closed."""
    if isinstance(value, int):
        return value
    value = simp(value)
    if isinstance(value, int):
        return value
    s = z3.SolverFor('QF_BV')
    s.set('rlimit', BRANCH_RLIMIT)
    s.add(*path)
    require(s.check() == z3.sat, 'Unresolved symbolic ' + what + ' (path not decidable)')
    v = s.model().eval(value, model_completion=True).as_long()
    result, _, _ = decide(list(path) + [value != v])
    require(result == z3.unsat, 'Unresolved symbolic ' + what + ' (not provably single-valued on its path)')
    return v


def bounded_offsets(value, path, what, limit=MAX_OFFSET_CASES):
    """The values a memory offset can take on this path, as a sorted list, or fail closed.

    One value is exactly `concretize`. Otherwise values are enumerated from models of
    `path + [value not in found]` until that is unsat: unsat (from either exact encoding)
    proves the list complete, so every execution of the path uses one listed value.
    A listed value need not be reachable (KECCAK256 digests are free variables here);
    that only adds an If branch that no execution takes. More than `limit` values, an
    `unknown`, or a model from the Int lifting fails closed.
    """
    if isinstance(value, int):
        return [value]
    value = simp(value)
    if isinstance(value, int):
        return [value]
    s = z3.SolverFor('QF_BV')
    s.set('rlimit', BRANCH_RLIMIT)
    s.add(*path)
    require(s.check() == z3.sat, 'Unresolved symbolic ' + what + ' (path not decidable)')
    found = [s.model().eval(value, model_completion=True).as_long()]
    while True:
        result, model, lifter = decide(list(path) + [value != v for v in found])
        if result == z3.unsat:
            return sorted(found)
        require(result == z3.sat and lifter is None and len(found) < limit,
                'Unresolved symbolic %s (not provably one of at most %d values on its path)' % (what, limit))
        v = model.eval(value, model_completion=True).as_long()
        require(v not in found, 'Internal: offset enumeration repeated a value')
        found.append(v)


def byte8(entry):
    """Memory entry (int, (word, i) or 8-bit term) -> 8-bit term."""
    b = byte_term(entry)
    return z3.BitVecVal(b, 8) if isinstance(b, int) else b


_VARS = {}


def _vars(e):
    """Names of the uninterpreted constants of `e` (cached by AST id)."""
    key = e.get_id()
    hit = _VARS.get(key)
    if hit is not None and hit[0].eq(e):
        return hit[1]
    out, stack, seen = set(), [e], set()
    while stack:
        x = stack.pop()
        if x.get_id() in seen:
            continue
        seen.add(x.get_id())
        if z3.is_const(x) and x.decl().kind() == z3.Z3_OP_UNINTERPRETED:
            out.add(x.decl().name())
        else:
            stack.extend(x.children())
    out = frozenset(out)
    _VARS[key] = (e, out)      # keep the AST alive so its id cannot be reused
    return out


def relevant(path, cond):
    """The path conjuncts transitively sharing a variable with `cond` (independence slice).

    Dropping conjuncts only weakens the query: an `unsat` slice proves the full
    conjunction unsat, and a `sat` slice is treated as "maybe", so `feasible`
    can only over-approximate (explore more) and `implied` can only under-claim.
    Both directions are sound for path exploration.
    """
    items = [(f, _vars(f)) for f in path]
    want = set(_vars(cond))
    keep = [False] * len(items)
    changed = True
    while changed:
        changed = False
        for i, (f, vs) in enumerate(items):
            if not keep[i] and (not vs or vs & want):
                keep[i] = True
                want |= vs
                changed = True
    return [f for (f, _), k in zip(items, keep) if k]


def implied(path, cond):
    return decide(relevant(path, cond) + [z3.Not(cond)])[0] == z3.unsat


def feasible(path, cond):
    return decide(relevant(path, cond) + [cond])[0] != z3.unsat     # unknown => explore (sound over-approximation)


def resolve_limits(limits):
    """Default budgets updated with a validated per-target override (None: defaults)."""
    defaults = {'steps_path': MAX_STEPS_PATH, 'steps_total': MAX_STEPS_TOTAL, 'hash': MAX_HASH, 'memory': MAX_MEMORY}
    out = dict(defaults)
    for key, value in (limits or {}).items():
        require(key in LIMIT_CAPS, 'Unknown symbolic limit ' + repr(key))
        require(type(value) is int and defaults[key] <= value <= LIMIT_CAPS[key],
                'Symbolic limit %s must be an integer in %d..%d' % (key, defaults[key], LIMIT_CAPS[key]))
        out[key] = value
    return out


class Machine:
    def __init__(self, code, shared, label, limits=None, offset_cases=1):
        self.limits = resolve_limits(limits)
        self.max_memory, self.max_hash = self.limits['memory'], self.limits['hash']
        self.max_steps_path, self.max_steps_total = self.limits['steps_path'], self.limits['steps_total']
        self.code = bytes(code)
        self.instrs, self.jumpdests = D.disassemble(self.code)
        self.at = {pc: i for i, (pc, _, _) in enumerate(self.instrs)}
        self.shared = shared
        self.label = label
        self.total_steps = 0
        # Optional (pc, visit): a path stops, as Outcome(reason='cut', state=...), on its visit-th
        # arrival at pc after taking at least one step. None (the default) never stops early.
        self.cut = None
        # MLOAD / MSTORE / MSTORE8 executed at a multi-valued offset so far. execute() then explores
        # the program again with match_hashes: its If-selected bytes are not built like a value
        # select, so the syntactic canonical keys of later preimages miss.
        self.case_accesses = 0
        # Most values a memory offset may take (1: the single-value rule; execute() passes
        # MAX_OFFSET_CASES), and whether KECCAK256 matches preimages on the path (execute()).
        self.offset_cases = offset_cases
        self.match_hashes = False

    # memory -----------------------------------------------------------------
    def expand(self, st, offset, size):
        if size == 0:
            return
        end = offset + size
        require(end <= self.max_memory, '%s: memory access beyond %d bytes' % (self.label, self.max_memory))
        w = words(end)
        if w > st.msize:
            st.gas += mem_cost(w) - mem_cost(st.msize)
            st.msize = w

    def mload(self, st, off):
        entries = [st.mem.get(off + i, 0) for i in range(32)]
        if all(isinstance(e, int) for e in entries):
            return int.from_bytes(bytes(entries), 'big')
        first = entries[0]
        if isinstance(first, tuple) and first[1] == 0 and all(
                isinstance(e, tuple) and e[1] == i and e[0].eq(first[0]) for i, e in enumerate(entries)):
            return first[0]
        terms = [byte_term(e) for e in entries]
        return simp(z3.Concat([z3.BitVecVal(t, 8) if isinstance(t, int) else t for t in terms]))

    def mstore(self, st, off, value):
        if isinstance(value, int):
            for i, b in enumerate(value.to_bytes(32, 'big')):
                st.mem[off + i] = b
        else:
            for i in range(32):
                st.mem[off + i] = (value, i)

    def read_bytes(self, st, off, size):
        return [st.mem.get(off + i, 0) for i in range(size)]

    # bounded symbolic offsets (see bounded_offsets) -------------------------
    def offsets(self, off, path, what):
        if self.offset_cases == 1:
            return [concretize(off, path, what)]
        return bounded_offsets(off, path, what, self.offset_cases)

    def expand_cases(self, st, offsets, size, what):
        """Memory expansion of an access at one of `offsets`; gas must not depend on which."""
        after = {max(st.msize, words(off + size)) for off in offsets}
        require(len(after) == 1, '%s: symbolic %s cases expand memory differently (gas would depend on the case)'
                % (self.label, what))
        self.expand(st, offsets[-1], size)

    def mload_cases(self, st, off, offsets):
        """MLOAD at `off`, known to be one of `offsets` (sorted, complete): an If over the cases."""
        self.case_accesses += 1
        values = [self.mload(st, v) for v in offsets]
        out = bv(values[-1])                     # complete list: the last case needs no test
        for v, w in zip(offsets[-2::-1], values[-2::-1]):
            out = z3.If(bv(off) == v, bv(w), out)
        return simp(out)

    def write_cases(self, st, off, offsets, data):
        """Write the entries `data` at `off`, known to be one of `offsets`: each byte any case
        touches becomes If(off == v, data[a - v], previous) over the cases covering it."""
        self.case_accesses += 1
        offb = bv(off)
        for a in sorted({v + i for v in offsets for i in range(len(data))}):
            acc = byte8(st.mem.get(a, 0))
            for v in reversed(offsets):
                if v <= a < v + len(data):
                    acc = z3.If(offb == v, byte8(data[a - v]), acc)
            st.mem[a] = simp(acc)

    # main loop --------------------------------------------------------------
    def run(self, start=None):
        cd = self.shared.calldata
        if start is None:
            start = State(0, [], {}, 0, list(cd.assumptions()), 0, 0)
        work, outcomes = [start], []
        while work:
            st = work.pop()
            try:
                result = self.step_until_halt(st, work)
            except Halt as halt:
                result = Outcome(st.path, False, [], None, halt.reason, st.steps)
            outcomes.append(result)
            require(len(outcomes) + len(work) <= MAX_PATHS, '%s: path budget exhausted' % self.label)
        return outcomes

    def pop(self, st, n):
        if len(st.stack) < n:
            raise Halt('stack underflow')
        out = st.stack[-1:-n - 1:-1]
        del st.stack[-n:]
        return out

    def push(self, st, value):
        if len(st.stack) >= MAX_STACK:
            raise Halt('stack overflow')
        st.stack.append(value)

    def step_until_halt(self, st, work):
        code, shared = self.code, self.shared
        cut = self.cut
        while True:
            if cut is not None and st.pc == cut[0] and st.steps > 0:
                st.visits += 1
                if st.visits == cut[1]:
                    return Outcome(st.path, True, [], st.gas, 'cut', st.steps, st)
            st.steps += 1
            self.total_steps += 1
            require(st.steps <= self.max_steps_path, '%s: per-path step budget exhausted (unbounded loop?)' % self.label)
            require(self.total_steps <= self.max_steps_total, '%s: total step budget exhausted' % self.label)
            index = self.at.get(st.pc)
            if index is None:
                require(st.pc >= len(code), '%s: pc %d inside PUSH data' % (self.label, st.pc))
                return Outcome(st.path, True, [], st.gas, 'stop (end of code)', st.steps)
            pc, op, imm = self.instrs[index]
            st.gas += STATIC_GAS.get(op, 0)
            nxt = self.instrs[index + 1][0] if index + 1 < len(self.instrs) else len(code)
            if op in CONCRETE:
                a, b = self.pop(st, 2)
                if isinstance(a, int) and isinstance(b, int):
                    self.push(st, CONCRETE[op](a, b))
                else:
                    self.push(st, simp(SYMBOLIC[op](bv(a), bv(b))))
            elif op == 0x00:
                return Outcome(st.path, True, [], st.gas, 'stop', st.steps)
            elif op in (0x08, 0x09):
                a, b, n = self.pop(st, 3)
                if all(isinstance(x, int) for x in (a, b, n)):
                    self.push(st, 0 if n == 0 else ((a + b) if op == 0x08 else (a * b)) % n)
                else:
                    self.push(st, simp((s_addmod if op == 0x08 else s_mulmod)(bv(a), bv(b), bv(n))))
            elif op == 0x0a:
                base, exponent = self.pop(st, 2)
                exponent = concretize(exponent, st.path, 'EXP exponent')
                st.gas += 10 + 50 * ((exponent.bit_length() + 7) // 8)
                if isinstance(base, int):
                    self.push(st, pow(base, exponent, U256))
                else:
                    acc, sq, e = ONE, base, exponent
                    while e:
                        if e & 1:
                            acc = acc * sq
                        sq = sq * sq
                        e >>= 1
                    self.push(st, simp(acc))
            elif op == 0x15:
                (a,) = self.pop(st, 1)
                self.push(st, int(a == 0) if isinstance(a, int) else simp(flag(a == 0)))
            elif op == 0x19:
                (a,) = self.pop(st, 1)
                self.push(st, a ^ MASK if isinstance(a, int) else simp(~a))
            elif op == 0x20:
                off, size = self.pop(st, 2)
                size = concretize(size, st.path, 'KECCAK256 size')
                require(size <= self.max_hash, '%s: KECCAK256 over more than %d bytes' % (self.label, self.max_hash))
                off = concretize(off, st.path, 'KECCAK256 offset') if size else 0
                st.gas += 30 + 6 * words(size)
                self.expand(st, off, size)
                self.push(st, shared.keccak(self.read_bytes(st, off, size), st.path if self.match_hashes else None,
                                            share_path=st.path))
            elif op == 0x34:
                self.push(st, 0)
            elif op == 0x35:
                (off,) = self.pop(st, 1)
                off = concretize(off, st.path, 'CALLDATALOAD offset')
                self.push(st, self.calldata_word(st, off))
            elif op == 0x36:
                self.push(st, shared.calldata.size)
            elif op in (0x37, 0x39):
                dst, src, size = self.pop(st, 3)
                size = concretize(size, st.path, 'copy size')
                st.gas += 3 + 3 * words(size)
                if size:
                    dst = concretize(dst, st.path, 'copy destination')
                    self.expand(st, dst, size)
                    if op == 0x37 and not isinstance(simp(src), int) and implied(st.path, z3.UGE(bv(src), bv(shared.calldata.size))):
                        # Copy starting at/after the calldata end (Solidity's zeroing idiom
                        # calldatacopy(p, calldatasize(), n)): every byte is the EVM zero pad.
                        for i in range(size):
                            st.mem[dst + i] = 0
                        st.pc = nxt
                        continue
                    src = concretize(src, st.path, 'copy source')
                    known = self.known_length(st, min(src + size, CDS_BOUND - 1)) if op == 0x37 else 0
                    for i in range(size):
                        idx = src + i
                        if op == 0x37:
                            value = self.calldata_byte(idx, known)
                        else:
                            value = code[idx] if idx < len(code) else 0
                        st.mem[dst + i] = value
            elif op == 0x38:
                self.push(st, len(code))
            elif op == 0x50:
                self.pop(st, 1)
            elif op == 0x51:
                (off,) = self.pop(st, 1)
                offsets = self.offsets(off, st.path, 'MLOAD offset')
                self.expand_cases(st, offsets, 32, 'MLOAD offset')
                self.push(st, self.mload(st, offsets[0]) if len(offsets) == 1 else self.mload_cases(st, off, offsets))
            elif op == 0x52:
                off, value = self.pop(st, 2)
                offsets = self.offsets(off, st.path, 'MSTORE offset')
                self.expand_cases(st, offsets, 32, 'MSTORE offset')
                if len(offsets) == 1:
                    self.mstore(st, offsets[0], value)
                else:
                    data = list(value.to_bytes(32, 'big')) if isinstance(value, int) else [(value, i) for i in range(32)]
                    self.write_cases(st, off, offsets, data)
            elif op == 0x53:
                off, value = self.pop(st, 2)
                offsets = self.offsets(off, st.path, 'MSTORE8 offset')
                self.expand_cases(st, offsets, 1, 'MSTORE8 offset')
                low = value & 0xff if isinstance(value, int) else _extract_byte(value, 31)
                if len(offsets) == 1:
                    st.mem[offsets[0]] = low
                else:
                    self.write_cases(st, off, offsets, [low])
            elif op == 0x56:
                (dest,) = self.pop(st, 1)
                st.pc = self.jump(st, dest)
                continue
            elif op == 0x57:
                dest, cond = self.pop(st, 2)
                if isinstance(cond, int):
                    if cond:
                        st.pc = self.jump(st, dest)
                        continue
                else:
                    taken = z3.simplify(cond != 0, **SIMPLIFY)
                    can_jump, can_fall = feasible(st.path, taken), feasible(st.path, z3.Not(taken))
                    if can_jump and can_fall:
                        other = st.fork()
                        other.path.append(z3.Not(taken))
                        other.pc = nxt
                        work.append(other)
                        st.path.append(taken)
                        st.pc = self.jump(st, dest)
                        continue
                    if can_jump:
                        st.path.append(taken)
                        st.pc = self.jump(st, dest)
                        continue
                    if not can_fall:
                        raise RatchetError('%s: infeasible path reached JUMPI' % self.label)
                    st.path.append(z3.Not(taken))
            elif op == 0x58:
                self.push(st, pc)
            elif op == 0x59:
                self.push(st, 32 * st.msize)
            elif op == 0x5b:
                pass
            elif op == 0x5e:
                dst, src, size = self.pop(st, 3)
                size = concretize(size, st.path, 'MCOPY size')
                st.gas += 3 + 3 * words(size)
                if size:
                    dst = concretize(dst, st.path, 'MCOPY destination')
                    src = concretize(src, st.path, 'MCOPY source')
                    self.expand(st, max(dst, src), size)
                    chunk = self.read_bytes(st, src, size)
                    for i, value in enumerate(chunk):
                        st.mem[dst + i] = value
            elif 0x5f <= op <= 0x7f:
                self.push(st, imm)
            elif 0x80 <= op <= 0x8f:
                n = op - 0x7f
                if len(st.stack) < n:
                    raise Halt('stack underflow')
                self.push(st, st.stack[-n])
            elif 0x90 <= op <= 0x9f:
                n = op - 0x8f
                if len(st.stack) < n + 1:
                    raise Halt('stack underflow')
                st.stack[-1], st.stack[-1 - n] = st.stack[-1 - n], st.stack[-1]
            elif op in (0xf3, 0xfd):
                off, size = self.pop(st, 2)
                size = concretize(size, st.path, 'return size')
                require(size <= MAX_RETURN, '%s: return data above %d bytes' % (self.label, MAX_RETURN))
                off = concretize(off, st.path, 'return offset') if size else 0
                self.expand(st, off, size)
                data = self.read_bytes(st, off, size)    # raw memory entries; see chunk_terms()
                return Outcome(st.path, op == 0xf3, data, st.gas, 'return' if op == 0xf3 else 'revert', st.steps)
            elif op == 0xfe:
                raise Halt('INVALID')
            else:
                raise RatchetError('%s: opcode 0x%02x escaped the static gate' % (self.label, op))
            st.pc = nxt

    def jump(self, st, dest):
        dest = concretize(dest, st.path, 'jump target')
        if dest not in self.jumpdests:
            raise Halt('invalid jump destination')
        return dest

    def known_length(self, st, end):
        """Largest proven lower bound on calldatasize, trying to establish cds >= end."""
        cd = self.shared.calldata
        if cd.concrete or end <= st.cds_min or end >= CDS_BOUND:
            return st.cds_min
        if implied(st.path, z3.ULE(z3.BitVecVal(end, 32), cd.size32)):
            st.cds_min = end
        return st.cds_min

    def calldata_byte(self, idx, known):
        if idx >= U256:
            return 0
        return self.shared.calldata.byte(idx, known)

    def calldata_word(self, st, off):
        cd = self.shared.calldata
        if cd.concrete:
            return int.from_bytes(bytes(cd.byte(off + i) if off + i < U256 else 0 for i in range(32)), 'big')
        known = self.known_length(st, min(off + 32, CDS_BOUND - 1))
        parts = [self.calldata_byte(off + i, known) for i in range(32)]
        return simp(z3.Concat([z3.BitVecVal(p, 8) if isinstance(p, int) else p for p in parts]))


def execute(code, shared, label, limits=None):
    """Explore every path of `code`. Memory offsets may take up to MAX_OFFSET_CASES values; a program
    that used that is explored again from scratch, with the shared hash tables restored and
    KECCAK256 matching preimages on the path (Shared.equal_on_path) from its first instruction."""
    _VARS.clear()          # a per-run performance cache only; keep a long-lived process bounded
    saved = shared.snapshot()
    machine = Machine(code, shared, label, limits, MAX_OFFSET_CASES)
    outcomes = machine.run()
    if machine.case_accesses:
        shared.restore(saved)
        _VARS.clear()
        machine = Machine(code, shared, label, limits, MAX_OFFSET_CASES)
        machine.match_hashes = True
        outcomes = machine.run()
    return outcomes


def run_concrete(code, calldata, limits=None):
    """Concrete execution through the same interpreter; returns (ok, return_bytes, gas, reason)."""
    shared = Shared(Calldata(calldata))
    outcomes = execute(code, shared, 'concrete', limits)
    require(len(outcomes) == 1, 'Concrete execution forked')
    o = outcomes[0]
    data = [byte_term(e) for e in o.ret]
    require(all(isinstance(b, int) for b in data), 'Concrete execution produced symbolic output')
    return o.ok, bytes(data), o.gas, o.reason
