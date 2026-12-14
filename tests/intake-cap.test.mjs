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
 isReasonEnforced,
 hasEnforcedReason,
 classifyOpenPrsForCap,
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
  enabled: false,
 });
 assert.deepEqual(capConfig({ OPEN_INTAKE_CAP: 'report' }), {
  mode: 'report',
  lockoutMode: 'off',
  uncreditedPool: INTAKE_CAP_DEFAULT_UNCREDITED_POOL,
  enabled: true,
 });
 assert.deepEqual(capConfig({
  OPEN_INTAKE_CAP: 'enforce',
  OPEN_INTAKE_FAILURE_LOCKOUT: 'enforce',
  OPEN_INTAKE_UNCREDITED_POOL: '250',
 }), {
  mode: 'enforce',
  lockoutMode: 'enforce',
  uncreditedPool: 250,
  enabled: true,
 });
 assert.deepEqual(capConfig({
  OPEN_INTAKE_CAP: 'enforce',
  OPEN_INTAKE_UNCREDITED_POOL: 'off',
 }), {
  mode: 'enforce',
  lockoutMode: 'off',
  uncreditedPool: null,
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

 // PR #14: pool Tier 2 budget exhausted -> held by uncredited-pool
 const d14 = result.byPrNumber.get(14);
 assert.equal(d14.tier, 2);
 assert.equal(d14.eligibleForSelection, false);
 assert.equal(d14.holdReason, 'uncredited-pool');
 assert.equal(d14.overCapAtOpen, true);
 assert.equal(d14.openCloseReason, 'uncredited-pool');

 // PR #15: Tier 3 unsigned, over uncredited pool
 const d15 = result.byPrNumber.get(15);
 assert.equal(d15.tier, 3);
 assert.equal(d15.eligibleForSelection, false);
 assert.equal(d15.overCapAtOpen, true);
 assert.equal(d15.openCloseReason, 'uncredited-pool');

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

test('formatCapCloseComment formats all three close reasons clearly without time estimates', () => {
 const repo = 'MuncleUscles/pq-evm-blueprints';
 const lockoutBody = formatCapCloseComment({
  decision: { openCloseReason: 'failure-lockout', zeroUntilMs: NOW + 6 * HOUR_MS },
  repo,
 });
 assert.match(lockoutBody, /temporarily \*\*0\*\*/);
 assert.match(lockoutBody, /2026-12-15T00:00:00\.000Z/);
 assert.match(lockoutBody, /evidence\/index\.json/);
 assert.match(lockoutBody, /milestone result/);

 const poolBody = formatCapCloseComment({
  decision: { openCloseReason: 'uncredited-pool', uncreditedPoolCount: 105, uncreditedPoolLimit: 100 },
  config: capConfig({ OPEN_INTAKE_CAP: 'enforce', OPEN_INTAKE_UNCREDITED_POOL: '100' }),
  repo,
 });
 assert.match(poolBody, /105 in flight, limit 100/);

 const capBody = formatCapCloseComment({
  decision: { openCloseReason: 'account-cap', accountInFlight: 3, cap: 1 },
  repo,
 });
 assert.match(capBody, /3 undecided pull requests in flight, cap 1/);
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

 // PR #2 is overCapAtOpen (accountRank 2 > cap 1, poolRank 2 > pool 1), BUT eligible for selection because PR #1 didn't consume Tier 2 budget!
 const d2 = result.byPrNumber.get(2);
 assert.equal(d2.tier, 2);
 assert.equal(d2.eligibleForSelection, true);
 assert.equal(d2.holdReason, null);
 assert.deepEqual(d2.holdReasons, []);
 assert.equal(d2.overCapAtOpen, true);
 assert.deepEqual(d2.openCloseReasons, ['account-cap', 'uncredited-pool']);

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

 // PR #2: over cap AND over pool AND locked out (report-only) -> MUST enforce account-cap, NOT be masked by report-only failure-lockout!
 const a2 = resA.byPrNumber.get(2);
 assert.equal(a2.eligibleForSelection, false);
 assert.deepEqual(a2.holdReasons, ['failure-lockout', 'account-cap', 'uncredited-pool']);
 assert.equal(a2.holdReason, 'account-cap');
 assert.equal(a2.enforcedHold, true);
 assert.deepEqual(a2.openCloseReasons, ['failure-lockout', 'account-cap', 'uncredited-pool']);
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
