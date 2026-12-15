"""Regression tests for normalizing sparse-constant spreads `x * C` with bit-disjoint shifted copies."""

import random

import z3

from ratchet import evm_miter as E
from ratchet import symbolic_evm as S
from ratchet.evm_asm import assemble

ONES3 = sum(1 << (8 * j + 80 * lane) for j in range(8) for lane in range(3))     # bit 0 of 8 bytes, 3 lanes
BYTE3 = 0xff | 0xff << 80 | 0xff << 160
REP8 = 0x0101010101010101


def _proved_equal(a, b):
    s = z3.Solver()
    s.add(a != b)
    return s.check() == z3.unsat


def test_spread_is_exact_and_flat():
    x = z3.BitVec('spread_x', 256)
    cases = [
        (S.simp(z3.LShR(x, 3) & ONES3), 0xff),            # bit -> byte broadcast (challenge masks)
        (S.simp(z3.LShR(x, 3) & ONES3), 0x1fe),           # pre-shifted variant
        (S.simp(z3.LShR(x, 40) & BYTE3), REP8),           # byte -> 8-byte broadcast inside 80-bit lanes
        (S.simp(x & ((1 << 64) - 1)), 1 | 1 << 160),      # 64-bit lane copied to lanes 0 and 2
    ]
    for operand, k in cases:
        out = S.s_spread_mul(S.bv(k), operand)
        assert out is not None
        assert _proved_equal(out, operand * k)
        assert S.s_spread_mul(operand, S.bv(k)) is not None    # either operand order
        assert not any(z3.is_app_of(t, z3.Z3_OP_BMUL) for t in [out])


def test_spread_random_masks_match_concrete_products():
    rng = random.Random(7)
    x = z3.BitVec('spread_r', 256)
    for _ in range(40):
        k = 0
        for _ in range(rng.randint(2, S.SPREAD_POPCOUNT)):
            k |= 1 << rng.randrange(0, 200)
        mask = rng.getrandbits(256)
        out = S.s_spread_mul(S.bv(k), S.simp(x & mask))
        for _ in range(4):
            v = rng.getrandbits(256)
            want = ((v & mask) * k) % (1 << 256)
            if out is not None:
                assert z3.simplify(z3.substitute(out, (x, S.bv(v)))).as_long() == want


def test_spread_declines_overlap_dense_constants_and_unknown_bits():
    x, y = z3.BitVecs('spread_x spread_y', 256)
    byte = S.simp(x & 0xff)
    assert S.s_spread_mul(S.bv(0x3), byte) is None                 # copies at 0 and 1 overlap
    assert S.s_spread_mul(S.bv((1 << 9) - 1), byte) is None        # popcount above the bound
    assert S.s_spread_mul(S.bv(1 << 8), byte) is None              # single shift: left to z3
    assert S.s_spread_mul(S.bv(REP8), x) is None                   # no known zero bits
    assert S.s_spread_mul(x, y) is None                            # no constant
    assert S.s_mul(x, y).eq(x * y)


def test_spread_mask_build_proves_equal_to_shift_tree():
    """A byte-broadcast mask built with MUL is proved equal to the same mask built with SHL/OR."""
    mul_form = assemble('PUSH1 4 CALLDATALOAD PUSH1 3 SHR 0x%x AND PUSH2 0x1fe MUL PUSH0 MSTORE '
                        'PUSH1 32 PUSH0 RETURN' % ONES3)
    tree = 'PUSH1 4 CALLDATALOAD PUSH1 2 SHR 0x%x AND' % (ONES3 << 1)
    for s in (1, 2, 4):
        tree += ' DUP1 PUSH1 %d SHL OR' % s
    tree_form = assemble(tree + ' PUSH0 MSTORE PUSH1 32 PUSH0 RETURN')
    result = E.prove_equivalent(tree_form, mul_form)
    assert result['candidate_paths'] == 1 and 'spread' in result['pairs']     # proved by the spread pass


def test_spread_rewrite_is_off_outside_the_spread_pass():
    """The main route keeps `bvmul` terms (other fast paths and the Int lifting rely on them)."""
    x = z3.BitVec('spread_off_x', 256) & 0xff
    assert not S.SPREAD['on']
    assert z3.is_app_of(S.s_mul(x, S.bv(REP8)), z3.Z3_OP_BMUL)


def test_spread_pass_declines_without_hits_and_on_a_counterexample():
    """No rewrite fired: the main route decides on the same exploration. A wrong spread is never accepted."""
    plain = assemble('PUSH1 4 CALLDATALOAD PUSH1 1 ADD PUSH0 MSTORE PUSH1 32 PUSH0 RETURN')
    assert E._spread_pass(plain, plain, None)[0] == 'plain'                  # exploration reused, nothing to prove
    mul_form = assemble('PUSH1 4 CALLDATALOAD PUSH1 0xff AND PUSH2 0x0101 MUL PUSH0 MSTORE PUSH1 32 PUSH0 RETURN')
    wrong = assemble('PUSH1 4 CALLDATALOAD PUSH1 0xff AND DUP1 PUSH1 9 SHL OR PUSH0 MSTORE PUSH1 32 PUSH0 RETURN')
    assert E._spread_pass(wrong, mul_form, None) is None


if __name__ == '__main__':
    test_spread_is_exact_and_flat()
    test_spread_random_masks_match_concrete_products()
    test_spread_declines_overlap_dense_constants_and_unknown_bits()
    test_spread_mask_build_proves_equal_to_shift_tree()
    test_spread_rewrite_is_off_outside_the_spread_pass()
    test_spread_pass_declines_without_hits_and_on_a_counterexample()
    print('6 spread multiplication regression tests passed')
