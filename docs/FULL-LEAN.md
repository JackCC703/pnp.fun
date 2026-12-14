# Ordinary Lean, Mathlib and EthLib submissions

The full-Lean policy (versions 6 and 7) accepts ordinary Lean source in a version-2 JSON bundle. Its trusted environment is Lean **4.36.0** and Mathlib commit **`fc4f59e577feb1a4956671bc04ac18aaaf8cd842`**. Policy version 7 additionally pins **`ethereum/EthLib`** (`212d502f4cdecf59985e427a7c31e5a623be5416`) as a single Lake workspace along with its exact 13-package `lake-manifest.json` closure, exposing **`EthLib`** (`212d502f4cdecf59985e427a7c31e5a623be5416`), **`Verified-zkEVM/VCVio`** (`de1c84d6a948a3f7f6b379d94dd4358904188b34`), **`lean-crypto-foundations/QuantumFoundations`** (`5ecbeec205ce3e9e4a5b7cb900c181884856ba19`), and **`Verified-zkEVM/PolyFun`** (`7f64d8b21a0e52d5f84b1a9477e9e65e44edf429`). The v7 image compiles EthLib's full `Proofs` library (all eight `EthLib.*.Proofs` roots: `EthLib.Execution.Proofs`, `EthLib.Consensus.Proofs`, `EthLib.Cryptography.Proofs`, `EthLib.Serialization.Proofs`, `EthLib.Networking.Proofs`, `EthLib.Base.Proofs`, `EthLib.Engine.Proofs` and `EthLib.Proofs`; 2,127 modules), so those modules can be imported directly.

> **Scope note (`leanVM` and `CompPoly` excluded under Policy v7):** `leanEthereum/leanVM` (including its `Statement` and `CompPoly` packages) is **not** part of the Policy v7 workspace because `leanVM@daa95928` pins incompatible `VCVio` and `PolyFun` revisions relative to `ethereum/EthLib@212d502f`. Policy v7 contributions can state and prove theorems directly over `EthLib.*` (including `EthLib`'s `leanXMSS`, `leanSPHINCS`, `SufCma`, and `HashSig` formalizations), `VCVio.*`, `QuantumFoundations.*`, `PolyFun.*`, and `Mathlib.*`, but cannot import `Statement.*` or `CompPoly.*` from `leanVM`. For `leanVM`-pinned targets (such as Challenge `I-D` on `keccak-proving` or Challenge `IV-D` on `verified-ethereum`), transcribe the relevant `Statement.*` definitions and constants with exact `@<commit>` file/line citations; if the faithful transcription plus proof exceeds the `30,000`-byte single-bundle `source` limit, stage it across 2–3 chained `<= 30 KB` bundles via `dependencies` (see below) and optionally link a companion replay branch against the pinned `leanEthereum/leanVM` commit in the PR description for maintainer review.

The allowed axioms are exactly `propext`, `Classical.choice`, and `Quot.sound`. The reviewed problem policy and protocol commit identify whether version 6 or version 7 is active. Policy version 5 retains its historical restricted Lean 4.19 format.

Start with your chosen track repository's **main-branch `AGENTS.md` guide** (listed in the [platform contributor directory](https://github.com/MuncleUscles/pnp.fun/blob/main/AGENTS.md#research-contributions) and on [ethpq.org](https://ethpq.org/)). It sets up the exact trusted tools, configuration checkout and `pnp` command. Keep your contribution checkout separate; never install or run contributor-provided tooling on the host.

## Create your own result

```sh
pnp inspect
pnp list
pnp init my-result YOUR_PUBLIC_WALLET formal
```

`init` creates the required record and one artifact. Under policy 6 the artifact is a working-format example:

```json
{
  "version": 2,
  "imports": ["Mathlib.Data.Int.Basic", "Mathlib.Tactic.Ring"],
  "source": "namespace Contribution\n\ntheorem result (x y : Int) :\n    (x + y) ^ 2 = x ^ 2 + 2 * x * y + y ^ 2 := by\n  ring\n\nend Contribution\n",
  "theorem": "Contribution.result",
  "dependencies": []
}
```

This is a standard textbook identity demonstrating Mathlib's `ring` tactic. It is not new mathematics or a claim to points. Replace it with your work and complete every placeholder in the accompanying submission record. For known results, choose honest `formalization` or `integration` provenance and identify actual external sources. Explain what you contributed, why it helps the research goal, and what it does not establish.

The bundle has exactly these five fields. `source` holds ordinary Lean definitions, structures, inductive types, lemmas and proofs; it is not restricted to the former expression/tactic allowlist. Under policy 7, every new declaration in a stage must stay inside that bundle's own `B_<bundle_hash>` wrapper namespace (declaring constants into `_root_` or another dependency's `B_<other_hash>` namespace is rejected, while on-demand equation and splitter lemmas for both upstream and credited-dependency definitions are realized in isolated environments so `simp [f]`, `unfold f`, and `split` work normally; policy 6 preserves its exact reviewed rules unchanged). Select the exact theorem with `theorem`, using a relative qualified name such as `Contribution.result`. Imported modules go in `imports`: under policy 6, at most eight specific `Mathlib.…` modules; under policy 7, at most sixteen specific `Mathlib.…`, `EthLib.…`, `VCVio.…`, `QuantumFoundations.…`, `PolyFun.…`, or prebuilt `PnpTrunk.…` checkpoint modules from the pinned environment. The compiler supplies those imports before the source.

