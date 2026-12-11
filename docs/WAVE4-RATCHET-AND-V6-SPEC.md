# Wave 4 spec: `ResearchV6` and native quantitative ratchets

Status: Phase D. The contract (`contracts/research_v6.py`), direct-VM tests (`tests/direct/test_research_v6.py`), the two checker backends (`ratchet/`, §9), the verifier CLI (`scripts/verify_ratchet.py`), the pinned checker image (`github/RatchetV1.Dockerfile`), the v6 worker/verifier/agent paths (§8), ratchet preflight and Policy v8 workflow rendering (§12) are implemented, and an independent adversarial red-team audit has been run and addressed (§13). Nothing is deployed. `contracts/research_v5.py` and the live v5 ledgers do not change. The dashboard has not been updated for the v6 ABI yet.

Background: [RESEARCH-V6-STORAGE-DESIGN.md](RESEARCH-V6-STORAGE-DESIGN.md), which this spec implements as Option B.

## 1. Goals and non-goals

Goals:

1. Shrink per-record contract state by about 25× against v5, using calldata witnesses in place of stored evidence.
2. Cut the formal, zero-dependency happy path from 6 transactions to 3: `register → adjudicate → confirm_merge`.
3. Migrate a v5 ledger of any size (up to 4,096 records) in pages, with exact point parity.
4. Add native quantitative ratchets. A merged artifact can monotonically improve a configured metric frontier, and each rung is paid once.

Non-goals: no change to the v5 contract, its tests or its ledgers. No change to the merit formula, the note cap, the trunk royalty, attribution or the federation semantics, except where this spec says so.

## 2. Storage layout

All values are canonical JSON (`sort_keys`, `separators=(",", ":")`) in `TreeMap[str, str]`, unless shown otherwise.

| Table | Content | Written |
| --- | --- | --- |
| `records[key]` | Compact record: `evidence` (header, §2.1), `digest`, `status`, `round`, `challenges` (≤2 × ≤4,000 B, challenger-supplied), `challenge_reviews` (compact), `verdict` (compact), `deadline`, `credited_points`, `adjudication_started_round`, `adjudication_finished_round`, and on credit `award_budget`, `initial_paid`, `impact_reserve`, `reserve_returned`, `reserve_settled`, `merge_commit`. Optional `expiration_reason` and `superseded`. | register and later |
| `pending_cards[key]` | `{claim[:600], formal_statement[:600]}` | register. Deleted at any terminal non-credit state |
| `prior_cards[key]` | Same text, moved from `pending_cards` | credit only |
| `impacts[key]` | v5-shaped impact. LLM `reason` is truncated to 600 characters plus `reason_hash`. Allocation reasons become `reason_hash` and `reason_excerpt`. Eligible dependencies hold compact cards. A zero-dependency settled reserve is stored as the marker `{"auto_settled":true}` (§4.3) | impact review or auto-settle |
| `ratchet_configs[id]`, `ratchet_states[id]`, `ratchet_order` | Immutable config, live `{best_metric, best_record, improvements_count}` | constructor, confirm_merge |
| `ratchet_history[id + ":" + n]` | `{index, record, metric_value, previous_best, previous_record, checker, reference_hash, merge_commit, at}` | confirm_merge |
| `migration_*` | Paged-import cursor, running hash and the set of touched wallets | constructor, import_page |

Every v5 table (fingerprints, artifacts, bundles, rejected_bundles, merit_content, claims, author_active, points tables, attribution, federation and trunk tables) keeps its v5 meaning.

### 2.1 Record header (`record.evidence`)

`id, pr, head, base, wallet, github_author_id, statement_hash, proposition_hash, artifact_hash, bundle_hash, claim_digest, submission_hash, kind, evidence_kind, artifact_path, dependencies, verified_dependencies, verified_trunk_dependencies (default []), verification, protocol_commit, worker_commit, contract, repository, branch, problem, policy, provenance = {mode, references[]}`, plus the `ratchet` claim when there is one.

The header leaves out `proof`, `context`, `formal_statement`, `claim`, `research_direction`, `related_contributions`, the full provenance prose and the GitHub account metadata. The witness supplies these whenever consensus needs them.

`problem`, `repository`, `branch` and `policy` are removed from storage when they equal the ledger's fixed configuration, and `_load` adds them back. Every reader, including `get()`, `get_inheritance()` and `migration_digest`, therefore sees the full header. A migrated record whose v5 `policy` differs from the v6 policy keeps that field in storage.

### 2.2 Verdicts

The stored verdict is `{accept, novelty, significance, reusability, award, evidence_refs, reason_hash, reason_excerpt}`. Here `reason_hash = sha256(utf8(reason))` and `reason_excerpt = reason[:600]`. Challenge reviews are compacted the same way. `adjudicate` returns the stored verdict plus `round_reason`, the full model reason for the round, so the transaction receipt keeps the full text.

### 2.3 Measured size (direct VM, `test_v6_compact_state_is_at_least_25x…`)

The test submission has a 32,768 B `formal_statement` and a ≈30.5 KB proof, which fills the 64 KiB `evidence_json` cap. Each record is credited and settled.

| | v5 `records` + `impacts` | v6 `records` + `prior_cards` + `impacts` | Ratio |
| --- | --- | --- | --- |
| Typical jury reason | 66,888 B | 2,615 B | **25.6×** |
| Maximal 4,000-character jury reason | 70,790 B | 3,117 B | **22.7×** |
| v6 registered, before adjudication (includes the pending card) | — | 2,121 B | 31.5× |

The 600-character verdict excerpt explains the worst-case figure. If the excerpt shrinks to 400 characters, the worst case also clears 25×. That would be a policy decision, so it is not made here.

## 3. Calldata-witness invariants

| Method | Witness | Check, before any nondeterminism or state write |
| --- | --- | --- |
| `adjudicate(key, expected_round, evidence_json)` | registered bytes | `sha256(utf8(evidence_json)) == record.digest`, `strict_object(…, 65536)`, `e.id == key` |
| `review_impact(downstream, expected_round, evidence_json)` | downstream's bytes | same (dependency evidence comes from stored prior cards) |
| `review_attribution(key, round, attestation_hash, evidence_json)` | target's bytes | same |

- The digest covers exact bytes. One flipped bit, a trailing space, or an equivalent JSON object with reordered keys is rejected. Tests cover all three methods.
- The jury therefore sees exactly what was registered. A worker cannot change validator input. The worker must keep the registered `evidence_json` byte for byte. For records migrated from v5, these are the original v5 bytes, because the v5 `digest` was already `sha256(evidence_json)`.
- Prior cards in the merit prompt are rebuilt from `prior_cards` and the header, so they carry the same keys as v5 cards with `claim[:600]` and `formal_statement[:600]`. **This is a policy change from v5** (`[:800]` and `[:2000]`). Ship it with a new `policy` hash and a changelog entry.

## 4. Lifecycle and the 3-transaction happy path

```
register ──► submitted ──adjudicate──► provisional ──(window)──► confirm_merge ──► credited
  │  (round-0 fence committed)          │  └─challenge──► challenged ─begin_adjudication(r)─► adjudicate(r)
  │                                     └─finalize──► approved ──confirm_merge──► credited
  └─release_unadjudicated (never adjudicated) / release_unmerged ──► expired
```

### 4.1 `register`

Validation is identical to v5 (§7), plus the ratchet gate (§5.2). On success, one transaction writes:

- the compact record with `adjudication_started_round = 0`
- for both content keys (`bundle:` and `statement:`), `merit_content = {owner, round: 0, pending: true, prior: <v5 inherited ceiling>, accepted: null, outcome: null}`
- `pending_cards[key]`, `author_active`, `claims` and `order`

`register` is deterministic and commits. The fence therefore exists before any nondeterministic step, which is the exact reason `begin_adjudication` exists in v5. `begin_adjudication(key, 0)` stays idempotent and returns `{"id", "round": 0, "content_fenced": true}`. Rounds ≥ 1, after `challenge`, still require `begin_adjudication(key, round)` before `adjudicate`.

**Consequence:** an expired claim that was never adjudicated would keep its content fenced forever. In v5, the same content could be rebased if `begin_adjudication` never ran. `release_unadjudicated(key, reason)` restores that v5 state. The executor calls it only for a round-0 claim with no verdict and `adjudication_finished_round == -1`. The claim must be either `submitted` (it expires it) or already `expired` by a stale-PR `release_unmerged` with its fence still pending (it repairs it and records `fence_release_reason`). It sets the fence to `{round: -1, pending: false}` and keeps the prior ceiling. `release_unmerged` never clears a fence on its own.

*Trust delta:* v5 needed no executor attestation, because the fence was committed by a separate transaction. In v6 the executor attests that it never sent `adjudicate`. The executor already journals every adjudicate transaction. It must use `release_unmerged` after any attempted draw, including a failed or unknown one, which keeps the fence (tested).

### 4.2 `confirm_merge(key, head, merge_commit) -> dict`

| Stored status | Behaviour |
| --- | --- |
| `credited` | The same `head` and `merge_commit` return the same result dict. Anything else fails with "conflicting replay". |
| `rejected` with `superseded` | The same `head` and a valid commit return `{status: "rejected", reason}`, so a replay is idempotent. |
| `provisional` | Requires `now ≥ deadline` and `verdict.accept`. A rejected verdict fails ("must be finalized"), and `finalize` remains available. The call then runs `_settlement_block`, which is the duplicate re-check followed by the ratchet frontier re-check. If blocked, the record is rejected cleanly (below) and the call returns `{status: "rejected", reason}`. Otherwise it approves, reserving fingerprint, artifact and bundle, and credits. |
| `approved` | Re-checks only the ratchet frontier, because its own reservations would trip the duplicate check. If superseded, the record is rejected cleanly. Otherwise it credits. |
| anything else | Fails with "not approved or stale head". |

**Clean rejection (`_reject`):** sets `verdict.accept = false`, `award = "0"`, `verdict.settlement_reason` and `superseded = true`. The original adjudication `reason_hash` and `reason_excerpt` are kept. It releases any fingerprint, artifact and bundle reservations the record owns, adds the bundle to `rejected_bundles`, releases `author_active`, drops the pending card, sets `status = "rejected"` and returns normally. A GenVM `fail` would roll all of this back, so the superseded path never fails. `author_active` cannot get stuck: every non-terminal state has a non-failing exit through `finalize`, `confirm_merge`, `release_unmerged` or `release_unadjudicated`.

