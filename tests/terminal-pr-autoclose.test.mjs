import test from 'node:test';
import assert from 'node:assert/strict';
import {
 AUTO_CLOSE_FAILURE_KINDS,
 TERMINAL_CLOSE_NOTICE,
 classifyIntakeFailure,
 isNewerClaimOrCommandComment,
 shouldAutoCloseTerminalFailure,
 formatTerminalBacklogCloseComment,
 formatPausedHeldCloseComment,
} from '../src/intake-cap.mjs';
import {
 canSafelyCloseTerminalPr,
 maybeCloseTerminalPr,
 formatOpenTrackingComment,
 recordOpenFailure,
} from '../github/open-worker.mjs';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const BRANCH = 'research';
const PR_NUM = 42;
const COMMENT_ID = 1000;

function makeGithub({
 pr = { number: PR_NUM, state: 'open', merged: false, base: { ref: BRANCH }, head: { sha: HEAD_A } },
 commentPages = { 1: [] },
 patchError = null,
 readError = null,
} = {}) {
 const calls = [];
 return {
  calls,
  request: async (endpoint, options = {}) => {
   calls.push({ endpoint, method: options.method || 'GET', body: options.body });
   if (readError && (!options.method || options.method === 'GET')) throw readError;
   if (endpoint === `/pulls/${PR_NUM}` && (!options.method || options.method === 'GET')) {
    return pr;
   }
   if (endpoint === `/pulls/${PR_NUM}` && options.method === 'PATCH') {
    if (patchError) throw patchError;
    return { ...pr, state: options.body?.state ?? 'closed' };
   }
   const match = endpoint.match(/^\/issues\/(\d+)\/comments\?per_page=100&page=(\d+)$/);
   if (match) {
    const page = Number(match[2]);
    return Object.hasOwn(commentPages, page) ? commentPages[page] : [];
   }
   throw new Error(`Unexpected endpoint: ${endpoint}`);
  },
 };
}

test('shouldAutoCloseTerminalFailure admits all 6 qualifying kinds and rejects excluded/non-string values', () => {
 const qualifying = [
  'proof-invalid',
  'intake-static',
  'intake-target',
  'intake-trivial',
  'intake-duplicate',
  'jury-rejection',
 ];
 assert.equal(AUTO_CLOSE_FAILURE_KINDS.size, 6);
 for (const kind of qualifying) {
  assert.equal(shouldAutoCloseTerminalFailure(kind), true, `expected ${kind} to qualify`);
 }
 for (const excluded of ['checker-limit', 'state', 'superseded', null, undefined, '', 'unknown', 123, {}]) {
  assert.equal(shouldAutoCloseTerminalFailure(excluded), false, `expected ${String(excluded)} to be excluded`);
 }
});

test('terminal and paused-held close comment formatters use exact markers and never suggest reopening', () => {
 assert.equal(
  TERMINAL_CLOSE_NOTICE,
  'This pull request is being closed because this submission reached a terminal verdict. To submit a revised version, open a new pull request.'
 );
 assert.doesNotMatch(TERMINAL_CLOSE_NOTICE, /reopen/i);

 const backlog = formatTerminalBacklogCloseComment({ failureKind: 'proof-invalid', prNumber: PR_NUM });
 assert.ok(backlog.startsWith('<!-- open-mathematics-terminal-close -->\n'));
 assert.match(backlog, /Closed: this submission reached a terminal verdict on this commit \(`proof-invalid`\)\./);
 assert.match(backlog, /To submit a revised version, open a new pull request\./);
 assert.doesNotMatch(backlog, /reopen/i);

 const zeroUntilMs = Date.parse('2026-12-15T00:00:00.000Z');
 const paused = formatPausedHeldCloseComment({ zeroUntilMs, streak: 3 });
 assert.ok(paused.startsWith('<!-- open-mathematics-cap-close -->\n'));
 assert.match(paused, /2026-12-15 00:00 UTC/);
 assert.match(paused, /No claim was registered on-chain for this commit\./);
 assert.match(
  paused,
  /To submit a revised version once the pause ends, open a new pull request \(a signed claim on a closed pull request cannot be reused\)\./
 );
 assert.doesNotMatch(paused, /reopen/i);
});

