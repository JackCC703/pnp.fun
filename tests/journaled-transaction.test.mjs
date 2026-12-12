import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { abi } from 'genlayer-js';
import { journaledTransaction } from '../github/journaled-transaction.mjs';

import {shortReceipt} from '../github/receipt-form.mjs';
import {journaledReview} from '../github/review-transaction.mjs';

const address = '0x' + '1'.repeat(40);
const sender = '0x' + 'a'.repeat(40);
const other = '0x' + 'b'.repeat(40);
const hash = '0x' + 'c'.repeat(64);
const secondHash = '0x' + 'd'.repeat(64);
const method = 'adjudicate';
const args = ['contribution-id', 1];
const stage = 'adjudicate-r1';

const encode = (functionName = method, values = args) => Buffer.from(abi.calldata.encode({ method: functionName, args: values }));

function historyRow(transaction = hash) {
  return { type: 2, hash: transaction, from_address: sender, to_address: address,
    data: { calldata: encode().toString('base64') } };
}

function finalized(changes = {}) {
  return {
    hash, from_address: sender, to_address: address, statusName: 'FINALIZED', result: 6, result_name: 'MAJORITY_AGREE', leader_only: false,
    data: { calldata: { raw: [...encode()] } },
    consensus_data: {
      leader_receipt: [{ execution_result: 'SUCCESS' }],
      validators: [{ mode: 'validator', vote: 'agree', execution_result: 'SUCCESS' }],
    },
    ...changes,
  };
}

function harness(transactions = {}) {
  const state = { history: [], receipt: finalized(), calls: [], saved: [], onSave: null, onWrite: null };
  const client = {
    account: { address: sender },
    readOperatorHistory: async request => {
      assert.deepEqual(request, { address, sender });
      state.calls.push('history');
      return state.history;
    },
    getTransaction: async ({ hash: requested }) => {
      assert.equal(requested, hash);
      state.calls.push('receipt');
      return typeof state.receipt === 'function' ? state.receipt() : state.receipt;
    },
    writeContract: async call => {
      state.calls.push('write');
      assert.equal(call.address, address);
      assert.equal(call.functionName, method);
      assert.equal(call.leaderOnly, false);
      assert.deepEqual(encode(call.functionName, call.args), encode());
      assert.ok(state.saved.at(-1)?.[stage]?.intent, 'durable intent is required before any write');
      assert.equal(state.saved.at(-1)?.[stage]?.hash, undefined);
      if (state.onWrite) return state.onWrite();
      return hash;
    },
  };
  const input = { client, address, sender, method, args, independent: true, transactions, stage,
    save: async () => {
      state.calls.push('save');
      if (state.onSave) state.onSave();
      state.saved.push(structuredClone(transactions));
    },
  };
  return { state, transactions, input, run: overrides => journaledTransaction({ ...input, ...overrides }) };
}

test('a fresh call saves intent, then broadcasts once, then saves hash and finalized receipt', async () => {
  const h = harness();
  const result = await h.run();
  assert.deepEqual(h.state.calls, ['history', 'save', 'write', 'save', 'receipt', 'save']);
  assert.equal(result, h.transactions[stage]);
  assert.equal(result.hash, hash);
  assert.equal(result.receipt.statusName, 'FINALIZED');
  assert.deepEqual(Object.keys(result.intent).sort(), ['address', 'argsSha256', 'independent', 'method', 'sender']);
  assert.match(result.intent.argsSha256, /^[a-f0-9]{64}$/);
  assert.equal(h.state.saved[1][stage].hash, hash);
  assert.equal(h.state.saved[1][stage].receipt, undefined);
  assert.deepEqual(await h.run({ args: [args[0], 1n] }), result);
  assert.equal(h.state.calls.filter(call => call === 'write').length, 1);
});

test('an intent save failure prevents broadcasting, as does a wrong signing account', async () => {
  const failed = harness();
  failed.state.onSave = () => { throw Error('intent save failed'); };
  await assert.rejects(failed.run(), /intent save failed/);
  assert.deepEqual(failed.state.calls, ['history', 'save', 'save']);
  assert.deepEqual(failed.transactions, {});
  const wrong = harness();
  wrong.input.client.account.address = other;
  await assert.rejects(wrong.run(), /signing client has an unexpected sender/);
  assert.deepEqual(wrong.state.calls, ['history']);
  assert.deepEqual(wrong.transactions, {});
});

