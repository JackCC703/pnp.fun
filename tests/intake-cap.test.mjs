import test from 'node:test';
import assert from 'node:assert/strict';
import {
 INTAKE_CAP_WINDOW_DAYS,
 INTAKE_CAP_MAX,
 INTAKE_CAP_DEFAULT_UNCREDITED_POOL,
 PENALTY_FAILURE_KINDS,
 capConfig,
 classifyIntakeFailure,
 trackScopeAddresses,
 filterIndexEntriesForTrack,
 computeIdentityStats,
 buildCapIndex,
 isTerminalDecisionForPr,
 isTier1Entry,
 isTier1Claim,
 countTier1Reservations,
 isReasonEnforced,
 hasEnforcedReason,
 classifyOpenPrsForCap,
 evaluateCandidateForSelection,
 formatCapCloseComment,
} from '../src/intake-cap.mjs';
import { openIndexEntry, publishedOpenIndexEntry } from '../github/open-worker.mjs';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const NOW = Date.parse('2026-12-14T18:00:00.000Z');
const CONTRACT_A = '0x' + 'a'.repeat(40);
const CONTRACT_B = '0x' + 'b'.repeat(40);
const CONTRACT_C = '0x' + 'c'.repeat(40);
const CONTRACT_OTHER = '0x' + '9'.repeat(40);
const WALLET_1 = '0x' + '1'.repeat(40);
const WALLET_2 = '0x' + '2'.repeat(40);
const WALLET_3 = '0x' + '3'.repeat(40);

const isoAgo = ms => new Date(NOW - ms).toISOString();

test('capConfig defaults everything to off and parses valid overrides', () => {
 assert.deepEqual(capConfig({}), {
  mode: 'off',
  lockoutMode: 'off',
  uncreditedPool: null,
  lockoutSinceMs: null,
  enabled: false,
 });
 assert.deepEqual(capConfig({ OPEN_INTAKE_CAP: 'report' }), {
  mode: 'report',
  lockoutMode: 'off',
  uncreditedPool: INTAKE_CAP_DEFAULT_UNCREDITED_POOL,
  lockoutSinceMs: null,
  enabled: true,
 });
 assert.deepEqual(capConfig({
  OPEN_INTAKE_CAP: 'enforce',
  OPEN_INTAKE_FAILURE_LOCKOUT: 'enforce',
  OPEN_INTAKE_UNCREDITED_POOL: '250',
  OPEN_INTAKE_LOCKOUT_SINCE: '2026-12-14T12:00:00Z',
 }), {
  mode: 'enforce',
  lockoutMode: 'enforce',
  uncreditedPool: 250,
  lockoutSinceMs: Date.parse('2026-12-14T12:00:00Z'),
  enabled: true,
 });
 assert.deepEqual(capConfig({
  OPEN_INTAKE_CAP: 'enforce',
  OPEN_INTAKE_UNCREDITED_POOL: 'off',
  OPEN_INTAKE_LOCKOUT_SINCE: 'not-a-date',
 }), {
  mode: 'enforce',
  lockoutMode: 'off',
  uncreditedPool: null,
  lockoutSinceMs: null,
  enabled: true,
 });
 assert.equal(capConfig({ OPEN_INTAKE_CAP: 'enforce', OPEN_INTAKE_UNCREDITED_POOL: '0' }).uncreditedPool, 100);
 assert.equal(capConfig({ OPEN_INTAKE_CAP: 'enforce', OPEN_INTAKE_UNCREDITED_POOL: '10001' }).uncreditedPool, 100);
 assert.equal(capConfig({ OPEN_INTAKE_CAP: 'bogus', OPEN_INTAKE_FAILURE_LOCKOUT: 'bogus' }).enabled, false);
});

test('classifyIntakeFailure classifies structured codes, regex messages, jury rejections, and non-penalty failures', () => {
 assert.equal(classifyIntakeFailure({ status: 'credited' }), null);
 assert.equal(classifyIntakeFailure({ status: 'approved' }), null);
 assert.equal(classifyIntakeFailure({ status: 'verifying' }), null);
 assert.equal(classifyIntakeFailure({ status: 'expired' }), 'state');
 assert.equal(classifyIntakeFailure({ status: 'rejected', superseded: true, record: { status: 'rejected' } }), 'superseded');
 assert.equal(classifyIntakeFailure({ status: 'rejected', record: { status: 'rejected' } }), 'jury-rejection');

 // Structured codes
 assert.equal(classifyIntakeFailure({ status: 'invalid', errorCode: 'INTAKE_STATIC' }), 'intake-static');
 assert.equal(classifyIntakeFailure({ status: 'invalid', code: 'INTAKE_TARGET' }), 'intake-target');
 assert.equal(classifyIntakeFailure({ status: 'invalid', preverifyRejection: { code: 'INTAKE_TRIVIAL' } }), 'intake-trivial');
 assert.equal(classifyIntakeFailure({ status: 'invalid', code: 'INTAKE_DUPLICATE' }), 'intake-duplicate');
 assert.equal(classifyIntakeFailure({ status: 'invalid', code: 'INTAKE_PROBE_UNAVAILABLE' }), 'checker-limit');
 assert.equal(PENALTY_FAILURE_KINDS.has(classifyIntakeFailure({ status: 'invalid', code: 'INTAKE_PROBE_UNAVAILABLE' })), false);
 assert.equal(classifyIntakeFailure({ status: 'dependency-audit-pending', code: 'DEPENDENCY_AUDIT_LIMIT' }), 'checker-limit');

 // Message regexes (preverify / worker stderr path without .code)
 assert.equal(
  classifyIntakeFailure({
   status: 'invalid',
   error: 'Proof verifier rejected: Isolated verifier rejected: Line 3 contains a module header inside the bundle namespace. Put imports in the bundle imports array.',
  }),
  'intake-static'
 );
 assert.equal(
  classifyIntakeFailure({
   status: 'invalid',
   error: 'Proof verifier rejected: Isolated verifier rejected: Line 2 declares Lean syntax, macro, notation, or tactic shadowing inside the bundle namespace, which is forbidden by static intake.',
  }),
  'intake-static'
 );
 assert.equal(
  classifyIntakeFailure({
   status: 'invalid',
   error: 'Proof verifier rejected: Isolated verifier rejected: Lean intake probe unavailable while enforcement is enabled.',
  }),
  'checker-limit'
 );
 assert.equal(
  classifyIntakeFailure({
   status: 'invalid',
   error: 'Proof verifier rejected: Isolated verifier rejected: Target rule failed — state a property whose root statement uses a declaration from EthLib.',
  }),
  'intake-target'
 );
 assert.equal(
  classifyIntakeFailure({
   status: 'invalid',
   error: 'Proof verifier rejected: Isolated verifier rejected: Triviality rule failed (2/2 parts closed, threshold 0.5) — revise the root statement.',
  }),
  'intake-trivial'
 );
 assert.equal(
  classifyIntakeFailure({
   status: 'invalid',
   error: 'Proof verifier rejected: Isolated verifier rejected: Identical statement already credited as pr-2-aaaaaaaaaaaa-bbbbbbbbbbbb',
  }),
  'intake-duplicate'
 );

 // Checker-limit and state failures are non-penalty
 assert.equal(
  classifyIntakeFailure({ status: 'invalid', error: 'Proof verifier rejected: Full verifier timed out after 1200s' }),
  'checker-limit'
 );
 assert.equal(
  classifyIntakeFailure({ status: 'invalid', error: 'Proof verifier rejected: Kernel overflowed its stack during WHNF' }),
  'checker-limit'
 );
 assert.equal(
  classifyIntakeFailure({ status: 'invalid', error: 'Canonical PR changed before registration' }),
  'state'
 );
 assert.equal(
  classifyIntakeFailure({ status: 'rejected', registrationRejection: { reason: 'statement or artifact already reserved credited or historical' } }),
  'state'
 );
 assert.equal(
  classifyIntakeFailure({ status: 'invalid', error: 'Proof verifier rejected: type mismatch in Lean proof' }),
  'proof-invalid'
 );

 for (const k of ['jury-rejection', 'intake-static', 'intake-target', 'intake-trivial', 'intake-duplicate']) {
  assert.equal(PENALTY_FAILURE_KINDS.has(k), true);
 }
 for (const k of ['superseded', 'checker-limit', 'state', 'proof-invalid']) {
  assert.equal(PENALTY_FAILURE_KINDS.has(k), false);
 }
});

