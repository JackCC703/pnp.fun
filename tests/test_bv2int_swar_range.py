"""Interval facts from carry-isolated SWAR range tests in the exact BV->Int lifting.

`falcon_checkCompactRange` (ethfalcon-nttinv512-evm, ethfalcon-normalize512-evm, ethfalcon-core-evm)
range-checks sixteen 16-bit lanes per word without isolating them: it adds `2^16 - q` to every lane
held in a 32-bit slot and requires bit 16 of every slot to stay clear.  z3.simplify turns the
JUMPI path condition into one conjunct per slot, `Not(Extract(16 + 32k, 16 + 32k, K + X) == 1)`.
Each conjunct bounds its lane exactly (lane <= q - 1), but it is not a `term REL const` comparison,
so the interval analysis used to learn nothing from it and `sub(q, lane)` stayed a wrapped atom.

The tests check (a) the facts derived from such conjuncts are implied by them, exhaustively by a
bit-vector solver on randomized small shapes, (b) the Falcon shape yields `lane <= 12288` for all
sixteen lanes of a word, (c) shapes where the bit does not isolate a lane yield nothing, and
(d) a subtraction that is only correct under the range check lifts to a decided equality.
"""
from pathlib import Path
import random
import sys

import z3

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from ratchet import bv2int, symbolic_evm as S  # noqa: E402

Q = 12289
LANES = int('0000ffff' * 8, 16)
BIAS = int('0000cfff' * 8, 16)
CARRY = int('00010000' * 8, 16)


def compact_range_ok(w):
    """Path condition of `iszero(and(or(add(and(w, lanes), bias), add(and(shr(16, w), lanes), bias)), carry))`."""
    bad = ((w & LANES) + BIAS) | ((z3.LShR(w, 16) & LANES) + BIAS)
    flag = z3.If((bad & CARRY) == 0, z3.BitVecVal(1, 256), z3.BitVecVal(0, 256))
    return z3.simplify(flag != 0, bv_le2extract=False)


def _tested_bits(formula):
    """Ids of the one-bit extracts compared in `formula`: the lifter already keeps a 0/1 fact on those."""
    out, seen, stack = set(), set(), [formula]
    while stack:
        t = stack.pop()
        if t.get_id() in seen:
            continue
        seen.add(t.get_id())
        if z3.is_eq(t):
            out.update(c.get_id() for c in t.children() if z3.is_app_of(c, z3.Z3_OP_EXTRACT) and c.size() == 1)
        stack.extend(t.children())
    return out


def slot_facts(formula):
    """(term, lo, hi) lane facts the lifter derives from the top-level conjuncts of `formula`."""
    lifter = bv2int.Lifter()
    lifter.add_facts(formula)
    tested = _tested_bits(formula)
    return [f for f in lifter.pending_word_facts if f[0].get_id() not in tested], lifter


def implied(formula, term, lo, hi):
    s = z3.Solver()
    s.add(formula, z3.Not(z3.And(z3.UGE(term, lo), z3.ULE(term, hi))))
    return s.check() == z3.unsat


def test_falcon_compact_range_bounds_all_sixteen_lanes():
    w = z3.BitVec('cr_w', 256)
    cond = compact_range_ok(w)
    facts, _ = slot_facts(cond)
    bounded = set()
    for term, lo, hi in facts:
        assert (lo, hi) == (0, Q - 1)
        assert term.size() == 16
        assert implied(cond, term, lo, hi)
        # Identify which lane of w the term is: it must equal exactly one 16-bit lane of w.
        for lane in range(16):
            s = z3.Solver()
            s.add(term != z3.Extract(16 * lane + 15, 16 * lane, w))
            if s.check() == z3.unsat:
                bounded.add(lane)
    assert bounded == set(range(16))             # fails before: no facts at all


def test_slot_facts_are_implied_on_random_shapes():
    """Random widths, slot layouts, biases, tested bits and polarities: every fact is a theorem."""
    rng = random.Random(20261212)
    produced = 0
    for case in range(400):
        nslots = rng.choice([1, 2, 3])
        slot = rng.choice([8, 16, 24])
        lane = rng.choice([w for w in (4, 7, 8, 12, 15, 16, 23) if w <= slot])
        width = nslots * slot
        xs = [z3.BitVec(f'sr{case}_{k}', lane) for k in range(nslots)]
        parts = []
        for k in reversed(range(nslots)):
            parts.append(z3.ZeroExt(slot - lane, xs[k]) if slot > lane else xs[k])
        x = z3.Concat(*parts) if nslots > 1 else parts[0]
        # Sometimes leave junk bits in the gaps, so that carries and unknown bits do occur.
        if rng.random() < 0.3:
            x = x | z3.BitVec(f'sj{case}', width)
        bias = rng.randrange(1 << width)
        if rng.random() < 0.6:                   # lane-shaped biases, like 2^lane - bound per slot
            bias = sum(rng.randrange(1 << lane) << (slot * k) for k in range(nslots))
        i = rng.randrange(width)
        bit = rng.randrange(2)
        test = z3.Extract(i, i, z3.BitVecVal(bias, width) + x) == bit
        conj = test if rng.random() < 0.5 else z3.Not(z3.Extract(i, i, z3.BitVecVal(bias, width) + x) == 1 - bit)
        facts, _ = slot_facts(conj)
        for term, lo, hi in facts:
            produced += 1
            assert 0 <= lo <= hi < (1 << term.size())
            assert implied(conj, term, lo, hi), (case, conj, term, lo, hi)
    assert produced >= 40                        # the rule really fires on these shapes


