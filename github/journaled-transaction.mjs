import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { abi } from 'genlayer-js';
import { EvidenceChangedElsewhere } from './evidence-file.mjs';
import { recoverReceipt } from './receipt-recovery.mjs';
import { acceptedOrFinalized, clean, finalized, FinalizedExecutionError, pollWithAdaptiveBackoff } from './runtime.mjs';
import { studioEnvelopeFailure } from '../src/studio-client.mjs';

const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const activeJournals = new WeakMap();
const KNOWN_MATCH = new Set(['STUDIO_MATCH_UNFINALIZED', 'STUDIO_MATCH_UNAVAILABLE', 'STUDIO_MATCH_INVALID', 'STUDIO_REGISTER_DECIDED', 'STUDIO_REGISTER_UNEXECUTED', 'STUDIO_MERGE_AWAITING_FINALITY']);
const NONCE_HISTORY_BUDGET_MS = 30_000;
export const UNBROADCAST_GRACE_MS = 120_000;

function validNonceCount(value) {
  const count = typeof value === 'bigint' ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function expectedSender(address, intent) {
  return typeof address === 'string' && address.toLowerCase() === intent.sender;
}

function sameIntent(saved, expected) {
  return !!saved && typeof saved === 'object' &&
    Object.keys(saved).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => Object.hasOwn(saved, key) && saved[key] === value);
}