test('trackScopeAddresses and filterIndexEntriesForTrack include current and predecessors and untagged entries', () => {
 const deployment = {
  address: CONTRACT_A.toUpperCase(),
  predecessor: { address: CONTRACT_B },
  pagedPredecessor: { address: CONTRACT_C },
 };
 const scope = trackScopeAddresses(deployment);
 assert.deepEqual([...scope].sort(), [CONTRACT_A, CONTRACT_B, CONTRACT_C]);

 const entries = [
  { id: '1', contract: CONTRACT_A },
  { id: '2', contract: CONTRACT_B.toUpperCase() },
  { id: '3', contract: CONTRACT_C },
  { id: '4', contract: CONTRACT_OTHER },
  { id: '5' },
 ];
 assert.deepEqual(
  filterIndexEntriesForTrack(entries, deployment).map(e => e.id),
  ['1', '2', '3', '5']
 );
 assert.equal(filterIndexEntriesForTrack(entries, null).length, 5);
});

test('computeIdentityStats matches every worked example and excludes expired and >14d entries from rolling window', () => {
 const makeRows = (credited, failed) => [
  ...Array.from({ length: credited }, (_, i) => ({ status: 'credited', decidedAt: isoAgo((i + 1) * HOUR_MS) })),
  ...Array.from({ length: failed }, (_, i) => ({ status: 'rejected', decidedAt: isoAgo((i + 1) * HOUR_MS) })),
 ];

 assert.equal(computeIdentityStats(makeRows(33, 6), { now: NOW }).cap, 30);   // 33/39 -> 30
 assert.equal(computeIdentityStats(makeRows(36, 25), { now: NOW }).cap, 23);  // 36/61 -> 23
 assert.equal(computeIdentityStats(makeRows(17, 31), { now: NOW }).cap, 8);   // 17/48 -> 8
 assert.equal(computeIdentityStats(makeRows(3, 57), { now: NOW }).cap, 2);    // 3/60 -> 2
 assert.equal(computeIdentityStats(makeRows(60, 0), { now: NOW }).cap, INTAKE_CAP_MAX); // ceiling 50

 // 0/0 in 14d with prior credit -> 2
 const oldCredit = [{ status: 'credited', decidedAt: isoAgo(30 * DAY_MS) }];
 assert.equal(computeIdentityStats(oldCredit, { now: NOW }).cap, 2);
 assert.equal(computeIdentityStats(oldCredit, { now: NOW }).creditedAllTime, 1);
 assert.equal(computeIdentityStats(oldCredit, { now: NOW }).decided14d, 0);

 // 0 all-time -> 1
 assert.equal(computeIdentityStats([], { now: NOW }).cap, 1);
 assert.equal(computeIdentityStats([{ status: 'rejected', decidedAt: isoAgo(HOUR_MS) }], { now: NOW }).cap, 1);

 // Expired entries do not inflate decided14d
 const withExpired = [
  ...makeRows(10, 0),
  ...Array.from({ length: 20 }, () => ({ status: 'expired', decidedAt: isoAgo(HOUR_MS) })),
 ];
 assert.equal(computeIdentityStats(withExpired, { now: NOW }).decided14d, 10);
 assert.equal(computeIdentityStats(withExpired, { now: NOW }).cap, 12);
});

test('computeIdentityStats failure streak lockout: threshold 3 uncredited / 8 credited, exponential backoff capped at 7d, reset by credit, non-penalty ignored', () => {
 const penalty = (agoMs, kind = 'jury-rejection') => ({
  status: 'rejected',
  failureKind: kind,
  decidedAt: isoAgo(agoMs),
 });

 // Uncredited: 2 penalty failures -> no lockout; 3 -> 6h; 4 -> 12h; 5 -> 24h; 10 -> capped at 7d
 assert.equal(computeIdentityStats([penalty(2 * HOUR_MS), penalty(HOUR_MS)], { now: NOW }).zeroUntilMs, 0);
 const s3 = computeIdentityStats([penalty(3 * HOUR_MS), penalty(2 * HOUR_MS), penalty(HOUR_MS)], { now: NOW });
 assert.equal(s3.penaltyStreak, 3);
 assert.equal(s3.lockoutThreshold, 3);
 assert.equal(s3.zeroUntilMs, NOW - HOUR_MS + 6 * HOUR_MS);

 const s4 = computeIdentityStats([penalty(4 * HOUR_MS), penalty(3 * HOUR_MS), penalty(2 * HOUR_MS), penalty(HOUR_MS)], { now: NOW });
 assert.equal(s4.zeroUntilMs, NOW - HOUR_MS + 12 * HOUR_MS);

 const s10 = computeIdentityStats(Array.from({ length: 10 }, (_, i) => penalty((i + 1) * HOUR_MS)), { now: NOW });
 assert.equal(s10.zeroUntilMs, NOW - HOUR_MS + 7 * DAY_MS);

 // Non-penalty failures (checker-limit, state, proof-invalid, superseded) are skipped without incrementing or resetting
 const mixed = [
  penalty(5 * HOUR_MS, 'intake-trivial'),
  { status: 'invalid', failureKind: 'checker-limit', decidedAt: isoAgo(4 * HOUR_MS) },
  penalty(3 * HOUR_MS, 'intake-target'),
  { status: 'expired', failureKind: 'state', decidedAt: isoAgo(2 * HOUR_MS) },
  penalty(HOUR_MS, 'intake-static'),
 ];
 assert.equal(computeIdentityStats(mixed, { now: NOW }).penaltyStreak, 3);

 // A credited result resets the streak
 const reset = [
  ...mixed,
  { status: 'credited', decidedAt: isoAgo(30 * 60_000) },
 ];
 assert.equal(computeIdentityStats(reset, { now: NOW }).penaltyStreak, 0);
 assert.equal(computeIdentityStats(reset, { now: NOW }).zeroUntilMs, 0);

 // Credited identity needs 8 straight penalty failures
 const credited7 = [
  { status: 'credited', decidedAt: isoAgo(20 * DAY_MS) },
  ...Array.from({ length: 7 }, (_, i) => penalty((i + 1) * HOUR_MS)),
 ];
 assert.equal(computeIdentityStats(credited7, { now: NOW }).lockoutThreshold, 8);
 assert.equal(computeIdentityStats(credited7, { now: NOW }).zeroUntilMs, 0);

 const credited8 = [...credited7, penalty(30 * 60_000)];
 assert.equal(computeIdentityStats(credited8, { now: NOW }).zeroUntilMs, NOW - 30 * 60_000 + 6 * HOUR_MS);
});

