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
 ['DEPENDENCY_AUDIT_LIMIT', 'checker-limit'],
 ['NOTE_ACCOUNT_LIMIT', 'state'],
]);

const CHECKER_LIMIT_RE = /Full verifier timed out|Verifier process timed out|overflowed its stack|stack overflow|WHNF|fuel|memory|oom|Killed|exceed 32768-byte|exceeds the contract limit|Verifier stdout exceeds bound|Verifier stderr exceeds bound|Proof reference reduction budget exceeded/i;
const STATE_FAILURE_RE = /Canonical PR changed|PR changed|PR is not an open|Stale PR expired|Canonical branch|Submission slug already exists|Dependency must be credited|Dependency .* not credited|does not beat the live best|at most 1 credited non-formal research note per track|statement or artifact already reserved credited or historical|Unregistered claim invalidated|Original signed comment became unavailable/i;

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
 return { mode, lockoutMode, uncreditedPool, enabled };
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
 if (/Line \d+ contains a module header inside the bundle namespace\./.test(text)) return 'intake-static';
 if (/Target rule failed\s*[—-]/.test(text)) return 'intake-target';
 if (/Triviality rule failed \(\d+\/\d+ parts closed/.test(text)) return 'intake-trivial';
 if (/Identical statement already credited as /.test(text)) return 'intake-duplicate';
 if (CHECKER_LIMIT_RE.test(text)) return 'checker-limit';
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
export function computeIdentityStats(entries, { now = Date.now(), windowDays = INTAKE_CAP_WINDOW_DAYS } = {}) {
 const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
 const windowMs = windowDays * DAY_MS;

 let creditedAllTime = 0;
 let credited14d = 0;
 let decided14d = 0;
 const dated = [];

 for (const entry of list) {
  if (CREDITED_STATUSES.has(entry.status)) creditedAllTime++;
  const ts = entryTimestampMs(entry);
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
 for (const { entry, ts } of dated) {
  if (CREDITED_STATUSES.has(entry.status)) break;
  if (PENALTY_FAILURE_KINDS.has(entry.failureKind)) {
   if (latestPenaltyMs === null) latestPenaltyMs = ts;
   penaltyStreak++;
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
 };
}

/**
 * Index public evidence entries by numeric `githubAuthorId` and lowercased `wallet`
 * for O(1) identity lookups during a selection or opening pass.
 */
export function buildCapIndex(indexEntries, { deployment = null, now = Date.now() } = {}) {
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
  return computeIdentityStats(key ? byAccount.get(key) : [], { now: overrideNow });
 };

 const walletStats = (wallet, overrideNow = now) => {
  const key = normalizeWallet(wallet);
  return computeIdentityStats(key ? byWallet.get(key) : [], { now: overrideNow });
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
    account: null,
    wallet: w,
   };
  }
  const empty = computeIdentityStats([], { now: overrideNow });
  return {
   cap: empty.cap,
   zeroUntilMs: 0,
   lockedOut: false,
   inUncreditedPool: true,
   creditedAllTime: 0,
   account: empty,
   wallet: null,
  };
 };

 return { accountStats, walletStats, combinedStats };
}

/** True iff the index already records a final, non-resumable decision for this exact PR head. */
export function isTerminalDecisionForPr(indexEntries, prNumber, headSha) {
 if (!Array.isArray(indexEntries) || !headSha) return false;
 return indexEntries.some(entry =>
  entry &&
  entry.pr === prNumber &&
  entry.head === headSha &&
  TERMINAL_DECISION_STATUSES.has(entry.status) &&
  entry.needsResume !== true
 );
}