test('canSafelyCloseTerminalPr allows safe open PR and aborts on mutated PR, newer commands, or truncated/malformed comments', async () => {
 // Happy path: open PR, matching head & branch, older claim comment, newer ordinary comment, 2 pages total
 const okGh = makeGithub({
  commentPages: {
   1: [
    ...Array.from({ length: 99 }, (_, i) => ({ id: i + 1, body: `older note ${i}` })),
    { id: COMMENT_ID, body: 'Open-Mathematics-Claim: abc' },
   ],
   2: [
    { id: COMMENT_ID + 1, body: '<!-- open-mathematics-status:1000 -->\nTracker update' },
    { id: COMMENT_ID + 2, body: 'Thanks, I will open a new PR.' },
   ],
  },
 });
 assert.deepEqual(
  await canSafelyCloseTerminalPr({
   github: okGh,
   prNumber: PR_NUM,
   decidedHead: HEAD_A,
   decidedCommentId: COMMENT_ID,
   branch: BRANCH,
  }),
  { ok: true }
 );

 // Changed head.sha
 const changedHead = await canSafelyCloseTerminalPr({
  github: makeGithub({ pr: { number: PR_NUM, state: 'open', merged: false, base: { ref: BRANCH }, head: { sha: HEAD_B } } }),
  prNumber: PR_NUM,
  decidedHead: HEAD_A,
  decidedCommentId: COMMENT_ID,
  branch: BRANCH,
 });
 assert.equal(changedHead.ok, false);
 assert.equal(changedHead.reason, 'head-changed');

 // Changed base.ref
 const changedBase = await canSafelyCloseTerminalPr({
  github: makeGithub({ pr: { number: PR_NUM, state: 'open', merged: false, base: { ref: 'main' }, head: { sha: HEAD_A } } }),
  prNumber: PR_NUM,
  decidedHead: HEAD_A,
  decidedCommentId: COMMENT_ID,
  branch: BRANCH,
 });
 assert.equal(changedBase.ok, false);
 assert.equal(changedBase.reason, 'base-changed');

 // Already closed PR
 const closedPr = await canSafelyCloseTerminalPr({
  github: makeGithub({ pr: { number: PR_NUM, state: 'closed', merged: false, base: { ref: BRANCH }, head: { sha: HEAD_A } } }),
  prNumber: PR_NUM,
  decidedHead: HEAD_A,
  decidedCommentId: COMMENT_ID,
  branch: BRANCH,
 });
 assert.equal(closedPr.ok, false);
 assert.equal(closedPr.reason, 'pr-not-open');

 // Newer claim / retry / process commands
 for (const prefix of ['Open-Mathematics-Claim:', 'Open-Mathematics-Retry:', 'Open-Mathematics-Process:']) {
  const newer = await canSafelyCloseTerminalPr({
   github: makeGithub({
    commentPages: { 1: [{ id: COMMENT_ID + 5, body: `${prefix} payload` }] },
   }),
   prNumber: PR_NUM,
   decidedHead: HEAD_A,
   decidedCommentId: COMMENT_ID,
   branch: BRANCH,
  });
  assert.equal(newer.ok, false, `expected ${prefix} to abort`);
  assert.equal(newer.reason, 'newer-claim-or-command');
 }

 // Truncated comments (3 full pages of 100 comments -> fail closed)
 const fullPage = page => Array.from({ length: 100 }, (_, i) => ({ id: page * 100 + i + 1, body: 'note' }));
 const truncated = await canSafelyCloseTerminalPr({
  github: makeGithub({ commentPages: { 1: fullPage(1), 2: fullPage(2), 3: fullPage(3) } }),
  prNumber: PR_NUM,
  decidedHead: HEAD_A,
  decidedCommentId: COMMENT_ID,
  branch: BRANCH,
 });
 assert.equal(truncated.ok, false);
 assert.equal(truncated.reason, 'comments-truncated');

 // Malformed comments response -> fail closed
 const malformed = await canSafelyCloseTerminalPr({
  github: makeGithub({ commentPages: { 1: { message: 'unexpected object' } } }),
  prNumber: PR_NUM,
  decidedHead: HEAD_A,
  decidedCommentId: COMMENT_ID,
  branch: BRANCH,
 });
 assert.equal(malformed.ok, false);
 assert.equal(malformed.reason, 'comments-malformed');

 // Comment with missing/invalid id -> fail closed
 for (const badComment of [{ body: 'no id' }, { id: 0, body: 'zero id' }, { id: '1001', body: 'string id' }]) {
  const badId = await canSafelyCloseTerminalPr({
   github: makeGithub({ commentPages: { 1: [badComment] } }),
   prNumber: PR_NUM,
   decidedHead: HEAD_A,
   decidedCommentId: COMMENT_ID,
   branch: BRANCH,
  });
  assert.equal(badId.ok, false);
  assert.equal(badId.reason, 'comments-malformed');
 }

 // Missing or invalid required arguments -> fail closed with zero GitHub requests
 for (const badArgs of [
  { prNumber: 0, decidedHead: HEAD_A, decidedCommentId: COMMENT_ID, branch: BRANCH },
  { prNumber: PR_NUM, decidedHead: 'not-a-40-hex-sha', decidedCommentId: COMMENT_ID, branch: BRANCH },
  { prNumber: PR_NUM, decidedHead: HEAD_A, decidedCommentId: null, branch: BRANCH },
  { prNumber: PR_NUM, decidedHead: HEAD_A, decidedCommentId: 0, branch: BRANCH },
  { prNumber: PR_NUM, decidedHead: HEAD_A, decidedCommentId: COMMENT_ID, branch: '' },
 ]) {
  const gh = makeGithub();
  const res = await canSafelyCloseTerminalPr({ github: gh, ...badArgs });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'missing-args');
  assert.equal(gh.calls.length, 0);
 }
});

