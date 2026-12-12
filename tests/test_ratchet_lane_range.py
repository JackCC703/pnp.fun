"""Word-wide (SWAR) range test of packed lanes: `(w | (w + K)) & H`, H the top bit of every lane.

Reference: one comparison per lane, `x_j >= t_j`, OR-ed. Candidate: one test for all lanes of a
word. With k_j <= 2^(L-1) in every lane of K and t_j = 2^(L-1) - k_j the two say the same about
the word as a whole (not lane by lane: a lane's sum bit can be a carry from the lane below, and
that carry only exists when the lane below is itself out of range). z3.simplify leaves the
candidate as single-bit tests spread over one conjunct per lane position, which the exact Int
lifting used to keep as opaque bit-vector terms; `Lifter._lane_range_tests` rewrites a complete
group into the lane comparisons.

The sound forms must be proven. The look-alikes (K too large for its lane, no own bit, lanes that
do not start at bit 0, the own bit or an addend from another word, an off-by-one K) are not
equivalent to the per-lane test they imitate and must never be proven; every form, sound or not,
must lift exactly (checked against concrete evaluation).
"""
from pathlib import Path
import random
import sys

import pytest
import z3

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from ratchet import bv2int, evm_miter as E, symbolic_evm as S  # noqa: E402
from ratchet.common import Counterexample, RatchetError  # noqa: E402
from ratchet.evm_asm import assemble  # noqa: E402

Q = 12289
M256 = 1 << 256
ADD, LT, AND, OR, SHR = 0x01, 0x10, 0x16, 0x17, 0x1c


# ---------------------------------------------------------------- terms, as the symbolic EVM builds them

def op(code, *args):
    return S.simp(S.SYMBOLIC[code](*[S.bv(x) for x in args]))


def isz(v):
    return S.simp(S.flag(S.bv(v) == 0))


def word(i):
    """Calldata word i: 32 plain bytes."""
    return S.simp(z3.Concat(*[z3.BitVec('cd_%d' % (32 * i + k), 8) for k in range(32)]))


def packed(lanes, width):
    return sum(v << (width * j) for j, v in enumerate(lanes))


def top_bits(n, width):
    return packed([1 << (width - 1)] * n, width)


def per_lane(words, ts, width):
    """1 iff some lane j of some word is >= ts[j] (one comparison per lane, OR-ed)."""
    out = 0
    for w in words:
        for j, t in enumerate(ts):
            x = op(AND, op(SHR, width * j, w), (1 << width) - 1)
            out = op(OR, out, isz(op(LT, x, t)))
    return out


def word_test(words, ks, width, own=None, extra=None, mask=None):
    """((own | (w + K [+ extra])) folded over the words) & H."""
    acc = 0
    for i, w in enumerate(words):
        s = op(ADD, w, packed(ks, width))
        if extra is not None:
            s = op(ADD, s, extra)
        acc = op(OR, acc, op(OR, w if own is None else own[i], s))
    return op(AND, acc, top_bits(len(ks), width) if mask is None else mask)


def lifted(formulas):
    return S._lifted(list(formulas), E.EQ_INT_RLIMIT)[0]


def differ(ref, cand):
    """Formula: the two flags disagree about `zero`."""
    return isz(ref) != isz(cand)


# ---------------------------------------------------------------- the rule: sound forms are proven

SOUND = [
    # name, lane width, lanes per word, k_j, words
    ('q-16-bit-lanes', 16, 16, [0x4fff] * 16, 1),
    ('two-words-folded', 16, 16, [0x4fff] * 16, 2),
    ('eight-words-folded', 16, 16, [0x4fff] * 16, 8),
    ('a-threshold-per-lane', 16, 16, [0x4fff, 0x7000, 1, 0x7fff, 0x1234, 0x4fff, 2, 0x6000] * 2, 1),
    ('8-bit-lanes', 8, 32, [0x30] * 32, 1),
    ('32-bit-lanes', 32, 8, [0x7fffff00] * 8, 1),
    ('low-lanes-only', 16, 8, [0x4fff] * 8, 1),
]


@pytest.mark.parametrize('name, width, n, ks, nwords', SOUND)
def test_word_wide_range_test_equals_the_per_lane_test(name, width, n, ks, nwords):
    words = [word(i) for i in range(nwords)]
    ts = [(1 << (width - 1)) - k for k in ks]
    assert lifted([differ(per_lane(words, ts, width), word_test(words, ks, width))]) == z3.unsat, name


def test_the_rewritten_test_needs_no_bit_vector_fallback():
    words = [word(0), word(1)]
    cand = word_test(words, [0x4fff] * 16, 16)
    _, lifter = bv2int.lift([isz(cand) == z3.BitVecVal(1, 256)])
    assert not lifter.fallback                     # every bit test became a lane comparison
    assert len(lifter.words) == 32                 # one 2-byte word per lane, no other atom