test('buildCapIndex combines account and wallet conservatively and keys strictly on numeric githubAuthorId', () => {
 const entries = [
  // Author 101 has 10 credited results -> cap 12
  ...Array.from({ length: 10 }, (_, i) => ({
   githubAuthorId: 101,
   wallet: WALLET_1,
   status: 'credited',
   decidedAt: isoAgo((i + 1) * HOUR_MS),
  })),
  // Wallet 2 has 0 credits and 3 penalty failures -> cap 1, locked out
  ...Array.from({ length: 3 }, (_, i) => ({
   githubAuthorId: 202,
   wallet: WALLET_2,
   status: 'rejected',
   failureKind: 'jury-rejection',
   decidedAt: isoAgo((i + 1) * HOUR_MS),
  })),
 ];
 const idx = buildCapIndex(entries, { now: NOW });

 // Author 101 alone: cap 12, not in uncredited pool
 const aOnly = idx.combinedStats({ authorId: 101, lockoutMode: 'enforce', now: NOW });
 assert.equal(aOnly.cap, 12);
 assert.equal(aOnly.inUncreditedPool, false);
 assert.equal(aOnly.lockedOut, false);

 // Author 101 submitting with uncredited locked-out Wallet 2: takes min cap (1), max zeroUntilMs, inUncreditedPool=true
 const combined = idx.combinedStats({ authorId: 101, wallet: WALLET_2, lockoutMode: 'enforce', now: NOW });
 assert.equal(combined.cap, 1);
 assert.equal(combined.inUncreditedPool, true);
 assert.equal(combined.lockedOut, true);
 assert.equal(combined.creditedAllTime, 0);

 // Non-numeric login string is ignored (never treated as authorId)
 assert.equal(idx.accountStats('some-login').creditedAllTime, 0);
});

test('classifyOpenPrsForCap enforces Tier 1/2/3, oldest-first slot allocation, shared uncredited pool draining, and ignores terminal PRs', () => {
 const indexEntries = [
  // Author 1 has 10 credits (cap 12)
  ...Array.from({ length: 10 }, (_, i) => ({
   githubAuthorId: 1,
   wallet: WALLET_1,
   status: 'credited',
   pr: 900 + i,
   head: 'h900' + i,
   decidedAt: isoAgo((i + 2) * HOUR_MS),
  })),
  // PR #10 is terminal (rejected, needsResume: false) -> excluded from in-flight
  { pr: 10, head: 'h10', githubAuthorId: 2, wallet: WALLET_2, status: 'rejected', needsResume: false, decidedAt: isoAgo(HOUR_MS) },
  // PR #11 is Tier 1 (provisional) for uncredited author 2
  { pr: 11, head: 'h11', githubAuthorId: 2, wallet: WALLET_2, status: 'provisional', needsResume: true, updatedAt: isoAgo(HOUR_MS) },
 ];

 const prs = [
  { number: 10, headSha: 'h10', authorId: 2, signedWallet: WALLET_2, createdAt: isoAgo(5 * HOUR_MS) },
  { number: 11, headSha: 'h11', authorId: 2, signedWallet: WALLET_2, createdAt: isoAgo(4 * HOUR_MS) },
  // PR #12: second PR from uncredited author 2 (cap 1, already has Tier 1 PR #11) -> held (account-cap), overCapAtOpen
  { number: 12, headSha: 'h12', authorId: 2, signedWallet: WALLET_2, createdAt: isoAgo(3 * HOUR_MS) },
  // PR #13: uncredited author 3 (cap 1, signed) -> pool limit 2, Tier 1 uses 1, so PR #13 gets the 1 remaining Tier 2 slot!
  { number: 13, headSha: 'h13', authorId: 3, signedWallet: WALLET_3, createdAt: isoAgo(2 * HOUR_MS) },
  // PR #14: uncredited author 4 (cap 1, signed) -> pool full (Tier 1 = 1 + Tier 2 granted = 1 == limit 2) -> held (uncredited-pool)
  { number: 14, headSha: 'h14', authorId: 4, signedWallet: '0x' + '4'.repeat(40), createdAt: isoAgo(HOUR_MS) },
  // PR #15: uncredited author 5 (unsigned -> Tier 3) -> overCapAtOpen (uncredited-pool), not eligible for selection
  { number: 15, headSha: 'h15', authorId: 5, createdAt: isoAgo(30 * 60_000) },
  // PR #16: credited author 1 (not in uncredited pool, signed) -> eligible despite uncredited pool being full!
  { number: 16, headSha: 'h16', authorId: 1, signedWallet: WALLET_1, createdAt: isoAgo(10 * 60_000) },
 ];

 const config = capConfig({ OPEN_INTAKE_CAP: 'enforce', OPEN_INTAKE_UNCREDITED_POOL: '2' });
 const result = classifyOpenPrsForCap({ prs, indexEntries, config, now: NOW });

 assert.equal(result.byPrNumber.has(10), false);
 assert.equal(result.uncreditedTier1Count, 1);
 assert.equal(result.uncreditedPoolCount, 5); // PRs 11, 12, 13, 14, 15

 // Tier 1 PR #11: untouched, eligible, never overCapAtOpen
 const d11 = result.byPrNumber.get(11);
 assert.equal(d11.tier, 1);
 assert.equal(d11.eligibleForSelection, true);
 assert.equal(d11.overCapAtOpen, false);

 // PR #12: author 2 already at cap 1 via Tier 1 PR #11
 const d12 = result.byPrNumber.get(12);
 assert.equal(d12.tier, 2);
 assert.equal(d12.eligibleForSelection, false);
 assert.equal(d12.holdReason, 'account-cap');
 assert.equal(d12.overCapAtOpen, true);
 assert.equal(d12.openCloseReason, 'account-cap');

 // PR #13: oldest uncredited Tier 2 with room -> granted! (Pool drains instead of deadlocking!)
 const d13 = result.byPrNumber.get(13);
 assert.equal(d13.tier, 2);
 assert.equal(d13.eligibleForSelection, true);
 assert.equal(d13.holdReason, null);

 // PR #14: pool Tier 2 budget exhausted -> held by uncredited-pool in selection, NEVER closed at open (D2)
 const d14 = result.byPrNumber.get(14);
 assert.equal(d14.tier, 2);
 assert.equal(d14.eligibleForSelection, false);
 assert.equal(d14.holdReason, 'uncredited-pool');
 assert.equal(d14.overCapAtOpen, false);
 assert.equal(d14.openCloseReason, null);
 assert.deepEqual(d14.openCloseReasons, []);

 // PR #15: Tier 3 unsigned newcomer (1 PR <= cap 1) -> NEVER closed as uncredited-pool (D2)
 const d15 = result.byPrNumber.get(15);
 assert.equal(d15.tier, 3);
 assert.equal(d15.eligibleForSelection, false);
 assert.equal(d15.overCapAtOpen, false);
 assert.equal(d15.openCloseReason, null);
 assert.deepEqual(d15.openCloseReasons, []);

 // PR #16: credited author unaffected by full uncredited pool
 const d16 = result.byPrNumber.get(16);
 assert.equal(d16.tier, 2);
 assert.equal(d16.eligibleForSelection, true);
 assert.equal(d16.overCapAtOpen, false);
});