test('maybeCloseTerminalPr enforces mode guard, failure-kind filter, safety check, and non-fatal PATCH', async () => {
 const completedAt = '2026-12-14T18:00:00.000Z';
 const invalidReport = { status: 'invalid', completedAt, error: 'Proof verifier rejected: type mismatch in Lean proof' };
 const juryReport = { status: 'rejected', record: { status: 'rejected' }, completedAt };

 // Off mode (unset) and report mode do nothing and make zero GitHub requests
 for (const env of [{}, { OPEN_INTAKE_CAP: 'report' }]) {
  const gh = makeGithub();
  const res = await maybeCloseTerminalPr({
   github: gh,
   report: invalidReport,
   prNumber: PR_NUM,
   decidedHead: HEAD_A,
   decidedCommentId: COMMENT_ID,
   branch: BRANCH,
   env,
  });
  assert.equal(res.closed, false);
  assert.equal(res.reason, 'not-enforced');
  assert.equal(gh.calls.length, 0);
 }

 // Enforce mode closes qualifying invalid and jury-rejected PRs
 for (const [label, report, expectedKind] of [
  ['proof-invalid', invalidReport, 'proof-invalid'],
  ['jury-rejection', juryReport, 'jury-rejection'],
  ['intake-target', { status: 'invalid', completedAt, code: 'INTAKE_TARGET' }, 'intake-target'],
 ]) {
  const gh = makeGithub();
  const res = await maybeCloseTerminalPr({
   github: gh,
   report,
   prNumber: PR_NUM,
   decidedHead: HEAD_A,
   decidedCommentId: COMMENT_ID,
   branch: BRANCH,
   env: { OPEN_INTAKE_CAP: 'enforce' },
  });
  assert.deepEqual(res, { closed: true, failureKind: expectedKind }, label);
  const patchCall = gh.calls.find(c => c.method === 'PATCH' && c.endpoint === `/pulls/${PR_NUM}`);
  assert.ok(patchCall, `expected PATCH for ${label}`);
  assert.deepEqual(patchCall.body, { state: 'closed' });
 }

 // Excluded failure kinds (checker-limit, state), non-finalized/blocked/transient reports, and superseded rejections are never closed
 for (const [label, report, expectedReason] of [
  ['checker-limit', { status: 'invalid', completedAt, error: 'Full verifier timed out after 1200s' }, 'excluded-failure-kind'],
  ['state', { status: 'invalid', completedAt, error: 'Canonical PR changed before registration' }, 'excluded-failure-kind'],
  ['registration-state', { status: 'rejected', completedAt, registrationRejection: { reason: 'statement or artifact already reserved credited or historical' } }, 'not-terminal'],
  ['rejected-without-record', { status: 'rejected', completedAt }, 'not-terminal'],
  ['missing-completedAt', { status: 'invalid', error: 'Proof verifier rejected: type mismatch' }, 'not-terminal'],
  ['blockedConsensus', { ...invalidReport, blockedConsensus: true }, 'not-terminal'],
  ['operatorStop', { ...invalidReport, operatorStop: { stage: 'register' } }, 'not-terminal'],
  ['temporaryFailure', { ...invalidReport, temporaryFailure: true }, 'not-terminal'],
  ['superseded', { status: 'rejected', completedAt, superseded: true, record: { status: 'rejected' } }, 'not-terminal'],
  ['resumable', { ...invalidReport, needsResume: true }, 'not-terminal'],
  ['credited', { status: 'credited', completedAt, record: { status: 'credited' } }, 'not-terminal'],
 ]) {
  const gh = makeGithub();
  const res = await maybeCloseTerminalPr({
   github: gh,
   report,
   prNumber: PR_NUM,
   decidedHead: HEAD_A,
   decidedCommentId: COMMENT_ID,
   branch: BRANCH,
   env: { OPEN_INTAKE_CAP: 'enforce' },
  });
  assert.equal(res.closed, false, label);
  assert.equal(res.reason, expectedReason, label);
  assert.equal(gh.calls.length, 0, `expected zero GitHub calls for ${label}`);
 }

 // Non-fatal if PATCH throws
 const warnings = [];
 const failingGh = makeGithub({ patchError: new Error('GitHub 500') });
 const failed = await maybeCloseTerminalPr({
  github: failingGh,
  report: invalidReport,
  prNumber: PR_NUM,
  decidedHead: HEAD_A,
  decidedCommentId: COMMENT_ID,
  branch: BRANCH,
  env: { OPEN_INTAKE_CAP: 'enforce' },
  log: { warn: (...args) => warnings.push(args.join(' ')) },
 });
 assert.deepEqual(failed, { closed: false, reason: 'close-failed', failureKind: 'proof-invalid' });
 assert.equal(warnings.length, 1);
});

