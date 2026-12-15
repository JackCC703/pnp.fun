"""Bounded symbolic MLOAD / MSTORE / MSTORE8 offsets (symbolic_evm.bounded_offsets).

An offset that is symbolic but provably one of at most MAX_OFFSET_CASES values on its
path is judged: the access becomes a per-byte If over the cases, on one path. Anything
wider, or cases whose memory expansion differs, still fails closed.
"""
from pathlib import Path
import random
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
z3 = pytest.importorskip('z3')

from ratchet import evm_miter as E, symbolic_evm as S  # noqa: E402
from ratchet.common import Counterexample, RatchetError  # noqa: E402
from ratchet.evm_asm import assemble  # noqa: E402

X, Y = '0x04 CALLDATALOAD', '0x24 CALLDATALOAD'
HEAD = '0x44 CALLDATASIZE LT @bad JUMPI '
TAIL = ' bad: JUMPDEST PUSH0 PUSH0 REVERT'


def prog(body):
    return assemble(HEAD + body + TAIL)


def same_concretely(ref, cand, n=40):
    rng = random.Random(7)
    for _ in range(n):
        cd = bytes(rng.randrange(256) for _ in range(0x44))
        assert S.run_concrete(ref, cd)[:2] == S.run_concrete(cand, cd)[:2]


# y stored at word 0 or word 1, chosen by bit 0 of x; the other word stays zero.
REF_STORE = prog(f'{X} 0x01 AND @hi JUMPI {Y} PUSH0 MSTORE @out JUMP '
                 f'hi: JUMPDEST {Y} 0x20 MSTORE out: JUMPDEST 0x40 PUSH0 RETURN')


def store_at(offset_expr, prefill=0x20):
    # PUSH0 prefill MSTORE pre-expands memory, so every case costs the same expansion.
    return prog(f'PUSH0 {hex(prefill)} MSTORE {Y} {offset_expr} MSTORE 0x40 PUSH0 RETURN')


def test_bounded_mstore_offset_is_judged_equivalent():
    cand = store_at(f'{X} 0x01 AND 0x05 SHL')               # offset in {0, 32}
    same_concretely(REF_STORE, cand)
    proof = E.prove_equivalent(REF_STORE, cand)
    assert proof['candidate_paths'] == 2                     # one success path, one revert: no fork
    assert proof['reference_paths'] == 3


def test_bounded_mstore_offset_wrong_case_is_a_counterexample():
    wrong = store_at(f'{X} 0x01 AND 0x01 XOR 0x05 SHL')      # stores to the other word
    with pytest.raises(Counterexample):
        E.prove_equivalent(REF_STORE, wrong)


def test_bounded_mload_offset_is_judged_equivalent():
    # words 0 and 1 hold x and y; return the word picked by bit 0 of x
    ref = prog(f'{X} 0x01 AND @hi JUMPI {X} @out JUMP hi: JUMPDEST {Y} out: JUMPDEST PUSH0 MSTORE 0x20 PUSH0 RETURN')
    cand = prog(f'{X} PUSH0 MSTORE {Y} 0x20 MSTORE {X} 0x01 AND 0x05 SHL MLOAD PUSH0 MSTORE 0x20 PUSH0 RETURN')
    same_concretely(ref, cand)
    E.prove_equivalent(ref, cand)
    bad = prog(f'{X} PUSH0 MSTORE {Y} 0x20 MSTORE {X} 0x02 AND 0x04 SHL MLOAD PUSH0 MSTORE 0x20 PUSH0 RETURN')
    with pytest.raises(Counterexample):
        E.prove_equivalent(ref, bad)


def test_bounded_mstore8_offset_matches_a_straight_line_reference():
    # byte y & 0xff placed at byte (x & 3) of word 0: reference shifts, candidate uses MSTORE8
    ref = prog(f'{Y} 0xff AND {X} 0x03 AND 0x1f SUB 0x03 SHL SHL PUSH0 MSTORE 0x20 PUSH0 RETURN')
    cand = prog(f'PUSH0 PUSH0 MSTORE {Y} {X} 0x03 AND MSTORE8 0x20 PUSH0 RETURN')
    same_concretely(ref, cand)
    E.prove_equivalent(ref, cand)