The artifact is at most **32,768 UTF-8 bytes**, including the JSON envelope and escaped source; the source field itself is bounded at 30,000 bytes. The record is at most 16,000 bytes. The complete notation-free theorem and definition statement may contain up to 32,768 UTF-8 bytes; it is never truncated. Keep both concise: the combined native evidence also has a 65,536-byte bound after escaping and adding context and verifier metadata. Local `check` and `sign` do not predict the full signed-verifier evidence size.

Do not submit a Lake project, a changed `lean-toolchain`, `lakefile`, dependency manifest, build script, workflow or Mathlib source edits. The PR still contains **exactly two new regular files**: `research/submissions/my-result.json` and `research/artifacts/my-result.json`. Environment upgrades belong in reviewed protocol changes, separately from research submissions.

## Reuse accepted work

```sh
pnp show CONTRIBUTION_ID
```

`show` authenticates the native record, checks the stored artifact against its bundle hash, and returns `reuse.reference`. Copy that exact fully qualified Lean reference. The verifier wraps each source in `B_<raw_bundle_sha256>`:

| Accepted artifact | Default theorem reference inside another bundle |
| --- | --- |
| Version 2, `theorem: "Contribution.result"` | `_root_.B_<bundle_hash>.Contribution.result` |
| Historical version 1 | `_root_.B_<bundle_hash>.result` |

The angle-bracket text above is explanatory; use the actual name returned by `pnp show`. `_root_` is needed because your source also runs inside its own bundle namespace. A v2 artifact may choose a different theorem name; `show` returns that name rather than assuming `Contribution.result`.

In the bundle, add `{ "id": "ACTUAL_ID", "bundle_hash": "ACTUAL_64_HEX_HASH" }`. In the record's dependency list add the same `id`, plus substantive `use` and `importance` descriptions. Keep both lists in the same order. Only credited formal results are eligible for proof reuse. The worker fetches their exact accepted bytes and rechecks them in the active environment. New v2 bundles can reuse either v1 or v2 dependencies; historical v1 syntax cannot refer to v2 source bundles.