test('a report saved before its index fails can resume after restart and send exactly once', async () => {
  const first = harness();
  let durable;
  await assert.rejects(first.run({ save: async () => {
    durable = structuredClone(first.transactions);
    if (durable[stage]) throw new TypeError('evidence index fetch failed');
  } }), /evidence index fetch failed/);
  assert.ok(!first.state.calls.includes('write'));
  const restarted = harness(durable);
  assert.equal((await restarted.run()).hash, hash);
  assert.equal(restarted.state.calls.filter(call => call === 'write').length, 1);
});

test('a partial intent save during an authorized retry restores the previous review hash', async () => {
  const prior = { hash, undeterminedAttempts: [] };
  const first = harness({ [stage]: structuredClone(prior) });
  first.input.client.getTransaction = async () => finalized({result:2, result_name:'MAJORITY_DISAGREE',
    lifecycle:{state:'finalized',outcome:'undetermined'}});
  let durable;
  await assert.rejects(journaledReview({ ...first.input, retryHash:hash, save:async () => {
    durable = structuredClone(first.transactions);
    if (durable[stage].intent) throw new TypeError('evidence index fetch failed');
  } }), /evidence index fetch failed/);
  assert.deepEqual(durable[stage], prior);
  assert.ok(!first.state.calls.includes('write'));
});

test('a restart with an unconfirmed rollback still requires the missing receipt', async () => {
  const first = harness();
  let durable;
  await assert.rejects(first.run({ save:async () => {
    if (first.transactions[stage]) durable = structuredClone(first.transactions);
    throw new TypeError('evidence unavailable');
  } }), /evidence unavailable/);
  const restarted = harness(durable);
  await assert.rejects(restarted.run(), /Ambiguous broadcast/);
  assert.ok(!restarted.state.calls.includes('write'));
});

test('pre-signing reads leave no ambiguous intent, while a lost send acknowledgement fences the stage', async () => {
  const h = harness();
  let priceUnavailable = true;
  h.input.client.writeContractWithIntent = async (call, beforeSign) => {
    if (priceUnavailable) throw Error('gas price unavailable');
    await beforeSign();
    return h.input.client.writeContract(call);
  };
  await assert.rejects(h.run(), /gas price unavailable/);
  assert.deepEqual(h.transactions, {});
  assert.equal(h.state.saved.length, 0);
  priceUnavailable = false;
  h.state.onWrite = () => { throw Error('lost acknowledgement'); };
  await assert.rejects(h.run(), /lost acknowledgement/);
  assert.ok(h.state.saved[0][stage].intent);
  await assert.rejects(h.run(), /Ambiguous broadcast/);
  assert.equal(h.state.calls.filter(call => call === 'write').length, 1);
});

test('recovers an existing successful call without a stage and never writes in recovery-only mode', async () => {
  const h = harness();
  h.state.history = [historyRow()];
  delete h.input.client.account;
  const recovered = await h.run({ recoverOnly: true });
  assert.equal(recovered.hash, hash);
  assert.equal(recovered.intent.sender, sender);
  assert.deepEqual(h.state.calls, ['history', 'receipt', 'save']);

  const missing = harness();
  await assert.rejects(missing.run({ recoverOnly: true }), /No existing call found/);
  assert.deepEqual(missing.state.calls, ['history']);
  assert.deepEqual(missing.transactions, {});
});

test('if broadcast or hash saving fails, the durable intent only permits recovery', async () => {
  for (const gap of ['broadcast acknowledgment', 'hash save']) {
    const h = harness();
    if (gap === 'broadcast acknowledgment') h.state.onWrite = () => { throw Error(gap); };
    else h.state.onSave = () => { if (h.state.saved.length === 1) throw Error(gap); };
    await assert.rejects(h.run(), new RegExp(gap));
    assert.equal(h.state.calls.filter(call => call === 'write').length, 1);
    assert.ok(h.state.saved[0][stage].intent);
    assert.equal(h.state.saved[0][stage].hash, undefined);

    const restarted = harness(h.state.saved[0]);
    await assert.rejects(restarted.run(), /Ambiguous broadcast/);
    assert.deepEqual(restarted.state.calls, ['history']);
    restarted.state.history = [historyRow()];
    assert.equal((await restarted.run()).hash, hash);
    assert.deepEqual(restarted.state.calls, ['history', 'history', 'receipt', 'save']);
  }
});