# ---------------------------------------------------------------- look-alikes are never proven

def _lookalikes():
    w, v = word(0), word(1)
    k16, t16 = [0x4fff] * 16, [Q] * 16
    return [
        # K's lane 3 is above 2^15: lane 3 wraps for x = 0x7fff and its sum bit is lost
        ('k-above-half', per_lane([w], [Q, Q, Q, 0] + [Q] * 12, 16),
         word_test([w], [0x4fff, 0x4fff, 0x4fff, 0x8001] + [0x4fff] * 12, 16)),
        # no own bit: a lane >= 0xb001 wraps and shows nothing
        ('no-own-bit', per_lane([w], t16, 16), op(AND, op(ADD, w, packed(k16, 16)), top_bits(16, 16))),
        # lane 0 not tested: its carry can flag lane 1
        ('lanes-from-lane-1', per_lane([w], [1 << 16] + [Q] * 15, 16),
         word_test([w], k16, 16, mask=top_bits(16, 16) & ~0xffff)),
        # the own bits of another word
        ('own-of-another-word', per_lane([w], t16, 16), word_test([w], k16, 16, own=[v])),
        # a third addend
        ('third-addend', per_lane([w], t16, 16), word_test([w], k16, 16, extra=v)),
        # K off by one: flags 0x3000, which the reference accepts
        ('k-off-by-one', per_lane([w], t16, 16), word_test([w], [0x5000] * 16, 16)),
    ]


@pytest.mark.parametrize('name', [n for n, _, _ in _lookalikes()])
def test_lookalikes_are_never_proven(name):
    ref, cand = next((r, c) for n, r, c in _lookalikes() if n == name)
    assert lifted([differ(ref, cand)]) != z3.unsat, name


def test_an_off_by_one_constant_is_the_other_threshold_exactly():
    w = word(0)
    cand = word_test([w], [0x5000] * 16, 16)
    assert lifted([differ(per_lane([w], [0x3000] * 16, 16), cand)]) == z3.unsat
    assert lifted([differ(per_lane([w], [Q] * 16, 16), cand)]) == z3.sat


# ---------------------------------------------------------------- every form lifts exactly

def _concrete(kind, lanes_of, width, ks, mask):
    """The candidate's value on concrete words, from the definition (independent of z3)."""
    acc = 0
    for i, lanes in enumerate(lanes_of):
        w = packed(lanes, width)
        s = (w + packed(ks, width)) % M256
        if kind == 'third-addend':
            s = (s + packed(lanes_of[1], width)) % M256
        own = 0 if kind == 'no-own-bit' else packed(lanes_of[1], width) if kind == 'own-of-another-word' else w
        acc |= own | s
        if kind != 'plain':
            break                                   # the look-alikes test word 0 only
    return acc & mask


EXACT = [
    ('plain', 16, [0x4fff] * 16, None),
    ('plain', 8, [0x30] * 32, None),
    ('plain', 16, [0x4fff, 0x8000, 1, 0x7fff, 0x1234, 0x4fff, 2, 0x8000] * 2, None),
    ('k-above-half', 16, [0x4fff, 0x4fff, 0x4fff, 0x8001] + [0x4fff] * 12, None),
    ('no-own-bit', 16, [0x4fff] * 16, None),
    ('lanes-from-lane-1', 16, [0x4fff] * 16, top_bits(16, 16) & ~0xffff),
    ('own-of-another-word', 16, [0x4fff] * 16, None),
    ('third-addend', 16, [0x4fff] * 16, None),
]


@pytest.mark.parametrize('kind, width, ks, mask', EXACT)
def test_lifting_agrees_with_concrete_evaluation(kind, width, ks, mask):
    n = len(ks)
    w, v = word(0), word(1)
    full = top_bits(n, width) if mask is None else mask
    if kind == 'plain':
        cand = word_test([w, v], ks, width)
    elif kind == 'no-own-bit':
        cand = op(AND, op(ADD, w, packed(ks, width)), full)
    elif kind == 'own-of-another-word':
        cand = word_test([w], ks, width, own=[v])
    elif kind == 'third-addend':
        cand = word_test([w], ks, width, extra=v)
    else:
        cand = word_test([w], ks, width, mask=full)
    claim = isz(cand) == z3.BitVecVal(1, 256)       # "no lane is flagged"
    half, top = 1 << (width - 1), (1 << width) - 1
    rng = random.Random(11)
    seen = set()
    for _ in range(60):
        clean = rng.random() < 0.4                  # every lane in range, so both outcomes are sampled
        lanes_of = []
        for _ in range(2):
            lanes = []
            for k in ks:
                edges = [0, 1, max(half - k, 0), max(half - k - 1, 0), half - 1, half, top - k, min(top, top - k + 1), top]
                lanes.append(rng.choice(edges) if not clean and rng.random() < 0.3 else rng.randrange(max(half - k, 1)))
            lanes_of.append(lanes)
        if clean and rng.random() < 0.5:
            lanes_of[1] = [0] * n
        data = b''.join(packed(lanes, width).to_bytes(32, 'big') for lanes in lanes_of)
        fixed = [z3.BitVec('cd_%d' % i, 8) == data[i] for i in range(64)]
        expect = _concrete(kind, lanes_of, width, ks, full) == 0
        seen.add(expect)
        assert lifted(fixed + [claim]) == (z3.sat if expect else z3.unsat), (kind, lanes_of)
        assert lifted(fixed + [z3.Not(claim)]) == (z3.unsat if expect else z3.sat), (kind, lanes_of)
    assert seen == ({False} if half in ks else {True, False})      # a lane with k_j = 2^(L-1) is always flagged