/** True iff an index entry represents a Tier 1 (registered or active-worker) submission. */
export function isTier1Entry(entry) {
 return Boolean(entry && TIER1_STATUSES.has(entry.status));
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
 const capIndex = buildCapIndex(scopedEntries, { deployment, now });
 const openList = Array.isArray(prs) ? prs.filter(Boolean) : [];

 const inFlightPrs = openList
  .filter(pr => !isTerminalDecisionForPr(scopedEntries, pr.number, prHeadSha(pr)))
  .sort((a, b) =>
   prCreatedAtMs(a) - prCreatedAtMs(b) ||
   prNumericId(a) - prNumericId(b) ||
   Number(a.number) - Number(b.number)
  );

 const tier1ByKey = new Map();
 for (const entry of scopedEntries) {
  if (!isTier1Entry(entry) || !entry.head) continue;
  const key = `${entry.pr}:${entry.head}`;
  if (!tier1ByKey.has(key)) tier1ByKey.set(key, entry);
 }

 const accountInFlightCounts = new Map();
 const walletInFlightCounts = new Map();
 const accountTier1Counts = new Map();
 const walletTier1Counts = new Map();
 let uncreditedPoolCount = 0;
 let uncreditedTier1Count = 0;

 const prepared = inFlightPrs.map(pr => {
  const headSha = prHeadSha(pr);
  const tier1Entry = headSha ? tier1ByKey.get(`${pr.number}:${headSha}`) ?? null : null;
  const isTier1 = Boolean(tier1Entry);
  const selectable = pr.selectable !== false;
  const authorId = prAuthorId(pr);
  const wallet = normalizeWallet(pr.signedWallet ?? (isTier1 ? tier1Entry.wallet : null));
  const stats = capIndex.combinedStats({ authorId, wallet, lockoutMode: config.lockoutMode, now });

  if (authorId) {
   accountInFlightCounts.set(authorId, (accountInFlightCounts.get(authorId) || 0) + 1);
   if (isTier1) accountTier1Counts.set(authorId, (accountTier1Counts.get(authorId) || 0) + 1);
  }
  if (wallet) {
   walletInFlightCounts.set(wallet, (walletInFlightCounts.get(wallet) || 0) + 1);
   if (isTier1) walletTier1Counts.set(wallet, (walletTier1Counts.get(wallet) || 0) + 1);
  }
  if (stats.inUncreditedPool) {
   uncreditedPoolCount++;
   if (isTier1) uncreditedTier1Count++;
  }

  return { pr, headSha, tier1Entry, isTier1, selectable, authorId, wallet, stats };
 });

 const accountRanks = new Map();
 const walletRanks = new Map();
 const accountTier2Granted = new Map();
 const walletTier2Granted = new Map();
 let poolRankCounter = 0;
 let uncreditedTier2Granted = 0;
 const uncreditedTier2Budget = config.uncreditedPool != null
  ? Math.max(0, config.uncreditedPool - uncreditedTier1Count)
  : Infinity;

 const byPrNumber = new Map();
 const byAccount = new Map();

 for (const item of prepared) {
  const { pr, headSha, isTier1, selectable, authorId, wallet, stats } = item;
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
   if (accountRank !== null && accountRank > stats.cap) openCloseReasons.push('account-cap');
   if (stats.inUncreditedPool && config.uncreditedPool != null && poolRank !== null && poolRank > config.uncreditedPool) {
    openCloseReasons.push('uncredited-pool');
   }
   overCapAtOpen = openCloseReasons.length > 0;
   openCloseReason = pickPrimaryReason(openCloseReasons, config);
   enforcedOpenClose = hasEnforcedReason(openCloseReasons, config);
  }

  const decision = {
   pr: pr.number,
   headSha,
   authorId,
   wallet,
   tier,
   isTier1,
   selectable,
   stats,
   cap: stats.cap,
   accountInFlight,
   walletInFlight,
   sharedInFlight,
   accountRank,
   walletRank,
   poolRank,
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
  inFlightPrs,
  uncreditedPoolCount,
  uncreditedTier1Count,
  byPrNumber,
  byAccount,
 };
}

/**
 * Format the bot comment posted when an over-cap pull request without a
 * registered claim is closed. Contains no time estimates.
 */
export function formatCapCloseComment({ decision, config = capConfig(), repo }) {
 const indexLink = repo
  ? `[evidence/index.json](https://github.com/${repo}/blob/evidence/index.json)`
  : '`evidence/index.json`';
 const reason = decision?.openCloseReason;
 let explanation;

 if (reason === 'failure-lockout') {
  const untilUtc = Number.isFinite(decision?.zeroUntilMs) && decision.zeroUntilMs > 0
   ? `\`${new Date(decision.zeroUntilMs).toISOString()}\``
   : 'the lockout period ends';
  explanation = `This pull request was closed because this account's in-flight allowance on this track is temporarily **0** after consecutive rejected or invalid submissions. Allowance returns at ${untilUtc} (verifiable from the public ${indexLink}).`;
 } else if (reason === 'uncredited-pool') {
  const limit = config?.uncreditedPool ?? decision?.uncreditedPoolLimit ?? INTAKE_CAP_DEFAULT_UNCREDITED_POOL;
  const current = decision?.uncreditedPoolCount ?? limit;
  explanation = `This pull request was closed because the shared in-flight pool for accounts without a credited result on this track is full (${current} in flight, limit ${limit}). Please try opening a submission again once open submissions are decided.`;
 } else {
  const count = decision?.accountInFlight ?? 0;
  const cap = decision?.cap ?? 1;
  explanation = `This pull request was closed because this account is over its in-flight submission cap on this track (${count} undecided pull requests in flight, cap ${cap}).`;
 }

 return [
  '<!-- open-mathematics-cap-close -->',
  '### Submission closed: in-flight cap reached',
  '',
  explanation,
  '',
  '**How room opens:** wait for an undecided pull request on this track to be decided, or close an undecided pull request that does not have a registered claim (including if you want to submit a milestone result so it can enter pre-verification).',
  '',
  `**How the cap grows:** accounts with no credited result on this track start with a cap of 1 (and share the track's uncredited pool). Once you have a credited result on this track, your cap is \`2 + round(credited_14d * (credited_14d / decided_14d))\` up to ${INTAKE_CAP_MAX}, computed from decided results in ${indexLink} over the last ${INTAKE_CAP_WINDOW_DAYS} days.`,
 ].join('\n');
}