test('a reverted Studio envelope is kept separately and cannot authorize another broadcast',async()=>{
  const h=harness();h.state.onWrite=()=>{throw Error(`Transaction reverted: EVM tx ${secondHash}. FeesDistributionMissing`);};
  await assert.rejects(h.run(),/FeesDistributionMissing/);
  const saved=h.state.saved.at(-1)[stage];
  assert.ok(saved.intent);assert.equal(saved.hash,undefined);assert.equal(saved.receipt,undefined);
  assert.deepEqual(saved.transportFailure,{kind:'studio-envelope-reverted',hash:secondHash,reason:'FeesDistributionMissing',verified:false});
  const resumed=harness(h.state.saved.at(-1));
  await assert.rejects(resumed.run(),/Ambiguous broadcast/);
  assert.deepEqual(resumed.state.calls,['history']);
});

test('an observed pending match records its hash and can finalize after history stops showing it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness();
  h.state.history = [historyRow()];
  h.state.receipt = finalized({ statusName: 'ACCEPTED' });
  await assert.rejects(h.run(), { code: 'STUDIO_MATCH_UNFINALIZED', hash, status: 'ACCEPTED' });
  assert.equal(h.state.saved[0][stage].hash, hash);
  assert.equal(h.state.saved[0][stage].receipt, undefined);

  const restarted = harness(h.state.saved[0]);
  let reads = 0;
  restarted.state.receipt = () => ++reads === 1 ? finalized({ statusName: 'ACCEPTED' }) : finalized();
  const wait = restarted.run();
  await setImmediate();
  assert.deepEqual(restarted.state.calls, ['receipt']);
  t.mock.timers.tick(2500);
  assert.equal((await wait).receipt.statusName, 'FINALIZED');
  assert.deepEqual(restarted.state.calls, ['receipt', 'receipt', 'save']);
});

test('an observed finalized failure or ambiguous history cannot lead to another broadcast', async () => {
  const h = harness();
  h.state.history = [historyRow()];
  h.state.receipt = finalized({ consensus_data: { leader_receipt: [{ execution_result: 'ERROR' }] } });
  await assert.rejects(h.run(), { code: 'STUDIO_FINALIZED_EXECUTION_ERROR', hash, status: 'FINALIZED', stage });
  assert.equal(h.state.saved[0][stage].hash, hash);
  assert.equal(h.state.saved[0][stage].failedReceipt.consensus_data.leader_receipt[0].execution_result, 'ERROR');
  assert.equal(h.state.saved[0][stage].receipt, undefined);
  const restarted = harness(h.state.saved[0]);
  restarted.state.receipt = h.state.receipt;
  await assert.rejects(restarted.run(), /Finalized execution failed/);
  assert.deepEqual(restarted.state.calls, ['receipt']);

  const ambiguous = harness();
  ambiguous.state.history = [historyRow(), historyRow(secondHash)];
  await assert.rejects(ambiguous.run(), { code: 'AMBIGUOUS_STUDIO_HISTORY' });
  const unclear = harness(ambiguous.state.saved[0]);
  await assert.rejects(unclear.run(), /Ambiguous broadcast/);
  assert.deepEqual(unclear.state.calls, ['history']);
});

test('an existing stage cannot be reused for another sender, target, method, typed argument or authority', async () => {
  const h = harness();
  await h.run();
  for (const changed of [
    { sender: other }, { address: other }, { method: 'finalize' },
    { args: [args[0], '1'] }, { args: [args[0], 2] }, { independent: false },
  ]) {
    const restarted = harness(structuredClone(h.transactions));
    await assert.rejects(restarted.run(changed), /does not match its exact transaction intent/);
    assert.deepEqual(restarted.state.calls, []);
  }
});

test('a successful-looking cached receipt cannot replace the exact native receipt', async () => {
  const h = harness();
  await h.run();
  for (const changes of [
    { from_address: other }, { to_address: other }, { hash: secondHash },
    { data: { calldata: { raw: [...encode(method, [args[0], '1'])] } } },
    { leader_only: true }, { statusName: 'CANCELED' },
    { consensus_data: { leader_receipt: [{ execution_result: 'SUCCESS' }], validators: [] } },
  ]) {
    const restarted = harness(structuredClone(h.transactions));
    restarted.state.receipt = finalized(changes);
    await assert.rejects(restarted.run());
    assert.deepEqual(restarted.state.calls, ['receipt']);
  }
});