test('isTerminalDecisionForPr and isTier1Entry match exact status sets', () => {
 const entries = [
  { pr: 1, head: 'a', status: 'credited', needsResume: false },
  { pr: 2, head: 'b', status: 'credited', needsResume: true },
  { pr: 3, head: 'c', status: 'provisional', needsResume: true },
 ];
 assert.equal(isTerminalDecisionForPr(entries, 1, 'a'), true);
 assert.equal(isTerminalDecisionForPr(entries, 2, 'b'), false);
 assert.equal(isTerminalDecisionForPr(entries, 3, 'c'), false);
 assert.equal(isTier1Entry(entries[2]), true);
 assert.equal(isTier1Entry(entries[0]), false);
});

test('formatCapCloseComment matches approved copy word-for-word without time estimates', () => {
 const repo = 'MuncleUscles/pq-evm-blueprints';

 const capBody = formatCapCloseComment({
  decision: { openCloseReason: 'account-cap', authorLogin: 'alice', accountInFlight: 3, sharedInFlight: 5, cap: 1 },
  repo,
 });
 assert.equal(capBody, [
  '<!-- open-mathematics-cap-close -->',
  'Closed: this account has **3** open submissions on this track and its limit is **1**.',
  '',
  'To submit this one, wait for an open submission to be decided, or close one that has no registered claim, then reopen this pull request.',
  '',
  'The limit starts at 1 and grows with credited results: `min(50, 2 + credited² / decided)` over the last 14 days, from the public `evidence/index.json`.',
 ].join('\n'));

 const lockoutBody = formatCapCloseComment({
  decision: { openCloseReason: 'failure-lockout', penaltyStreak: 3, zeroUntilMs: NOW + 6 * HOUR_MS },
  repo,
 });
 assert.equal(lockoutBody, [
  '<!-- open-mathematics-cap-close -->',
  'Closed without queuing: this contributor has reached **3** consecutive jury rejections or intake-rule failures on this track (`evidence/index.json`). New intake for this contributor is paused until **2026-12-15 00:00 UTC** (or earlier if a pending registered claim is credited).',
  '',
  'Existing registered claims are unaffected; held signed claims remain held until the pause ends. Checker-limit and PR-state failures do not count toward this pause.',
 ].join('\n'));
});

test('openIndexEntry and publishedOpenIndexEntry are identical to main when OPEN_INTAKE_CAP is off, and add githubAuthorId/failureKind/v8 decidedAt when enabled', () => {
 const problem = {
  policy: { version: 8 },
  deployment: { contract: CONTRACT_A, chainId: 61999, repository: 'MuncleUscles/pq-ratchets' },
 };
 const claim = { pr: 7, head: 'h7', wallet: WALLET_1, policy: 'p', protocol_commit: 'c' };
 const report = {
  status: 'rejected',
  githubAuthorId: 4242,
  record: { status: 'rejected', credited_points: '0' },
  attestation: { evidence: { github_author_id: 9999, evidence_kind: 'ratchet' } },
  transactions: {},
  updatedAt: '2026-12-14T18:00:00.000Z',
  completedAt: '2026-12-14T18:00:00.000Z',
 };

 // Default off: no githubAuthorId, no failureKind, no decidedAt for v8
 const offEntry = publishedOpenIndexEntry({ report, problem, claim, id: 'id-1', commentId: 1, env: {} });
 assert.equal('githubAuthorId' in offEntry, false);
 assert.equal('failureKind' in offEntry, false);
 assert.equal('decidedAt' in offEntry, false);

 // Enabled: includes githubAuthorId (strictly from report.githubAuthorId), failureKind, and v8 decidedAt
 const onEntry = publishedOpenIndexEntry({
  report,
  problem,
  claim,
  id: 'id-1',
  commentId: 1,
  env: { OPEN_INTAKE_CAP: 'report' },
 });
 assert.equal(onEntry.githubAuthorId, 4242);
 assert.equal(onEntry.failureKind, 'jury-rejection');
 assert.equal(onEntry.decidedAt, report.updatedAt);

 // Never synthesizes githubAuthorId from report.attestation.evidence.github_author_id
 const noAuthorReport = { ...report };
 delete noAuthorReport.githubAuthorId;
 const noAuthorEntry = openIndexEntry({
  report: noAuthorReport,
  problem,
  claim,
  id: 'id-1',
  commentId: 1,
  env: { OPEN_INTAKE_CAP: 'enforce' },
 });
 assert.equal('githubAuthorId' in noAuthorEntry, false);
});