def test_store_then_hash_of_selected_slot_matches_a_value_select():
    """The leansphincs address-select pattern in miniature: hash y, then store the digest
    either over y (step taken) or into a junk word (step skipped), and hash the slot again."""
    take = f'{X} 0x01 AND'
    ref = prog(f'{Y} PUSH0 MSTORE 0x20 PUSH0 KECCAK256 '                   # [h]
               f'{Y} DUP1 DUP3 XOR {take} PUSH0 SUB AND XOR '              # y ^ ((y ^ h) & -bit)
               f'PUSH0 MSTORE POP 0x20 PUSH0 KECCAK256 PUSH0 MSTORE 0x20 PUSH0 RETURN')
    cand = prog(f'PUSH0 0x20 MSTORE {Y} PUSH0 MSTORE 0x20 PUSH0 KECCAK256 '
                f'{take} ISZERO 0x05 SHL MSTORE '                          # offset 0 (taken) or 32 (junk)
                f'0x20 PUSH0 KECCAK256 PUSH0 MSTORE 0x20 PUSH0 RETURN')
    same_concretely(ref, cand)
    E.prove_equivalent(ref, cand)
    flipped = prog(f'PUSH0 0x20 MSTORE {Y} PUSH0 MSTORE 0x20 PUSH0 KECCAK256 '
                   f'{take} 0x05 SHL MSTORE 0x20 PUSH0 KECCAK256 PUSH0 MSTORE 0x20 PUSH0 RETURN')
    with pytest.raises((Counterexample, RatchetError)):
        E.prove_equivalent(ref, flipped)


def test_offset_set_at_the_limit_is_judged():
    limit = S.MAX_OFFSET_CASES
    assert limit == 4
    ref = prog(f'{X} 0x02 AND @b1 JUMPI {X} 0x01 AND @w1 JUMPI {Y} PUSH0 MSTORE @out JUMP '
               f'w1: JUMPDEST {Y} 0x20 MSTORE @out JUMP '
               f'b1: JUMPDEST {X} 0x01 AND @w3 JUMPI {Y} 0x40 MSTORE @out JUMP '
               f'w3: JUMPDEST {Y} 0x60 MSTORE out: JUMPDEST 0x80 PUSH0 RETURN')
    cand = prog(f'PUSH0 0x60 MSTORE {Y} {X} 0x03 AND 0x05 SHL MSTORE 0x80 PUSH0 RETURN')
    same_concretely(ref, cand)
    E.prove_equivalent(ref, cand)


def test_unbounded_offsets_are_still_rejected():
    for expr in (f'{X} 0x07 AND 0x05 SHL',                  # 8 values: one past the limit
                 f'{X} 0xff AND',                             # 256 values
                 f'{X}'):                                     # any 256-bit value
        cand = prog(f'PUSH0 0xffe0 MSTORE {Y} {expr} MSTORE 0x20 PUSH0 RETURN')
        with pytest.raises(RatchetError, match='Unresolved symbolic MSTORE offset'):
            S.execute(cand, S.Shared(S.Calldata()), 'candidate')
    with pytest.raises(RatchetError, match='Unresolved symbolic MLOAD offset'):
        S.execute(prog(f'{X} 0xff AND MLOAD PUSH0 MSTORE 0x20 PUSH0 RETURN'), S.Shared(S.Calldata()), 'candidate')
    with pytest.raises(RatchetError, match='Unresolved symbolic MSTORE8 offset'):
        S.execute(prog(f'{Y} {X} 0xff AND MSTORE8 0x20 PUSH0 RETURN'), S.Shared(S.Calldata()), 'candidate')


def test_cases_with_different_memory_expansion_fail_closed():
    cand = store_at(f'{X} 0x01 AND 0x05 SHL', prefill=0)      # word 1 not yet paid for
    with pytest.raises(RatchetError, match='expand memory differently'):
        S.execute(cand, S.Shared(S.Calldata()), 'candidate')


def test_other_symbolic_offsets_still_need_one_value():
    # RETURN and KECCAK256 offsets keep the single-value rule
    with pytest.raises(RatchetError, match='Unresolved symbolic return offset'):
        S.execute(prog(f'0x40 PUSH0 MSTORE 0x20 {X} 0x01 AND 0x05 SHL RETURN'), S.Shared(S.Calldata()), 'candidate')
    with pytest.raises(RatchetError, match='Unresolved symbolic KECCAK256 offset'):
        S.execute(prog(f'0x40 PUSH0 MSTORE 0x20 {X} 0x01 AND 0x05 SHL KECCAK256 PUSH0 MSTORE 0x20 PUSH0 RETURN'),
                  S.Shared(S.Calldata()), 'candidate')