test('resume can replace a stale cached receipt with the independently checked native copy', async () => {
  const h = harness();
  await h.run();
  h.transactions[stage].receipt.from_address = other;
  const restarted = harness(structuredClone(h.transactions));
  assert.equal((await restarted.run()).receipt.from_address, sender);
  assert.deepEqual(restarted.state.calls, ['receipt', 'save']);
});

test('a legacy hash-only stage acquires an intent only after verification', async () => {
  const h = harness({ [stage]: { hash } });
  h.state.receipt = finalized({ from_address: other });
  await assert.rejects(h.run(), /receipt has an unexpected sender/);
  assert.equal(h.transactions[stage].intent, undefined);
  h.state.receipt = finalized();
  const verified = await h.run();
  assert.equal(verified.intent.sender, sender);
  assert.equal(verified.hash, hash);
  assert.deepEqual(h.state.calls, ['receipt', 'receipt', 'save']);
});

test('overlapping attempts on the same in-memory stage cannot broadcast twice', async () => {
  const h = harness();
  const first = h.run();
  await assert.rejects(h.run(), /already in progress/);
  assert.equal((await first).hash, hash);
  assert.equal(h.state.calls.filter(call => call === 'write').length, 1);
});

test('explicit same-round retry preserves the undetermined hash and broadcasts only once', async () => {
  const h = harness({[stage]: {hash}});
  const prior = finalized({result:2, result_name:'MAJORITY_DISAGREE', lifecycle:{state:'finalized',outcome:'undetermined'}});
  h.state.history = [historyRow()];
  h.input.client.getTransaction = async ({hash: id}) => id === hash ? prior : finalized({hash:secondHash});
  h.state.onWrite = () => secondHash;
  const entry = await journaledReview({...h.input,retryHash:hash});
  assert.deepEqual(entry.undeterminedAttempts,[hash]);
  assert.equal(entry.hash,secondHash);
  await journaledReview({...h.input,retryHash:hash});
  assert.equal(h.state.calls.filter(x => x === 'write').length,1);
  // The replacement was sent but its hash was lost. Recover it alongside the prior attempt.
  delete entry.hash; delete entry.receipt;
  h.state.history.push(historyRow(secondHash));
  assert.equal((await journaledReview(h.input)).hash,secondHash);
  assert.equal(h.state.calls.filter(x => x === 'write').length,1);
});

test('only the exact native review can veto a retry with a stored receipt',async()=>{
  for(const key of ['receipt','failedReceipt'])for(const allowed of [true,false]){
    const h=harness({[stage]:{hash,[key]:{hash,form:'short-v1'}}});
    const result=allowed?{result:2,result_name:'MAJORITY_DISAGREE',lifecycle:{state:'finalized',outcome:'undetermined'}}:
      key==='failedReceipt'?{consensus_data:{leader_receipt:[{execution_result:'ERROR'}]}}:{};
    const reads=[];
    h.input.client.getTransaction=async({hash:id})=>{reads.push(id);return finalized(id===hash?result:{hash:secondHash});};
    h.state.onWrite=()=>secondHash;
    const run=journaledReview({...h.input,retryHash:hash});
    if(allowed)assert.equal((await run).hash,secondHash);
    else await assert.rejects(run,/Retry requires a finalized UNDETERMINED/);
    assert.deepEqual(reads,allowed?[hash,secondHash]:[hash]);
    assert.equal(h.state.calls.filter(call=>call==='write').length,allowed?1:0);
  }
});

test('a retry cannot replace an accepted, pending, unrelated or ambiguous transaction',async()=>{
  for (const fields of [{},{statusName:'UNDETERMINED'},{from_address:other},{to_address:other},
    {result_name:'MAJORITY_AGREE'},{lifecycle:{state:'decided',outcome:'undetermined'}},{hash:secondHash}]){
    const h=harness({[stage]:{hash}});
    const unresolved={result:2,result_name:'MAJORITY_DISAGREE',lifecycle:{state:'finalized',outcome:'undetermined'}};
    h.state.receipt=Object.keys(fields).length ? finalized({...unresolved,...fields}) : finalized();
    await assert.rejects(journaledReview({...h.input,retryHash:hash}));
    assert.deepEqual(h.transactions[stage],{hash});
    assert.ok(!h.state.calls.includes('write'));
  }
});