# ---------------------------------------------------------------- through the checker, on bytecode

def ev(e):
    """Postfix EVM assembly of an expression tree (op, a, b, ...); `a` ends on top of the stack."""
    if isinstance(e, int):
        return hex(e % M256) if e % M256 else 'PUSH0'
    name, *args = e
    return ' '.join([ev(a) for a in reversed(args)] + [name])


def program(result):
    """Return the 32-byte word `result`; revert on calldata shorter than 64 bytes (keeps bytes plain)."""
    return assemble('0x40 CALLDATASIZE LT @bad JUMPI ' + ev(result)
                    + ' PUSH0 MSTORE 0x20 PUSH0 RETURN bad: JUMPDEST PUSH0 PUSH0 REVERT')


W0, W1 = ('CALLDATALOAD', 0), ('CALLDATALOAD', 32)


def lane(w, j):
    return ('AND', ('SHR', 16 * j, w), 0xffff)


def fold(parts, name):
    out = parts[0]
    for p in parts[1:]:
        out = (name, out, p)
    return out


# 96 distinct MULMODs: wide arithmetic, so the pair is decided by the Int lifting (as normalize512's is)
NORM = fold([('MULMOD', lane(w, j), c, Q) for w in (W0, W1) for j in range(16) for c in (3, 5, 7)], 'ADD')
REF_FLAG = fold([('ISZERO', ('LT', lane(w, j), Q)) for w in (W0, W1) for j in range(16)], 'OR')


def verdict(flag):
    return ('AND', ('ISZERO', flag), ('ISZERO', ('GT', NORM, 1000000)))


def swar_flag(k=0x4fff, own=True, lanes=16):
    k16, h16 = packed([k] * 16, 16), top_bits(lanes, 16) << (16 * (16 - lanes))
    parts = [('OR', w, ('ADD', w, k16)) if own else ('ADD', w, k16) for w in (W0, W1)]
    return ('AND', fold(parts, 'OR'), h16)


def word_of(calldata, code):
    ok, out, _ = S.run_concrete(code, calldata)[:3]
    assert ok
    return int.from_bytes(out, 'big')


def test_a_word_wide_range_flag_is_proven_through_the_checker():
    ref, code = program(verdict(REF_FLAG)), program(verdict(swar_flag()))
    rng = random.Random(7)
    for _ in range(40):                                  # the fixtures themselves are right
        cd = b''.join(rng.choice([0, 1, Q - 1, Q, 0x7fff, 0x8000, 0xb000, 0xb001, 0xffff, rng.randrange(Q)])
                      .to_bytes(2, 'big') if rng.random() < 0.1 else rng.randrange(Q).to_bytes(2, 'big')
                      for _ in range(32))
        assert word_of(cd, ref) == word_of(cd, code)
    proof = E.prove_equivalent(ref, code)
    assert proof['pairs']['int'] >= 1


WRONG = [
    ('off-by-one-constant', swar_flag(k=0x5000)),         # flags 0x3000 too
    ('no-own-bit', swar_flag(own=False)),                 # a lane >= 0xb001 shows nothing
    ('top-lanes-only', swar_flag(lanes=15)),              # lane 0 is not tested
]


@pytest.mark.parametrize('name, flag', WRONG)
def test_wrong_word_wide_range_flags_are_rejected(name, flag):
    ref, code = program(verdict(REF_FLAG)), program(verdict(flag))
    with pytest.raises((Counterexample, RatchetError)) as caught:
        E.prove_equivalent(ref, code)
    if isinstance(caught.value, Counterexample):
        cd = caught.value.details['calldata']
        padded = cd + bytes(max(0, 64 - len(cd)))
        assert word_of(padded, ref) != word_of(padded, code), name