def test_bounded_offsets_enumeration():
    x = z3.BitVec('x', 256)
    assert S.bounded_offsets(32, [], 'MSTORE offset') == [32]
    assert S.bounded_offsets((x & 1) << 5, [], 'MSTORE offset') == [0, 32]
    assert S.bounded_offsets((x & 1) << 5, [x & 1 == 1], 'MSTORE offset') == [32]      # path decides it
    assert S.bounded_offsets(z3.If(x == 5, z3.BitVecVal(50, 256), z3.BitVecVal(82, 256)), [], 'MSTORE offset') == [50, 82]
    with pytest.raises(RatchetError, match='at most 4 values'):
        S.bounded_offsets((x & 7) << 5, [], 'MSTORE offset')


# ---------------------------------------------------------------- preimages matched on the path


def test_equal_on_path_reuses_a_digest_only_when_the_path_proves_the_preimages_equal():
    sh = S.Shared(S.Calldata())
    x = z3.BitVec('x', 256)
    k = sh.keccak([(x, i) for i in range(32)])                       # preimage: the 32 bytes of x
    low = x & 0xff
    masked = [(x & ~z3.BitVecVal(0xff, 256), i) for i in range(32)]  # equal to x iff its low byte is 0
    assert sh.equal_on_path([S.byte_term(e) for e in masked], [low == 0]) is k
    assert sh.equal_on_path([S.byte_term(e) for e in masked], []) is None
    assert sh.equal_on_path([S.byte_term(e) for e in masked], [low == 1]) is None
    assert sh.keccak(masked, [low == 0]) is k                        # through keccak(entries, path)
    assert sh.keccak(masked) is not k                                # no path: a fresh digest, as before


def test_programs_without_multi_valued_offsets_never_match_preimages(monkeypatch):
    def refuse(*args):
        raise AssertionError('equal_on_path called')
    monkeypatch.setattr(S.Shared, 'equal_on_path', refuse)
    # canonical misses on both sides (masked vs shifted forms), single-valued offsets only
    ref = prog(f'{X} 0x08 SHR 0x08 SHL PUSH0 MSTORE 0x20 PUSH0 KECCAK256 PUSH0 MSTORE 0x20 PUSH0 RETURN')
    cand = prog(f'{X} 0xff NOT AND PUSH0 MSTORE 0x20 PUSH0 KECCAK256 PUSH0 MSTORE 0x20 PUSH0 RETURN')
    E.prove_equivalent(ref, cand)


def test_hash_taken_before_the_first_multi_valued_access_is_matched_on_the_path():
    """The reference hashes x << 8 >> 8 (low bytes kept); the candidate hashes x after a revert check
    on its top byte, so the two preimages are equal only on the candidate's path. The candidate then
    stores at a two-valued offset, so execute() re-explores it with matching from its first hash."""
    ref = prog(f'{X} 0xf8 SHR @bad JUMPI {X} 0x08 SHL 0x08 SHR PUSH0 MSTORE 0x20 PUSH0 KECCAK256 '
               'PUSH0 MSTORE 0x20 PUSH0 RETURN')
    cand = prog(f'{X} 0xf8 SHR @bad JUMPI PUSH0 0x20 MSTORE {X} PUSH0 MSTORE 0x20 PUSH0 KECCAK256 '
                f'PUSH0 PUSH0 MSTORE {Y} 0x01 AND 0x05 SHL MSTORE '        # zero word 0, digest to word 0 or 1 ...
                '0x20 MLOAD PUSH0 MLOAD XOR PUSH0 MSTORE 0x20 PUSH0 RETURN')   # ... and XOR the two words: the digest
    rng = random.Random(3)
    for _ in range(40):                                              # top byte of x zero: the success path
        cd = bytes([0x00]) * 4 + bytes([0]) + bytes(rng.randrange(256) for _ in range(0x44 - 5))
        assert S.run_concrete(ref, cd)[:2] == S.run_concrete(cand, cd)[:2] and S.run_concrete(ref, cd)[0]
    sh = S.Shared(S.Calldata())
    S.execute(ref, sh, 'reference')
    n = len(sh.sym_hashes)
    S.execute(cand, sh, 'candidate')
    assert len(sh.sym_hashes) == n                                   # the candidate's digest is the reference's
    E.prove_equivalent(ref, cand)
