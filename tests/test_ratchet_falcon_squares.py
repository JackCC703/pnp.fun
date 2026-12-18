"""Regression tests for the pre-lift Falcon s2 reduction on a small EVM fragment."""

from unittest.mock import patch

import z3 as z

from ratchet import falcon_squares as F, symbolic_evm as S
from ratchet.evm_asm import assemble


def fragment(range_bias=0x4FFF, center_bias=0x67FF, delta=0xCFFE, duplicate=False):
    # Isolate the s2 stage adapted from pq-ratchets #925 (JackCC703).
    # MLOAD(0x80) supplies an arbitrary remaining sum in symbolic tests.
    offsets = range(32, 62, 2)
    if duplicate:
        offsets = [34, *list(offsets)[1:]]
    tail = ' '.join(f'{i} MLOAD 240 SHR DUP1 MUL ADD' for i in offsets)
    return assemble(f"""
    0xffff 0 NOT DIV DUP1 15 SHL DUP2 {center_bias} MUL DUP3 {range_bias} MUL DUP4 {delta} MUL 4 0 0
    loop: JUMPDEST DUP3 CALLDATALOAD SWAP1 DUP2 OR DUP2 DUP7 ADD OR SWAP1
    DUP1 DUP8 ADD 15 SHR DUP10 AND 0xffff MUL DUP1 DUP7 AND SWAP2 XOR SUB
    30 MSTORE SWAP1 0 MLOAD DUP1 MUL ADD {tail}
    SWAP2 32 ADD SWAP2 SWAP1 DUP3 0x404 GT @loop JUMPI
    DUP7 AND ISZERO SWAP1 0x80 MLOAD ADD 34034726 SWAP1 GT ISZERO AND 0 MSTORE 32 0 RETURN
    """)


def example(**changes):
    cd = S.Calldata()
    m = S.Machine(fragment(**changes), S.Shared(cd), 'test')
    st = S.State(0, [], {}, 0, [], 0, 0, cds_min=1028)
    rem = z.BitVec('other_norm', 256)
    m.mstore(st, 0x80, rem)
    (o,) = m.run(st)
    assert o.ok and not o.path and len(o.ret) == 32
    return o, cd, rem


def expected(cd, other):
    ok = S.ONE
    for i in range(4, 1028, 2):
        x = z.ZeroExt(240, z.Concat(cd.var(i), cd.var(i + 1)))
        ok = ok & S.flag(z.ULT(x, 12289))
        y = z.simplify(x - 12289 * S.flag(z.UGT(x, 6144)), **S.SIMPLIFY)
        other = other + S.s_mul(y, y)
    return S.simp(ok & S.flag(z.ULE(other, 34034726)))


def test_guarded_norm():
    o, cd, rem = example()
    orig = list(o.ret)
    before = (o.gas, o.steps, o.path, o.ok)
    with patch.object(z.Solver, 'check', return_value=z.unknown) as check:
        assert not F.reduce_candidate([o], cd)
    check.assert_called_once()
    assert o.ret == orig
    assert not F.reduce_candidate([o, o], cd)
    assert F.reduce_candidate([o], cd)
    assert (o.gas, o.steps, o.path, o.ok) == before
    ((_, got),) = S.chunk_terms(o.ret)
    assert got.eq(expected(cd, rem))
    assert not F.reduce_candidate([o], cd)


def test_wrong_results():
    # Each mutation flips the decision on the specified concrete input.
    # For x = 5833, 102, 17, 12 the squared norm is exactly 34034726.
    exact = [5833, 102, 17, 12]
    for changes, xs, reason in [
        ({'range_bias': 0x4FFE}, [12289], 'range'),
        ({'center_bias': 0x6958}, exact, 'lane identity'),
        ({'delta': 0xCFFD}, [12289 - 5833, *exact[1:]], 'lane identity'),
        ({'duplicate': True}, [5833, 103, 15, 2], None),
    ]:
        data = bytes(4) + b''.join(x.to_bytes(2, 'big') for x in xs).ljust(1024, b'\0')
        ok, original, _, _ = S.run_concrete(fragment(), data)
        ok2, mutated, _, _ = S.run_concrete(fragment(**changes), data)
        assert ok and ok2 and original != mutated
        o, cd, _ = example(**changes)
        ((_, word),) = S.chunk_terms(o.ret)
        result, stats = F.normalize(word, cd)
        assert result is None, (changes, stats)
        if reason:
            assert stats['stop'] == reason, (changes, stats)


def test_no_unproved_reuse():
    o, cd, _ = example()
    ((_, word),) = S.chunk_terms(o.ret)
    guard, bound = F._guarded_sum(word)
    assert F.normalize(S.flag(bound), cd)[0] is None
    # Keep the same guard, widths and group sizes but change just one
    # packed word. The lemma for the other 31 words cannot cover it.
    a, b = cd.var(4), cd.var(5)
    changed = z.substitute(bound, (a, b), (b, a))
    candidate = S.simp(S.flag(guard) & S.flag(changed))
    result, stats = F.normalize(candidate, cd)
    assert result is None
    assert stats['stop'] in ('lane identity', 'nonuniform operands'), stats