test('MUST-FIX #3: unselectable Tier 2 PRs still count in-flight/pool/rank but do not consume Tier 2 selection budget', () => {
 const prs = [
  // PR #1: uncredited author 1, signed (Tier 2), but unselectable (draft / conflicting / stale head)
  { number: 1, headSha: 'h1', authorId: 1, signedWallet: WALLET_1, selectable: false, createdAt: isoAgo(4 * HOUR_MS) },
  // PR #2: same author 1, selectable -> should get author 1's 1 Tier 2 selection slot AND the 1 uncredited pool slot!
  { number: 2, headSha: 'h2', authorId: 1, signedWallet: WALLET_1, selectable: true, createdAt: isoAgo(3 * HOUR_MS) },
  // PR #3: uncredited author 2, selectable -> pool limit is 1, already consumed by PR #2 -> held by uncredited-pool
  { number: 3, headSha: 'h3', authorId: 2, signedWallet: WALLET_2, selectable: true, createdAt: isoAgo(2 * HOUR_MS) },
 ];
 const config = capConfig({ OPEN_INTAKE_CAP: 'enforce', OPEN_INTAKE_UNCREDITED_POOL: '1' });
 const result = classifyOpenPrsForCap({ prs, indexEntries: [], config, now: NOW });

 assert.equal(result.uncreditedPoolCount, 3);
 const d1 = result.byPrNumber.get(1);
 assert.equal(d1.tier, 2);
 assert.equal(d1.selectable, false);
 assert.equal(d1.eligibleForSelection, false);
 assert.equal(d1.accountInFlight, 2);
 assert.equal(d1.accountRank, 1);
 assert.equal(d1.poolRank, 1);
 assert.equal(d1.overCapAtOpen, false);

 // PR #2 is overCapAtOpen (accountRank 2 > cap 1; does NOT consume an extra active pool slot), BUT eligible for selection because PR #1 didn't consume Tier 2 budget!
 const d2 = result.byPrNumber.get(2);
 assert.equal(d2.tier, 2);
 assert.equal(d2.eligibleForSelection, true);
 assert.equal(d2.holdReason, null);
 assert.deepEqual(d2.holdReasons, []);
 assert.equal(d2.overCapAtOpen, true);
 assert.equal(d2.activePoolRank, null);
 assert.deepEqual(d2.openCloseReasons, ['account-cap']);

 // PR #3 is held by uncredited-pool because PR #2 consumed the 1 pool Tier 2 slot
 const d3 = result.byPrNumber.get(3);
 assert.equal(d3.tier, 2);
 assert.equal(d3.eligibleForSelection, false);
 assert.equal(d3.holdReason, 'uncredited-pool');
 assert.equal(d3.enforcedHold, true);
});

test('MUST-FIX #5: enforcement precedence prefers enforced reasons over report-only reasons', () => {
 const penalty = agoMs => ({
  githubAuthorId: 10,
  wallet: WALLET_1,
  status: 'rejected',
  failureKind: 'jury-rejection',
  decidedAt: isoAgo(agoMs),
 });
 const indexEntries = [penalty(3 * HOUR_MS), penalty(2 * HOUR_MS), penalty(HOUR_MS)];
 const prs = [
  { number: 1, headSha: 'h1', authorId: 10, signedWallet: WALLET_1, createdAt: isoAgo(2 * HOUR_MS) },
  { number: 2, headSha: 'h2', authorId: 10, signedWallet: WALLET_1, createdAt: isoAgo(HOUR_MS) },
 ];

 // Case A: OPEN_INTAKE_CAP=enforce + OPEN_INTAKE_FAILURE_LOCKOUT=report
 const cfgA = capConfig({ OPEN_INTAKE_CAP: 'enforce', OPEN_INTAKE_FAILURE_LOCKOUT: 'report', OPEN_INTAKE_UNCREDITED_POOL: '1' });
 const resA = classifyOpenPrsForCap({ prs, indexEntries, config: cfgA, now: NOW });

 // PR #1: under cap (rank 1 <= 1), locked out only in report mode -> selectable, NOT enforced!
 const a1 = resA.byPrNumber.get(1);
 assert.equal(a1.eligibleForSelection, true);
 assert.deepEqual(a1.holdReasons, ['failure-lockout']);
 assert.equal(a1.holdReason, 'failure-lockout');
 assert.equal(a1.enforcedHold, false);
 assert.deepEqual(a1.openCloseReasons, ['failure-lockout']);
 assert.equal(a1.openCloseReason, 'failure-lockout');
 assert.equal(a1.enforcedOpenClose, false);

 // PR #2: over cap AND locked out (report-only) -> MUST enforce account-cap, NOT be masked by report-only failure-lockout!
 const a2 = resA.byPrNumber.get(2);
 assert.equal(a2.eligibleForSelection, false);
 assert.deepEqual(a2.holdReasons, ['failure-lockout', 'account-cap', 'uncredited-pool']);
 assert.equal(a2.holdReason, 'account-cap');
 assert.equal(a2.enforcedHold, true);
 assert.deepEqual(a2.openCloseReasons, ['failure-lockout', 'account-cap']);
 assert.equal(a2.openCloseReason, 'account-cap');
 assert.equal(a2.enforcedOpenClose, true);
 assert.equal(isReasonEnforced('account-cap', cfgA), true);
 assert.equal(isReasonEnforced('failure-lockout', cfgA), false);
 assert.equal(hasEnforcedReason(a2.openCloseReasons, cfgA), true);

 // Case B: OPEN_INTAKE_CAP=report + OPEN_INTAKE_FAILURE_LOCKOUT=enforce
 const cfgB = capConfig({ OPEN_INTAKE_CAP: 'report', OPEN_INTAKE_FAILURE_LOCKOUT: 'enforce', OPEN_INTAKE_UNCREDITED_POOL: '1' });
 const resB = classifyOpenPrsForCap({ prs, indexEntries, config: cfgB, now: NOW });
 const b2 = resB.byPrNumber.get(2);
 assert.equal(b2.holdReason, 'failure-lockout');
 assert.equal(b2.enforcedHold, true);
 assert.equal(b2.openCloseReason, 'failure-lockout');
 assert.equal(b2.enforcedOpenClose, true);
});

test('A5: OPEN_INTAKE_LOCKOUT_SINCE prevents retroactive lockout while still allowing credits to reset streak', () => {
 const cutoff = NOW - 2 * HOUR_MS;
 const penalty = agoMs => ({
  githubAuthorId: 50,
  wallet: WALLET_1,
  status: 'rejected',
  failureKind: 'intake-target',
  decidedAt: isoAgo(agoMs),
 });

 // 2 failures before cutoff + 2 after cutoff = only 2 counted (< 3 threshold -> no lockout)
 const entries = [penalty(5 * HOUR_MS), penalty(4 * HOUR_MS), penalty(HOUR_MS), penalty(30 * 60_000)];
 const noCutoff = computeIdentityStats(entries, { now: NOW });
 assert.equal(noCutoff.penaltyStreak, 4);
 assert.ok(noCutoff.zeroUntilMs > NOW);

 const withCutoff = computeIdentityStats(entries, { now: NOW, lockoutSinceMs: cutoff });
 assert.equal(withCutoff.penaltyStreak, 2);
 assert.equal(withCutoff.zeroUntilMs, 0);

 // 3rd failure at/after cutoff triggers lockout
 const entries3 = [...entries, penalty(10 * 60_000)];
 const triggered = computeIdentityStats(entries3, { now: NOW, lockoutSinceMs: cutoff });
 assert.equal(triggered.penaltyStreak, 3);
 assert.equal(triggered.zeroUntilMs, NOW - 10 * 60_000 + 6 * HOUR_MS);

 // Threaded through buildCapIndex and classifyOpenPrsForCap
 const cfg = capConfig({
  OPEN_INTAKE_CAP: 'enforce',
  OPEN_INTAKE_FAILURE_LOCKOUT: 'enforce',
  OPEN_INTAKE_LOCKOUT_SINCE: new Date(cutoff).toISOString(),
 });
 const cls = classifyOpenPrsForCap({
  prs: [{ number: 1, headSha: 'h1', authorId: 50, signedWallet: WALLET_1, createdAt: isoAgo(5 * 60_000) }],
  indexEntries: entries,
  config: cfg,
  now: NOW,
 });
 assert.equal(cls.byPrNumber.get(1).lockedOut, false);
 assert.equal(cls.byPrNumber.get(1).eligibleForSelection, true);
});