test('classifyIntakeFailure protects expanded checker-limit and state/infra patterns from auto-close', () => {
 const checkerLimitErrors = [
  'Ratchet verifier timed out (not judged)',
  'CaDiCaL exhausted its deterministic budget on stage 2',
  'Z3 returned unknown for equivalence query',
  'Symbolic execution path budget exhausted',
  'EVM step budget exhausted',
  'deterministic timeout: maximum number of heartbeats reached',
  'Verifier output exceeded bound',
  'Serialized proof node bound exceeded',
  'Serialized proof exceeds size bound',
  'Stage module objects exceed bound',
  'Total serialized export exceeds bound',
  'Stage output frame exceeds bound',
  'Credited dependency closure too large',
  'Proof verifier rejected: isolated verification did not finish',
  'Proof checks passed. The verifier reached its limit tracing dependency credit.',
  'Stack space overflow: current size 33624 bytes',
  'Heap exhausted during verification',
  'terminate called after throwing an instance of std::bad_alloc',
  'Process terminated: Out of Memory',
  'RecursionError: maximum recursion depth exceeded',
  'Proof verifier rejected: Kernel nanoda rejected serialized proof: Isolated stage rejected input:   ',
 ];
 for (const error of checkerLimitErrors) {
  const kind = classifyIntakeFailure({ status: 'invalid', error });
  assert.equal(kind, 'checker-limit', `expected checker-limit for: ${error}`);
  assert.equal(shouldAutoCloseTerminalFailure(kind), false);
 }

 // A kernel isolated stage with an actual diagnostic message after the colon stays proof-invalid
 const realKernelFailure = classifyIntakeFailure({
  status: 'invalid',
  error: 'Proof verifier rejected: Kernel nanoda rejected serialized proof: Isolated stage rejected input: unknown constant Foo.bar',
 });
 assert.equal(realKernelFailure, 'proof-invalid');
 assert.equal(shouldAutoCloseTerminalFailure(realKernelFailure), true);

 const stateErrors = [
  'Awaiting the contributor wallet’s finalized Studio submission',
  'Stale claim on PR #42',
  'Selected comment does not belong to this PR author',
  'Selected claim comment was edited after signing',
  'Credited dependency is not an exact canonical merge',
  'GitHub PR merge status is missing',
  'Wrong native chain 61500',
  'Pinned Lean image ID required',
  'Pinned TRUSTED_RATCHET_IMAGE is missing',
  'Proof verifier used a different Lean image',
  'live contract code differs from the reviewed deployment source',
  'Studionet native configuration or role mismatch',
 ];
 for (const error of stateErrors) {
  const kind = classifyIntakeFailure({ status: 'invalid', error });
  assert.equal(kind, 'state', `expected state for: ${error}`);
  assert.equal(shouldAutoCloseTerminalFailure(kind), false);
 }
});

