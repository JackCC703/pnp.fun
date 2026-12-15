"""Bit-level SAT fallback of `evm-equivalence-v1` (ratchet/bitblast_sat.py + evm_miter) on bitwise Keccak rewrites.

Before the fallback, every genuinely bitwise rewrite of a Keccak round below ended as "Z3 returned unknown ... not
judged" (vault note keccak-round-bitlevel-2026-12-06). The fallback runs only on such `unknown` pairs, only without
symbolic KECCAK256, and can only produce UNSAT (CaDiCaL on an exact CNF) or a concretely replayed counterexample.

The variants are text transforms of the shake256-keccak-perm-evm Reference.sol, compiled at test time with the
pinned solc (skipped without it), so no compiled rewrite of a live target is committed.
"""
import random
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
pytest.importorskip('z3')
pytest.importorskip('pysat')
import z3  # noqa: E402

from ratchet import bitblast_sat as B, evm_miter as E, symbolic_evm as S  # noqa: E402
from ratchet.common import Counterexample, RatchetError  # noqa: E402

SOURCE = (ROOT / 'ratchet' / 'targets' / 'shake256-keccak-perm-evm' / 'Reference.sol').read_text()
FLAGS = ['--evm-version', 'prague', '--optimize', '--optimize-runs', '200', '--metadata-hash', 'none', '--no-cbor-metadata']
CHI = 'a[x + y] = b[x + y] ^ (~b[(x + 1) % 5 + y] & b[(x + 2) % 5 + y]);'
ROL = 'return ((v << n) | (v >> (64 - n))) & M64;'
IOTA = '                a[0] ^= rc(roundOffset + r);\n'
RHO = 0x0e383d021208150f2d2927192b0a031437062c241b1c3e0100
PI = 0x041309180e0d03120817160c02110706150b01100f05140a00


def _sub(s, old, new):
    assert s.count(old) == 1, old
    return s.replace(old, new)


def ref(n):
    return _sub(SOURCE, 'uint256 internal constant R = 3;', 'uint256 internal constant R = %d;' % n)


def chi(n):        # chi as b0 ^ b2 ^ (b1 & b2)
    return _sub(ref(n), CHI, 'a[x + y] = b[x + y] ^ b[(x + 2) % 5 + y] ^ (b[(x + 1) % 5 + y] & b[(x + 2) % 5 + y]);')


def rolmul(n):     # rotation by multiplying with 2^64 + 1
    return _sub(ref(n), ROL, 'return ((v * 0x10000000000000001) >> (64 - n)) & M64;')


def repl(n):       # lanes replicated 4x per word, rotation is a plain right shift
    s = ref(n)
    s = _sub(s, '            for (uint256 r = 0; r < R; r++) {\n',
             '            for (uint256 r = 0; r < R; r++) {\n                for (uint256 i = 0; i < 25; i++) {\n'
             '                    a[i] = (a[i] & M64) * 0x0000000000000001000000000000000100000000000000010000000000000001;\n                }\n')
    s = _sub(s, 'uint256 d = c[(x + 4) % 5] ^ rol(c[(x + 1) % 5], 1);', 'uint256 d = c[(x + 4) % 5] ^ (c[(x + 1) % 5] >> 63);')
    s = _sub(s, 'b[(PI >> (8 * i)) & 0xff] = rol(a[i], (RHO >> (8 * i)) & 0xff);', 'b[(PI >> (8 * i)) & 0xff] = a[i] >> (64 - ((RHO >> (8 * i)) & 0xff));')
    return _sub(s, 'out[i / 4] |= a[i] << (64 * (i % 4));', 'out[i / 4] |= (a[i] & M64) << (64 * (i % 4));')