test('C15: future timestamps (ts > now) are excluded from both 14d rolling window and lockout streak', () => {
 const futureIso = ms => new Date(NOW + ms).toISOString();
 const entries = [
  // Future credit and future penalty failures must be ignored
  { status: 'credited', decidedAt: futureIso(HOUR_MS) },
  { status: 'rejected', failureKind: 'jury-rejection', decidedAt: futureIso(2 * HOUR_MS) },
  { status: 'rejected', failureKind: 'jury-rejection', decidedAt: futureIso(3 * HOUR_MS) },
  { status: 'rejected', failureKind: 'jury-rejection', decidedAt: futureIso(4 * HOUR_MS) },
  // Only 2 real past failures -> below threshold 3
  { status: 'rejected', failureKind: 'jury-rejection', decidedAt: isoAgo(2 * HOUR_MS) },
  { status: 'rejected', failureKind: 'jury-rejection', decidedAt: isoAgo(HOUR_MS) },
 ];
 const stats = computeIdentityStats(entries, { now: NOW });
 assert.equal(stats.creditedAllTime, 0);
 assert.equal(stats.credited14d, 0);
 assert.equal(stats.decided14d, 2);
 assert.equal(stats.penaltyStreak, 2);
 assert.equal(stats.zeroUntilMs, 0);
});

test('A3: held excess PRs from flood accounts do not inflate activePoolCount or shut out new uncredited contributors', () => {
 // Flood account 1 has 50 open PRs (49 excess beyond cap 1). Pool limit is 3.
 const prs = [
  ...Array.from({ length: 50 }, (_, i) => ({
   number: i + 1,
   headSha: `hf${i}`,
   authorId: 1,
   signedWallet: WALLET_1,
   createdAt: isoAgo((100 - i) * 60_000),
  })),
  // New uncredited contributor 2 opens PR #51 -> activePoolRank 2 <= 3 -> NOT over pool!
  { number: 51, headSha: 'h51', authorId: 2, createdAt: isoAgo(20 * 60_000) },
  // New uncredited contributor 3 opens PR #52 -> activePoolRank 3 <= 3 -> NOT over pool!
  { number: 52, headSha: 'h52', authorId: 3, createdAt: isoAgo(10 * 60_000) },
  // New uncredited contributor 4 opens PR #53 -> activePoolRank 4 > 3 -> over pool!
  { number: 53, headSha: 'h53', authorId: 4, createdAt: isoAgo(5 * 60_000) },
 ];
 const config = capConfig({ OPEN_INTAKE_CAP: 'enforce', OPEN_INTAKE_UNCREDITED_POOL: '3' });
 const res = classifyOpenPrsForCap({ prs, indexEntries: [], config, now: NOW });

 assert.equal(res.uncreditedPoolCount, 53);
 assert.equal(res.activePoolCount, 4); // 4 distinct uncredited accounts, NOT 53!

 // Flood account PR #2..50 are over account-cap only (not inflating activePoolRank)
 assert.equal(res.byPrNumber.get(1).activePoolRank, 1);
 assert.equal(res.byPrNumber.get(1).overCapAtOpen, false);
 assert.equal(res.byPrNumber.get(2).activePoolRank, null);
 assert.deepEqual(res.byPrNumber.get(2).openCloseReasons, ['account-cap']);

 // New contributors 2 and 3 are NOT blocked by flood account's 49 excess PRs
 assert.equal(res.byPrNumber.get(51).activePoolRank, 2);
 assert.equal(res.byPrNumber.get(51).overCapAtOpen, false);
 assert.equal(res.byPrNumber.get(52).activePoolRank, 3);
 assert.equal(res.byPrNumber.get(52).overCapAtOpen, false);

 // 4th distinct uncredited account is still NOT closed at open (D2: pool only limits concurrent selection)
 assert.equal(res.byPrNumber.get(53).activePoolRank, 4);
 assert.equal(res.byPrNumber.get(53).overCapAtOpen, false);
 assert.equal(res.byPrNumber.get(53).openCloseReason, null);
});

test('C7: isTerminalDecisionForPr and isTier1Claim bind to exact claimId/commentId when provided', () => {
 const entries = [
  { id: 'claim-1', commentId: 1001, pr: 10, head: 'h10', status: 'rejected', needsResume: false },
  { id: 'claim-2', commentId: 1002, pr: 11, head: 'h11', status: 'provisional', needsResume: true },
 ];

 // Terminal decision bound to exact claimId
 assert.equal(isTerminalDecisionForPr(entries, 10, 'h10'), true); // PR-level fallback when claimId omitted
 assert.equal(isTerminalDecisionForPr(entries, 10, 'h10', 'claim-1'), true);
 assert.equal(isTerminalDecisionForPr(entries, 10, 'h10', 1001), true);
 assert.equal(isTerminalDecisionForPr(entries, 10, 'h10', 'claim-other'), false);

 // Tier 1 exemption bound to exact claimId / commentId
 assert.equal(isTier1Claim(entries, { prNumber: 11, headSha: 'h11', claimId: 'claim-2' }), true);
 assert.equal(isTier1Claim(entries, { prNumber: 11, headSha: 'h11', commentId: 1002 }), true);
 assert.equal(isTier1Claim(entries, { prNumber: 11, headSha: 'h11', claimId: 'claim-other' }), false);
 assert.equal(isTier1Claim(entries, { prNumber: 11, headSha: 'h11', commentId: 9999 }), false);
 // Fallback to (pr, head) only when neither claimId nor commentId is supplied
 assert.equal(isTier1Claim(entries, { prNumber: 11, headSha: 'h11' }), true);
 assert.equal(isTier1Claim(entries, { prNumber: 11, headSha: 'h-other' }), false);
});