test('formatOpenTrackingComment appends TERMINAL_CLOSE_NOTICE and updates whoActsNext only in enforce mode for qualifying finalized terminal outcomes', () => {
 const problem = {
  deployment: { repository: 'MuncleUscles/pq-evm-blueprints', branch: BRANCH },
 };
 const candidate = {
  commentId: COMMENT_ID,
  claim: { pr: PR_NUM, head: HEAD_A, wallet: '0x' + '1'.repeat(40) },
 };
 const completedAt = '2026-12-14T18:00:00.000Z';

 const proofInvalid = { id: 'pr-42-aaaaaaaaaaaa-bbbbbbbbbbbb', status: 'invalid', completedAt, error: 'Proof verifier rejected: type mismatch' };
 const unfinalizedInvalid = { id: 'pr-42-aaaaaaaaaaaa-bbbbbbbbbbbb', status: 'invalid', error: 'Proof verifier rejected: type mismatch' };
 const checkerLimit = { id: 'pr-42-aaaaaaaaaaaa-bbbbbbbbbbbb', status: 'invalid', completedAt, error: 'Full verifier timed out after 1200s' };
 const juryRejected = {
  id: 'pr-42-aaaaaaaaaaaa-bbbbbbbbbbbb',
  status: 'rejected',
  completedAt,
  record: { status: 'rejected', verdict: { reason: 'Not novel' } },
 };
 const supersededRejected = { ...juryRejected, superseded: true };

 const offBody = formatOpenTrackingComment({ report: proofInvalid, problem, candidate, env: {} });
 const reportBody = formatOpenTrackingComment({ report: proofInvalid, problem, candidate, env: { OPEN_INTAKE_CAP: 'report' } });
 const enforceBody = formatOpenTrackingComment({ report: proofInvalid, problem, candidate, env: { OPEN_INTAKE_CAP: 'enforce' } });

 assert.equal(offBody.includes(TERMINAL_CLOSE_NOTICE), false);
 assert.equal(reportBody, offBody);
 assert.equal(enforceBody.includes(TERMINAL_CLOSE_NOTICE), true);
 assert.doesNotMatch(enforceBody, /Push a new commit/i);
 assert.doesNotMatch(enforceBody, /reopen/i);
 assert.match(enforceBody, /open a new pull request/i);

 assert.equal(
  formatOpenTrackingComment({ report: unfinalizedInvalid, problem, candidate, env: { OPEN_INTAKE_CAP: 'enforce' } }).includes(TERMINAL_CLOSE_NOTICE),
  false
 );
 assert.equal(
  formatOpenTrackingComment({ report: juryRejected, problem, candidate, env: { OPEN_INTAKE_CAP: 'enforce' } }).includes(TERMINAL_CLOSE_NOTICE),
  true
 );
 assert.equal(
  formatOpenTrackingComment({ report: checkerLimit, problem, candidate, env: { OPEN_INTAKE_CAP: 'enforce' } }).includes(TERMINAL_CLOSE_NOTICE),
  false
 );
 assert.equal(
  formatOpenTrackingComment({ report: supersededRejected, problem, candidate, env: { OPEN_INTAKE_CAP: 'enforce' } }).includes(TERMINAL_CLOSE_NOTICE),
  false
 );
});