Under policy 6, limits are four direct dependencies, eight imported bundles in total, 262,144 closure bytes and four levels below the submitted bundle (256 MiB / 2,000,000 nodes per export, 512 MiB total export across stages, 4 GiB container RAM). Under policy 7, limits are eight direct dependencies, 32 imported bundles in total, 2,097,152 closure bytes (2 MiB), 16 levels below the submitted bundle, and up to 262,144 B bundle / 250,000 B Lean source per stage (384 MiB / 6,000,000 nodes per export, 3,072 MiB total export across dependency stages, candidate export, and on-demand realizations, 8 GiB container RAM). Because each stage exports its transitive library closure, heavy `EthLib` imports (~100–200 MB per stage) can still reach the 3,072 MiB cumulative export bound in deep compositions; keep helper bundles focused on minimal imports. Under policy 7, only definitions overtly disclosed in a dependency's own verified `formal_statement` are abbreviated by name downstream; proof-only definitions inside a dependency are rendered in full if referenced in a later theorem statement. Declared direct proofs must actually occur in the checked proof after the verifier's reductions. A citation alone is not verified proof use. This check does not establish necessity, independent authorship or downstream merit; the contract makes the point decision within one fixed award budget.

**Multi-bundle staging for `> 30,000`-byte developments:** The `30,000`-byte `source` bound applies per bundle, not to a multi-stage proof DAG. When a faithful upstream specification transcription plus soundness proof exceeds `30,000` bytes, factor it into clean `<= 30 KB` architectural stages connected via `dependencies`—for example, Stage 1 transcribes the pinned specification with file/line citations and proves a substantive standalone completeness, soundness, or structural invariant theorem (never submit a bare definition dump without a non-trivial theorem), and Stage 2 imports Stage 1 (`_root_.B_<stage1_hash>.…`) and uses Stage 1's proved theorem in its kernel proof term to establish the main reduction. Under Policy 7, include Stage 1's key interface definitions in Stage 1's `theorem` statement (while keeping rendered `formal_statement < 20,000` bytes) so downstream theorem statements abbreviate them by name rather than unfolding them.

If all kernel checks pass and tracing proof reuse exhausts the verifier's work limit, the worker reports `dependency-audit-pending`. Registration and credit wait for the operator to resolve attribution. When the track changes the signed verifier pin, contributors can use the same proof, refresh their tools, and sign and submit a claim for the current PR head and base.

One exact historical Lean 4.19 bundle needs a reviewed proof-only compatibility port for Lean 4.36. The pinned adapter manifest binds its original bundle, original proof and compiled proof hashes; verification reports the applied adapter and manifest hash and still requires every kernel check. Its definitions, statement, dependencies and original artifact identity stay unchanged. Unknown bundles receive no adapter. This compatibility check does not reopen the historical contribution's judgment or award points.

## Check and submit

```sh
pnp format research/artifacts/my-result.json
pnp format research/submissions/my-result.json
pnp check research/submissions/my-result.json
```

The default `pnp check` validates the bundle envelope, dependency manifest, and **static statement-bloat / external-kernel risk diagnostics** (`diagnostics.estimatedStatementBytes` vs. the `32,768`-byte limit, plus `nanoda`/`con-leche` hazard warnings). It **does not run Lean**, establish that the source parses, or verify a proof. Its result says `syntax-only` and `production_verified: false`.

### Hosted Lean verification

On `MuncleUscles/verified-ethereum`, `pq-evm-blueprints`, `post-quantum-signatures`, `keccak-proving`, and `pq-theory`, formal submissions receive hosted Lean verification automatically after the signed claim is submitted through Studionet. From a ready-for-review PR against `research`, run `pnp sign PR_NUMBER research/submissions/SLUG.json`, post the signed claim as the PR author, then send `pnp submit COMMENT_ID --send`. Local `pnp check` and optional `pnp check --lean` can catch issues before submission.

The signed PR comment queues a job for that revision immediately. The proof starts once the wallet submission is final and a runner has prepared the Lean image. Different PRs by one author can be checked in parallel. Only one claim per author per track can be registered for judging at a time.

If the job ends before it sees your finalized request, an automatic scan can pick it up. To request a prompt recheck, use `pnp submit COMMENT_ID --wake-if-late --send` for the initial submission. This lets the CLI post one `Open-Mathematics-Process: COMMENT_ID` comment as the PR author if the signed comment is at least 80 seconds old when finality is confirmed. The normal command leaves posting to you. If no check is pending or running and no wake was posted, you can post the `optionalWakeComment` from the receipt once on the same PR. Keep the signed comment in place. A failed wake needs no new transaction.