test('automatic recovery reconciles a lost broadcast response without a second write', async () => {
 const {recoverResearchOperation} = await import('../github/research-recovery.mjs');
 const first = harness();
 first.state.onWrite = () => {throw new TypeError('fetch failed');};
 let saved, attempts = 0;
 const runs = [];
 const result = await recoverResearchOperation(async () => {
  const worker = attempts === 0 ? first : harness(structuredClone(saved));
  runs.push(worker);
  if (++attempts === 3) worker.state.history = [historyRow()];
  try { return await worker.run(); }
  finally { saved = worker.state.saved.at(-1) ?? saved; }
 }, {wait:async()=>{}, warn:()=>{}});
 assert.equal(attempts,3);
 assert.equal(result.hash,hash);
 assert.equal(result.receipt.statusName,'FINALIZED');
 assert.equal(runs.flatMap(run => run.state.calls).filter(call => call==='write').length,1);
});

const signedAt = '2026-12-05T10:00:00.000Z';
const afterGrace = () => Date.parse(signedAt) + 120_000;
function localSigner(h, nonce) {
  h.input.client.writeContractWithIntent = async (call, sign) => {
    await sign({ nonce, signedAt });
    return h.input.client.writeContract(call);
  };
}
async function lostHash() {
  const h = harness();
  localSigner(h, 10);
  h.state.onSave = () => { if (h.transactions[stage]?.hash) throw Error('lost hash save'); };
  await assert.rejects(h.run(), /lost hash save/);
  assert.equal(h.state.calls.filter(call => call === 'write').length, 1);
  return structuredClone(h.state.saved[0]);
}

test('consumed nonce with empty history keeps the intent until the exact broadcast appears', async () => {
  const durable = await lostHash();
  const h = harness(structuredClone(durable)), waits = [];
  h.input.client.getTransactionCount = async () => 11;
  await assert.rejects(h.run({ wait: async ms => waits.push(ms), now: afterGrace }), { code: 'STUDIO_NONCE_UNRESOLVED' });
  assert.equal(waits.reduce((sum, ms) => sum + ms, 0), 30_000);
  assert.ok(h.state.calls.filter(call => call === 'history').length > 2);
  assert.deepEqual(h.transactions, durable);
  assert.ok(!h.state.calls.includes('write'));
  const later = harness(structuredClone(h.transactions));
  later.state.history = [historyRow()];
  assert.equal((await later.run()).hash, hash);
  assert.ok(!later.state.calls.includes('write'));
  assert.equal(later.state.saved.at(-1)[stage].receipt.hash, hash);
});

test('only an identified different call at the consumed nonce permits another signature', async () => {
  const durable = await lostHash();
  for (const proof of ['different call','different nonce','child transaction','unbound receipt']) {
    const h = harness(structuredClone(durable));
    const data = encode(method, ['other claim', 1]);
    h.state.history = [{ ...historyRow(secondHash), data: { calldata: data.toString('base64') },
      triggered_by_hash: proof === 'child transaction' ? hash : null, nonce: proof === 'different nonce' ? 11 : 10 }];
    const read = h.input.client.getTransaction;
    h.input.client.getTransaction = async query => query.hash === secondHash
      ? finalized({ hash: secondHash, nonce: proof === 'unbound receipt' ? 9 : 10, data: { calldata: { raw: [...data] } } })
      : read(query);
    h.input.client.getTransactionCount = async () => 12;
    localSigner(h, 12);
    if (proof === 'different call') {
      assert.equal((await h.run({ wait: async () => {} })).hash, hash);
      assert.equal(h.state.calls.filter(call => call === 'write').length, 1);
      assert.deepEqual(h.transactions[stage].replacedNonce, { nonce: 10, hash: secondHash });
    } else {
      await assert.rejects(h.run({ wait: async () => {} }), { code: 'STUDIO_NONCE_UNRESOLVED' });
      assert.deepEqual(h.transactions, durable);
      assert.ok(!h.state.calls.includes('write'));
    }
  }
});