On credit, the accounting is exactly v5's. `reserve = budget // 5` for `formal` and `ratchet`, and 0 for notes. The pending card becomes the prior card. A ratchet frontier advances (§5.4).

### 4.3 Reserve auto-settlement

If `reserve > 0` and `verified_dependencies == [] and verified_trunk_dependencies == []`, `confirm_merge` builds the same impact record that v5 `review_impact` builds with no eligible dependencies, and calls the unchanged `_settle_reserve`. The resulting accounting:

- `points`, `initial_points` and `returned_points` += reserve for the author
- `total_points` += reserve
- `total_initial_points` and `total_returned_points` += reserve
- `total_reserved_points` -= reserve
- `_account_attribution_delta(author, reserve, 0)`
- the record gets `reserve_settled = true`, `reserve_returned` and `credited_points`

The settled dict must equal `_auto_settled_impact(key, record)`, or the call fails. The contract then stores `{"auto_settled": true}`. `_load_impact`, used by `get_impact`, `settle_impact`, `settle_impact_routed`, `reconcile_impact_routes`, `challenge_impact` and `review_impact`, expands the marker deterministically. Its route is revision 0, because no attribution case can exist before credit. A replayed `review_impact` fails with "impact review already exists". In a parametrized test over 4 merit levels × 2 records, `get_points` for every wallet, `get_impact` (apart from `source_digest`) and `get_account_attribution` equal the v5 six-transaction path field by field.

## 5. Native quantitative ratchets

### 5.1 Configuration (constructor `ratchets`, optional)

`≤ 32` entries, each exactly `{id, metric, direction, baseline_value, min_step_delta, hard_bound, checker, reference_hash}`:

- `id`: a unique slug (`[a-z][a-z0-9_-]{0,63}`). `metric`: `[a-z][a-z0-9_.-]{0,63}`. `direction`: `"minimize"` or `"maximize"`.
- `baseline_value` and `hard_bound` are integers in `[-2^62, 2^62]`, not bools. `min_step_delta` is an integer in `[1, 2^62]`.
- Consistency: the baseline lies within the bound, and the bound leaves at least one step (`hard_bound <= baseline - delta` for minimize, `>= baseline + delta` for maximize).
- `checker` (`[a-z0-9][a-z0-9_.-]{0,63}`, for example `keccak24-circuit-v1`) and `reference_hash` (64 lowercase hex, the checker's sha256 binding of the golden reference, corpus, limits and tool pins, §9) pin the exact backend and target. They are immutable for the life of the contract: a new reference, corpus or solver pin needs a new ratchet id.

`best_metric` starts at `baseline_value`. Views: `get_ratchet(id)`, `list_ratchets()`, and `get_ratchet_history(id, offset, limit≤64)`, which returns config plus live `best_metric`, `best_record` and `improvements_count`.

### 5.2 Evidence and Gate 1 (`register`)

`evidence_kind == "ratchet"` requires all of:

- `verification == "verified"`
- `kind ∈ {algorithm, construction, infrastructure}`
- `artifact_path` matching `research/artifacts/[a-z0-9][a-z0-9-]{0,63}\.json`
- a stripped `formal_statement` of 1–32,768 B, which describes the equivalence statement
- the extra field `ratchet = {id, checker, metric, metric_value, reference_hash}`

`ratchet` must be present exactly when `evidence_kind == "ratchet"`. `checker` matches `[a-z0-9][a-z0-9_.-]{0,63}` (for example `keccak24-circuit-v1`). `reference_hash` is a sha256 hex digest. `metric_value` is a bounded integer.

**Large artifacts: bounded summary instead of raw bytes.** A ratchet's raw artifact never goes on chain: the canonical 24-round Keccak baseline netlist alone is 3,404,721 bytes, far above the 32 KiB `proof` and 64 KiB `evidence_json` caps. For `evidence_kind == "ratchet"`:

- `artifact_hash = sha256(raw artifact bytes)`, attested by the trusted verifier from `scripts/verify_ratchet.py`'s isolated run (raw artifacts up to 48 MiB). Duplicate fencing uses this hash, so an identical circuit or bytecode is still fenced.
- `proof` is a `ratchet-summary-v1` JSON object (≤ 32,768 B, `sha256(proof) == bundle_hash` as for every kind). Required fields: `format, ratchet, checker, metric, metric_value, reference_hash, artifact_sha256, artifact_bytes, artifact_path, statement`. Optional: `baseline_value, target, bytecode_sha256, report, source_excerpt, source_sha256, tools, boundaries`.
- `register` requires `ratchet/checker/metric/metric_value/reference_hash` to equal the `ratchet` claim (`metric_value` a real int), `artifact_sha256 == artifact_hash`, `artifact_path` and `statement == formal_statement` to match, and `1 <= artifact_bytes <= 48 MiB` ("exact ratchet summary required", "ratchet summary differs from the attested claim/artifact", "bounded raw ratchet artifact size required").
- The jury reads the summary (checker report, Yul/Solidity source excerpt for EVM targets), never megabytes of gate indices. A full 24-round Keccak submission with the real netlist hash registers, adjudicates and merges within the caps (tested).

Gate 1 has six checks:

1. `id` is configured.
2. `metric` equals the configured metric.
3. `checker` equals the configured checker ("ratchet checker mismatch").
4. `reference_hash` equals the configured reference hash ("ratchet reference hash mismatch").
5. The value respects the hard bound: `>= hard_bound` for minimize, `<= hard_bound` for maximize.
6. The value beats the live best by at least one step: `value <= best - delta` for minimize, `>= best + delta` for maximize.

Because the config is immutable, checks 3 and 4 at `register` hold for the record's whole life; a measurement against a different reference or by a different backend can never enter the frontier.

**Register never changes `best_metric`.** Otherwise an unmerged or rejected PR could grief the frontier by moving it. Tests cover rejected, expired and approved-but-unmerged rungs.

Ratchet records otherwise behave like formal results:

- duplicate fences on statement, artifact and bundle
- content ceilings
- `bands × 100` budget with the 80/20 split
- `verified_dependencies` on formal or ratchet records
- `verified_trunk_dependencies`

### 5.3 Gate 2: the parallel sybil-rung defense

`finalize` and `confirm_merge` re-check `ratchet_beats(cfg, metric_value, best_metric)` against the live best, just as `finalize` re-checks `_duplicate`. Suppose PR1 (38,000) and PR2 (38,100) both registered while best = 38,400, both passed adjudication, and PR1 merged first, so best = 38,000. PR2 then no longer beats 38,000 by 64. Whichever call happens next deterministically rejects PR2:

- `finalize` (from provisional)
- `confirm_merge` (from provisional)
- `confirm_merge` (from approved)

That call pays 0, releases its reservations and `author_active`, leaves best at 38,000, and replays idempotently. PR3 (37,800 ≤ 38,000 − 64) still succeeds and moves best to 37,800. One test covers all three paths.

**Known limit:** one improvement split into sequential rungs that merge in order (for example 38,000 → 37,840 → 37,680) pays every rung. The frontier gates stop only parallel or out-of-order rungs. The anti-splitting rule for sequential rungs is enforced by the merit jury (installment rule), and Phase B can raise `min_step_delta` per ratchet.

Superseded ratchet artifacts go to `rejected_bundles`, as v5 duplicates do. Their content stays owned by the rejected record. This is intended: the rung is gone, and resubmitting the same bytes cannot help.

### 5.4 Advancing the frontier (`confirm_merge` only)

After crediting an accepted ratchet record, `_advance_ratchet` re-asserts monotonicity, which cannot fail after Gate 2. It then writes `ratchet_history[id:n]` and sets `best_metric = metric_value`, `best_record = key` and `improvements_count = n + 1`.

### 5.5 Jury input

Ratchet submissions add `ratchet_frontier`, which holds config plus live best, to the merit payload. One rules sentence says that the contract alone enforces the bound, the step and the frontier. The jury judges the method's incremental value and must not re-derive metric claims. **This is a policy change** and needs a new policy hash.

## 6. Paged v5 → v6 migration

Constructor `paged_predecessor = {chain_id: 61999, address, count, pages, root}` replaces v5's constructor-only `predecessor` (pilot 1–16 records and policy cutover). Those code paths are removed from v6. `pages == ceil(count / 16)` and `count ≤ 4096`. The address must not be the contract itself or a separate `legacy_ledgers` entry.

- `count == 0`: requires `root == h_0`, and the ledger is migrated immediately.
- `count > 0`: the constructor reads the predecessor at `LATEST_FINAL` and requires `get_config()` to have `version == 5` with the same problem, repository and branch, and `count_contributions() == count`. It also refuses a policy-cutover source (`predecessor.version == 2`), because its semantic alias fences are not reconstructed. It requires every historical statement and proposition hash in the source's `legacy_ledgers` to be in the successor's `legacy_ledgers`. It then sets `migration_complete = False`.

**Read-only until complete:** these calls fail with "paged predecessor migration incomplete; ledger is read-only":

- `register`, `register_trunk_checkpoint` and `register_external_result`
- every impact write: `review_impact`, `challenge_impact`, `settle_impact`, `reconcile_impact_routes` and `settle_impact_routed`
- every attribution write, from `request_attribution` through `settle_attribution` and `expire_attribution`
- every author-claim write

Without this gate, settling an imported open reserve mid-migration would break the final parity check and leave the ledger stuck. `report_case` does not exist in v5 or v6. No active records exist during migration, so challenges and adjudication have nothing to act on.

**Hash chain:**

```
h_0 = sha256(utf8("open-research-v6-migration:" + lower(address) + ":" + str(count)))
h_i = sha256(utf8(h_{i-1} + canonical(page_i)))      # hex digests; root = h_pages
page_i = {"index": i, "items": [{"id", "record_hash", "impact_hash"}, …]}   # 16 per page, last may be shorter
record_hash = migration_digest(v5.get(id)),  impact_hash = migration_digest(v5.get_impact(id))
```

**`import_page(i, page_json)`** (verifier only). Checks run in this order, all before any write:

1. Pages arrive in order.
2. `page_json` is exactly canonical JSON.
3. The exact page shape and size are present.
4. On the last page, `h_i == root`.
5. `list_contributions(16i, 16)` ids, `total` and `next_offset` match the page.
6. On the last page, `count_contributions()` is unchanged.
7. Each `get(id)` and `get_impact(id)` hashes to the committed value.

Then each record is imported (§6.1). After the last page, `get_points(w)` must equal the predecessor's exactly, as canonical JSON, for every touched wallet: authors and impact recipients. Only then is `migration_complete = True`.

Because of steps 5 and 7, each page is fully determined by the finalized v5 state, so a wrong page fails immediately. Only a predecessor that changes mid-migration, or a wrong root, fails late, on the last page. Registrations are blocked meanwhile, so no credit can be issued on a half-migrated ledger. The remedy is to redeploy.

### 6.1 Record reconstruction (`_import_record`)

- **Supported:** only terminal v5 states (`credited`, `rejected`, `expired`) with exact v5 field sets and evidence field sets. Active records fail with "drain active claims before migration".
- **Content checks:** content digests, `sha256(proof) == bundle_hash`, scope (problem, repository, branch), claim uniqueness, verdict and challenge-history shape, and terminal verdict consistency.
- **Credited records:** budget follows the formula (formal `bands × 100`; notes use the legacy or current note formula, as in v5). Also checked: `initial_paid`, `impact_reserve`, `reserve_returned`, `credited_points` and the merge commit.
  - Settled reserves need a settled impact with matching `source_digest`, budget, `paid + returned == reserve`, and `recipient_allocations` routed only to `contributor` of already-migrated, credited records.
  - Unsettled reserves need `impact == not-requested` and no trunk dependencies. After migration they continue with `review_impact` and the original v5 bytes as witness (tested).
- **Accounting:** the effect is exactly v5's `confirm_merge` plus `_settle_reserve`, including impact routing to upstream wallets and accounts, the note count and the credited order. Credited order is the registration order (bounded prior context). Prior cards come from the full v5 evidence. An impact that equals the auto-settled reconstruction is stored as the marker.
- **Content fences:** replayed in registration order. An earlier owner of the same content must be an expired, unfenced claim, which is exactly what v5 admission required. `prior` is the inherited ceiling. `pending = started > finished`. `accepted`/`outcome` come from the final verdict. That is exact for the effective ceiling, because v5 clamps every round's verdict to the accepted ceiling.
- **Inheritance:** `inherited_records[key] = {predecessor, page, original_record_hash, original_impact_hash}`. Inherited records can never be adjudicated again.
- **The v5 ledger must be frozen by process from snapshot to cut-over.** An imported open reserve could otherwise be settled in both ledgers. The contract cannot enforce this across ledgers.
- **Not supported (operator must check before deploying):** v5 attribution corrections, external-author escrow and impact routed to trunk-only entries. These states make the final parity check or the allocation checks fail, so they cannot be imported silently.

## 7. Preserved v5 invariants (verified by v6 tests or unchanged code)

- **Gates kept:** verifier/executor separation, exact evidence binding, account-age gate, one active claim per GitHub account, claim-replay fence, and historical statement and proposition exclusions.
- **Content and duplicate fences:** content ceilings and anti-reroll fences (`_assert_content_available`, `_remember_merit`, content-ceiling clamp, challenge rules). Duplicate fences on statement, artifact and bundle, plus `rejected_bundles`.
- **Points rules:** note cap of 1 credited note per account, note bands of 25 points with a 75-point ceiling, formal bands of 100 points with the 80/20 split, the three-band impact ceiling, and non-recursive impact.
- **Unchanged code:** trunk checkpoints and cross-epoch royalty (tested with a ratchet downstream; credited ratchet records may also be trunk entries, because ratchets are reusable), attribution cases (`review_attribution` now takes a witness), author claims and federation accounting.
- **Fixed-budget identity:** `total_points + total_reserved_points == total_award_budgets` holds after each test flow that checks it.

## 8. ABI changes from v5

| Method | Change |
| --- | --- |
| constructor | `version: 6`, required cold `upgrader` (§11), optional `ratchets` (each pinning `checker` and `reference_hash`, §5.1), `paged_predecessor`, `initial_code_hash` and `freeze_on_deploy`. `predecessor` removed |
| `adjudicate` | `+ evidence_json`, returns the compact verdict + `round_reason` |
| `review_impact` | `+ evidence_json`, returns the impact + `round_reason` |
| `review_attribution` | `+ evidence_json` |
| `finalize` | returns `{id, status[, reason]}` |
| `confirm_merge` | accepts provisional-past-deadline, returns a status dict, supersedes cleanly |
| new | `release_unadjudicated`, `import_page`, `get_migration`, `get_prior_card`, `get_ratchet`, `list_ratchets`, `get_ratchet_history`, `upgrade_code`, `rotate_upgrader`, `freeze_upgrades`, `get_upgrade_state`, `list_contribution_summaries` (§12.1), `expire_challenge`, `expire_impact_challenge` (§12.2) |
| `challenge`, `challenge_impact` | each challenge entry also stores `at` (block time), used only by the challenge-review timeout |
| `request_author_claim` | v5's global 512-claim cap is replaced by at most 32 open (unsettled, unexpired) claims per external author (§12.3); `get_federation_state().limits.author_claims_live_per_subject` |
| `get` | compact record + `evidence_digest` + `prior_card` when credited |
| `get_provenance` | `declared` is `{mode, references}`. The full declaration is in the witness |

Worker and verifier changes (Phase C, `protocolVersion: 6`, Policy v8):

- Policy v8 keeps the v7 Lean pins and sets `checker` to `serialized-kernels-v1` (Lean only, no ratchets), `equivalence-ratchet-v1` (ratchets only) or `hybrid-lean-and-ratchet-v1` (both). Optional `ratchets` (≤ 32) use the contract's exact 8-field schema and become the v6 constructor's `ratchets`. Policy v8 requires a v6 deployment.
- A v6 deployment requires a cold `upgrader` (distinct from verifier and executor), may carry `pagedPredecessor`, `initialCodeHash` and `freezeOnDeploy`, and is checked against `contracts/research_v6.py`. `requireOpenNative` also reads `get_upgrade_state`: the live `current_code_hash` must be empty at revision 1 or equal the deployment's `codeHash`.
- Ratchet submissions (`evidence.kind == "ratchet"`, `evidence.ratchet = <id>`) send the raw artifact (≤ 48 MiB) to `scripts/verify_ratchet.py` under `TRUSTED_RATCHET_IMAGE`, with the native `get_ratchet(id)` config, which must equal the reviewed policy entry. The verifier also pre-checks the live frontier. The attested evidence carries the `ratchet` claim, `artifact_hash = sha256(raw)` and the bounded `ratchet-summary-v1` as `proof` (§5).
- The worker persists the exact `evidence_json`, passes it as the witness to `adjudicate` and `review_impact`, skips `begin_adjudication` at round 0, and calls `confirm_merge` directly after the window (`StudioAuthorityV6` binds the independent `adjudicate(id, round, evidence_json)` receipt). `finalize` runs only for rejected verdicts and for ratchet rungs that `get_ratchet` shows as superseded; those PRs are never merged. `review_impact` is skipped when `get_impact(id).status == "settled"` after merge. `release_unadjudicated` is used for a stale claim with no adjudication attempt, otherwise `release_unmerged`.
- `scripts/prepare-open-v6-migration.mjs` (`src/open-v6-migration.mjs`) captures a v5 ledger twice, writes `paged_predecessor.json` and canonical page files, and drives `import_page` in order. Its hash chain matches functions extracted from `contracts/research_v6.py`, bit for bit (tested).

## 9. Phase B: P-time equivalence checker backends

Both backends live in `ratchet/` and run in the pinned checker image (`github/RatchetV1.Dockerfile`) through `scripts/verify_ratchet.py`. They emit `metric_value` and `reference_hash`; the verifier compares both, plus `checker` and `metric`, with the contract's immutable ratchet config before it writes the `ratchet` attestation `{id, checker, metric, metric_value, reference_hash}`. The contract trusts only that attestation and its frontier gates (§5), never contributor prose.

Shared rules: inputs are strict JSON (UTF-8, duplicate keys, floats and NaN/Infinity rejected, size-bounded). Every solver call has a deterministic resource budget (CaDiCaL conflict budget, Z3 `rlimit`). Exhausting a budget, or a Z3 `unknown`, means "not judged", never a pass. A 60 s wall-clock backstop per Z3 call can only turn a run into `unknown`. Every `sat` answer is replayed concretely before it is reported as a counterexample. A model that does not replay is reported, and the run still fails.

### 9.1 `keccak24-circuit-v1` (`ratchet/keccak_miter.py`)

| Item | Specification |
| --- | --- |
| Artifact | `{format: "keccak24-circuit-v1", stages: [24 × {rounds: 1, gates, outputs}], boundaries?: [{stage, matrix, inverse}]}`. Stage inputs are wires `0..1599` (bit `64·(x+5y)+z`, FIPS-202 lane order). Gate `g` is wire `1600+g`. The only ops are `["XOR",a,b]`, `["AND",a,b]` and `["NOT",a]`, with integer operands `0 <= a < own wire id`, so cycles cannot be written. `outputs` has exactly 1,600 wire ids. Total gates are at most 250,000. OR, NAND, MUX, MAJ, LUT and CONST are rejected. Two-round stages are rejected, because their cones exceed the deterministic Z3 budget. |
| Boundary bases | Optional `M_i` for `1 <= i <= 23`: 1,600 rows of 400 lowercase hex characters (row `j` bit `k` means `v_j ^= u_k`), plus a contributor-supplied inverse. Both `M·M⁻¹ = I` and `M⁻¹·M = I` are checked with integer-bitmask products. `M_0 = M_24 = I` is fixed. |
| Theorem | For every stage `i` and every 1600-bit `u`: `Cand_i(M_i·u) = M_{i+1}·Round_i(u)`. By induction, the unrolled wire-to-wire circuit equals Keccak-f[1600] on every input. The unrolled circuit (without the `M_i`) is also simulated against the lane-level reference on 17 fixed states (zero plus 16 SHA-256-derived). |
| Proof 1 | CaDiCaL 1.9.5 (PySAT `Cadical195`): a Tseitin miter of the candidate against the bit-level reference netlist, cone-of-influence sliced, with incremental activation literals per 64-output group. UNSAT is required for all 1,600 output bits, under a budget of 2,000,000 conflicts per group. |
| Proof 2 | Z3 (`simplify; bit-blast; sat`): the candidate (Bool) against an independent 64-bit-lane BitVec model of θρπχι (`RotateLeft`, lane permutation, the round-constant BitVec), in 16-output groups with `rlimit` 200,000,000. This also proves that the bit-level reference netlist equals the lane-level FIPS-202 code. |
| Reference | `keccak_ref.py` is checked against both FIPS-202 zero-state permutation vectors, the FIPS-202 round-constant LFSR, `hashlib.sha3_256`, pycryptodome Keccak-256 and `keccak256("") = c5d246…a470`. |
| Metric | `and_gates`: every listed AND, dead or not, summed over all stages. The baseline is the canonical circuit (`baseline_circuit()`, netlist sha256 `99fe17bd…a374`), 24 × 1,600 = 38,400. |
| `reference_hash` | `sha256(canonical{checker, metric, round constants, ρ offsets, bit index, baseline netlist sha256, tool pins, group sizes, budgets})` = `7dab346df570d4f95eaab6abca9c1b420c47a9f3a8c39c07bb4cd0a01b0afa8e` (pin file `ratchet/targets/keccak24/keccak24.json`). |

### 9.2 `evm-equivalence-v1` (`ratchet/evm_disasm.py`, `symbolic_evm.py`, `bv2int.py`, `evm_miter.py`, `evm_gas.py`)

| Item | Specification |
| --- | --- |
| Artifact | `{format: "evm-equivalence-v1", target, bytecode, source?, compiler?}` (`source` + `compiler` are mandatory on `require_source` targets, §9.4). `target` names an enrolled directory in `ratchet/targets/`, and the verifier requires `target == ratchet id`. |
| Static gate | A linear, PUSH-aware scan over the whole runtime code. Code is 1..24,576 bytes (EIP-170). A truncated trailing PUSH is rejected. Every byte in opcode position, reachable or not, must be one of: STOP, ADD..SIGNEXTEND, LT..SAR, KECCAK256, CALLVALUE, CALLDATALOAD/SIZE/COPY, CODESIZE, CODECOPY, POP, MLOAD, MSTORE, MSTORE8, JUMP, JUMPI, PC, MSIZE, JUMPDEST, MCOPY, PUSH0..PUSH32, DUP1..16, SWAP1..16, RETURN, REVERT, INVALID. GAS, every environment/block/tx/storage/transient/log/call/create opcode, CLZ and every unassigned byte are rejected. Constant tables belong in PUSH immediates and are read with CODECOPY. CALLVALUE is the constant 0: the theorem is about calls with value 0 (STATICCALL semantics), and revm is called with value 0. |
| Symbolic machine | Exact Prague semantics on 256-bit Z3 terms, with concrete fast paths. Byte-addressed memory has word-rounded MSIZE and exact expansion gas. CALLDATALOAD/COPY zero-pad past the symbolic length `cds`, which is a 32-bit variable zero-extended (so `cds < 2^32`, which covers every realisable call). CODECOPY zero-pads past the code. SDIV has `/0 = 0` and `-2^255/-1 = -2^255`. SMOD is `SRem` (the sign of the dividend). ADDMOD/MULMOD use 512-bit `ZeroExt` intermediates. SHL/SHR/SAR handle shifts >= 256. EXP needs a concrete exponent. Branches fork only if both sides are feasible; a side is pruned only on UNSAT. Memory offsets, sizes, calldata offsets and jump targets must be concrete or provably single-valued, or the run fails closed. Limits: 1 MiB memory, 4 KiB hash input, 64 KiB return data, 200k steps per path, 2M steps in total, 1,024 paths. |
| KECCAK256 | Exact digests for concrete inputs (`keccak_ref.keccak256`, with the 0x01 pad). Each distinct symbolic input gets a fresh 256-bit variable, shared across both programs, with Ackermann axioms: sym/sym `bytes_i = bytes_j ⇒ k_i = k_j`, and sym/concrete `bytes_i = c ⇒ k_i = keccak256(c)`. Without the second axiom, `x==0 ? 0x290d… : keccak(x)` would yield a spurious counterexample at `x = 0` (tested). With both axioms the encoding is sound and complete for an uninterpreted hash. Collisions are not excluded, so collision-dependent equivalences fail closed. **Prove-and-share** (candidate run only): a symbolic input whose canonical bytes miss every key is compared with ≤ 4 reference inputs of the same size whose constant canonical bytes agree; if every differing 32-byte window is proven equal (QF_BV, rlimit 5M each, 200M per exploration of the candidate) under the independence slice of the candidate's path condition at the hash, the call reuses that reference digest variable (no new variable, no new axiom), else it takes a fresh variable as above (a program that used a multi-valued memory offset first tries its on-path match, `docs/design/bounded-offsets.md`). The slice is part of every pair query of that path, so equal inputs get one value in every model; verdicts are unchanged, only solver effort. |
| Theorem | For every calldata of every length `< 2^32`, with value 0 and sufficient gas: `ref_ok = cand_ok`, and when both succeed the return data have the same length and bytes (compared word-wise, which is exactly byte equality). Revert payloads are not compared. For every pair of reference/candidate paths, `pc_r ∧ pc_c ∧ axioms ∧ mismatch` must be UNSAT. |
| Decision | Z3 QF_BV first. If bit-blasting exhausts its budget (modular arithmetic, for example), Z3 runs on an exact BV→Int translation (`bv2int.py`): every rule is an identity on unsigned values, ring operations carry congruent representatives, and `mod 2^w` wraps are dropped only when interval bounds from variable widths and top-level conjunct facts (`x < c`, …) prove them redundant. Formulas containing > 256-bit division/remainder (the ADDMOD/MULMOD encoding) try the lifting first; both encodings are exact, so the order only affects speed. Byte-aligned `Concat`/`Extract`/`ZeroExt` shapes of one word (z3 rewrites `ZeroExt(256, w)` to `Concat(0, bytes)`) lift to one integer name, and a fact stated on any shape bounds all of them. **Modular normalization** (`normalize_mod`): inside `X mod q` (q a positive constant) every sub-term `Y mod q` is replaced by `Y` and coefficients are reduced mod q, after expanding `X` to a polynomial over atoms ordered by AST id (≤ 65,536 monomials of degree ≤ 64, otherwise the term is left as is, so squaring chains such as a Fermat inverse cannot blow up). For integers and q > 0, `(Y mod q) ≡ Y (mod q)` and `+ − ×` respect congruence, so the value of `X mod q` is unchanged in **every** model: the rewritten query is equivalent, not just equisatisfiable (randomized value-preservation test). Ring-equal residues (re-associated, lazily reduced MULMOD/ADDMOD chains, e.g. an NTT butterfly without per-layer reduction) then compare syntactically; a wrap `mod 2^256` (unbounded subtraction) is a different modulus and is never stripped, so wrapping candidates are not proven (tested). |
| Exploration | Branch feasibility, implication and single-value checks use the independence slice of the path (the conjuncts transitively sharing a variable with the queried condition). Dropping conjuncts can only turn `unsat` into `sat`, so feasibility over-approximates (explores more) and implication under-claims; neither can prune a real path. Pair decisions first try the unsat check on the slice around each side's last branch condition (any unsat subset of a conjunction proves it unsat), skip return words that are the identical term, and worst-case feasibility omits the Ackermann axioms when the path condition mentions no digest variable (every model extends with the real digests; witnesses are replayed anyway). |
| Counterexamples | Concrete corpus pre-check, then BV samples of the light path conjuncts steered by random byte assumptions (unsat-core pruned), with `cds <= 4096` and then `cds <= 32 KiB` (targets such as `ethfalcon-ntt64-norm-evm` need 8,196 calldata bytes), then the decision model and re-solves with the same bounds. Every candidate input is replayed in the interpreter and on revm. Only a real discrepancy is reported. |
| Metric | `exec_gas` (minimize): the exact worst-case frame gas over all *feasible* successful candidate paths. Each path's gas is an exact integer in the model: memory offsets, copy/hash/return sizes and EXP exponents are concretized per path, so no gas term depends on a symbolic value. Successful paths are visited in descending gas order. An UNSAT path condition (axioms plus true KECCAK256 facts added by refinement) is unreachable and skipped. `unknown` fails closed, because an undecided path could hide arbitrary gas. The first SAT path must give a calldata witness (preferring `cds <= 4096`, then `<= 32 KiB`, then `<= 1 MiB`) that succeeds with exactly that gas in the interpreter **and** on revm; a model that does not replay after 8 KECCAK256 refinements fails closed. The same rule scores the reference, which must equal `baseline_value`. A corpus-memorizing candidate (`calldata == valid[k] ? out[k] : reference(calldata)`) is equivalent, but it is scored by its fallback path, which costs the reference plus the lookup: on the `pq-tweakable-hash-chain-evm` test fixture, memorizing all 16 metric vectors gives a corpus maximum of 1,205 gas but a metric of 3,653 > 2,452 (tested; the KoalaBear variant memorizing the worst-case vector costs < 500 gas on it and scores 16,073 > 15,717). revm (anvil 1.7.1, `debug_traceCall` with a code override, Prague) measures `steps[0].gas − (steps[-1].gas − steps[-1].gasCost)`, which excludes intrinsic, calldata and EIP-7623 floor costs. Each corpus vector runs twice, and revm must agree with the model's outcome, return data and gas for both programs. The reference's symbolic worst case must equal the pinned `baseline_value`. |
| `reference_hash` | `sha256(canonical{checker, target, metric, metric rule ("exact worst case over feasible successful symbolic paths, witnessed concretely and on revm"), target.json sha256, reference bytecode sha256, corpus sha256, tool pins, theorem, limits and budgets})`. |

Enrolled launch targets (`ratchet/targets/*/target.json`; golden bytecode rebuilt byte-for-byte by `ratchet/targets/build_targets.py --check` with solc 0.8.37). Each folder ships only `Reference.sol`, `reference.hex` and `target.json`: no candidate solution of a launch target is published. Corpora and independent Python models are in `ratchet/evm_corpora.py`. Timings are full `verify_artifact` runs on an Apple-silicon laptop (exploration + Z3 + worst case + revm corpus cross-check).

| Target | Kernel (naive, readable Solidity) | Baseline (`exec_gas`) | `min_step_delta` / `hard_bound` | Symbolic shape | Reference self-check | `reference_hash` |
| --- | --- | --- | --- | --- | --- | --- |
| `ethfalcon-ntt64-norm-evm` `verify(uint256[64],uint256[64],uint256[64],uint256[64])` `0x71a98004` | ETHFALCON/FN-DSA q = 12289 kernel at n = 64: canonical s1, s2, c, hNtt; `ntt(s1−c) + ntt(s2)∘hNtt == 0` (two negacyclic forward NTTs, 384 butterflies, twiddles recomputed per call) and `‖s1‖²+‖s2‖² ≤ ⌊34034726·64/512⌋` (branch-free) | 365,268 | 3,650 / 12,000 | 260 paths (259 canonicity reverts, 1 success), 102,620 steps | 12.3 s | `6bc99c3c…db0b` |
| `mldsa-ntt64-norm-evm` `verify(uint256[64],uint256[64],uint256[64],uint256[64])` `0x71a98004` | ML-DSA (FIPS-204) q = 8380417 = 2^23 − 2^13 + 1 kernel at n = 64 over Z_q[X]/(X^64+1) (q − 1 = 2^13·3·11·31, so the 64-point negacyclic NTT exists natively): canonical z, cNtt, t1Ntt, wApproxNtt (any entry >= q reverts); centered ℓ∞ check ‖z‖∞ < γ1 − β = 2^17 − 78 = 130,994 (ML-DSA-44, branch-free flag, no extra paths); one forward negacyclic Cooley–Tukey NTT on z, twiddles from PSI = 1753^4 mod q (FIPS-204 ζ = 1753); accepts iff the norm check passes and `ntt(z)[i] ≡ wApproxNtt[i] + cNtt[i]·(t1Ntt[i]·2^13 mod q) (mod q)` for all 64 i (A = identity) | 231,892 | 2,300 / 10,000 | 260 paths | ~8 s | `1aae8090…3797` |
| `sphincs-fors-wots-evm` `verify(bytes32,bytes32,uint256,uint256,bytes32[70],bytes32[16],bytes32[8])` `0x920c83b2` | Fixed-shape SPHINCS+-style kernel over `Th = trunc_16(keccak256(pubSeed‖adrs‖m))`: FORS K = 10 × A = 6, WOTS w = 4 × 16 branch-free chains signing forsPk's top 32 bits, Merkle H = 8, top hash vs pkRoot. Reduced parameters, not a secure set | 138,223 | 1,380 / 8,000 | 5 paths, 129 symbolic Keccaks, 3,999 Ackermann axioms | 6.9 s | `399175f7…58f6` |
| `whir-pcs-fold-evm` `fold(bytes32,bytes32,uint256[5][8])` `0xc9bd4263` | One WHIR-style folding round over KoalaBear⁵ (X⁵+X²−1): 40 canonical limbs, 3 Fiat-Shamir squeezes (five 48-bit chunks mod p each), 8→4→2→1 fold (7 extension multiplications), transcript absorb | 127,842 | 1,280 / 3,000 | 44 paths (43 reverts, 1 success), 5 symbolic Keccaks | 2.6 s | `fbd19fd0…dde2` |
| `keccak24` (`keccak24-circuit-v1`, §9.1) — **closed: proved tight** (PR #8) | Full 24-round Keccak-f[1600] {XOR, AND, NOT} circuit | 38,400 AND gates | 64 / 1,600 | 24 one-round stages | — | `7dab346d…fa8e` |

Sizing (Falcon): n = 128 costs 799,452 gas, n = 256 1,737,838 gas and n = 512 3,756,810 gas; symbolic exploration takes 7.9 s, 23.9 s and 94.1 s **per program**, so a candidate run at n ≥ 128 does not fit the per-target budget (a lazy-reduction n = 128 candidate needed 33 s for the miter alone). n = 64 keeps every run near 10 s.

ML-DSA target (`mldsa-ntt64-norm-evm`): ML-DSA is an integer-only lattice signature. Hardware wallets and Secure Elements lack FPUs, which rules out FALCON-512 signing there, and SLH-DSA-128s signing takes ~2.1M hashes (~11 min on Secure Elements), so Ethereum CL discovery (ENR) and hardware-wallet signers converge on ML-DSA, whose main Ethereum bottleneck is onchain EVM verification gas. n = 256 exceeds the checker budget, hence the honest n = 64 name. Exact symbolic exploration gives 260 paths; the reference self-equivalence check takes ~8 s and a lazily reduced butterfly variant proves equivalent in ~12 s. `reference_hash` = `1aae809031db09aa3951f9f5ddc2fbad369d6f1cce1a1410cbcee3312e333797`.

Wave 4.1 targets (appended after the five live launch targets; enrolled in place with `ResearchV6.rotate_policy`, launch `reference_hash` digests unchanged). Both pin the optional `max_codesize` field in `target.json` (`evm_miter` rejects larger runtime code before any proof; the field is bound into `target.json` sha256 and so into `reference_hash`), keep their looped, scratch-memory baselines and Python models in per-target corpus modules (`ratchet/corpus_whir_coset8.py`, `ratchet/corpus_keccak_perm.py`), and are proven by the same pinned Z3 checker. `poseidon2` and `merkle` multiproof candidates were not enrolled: their genuine optimizations exceeded the checker's modular-normalization limits, so a better program could fail to prove.

| Target | Kernel | Baseline (`exec_gas`) | `min_step_delta` / `hard_bound` | `max_codesize` (reference size) | `reference_hash` |
| --- | --- | --- | --- | --- | --- |
| `whir-johnson128-coset8-evm` `foldCoset8(bytes32,bytes32,uint256[8],uint256)` `0xdebe7441` | Unconditional `Johnson-128` WHIR per-query kernel: k = 3 coset fold (8→4→2→1, 7 KoalaBear⁵ multiplications) + sumcheck flag over packed words (5 canonical 32-bit limbs, top 96 bits zero), keccak Fiat-Shamir | 62,699 | 630 / 1,500 | 2,048 B (1,022 B) | `cdc17dfc…7807` |
| `shake256-keccak-perm-evm` `permute(uint256[7],uint256)` `0x99319c97` | Raw FIPS-202 Keccak-f[1600], 3 rounds from `roundOffset ∈ {0, 3, …, 21}` over lanes packed 4 per word (SHAKE256 core for NIST-profile hardware-wallet signatures) | 71,420 | 720 / 2,000 | 2,048 B (1,490 B) | `5516116a…a3d3` |

`keccak24` uses `min_step_delta` 64 and `hard_bound` 1,600, so multi-round algebraic decompositions below 20,000 AND gates are never artificially blocked.

Checker capability (benchmarked locally, never shipped): a lazily reduced NTT butterfly (no per-layer `mod`) on the n = 64 Falcon kernel passes the full check in 19.4 s (Z3 8.4 s; the arithmetic pair is decided by the lifting after modular normalization); a one-`mod`-per-limb extension multiplication on the WHIR kernel (127,842 → 90,882 gas, −29 %) in 4.9 s; a fixed-arity tweakable-hash rewrite of the SPHINCS kernel (→ 116,500 gas, −16 %) in 6.7 s. A select written as `mul` by a 0/1 bit over 256-bit words is **not** decided within budget and fails closed: contributors should prefer AND/XOR masks. Test fixtures (`tests/fixtures/ratchet/`): one mild 1–5 % candidate per launch target (Falcon 359,764, ML-DSA 223,625, SPHINCS 132,073, WHIR 121,633 gas), adversarial variants (off-by-one range checks, an ML-DSA centered-norm edge off-by-one and missing 2^13 rescale, a missing leaf-index check, a WOTS digit off-by-one, a wrong twiddle schedule, the LeanPcs reduction-sign slip, rare trigger backdoors), each rejected with a replayed counterexample, and a synthetic n = 8 lazy-NTT pair (plus a wrapping variant that must not prove). The former micro-targets `koalabear-ext5-mul-evm` (15,717 → 1,034 gas) and `pq-tweakable-hash-chain-evm` (2,452 → 804 gas) are now test fixtures only (`tests/fixtures/ratchet/`, loaded by adding that directory to `evm_miter.TARGET_ROOTS`); their reference hashes `fed50385…0356` and `4357990a…036a` are unchanged.

Note on the KoalaBear modulus: `LeanPcs8288Verifier.sol` documents `X^5 + X^2 − 1`, the polynomial used here. Its `fp5Mul`/`foldButterfly` compute `r2 = c2 − c5 − c7 − c8`, but reduction modulo `X^5 + X^2 − 1` gives `r2 = c2 − c5 + c7 + c8`. The fixtures `tests/fixtures/ratchet/koalabear-ext5-mul-evm/attacks/leanpcs-r2-formula.yul` and `tests/fixtures/ratchet/launch/whir-pcs-fold-evm/attacks/wrong-reduction-sign.sol` reproduce that sign pattern, and the checker rejects it with a replayed counterexample. The verifier in `evm-leanpcs-verifier` should be checked against an independent reference.

### 9.3 Verifier and image

`scripts/verify_ratchet.py --checker C --artifact A.json --ratchet-config CFG.json [--local-dev]` follows `verify_full_lean.py`. In production mode it uses `TRUSTED_RATCHET_IMAGE` (`[name@]sha256:…`, `--pull=never`), `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --user=65534:65534`, CPU, memory, pids, file-size and nofile limits, a noexec tmpfs, the artifact mounted read-only, and the protocol commit's `ratchet/` mounted read-only at `/trusted/ratchet`. stdout is capped at 256 KiB and stderr at 32 KiB. In the container, `run.py` refuses to run unless z3, PySAT and anvil report their pinned versions. Only this mode emits `production_verified: true, verification: "verified"`. `--local-dev` runs the same checker in-process and always emits `production_verified: false`. The image is Ubuntu 24.04 at a pinned digest, with Python 3.12, hash-locked wheels (`z3-solver==5.5.0.0`, `python-sat==1.9.dev25`, `six==1.17.0`, `--require-hashes`), and the Foundry v1.7.1 tarball checked against its sha256 `cf7e688e…c88b`. It runs as `USER 65534:65534`.

### 9.4 Epoch 2: upstream-pinned targets with reproducible source (`require_source: true`)

The seven targets above are **Epoch 1 — synthetic calibration kernels**: reduced, repo-authored references (n = 64 NTTs, reduced SPHINCS+-style parameters, one WHIR fold, a 3-round Keccak slice). They stay live on the ledger with unchanged `reference_hash` digests, but they are not upstream code and their records do not transfer upstream as-is (`vault: ratchet-vs-upstream-2026-12-06`). `keccak24` is **closed**: the merged research note PR #8 shows 1,600 ANDs per round are necessary in the 1-round staged format, so 38,400 is optimal there.

**Epoch 2 — upstream-pinned production targets.** A target opts in with optional `target.json` fields, all bound by `target_json_sha256`:

| Field | Rule |
| --- | --- |
| `require_source` | `true` (only value allowed). Adds `'solc': '0.8.37+commit.f401782d'` to the descriptor `tools` and a `source_rule`, so the compiler pin is part of the target's `reference_hash`. Epoch 1 descriptors are byte-identical to before (asserted in `tests/test_ratchet_epoch2.py`). |
| `upstream` | `{repository: "owner/name", commit: 40 lowercase hex, path, function, license}`; requires `require_source`. `Reference.sol` must be upstream's code at that commit, verbatim, behind a thin external wrapper that keeps upstream's data layout. |
| `limits` | Optional bounded overrides `{steps_path <= 2,000,000, steps_total <= 8,000,000, hash <= 16,384, memory <= 4 MiB}` (each `>=` the default). When present, the resolved values replace the defaults in the descriptor's `limits`. |

On a `require_source` target the artifact must carry non-empty UTF-8 `source` (<= 65,536 bytes) and `compiler = {language: "Solidity" | "Yul", optimize: bool, optimize_runs: 1..1,000,000, via_ir: bool, contract?: identifier}`. Before any solving, `evm_miter.check_source` runs the pinned solc (`RATCHET_SOLC=/opt/foundry/bin/solc` in the image, sha256-checked at build) with `--standard-json` on stdin: one source file, no import callback, `evmVersion: prague`, the optimizer settings, and for Solidity `viaIR` and `metadata {bytecodeHash: none, appendCBOR: false}`. The runtime code (Solidity: `deployedBytecode` of the single contract with code, or `compiler.contract`; Yul: the top-level object's code) must equal `bytecode` byte for byte; a missing solc, a different solc version, a compile error, an ambiguous contract, unlinked libraries or any byte difference is a `RatchetError`. The equivalent CLI (`solc --evm-version prague --metadata-hash none --no-cbor-metadata [--optimize --optimize-runs N] [--via-ir] --bin-runtime`, or `solc --strict-assembly --evm-version prague [--optimize --optimize-runs N] --bin` for Yul) is reported in `report.source.cli`; `tests/test_ratchet_epoch2.py` checks both encodings agree and that every enrolled reference rebuilds exactly. `pnp ratchet-init` starts Epoch 2 artifacts from the upstream source and its settings, `pnp check` rebuilds locally, and `pnp export-source` emits the verified source for an upstream PR.

Enrolled Epoch 2 targets (ZKNoxHQ/ETHDILITHIUM `exp/packed-verifier` @ `f85ca80c446c2d59fcd68b5efe565275599bb1f9`, MIT; compiled like upstream: `--via-ir --optimize --optimize-runs 1000000`; each has exactly one successful symbolic path and input-independent gas, so baseline = symbolic worst case = revm):

| Target | Upstream function | Baseline (`exec_gas`) | `min_step_delta` / `hard_bound` | `reference_hash` |
| --- | --- | --- | --- | --- |
| `mldsa-nttfw256-packed-evm` `nttFw(uint256[64])` `0x5b69892b` | `src/ZKNOX_NTT_dilithium_mont.sol` `nttFwMontPackedFused` + `_fwTableMont`: n = 256 forward NTT, 4 × 64-bit lanes per word, canonical lanes in (else revert), upstream's lazy lanes out | 48,810 | 490 / 6,000 | `18a7f5df…59fc` |
| `mldsa-nttinv256-packed-evm` `nttInv(uint256[64])` `0xb67233f5` | `nttInvMontPackedRawFused` + `_invTableMont`: n = 256 inverse NTT, lanes < 2^52 in, canonical lanes out | 52,828 | 530 / 6,000 | `98637628…5ce7` |
| `mldsa-unpackz256-packed-evm` `unpackZ(bytes32[72])` `0x7bdef709` | `src/ZKNOX_dilithium_core_packed.sol` `unpackZPacked`: 2,304-byte z decode to packed lanes + strict `‖z‖∞ < γ1 − β` flag (no revert path) | 76,592 | 770 / 6,000 | `0ed55cdf…3dd3` |

Benchmarks (local, never shipped; candidates kept outside the repo): unrolling pass B with literal twiddles plus an in-place pass C proves equivalent in 9.7 s (forward, 45,729 gas, −6.3%) and 7.6 s (inverse, 50,211 gas, −5.0%); a ×4 unroll of the z decoder proves in 3.0 s (72,757 gas, −5.0%). Test fixtures (`tests/fixtures/ratchet/epoch2/`) carry only ~1–2% tweaks. Rewrites that keep arithmetic terms identical (scheduling, unrolling, tables, memory layout) prove in seconds; rewrites whose equality depends on value bounds (an `or` → `add` lane repack, lazy-reduction changes) did not prove within ~12 minutes, so the forward target pins upstream's exact lazy output.

Checker upgrades shipped with Epoch 2 (no `reference_hash` input changed; every Epoch 1 digest is bit-for-bit identical):

- **KECCAK256 preimage canonicalization** (`ratchet/bitcanon.py`, used by `Shared.keccak`/`Shared.axioms`). Each symbolic preimage byte is rewritten to a canonical AST by exact identities only: Extract/Concat/ZeroExt/constant-shift flattening with merging of adjacent slices; Extract pushed through `and`/`or`/`xor`/`not` with known-zero/known-one bit analysis; `add` of provably bit-disjoint operands treated as `or`; other `add`/`mul`/`sub` rebuilt at width h + 1 over canonical low bits (z3's own simplifier narrows `(x*y) << 128` to a 128-bit product, which is why realigned candidates used to miss); commutative operands sorted, then `z3.simplify`. Digests are keyed by canonical bytes, so two programs that hash equal byte sequences share one digest variable and need no Ackermann axiom; axioms with canonically identical premises are simplified and constant-conflicting premises dropped. Bounded (depth 150, 200k nodes per byte), falling back to the plain term. A reference that hashes two stored words against OR-, ADD-, XOR- and split-mask-realigned candidates went from `unknown` after 7–66 s to a pass in 0.10–0.16 s (1 hash, 0 axioms); a one-bit change is still a replayed counterexample. 1,200 random canonicalizations are checked valid in Z3 (`tests/test_ratchet_canon.py`).
- **bv2int packed-lane rules.** In addition to the existing `<< c`, `LShR(x, c)` and low/high masks: `or`/`xor`/`add` of provably bit-disjoint operands lift to an exact integer sum (no wrap), and a contiguous middle mask lifts to `((x div 2^b) mod 2^n) · 2^b`. Differential fuzz (`tests/fuzz_bv2int.py`) over 3,200 random QF_BV formulas mixing shifts, masks, disjoint `or`, `add`/`mul`/`urem`, Extract/Concat and packed-word equalities: 2,994 agree, 206 `unknown`, **0 unsound** `unsat`, 0 bad models (2,261 models replayed); with the disjointness check deliberately broken the fuzz finds unsound verdicts, so it has teeth.
- **Per-target `limits`** (§ above) and `require_source` compilation.
- Not changed: return-data and MLOAD byte terms are still compared un-canonicalized; value-bound-dependent rewrites (`or` → `add` repacks whose disjointness follows only from input ranges) still exceed the budget.

Not enrolled, with measured reasons: nconsigny/SPHINCS-@61b63f1a **C13** (106,672 gas on anvil with the repo's real 3,688-byte signatures; `--via-ir` only) and **leanSphincs-s**: the branchless Merkle swap writes memory at offsets taken from digest bits (136 hash-derived offsets for C13) and WOTS chain lengths are hash digits (8^43 paths), which the path-based checker cannot explore; no branch-free formulation exists upstream. ZKNox `useHintPacked`/`decompose` exceeds 1,024 paths (`if hb` per hint nibble); Fireblocks `useHintSwar` indexes a table by hint bits (symbolic memory offset). `SampleInBall` needs the Keccak-f helper and is out of scope. ETHFALCON (`012e0807`) packed product: best provable change ~0.3%, below one minimum step.

### 9.5 `evm-staged-keccak-v1` (`ratchet/evm_staged_keccak.py`): the full 24-round Keccak-f[1600] helper (Epoch 2)

Both ZKNox ETHFALCON (`ZKNOX_shake_fast.sol`) and Fireblocks evm-ml-dsa-verifier (`FastKeccak170.sol`) compute SHAKE128/SHAKE256 by `STATICCALL`ing a standalone EIP-170 helper contract that permutes 800 bytes of clean lanes (word i = `ZeroExt(192, lane i)`, i = x + 5y) and returns the 800-byte encoding of Keccak-f[1600] (`KECCAK256` hardcodes Ethereum padding, so SHAKE needs the raw permutation). 24 rounds are far too deep for one symbolic miter, so this target gets its own checker that proves the permutation compositionally from contributor-declared cut invariants.

| Item | Specification |
| --- | --- |
| Target | `keccak-f1600-24r-evm`, Epoch 2, `require_source: true`. Reference = ZKNox's helper verbatim: `ZKNoxHQ/ETHFALCON@012e08074e8c1a2b79b046ac8eac740122ec3a73` `test/f1600_zknox.hex` (23,846 bytes, MIT), rebuilt byte for byte by upstream `pythonref/gen_keccak_helper.py`, pinned as `Reference.py` with `reference.compiler = {"language": "Python3"}` and its cuts as `reference_cuts.json` (sha256 bound in `target.json`). Baseline 40,948 `exec_gas` (Fireblocks' `f1600_170.hex`: 41,373), `min_step_delta` 410, `hard_bound` 12,000, `reference_hash` `e5607ab7…ce80`. |
| Artifact | `{format: "evm-staged-keccak-v1", target, bytecode, cuts: [I_0, …, I_S], source?, compiler?}` (`source` + `compiler` mandatory here). `compiler` is exactly `{"language": "Python3"}` (a pure-Python generator, static import/name allowlist, run as `python3 -I -B` with a clean env, empty cwd and CPU/file limits; its stdout is the bytecode hex) or the §9.4 solc block. Any byte difference is a `RatchetError`. |
| Cuts | 2..25 objects `{pc, visit?: 1..32, msize: multiple of 32 <= 65,536, stack: [word…], mem: [{off, word}…] (sorted, non-overlapping, below msize), rounds: 1..4}`; `rounds` is required on every cut except the last (the exit) and forbidden there, and the rounds sum to 24. `word` = `"any"` \| `{"const": "0x…"}` \| `{"sublanes": [q0, q1, q2, q3]}` (q0 = bits 0..63) \| `{"rep": {"lane", "copies"?, "rotl"?, "xor"?}}`; `sublane` = `"any"` \| `"zero"` \| `{"const"}` \| `{"lane": i, "rotl"?, "xor"?}`. Every cut must mention all 25 lanes and every cut `pc` must be an instruction offset of the bytecode. Undescribed words, sublanes, memory bytes below msize and (from stage 0 on) the calldata are fresh variables, so no stage can rely on a fact the previous stage did not prove. |
| Theorem | For every 800-byte clean-lane calldata u, value 0: the code never reverts or traps, `RETURN`s exactly `clean800(Keccak-f[1600](u))`, and uses at most `metric_value` Prague frame gas. `KECCAK256` is not admitted. |
| Proof | Cut-point induction: entry (initial state → `I_0(u)`), every stage s (`I_s(w)` → `I_{s+1}(KeccakRounds(w, R_s, r_s))`) and exit (`I_S(w)` → `RETURN clean800(w)`); halting elsewhere must be infeasible. Every obligation is a bit-vector miter proven UNSAT twice, independently: CaDiCaL 1.9.5 on a Tseitin CNF (4,000,000-conflict budget per query) and Z3's bit-blaster + SAT (`rlimit` 400,000,000), both after the exact `x * CONST` → sum-of-shifts rewrite. SAT models are replayed concretely; budget exhaustion is "not judged". |
| Metric | Each segment path has an exact Prague gas cost (msize is pinned at every cut); `metric_value` = entry + Σ stage + exit worst cases. revm (anvil) must agree on 16 fixed clean-lane states: correct output, gas never above `metric_value`, and the maximum measured gas equal to it. |
| JS layer | `src/ratchet.mjs` checks only the static shape (format, target, lowercase hex <= 24,576 bytes, 2..25 cuts with pc/msize/stack/mem, rounds 1..4 summing to 24 and none on the last cut, source <= 65,536 UTF-8 bytes, compiler block). The on-chain summary nests the compiler under `tools.compiler` (`{language: "Python3", python3: "3.12"}` or the solc block plus its pin) and never emits a top-level `compiler` or `cuts` key, because ResearchV6 accepts only `RATCHET_SUMMARY_REQUIRED ∪ RATCHET_SUMMARY_OPTIONAL`. `pnp ratchet-init` starts from the reference bytecode, generator and cuts; `pnp check` rebuilds a Python3 source through the checker's own sandboxed runner (or solc), then runs `scripts/verify_ratchet.py --checker evm-staged-keccak-v1 --local-dev` when python3 + z3 + python-sat + anvil exist; `pnp export-source` writes the verified source (`.py` for Python3). |

**Enrollment status.** The target is pinned in the checker but **not yet enrolled** on the live ResearchV6 ledger `0xb8b9102D…`; it does not accept rungs until `rotate_policy` appends it under a new policy hash (11 ratchets). This supersedes the §9.4 note that `SampleInBall`-style Keccak work is out of scope: the helper itself is now the target.

## 11. GenVM in-place upgradability (`gl.storage.Root`)

GenVM keeps the contract code in `Root.code` and locks the root, `code`, `locked_slots` and `upgraders` slots by default (`Root.lock_default()`). At the start of each write transaction GenVM reads `Root.upgraders`: a listed sender may write any slot, including `code`; anyone else is refused on locked slots. ResearchV6 uses that mechanism with one extra rule: the only upgrader is a **cold** key.

| Item | Rule |
| --- | --- |
| Constructor | `upgrader` is required: a nonzero wallet that is neither `verifier` nor `executor` (case-insensitive). The verifier and executor keys live in CI secrets, so they can never rewrite code or the upgrader list. Optional `initial_code_hash` (lowercase sha256 hex of the deployed source, default `""`) and `freeze_on_deploy` (strict bool, default `false`). Root.upgraders is set to exactly `[upgrader]`, or left empty when frozen on deploy. `code_revision = 1`. |
| `upgrade_code(new_code: bytes, expected_code_hash)` | Upgrader only, not frozen. `1 <= len(new_code) <= 524,288` and `sha256(new_code) == expected_code_hash` (lowercase hex). Replaces `Root.code` (`truncate` + `extend`), increments `code_revision` and records `current_code_hash`. Storage is untouched. Returns `{code_revision, current_code_hash}`. |
| `rotate_upgrader(new_upgrader)` | Upgrader only, not frozen. The new key must be a nonzero wallet distinct from `verifier`, `executor` and the current upgrader. Root.upgraders becomes exactly `[new_upgrader]`; the old key loses authority in the same transaction. |
| `freeze_upgrades()` | Upgrader only, not frozen. Empties Root.upgraders and sets `upgrades_frozen`. With no upgraders GenVM refuses every later write to the locked code and upgrader slots, so this is irreversible; the ledger keeps working. |
| `get_upgrade_state()` | `{upgrader, upgrades_frozen, code_revision, current_code_hash}`. `get_config()` still returns the deploy-time configuration. |
| Storage layout rule | New code runs over the existing storage without `__init__`. It MUST keep every existing field declaration in the same order with the same type. New state goes into the reserved final map `extra_state: TreeMap[str, str]` (namespaced keys such as `"v6.1:..."`) or into fields appended after it. Never insert, remove, reorder or retype a field. |

Tests (direct VM): a v6.1 build that adds a view and an `extra_state` writer is installed with `upgrade_code`, then loaded over the same storage. Every record, impact, points view, ratchet config/state/history, listing and migration view is identical before and after. The upgraded code then adjudicates and merges a pending ratchet rung (the frontier moves to the new best) and writes `extra_state`. Also tested: constructor validation, hot-key rejection (verifier, executor, stranger), sha256 and size mismatches, rotation (the old key is refused afterwards), and freezing (every upgrade path is refused for every sender, `Root.upgraders == []`). Direct mode does not enforce GenVM's locked-slot rule itself, so the contract's own upgrader checks are what these tests exercise.

## 10. Verification run (Phase A)

- `GENVM_VERSION=v0.2.16 genvm-lint check contracts/research_v6.py`: passed with no errors or warnings (57 methods: 31 view, 26 write).
- `pytest tests/direct -q`: 410 passed, 3 skipped (344 existing + 66 new v6 tests).
- `npm test`: 640/640 pass with the shared `node_modules`. No JS changes in Phase A.

## 12. Phase D: contributor fixes on v6, single-RPC listing, challenge timeouts

`origin/main` through `#132` (contributor papercuts, `pq-evm-blueprints#108`) is merged. Its five fixes apply to protocol 6 and Policy v8:

- **Stale-claim notices.** The v6 3-transaction path now ends in the same `completeOpenContribution` step as v5, so after `confirm_merge` the worker notifies sibling PRs whose signed claim used the old base. The notifier is best effort and never fails a completed merge.
- **Points clarity.** v6 reports carry `walletTotalPoints`, `prCreditedPoints` and `prAwardBudget`. When `confirm_merge` auto-settles a zero-dependency reserve, `credited_points = initial_paid + returned = award_budget`, so `prCreditedPoints == prAwardBudget`.
- **Exact length errors.** Ratchet artifact (3..50,331,648 bytes), summary (3..32,768 bytes) and ratchet id (1..64 chars) errors report `(min..max, got N)`. `docs/FULL-LEAN.md` lists the `ratchet` limits next to the `formal` ones.
- **Ratchet preflight.** On Policy v8, `openBuildPlan` returns `{needs_lean, needs_ratchet}`. Ratchet PRs pull only the ratchet image, formal PRs only Lean, notes neither; on any doubt both are built. v5–v7 keep the exact `{needs_lean}` shape. `github/build-ratchet-v1.sh` pulls the sha256-pinned `RATCHET_V1_IMAGE` or builds `github/RatchetV1.Dockerfile` and exports `TRUSTED_RATCHET_IMAGE`; `.github/workflows/publish-ratchet-v1.yml` publishes `ghcr.io/muncleuscles/open-math-ratchet-v1`. The image holds tools only: `ratchet/` is mounted read-only from the protocol commit, so checker code changes need no rebuild unless a pin changes. `open-preflight.mjs` reads ratchet artifacts up to 48 MiB, requires the native `get_ratchet` config to equal the reviewed policy entry, runs the pinned checker on the exact prepared bytes (`runIsolatedRatchet`, shared with the worker) and reports the metric against the live best under the same `8/h` completed-check-run quota. `scripts/render-open-workflows.mjs` adds a ratchet image step to `research.yml` and renders `preflight.yml` from the protocol pin **only** for Policy v8; v5/v6/v7 output is byte-for-byte unchanged (tested).
- **Paced listing.** See §12.1.

### 12.1 `list_contribution_summaries(offset, limit) -> dict`

View; `0 <= offset`, `1 <= limit <= 64`, strict ints. Returns `{total, offset, limit, next_offset, items}`. Each item is `{id, record, inheritance}`, where `record` is exactly `get(id)` (compact header, `evidence_digest`, and `prior_card` when credited) and `inheritance` is exactly `get_inheritance(id)`. A full 45-record page of migrated records is under 4 KB per record in direct tests. On protocol 6, `pnp list` makes exactly one RPC per page instead of `1 + 2N` reads. Titles are not stored on chain (`title: null`); `claim` and `formal_statement` are 600-character prior-card excerpts.

Migrated v5 records keep their original `contract` and `policy`. Clients validate them against the deployment's `pagedPredecessor` (v6 inheritance shape `{inherited, predecessor, page, original_record_hash, original_impact_hash, record_hash}`). `record_hash` is `migration_digest` of the **stored** record, so clients strip the view-only `evidence_digest` and `prior_card` before hashing (`openStoredRecord`). Before Phase D, `pnp list`/`show` and v6 dependency resolution rejected every migrated record as a foreign contract.

### 12.2 Challenge-review timeout

`CHALLENGE_REVIEW_TIMEOUT = 7 days`. Anyone can challenge, and a challenge's text reaches the jury, so an injected or otherwise unreviewable challenge could previously leave an accepted record `challenged` until the executor gave up with `release_unmerged`. That expired the work and left its content fence pending forever. The same applied to impact challenges, which also stranded the 20% reserve.

- `expire_challenge(key, expected_round)`: executor only, not inherited records, status `challenged`, `begin_adjudication(expected_round)` persisted and the round not finished, `now >= challenges[-1].at + timeout`. It closes the round exactly like an unupheld challenge: verdict and bands unchanged, `_remember_merit` resolves the pending content fence, a `{challenge_upheld: false, timed_out: true}` review is appended, status returns to `provisional` with a fresh window.
- `expire_impact_challenge(downstream, expected_round)`: executor only, after migration, status `challenged`, same timeout. Allocations stay, status returns to `provisional` with a fresh window, so `settle_impact` can release the reserve.

Executor retries remain available until the timeout. A legitimate challenge that never obtains a valid review is dismissed after the timeout; the challenger can appeal through native consensus during each review.

### 12.3 Author-claim capacity

`request_author_claim` keeps an `extra_state["author-claims-live:" + subject]` index (no storage-layout change) and refuses a new claim only while the author already has 32 open (unsettled and unexpired) claims. Junk claims expire within 24 hours, so capacity returns without an upgrade. Residual: an attacker paying for 32 transactions a day can keep one author's queue full; there is no permanent lockout.

## 13. Independent adversarial red-team audit (Phase D)

A fresh-context subagent was told to break, desynchronize or reward-hack `contracts/research_v6.py`, `ratchet/`, and the JS worker/verifier/preflight/migration paths, with PoCs outside the repository. Results and dispositions:

| ID | Severity | Finding | Disposition |
| --- | --- | --- | --- |
| F1 | High | v6 could not read or depend on migrated v5 records (`predecessor` is forbidden on v6; inheritance hashed the decorated `get()` view) | Fixed: paged-predecessor inheritance branch plus `openStoredRecord` (§12.1). Tests: `tests/wave4-phase-d.test.mjs`, direct `test_list_contribution_summaries_covers_migrated_records_with_exact_inheritance` |
| F2 | Medium | Any wallet could fill the global 512 author-claim cap with junk nonces, permanently | Fixed (§12.3). Test: `test_redteam_author_claims_cannot_be_exhausted_by_junk_nonces` |
| F3 | Medium | A challenged impact review had no exit; the reserve stayed in `total_reserved_points` | Fixed: `expire_impact_challenge` (§12.2). Test: `test_redteam_unreviewable_impact_challenge_times_out_and_reserve_settles` |
| F4 | Medium | An injected challenge could force an accepted record to expire, with a permanently pending fence | Fixed: `expire_challenge` (§12.2). Test: `test_redteam_injected_challenge_cannot_strand_an_accepted_record` |
| F5 | Low/Med | A failed round-0 `adjudicate` reverts all state, so on chain it is indistinguishable from "never sent"; `release_unadjudicated` could then free the fence for a re-roll | Trusted-executor invariant; a reverted transaction cannot leave on-chain state. The worker journals each `adjudicate` intent before broadcast and keeps failed receipts, and `openReleaseMethod` sends `release_unmerged` once any `adjudicate-r*`/`begin-adjudicate-r*` stage exists (tested in `tests/open-v6-worker-and-migration.test.mjs`). Not a contract change |
| F6 | Low | EVM miter treats every failure (REVERT, INVALID, stack/jump faults) as one outcome and ignores revert payloads and failure-path gas | By design for `evm-equivalence-v1`: the theorem is "same success flag and identical success returndata" (`reference_hash` descriptor). Callers that distinguish failure kinds need a new checker version and reference hash |
| F7 | Low | A real difference needing 4,097..1 MiB of calldata was reported "not judged" | Fixed: the miter re-solves within `MAX_REPLAY_CALLDATA` and replays. Test: `test_redteam_difference_needing_more_than_4096_calldata_bytes_is_a_replayed_counterexample` |
| F8 | Medium | `pnp list` threw on every v6 record (`JSON.parse(e.context)` on a compact header) | Fixed: single-RPC v6 listing (§12.1) |
| F9 | Medium | Hosted preflight capped artifacts at 32 KB and always used Lean | Fixed (§12). Test reads a real 3.5 MB ratchet artifact through `inspectPreflightPR` |
| S1 | Low (suspected) | One wallet can open many attribution cases toward the 512 global cap | Open: same shape as v5; requires paying per case and each case expires. Track for a per-wallet cap in a follow-up upgrade |
| S2 | Low (suspected) | `register` did not reject IDs already used by trunk entries | Fixed: `register` rejects `key in trunk_entries`. Test: `test_redteam_register_rejects_ids_that_collide_with_trunk_entries` |
| S3 | Low (suspected) | Migration can stay read-only if the v5 source changes mid-import (no abort) | Accepted: the v5 ledger must be frozen during import (operator runbook); a stuck import is fail-closed and fixable by redeploying with a fresh capture |
| S4 | Low (suspected) | Tracker, hint and preflight comments were found by marker text from any author | Fixed: `botComment` requires `user.type == "Bot"` in all four lookups. Tests in `tests/wave4-phase-d.test.mjs`, `tests/contributor-papercuts.test.mjs`, `tests/open-preflight-and-risks.test.mjs` |
| S5 | Low (suspected) | Symbolic-EVM forks queue before the 1,024-path limit is checked | Accepted: memory only, still fails closed |
| — | Cosmetic | A JSON integer beyond Python's int-string limit raised `ValueError` | Fixed: `strict_json` raises `RatchetError`. Test: `test_redteam_oversized_json_integer_is_a_ratchet_error` |

Checked and sound by the auditor (reproduced with PoCs): witness binding across records, rounds, PRs and tracks; `author_active` and `merit_content` fences on every terminal path, including superseded ratchet rungs; `total_points + total_reserved_points == total_award_budgets` across auto-settle, dependency settle, trunk royalty, escrow, attribution and migrated records; upgrader separation and in-order `import_page`; the keccak miter against every smuggling class listed in its mandate; `symbolic_evm` against revm (Prague) on 1,800 random programs and 87 memory edge cases (MCOPY memmove, MSIZE, zero-size accesses at offset 2^200, SDIV/SMOD, SIGNEXTEND, SAR/SHL/SHR, BYTE, ADDMOD/MULMOD, reads past calldata/code end) with zero mismatches; `bv2int` on about 13.9k random conjunctions plus 22 targeted 256-bit wrap traps with no unsound `unsat`; worst-case gas hiding behind KECCAK branches or large calldata (fails closed); claim signature domains; byte-exact `evidence_json` reuse; `ratchet-summary-v1` binding; and v6 `creditedArtifact` (compact records now explicitly require `sha256(bytes) == artifact_hash == bundle_hash`). A credited ratchet dependency's blob is checked for existence but not re-hashed, because its bytes are never imported.

## 14. Policy rotation, grace window and milestone prior art

`rotate_policy(new_policy, changes_json, grace_seconds) -> dict` replaces `enroll_ratchets`, `enroll_milestones` and `update_policy_objective` (deleted; greenfield, no wrappers). Cold upgrader only, migrated ledgers only. `changes_json` is a strict object with keys ⊆ `{objective, milestones, ratchets, retire}`; `{}` is a pure rotation. `milestones` keeps the old append semantics (new milestones only, or the full list with the enrolled specs as an exact prefix); `ratchets` lists new targets; `retire` is `[{id, reason}]` over already-enrolled, unclaimed, unretired milestones; `objective` must change and be 30..2000 characters. Every part is validated before any write, then records are stamped with the outgoing policy once, config is stored once and the policy moves once. Returns `{policy, previous_policy, grace_until, milestone_count, ratchet_count}`. `retire_milestone` stays as the non-rotating emergency control.

**Grace window.** `grace_seconds` is an int 0..1,209,600 (`POLICY_GRACE_MAX`, 14 days). A positive value stores `extra_state["policy:previous"]` and `["policy:previous_until"]`; `register` then accepts evidence whose policy is the current hash, or the previous hash while `now() < until`. One slot: a second rotation overwrites it, and `0` deletes it. `end_policy_grace()` (cold upgrader) deletes it at once; `get_policy_grace()` returns `{previous, until, open}` (`{null, 0, false}` when absent, which is exactly the pre-upgrade behaviour). Grace covers only the signature binding: a grace-registered record keeps its own policy hash but is judged, matched to milestones and gated by ratchets under the live objective and configuration.

**Milestone prior art.** A milestone may carry `prior_art: {external_result, holdback_bps}`; `external_result` must already be registered (`register_external_result`) and `holdback_bps` is an int 0..9000. At merge, `hold = bonus * holdback_bps // 10000` is taken from the bonus before its reserve split (`bonus_reserve = (bonus - hold) * reserve_bps // 10000`) and paid to the source's `github:<id>` subject through the attribution path (escrow, or the claimed wallet), adding to `total_points` and `total_initial_points`. The record gains `prior_art_subject` and `prior_art_paid` only when `hold > 0`, so `award_budget == initial_paid + impact_reserve + prior_art_paid`. A later attribution correction moves `min(allocation[prior_art_subject], prior_art_paid)` back to the contributor so the upstream author is not paid twice. While the milestone is open the jury receives the prior art with the source URL, theorem, origin, association and a statement excerpt, and is told the submission earns formalization or integration credit, never discovery credit. `register_external_result` accepts an optional `association` (`merged` | `open-pr-head`; absent means merged) without changing result keys or existing `source_hash` values. Tests: `tests/direct/test_policy_grace.py`, `test_rotate_policy.py`, `test_prior_art.py`.