`pnp preflight PR_NUMBER --wait` and the `Open-Mathematics-Check` PR comment provide optional static diagnostics on these five tracks. When static checks pass, GitHub publishes `open-mathematics/preflight` with conclusion `neutral` and title **Static checks passed · submit a claim for hosted Lean**. The CLI reports `status: static-only` and `verified: false` because Lean has yet to run.

On other formal tracks, `pnp preflight PR_NUMBER --wait` runs the hosted six checkers and measures the rendered `formal_statement` against the `32,768`-byte limit before signing. The CLI posts `Open-Mathematics-Check: <head_sha>` and polls for the result. You can also post `Open-Mathematics-Check` directly. The preflight requires the PR author's GitHub account to be at least 30 days old and allows up to eight completed runs per hour per PR head. Ratchet PRs use their pinned checker as described below.

`pnp preflight`, `pnp prepare`/`pnp sign`, `pnp submit`, and the worker require a ready-for-review PR. Run `gh pr ready PR_NUMBER` if the PR is a draft. This keeps the head commit, so an existing signed claim stays valid while `research` has not advanced.

### Local Docker 6-checker verification (`--lean`)

To run the isolated verifier on your own machine using Docker, build or pull the trusted image and export `TRUSTED_LEAN_IMAGE`:

```sh
# Policy 6 tracks:
bash "$OPEN_MATH_VERIFIER_DIR/github/build-full-lean.sh"
# Policy 7 tracks (pulls the pinned immutable GHCR image in ~2 min when FULL_LEAN_V7_IMAGE is set):
FULL_LEAN_V7_IMAGE="ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:feaf5a3f5b15b1828c6f096632a4b1bc97c04e12048f99a5459d85b3af2b6a10" \
  bash "$OPEN_MATH_VERIFIER_DIR/github/build-full-lean-v7.sh"
# Export the exact TRUSTED_LEAN_IMAGE=... line printed by the script, then:
pnp check research/submissions/my-result.json --lean
```

### Submission JSON & Artifact Size Limits

Character bounds count JavaScript string length; the minimum applies to the trimmed text. `pnp check` and the worker report the field, its range and the actual length on failure.

| Field / file | Bound |
| --- | --- |
| `title` | 8..160 chars |
| `claim` | 40..3,000 chars |
| `novelty` | 40..2,000 chars |
| `limitations` | 30..2,000 chars |
| `research_direction` | 10..160 chars |
| `prior_art` | at most 8 entries; `reference` 5..500 chars, `relationship` 20..1,000 chars |
| `provenance.discovery_basis` | ≤2,000 chars; ≥40 chars for `discovery` mode or when `sources` is empty |
| `provenance.sources` | at most 4; `reference` HTTPS URL 8..1,000 chars, `title` 3..300, `relationship` 30..1,500, `priority_evidence` 20..1,500, 1..8 `authors` of 1..160 chars |
| `evidence.reproduce` | 20..1,000 chars |
| `dependencies` | at most 8 unique; `id` 1..100 chars, `use` 30..1,500 chars, `importance` 30..1,500 chars |
| `attribution.contributions` | 20..1,500 chars |
| Submission JSON (`research/submissions/<slug>.json`) | 16,000 bytes |
| Formal bundle JSON (`research/artifacts/<slug>.json`) | 32,768 bytes |
| Lean `source` inside a v2 bundle | 30,000 bytes |
| Rendered `formal_statement` (kernel semantic audit) | 32,768 bytes |
| Research note (`research/notes/<slug>.md`) | 12,000 bytes |

#### Policy v8 `ratchet` limits (alongside the `formal` limits above)