def lanecomp(n):   # lanes {1,2,8,12,17,20} held complemented, flags tracked statically, straight-line rounds
    f = [1 if i in (1, 2, 8, 12, 17, 20) else 0 for i in range(25)]
    lines = ['for (uint256 i = 0; i < 25; i++) { if ((0x%x >> i) & 1 == 1) { a[i] ^= M64; } }' % sum(v << i for i, v in enumerate(f))]
    for r in range(n):
        fc = [f[x] ^ f[x + 5] ^ f[x + 10] ^ f[x + 15] ^ f[x + 20] for x in range(5)]
        for x in range(5):
            lines.append('c[%d] = a[%d] ^ a[%d] ^ a[%d] ^ a[%d] ^ a[%d];' % (x, x, x + 5, x + 10, x + 15, x + 20))
        for x in range(5):
            fd = fc[(x + 4) % 5] ^ fc[(x + 1) % 5]
            lines.append('{ uint256 d = c[%d] ^ rol(c[%d], 1);' % ((x + 4) % 5, (x + 1) % 5))
            for y in range(0, 25, 5):
                lines.append('  a[%d] ^= d;' % (x + y))
                f[x + y] ^= fd
            lines.append('}')
        g = [0] * 25
        for i in range(25):
            d = (PI >> (8 * i)) & 0xff
            lines.append('b[%d] = rol(a[%d], %d);' % (d, i, (RHO >> (8 * i)) & 0xff))
            g[d] = f[i]
        for y in range(0, 25, 5):
            for x in range(5):
                i0, i1, i2 = x + y, (x + 1) % 5 + y, (x + 2) % 5 + y
                e, t = {(1, 0): ('b[%d] & b[%d]', 0), (0, 1): ('b[%d] | b[%d]', 1), (0, 0): ('(b[%d] ^ M64) & b[%d]', 0),
                        (1, 1): ('(b[%d] ^ M64) | b[%d]', 1)}[(g[i1], g[i2])]
                lines.append('a[%d] = b[%d] ^ (%s);' % (i0, i0, e % (i1, i2)))
                f[i0] = g[i0] ^ t
        lines.append('a[0] ^= rc(roundOffset + %d);' % r)
    lines += ['a[%d] ^= M64;' % i for i in range(25) if f[i]]
    body = ''.join('            ' + line + '\n' for line in lines)
    s = ref(n)
    a = s.index('            for (uint256 r = 0; r < R; r++) {\n')
    b = s.index(IOTA) + len(IOTA)
    assert s[b:].startswith('            }\n')
    return s[:a] + body + s[b + len('            }\n'):]


def wrong(n):      # bit 5 of lane 13 flips only when bit 5 of all 25 rho/pi outputs is set (probability 2^-25)
    return _sub(ref(n), IOTA, '                { uint256 t = M64; for (uint256 i = 0; i < 25; i++) { t &= b[i]; } a[13] ^= t & 0x20; }\n' + IOTA)


def compile_sol(source, tmp_path):
    path = E.solc_path()
    if not path:
        pytest.skip('solc 0.8.37 required')
    version = subprocess.run([path, '--version'], capture_output=True, text=True).stdout
    if E.SOLC_PIN not in version:
        pytest.skip('solc 0.8.37 required')
    f = tmp_path / ('v%d.sol' % random.randrange(1 << 30))
    f.write_text(source)
    out = subprocess.run([path] + FLAGS + ['--bin-runtime', str(f)], capture_output=True, text=True, check=True).stdout.splitlines()
    return bytes.fromhex(out[[i for i, line in enumerate(out) if line.startswith('Binary of the runtime part')][0] + 1].strip())


# ----------------------------------------------------------------------------- helper module


def test_mul_rewrite_is_exact_for_every_input():
    rng = random.Random(1)
    x = z3.BitVec('x', 256)
    for k in (0x10000000000000001, 0x0000000000000001000000000000000100000000000000010000000000000001, 0xff, 0x8000000000000001, 7):
        (rewritten,), count = B.mul_rewrite([x * k])
        assert count == 1
        for _ in range(64):
            v = rng.getrandbits(256)
            assert z3.simplify(z3.substitute(rewritten, (x, z3.BitVecVal(v, 256)))).as_long() == (v * k) % (1 << 256)
    y = z3.BitVec('y', 16)                               # and a proof for every input at a small width
    (rewritten,), _ = B.mul_rewrite([y * 0x8105])
    s = z3.Solver()
    s.add(rewritten != y * 0x8105)
    assert s.check() == z3.unsat
    (kept,), count = B.mul_rewrite([x * 0x1ff])          # popcount 9 > 8: left alone
    assert count == 0 and kept.eq(x * 0x1ff)