def test_slot_fact_is_exact_for_an_isolated_lane():
    """The bound is the tightest one: both directions of the tested bit give complementary ranges."""
    lane = z3.BitVec('ex_lane', 16)
    x = z3.ZeroExt(16, lane)
    for bias_lane in (1, 0xcfff, 0x8000, 0xffff):
        for bit in (0, 1):
            conj = z3.Extract(16, 16, z3.BitVecVal(bias_lane, 32) + x) == bit
            facts, _ = slot_facts(conj)
            assert len(facts) == 1
            term, lo, hi = facts[0]
            assert (lo, hi) == (((1 << 16) - bias_lane, 0xffff) if bit else (0, 0xffff - bias_lane))
            assert implied(conj, term, lo, hi)
            s = z3.Solver()                       # and nothing outside the range is excluded wrongly
            s.add(conj, z3.Or(z3.ULT(term, lo), z3.UGT(term, hi)))
            assert s.check() == z3.unsat
            for v in (lo, hi):                    # both endpoints are attained
                s = z3.Solver()
                s.add(conj, term == v)
                assert s.check() == z3.sat


def test_no_slot_fact_when_the_bit_does_not_isolate_a_lane():
    a, b = z3.BitVecs('ng_a ng_b', 16)
    free = z3.BitVec('ng_free', 32)
    packed = z3.Concat(a, b)                     # adjacent lanes: bit 16 belongs to the upper lane
    cases = [
        z3.Extract(16, 16, z3.BitVecVal(0xcfff, 32) + packed) == 0,            # bit 16 of X unknown
        z3.Extract(16, 16, z3.BitVecVal(0x1cfff, 32) + z3.ZeroExt(16, b)) == 0,  # bit 16 of K set
        z3.Extract(16, 16, free + z3.ZeroExt(16, b)) == 0,                     # no constant bias
        z3.Extract(16, 16, z3.ZeroExt(16, a) + z3.ZeroExt(16, b) + 0xcfff) == 0,  # two variable addends
        z3.Extract(16, 16, z3.BitVecVal(0xcfff, 32) * z3.ZeroExt(16, b)) == 0,  # not a sum
        z3.Extract(0, 0, z3.BitVecVal(0xcfff, 32) + z3.ZeroExt(16, b)) == 0,   # no lane below bit 0
        z3.Extract(16, 16, z3.BitVecVal(0, 32) + z3.ZeroExt(16, b)) == 1,      # unsatisfiable test
    ]
    for conj in cases:
        facts, _ = slot_facts(conj)
        assert facts == [], conj


def test_slot_facts_under_a_disjunction_are_not_used():
    """Only top-level conjuncts are facts: the same bit test under an Or must not bound the lane."""
    lane = z3.BitVec('or_lane', 16)
    other = z3.BitVec('or_other', 16)
    test = z3.Extract(16, 16, z3.BitVecVal(0xcfff, 32) + z3.ZeroExt(16, lane)) == 0
    facts, _ = slot_facts(z3.Or(test, other == 7))
    assert facts == []


def test_range_checked_subtraction_lifts_to_a_decided_equality():
    """`addmod(u, sub(q, v), q)` equals a lazy `(u + 5q - v) mod q` exactly when v <= q: the range
    check supplies that bound, so the mismatch is refuted; without the check it is satisfiable."""
    w = z3.BitVec('sub_w', 256)
    q = z3.BitVecVal(Q, 256)
    check = compact_range_ok(w)

    def lane(k):
        return z3.ZeroExt(240, z3.Extract(16 * k + 15, 16 * k, w))

    for u, v in ((13, 14), (14, 15)):           # v in the unshifted and in the shifted lane group
        strict = S.simp(S.s_addmod(lane(u), q - lane(v), q))
        lazy = S.simp(z3.URem(lane(u) + 5 * q - lane(v), q))
        mismatch = z3.simplify(strict != lazy)

        lifted, lifter = bv2int.lift([check, mismatch])
        s = z3.Solver()
        s.set('rlimit', 20_000_000)
        s.add(*lifted)
        assert s.check() == z3.unsat             # fails before: lane v is unbounded, sub(q, v) may wrap
        assert not lifter.fallback

        lifted, _ = bv2int.lift([mismatch])      # without the range check the two really differ
        s = z3.Solver()
        s.set('rlimit', 20_000_000)
        s.add(*lifted)
        assert s.check() == z3.sat