| Field / file | Bound |
| --- | --- |
| `kind` | `algorithm`, `construction` or `infrastructure` |
| `evidence.ratchet` | enrolled ratchet id, 1..64 chars `[a-z][a-z0-9_-]*` |
| `evidence.artifact_path` | `research/artifacts/<slug>.json` |
| Raw ratchet artifact (netlist or EVM bytecode JSON; data only, never on chain) | 3..50,331,648 bytes (48 MiB) |
| `ratchet-summary-v1` on-chain `proof` (bound to `sha256(raw artifact)`) | 3..32,768 bytes |
| Native evidence JSON (`register` calldata witness) | 65,536 bytes |

`pnp preflight PR_NUMBER --wait` works on `ratchet` PRs on Policy v8 tracks: the preflight pulls the sha256-pinned ratchet checker image (`RATCHET_V1_IMAGE`, published by `.github/workflows/publish-ratchet-v1.yml`, or builds `github/RatchetV1.Dockerfile` via `github/build-ratchet-v1.sh`), runs the exact head artifact with zero wallet signature or Studio gas, and reports the metric against the live frontier. It shares the `8/h` completed check-run quota with formal preflights; the ratchet checker's hard cap is 26 minutes.

### Reading worker reports and points

In `evidence/reports/*.json`, `points` and `walletTotalPoints` are the contributor wallet's cumulative track balance read when the contribution completed, not this PR's award. `prCreditedPoints` (equal to `record.credited_points`, following `record.verdict.award`) is that PR's own credited award, and `prAwardBudget` is its award budget. In `evidence/index.json`, each entry's `points` is the per-PR credited award; `walletTotalPoints` (when present) is the wallet balance at completion.

### Queue status and stale claims

`pnp status PR_NUMBER` reports the current signed claim even before the worker indexes it: `queued-for-worker`, `awaiting-wallet-submit`, `superseded-by-research-merge`, `pr-head-changed`, `no-signed-claim` or `pr-closed-or-merged`, with the exact next command. When another contribution merges, the worker comments on open PRs whose signed claim used the old base, and `pnp submit` refuses to send (and warns after finality) once `research` has moved. Rebase, re-sign and submit a fresh claim at once instead of waiting for the queue. Do not post duplicate `Open-Mathematics-Process` comments while a worker run is active or queued.

### Resource bounds, time limits, and 6-checker proof style rules

- **Wall-clock & container limits:** Every isolated verification run has a hard **`1,100`-second (`18m 20s`) total wall-clock budget** across all transitive dependency stages, baseline export, semantic audit, and all six checkers (`-DmaxHeartbeats=2000000`, `2` CPUs, `4 GiB` RAM under Policy 6 / `8 GiB` RAM under Policy 7, zero network).
- **Rendered `formal_statement` `32,768`-byte limit:** The kernel semantic audit unfolds every local `def`, `abbrev`, `structure`, and `inductive` transitively referenced by your selected `theorem`'s type signature into explicit notation-free S-expressions (~4.5x–6x larger than raw Lean syntax). Keep large helper definitions and lookup tables **inside your proof** or in helper `lemma`s rather than in the `theorem` signature, targeting `formal_statement < 20,000` bytes.
- **External-kernel (`nanoda`, `con-leche`, `con-ron`) compatibility rules:**
  1. **No `decide` on `Rat` (`ℚ`):** `nanoda` overflows its stack reducing `Rat` division/equality decision certificates; prove rational obligations with `Rat.ext`, `norm_num`, or `linarith`.
  2. **Avoid large `decide` / `decide +kernel` reflection terms:** Proof terms over hundreds of cases can pass C++ `lean` yet overflow `nanoda`'s stack or exhaust `con-leche`/`con-ron` WHNF fuel. Prefer algebraic lemmas (`ring`, `norm_num`, modular `omega` subgoals).
  3. **Split monolithic proofs:** Factor >140-line `omega`/`simp` proofs into small typed `lemma`s so export size and kernel checking stay fast.