test('C8: countTier1Reservations and classifyOpenPrsForCap count Tier-1 reservations from index beyond listing horizon', () => {
 const indexEntries = [
  // PR #9999 is beyond the bounded open-PR listing, duplicated in index by id
  { id: 'c-9999', pr: 9999, head: 'h9999', githubAuthorId: 77, wallet: WALLET_1, status: 'provisional', needsResume: true, updatedAt: isoAgo(HOUR_MS) },
  { id: 'c-9999', pr: 9999, head: 'h9999', githubAuthorId: 77, wallet: WALLET_1, status: 'provisional', needsResume: true, updatedAt: isoAgo(HOUR_MS) },
  // Another off-listing Tier 1 entry for a different uncredited author 88
  { id: 'c-8888', pr: 8888, head: 'h8888', githubAuthorId: 88, wallet: WALLET_2, status: 'verifying', needsResume: true, updatedAt: isoAgo(HOUR_MS) },
 ];
 const res = countTier1Reservations(indexEntries);
 assert.equal(res.total, 2);
 assert.equal(res.uncreditedTier1Count, 2);
 assert.equal(res.byAccount.get('77'), 1);
 assert.equal(res.byWallet.get(WALLET_1), 1);

 // Open listing only contains PR #100 from author 77 (cap 1) and PR #101 from new author 99
 const prs = [
  { number: 100, headSha: 'h100', authorId: 77, signedWallet: WALLET_1, createdAt: isoAgo(30 * 60_000) },
  { number: 101, headSha: 'h101', authorId: 99, signedWallet: WALLET_3, createdAt: isoAgo(20 * 60_000) },
 ];
 const config = capConfig({ OPEN_INTAKE_CAP: 'enforce', OPEN_INTAKE_UNCREDITED_POOL: '2' });
 const capState = classifyOpenPrsForCap({ prs, indexEntries, config, now: NOW });

 assert.equal(capState.uncreditedTier1Count, 2);
 // Author 77 is already at cap 1 via off-listing PR #9999
 assert.equal(capState.byPrNumber.get(100).eligibleForSelection, false);
 assert.equal(capState.byPrNumber.get(100).holdReason, 'account-cap');
 // Pool limit 2 is already full via the 2 off-listing Tier 1 reservations
 assert.equal(capState.byPrNumber.get(101).eligibleForSelection, false);
 assert.equal(capState.byPrNumber.get(101).holdReason, 'uncredited-pool');
});

test('A1 + C2 + C3 + C5: evaluateCandidateForSelection evaluates exact (authorId, wallet, claimId) without stalling on unfunded Tier-2 PRs', () => {
 const indexEntries = [
  // Active Tier 1 claim on PR #50 for author 20 / WALLET_2
  { id: 'claim-t1', commentId: 5001, pr: 50, head: 'h50', githubAuthorId: 20, wallet: WALLET_2, status: 'provisional', needsResume: true, updatedAt: isoAgo(HOUR_MS) },
 ];
 // 5 unfunded Tier-2 PRs from uncredited accounts ahead of PR #60; pool limit is 2 (Tier 1 uses 1)
 const prs = [
  { number: 50, headSha: 'h50', authorId: 20, signedWallet: WALLET_2, createdAt: isoAgo(10 * HOUR_MS) },
  ...Array.from({ length: 5 }, (_, i) => ({
   number: 51 + i,
   headSha: `h5${i}`,
   authorId: 30 + i,
   signedWallet: `0x${String(i + 4).repeat(40)}`,
   createdAt: isoAgo((9 - i) * HOUR_MS),
  })),
  { number: 60, headSha: 'h60', authorId: 40, signedWallet: WALLET_3, createdAt: isoAgo(HOUR_MS) },
 ];
 const config = capConfig({ OPEN_INTAKE_CAP: 'enforce', OPEN_INTAKE_UNCREDITED_POOL: '2' });
 const capState = classifyOpenPrsForCap({ prs, indexEntries, config, now: NOW });

 // PR #60 (author 40 / WALLET_3): unfunded Tier-2 PRs 51..55 do NOT stall selection because uncreditedTier1Count (1) < pool (2)!
 const cand60 = evaluateCandidateForSelection({
  authorId: 40,
  wallet: WALLET_3,
  prNumber: 60,
  headSha: 'h60',
  claimId: 'claim-60',
  commentId: 6001,
  capState,
  config,
  now: NOW,
 });
 assert.equal(cand60.eligible, true);
 assert.equal(cand60.tier, 2);
 assert.equal(cand60.enforcedHold, false);
 assert.equal(cand60.tier1Count, 0);

 // C5: Different author 41 sharing WALLET_2 (which already has 1 Tier 1 reservation) is held by account-cap!
 const sharedWallet = evaluateCandidateForSelection({
  authorId: 41,
  wallet: WALLET_2,
  prNumber: 61,
  headSha: 'h61',
  claimId: 'claim-61',
  commentId: 6101,
  capState,
  config,
  now: NOW,
 });
 assert.equal(sharedWallet.eligible, false);
 assert.equal(sharedWallet.enforcedHold, true);
 assert.equal(sharedWallet.holdReason, 'account-cap');
 assert.equal(sharedWallet.tier1Count, 1);

 // C7: Exact Tier 1 claim on PR #50 is exempt (tier 1), whereas a DIFFERENT claim on PR #50 is evaluated as Tier 2 and held!
 const exactT1 = evaluateCandidateForSelection({
  authorId: 20,
  wallet: WALLET_2,
  prNumber: 50,
  headSha: 'h50',
  claimId: 'claim-t1',
  commentId: 5001,
  capState,
  config,
  now: NOW,
 });
 assert.equal(exactT1.eligible, true);
 assert.equal(exactT1.tier, 1);

 const otherClaimSamePr = evaluateCandidateForSelection({
  authorId: 20,
  wallet: WALLET_2,
  prNumber: 50,
  headSha: 'h50',
  claimId: 'claim-second-on-50',
  commentId: 5002,
  capState,
  config,
  now: NOW,
 });
 assert.equal(otherClaimSamePr.tier, 2);
 assert.equal(otherClaimSamePr.eligible, false);
 assert.equal(otherClaimSamePr.holdReason, 'account-cap');
});

test('C12: openIndexEntry and publishedOpenIndexEntry preserve previous.githubAuthorId when enabled and stay byte-identical when off', () => {
 const problem = {
  policy: { version: 6 },
  deployment: { contract: CONTRACT_A, chainId: 61999, repository: 'MuncleUscles/pq-evm-blueprints' },
 };
 const claim = { pr: 7, head: 'h7', wallet: WALLET_1, policy: 'p', protocol_commit: 'c' };
 const reportWithoutAuthor = {
  status: 'credited',
  record: { status: 'credited', credited_points: '10' },
  transactions: {},
  updatedAt: '2026-12-14T18:00:00.000Z',
  completedAt: '2026-12-14T18:00:00.000Z',
 };
 const previous = { id: 'id-1', githubAuthorId: 7777, status: 'credited', decidedAt: '2026-12-13T12:00:00.000Z' };

 // Enabled: preserves backfilled previous.githubAuthorId when report lacks githubAuthorId
 const preserved = publishedOpenIndexEntry(
  { report: reportWithoutAuthor, problem, claim, id: 'id-1', commentId: 1, env: { OPEN_INTAKE_CAP: 'enforce' } },
  previous
 );
 assert.equal(preserved.githubAuthorId, 7777);

 // Direct openIndexEntry call with previous also preserves it
 const preservedDirect = openIndexEntry({
  report: reportWithoutAuthor,
  problem,
  claim,
  id: 'id-1',
  commentId: 1,
  env: { OPEN_INTAKE_CAP: 'report' },
  previous,
 });
 assert.equal(preservedDirect.githubAuthorId, 7777);

 // Off-mode: does NOT emit githubAuthorId even when previous has it
 const offEntry = publishedOpenIndexEntry(
  { report: reportWithoutAuthor, problem, claim, id: 'id-1', commentId: 1, env: {} },
  previous
 );
 assert.equal('githubAuthorId' in offEntry, false);
 assert.equal('prCreatedAt' in offEntry, false);
});

