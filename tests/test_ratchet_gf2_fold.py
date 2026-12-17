"""Small independent truth tables and negative controls for tower-fold equality."""
from functools import reduce
from operator import xor
from random import Random

import pytest
import z3

from ratchet import gf2_fold as g
from ratchet import symbolic_evm as s


def evaluate(forms, inputs, full):
    # Interpret every fresh atom by its *definition*, in allocation order.
    values = {0: full}

    def value(row):
        return reduce(xor, (values[k] for k in row), 0)

    for key, n in forms.atoms.items():
        op, i, j = key
        if op == 'input':
            values[n] = inputs[i, j]
        else:
            assert op == 'product'
            values[n] = value(forms.rows[i]) & value(forms.rows[j])
    return value


def test_boolean_dictionary_matches_all_assignments():
    rng = Random(8592)
    full = (1 << 64) - 1
    f = g.Forms()
    inputs = {(i, 0): sum(((x >> i) & 1) << x for x in range(64)) for i in range(6)}
    inputs_list = [(frozenset({f.atom(('input', i, j))}), v) for (i, j), v in inputs.items()]
    bank = [(g.ZERO, 0), (g.ONE, full)] + inputs_list
    for _ in range(320):
        (a, x), (b, y) = rng.choices(bank, k=2)
        bank.extend(((a ^ b, x ^ y), (a ^ g.ONE, x ^ full), (f.mul(a, b), x & y)))
    value = evaluate(f, inputs, full)
    for row, expected in bank:
        assert value(row) == expected
    assert len(f.rows) > 6


def test_all_four_bit_supports_and_products():
    x, y = z3.BitVecs('x y', 4)
    full = (1 << 256) - 1
    inputs = {(v.get_id(), bit): sum(((t >> (shift + bit)) & 1) << t for t in range(256))
              for v, shift in [(x, 0), (y, 4)] for bit in range(4)}
    tested = skipped = 0
    for i in range(16):
        for j in range(16):
            p = (x & i) * (y & j)
            b = g.Bits(set())
            for k in range(4):
                try:
                    form = b.bit(p, k)
                except g.Unsupported:
                    skipped += 1
                    continue
                want = sum((((t & i) * ((t >> 4) & j) >> k) & 1) << t for t in range(256))
                assert evaluate(b.f, inputs, full)(form) == want
                tested += 1
    assert tested > 900 and skipped > 0


def test_real_plane_boundary():
    x, y = z3.BitVecs('x y', 256)
    mask = ((1 << 64) - 1) // 15
    a, b = x & mask, y & (mask - 1)
    left = a * b
    direct = reduce(xor, (z3.Extract(i, i, a) & z3.Extract(64 - i, 64 - i, b)
                         for i in range(4, 64, 4)))
    bits = g.Bits(set())
    assert bits.bit(left, 64) == bits.bit(direct, 0)
    # The sixteenth digit pair at 60 contributes a carry to 64.
    more = a * (y & mask)
    assert ((mask * mask >> 64) & 1) != (15 & 1)
    with pytest.raises(g.Unsupported):
        bits.bit(more, 64)


def returned(word, flag, path):
    return s.Outcome(path, True, [(v, i) for v in (word, flag) for i in range(32)], 0, 0, 'return')


def test_success_pair_checks_the_flag_and_requires_justified_zero_bytes(monkeypatch):
    cd = s.Calldata()
    path = [cd.var(4 + 32 * i + j) == 0 for i in range(12) for j in range(16)]
    flag = z3.BitVec('flag', 256)
    x, y, z = z3.BitVecs('x y z', 256)
    a = returned(x & (y ^ z), flag, path)
    b = returned((x & y) ^ (x & z) ^ z3.Concat(z3.BitVecVal(0, 248), cd.var(4)), flag, [])
    assert g.prove_fold_outputs(a, b, cd)
    assert not g.prove_fold_outputs(a, returned(x & (y ^ z), flag ^ (1 << 255), []), cd)
    assert not g.prove_fold_outputs(a, returned(x & (y ^ z) ^ (1 << 255), flag, []), cd)
    assert not g.prove_fold_outputs(a, returned(x + y, flag, []), cd)
    with monkeypatch.context() as context:
        context.setattr(g, 'MAX_NODES', 1)
        assert not g.prove_fold_outputs(a, b, cd)
    a.path = path[1:]
    assert not g.prove_fold_outputs(a, b, cd)
    a.path = path
    b.ret.pop()
    assert not g.prove_fold_outputs(a, b, cd)
    a.ok = False
    assert not g.prove_fold_outputs(a, a, cd)


def test_miter_hook_proves_a_small_carryless_convolution(monkeypatch):
    from ratchet import evm_miter
    from ratchet.evm_asm import assemble

    # Compare three-by-three binary coefficients, stored four bits apart.
    prefix = '388 CALLDATASIZE LT @bad JUMPI 4 CALLDATALOAD '
    prefix += ''.join(f'{4 + 32*i} CALLDATALOAD OR ' for i in range(1, 12))
    prefix += '128 SHR @bad JUMPI '
    suffix = ' 0 MSTORE 1 32 MSTORE 64 0 RETURN bad: JUMPDEST 0 0 REVERT'
    ref = '0'
    for i in range(3):
        for j in range(3):
            ref += (f' 4 CALLDATALOAD {4*j} SHL 36 CALLDATALOAD {4*i} SHL AND'
                    f' {1 << (4 * (i+j))} AND XOR')
    cand = '4 CALLDATALOAD 0x111 AND 36 CALLDATALOAD 0x111 AND MUL 0x11111 AND'
    reference = assemble(prefix + ref + suffix)
    candidate = assemble(prefix + cand + suffix)

    results = []
    original = g.prove_fold_outputs

    def observe(*args):
        proved = original(*args)
        results.append(proved)
        return proved

    monkeypatch.setattr(g, 'prove_fold_outputs', observe)
    report = evm_miter.prove_equivalent(reference, candidate, target_id='leanpcs-gf128-mulfield-coset8-evm')
    assert results == [True]
    assert report['candidate_worst_gas'] < report['reference_worst_gas']
    with monkeypatch.context() as context:
        context.setattr(g, 'MAX_CELLS', 0)
        evm_miter.prove_equivalent(reference, candidate, target_id='leanpcs-gf128-mulfield-coset8-evm')
        assert results == [True, False]  # fallback still proves this small example
    evm_miter.prove_equivalent(reference, candidate)
    assert results == [True, False]  # an unrelated target never takes the hook