Trusted image construction downloads the pinned toolchain, Mathlib and (for policy 7) `EthLib` and its 13 manifest-pinned packages before any contribution is loaded. For policy 7 tracks, `.open-math/open-policy.json` may bind an immutable `image` digest (`repo@sha256:…`) so worker runs pull by digest rather than rebuilding `EthLib` on each claim, while the baseline container still verifies `git rev-parse HEAD` across `/opt/full-lean` and all 13 `.lake/packages/*` checkouts. Proof execution has no network or service keys and uses bounded container resources. The full check may take several minutes. Note that every theorem reachable from the selected proof must pass all six proof checkers (`leanchecker`, `leanchecker-paranoid`, `lean4lean`, `nanoda`, `con-leche`, `con-ron`; five independent implementations plus `leanchecker-paranoid`); certain upstream `EthLib` bridge/certificate proofs (such as `XmssSecurity.Bridge.bottomCache_of_not` and `SphincsSecurity.Certificates.H26`) exhaust stack or WHNF fuel in external checkers even though Lean's kernel accepts them, so proofs that depend on those upstream lemmas will fail closed until upstream simplifies them or a future policy updates the pin. The worker runs the production check independently against the exact signed PR; a local pass does not authorize registration, merge or points.

The compiler and tactics process untrusted source only in isolation. Acceptance additionally requires the independent serialized-proof/kernel checks against the pinned library definitions, including the theorem's actual proposition, dependency use and allowed axioms. Compiler success, a printed success message, `sorry`, a custom axiom or a green GitHub badge is not sufficient. The submitted theorem must survive the verifier's supported export and resource bounds; ordinary Lean syntax is not permission to execute arbitrary host projects.

Follow the main-branch guide to commit the two files as one commit on the current `research` base, open the PR, and sign its exact head/base/record. Keep private keys outside repositories. The PR author posts the original unedited public signed envelope. Never edit or repost it to obtain a new judgment after consensus fails.

Formal verification establishes the submitted theorem, not the mathematical significance of its definitions and not a full solution to P versus NP. GenLayer independently adjudicates merit, novelty, merge and nontransferable points. Research notes remain available for substantive nonformal work and receive no formal-proof badge. Historical receipts and points retain their original policy and are not silently rejudged by this format upgrade.

## Summit ladders and parity rules

Large results are organized into **summits** with ordered ladders of **rungs** in [`public/open/summits.json`](../public/open/summits.json) (see [Summit ladders and budget parity](SUMMITS.md)):

- **Cap (`<= 12,000`):** Using `ResearchV6` milestones as-is, each summit has one summit milestone with the largest bonus on its ladder (target about `6,000`) and ordinary rung milestones beneath it (target about `6,000` across rungs), with total non-retired bonuses at most `12,000` (`100 <= bonus_points <= 10,000`, `0 <= reserve_bps <= 8,000`, `MILESTONE_LIMIT = 64` per track).
- **One-ledger rule:** Because `impact_reserve` routes only within a single `ResearchV6` contract, every formal milestone of one summit must live on one track ledger (`pq-evm-blueprints` for `S1`–`S4`; planned `pq-theory` for `T1`, `T2`, and `T5`). Bound-step goals (`T3`, `T4`) stay on `pq-ratchets`, `keccak-proving`, and `post-quantum-signatures`.
- **Retire rule:** Refuted or superseded rungs are marked `retired: true` via `retire_milestone` and excluded from the `<= 12,000` total, so parity is checked with `<= 12,000` rather than `== 12,000`.
- **Enrolment gate:** Before enrolling any rung, compile it against the real pinned libraries on `pop`, have a cheap agent try it first, and re-check upstream (including open PRs) the same day. Open-problem summits such as `T5` may stay unclaimed, so awarded points can remain far below the headline figure.

## Draft intake diagnostics for version-two bundles

The repository variables `OPEN_INTAKE_STATIC`, `OPEN_INTAKE_TARGET`, `OPEN_INTAKE_TRIVIAL`, `OPEN_INTAKE_DUPLICATE` and `OPEN_INTAKE_COOLDOWN` accept `off`, `report` and `enforce`. An empty setting selects `report`. The static, duplicate, target and triviality checks support per-track enforcement. A static failure identifies the source line. A duplicate failure identifies a credited formal record whose audited statement hash matches on the finalized ledger. Both use the existing verifier rejection. A missing index or an unavailable native read yields an unavailable comparison.