test('recordOpenFailure sets completedAt on settled invalid verdicts and leaves it unset on temporary, blocked, or fatal infra failures', async () => {
 const noop = async () => {};

 // Non-registration invalid verdict (e.g. Policy v8 or non-preverified v7 verifier failure) gets completedAt
 const settled = { id: 'pr-42-aaaaaaaaaaaa-bbbbbbbbbbbb', status: 'verifying', transactions: {} };
 await recordOpenFailure({
  report: settled,
  error: Error('Proof verifier rejected: type mismatch in Lean proof'),
  save: noop,
  check: noop,
 });
 assert.equal(settled.status, 'invalid');
 assert.equal(typeof settled.completedAt, 'string');
 assert.ok(Number.isFinite(Date.parse(settled.completedAt)));

 // Temporary failure stays non-terminal without completedAt
 const temporary = { id: 'pr-42-aaaaaaaaaaaa-bbbbbbbbbbbb', status: 'verifying', transactions: {} };
 await recordOpenFailure({
  report: temporary,
  error: Object.assign(Error('Network unavailable during proof verification'), { code: 'RESEARCH_NETWORK' }),
  save: noop,
  check: noop,
 });
 assert.equal(temporary.completedAt, undefined);

 // Consensus-blocked failure leaves completedAt unset
 const blocked = { id: 'pr-42-aaaaaaaaaaaa-bbbbbbbbbbbb', status: 'verifying', transactions: {} };
 await recordOpenFailure({
  report: blocked,
  error: Error('Transaction VALIDATORS_TIMEOUT: 0x1234'),
  save: noop,
  check: noop,
 });
 assert.equal(blocked.blockedConsensus, true);
 assert.equal(blocked.completedAt, undefined);

 // Fatal / runner / Docker infra failures leave completedAt unset
 for (const msg of [
  'Proof verifier rejected: Wrong native chain',
  'Cannot connect to the Docker daemon at unix:///var/run/docker.sock',
  'Proof verifier rejected: isolated verification did not finish',
  'Pinned Lean image ID required',
 ]) {
  const infra = { id: 'pr-42-aaaaaaaaaaaa-bbbbbbbbbbbb', status: 'verifying', transactions: {} };
  await recordOpenFailure({
   report: infra,
   error: Error(msg),
   save: noop,
   check: noop,
  });
  assert.equal(infra.completedAt, undefined, `expected no completedAt for fatal infra error: ${msg}`);
 }
});

