"""Regression tests for packed byte guards in the EVM equivalence checker."""
from pathlib import Path
import sys

import pytest
import z3

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ratchet import bv2int  # noqa: E402


def _assert_equivalent(original, rewritten):
    solver = z3.SolverFor('QF_BV')
    solver.add(original != rewritten)
    assert solver.check() == z3.unsat


@pytest.mark.parametrize('reverse', [False, True])
@pytest.mark.parametrize('flatten', [False, True])
def test_guard_provides_individual_zero_facts_without_fallback(reverse, flatten):
    a, b, c, d = z3.BitVecs('a b c d', 8)
    merged = (a | b) | (c | d)
    if flatten:
        merged = z3.simplify(merged)
    zero = z3.BitVecVal(0, 8)
    eq = zero == merged if reverse else merged == zero
    guard = z3.Not(z3.Not(z3.And(eq, eq)))
    _assert_equivalent(guard, bv2int._split_zero_byte_ors(guard))
    lifted, lifter = bv2int.lift([guard])
    for x in (a, b, c, d):
        assert lifter.facts[x.get_id()] == (0, 0)
    assert not lifter.fallback
    solver = z3.Solver()
    solver.add(*lifted)
    assert solver.check() == z3.sat


def test_masked_words_keep_the_low_bytes_free():
    a, b, c, d = z3.BitVecs('a b c d', 8)
    first = z3.Concat(a, b)
    second = z3.Concat(c, d)
    guard = z3.simplify(((first | second) & 0xff00) == 0)
    _assert_equivalent(guard, bv2int._split_zero_byte_ors(guard))
    for constraint, expected in [(a != 0, z3.unsat), (c != 0, z3.unsat),
                                 (z3.And(b == 255, d == 1), z3.sat)]:
        lifted, _ = bv2int.lift([guard, constraint])
        solver = z3.Solver()
        solver.add(*lifted)
        assert solver.check() == expected


def test_does_not_promote_a_condition_from_a_boolean_context():
    x, y = z3.BitVecs('x y', 8)
    flag = z3.BitVec('flag', 8) == 1
    eq = (x | y) == 0
    for condition in (z3.Not(eq), z3.Or(flag, eq), z3.Implies(flag, eq),
                      z3.If(flag, eq, z3.Not(eq))):
        assert bv2int._split_zero_byte_ors(condition).eq(condition)
        lifted, _ = bv2int.lift([condition, x == 1])
        solver = z3.Solver()
        solver.add(*lifted)
        assert solver.check() == z3.sat


def test_other_operators_constants_and_widths_are_unchanged():
    x, y = z3.BitVecs('x y', 8)
    p, q = z3.BitVecs('p q', 32)
    for condition in ((x | y) == 1, (x & y) == 0, (x ^ y) == 0,
                      (x | y) == x, (p | q) == 0, x == 0):
        assert bv2int._split_zero_byte_ors(condition).eq(condition)


def test_shared_operands_are_visited_once():
    x, y = z3.BitVecs('x y', 8)
    word = x | y
    for _ in range(20):
        word = word | word
    rewritten = bv2int._split_zero_byte_ors(word == 0)
    assert rewritten.num_args() == 2
    _assert_equivalent(word == 0, rewritten)