test('a dropped broadcast can only be replaced at the original unconsumed nonce after grace', async () => {
  const durable = await lostHash();
  for (const condition of ['settled','too fresh','pending','nonce raced','older intent','recovery only','lower nonce']) {
    const h = harness(structuredClone(durable));
    if (condition === 'older intent') delete h.transactions[stage].nonce;
    localSigner(h, condition === 'nonce raced' ? 11 : condition === 'lower nonce' ? 9 : 10);
    h.input.client.getTransactionCount = async ({ blockTag }) => condition === 'pending' && blockTag === 'pending'
      ? 11 : condition === 'lower nonce' ? 9 : 10;
    const run = h.run({ now: condition === 'too fresh' ? () => Date.parse(signedAt) : afterGrace, recoverOnly: condition === 'recovery only' });
    if (condition === 'settled') {
      assert.equal((await run).hash, hash);
      assert.equal(h.state.calls.filter(c => c === 'write').length, 1);
    } else {
      await assert.rejects(run, /Check Studio history|Ambiguous broadcast/);
      assert.ok(h.transactions[stage].intent);
      assert.ok(!h.state.calls.includes('write'));
    }
  }
});

test('journaledReview uses adaptive backoff for appeal polling while preserving the exact 5-minute deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { REVIEW_POLL_BUDGET_MS } = await import('../github/runtime.mjs');
  const h = harness({ [stage]: { hash } });
  const waits = [];
  let nowMs = 0;
  let polls = 0;
  h.input.client.getTransaction = async () => {
    polls++;
    return finalized({ statusName: 'UNDETERMINED' });
  };
  await assert.rejects(journaledReview({
    ...h.input,
    wait: async ms => {
      waits.push(ms);
      const timer = new Promise(resolve => setTimeout(resolve, ms));
      nowMs += ms;
      t.mock.timers.tick(ms);
      await timer;
    },
    now: () => nowMs,
  }), new RegExp(`Transaction UNDETERMINED: ${hash}`));
  assert.equal(REVIEW_POLL_BUDGET_MS, 120 * 2500);
  assert.equal(waits.reduce((a, b) => a + b, 0), REVIEW_POLL_BUDGET_MS);
  assert.deepEqual(waits.slice(0, 8), [2500, 2500, 2500, 5000, 5000, 5000, 5000, 5000]);
  assert.equal(waits.at(-1), 2500);
  assert.equal(polls, 63);
});

test('recoverResearchOperation fails fast on daily quota errors without sleeping or losing temporary classification', async () => {
  const { recoverResearchOperation, temporaryResearchFailure } = await import('../github/research-recovery.mjs');
  const dailyByWindow = Object.assign(Error('Studio RPC rate limit reached (-32029). Retry after 5 seconds.'), {
    code: -32029, data: { window: 'day', retry_after_seconds: 5 },
  });
  const dailyByMessage = Object.assign(Error('Rate limit exceeded: 100000 requests per day'), {
    code: -32029, data: { retry_after_seconds: 6 },
  });
  for (const err of [dailyByWindow, dailyByMessage]) {
    assert.equal(temporaryResearchFailure(err), true);
    let attempts = 0;
    await assert.rejects(
      recoverResearchOperation(async () => { attempts++; throw err; }, {
        wait: async () => assert.fail('must not sleep on daily quota exhaustion'),
        warn: () => {},
      }),
      thrown => thrown === err
    );
    assert.equal(attempts, 1);
  }

  // Short per-minute rate limit still uses outer recovery retries.
  const minuteLimit = Object.assign(Error('Rate limited'), { code: -32029, data: { window: 'minute', retry_after_seconds: 5 } });
  const waits = [];
  let attempts = 0;
  const recovered = await recoverResearchOperation(async () => {
    if (++attempts < 3) throw minuteLimit;
    return 'ok';
  }, { wait: async ms => waits.push(ms), warn: () => {} });
  assert.equal(recovered, 'ok');
  assert.deepEqual(waits, [15000, 45000]);
});

test('fresh writes, history recovery and nonce rechecks store short receipts and return the full verified receipt',async()=>{
 for(const source of ['broadcast','history','nonce recheck']){
  const h=harness();
  if(source==='history')h.state.history=[historyRow()];
  if(source==='nonce recheck'){
   h.state.onWrite=()=>{throw Error('lost acknowledgement');};
   await assert.rejects(h.run(),/lost acknowledgement/);
   h.input.client.getTransactionCount=async()=>{h.state.history=[historyRow()];return 1;};
  }
  const options={receiptForm:shortReceipt,staleIntentAt:'2020-01-01T00:00:00Z'};
  for(let pass=0;pass<2;pass++){
   const result=await h.run(options),stored=h.transactions[stage];
   assert.equal(stored.hash,hash);
   assert.deepEqual(stored.receipt,shortReceipt(finalized()));
   assert.deepEqual(result.receipt,finalized(),source);
  }
 }
});