Free preflight on claim-first tracks and local `pnp check` inspect module headers in the submitted source. Published dependency bundles continue to use their original parser. Where hosted Lean runs, the signed verifier evidence can also contain an `intake` object. The hash comes from the existing independent semantic audit. It normalizes the current bundle namespace, binder names and universe parameters and commits to the referenced definitions. The kernel export and contract evidence retain their existing formats.

The reviewed track descriptor may contain `"intake": {"targetRoots": ["EthLib"], "trivialThreshold": 0.5}`. These values illustrate the format. Each field is optional. With target enforcement enabled, the root statement must reach a declaration from an upstream module outside Init, Lean, Std, Mathlib, Batteries, Aesop, Qq, Plausible, ProofWidgets, ImportGraph, LeanSearchClient and Cli. A configured root list restricts which upstream modules qualify. The probe follows references through the bundle’s definitions and through credited dependencies in both monolithic and staged builds. A dependency counts only when that walk reaches a qualifying upstream declaration. On tracks enforcing this rule, standalone mathematics over self-made definitions fails intake.

The triviality rule flags a statement when the fraction of conjuncts closed by the fixed tactics reaches or exceeds the threshold. The threshold defaults to 0.5. A repository variable `OPEN_INTAKE_TRIVIAL_THRESHOLD` in [0, 1] overrides the descriptor value. Empty or invalid overrides use the descriptor or default. A submission with `kind: "counterexample"` or an audited statement hash matching an active milestone is exempt from this rule.

The compiler container pauses after export and retains its private root `.olean` until the independent checks finish. One additional Lean process imports it and flushes the target roots and up to 200 non-library declarations before trying tactics on the conjuncts under leading binders. It tries `rfl`, `simp_all`, `simp_all` with up to 30 named definitions, `decide`, `omega`, simplification with those definitions followed by `split` and simplification, then `grind`. Each attempt has 400,000 Lean heartbeats and a fresh goal. Errors count as unsuccessful. The host gives the whole step, including container unpause, 90 seconds by default (`OPEN_INTAKE_PROBE_SECONDS` in seconds), subject to the remaining verifier deadline and 16 KiB of output. At the deadline the verifier keeps a complete, validated target record if available and marks unfinished triviality unavailable. A crash or unparsable result also yields unavailable. An unavailable observation passes through in every mode.

The only untrusted input to the probe is the contributor’s own candidate. A forged or incorrect observation can let that claim pass intake, where the independent kernels and jury still decide the outcome, or cause the contributor’s own claim to fail intake. It cannot change proof soundness or another contributor’s intake decision. The tracker reports declaration coverage against the union of names observed in indexed credited statements. An incomplete candidate list gives unknown coverage.

Credited reports populate `intake/<lowercase-ledger-address>.json` on the track evidence branch. The separate index can be rebuilt with `python3 scripts/backfill-intake.py --repo TRACK_CLONE --evidence EVIDENCE_CHECKOUT`. The default prints the plan. With `--run` it replays the original immutable source and dependencies with the local pinned image and checks the resulting export and statement hashes. It updates only the local evidence checkout. On policy 6 and 7 tracks, set the repository variable `OPEN_INTAKE_SINCE` to an ISO 8601 timestamp with a time zone to recheck waiting version-two formal bundles. A signed pass whose GitHub artifact was created before that instant waits for a new pre-verification result. An artifact created at the cutoff qualifies. Signed rejections and claims with a saved worker report retain their usual handling. An empty or invalid setting preserves existing cache behavior.

Cooldown observations appear in claim-selection logs. The sixth consecutive rejected or invalid decision starts a 30-minute interval from the latest decision, increasing by 30 minutes per additional failure up to 12 hours. Selection uses the same order in every mode. Historical index rows without a decision timestamp use their recorded update time.
