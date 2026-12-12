import { FinalizedExecutionError } from './runtime.mjs';

const RELEASABLE = new Set(['submitted', 'provisional', 'challenged', 'approved']);
const EXPIRATION_REASON = 'The unmerged PR closed, no longer matches its signed head or target branch, conflicts with the canonical branch (its submission path already exists there), or its signed base is no longer a bounded canonical ancestor. This decision and its statement reservation expire.';

export function claimFailureOutcome(report, error) {
  const registration = report.transactions.register;
  if (!report.record && error instanceof FinalizedExecutionError &&
      error.stage === 'register' && error.receipt.method === 'register' &&
      registration?.hash === error.hash && registration.failedReceipt?.hash === error.hash) {
    return {
      status: 'rejected',
      registrationRejection: {
        hash: error.hash,
        reason: error.reason ?? 'The finalized registration transaction failed execution.',
      },
    };
  }
  return {status: report.record?.status ?? (registration ? 'registration-pending' : report.attestation ? 'verifying' : 'invalid')};
}

// `isValidOpenClaimOnBranch` decides whether an open PR on its signed head and
// branch can still merge. It must throw on transient GitHub failures (never
// return false), so a 502 cannot release a valid registered claim. The default
// is the legacy exact-base rule.
export async function expireStaleUnmergedClaim({
  pr, claim, branchHead, registered, expirationStarted, confirmRegistration, readRecord, release,
  isValidOpenClaimOnBranch = async () => await branchHead(claim.branch) === claim.base,
}) {
  if (!expirationStarted) {
    if (pr.merged === true) return false;
    if (pr.merged !== false) throw Error('GitHub PR merge status is missing');
    if (pr.state === 'open' && pr.head.sha === claim.head && pr.base.ref === claim.branch &&
        await isValidOpenClaimOnBranch({ pr, claim }) === true) return false;
  }
  if (!registered) return true;

  await confirmRegistration();
  const record = await readRecord();
  // A journaled release may already be in flight even if the PR changed back.
  if (expirationStarted || RELEASABLE.has(record.status)) {
    await release(EXPIRATION_REASON);
    await readRecord();
  }
  return true;
}

// Studio ended a transaction in one of these states without running its call.
export const UNEXECUTED = new Set(['UNDETERMINED', 'CANCELED', 'LEADER_TIMEOUT', 'VALIDATORS_TIMEOUT']);
// The first release and at most three more. Past that the saved call is left for a person.
export const MAX_RELEASE_SENDS = 4;

// Each send is a distinct exact call, so receipt recovery never adopts a retired one.
export function releaseReason(reason, attempts) {
  return Array.isArray(attempts) && attempts.length ? `${reason} Release attempt ${attempts.length + 1}.` : reason;
}

// The journal never sends an exact call twice. For a release that is too strict: a call
// Studio never executed, or one whose broadcast was reverted, would hold the slot for good.
// A second release is safe by contract. An id is never registered twice, and a release of a
// record that is no longer active fails, so a late first call cannot touch anything.
// This retires such a saved release so that the caller decides afresh from the PR and the
// native record. `transactionStatus` and `recordStatus` must read Studio, never the report.
export async function retireUnexecutedRelease({ report, transactionStatus, recordStatus, save, now = Date.now }) {
  const entry = report.transactions.expire;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.receipt != null) return null;
  const attempts = report.releaseAttempts ?? [];
  if (!Array.isArray(attempts)) throw Error('Malformed release attempt journal');
  let cause;
  if (entry.failedReceipt != null) {
    // The call ran and failed. That settles the release only if another send already expired the record.
    if (await recordStatus() !== 'expired') return null;
    cause = 'record-already-expired';
  } else if (typeof entry.hash === 'string') {
    const status = await transactionStatus(entry.hash);
    if (!UNEXECUTED.has(status)) return null;
    cause = status;
  } else if (entry.transportFailure) {
    cause = 'studio-envelope-reverted';
  } else {
    return null; // A plain uncertain broadcast stays with the journal's nonce check.
  }
  if (cause !== 'record-already-expired' && attempts.length >= MAX_RELEASE_SENDS - 1) return null;
  report.releaseAttempts = [...attempts, { cause, retiredAt: new Date(now()).toISOString(), stage: entry }];
  delete report.transactions.expire;
  await save();
  return cause;
}