test('R2 Item 1 (Decision D2): 150 no-credit accounts with 1 PR each and pool 100 produce 0 overCapAtOpen while pool still limits concurrent selection', () => {
 const prs = Array.from({ length: 150 }, (_, i) => ({
  number: i + 1,
  headSha: `h${i + 1}`,
  authorId: 1000 + i,
  signedWallet: `0x${(i + 1).toString(16).padStart(40, '0')}`,
  createdAt: isoAgo((200 - i) * 60_000),
 }));
 const config = capConfig({ OPEN_INTAKE_CAP: 'enforce', OPEN_INTAKE_UNCREDITED_POOL: '100' });
 const res = classifyOpenPrsForCap({ prs, indexEntries: [], config, now: NOW });

 let overCapCount = 0;
 let eligibleCount = 0;
 let poolHeldCount = 0;
 for (const decision of res.byPrNumber.values()) {
  if (decision.overCapAtOpen) overCapCount++;
  assert.equal(decision.enforcedOpenClose, false, `PR #${decision.pr} must not be closed at open`);
  assert.equal(decision.openCloseReasons.includes('uncredited-pool'), false);
  if (decision.eligibleForSelection) eligibleCount++;
  if (decision.holdReason === 'uncredited-pool') poolHeldCount++;
 }
 assert.equal(overCapCount, 0, 'D2: 0 newcomers closed at open');
 assert.equal(eligibleCount, 100, 'pool still limits concurrent selection to 100');
 assert.equal(poolHeldCount, 50, 'remaining 50 signed newcomers wait in selection under uncredited-pool');

 // Also verify unsigned (Tier 3) newcomers are never closed as uncredited-pool
 const unsignedPrs = Array.from({ length: 150 }, (_, i) => ({
  number: i + 1,
  headSha: `hu${i + 1}`,
  authorId: 2000 + i,
  createdAt: isoAgo((200 - i) * 60_000),
 }));
 const resUnsigned = classifyOpenPrsForCap({ prs: unsignedPrs, indexEntries: [], config, now: NOW });
 assert.equal([...resUnsigned.byPrNumber.values()].filter(d => d.overCapAtOpen).length, 0);
});

test('R2 Item 3 & 5: prCreatedAt before OPEN_INTAKE_LOCKOUT_SINCE never counts even if decided after; penaltyFailures and index prCreatedAt persisted only when enabled', () => {
 const cutoff = NOW - 2 * HOUR_MS;
 const entries = [
  // Opened 5h ago (before cutoff), decided 1h ago (after cutoff) -> MUST NOT count!
  { pr: 101, status: 'rejected', failureKind: 'jury-rejection', prCreatedAt: isoAgo(5 * HOUR_MS), decidedAt: isoAgo(HOUR_MS) },
  { pr: 102, status: 'invalid', failureKind: 'intake-target', prCreatedAt: isoAgo(4 * HOUR_MS), decidedAt: isoAgo(50 * 60_000) },
  // Opened 1h ago (after cutoff), decided 30m ago -> counts
  { pr: 103, status: 'invalid', failureKind: 'intake-trivial', prCreatedAt: isoAgo(HOUR_MS), decidedAt: isoAgo(30 * 60_000) },
  // Opened 45m ago (after cutoff), decided 15m ago -> counts
  { pr: 104, status: 'rejected', failureKind: 'jury-rejection', prCreatedAt: isoAgo(45 * 60_000), decidedAt: isoAgo(15 * 60_000) },
 ];
 const stats = computeIdentityStats(entries, { now: NOW, lockoutSinceMs: cutoff });
 assert.equal(stats.penaltyStreak, 2, 'only PRs opened at/after lockoutSinceMs count');
 assert.equal(stats.zeroUntilMs, 0, '2 < threshold 3 -> not paused');
 assert.deepEqual(
  stats.penaltyFailures.map(f => ({ pr: f.pr, failureKind: f.failureKind, prCreatedAt: f.prCreatedAt })),
  [
   { pr: 104, failureKind: 'jury-rejection', prCreatedAt: isoAgo(45 * 60_000) },
   { pr: 103, failureKind: 'intake-trivial', prCreatedAt: isoAgo(HOUR_MS) },
  ]
 );

 // 3rd PR opened at/after cutoff triggers pause
 const stats3 = computeIdentityStats([
  ...entries,
  { pr: 105, status: 'invalid', failureKind: 'intake-static', prCreatedAt: isoAgo(20 * 60_000), decidedAt: isoAgo(5 * 60_000) },
 ], { now: NOW, lockoutSinceMs: cutoff });
 assert.equal(stats3.penaltyStreak, 3);
 assert.equal(stats3.zeroUntilMs, NOW - 5 * 60_000 + 6 * HOUR_MS);

 // openIndexEntry persists prCreatedAt from report or previous ONLY when cap is enabled
 const problem = {
  policy: { version: 7 },
  deployment: { contract: CONTRACT_A, chainId: 61999, repository: 'MuncleUscles/pq-evm-blueprints' },
 };
 const claim = { pr: 105, head: 'h105', wallet: WALLET_1, policy: 'p', protocol_commit: 'c' };
 const reportWithCreated = {
  status: 'invalid',
  githubAuthorId: 4242,
  prCreatedAt: '2026-12-14T17:40:00.000Z',
  transactions: {},
  updatedAt: '2026-12-14T17:55:00.000Z',
  completedAt: '2026-12-14T17:55:00.000Z',
 };
 const off = openIndexEntry({ report: reportWithCreated, problem, claim, id: 'id-105', commentId: 1, env: {} });
 assert.equal('prCreatedAt' in off, false, 'off-mode omits prCreatedAt');
 const on = openIndexEntry({ report: reportWithCreated, problem, claim, id: 'id-105', commentId: 1, env: { OPEN_INTAKE_CAP: 'enforce' } });
 assert.equal(on.prCreatedAt, '2026-12-14T17:40:00.000Z');
 const reportWithoutCreated = { ...reportWithCreated };
 delete reportWithoutCreated.prCreatedAt;
 const preserved = openIndexEntry({
  report: reportWithoutCreated,
  problem,
  claim,
  id: 'id-105',
  commentId: 1,
  env: { OPEN_INTAKE_CAP: 'report' },
  previous: { prCreatedAt: '2026-12-14T17:40:00.000Z' },
 });
 assert.equal(preserved.prCreatedAt, '2026-12-14T17:40:00.000Z');
});
