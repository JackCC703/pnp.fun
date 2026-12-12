import assert from 'node:assert/strict';
import test from 'node:test';
import {adaptivePollDelay, clientFor, FINALIZED_POLL_BUDGET_MS, finalized, retry} from '../github/runtime.mjs';
import {isDailyStudioQuotaError, rpcRateLimit} from '../src/rpc-errors.mjs';

const details = {bucket: 'standard', window: 'hour', limit: 500, current: 500, retry_after_seconds: 1020};
const rateLimit = {code: -32029, message: 'Private fixture diagnostic', data: {...details, extra: 'Private fixture metadata'}};
const unexpectedWait = async () => assert.fail('Rate limiting must stop application-level retries immediately');

test('explicit rate limit aborts retries and reports only safe quota details', async () => {
  let reads = 0;
  await assert.rejects(retry(async () => {
    reads++;
    throw rateLimit;
  }, {wait: unexpectedWait}), error => {
    assert.equal(error.code, -32029);
    assert.deepEqual(error.data, details);
    assert.match(error.message, /Retry after 1020 seconds/);
    assert(!JSON.stringify(error).includes('Private fixture'));
    assert(!error.message.includes(rateLimit.message));
    return true;
  });
  assert.equal(reads, 1);
});

test('a wrapper with the same explicit code but no metadata retains quota details from its cause', () => {
  const inner = Object.assign(Error('Transport'), {code: -32029, data: rateLimit.data});
  const wrapper = Object.assign(Error('RPC wrapped', {cause: inner}), {code: -32029});
  const outer = Error('Native read failed', {cause: wrapper});
  assert.deepEqual(rpcRateLimit(outer), {bucket: 'standard', window: 'hour', limit: 500, current: 500, retryAfterSeconds: 1020});
  assert.deepEqual(rpcRateLimit({code: -32029, data: {...details, retry_after_seconds: 'invalid', limit: -1, current: Infinity, bucket: 'untrusted', window: 'untrusted'}}), {});
});

test('a transient error with rate-limit wording still uses the ordinary retry path', async () => {
  const misleading = Object.assign(Error('Rate limit reached (-32029). Retry later.'), {code: -32001, data: rateLimit.data});
  let reads = 0;
  const waits = [];
  const result = await retry(async () => {
    if (++reads === 1) throw misleading;
    return 'recovered';
  }, {wait: async ms => { waits.push(ms); }});
  assert.equal(result, 'recovered');
  assert.equal(reads, 2);
  assert.deepEqual(waits, [1500]);
});

test('ordinary errors still get at most five attempts', async () => {
  let reads = 0;
  const waits = [];
  const error = Error('Temporary transport failure');
  await assert.rejects(retry(async () => {
    reads++;
    throw error;
  }, {wait: async ms => { waits.push(ms); }}), e => e === error);
  assert.equal(reads, 5);
  assert.deepEqual(waits, [1500, 3000, 4500, 6000]);
});

test('a rate-limited receipt read stops finality polling for the known hash', async () => {
  const hash = '0x' + 'a'.repeat(64);
  const calls = [];
  await assert.rejects(finalized({
    async getTransaction(request) {
      calls.push(request.hash);
      throw Error('Native SDK receipt lookup', {cause: rateLimit});
    },
  }, hash), {code: -32029, data: details});
  assert.deepEqual(calls, [hash]);
});

test('the pinned SDK retains explicit Studio quota information from a mocked JSON-RPC response', async t => {
  let nativeReads = 0;
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async (_url, {body}) => {
    const {method, id} = JSON.parse(body);
    if (method === 'sim_getConsensusContract') {
      return new Response(JSON.stringify({id, jsonrpc: '2.0', result: {address: '0x' + '1'.repeat(40), abi: []}}));
    }
    assert.equal(method, 'gen_call');
    nativeReads++;
    return new Response(JSON.stringify({id, jsonrpc: '2.0', error: rateLimit}));
  });
  const client = clientFor();
  await assert.rejects(retry(() => client.readContract({
    address: '0x' + '2'.repeat(40),
    functionName: 'get_points',
    args: ['0x' + '3'.repeat(40)],
    transactionHashVariant: 'latest-final',
  }), {wait: unexpectedWait}), {code: -32029, data: details});
  assert.equal(nativeReads, 1);
});