test('resuming a full or short stage always returns the fresh read, and only saves a material change',async()=>{
 for(const receiptForm of [undefined,shortReceipt]){
  const h=harness();
  h.state.receipt=finalized({current_timestamp:1});
  await h.run({receiptForm});
  const bytes=JSON.stringify(h.transactions);
  h.state.calls=[];
  h.state.receipt=finalized({current_timestamp:2});
  assert.deepEqual((await h.run({receiptForm})).receipt,h.state.receipt);
  assert.deepEqual(h.state.calls,['receipt']);
  assert.equal(JSON.stringify(h.transactions),bytes);
  h.state.calls=[];
  h.state.receipt=finalized({current_timestamp:3,nonce:11});
  await h.run({receiptForm});
  assert.deepEqual(h.state.calls,['receipt','save']);
  assert.equal(h.transactions[stage].receipt.nonce,11);
  h.state.calls=[];
  h.state.receipt.consensus_history=['fresh history'];
  await h.run({receiptForm});
  assert.deepEqual(h.state.calls,receiptForm?['receipt']:['receipt','save']);
 }
});

test('an old full stage stays byte-identical with short receipts enabled, and disabling them expands a short stage on touch',async()=>{
 const h=harness();
 await h.run();
 const old=JSON.stringify(h.transactions);
 h.state.calls=[];
 await h.run({receiptForm:shortReceipt});
 assert.deepEqual(h.state.calls,['receipt']);
 assert.equal(JSON.stringify(h.transactions),old);
 h.state.history=[historyRow()];
 await h.run({stage:'other',receiptForm:shortReceipt});
 assert.equal(h.transactions.other.receipt.form,'short-v1');
 h.state.calls=[];
 const result=await h.run({stage:'other'});
 assert.deepEqual(h.state.calls,['receipt','save']);
 assert.deepEqual(h.transactions.other.receipt,finalized());
 assert.deepEqual(result.receipt,finalized());
});

test('a saved short success cannot authorize a different or failed Studio call',async()=>{
 const h=harness(),options={receiptForm:shortReceipt};
 await h.run(options);
 for(const changes of [{from_address:other},{data:{calldata:{raw:[...encode('finalize')]}}},
  {data:{calldata:{raw:[...encode(method,['other',1])]}}},{consensus_data:{leader_receipt:[{execution_result:'ERROR'}]}}]){
  const restarted=harness(structuredClone(h.transactions));
  restarted.state.receipt=finalized(changes);
  await assert.rejects(restarted.run(options));
  assert.equal(restarted.state.calls[0],'receipt');
 }
 const cached=h.transactions[stage].receipt;
 Object.assign(cached,{execution_result:'ERROR',hash:secondHash,from_address:other,statusName:'CANCELED'});
 h.state.calls=[];
 assert.deepEqual((await h.run(options)).receipt,finalized());
 assert.deepEqual(h.state.calls,['receipt','save']);
 assert.deepEqual(h.transactions[stage].receipt,shortReceipt(finalized()));
});

test('the accepted read is returned separately until the journal can store its finalized form',async()=>{
 const h=harness(),options={acceptAccepted:true,receiptForm:shortReceipt};
 h.state.receipt=finalized({statusName:'ACCEPTED',result:1,txExecutionResult:1,txExecutionResultName:'FINISHED_WITH_RETURN',appealed:false});
 const first=await h.run(options),stored=h.transactions[stage];
 assert.equal(first.receipt,undefined);
 assert.deepEqual(first.acceptedReceipt,h.state.receipt);
 assert.deepEqual(Object.keys(stored),['intent','hash','acceptedAt']);
 // A false assertion of finality in the archive cannot change which read this pass returns.
 stored.receipt=shortReceipt(finalized());
 const next=await h.run(options);
 assert.equal(next.receipt,undefined);
 assert.deepEqual(next.acceptedReceipt,h.state.receipt);
 h.state.receipt=finalized();
 assert.deepEqual((await h.run(options)).receipt,h.state.receipt);
 assert.equal(stored.receipt.form,'short-v1');
 assert.equal(stored.acceptedReceipt,undefined);
});
