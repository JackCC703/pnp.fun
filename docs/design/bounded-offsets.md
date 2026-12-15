# Design note: memory offsets from a small proven set (evm-equivalence-v1)

Patch: this pull request, written against pnp.fun `b27b6f5b` and tested on main at `27216811` (earlier at `ee0bf7b5` and `b00539ab`), where
`ratchet/symbolic_evm.py` is unchanged. Files touched: `ratchet/symbolic_evm.py` and one new test file,
`tests/test_ratchet_bounded_offsets.py`.

## The pattern it admits

The checker requires every memory offset to be concrete, or provably single-valued, on its path
(`concretize`). That rules out a cheap branch-free select: write the value to one of two addresses (the
real slot or a junk slot) instead of selecting the value with masks. For example:

```
h = keccak256(buf)                       // one chain step, always computed
mstore(byte(k, table), h)                // table byte is 0x32 (real slot) or 0x52 (junk slot)
```

On every input the offset is one of two constants, but it is a symbolic term on the path. Today this
fails closed with `Unresolved symbolic MSTORE offset (not provably single-valued on its path)`.

## Change 1: offsets from a proven-complete small set

`bounded_offsets(value, path, what, limit=MAX_OFFSET_CASES)` (`MAX_OFFSET_CASES = 4`) returns the sorted
list of values the offset can take on the path:

1. The first value comes from a model of the path, exactly as `concretize` does.
2. The function then asks for a model of `path + [value != v for v in found]` until that query is `unsat`.
   `unsat` comes from either exact encoding (`decide`), so it proves the list complete: every execution of
   the path uses a listed value.
3. It fails closed on more than `limit` values, an `unknown`, or a model from the Int lifting.
   The message is `Unresolved symbolic <what> (not provably one of at most 4 values on its path)`.

Only MLOAD, MSTORE and MSTORE8 use it. Copy, return, hash and calldata offsets, sizes and jump targets keep
`concretize`. With two or more values:

- **MSTORE / MSTORE8.** Every byte that any case touches becomes `If(off == v, data[a - v], previous)` over
  the cases covering it. Memory stays one path.
- **MLOAD.** The result is `If(off == v1, word(v1), If(off == v2, word(v2), … word(vk)))`. The last case
  needs no test because the list is complete.
- **Gas must not depend on the case.** `expand_cases` requires `max(msize, words(v + size))` to be equal for
  every v. Otherwise it fails closed with `symbolic … cases expand memory differently`. In practice the
  program pre-expands memory once, as our cut does. Path gas therefore stays a concrete integer, and the
  worst-case witness and revm replay are unchanged.

A listed value need not be reachable, because KECCAK256 digests are free variables in this query. That only
adds an `If` branch no execution takes. Soundness rests on completeness (step 2), not on reachability.

**Why not fork one path per case.** A fork is simpler, but it multiplies paths. Our leansphincs cut does
48 such stores (16 chains × 3 steps), which would be 2^48 paths against `MAX_PATHS = 1024`. The per-byte
`If` keeps one path.

## Change 2: digests matched on the path, for programs that used Change 1

The `If`-selected bytes are built differently from the reference's value select
`y ^ ((y ^ h) & -keep)`. So `bitcanon.Canon` gives the two preimages different keys and they get different
digest variables. The solver must then rebuild every congruence through the Ackermann axioms. On our cut
(about 50 digests per side, chained 3 deep per chain) that is `Z3 returned unknown on a path pair (return /
return)`.

`Shared.equal_on_path(byts, path)`: when a preimage has no syntactic match, look for an earlier symbolic
preimage of the same size that is equal to it on every execution of `path`, and reuse that digest
variable.

- **Filter.** Evaluate both preimages in one model of the path. If they differ there, they are not equal on
  the path.
- **Proof.** One incremental QF_BV solver holds the path's relevant slice and every byte difference, each
  behind an assumption literal. Each differing byte is checked `unsat` separately, so the bit-blasting
  happens once. The rlimit is deterministic (`HASH_MATCH_RLIMIT = 20,000,000`). `unknown` means no match,
  which is the old behaviour.

Soundness: on every execution of the path the two preimages are equal, so their digests are equal. Every
query that involves a term built on this path conjoins the path, and the path only grows. The reused
variable is not registered under the new preimage's key, so no other path can reach it through the table.
Independence slices stay sound: an unsat subset proves the whole conjunction unsat, and every model of
the real query satisfies the full path, where the substitution is exact.

Scope (artifacts that do not use Change 1 behave exactly as before):

- `Machine` keeps the single-value rule by default (`offset_cases=1` calls `concretize` itself, with the old
  message). The staged keccak and sphincs machines, which subclass it, are unchanged.
