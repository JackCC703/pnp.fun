// Per-contributor in-flight cap, shared uncredited pool, and consecutive-failure
// lockout computed purely from public track evidence (`evidence/index.json`) and
// the current open pull-request listing.

export const INTAKE_CAP_WINDOW_DAYS = 14;
export const INTAKE_CAP_MAX = 50;
export const INTAKE_CAP_DEFAULT_UNCREDITED_POOL = 100;
export const PENALTY_FAILURE_KINDS = new Set([
 'jury-rejection',
 'intake-static',
 'intake-target',
 'intake-trivial',
 'intake-duplicate',
]);
export const AUTO_CLOSE_FAILURE_KINDS = new Set([
 'proof-invalid',
 'intake-static',
 'intake-target',
 'intake-trivial',
 'intake-duplicate',
 'jury-rejection',
]);
export const TERMINAL_CLOSE_NOTICE = 'This pull request is being closed because this submission reached a terminal verdict. To submit a revised version, open a new pull request.';

export function shouldAutoCloseTerminalFailure(failureKind) {
 return typeof failureKind === 'string' && AUTO_CLOSE_FAILURE_KINDS.has(failureKind);
}

/**
 * True iff `comment` is a newer claim or command comment that should block
 * auto-closing a PR decided at `afterCommentId` / `decidedAtMs`. Fails closed
 * on malformed comments or unparsable commands.
 */