test('daily Studio quota errors are detected from window=day or per-day message and preserved through retry()', async () => {
  const byWindow = {code: -32029, message: 'Quota hit', data: {window: 'day', retry_after_seconds: 5, limit: 100000, current: 100000}};
  const byMessage = {code: -32029, message: 'Rate limit exceeded: 100000 requests per day', data: {retry_after_seconds: 6}};
  const wrappedMessage = Error('GenLayer RPC error (gen_call): Rate limit exceeded: 100000 requests per day', {
    cause: {code: -32029, data: {retry_after_seconds: 6}},
  });
  const noData = Object.assign(Error('Rate limit exceeded: 100000 requests PER DAY'), {code: -32029});

  for (const err of [byWindow, byMessage, wrappedMessage, noData]) {
    assert.equal(isDailyStudioQuotaError(err), true);
    assert.equal(rpcRateLimit(err)?.window, 'day');
    let calls = 0;
    await assert.rejects(retry(async () => { calls++; throw err; }, {wait: unexpectedWait}), thrown => {
      assert.equal(thrown.code, -32029);
      assert.equal(thrown.data.window, 'day');
      assert.equal(isDailyStudioQuotaError(thrown), true);
      return true;
    });
    assert.equal(calls, 1);
  }

  for (const nonDaily of [
    {code: -32029, message: 'Rate limit exceeded: 2000 requests per minute', data: {window: 'minute', retry_after_seconds: 5}},
    {code: -32029, data: {window: 'hour', retry_after_seconds: 1020}},
    Object.assign(Error('Rate limit exceeded: 100000 requests per day'), {code: -32001}),
    Error('Rate limit exceeded: 100000 requests per day'),
  ]) {
    assert.equal(isDailyStudioQuotaError(nonDaily), false);
  }
});

test('finalized() uses adaptive backoff while preserving the exact 10-minute deadline', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const hash = '0x' + 'b'.repeat(64);
  const waits = [];
  let nowMs = 0;
  let polls = 0;

  // Fake-timer clock test: tick through the full adaptive schedule until Finality timeout.
  let settled = false;
  let caught;
  const pending = finalized({
    async getTransaction() {
      polls++;
      return {statusName: 'ACCEPTED'};
    },
  }, hash, undefined, {
    wait: async ms => {
      waits.push(ms);
      const timer = new Promise(resolve => setTimeout(resolve, ms));
      nowMs += ms;
      t.mock.timers.tick(ms);
      await timer;
    },
    now: () => nowMs,
  }).catch(err => { caught = err; }).finally(() => { settled = true; });

  await pending;
  assert.equal(settled, true);
  assert.equal(caught?.message, 'Finality timeout: ' + hash);
  assert.equal(FINALIZED_POLL_BUDGET_MS, 240 * 2500);
  assert.equal(waits.reduce((a, b) => a + b, 0), FINALIZED_POLL_BUDGET_MS);
  assert.deepEqual(waits.slice(0, 8), [2500, 2500, 2500, 5000, 5000, 5000, 5000, 5000]);
  assert.equal(waits.at(-1), 2500);
  assert.equal(polls, 123);

  // If the transaction finalizes on the final check right at the 600s deadline, it succeeds.
  let finalPoll = 0;
  let elapsed = 0;
  const okReceipt = {
    hash, to_address: '0x' + '1'.repeat(40), statusName: 'FINALIZED',
    result: 6, result_name: 'MAJORITY_AGREE', leader_only: false,
    data: {calldata: {raw: []}},
    consensus_data: {leader_receipt: [{execution_result: 'SUCCESS'}]},
  };
  const result = await finalized({
    async getTransaction() {
      finalPoll++;
      return finalPoll === 123 ? okReceipt : {statusName: 'PENDING'};
    },
  }, hash, undefined, {
    wait: async ms => { elapsed += ms; },
    now: () => elapsed,
  });
  assert.equal(result.statusName, 'FINALIZED');
  assert.equal(elapsed, FINALIZED_POLL_BUDGET_MS);
});

test('clientFor() caches Studionet getChainId() per process and never caches errors or wrong chains', async t => {
  let chainCalls = 0;
  let mode = 'error';
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async (_url, {body}) => {
    const {method, id} = JSON.parse(body);
    assert.equal(method, 'eth_chainId');
    chainCalls++;
    if (mode === 'error') return new Response(JSON.stringify({id, jsonrpc: '2.0', error: {code: -32000, message: 'down'}}));
    if (mode === 'wrong') return new Response(JSON.stringify({id, jsonrpc: '2.0', result: '0xf03c'})); // 61500
    return new Response(JSON.stringify({id, jsonrpc: '2.0', result: '0xf22f'})); // 61999
  });

  const a = clientFor();
  const b = clientFor();
  await assert.rejects(a.getChainId());
  assert.equal(chainCalls, 1);

  mode = 'wrong';
  assert.equal(await a.getChainId(), 61500);
  assert.equal(chainCalls, 2);

  // Wrong chain ID was not cached; switching to 61999 re-queries once and then caches across clients.
  mode = 'ok';
  assert.deepEqual(await Promise.all([a.getChainId(), b.getChainId()]), [61999, 61999]);
  assert.equal(chainCalls, 3);
  assert.equal(await b.getChainId(), 61999);
  assert.equal(chainCalls, 3);
});

test('adaptivePollDelay is 2.5 s for the first three polls and never more than 5 s after', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 50, 1000].map(adaptivePollDelay), [2500, 2500, 2500, 5000, 5000, 5000, 5000, 5000, 5000, 5000]);
});