def test_cnf_problem_groups_models_and_budget():
    x, y = z3.BitVec('x', 32), z3.BitVec('y', 32)
    groups = [[(x ^ y) != (y ^ x)], [(x & y) != (x | y)], [z3.BoolVal(False)]]
    with B.CnfProblem([], groups, 100_000) as p:
        assert p.check(0)[0] == 'unsat' and p.check(2)[0] == 'unsat'
        result, values = p.check(1)
        assert result == 'sat' and (values['x'] & values['y']) != (values['x'] | values['y'])
        assert B.holds([(x & y) != (x | y)], p.inputs, values)
    # A multiplier associativity miter needs far more than 10 conflicts: budget exhaustion is "not judged", never a pass.
    a, b, c = z3.BitVec('a', 16), z3.BitVec('b', 16), z3.BitVec('c', 16)
    with B.CnfProblem([], [[(a * b) * c != a * (b * c)]], 10) as p:
        with pytest.raises(RatchetError, match='exhausted its deterministic budget'):
            p.check(0)
    assert not B.blastable([a * b == 1]) and B.blastable([a * 3 == 1, z3.URem(a, 5) == 1])


# ----------------------------------------------------------------------------- the fallback on Keccak rewrites


@pytest.mark.parametrize('variant', [chi, lanecomp])
def test_one_round_bitwise_rewrites_are_proved(variant, tmp_path):
    report = E.prove_equivalent(compile_sol(ref(1), tmp_path), compile_sol(variant(1), tmp_path))
    assert report['pairs'].get('bitlevel', 0) + report['pairs'].get('bitlevel_unflattened', 0) >= 1


@pytest.mark.parametrize('variant', [rolmul, repl])
def test_one_round_spread_mul_rewrites_are_proved_by_the_spread_pass(variant, tmp_path):
    """`v * (2^64 + 1)` and the 4x lane replication are disjoint-copy MULs: the spread pass turns them into the
    Concat/Extract terms the reference builds and proves every pair, so the fallback is never needed (the
    three-round test below still drives these variants through the unflattened fallback directly)."""
    report = E.prove_equivalent(compile_sol(ref(1), tmp_path), compile_sol(variant(1), tmp_path))
    assert report['pairs']['spread'] >= 1
    assert report['pairs'].get('bitlevel', 0) + report['pairs'].get('bitlevel_unflattened', 0) == 0


@pytest.mark.parametrize('variant', [chi, lanecomp, rolmul, repl])
def test_three_round_rewrites_are_proved_by_the_unflattened_route(variant, tmp_path):
    """shake256-keccak-perm-evm shape (3 rounds, `roundOffset % 3` path conditions): the re-execution on unflattened
    terms proves the whole theorem (side pairs by the pinned decision, ok/ok pairs by CaDiCaL, pathless first)."""
    assert E._bitlevel_unflattened(compile_sol(ref(3), tmp_path), compile_sol(variant(3), tmp_path), set(), None, None) is True


def test_rare_single_bit_bug_is_a_replayed_counterexample(tmp_path):
    with pytest.raises(Counterexample, match='NOT equivalent'):
        E.prove_equivalent(compile_sol(ref(1), tmp_path), compile_sol(wrong(1), tmp_path))


def test_rare_single_bit_bug_at_three_rounds_is_caught_by_the_bitlevel_route(tmp_path):
    with pytest.raises(Counterexample, match=r'NOT equivalent \((CaDiCaL|Z3)'):
        E._bitlevel_unflattened(compile_sol(ref(3), tmp_path), compile_sol(wrong(3), tmp_path), set(), None, None)


def test_sparse_mul_fastpath_proves_replicated_lanes_and_rejects_mismatches():
    """Issue #248 synthetic regression: ((A << 128) | B) * (1 + 2^64) == [A, A, B, B] in 256-bit EVM arithmetic."""
    a64 = z3.BitVec('lane_a', 64)
    b64 = z3.BitVec('lane_b', 64)
    a256 = z3.ZeroExt(192, a64)
    b256 = z3.ZeroExt(192, b64)
    expected = (a256 << 192) | (a256 << 128) | (b256 << 64) | b256
    packed = ((a256 << 128) | b256) * z3.BitVecVal((1 << 64) + 1, 256)

    def outcome(word, ok=True, extra_bytes=0):
        ret = [(word, i) for i in range(32)] + [0] * extra_bytes
        return S.Outcome([], ok, ret, 0, 'RETURN' if ok else 'REVERT', 1)

    assert E._sparse_mul_fastpath(outcome(expected), outcome(packed)) is True
    assert E._sparse_mul_fastpath(outcome(expected), outcome(packed ^ z3.BitVecVal(1, 256))) is False
    assert E._sparse_mul_fastpath(outcome(expected), outcome(packed, extra_bytes=32)) is False
    assert E._sparse_mul_fastpath(outcome(expected, ok=True), outcome(packed, ok=False)) is False
