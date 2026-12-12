import {operatorHistory} from './studio-history.mjs';
import {journaledTransaction} from './journaled-transaction.mjs';
import {pollWithAdaptiveBackoff,REVIEW_POLL_BUDGET_MS,sleep,studioTransactionStatus} from './runtime.mjs';
import {verifyReceiptCall} from '../src/studio.mjs';

const hashPattern = /^0x[a-f0-9]{64}$/;
const appealableFailures = new Set(['UNDETERMINED','LEADER_TIMEOUT','VALIDATORS_TIMEOUT']);

export function confirmedUndetermined(receipt, {hash,address,sender,method='adjudicate',args}) {
  if (studioTransactionStatus(receipt) !== 'FINALIZED' || receipt.from_address?.toLowerCase() !== sender.toLowerCase() ||
      receipt.leader_only !== false || receipt.lifecycle?.state !== 'finalized' || receipt.lifecycle?.outcome !== 'undetermined' ||
      receipt.result !== 2 || (receipt.result_name ?? receipt.resultName) !== 'MAJORITY_DISAGREE' ||
      (receipt.resultName !== undefined && receipt.resultName !== 'MAJORITY_DISAGREE')) return false;
  verifyReceiptCall(receipt,{hash,address,method,args});
  return true;
}

const running = new WeakSet();
export async function journaledReview(options) {
  if (running.has(options.transactions)) throw Error('A review for this claim is already in progress');
  running.add(options.transactions);
  try { return await processReview(options); }
  finally { running.delete(options.transactions); }
}

async function processReview(options) {
  const {client,address,sender,method,args,transactions,stage,retryHash,save} = options;
  if (method !== 'adjudicate' || options.independent !== true) throw Error('An independent merit review is required');
  const entry = transactions[stage];
  const previous = entry?.undeterminedAttempts ?? [];
  if (!Array.isArray(previous) || previous.some(h => !hashPattern.test(h)) || new Set(previous).size !== previous.length)
    throw Error('Invalid review attempt history');

  const rotate = retryHash !== undefined && retryHash === entry?.hash;
  if (retryHash !== undefined && (!hashPattern.test(retryHash) || options.recoverOnly || (!rotate && !previous.includes(retryHash))))
    throw Error('Retry must name the original review transaction');
  const excluded = rotate ? [...previous,retryHash] : previous;
  if (rotate || !entry?.hash) {
    for (const hash of excluded) {
      const r = await client.getTransaction({hash});
      if (!confirmedUndetermined(r,{hash,address,sender,method,args}))
        throw Error('Retry requires a finalized UNDETERMINED review on this exact claim and round');
    }
  }

  // Keep the original journal until the ordinary write-ahead path saves its
  // replacement. A resumed intent with no hash can only recover an existing call.
  const active = rotate ? {} : transactions;
  const reader = Object.create(client);
  if (excluded.length) reader.readOperatorHistory = async query => {
    const rows = await operatorHistory(client, query);
    return rows.filter(row => !excluded.includes(row?.hash?.toLowerCase()));
  };
  const wait = options.wait ?? sleep;
  const now = options.now ?? Date.now;
  reader.getTransaction = async query => {
    // Keep following the original hash through its appeal window and any new
    // proposal round. A provisional disagreement is not a terminal failure.
    const outcome = await pollWithAdaptiveBackoff({
      budgetMs: REVIEW_POLL_BUDGET_MS,
      wait,
      now,
      step: () => client.getTransaction(query),
      shouldContinue: receipt => appealableFailures.has(studioTransactionStatus(receipt)),
    });
    return outcome.value;
  };
  return journaledTransaction({...options,client:reader,transactions:active,save:async()=>{
    if (rotate) {
      if (active[stage]) {
        active[stage].undeterminedAttempts = excluded;
        transactions[stage] = active[stage];
      } else {
        // The new intent was rolled back before broadcast. Retain the prior round.
        transactions[stage] = entry;
      }
    }
    await save();
  }});
}