export function isNewerClaimOrCommandComment(comment, { afterCommentId = 0, decidedAtMs = NaN } = {}) {
 const id = comment?.id ?? comment?.databaseId ?? null;
 if (!(typeof id === 'number' && Number.isSafeInteger(id) && id > 0)) return true;
 if (id <= afterCommentId) return false;
 const body = typeof comment?.body === 'string' ? comment.body.trimStart() : '';
 if (/^Open-Mathematics-Claim:/.test(body)) return true;
 if (/^Open-Mathematics-Process:/.test(body)) {
  const m = body.trim().match(/^Open-Mathematics-Process:\s*([1-9][0-9]*)$/);
  if (m && Number(m[1]) <= afterCommentId) return false;
  return true;
 }
 if (/^Open-Mathematics-Retry:/.test(body)) {
  const m = body.trim().match(/^Open-Mathematics-Retry:\s*([1-9][0-9]*)\b/);
  if (m && Number(m[1]) <= afterCommentId && Number.isFinite(decidedAtMs)) {
   const createdMs = Date.parse(comment?.created_at ?? comment?.createdAt ?? '');
   if (Number.isFinite(createdMs) && createdMs < decidedAtMs) return false;
  }
  return true;
 }
 return false;
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const LOCKOUT_BASE_MS = 6 * HOUR_MS;
const LOCKOUT_MAX_MS = 7 * DAY_MS;

const CREDITED_STATUSES = new Set(['credited', 'approved']);
const DECIDED_STATUSES = new Set(['credited', 'approved', 'rejected', 'invalid']);
const TERMINAL_DECISION_STATUSES = new Set(['credited', 'rejected', 'invalid']);
const TIER1_STATUSES = new Set([
 'verifying',
 'registration-pending',
 'submitted',
 'provisional',
 'challenged',
 'approved',
 'dependency-audit-pending',
]);

const CODE_TO_FAILURE_KIND = new Map([
 ['INTAKE_STATIC', 'intake-static'],
 ['INTAKE_TARGET', 'intake-target'],
 ['INTAKE_TRIVIAL', 'intake-trivial'],
 ['INTAKE_DUPLICATE', 'intake-duplicate'],
 ['INTAKE_PROBE_UNAVAILABLE', 'checker-limit'],
 ['DEPENDENCY_AUDIT_LIMIT', 'checker-limit'],
 ['NOTE_ACCOUNT_LIMIT', 'state'],
]);

const CHECKER_LIMIT_RE = /Full verifier timed out|Verifier process timed out|Ratchet verifier timed out \(not judged\)|CaDiCaL exhausted its deterministic budget|Z3 returned unknown|path budget exhausted|step budget exhausted|maximum number of heartbeats|Verifier output exceeded bound|Serialized proof node bound|Serialized proof exceeds size bound|Stage module objects exceed bound|Total serialized export exceeds bound|Stage output frame exceeds bound|Credited dependency closure|isolated verification did not finish|reached its limit tracing dependency credit|Stack space overflow|Heap exhausted|std::bad_alloc|out of memory|maximum recursion depth exceeded|overflowed its stack|stack overflow|WHNF|fuel|memory|oom|Killed|exceed 32768-byte|exceeds the contract limit|Verifier stdout exceeds bound|Verifier stderr exceeds bound|Proof reference reduction budget exceeded|Lean intake probe unavailable|Triviality probe unavailable/i;
const EMPTY_ISOLATED_STAGE_RE = /Kernel .* rejected serialized proof: Isolated stage rejected input:\s*$/;
const STATE_FAILURE_RE = /Canonical PR changed|PR changed|PR is not an open|Stale PR expired|Canonical branch|Submission slug already exists|Dependency must be credited|Dependency .* not credited|Credited dependency is not an exact canonical merge|does not beat the live best|at most 1 credited non-formal research note per track|statement or artifact already reserved credited or historical|Unregistered claim invalidated|Original signed comment became unavailable|Awaiting the contributor wallet|Stale claim|Selected comment does not belong to this PR author|Selected claim comment was edited|GitHub PR merge status is missing|Wrong native chain|Pinned Lean image ID required|Pinned TRUSTED_RATCHET_IMAGE|Proof verifier used a different Lean image|live contract code differs from the reviewed deployment source|native configuration or role mismatch/i;

function normalizeMode(raw) {
 const value = typeof raw === 'string' ? raw.trim() : '';
 return value === 'report' || value === 'enforce' ? value : 'off';
}

function normalizeAuthorId(value) {
 if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
 if (typeof value === 'string') {
  const trimmed = value.trim();
  if (/^[1-9][0-9]*$/.test(trimmed)) return trimmed;
 }
 return null;
}

function normalizeWallet(value) {
 if (typeof value !== 'string') return null;
 const trimmed = value.trim().toLowerCase();
 return trimmed ? trimmed : null;
}

function entryTimestampMs(entry) {
 return Date.parse(entry?.decidedAt ?? entry?.updatedAt ?? '');
}

function prHeadSha(pr) {
 const sha = pr?.headSha ?? pr?.head?.sha;
 return typeof sha === 'string' && sha ? sha : null;
}

function prAuthorId(pr) {
 return normalizeAuthorId(pr?.authorId ?? pr?.user?.id ?? pr?.author?.databaseId);
}

function prCreatedAtMs(pr) {
 const ts = Date.parse(pr?.createdAt ?? pr?.created_at ?? '');
 return Number.isFinite(ts) ? ts : 0;
}

function prNumericId(pr) {
 const raw = pr?.id ?? pr?.databaseId ?? pr?.number ?? 0;
 const num = Number(raw);
 return Number.isFinite(num) ? num : 0;
}

/**
 * True iff a PR or its signed claim was created at or after the rollout cutoff.
 * Fails closed (returns `false`, grandfathering the submission) when the cutoff
 * is unset or timestamps are missing/unparseable.
 */
export function isPostRolloutSubmission({ pr, claimInfo, cutoffMs } = {}) {
 if (!Number.isFinite(cutoffMs)) return false;
 const prCreatedMs = Date.parse(pr?.createdAt ?? pr?.created_at ?? '');
 const claimCreatedMs = Date.parse(claimInfo?.commentCreatedAt ?? '');
 return (Number.isFinite(prCreatedMs) && prCreatedMs >= cutoffMs) ||
  (Number.isFinite(claimCreatedMs) && claimCreatedMs >= cutoffMs);
}

/**
 * Parse repository variables controlling the in-flight cap, shared uncredited
 * pool, and consecutive-failure lockout. Everything defaults to off.
 */
export function capConfig(env = process.env) {
 const source = env ?? {};
 const mode = normalizeMode(source.OPEN_INTAKE_CAP);
 const lockoutMode = normalizeMode(source.OPEN_INTAKE_FAILURE_LOCKOUT);
 const enabled = mode !== 'off';
 const rawPool = source.OPEN_INTAKE_UNCREDITED_POOL !== undefined
  ? String(source.OPEN_INTAKE_UNCREDITED_POOL).trim()
  : '';
 let uncreditedPool;
 if (rawPool === 'off') {
  uncreditedPool = null;
 } else if (/^[1-9][0-9]*$/.test(rawPool)) {
  const parsed = Number(rawPool);
  uncreditedPool = parsed >= 1 && parsed <= 10000
   ? parsed
   : (enabled ? INTAKE_CAP_DEFAULT_UNCREDITED_POOL : null);
 } else {
  uncreditedPool = enabled ? INTAKE_CAP_DEFAULT_UNCREDITED_POOL : null;
 }
 const rawLockoutSince = typeof source.OPEN_INTAKE_LOCKOUT_SINCE === 'string'
  ? source.OPEN_INTAKE_LOCKOUT_SINCE.trim()
  : '';
 const parsedLockoutSince = rawLockoutSince ? Date.parse(rawLockoutSince) : NaN;
 const lockoutSinceMs = Number.isFinite(parsedLockoutSince) ? parsedLockoutSince : null;
 return { mode, lockoutMode, uncreditedPool, lockoutSinceMs, enabled };
}

/**
 * Classify a worker report's failure kind for failure-lockout accounting.
 * Pure function: inspects structured error codes and exact diagnostic messages.
 */
export function classifyIntakeFailure(report) {
 if (!report || typeof report !== 'object') return null;
 if (CREDITED_STATUSES.has(report.status)) return null;
 if (report.status === 'expired') return 'state';
 if (report.status === 'rejected' && report.superseded === true) return 'superseded';
 if (report.status === 'rejected' && report.record?.status === 'rejected' && !report.superseded) {
  return 'jury-rejection';
 }

 const code = report.errorCode ?? report.code ?? report.preverifyRejection?.code;
 if (typeof code === 'string' && CODE_TO_FAILURE_KIND.has(code)) {
  return CODE_TO_FAILURE_KIND.get(code);
 }

 const text = String(report.error ?? report.registrationRejection?.reason ?? '');
 if (/Line \d+ contains a module header inside the bundle namespace\.|Line \d+ declares Lean syntax, macro, notation, or tactic shadowing inside the bundle namespace/.test(text)) return 'intake-static';
 if (/Target rule failed\s*[—-]/.test(text)) return 'intake-target';
 if (/Triviality rule failed \(\d+\/\d+ parts closed/.test(text)) return 'intake-trivial';
 if (/Identical statement already credited as /.test(text)) return 'intake-duplicate';
 if (CHECKER_LIMIT_RE.test(text) || EMPTY_ISOLATED_STAGE_RE.test(text)) return 'checker-limit';
 if (STATE_FAILURE_RE.test(text)) return 'state';

 if (report.status === 'rejected') return 'state';
 if (report.status === 'invalid') return 'proof-invalid';
 return null;
}

/** Lowercased ledger contract addresses belonging to one track (including predecessors). */
export function trackScopeAddresses(deployment) {
 const addresses = new Set();
 for (const addr of [
  deployment?.address,
  deployment?.contract,
  deployment?.predecessor?.address,
  deployment?.pagedPredecessor?.address,
 ]) {
  if (typeof addr === 'string' && addr.trim()) addresses.add(addr.trim().toLowerCase());
 }
 return addresses;
}

/** Filter public index entries to those belonging to this track's contract lineage. */
export function filterIndexEntriesForTrack(indexEntries, deployment) {
 if (!Array.isArray(indexEntries)) return [];
 const addresses = trackScopeAddresses(deployment);
 if (addresses.size === 0) return indexEntries.filter(Boolean);
 return indexEntries.filter(entry => {
  if (!entry || typeof entry !== 'object') return false;
  if (!entry.contract) return true;
  return typeof entry.contract === 'string' && addresses.has(entry.contract.toLowerCase());
 });
}

/**
 * Compute credited history, 14-day rolling cap, and consecutive penalty-failure
 * lockout for one identity (either a numeric GitHub author ID or a wallet).
 */
export function computeIdentityStats(entries, { now = Date.now(), windowDays = INTAKE_CAP_WINDOW_DAYS, lockoutSinceMs = null } = {}) {
 const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
 const windowMs = windowDays * DAY_MS;

 let creditedAllTime = 0;
 let credited14d = 0;
 let decided14d = 0;
 const dated = [];

 for (const entry of list) {
  const ts = entryTimestampMs(entry);
  // Ignore entries dated ahead of the current clock in both rolling window and lockout streak.
  if (Number.isFinite(ts) && ts > now) continue;
  if (CREDITED_STATUSES.has(entry.status)) creditedAllTime++;
  if (!Number.isFinite(ts)) continue;
  dated.push({ entry, ts });
  if (now - ts <= windowMs) {
   if (CREDITED_STATUSES.has(entry.status)) credited14d++;
   if (DECIDED_STATUSES.has(entry.status)) decided14d++;
  }
 }

 const cap = creditedAllTime === 0
  ? 1
  : Math.min(INTAKE_CAP_MAX, 2 + (decided14d > 0 ? Math.round(credited14d * (credited14d / decided14d)) : 0));

 dated.sort((a, b) => b.ts - a.ts);
 let penaltyStreak = 0;
 let latestPenaltyMs = null;
 const penaltyFailures = [];
 for (const { entry, ts } of dated) {
  if (CREDITED_STATUSES.has(entry.status)) break;
  if (PENALTY_FAILURE_KINDS.has(entry.failureKind)) {
   if (lockoutSinceMs !== null) {
    const prOpenedTs = Date.parse(entry.prCreatedAt ?? '');
    const effectiveTs = Number.isFinite(prOpenedTs) ? prOpenedTs : ts;
    if (effectiveTs < lockoutSinceMs) continue;
   }
   if (latestPenaltyMs === null) latestPenaltyMs = ts;
   penaltyStreak++;
   penaltyFailures.push({
    pr: entry.pr ?? null,
    failureKind: entry.failureKind,
    ts,
    prCreatedAt: entry.prCreatedAt ?? null,
   });
  }
 }

 const lockoutThreshold = creditedAllTime === 0 ? 3 : 8;
 let zeroUntilMs = 0;
 if (penaltyStreak >= lockoutThreshold && Number.isFinite(latestPenaltyMs)) {
  const durationMs = Math.min(LOCKOUT_MAX_MS, LOCKOUT_BASE_MS * (2 ** (penaltyStreak - lockoutThreshold)));
  zeroUntilMs = latestPenaltyMs + durationMs;
 }

 return {
  creditedAllTime,
  credited14d,
  decided14d,
  cap,
  penaltyStreak,
  lockoutThreshold,
  zeroUntilMs,
  latestPenaltyMs,
  penaltyFailures,
 };
}

/**
 * Index public evidence entries by numeric `githubAuthorId` and lowercased `wallet`
 * for O(1) identity lookups during a selection or opening pass.
 */
export function buildCapIndex(indexEntries, { deployment = null, now = Date.now(), lockoutSinceMs = null } = {}) {
 const scoped = filterIndexEntriesForTrack(indexEntries, deployment);
 const byAccount = new Map();
 const byWallet = new Map();

 for (const entry of scoped) {
  const authorKey = normalizeAuthorId(entry.githubAuthorId);
  if (authorKey) {
   let rows = byAccount.get(authorKey);
   if (!rows) { rows = []; byAccount.set(authorKey, rows); }
   rows.push(entry);
  }
  const walletKey = normalizeWallet(entry.wallet);
  if (walletKey) {
   let rows = byWallet.get(walletKey);
   if (!rows) { rows = []; byWallet.set(walletKey, rows); }
   rows.push(entry);
  }
 }

 const accountStats = (authorId, overrideNow = now) => {
  const key = normalizeAuthorId(authorId);
  return computeIdentityStats(key ? byAccount.get(key) : [], { now: overrideNow, lockoutSinceMs });
 };

 const walletStats = (wallet, overrideNow = now) => {
  const key = normalizeWallet(wallet);
  return computeIdentityStats(key ? byWallet.get(key) : [], { now: overrideNow, lockoutSinceMs });
 };

 const combinedStats = ({ authorId, wallet, lockoutMode = 'off', now: overrideNow = now } = {}) => {
  const aKey = normalizeAuthorId(authorId);
  const wKey = normalizeWallet(wallet);
  const lockoutActive = lockoutMode !== 'off';

  if (aKey && wKey) {
   const a = accountStats(aKey, overrideNow);
   const w = walletStats(wKey, overrideNow);
   const zeroUntilMs = Math.max(a.zeroUntilMs, w.zeroUntilMs);
   return {
    cap: Math.min(a.cap, w.cap),
    zeroUntilMs,
    lockedOut: lockoutActive && zeroUntilMs > overrideNow,
    inUncreditedPool: a.creditedAllTime === 0 || w.creditedAllTime === 0,
    creditedAllTime: Math.min(a.creditedAllTime, w.creditedAllTime),
    credited14d: Math.min(a.credited14d, w.credited14d),
    account: a,
    wallet: w,
   };
  }
  if (aKey) {
   const a = accountStats(aKey, overrideNow);
   return {
    cap: a.cap,
    zeroUntilMs: a.zeroUntilMs,
    lockedOut: lockoutActive && a.zeroUntilMs > overrideNow,
    inUncreditedPool: a.creditedAllTime === 0,
    creditedAllTime: a.creditedAllTime,
    credited14d: a.credited14d,
    account: a,
    wallet: null,
   };
  }
  if (wKey) {
   const w = walletStats(wKey, overrideNow);
   return {
    cap: w.cap,
    zeroUntilMs: w.zeroUntilMs,
    lockedOut: lockoutActive && w.zeroUntilMs > overrideNow,
    inUncreditedPool: w.creditedAllTime === 0,
    creditedAllTime: w.creditedAllTime,
    credited14d: w.credited14d,
    account: null,
    wallet: w,
   };
  }
  const empty = computeIdentityStats([], { now: overrideNow, lockoutSinceMs });
  return {
   cap: empty.cap,
   zeroUntilMs: 0,
   lockedOut: false,
   inUncreditedPool: true,
   creditedAllTime: 0,
   credited14d: 0,
   account: empty,
   wallet: null,
  };
 };

 return { accountStats, walletStats, combinedStats };
}

/** True iff the index already records a final, non-resumable decision for this exact PR head (or exact claimId when provided). */
export function isTerminalDecisionForPr(indexEntries, prNumber, headSha, claimId = null) {
 if (!Array.isArray(indexEntries)) return false;
 const hasClaimId = claimId !== undefined && claimId !== null && String(claimId) !== '';
 if (!hasClaimId && !headSha) return false;
 const targetId = hasClaimId ? String(claimId) : null;
 return indexEntries.some(entry => {
  if (!entry || !TERMINAL_DECISION_STATUSES.has(entry.status) || entry.needsResume === true) return false;
  if (hasClaimId) {
   const entryHasId = entry.id != null || entry.claimId != null || entry.commentId != null;
   if (entryHasId) {
    return (entry.id != null && String(entry.id) === targetId) ||
     (entry.claimId != null && String(entry.claimId) === targetId) ||
     (entry.commentId != null && String(entry.commentId) === targetId);
   }
  }
  return Boolean(headSha) && entry.pr === prNumber && entry.head === headSha;
 });
}

/** True iff an index entry represents a Tier 1 (registered or active-worker) submission. */
export function isTier1Entry(entry) {
 return Boolean(entry && TIER1_STATUSES.has(entry.status));
}

/**
 * True iff the index holds an active Tier 1 entry for this exact claim.
 * When `claimId` or `commentId` is provided, requires an exact ID match;
 * falls back to `(prNumber, headSha)` only when neither ID is supplied.
 */
export function isTier1Claim(indexEntries, { prNumber, headSha, claimId, commentId } = {}) {
 if (!Array.isArray(indexEntries)) return false;
 const hasClaimId = claimId !== undefined && claimId !== null && String(claimId) !== '';
 const hasCommentId = commentId !== undefined && commentId !== null && String(commentId) !== '';
 if (hasClaimId || hasCommentId) {
  const targetClaim = hasClaimId ? String(claimId) : null;
  const targetComment = hasCommentId ? String(commentId) : null;
  return indexEntries.some(entry => {
   if (!isTier1Entry(entry)) return false;
   if (hasClaimId && ((entry.id != null && String(entry.id) === targetClaim) || (entry.claimId != null && String(entry.claimId) === targetClaim))) {
    return true;
   }
   if (hasCommentId && entry.commentId != null && String(entry.commentId) === targetComment) {
    return true;
   }
   return false;
  });
 }
 if (!headSha) return false;
 return indexEntries.some(entry => isTier1Entry(entry) && entry.pr === prNumber && entry.head === headSha);
}

/**
 * Count active Tier 1 reservations directly from `indexEntries` (deduplicated by
 * `entry.id || (entry.pr + ':' + entry.head)`), independent of any bounded open-PR
 * listing horizon.
 */
export function countTier1Reservations(indexEntries, deployment = null, { capIndex = null, now = Date.now(), lockoutSinceMs = null } = {}) {
 const scoped = filterIndexEntriesForTrack(indexEntries, deployment);
 const idx = capIndex ?? buildCapIndex(scoped, { deployment, now, lockoutSinceMs });
 const byAccount = new Map();
 const byWallet = new Map();
 const seenKeys = new Set();
 const entries = [];
 let uncreditedTier1Count = 0;

 for (const entry of scoped) {
  if (!isTier1Entry(entry)) continue;
  const key = entry.id != null && String(entry.id) !== ''
   ? String(entry.id)
   : (entry.pr != null && entry.head ? `${entry.pr}:${entry.head}` : null);
  if (key !== null) {
   if (seenKeys.has(key)) continue;
   seenKeys.add(key);
  }
  entries.push(entry);
  const authorId = normalizeAuthorId(entry.githubAuthorId);
  const wallet = normalizeWallet(entry.wallet);
  if (authorId) byAccount.set(authorId, (byAccount.get(authorId) || 0) + 1);
  if (wallet) byWallet.set(wallet, (byWallet.get(wallet) || 0) + 1);
  const stats = idx.combinedStats({ authorId, wallet, lockoutMode: 'off', now });
  if (stats.inUncreditedPool) uncreditedTier1Count++;
 }

 return {
  total: entries.length,
  uncreditedTier1Count,
  byAccount,
  byWallet,
  entries,
 };
}

/** True iff a single cap/lockout reason is enforced under the active config. */
export function isReasonEnforced(reason, config = capConfig()) {
 if (reason === 'failure-lockout') return config?.lockoutMode === 'enforce';
 if (reason === 'account-cap' || reason === 'uncredited-pool') return config?.mode === 'enforce';
 return false;
}

/** True iff at least one triggered reason is enforced under the active config. */
export function hasEnforcedReason(reasons, config = capConfig()) {
 return Array.isArray(reasons) && reasons.some(reason => isReasonEnforced(reason, config));
}

function pickPrimaryReason(reasons, config) {
 if (!Array.isArray(reasons) || reasons.length === 0) return null;
 return reasons.find(reason => isReasonEnforced(reason, config)) ?? reasons[0];
}

/**
 * Classify all open research PRs for in-flight cap, shared uncredited pool,
 * failure lockout, and Tier 1/2/3 selection eligibility in one pass.
 * Never reads contributor-supplied submission.json wallet fields; uses only
 * verified `pr.signedWallet` or a Tier 1 index entry's `wallet`.
 */
export function classifyOpenPrsForCap({
 prs,
 indexEntries,
 deployment = null,
 config = capConfig(),
 now = Date.now(),
}) {
 const scopedEntries = filterIndexEntriesForTrack(indexEntries, deployment);
 const lockoutSinceMs = config?.lockoutSinceMs ?? null;
 const capIndex = buildCapIndex(scopedEntries, { deployment, now, lockoutSinceMs });
 const tier1Reservations = countTier1Reservations(scopedEntries, deployment, { capIndex, now, lockoutSinceMs });
 const openList = Array.isArray(prs) ? prs.filter(Boolean) : [];

 const inFlightPrs = openList
  .filter(pr => !isTerminalDecisionForPr(scopedEntries, pr.number, prHeadSha(pr), pr.claimId ?? pr.signedClaimId ?? null))
  .sort((a, b) =>
   prCreatedAtMs(a) - prCreatedAtMs(b) ||
   prNumericId(a) - prNumericId(b) ||
   Number(a.number) - Number(b.number)
  );

 const tier1ByKey = new Map();
 for (const entry of tier1Reservations.entries) {
  if (!entry.head) continue;
  const key = `${entry.pr}:${entry.head}`;
  if (!tier1ByKey.has(key)) tier1ByKey.set(key, entry);
 }

 const accountInFlightCounts = new Map();
 const walletInFlightCounts = new Map();
 const accountTier1Counts = new Map(tier1Reservations.byAccount);
 const walletTier1Counts = new Map(tier1Reservations.byWallet);
 let uncreditedPoolCount = 0;
 const uncreditedTier1Count = tier1Reservations.uncreditedTier1Count;

 const prepared = inFlightPrs.map(pr => {
  const headSha = prHeadSha(pr);
  const tier1Entry = headSha ? tier1ByKey.get(`${pr.number}:${headSha}`) ?? null : null;
  const isTier1 = Boolean(tier1Entry);
  const selectable = pr.selectable !== false;
  const authorId = prAuthorId(pr);
  const authorLogin = pr?.authorLogin ?? pr?.user?.login ?? pr?.author?.login ?? null;
  const wallet = normalizeWallet(pr.signedWallet ?? (isTier1 ? tier1Entry.wallet : null));
  const stats = capIndex.combinedStats({ authorId, wallet, lockoutMode: config.lockoutMode, now });

  if (authorId) {
   accountInFlightCounts.set(authorId, (accountInFlightCounts.get(authorId) || 0) + 1);
   if (isTier1 && !normalizeAuthorId(tier1Entry.githubAuthorId)) {
    accountTier1Counts.set(authorId, (accountTier1Counts.get(authorId) || 0) + 1);
   }
  }
  if (wallet) {
   walletInFlightCounts.set(wallet, (walletInFlightCounts.get(wallet) || 0) + 1);
   if (isTier1 && !normalizeWallet(tier1Entry.wallet)) {
    walletTier1Counts.set(wallet, (walletTier1Counts.get(wallet) || 0) + 1);
   }
  }
  if (stats.inUncreditedPool) {
   uncreditedPoolCount++;
  }

  return { pr, headSha, tier1Entry, isTier1, selectable, authorId, authorLogin, wallet, stats };
 });

 // Compute activePoolCount: uncredited Tier-1 reservations + at most 1 active non-Tier-1
 // slot per uncredited account (accounts with a Tier-1 reservation already use their slot).
 const uncreditedNonTier1Accounts = new Set();
 let uncreditedNonTier1Anonymous = 0;
 for (const item of prepared) {
  if (item.isTier1 || !item.stats.inUncreditedPool) continue;
  if (item.authorId) {
   const accountTier1 = accountTier1Counts.get(item.authorId) || 0;
   if (Math.min(1, Math.max(0, 1 - accountTier1)) > 0) {
    uncreditedNonTier1Accounts.add(item.authorId);
   }
  } else {
   uncreditedNonTier1Anonymous++;
  }
 }
 const activePoolCount = uncreditedTier1Count + uncreditedNonTier1Accounts.size + uncreditedNonTier1Anonymous;

 const accountRanks = new Map();
 const walletRanks = new Map();
 const accountTier2Granted = new Map();
 const walletTier2Granted = new Map();
 const uncreditedActiveSlotUsed = new Set();
 let poolRankCounter = 0;
 let activePoolRankCounter = uncreditedTier1Count;
 let uncreditedTier2Granted = 0;
 const uncreditedTier2Budget = config.uncreditedPool != null
  ? Math.max(0, config.uncreditedPool - uncreditedTier1Count)
  : Infinity;

 const byPrNumber = new Map();
 const byAccount = new Map();

 for (const item of prepared) {
  const { pr, headSha, isTier1, selectable, authorId, authorLogin, wallet, stats } = item;
  const accountInFlight = authorId ? (accountInFlightCounts.get(authorId) || 0) : 0;
  const walletInFlight = wallet ? (walletInFlightCounts.get(wallet) || 0) : 0;
  const sharedInFlight = wallet ? Math.max(accountInFlight, walletInFlight) : accountInFlight;

  let accountRank = null;
  if (authorId) {
   accountRank = (accountRanks.get(authorId) || 0) + 1;
   accountRanks.set(authorId, accountRank);
  }
  let walletRank = null;
  if (wallet) {
   walletRank = (walletRanks.get(wallet) || 0) + 1;
   walletRanks.set(wallet, walletRank);
  }
  let poolRank = null;
  if (stats.inUncreditedPool) {
   poolRankCounter++;
   poolRank = poolRankCounter;
  }
  let activePoolRank = null;
  if (!isTier1 && stats.inUncreditedPool) {
   if (authorId) {
    const accountTier1 = accountTier1Counts.get(authorId) || 0;
    if (accountTier1 === 0 && !uncreditedActiveSlotUsed.has(authorId)) {
     uncreditedActiveSlotUsed.add(authorId);
     activePoolRankCounter++;
     activePoolRank = activePoolRankCounter;
    }
   } else {
    activePoolRankCounter++;
    activePoolRank = activePoolRankCounter;
   }
  }

  let tier;
  let eligibleForSelection = false;
  const holdReasons = [];
  let holdReason = null;
  let enforcedHold = false;
  let overCapAtOpen = false;
  const openCloseReasons = [];
  let openCloseReason = null;
  let enforcedOpenClose = false;

  if (isTier1) {
   tier = 1;
   eligibleForSelection = true;
   holdReason = null;
   enforcedHold = false;
   overCapAtOpen = false;
   openCloseReason = null;
   enforcedOpenClose = false;
  } else {
   if (wallet) {
    tier = 2;
    const accUsed = (authorId ? (accountTier1Counts.get(authorId) || 0) + (accountTier2Granted.get(authorId) || 0) : 0);
    const walUsed = (walletTier1Counts.get(wallet) || 0) + (walletTier2Granted.get(wallet) || 0);
    const identityUsed = Math.max(accUsed, walUsed);

    if (stats.lockedOut) holdReasons.push('failure-lockout');
    if (identityUsed >= stats.cap) holdReasons.push('account-cap');
    if (stats.inUncreditedPool && config.uncreditedPool != null && uncreditedTier2Granted >= uncreditedTier2Budget) {
     holdReasons.push('uncredited-pool');
    }

    holdReason = pickPrimaryReason(holdReasons, config);
    enforcedHold = hasEnforcedReason(holdReasons, config);

    const blockedByLockout = stats.lockedOut && config.lockoutMode === 'enforce';
    const blockedByCap = identityUsed >= stats.cap;
    const blockedByPool = stats.inUncreditedPool && config.uncreditedPool != null && uncreditedTier2Granted >= uncreditedTier2Budget;

    if (!selectable || blockedByLockout || blockedByCap || blockedByPool) {
     eligibleForSelection = false;
    } else {
     eligibleForSelection = true;
     if (authorId) accountTier2Granted.set(authorId, (accountTier2Granted.get(authorId) || 0) + 1);
     walletTier2Granted.set(wallet, (walletTier2Granted.get(wallet) || 0) + 1);
     if (stats.inUncreditedPool) uncreditedTier2Granted++;
    }
   } else {
    tier = 3;
    eligibleForSelection = false;
    holdReason = null;
    enforcedHold = false;
   }

   if (stats.lockedOut) openCloseReasons.push('failure-lockout');
   if ((accountRank !== null && accountRank > stats.cap) || (walletRank !== null && walletRank > stats.cap)) {
    openCloseReasons.push('account-cap');
   }
   overCapAtOpen = openCloseReasons.length > 0;
   openCloseReason = pickPrimaryReason(openCloseReasons, config);
   enforcedOpenClose = hasEnforcedReason(openCloseReasons, config);
  }

  const penaltyStreak = Math.max(stats.account?.penaltyStreak ?? 0, stats.wallet?.penaltyStreak ?? 0);

  const decision = {
   pr: pr.number,
   headSha,
   authorId,
   authorLogin,
   wallet,
   tier,
   isTier1,
   selectable,
   stats,
   cap: stats.cap,
   penaltyStreak,
   accountInFlight,
   walletInFlight,
   sharedInFlight,
   accountRank,
   walletRank,
   poolRank,
   activePoolRank,
   inUncreditedPool: stats.inUncreditedPool,
   lockedOut: stats.lockedOut,
   zeroUntilMs: stats.zeroUntilMs,
   eligibleForSelection,
   holdReason,
   holdReasons,
   enforcedHold,
   overCapAtOpen,
   openCloseReason,
   openCloseReasons,
   enforcedOpenClose,
   uncreditedPoolCount,
   activePoolCount,
   uncreditedTier1Count,
   uncreditedPoolLimit: config.uncreditedPool,
  };

  byPrNumber.set(pr.number, decision);
  if (authorId) {
   let bucket = byAccount.get(authorId);
   if (!bucket) {
    bucket = {
     authorId,
     stats: capIndex.accountStats(authorId),
     inFlightCount: accountInFlight,
     tier1Count: accountTier1Counts.get(authorId) || 0,
     tier2Granted: 0,
     prs: [],
    };
    byAccount.set(authorId, bucket);
   }
   bucket.tier2Granted = accountTier2Granted.get(authorId) || 0;
   bucket.prs.push(decision);
  }
 }

 return {
  capIndex,
  scopedEntries,
  inFlightPrs,
  uncreditedPoolCount,
  activePoolCount,
  uncreditedTier1Count,
  tier1Reservations,
  accountTier1Counts,
  walletTier1Counts,
  accountInFlightCounts,
  walletInFlightCounts,
  byPrNumber,
  byAccount,
 };
}

/**
 * Evaluate a single verified candidate `(authorId, wallet, claimId)` dynamically
 * against live Tier 1 index reservations and identity stats. Unfunded/unrunnable
 * Tier 2 PRs never consume slots and never stall selection.
 */
export function evaluateCandidateForSelection({
 authorId,
 wallet,
 prNumber,
 headSha,
 claimId,
 commentId,
 capState,
 config = capConfig(),
 now = Date.now(),
}) {
 const aKey = normalizeAuthorId(authorId);
 const wKey = normalizeWallet(wallet);
 const entries = capState?.scopedEntries ?? capState?.indexEntries ?? [];
 const stats = capState?.capIndex?.combinedStats({ authorId: aKey, wallet: wKey, lockoutMode: config.lockoutMode, now })
  ?? buildCapIndex([], { now, lockoutSinceMs: config?.lockoutSinceMs ?? null }).combinedStats({ authorId: aKey, wallet: wKey, lockoutMode: config.lockoutMode, now });

 const accountTier1FromIndex = aKey
  ? (capState?.accountTier1Counts?.get(aKey) ?? capState?.tier1Reservations?.byAccount?.get(aKey) ?? 0)
  : 0;
 const walletTier1FromIndex = wKey
  ? (capState?.walletTier1Counts?.get(wKey) ?? capState?.tier1Reservations?.byWallet?.get(wKey) ?? 0)
  : 0;
 const tier1Count = Math.max(accountTier1FromIndex, walletTier1FromIndex);
 const accountInFlight = aKey
  ? (capState?.accountInFlightCounts?.get(aKey) ?? capState?.byAccount?.get(aKey)?.inFlightCount ?? 0)
  : 0;
 const walletInFlight = wKey
  ? (capState?.walletInFlightCounts?.get(wKey) ?? 0)
  : 0;
 const credited14d = stats.credited14d ?? stats.account?.credited14d ?? stats.wallet?.credited14d ?? 0;

 if (isTier1Claim(entries, { prNumber, headSha, claimId, commentId })) {
  return {
   eligible: true,
   tier: 1,
   enforcedHold: false,
   holdReason: null,
   holdReasons: [],
   lockedOut: false,
   zeroUntilMs: stats.zeroUntilMs,
   cap: stats.cap,
   credited14d,
   inUncreditedPool: stats.inUncreditedPool,
   tier1Count,
   accountInFlight,
   walletInFlight,
  };
 }

 const holdReasons = [];
 if (stats.lockedOut) holdReasons.push('failure-lockout');
 if (tier1Count >= stats.cap) holdReasons.push('account-cap');
 if (stats.inUncreditedPool && config.uncreditedPool != null && (capState?.uncreditedTier1Count ?? 0) >= config.uncreditedPool) {
  holdReasons.push('uncredited-pool');
 }
 const holdReason = pickPrimaryReason(holdReasons, config);
 const enforcedHold = hasEnforcedReason(holdReasons, config);

 return {
  eligible: !enforcedHold,
  tier: 2,
  enforcedHold,
  holdReason,
  holdReasons,
  lockedOut: stats.lockedOut,
  zeroUntilMs: stats.zeroUntilMs,
  cap: stats.cap,
  credited14d,
  inUncreditedPool: stats.inUncreditedPool,
  tier1Count,
  accountInFlight,
  walletInFlight,
 };
}

function formatUtcDateTime(ms) {
 if (!Number.isFinite(ms) || ms <= 0) return 'the pause ends';
 const iso = new Date(ms).toISOString();
 return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/**
 * Format the bot comment posted when an over-cap pull request without a
 * registered claim is closed. Matches the approved contributor-facing copy
 * and contains no time estimates.
 */
export function formatCapCloseComment({ decision, config = capConfig(), repo, authorLogin, claimed = false }) {
 void config;
 void repo;
 void authorLogin;
 const reason = decision?.openCloseReason;

 if (reason === 'failure-lockout') {
  const streak = decision?.penaltyStreak
   ?? Math.max(decision?.stats?.account?.penaltyStreak ?? 0, decision?.stats?.wallet?.penaltyStreak ?? 0)
   ?? 3;
  if (claimed) {
   return formatPausedHeldCloseComment({ zeroUntilMs: decision?.zeroUntilMs, streak });
  }
  const untilUtc = formatUtcDateTime(decision?.zeroUntilMs);
  return [
   '<!-- open-mathematics-cap-close -->',
   `Closed without queuing: this contributor has reached **${streak}** consecutive jury rejections or intake-rule failures on this track (\`evidence/index.json\`). New intake for this contributor is paused until **${untilUtc}** (or earlier if a pending registered claim is credited).`,
   '',
   'Existing registered claims are unaffected; held signed claims remain held until the pause ends. Checker-limit and PR-state failures do not count toward this pause.',
  ].join('\n');
 }

 const count = decision?.accountInFlight ?? 0;
 const cap = decision?.cap ?? 1;
 if (claimed) {
  return [
   '<!-- open-mathematics-cap-close -->',
   `Closed: this account has **${count}** open submissions on this track and its limit is **${cap}**.`,
   '',
   'To submit this one, wait for an open submission to be decided, or close one that has no registered claim, then open a new pull request (a signed claim on a closed pull request cannot be reused).',
   '',
   'The limit starts at 1 and grows with credited results: `min(50, 2 + credited² / decided)` over the last 14 days, from the public `evidence/index.json`.',
  ].join('\n');
 }
 return [
  '<!-- open-mathematics-cap-close -->',
  `Closed: this account has **${count}** open submissions on this track and its limit is **${cap}**.`,
  '',
  'To submit this one, wait for an open submission to be decided, or close one that has no registered claim, then reopen this pull request.',
  '',
  'The limit starts at 1 and grows with credited results: `min(50, 2 + credited² / decided)` over the last 14 days, from the public `evidence/index.json`.',
 ].join('\n');
}

/**
 * Format the bot comment posted when a backlog sweep closes an open PR whose
 * current head commit already reached a qualifying terminal verdict.
 */
export function formatTerminalBacklogCloseComment({ failureKind, prNumber } = {}) {
 void prNumber;
 const kind = typeof failureKind === 'string' && failureKind ? failureKind : 'terminal';
 return [
  '<!-- open-mathematics-terminal-close -->',
  `Closed: this submission reached a terminal verdict on this commit (\`${kind}\`).`,
  '',
  'To submit a revised version, open a new pull request.',
 ].join('\n');
}

/**
 * Format the bot comment posted when a held PR belonging to a contributor in
 * failure-lockout pause is closed without registering a claim on-chain.
 */
export function formatPausedHeldCloseComment({ zeroUntilMs, streak } = {}) {
 const untilUtc = formatUtcDateTime(zeroUntilMs);
 const streakNote = Number.isFinite(streak) && streak > 0
  ? ` after **${streak}** consecutive jury rejections or intake-rule failures on this track`
  : '';
 return [
  '<!-- open-mathematics-cap-close -->',
  `Closed: new intake for this contributor is paused until **${untilUtc}**${streakNote} (\`evidence/index.json\`). No claim was registered on-chain for this commit.`,
  '',
  'To submit a revised version once the pause ends, open a new pull request (a signed claim on a closed pull request cannot be reused).',
 ].join('\n');
}