// The caller serializes independent processes and supplies a durable save callback.
// An intent-only stage protects an uncertain broadcast even while Studio history lags.
//
// acceptAccepted lets the call return once Studio has ACCEPTED the exact transaction
// (successful, by majority, not under appeal) instead of waiting for FINALIZED. The stage
// then holds its hash and `acceptedAt` and no receipt: every later call for this stage,
// with or without the option, waits for and verifies the FINALIZED receipt as before.
export async function journaledTransaction({
  client, address, sender, method, args, independent = false, transactions, stage, save, recoverOnly = false,
  staleIntentAt, now = Date.now, wait, notBefore, timing, acceptAccepted = false, receiptForm, deferPendingRegistration = false,
  trackPendingMerge = false, deferPendingMerge = false, writer,
}) {
  if (typeof address !== 'string' || !ADDRESS.test(address) ||
      typeof sender !== 'string' || !ADDRESS.test(sender) ||
      typeof method !== 'string' || !method || !Array.isArray(args) ||
      typeof independent !== 'boolean' || typeof recoverOnly !== 'boolean' || typeof acceptAccepted !== 'boolean' ||
      !transactions || typeof transactions !== 'object' || Array.isArray(transactions) ||
      typeof stage !== 'string' || !stage || typeof save !== 'function' || typeof now !== 'function' ||
      (notBefore !== undefined && !(Number.isSafeInteger(notBefore) && notBefore > 0))) {
    throw Error('An exact transaction and persistent journal stage are required');
  }
  // Optional wall-clock marks for the caller's report. They never affect a decision.
  const mark = key => { if (timing && typeof timing === 'object') timing[key] = Date.now(); };

  const argsBytes = abi.calldata.encode(args);
  const stableArgs = abi.calldata.decode(argsBytes);
  const expected = { address, sender, method, args: stableArgs, independent };
  const intent = {
    address: address.toLowerCase(),
    sender: sender.toLowerCase(),
    method,
    argsSha256: createHash('sha256').update(argsBytes).digest('hex'),
    independent,
  };

  let active = activeJournals.get(transactions);
  if (!active) {
    active = new Set();
    activeJournals.set(transactions, active);
  }
  if (active.has(stage)) throw Error(`Journal stage ${stage} is already in progress`);
  active.add(stage);

  try {
    let entry = Object.hasOwn(transactions, stage) ? transactions[stage] : undefined;
    if (Object.hasOwn(transactions, stage) && (
      !entry || typeof entry !== 'object' || Array.isArray(entry) ||
      (Object.hasOwn(entry, 'intent') ? !sameIntent(entry.intent, intent) : !entry.hash) ||
      (Object.hasOwn(entry, 'hash') && (typeof entry.hash !== 'string' || !HASH.test(entry.hash))) ||
      ((entry.receipt != null || entry.failedReceipt != null) && !entry.hash)
    )) {
      throw Error(`Journal stage ${stage} does not match its exact transaction intent`);
    }

    function remember(fields) {
      if (!entry) {
        entry = { intent };
        Object.defineProperty(transactions, stage, {
          value: entry, enumerable: true, writable: true, configurable: true,
        });
      }
      Object.assign(entry, fields);
    }

    async function storeFinal(hash, receipt, recovered = false) {
      const stored = entry?.receipt;
      const form = receiptForm ? receiptForm(receipt) : receipt;
      // Studio stamps a full receipt with the time of each read.
      const same = stored != null && (receiptForm
        ? isDeepStrictEqual(receiptForm(stored), form)
        : isDeepStrictEqual({ ...stored, current_timestamp: undefined }, { ...receipt, current_timestamp: undefined }));
      if (recovered) {
        // A call found in operator history is recorded as before: its hash and receipt, always saved.
        remember({ hash, receipt: form });
        await save();
      } else if (!same || !entry.intent || entry.failedReceipt != null) {
        remember({ intent, hash, receipt: same ? stored : form });
        delete entry.failedReceipt;
        await save();
      }
      // A caller may check calldata or validator votes, even on an unchanged resume.
      return entry.receipt === receipt ? entry : { ...entry, receipt };
    }

    async function rememberFailure(error) {
      if (!entry?.intent || entry.hash !== error.hash || entry.receipt != null ||
          !isDeepStrictEqual(entry.failedReceipt, error.receipt)) {
        remember({ intent, hash: error.hash, failedReceipt: error.receipt });
        delete entry.receipt;
        await save();
      }
      error.stage = stage;
    }

    // notBefore is a time before which this exact call cannot exist (the signed claim
    // comment's creation). A saved intent means a broadcast may have happened, so that
    // scan stays complete whenever the history still fits the reader's row limit.
    async function lookup(consumedNonce) {
      try {
        return await recoverReceipt(client, { ...expected, consumedNonce, trackPendingMerge,
          ...(notBefore === undefined ? {} : { since: notBefore, complete: Boolean(entry) }) });
      } catch (error) {
        if (error instanceof FinalizedExecutionError) {
          await rememberFailure(error);
        } else if (KNOWN_MATCH.has(error.code) && typeof error.hash === 'string' && HASH.test(error.hash)) {
          // Preserve a discovered hash even if its exact receipt is not yet verified.
          remember({ hash: error.hash });
          await save();
        } else if (!entry && error.code === 'AMBIGUOUS_STUDIO_HISTORY') {
          remember({ ambiguousHistory: true });
          await save();
        }
        throw error;
      }
    }

    if (!entry?.hash) {
      mark('scanStartedAt');
      const recovered = await lookup();
      mark('scanEndedAt');
      if (recovered) return await storeFinal(recovered.hash, clean(recovered.receipt), true);
      let replaceNonce, differentCall;
      const inspectNonce = nonce => Object.assign(Error(
        `Check Studio history for signer ${sender}, nonce ${nonce ?? '(not recorded)'}, stage ${stage} before resuming this claim.`),
        { code: 'STUDIO_NONCE_UNRESOLVED', stage });
      if (entry) {
        const nonce = validNonceCount(entry.nonce);
        const recordedAt = Date.parse(entry.signedAt ?? staleIntentAt ?? '');
        const aged = Number.isFinite(recordedAt) && now() - recordedAt >= UNBROADCAST_GRACE_MS;
        if (!entry.transportFailure && !entry.ambiguousHistory && typeof client?.getTransactionCount === 'function') {
          const [latest, pending] = (await Promise.all(['latest', 'pending'].map(blockTag =>
            client.getTransactionCount({ address: sender, blockTag })))).map(validNonceCount);
          if (nonce !== null && latest !== null && latest > nonce) {
            const { value } = await pollWithAdaptiveBackoff({ budgetMs: NONCE_HISTORY_BUDGET_MS, now, wait,
              step: () => lookup(nonce), shouldContinue: found => !found });
            if (value?.receipt) return await storeFinal(value.hash, clean(value.receipt), true);
            if (!value?.differentCall) throw inspectNonce(nonce);
            differentCall = value.differentCall;
          } else if (aged && latest !== null && latest === pending) {
            const found = await lookup();
            if (found) return await storeFinal(found.hash, clean(found.receipt), true);
            // Keep the old intent through the replacement signature. Between reading the
            // nonce and signing, the old envelope could still arrive and advance the nonce.
            if (nonce === null || recoverOnly || !client.writeContractWithIntent) throw inspectNonce(nonce);
            replaceNonce = nonce;
          }
        }
        if (differentCall && recoverOnly) {
          delete transactions[stage];
          await save();
        } else if (!differentCall && replaceNonce === undefined) {
          throw Error(`Ambiguous broadcast for journal stage ${stage}. No matching call is visible yet.`);
        }
      }
      if (recoverOnly) {
        throw Object.assign(Error(`No existing call found for recovery-only journal stage ${stage}`), {
          code: 'RECOVERY_STAGE_MISSING',
        });
      }
      const account = typeof client.account === 'string' ? client.account : client.account?.address;
      if (!expectedSender(account, intent)) throw Error(`Journal stage ${stage} signing client has an unexpected sender`);

      async function saveBeforeSigning(meta = {}) {
        const fields = {};
        if (typeof meta.signedAt === 'string' && Number.isFinite(Date.parse(meta.signedAt))) fields.signedAt = meta.signedAt;
        if (Number.isSafeInteger(meta.nonce) && meta.nonce >= 0) fields.nonce = meta.nonce;
        if (replaceNonce !== undefined || differentCall) {
          if (replaceNonce !== undefined && meta.nonce !== replaceNonce) throw inspectNonce(replaceNonce);
          if (differentCall) {
            fields.replacedNonce = { nonce: entry.nonce, hash: differentCall };
            delete entry.nonce;
          }
          replaceNonce = differentCall = undefined;
          // Even if this save fails, the previous signing intent must survive.
          remember(fields);
          await save();
          return;
        }
        if (entry) throw Error(`Journal stage ${stage} already has a signing intent`);
        remember(fields);
        try {
          await save();
        } catch (saveError) {
          if (saveError instanceof EvidenceChangedElsewhere) throw saveError;
          // A partial save can leave a durable intent. Roll back only while this
          // attempt is known to be unsigned.
          delete transactions[stage];
          entry = undefined;
          try { await save(); } catch (rollbackError) {
            if (rollbackError instanceof EvidenceChangedElsewhere) throw rollbackError;
            // A surviving intent requires reconciliation.
          }
          throw saveError;
        }
        mark('intentSavedAt');
      }
      async function broadcast(reserve) {
        let hash;
        const call = { address, functionName: method, args: stableArgs, leaderOnly: false };
        try {
          if (client.writeContractWithIntent) {
            // Hold the writer across nonce lookup, durable intent, broadcast and durable hash.
            hash = await client.writeContractWithIntent(call, async meta => {
              reserve?.(meta?.nonce);
              const fresh = !entry;
              await saveBeforeSigning(meta);
              if (writer?.stopped) {
                // The SDK has not signed. Undo only this new intent. An older
                // replacement journal must survive until it is reconciled.
                if (fresh) {
                  delete transactions[stage];
                  entry = undefined;
                  await save();
                }
                throw Object.assign(Error('Worker stopped before signing the saved intent'), {fatal:true});
              }
            });
          } else {
            if (reserve) throw Error('Concurrent signer must journal its nonce before signing');
            await saveBeforeSigning();
            hash = await client.writeContract(call);
          }
        } catch (error) {
          const transportFailure = studioEnvelopeFailure(error);
          if (transportFailure) {
            remember({ transportFailure });
            await save();
          }
          throw error;
        }
        if (typeof hash !== 'string' || !HASH.test(hash)) {
          throw Error(`Broadcast for journal stage ${stage} did not return a valid transaction hash`);
        }
        mark('broadcastAt');
        remember({ hash });
        await save();
        mark('sentAt');
      }
      if (writer) await writer.broadcast(sender, broadcast);
      else await broadcast();
    }

    // The journal stores copies of receipts, so resume verifies the native transaction again.
    let receipt, final = true;
    try {
      const polling = { deferPendingRegistration, trackPendingMerge, deferPendingMerge };
      if (acceptAccepted && !deferPendingRegistration) ({ receipt, final } = await acceptedOrFinalized(client, entry.hash, expected, polling));
      else receipt = await finalized(client, entry.hash, expected, polling);
    } catch (error) {
      if (error instanceof FinalizedExecutionError) await rememberFailure(error);
      throw error;
    }
    mark(final ? 'finalizedAt' : 'acceptedAt');
    if (!expectedSender(receipt.from_address, intent)) {
      throw Error(`Journal stage ${stage} receipt has an unexpected sender`);
    }
    if (!final) {
      // No receipt is stored: an accepted outcome can still be appealed and executed again.
      if (!entry.intent || typeof entry.acceptedAt !== 'string') {
        remember({ intent, acceptedAt: new Date(now()).toISOString() });
        await save();
      }
      // receipt signals finality to existing callers. Only the return value carries the accepted read.
      return { ...entry, receipt: undefined, acceptedReceipt: receipt };
    }
    return await storeFinal(entry.hash, receipt);
  } finally {
    active.delete(stage);
    if (!active.size) activeJournals.delete(transactions);
  }
}