- `execute()` (evm-equivalence-v1's entry for both programs) passes `MAX_OFFSET_CASES`. If the program made a
  multi-case access, `execute()` restores the shared hash tables (`Shared.snapshot` / `restore`) and explores
  the program again with matching on from its first instruction. The re-run is needed because the hash that
  drives a select usually comes before the first select. In our cut that is the 72-byte message encoding,
  which equals the reference's only on the path (msg's low 112 bits are zero there).
- The reference never makes a multi-case access in any enrolled target, so its exploration is unchanged.

## Tests (`tests/test_ratchet_bounded_offsets.py`, 13)

| test | covers | at b27b6f5 |
|---|---|---|
| `test_bounded_mstore_offset_is_judged_equivalent` | MSTORE at {0, 32} vs a branching reference: judged, one candidate success path | fails (unresolved offset) |
| `test_bounded_mstore_offset_wrong_case_is_a_counterexample` | wrong slot: replayed counterexample | fails (unresolved offset) |
| `test_bounded_mload_offset_is_judged_equivalent` | MLOAD at {0, 32}, plus a wrong-bit mutant caught | fails |
| `test_bounded_mstore8_offset_matches_a_straight_line_reference` | MSTORE8 at 4 offsets vs SHL placement | fails |
| `test_store_then_hash_of_selected_slot_matches_a_value_select` | the cut's pattern in miniature, plus a flipped mutant | fails |
| `test_offset_set_at_the_limit_is_judged` | exactly 4 values | fails |
| `test_unbounded_offsets_are_still_rejected` | 8 values, a calldata byte, a full word, for MSTORE / MLOAD / MSTORE8 | passes (still rejected) |
| `test_cases_with_different_memory_expansion_fail_closed` | gas would depend on the case | fails (other message) |
| `test_other_symbolic_offsets_still_need_one_value` | RETURN and KECCAK256 offsets unchanged | passes |
| `test_bounded_offsets_enumeration` | the enumeration itself, path-decided singletons, the limit | fails (no function) |
| `test_equal_on_path_reuses_a_digest_only_when_the_path_proves_the_preimages_equal` | reuse under the path, none without it or under a contradicting path | fails (no function) |
| `test_programs_without_multi_valued_offsets_never_match_preimages` | Change 2 never runs without Change 1 | fails (no `equal_on_path`) |
| `test_hash_taken_before_the_first_multi_valued_access_is_matched_on_the_path` | the re-exploration: a hash before the first select is matched | fails |

## Cost

Each multi-case access costs at most `limit + 1` small solver calls. A program that uses Change 1 is
explored twice. Each preimage with no syntactic match then costs one model evaluation per earlier digest
of the same size, plus one incremental solve for the survivor. On our cut that is 83 s of candidate
exploration on a loaded host, against 7.5 s to the old rejection.

## Results on a real program (leansphincs-144bit-wotsc-leaf-evm)

Measured with `bounded-offsets.diff` on b27b6f5, remotely (arrakis-1):

| artifact | gas | b27b6f5 | b27b6f5 + this change |
|---|---:|---|---|
| address-select, SWAR digit sum (`wotsc_addrsel.py`) | 4,652 | `Unresolved symbolic MSTORE offset` | **not judged**: `Z3 returned unknown on a path pair (return / return)` (offsets-chk-3) |
| address-select, reference-shaped digit sum (`wotsc_addrsel_refsum.py`) | 4,908 | `Unresolved symbolic MSTORE offset` | **PASS**, exec_gas 4,908, 2 candidate paths, 24 pairs decided by bv, 1:42 wall (offsets-chk-refsum-1) |

With the change, the 4,652 program's leaf output is proven equal. Every candidate digest unifies with a
reference digest, with 0 new symbolic hashes. What stays undecided is the validSum word:
`BYTE(16, D * 0x0101..01) == 24`, where `D` holds the 16 two-bit digits spread to one byte each. The
reference instead adds the digits one at a time. The identity holds because no byte lane carries. But
Z3's bit-blaster gives `unknown` on it at the checker's budget and at 40× (offsets-pairs-1,
offsets-valid-1). With the multiplication rewritten into shifted adds (`MUL_POPCOUNT` raised), on the
independence slice, it gives `unknown` at 5M and at 200M rlimit (offsets-valid-2). CaDiCaL on the
slice found no answer in 340 s (offsets-pairs-1). On the rewritten slice it exhausted the checker's
deterministic budget of 2,000,000 conflicts (offsets-valid-2).
Summing the digits in the reference's shape costs 256 gas and makes the pair decidable at once. A
checker change for the SWAR sum would be a separate rewrite: lane-wise addition when the summands'
lanes are provably bounded. It is out of scope here.

The make lane's constant-offset value-select form (5,455, `unknown` at b27b6f5) uses the same SWAR
digit sum. Its `unknown` very likely has the same cause, which is not measured here.