test('isNewerClaimOrCommandComment and terminal auto-close allow Process/pre-verdict Retry for the decided claim while blocking newer/malformed commands', async () => {
 const decidedAt = '2026-12-14T18:00:00.000Z';
 const decidedAtMs = Date.parse(decidedAt);
 const beforeDecided = '2026-12-14T17:55:00.000Z';
 const afterDecided = '2026-12-14T18:05:00.000Z';
 const txHash = '0x' + 'a'.repeat(64);

 // 1. Claim C -> Process C (id = C+1): does NOT block close
 assert.equal(
  isNewerClaimOrCommandComment(
   { id: COMMENT_ID + 1, body: `Open-Mathematics-Process: ${COMMENT_ID}` },
   { afterCommentId: COMMENT_ID, decidedAtMs }
  ),
  false
 );
 // GraphQL databaseId shape also works
 assert.equal(
  isNewerClaimOrCommandComment(
   { databaseId: COMMENT_ID + 1, body: `Open-Mathematics-Process: ${COMMENT_ID}` },
   { afterCommentId: COMMENT_ID, decidedAtMs }
  ),
  false
 );

 // 2. Process targeting a newer claim (> C) or malformed Process: blocks close (fails closed)
 assert.equal(
  isNewerClaimOrCommandComment(
   { id: COMMENT_ID + 1, body: `Open-Mathematics-Process: ${COMMENT_ID + 5}` },
   { afterCommentId: COMMENT_ID, decidedAtMs }
  ),
  true
 );
 assert.equal(
  isNewerClaimOrCommandComment(
   { id: COMMENT_ID + 1, body: 'Open-Mathematics-Process: abc' },
   { afterCommentId: COMMENT_ID, decidedAtMs }
  ),
  true
 );

 // 3. Claim with id > C: always blocks close
 assert.equal(
  isNewerClaimOrCommandComment(
   { id: COMMENT_ID + 1, body: 'Open-Mathematics-Claim: deadbeef' },
   { afterCommentId: COMMENT_ID, decidedAtMs }
  ),
  true
 );
 // Claim with id <= C: does not block
 assert.equal(
  isNewerClaimOrCommandComment(
   { id: COMMENT_ID, body: 'Open-Mathematics-Claim: deadbeef' },
   { afterCommentId: COMMENT_ID, decidedAtMs }
  ),
  false
 );

 // 4. Retry C <txHash> created BEFORE decidedAtMs: does NOT block close
 assert.equal(
  isNewerClaimOrCommandComment(
   { id: COMMENT_ID + 2, body: `Open-Mathematics-Retry: ${COMMENT_ID} ${txHash}`, created_at: beforeDecided },
   { afterCommentId: COMMENT_ID, decidedAtMs }
  ),
  false
 );
 // Retry C <txHash> created AFTER decidedAtMs or with missing decidedAtMs: blocks close
 assert.equal(
  isNewerClaimOrCommandComment(
   { id: COMMENT_ID + 2, body: `Open-Mathematics-Retry: ${COMMENT_ID} ${txHash}`, created_at: afterDecided },
   { afterCommentId: COMMENT_ID, decidedAtMs }
  ),
  true
 );
 assert.equal(
  isNewerClaimOrCommandComment(
   { id: COMMENT_ID + 2, body: `Open-Mathematics-Retry: ${COMMENT_ID} ${txHash}`, created_at: beforeDecided },
   { afterCommentId: COMMENT_ID }
  ),
  true
 );
 // Retry targeting newer claim (> C) even if created before decidedAtMs: blocks close
 assert.equal(
  isNewerClaimOrCommandComment(
   { id: COMMENT_ID + 2, body: `Open-Mathematics-Retry: ${COMMENT_ID + 1} ${txHash}`, created_at: beforeDecided },
   { afterCommentId: COMMENT_ID, decidedAtMs }
  ),
  true
 );

 // 5. Malformed comment (missing/invalid id): fails closed
 assert.equal(isNewerClaimOrCommandComment({ body: 'hello' }, { afterCommentId: COMMENT_ID, decidedAtMs }), true);
 assert.equal(isNewerClaimOrCommandComment(null, { afterCommentId: COMMENT_ID, decidedAtMs }), true);

 // 6. End-to-end: Claim C -> Process C (id = C+1) -> terminal verdict CLOSES the PR
 const processWakeGh = makeGithub({
  commentPages: {
   1: [
    { id: COMMENT_ID, body: 'Open-Mathematics-Claim: deadbeef', created_at: '2026-12-14T17:50:00.000Z' },
    { id: COMMENT_ID + 1, body: `Open-Mathematics-Process: ${COMMENT_ID}`, created_at: '2026-12-14T17:51:00.000Z' },
    { id: COMMENT_ID + 2, body: `Open-Mathematics-Retry: ${COMMENT_ID} ${txHash}`, created_at: beforeDecided },
   ],
  },
 });
 const safeRes = await canSafelyCloseTerminalPr({
  github: processWakeGh,
  prNumber: PR_NUM,
  decidedHead: HEAD_A,
  decidedCommentId: COMMENT_ID,
  branch: BRANCH,
  decidedAtMs,
 });
 assert.deepEqual(safeRes, { ok: true });

 const closeRes = await maybeCloseTerminalPr({
  github: processWakeGh,
  report: { status: 'invalid', completedAt: decidedAt, error: 'Proof verifier rejected: type mismatch in Lean proof' },
  prNumber: PR_NUM,
  decidedHead: HEAD_A,
  decidedCommentId: COMMENT_ID,
  branch: BRANCH,
  env: { OPEN_INTAKE_CAP: 'enforce' },
 });
 assert.deepEqual(closeRes, { closed: true, failureKind: 'proof-invalid' });
 assert.ok(processWakeGh.calls.some(c => c.method === 'PATCH' && c.endpoint === `/pulls/${PR_NUM}`));

 // 7. End-to-end: Retry created AFTER completedAt blocks close
 const postVerdictRetryGh = makeGithub({
  commentPages: {
   1: [
    { id: COMMENT_ID, body: 'Open-Mathematics-Claim: deadbeef', created_at: '2026-12-14T17:50:00.000Z' },
    { id: COMMENT_ID + 2, body: `Open-Mathematics-Retry: ${COMMENT_ID} ${txHash}`, created_at: afterDecided },
   ],
  },
 });
 const blockedRes = await maybeCloseTerminalPr({
  github: postVerdictRetryGh,
  report: { status: 'invalid', completedAt: decidedAt, error: 'Proof verifier rejected: type mismatch in Lean proof' },
  prNumber: PR_NUM,
  decidedHead: HEAD_A,
  decidedCommentId: COMMENT_ID,
  branch: BRANCH,
  env: { OPEN_INTAKE_CAP: 'enforce' },
 });
 assert.deepEqual(blockedRes, { closed: false, reason: 'newer-claim-or-command', failureKind: 'proof-invalid' });
 assert.equal(postVerdictRetryGh.calls.some(c => c.method === 'PATCH'), false);
});
