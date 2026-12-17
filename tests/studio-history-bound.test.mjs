// Bounded operator-history scan: receipt recovery may stop at the first row older
// than the time before which its exact call cannot exist.
import assert from 'node:assert/strict';
import test from 'node:test';
import { abi } from 'genlayer-js';
import { readOperatorHistory, MAX_HISTORY_SCAN_ROWS } from '../github/studio-history.mjs';
import { recoverReceipt } from '../github/receipt-recovery.mjs';
import { journaledTransaction } from '../github/journaled-transaction.mjs';

const address = '0x' + '1'.repeat(40);
const sender = '0x' + 'a'.repeat(40);
const T0 = Date.parse('2026-12-11T12:00:00Z');
const calldata = Buffer.from(abi.calldata.encode({ method: 'adjudicate', args: ['id', 0] })).toString('base64');
const hashOf = index => '0x' + index.toString(16).padStart(64, '0');

// Row 0 is the newest. Rows are one minute apart unless `at` overrides the time.
function explorer(count, { at = index => T0 - index * 60_000, totals } = {}) {
  const pages = [];
  const rows = Array.from({ length: count }, (_, index) => {
    const time = at(index);
    return { hash: hashOf(index + 1), type: 2, from_address: sender, to_address: address, data: { calldata },
      ...(time === null ? {} : { created_at: new Date(time).toISOString().replace('Z', '123+00:00') }) };
  });
  const readPage = async ({ page, limit }) => {
    pages.push(page);
    const total = totals ? totals(pages.length) : count;
    return { pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      transactions: rows.slice((page - 1) * limit, page * limit) };
  };
  return { readPage, pages };
}

test('an unbounded scan reads every page and still refuses more than the row limit', async () => {
  const small = explorer(10);
  assert.equal((await readOperatorHistory({ address, sender }, small.readPage)).length, 10);
  assert.deepEqual(small.pages, [1, 2, 3]);
  const large = explorer(MAX_HISTORY_SCAN_ROWS + 1);
  await assert.rejects(readOperatorHistory({ address, sender }, large.readPage), /Incomplete or changing Studio history/);
  assert.deepEqual(large.pages, [1]);
});

test('a fresh scan uses one wide page through the first row strictly older than its bound', async () => {
  const history = explorer(5000);
  const rows = await readOperatorHistory({ address, sender, since: T0 - 5.5 * 60_000 }, history.readPage);
  assert.deepEqual(history.pages, [1]);
  assert.equal(rows.length, 20);
  assert.equal(rows[0].hash, hashOf(1));
  const exact = explorer(5000);
  // The final row of page one equals the bound. A match can still be on page two.
  assert.equal((await readOperatorHistory({ address, sender, since: T0 - 19 * 60_000 }, exact.readPage)).length, 40);
  assert.deepEqual(exact.pages, [1, 2]);
});

test('a bound older than every row reads the whole history when it fits', async () => {
  const history = explorer(9);
  assert.equal((await readOperatorHistory({ address, sender, since: T0 - 3_600_000 }, history.readPage)).length, 9);
  assert.deepEqual(history.pages, [1]);
});

test('a bounded scan refuses a history with more rows inside the bound than the limit', async () => {
  const history = explorer(MAX_HISTORY_SCAN_ROWS + 40, { at: index => T0 - index });
  await assert.rejects(readOperatorHistory({ address, sender, since: T0 - 3_600_000 }, history.readPage),
    /Incomplete or changing Studio history/);
  assert.equal(history.pages.length, MAX_HISTORY_SCAN_ROWS / 20);
});

test('wide pages fall back at the same offset without skipping or double-reading witnesses', async () => {
  const history = explorer(27), calls = [];
  const rows = await readOperatorHistory({ address, sender, since: T0 - 3_600_000 }, async request => {
    const { page, limit } = request;
    calls.push([page, limit]);
    if ((page === 2 && limit === 20) || (page === 7 && limit === 4))
      throw Object.assign(Error('Page too large'), { code: 'RESPONSE_BYTE_LIMIT' });
    return history.readPage(request);
  });
  assert.deepEqual(calls, [[1, 20], [2, 20], [6, 4], [7, 4], [25, 1], [26, 1], [27, 1]]);
  assert.deepEqual(rows.map(row => row.hash), Array.from({ length: 27 }, (_, i) => hashOf(i + 1)));
});

test('switching page sizes never reads past the row limit', async () => {
  const history = explorer(MAX_HISTORY_SCAN_ROWS + 1), sizes = [];
  await assert.rejects(readOperatorHistory({ address, sender, since: T0 - 86_400_000 }, async request => {
    const { page, limit } = request;
    const offset = (page - 1) * limit;
    assert.ok(offset + limit <= MAX_HISTORY_SCAN_ROWS);
    if (offset >= MAX_HISTORY_SCAN_ROWS - 20) sizes.push(limit);
    if (offset === MAX_HISTORY_SCAN_ROWS - limit && limit !== 1)
      throw Object.assign(Error('Page too large'), { code: 'RESPONSE_BYTE_LIMIT' });
    return history.readPage(request);
  }), /Incomplete or changing Studio history/);
  assert.deepEqual(sizes, [20, 4, 4, 4, 4, 4, 1, 1, 1, 1]);
});

test('a failed first page retries only byte overflow and refuses an oversized single receipt', async () => {
  const query = { address, sender, since: T0 }, sizes = [];
  await assert.rejects(readOperatorHistory(query, async ({ page, limit }) => {
    assert.equal(page, 1);
    sizes.push(limit);
    throw Object.assign(Error('Too big'), { code: 'RESPONSE_BYTE_LIMIT' });
  }), { code: 'RESPONSE_BYTE_LIMIT' });
  assert.deepEqual(sizes, [20, 4, 1]);
  await assert.rejects(readOperatorHistory(query, async ({ limit }) => {
    sizes.push(limit);
    throw Error('Studio history HTTP 503');
  }), /503/);
  assert.deepEqual(sizes, [20, 4, 1, 20]);
});

test('a smaller page still has to match the original snapshot, exact offset and row count', async () => {
  for (const corrupt of [
    r => r.pagination.total++, r => r.pagination.limit = 20, r => r.pagination.page = 2,
    r => r.pagination.totalPages++, r => r.transactions.pop(), r => r.transactions[0].hash = hashOf(20),
  ]) {
    const history = explorer(30);
    await assert.rejects(readOperatorHistory({ address, sender, since: T0 - 3_600_000 }, async request => {
      if (request.limit === 20 && request.page === 2)
        throw Object.assign(Error('Too big'), { code: 'RESPONSE_BYTE_LIMIT' });
      const result = await history.readPage(request);
      if (request.limit === 4) corrupt(result);
      return result;
    }), /Incomplete or changing|overlapping/);
  }
});

function prepended({ count = 43, added = 1, change, shrink = false } = {}) {
  const calls = [];
  const readPage = async request => {
    const { page, limit } = request;
    calls.push([page, limit]);
    if (shrink && page === 2 && limit === 20) throw Object.assign(Error('Too big'), { code: 'RESPONSE_BYTE_LIMIT' });
    const extra = calls.length === 1 ? 0 : added;
    const history = explorer(count + extra, { at: i => T0 - (i - extra) * 60_000 });
    const response = await history.readPage(request);
    for (const row of response.transactions) {
      const index = Number(row.hash) - extra;
      row.hash = hashOf(index + 100);
      if (index !== 0) row.type = 1;
    }
    change?.(response, calls.length);
    return response;
  };
  return { calls, readPage };
}

test('a shifted page restarts once and recovers the new first-page call without broadcasting', async () => {
  const history = prepended({ added: 2 });
  const receipt = { hash: hashOf(100), from_address: sender, to_address: address, statusName: 'FINALIZED', result: 6,
    result_name: 'MAJORITY_AGREE', leader_only: false, data: { calldata: { raw: [...Buffer.from(calldata, 'base64')] } },
    consensus_data: { leader_receipt: [{ execution_result: 'SUCCESS' }],
      validators: [{ mode: 'validator', vote: 'agree', execution_result: 'SUCCESS' }] } };
  const transactions = {}, fetched = [];
  await journaledTransaction({
    client: { account: { address: sender },
      readOperatorHistory: query => readOperatorHistory(query, history.readPage),
      getTransaction: async ({ hash }) => { fetched.push(hash); return receipt; },
      writeContract: async () => assert.fail('must never send a duplicate call') },
    address, sender, method: 'adjudicate', args: ['id', 0], transactions, stage: 'adjudicate-r0',
    save: async () => {}, notBefore: T0 - 30 * 60_000,
  });
  assert.deepEqual(history.calls, [[1, 20], [2, 20], [1, 20], [2, 20]]);
  assert.deepEqual(fetched, [receipt.hash]);
  assert.equal(transactions['adjudicate-r0'].hash, receipt.hash);
});

test('restart retains narrowed page size, complete history and exact ordered rows', async () => {
  const history = prepended({ count: 25, shrink: true });
  const rows = await readOperatorHistory({ address, sender, since: T0 - 3_600_000 }, history.readPage);
  assert.deepEqual(history.calls, [[1, 20], [2, 20], [6, 4], ...Array.from({ length: 7 }, (_, i) => [i + 1, 4])]);
  assert.deepEqual(rows.map(row => row.hash), Array.from({ length: 26 }, (_, i) => hashOf(100 + i)));
  const full = prepended({ count: 10 });
  const all = await readOperatorHistory({ address, sender, since: T0, complete: true }, full.readPage);
  assert.deepEqual(full.calls, [[1, 4], [2, 4], [1, 4], [2, 4], [3, 4]]);
  assert.equal(all.length, 11);
});

test('a second change, loss of a prior call or disorder aborts the restarted scan', async () => {
  for (const [step, mutate] of [
    [3, r => r.pagination.total++], [4, r => r.pagination.total++],
    [3, r => r.transactions[1].hash = hashOf(999)], [4, r => r.transactions[1].hash = hashOf(999)],
    [3, r => r.transactions[1].data.calldata = 'different'], [4, r => r.transactions[1].type = 2],
    [3, r => r.transactions[0].created_at = new Date(T0 - 86_400_000).toISOString()],
  ]) {
    const history = prepended({ change: (r, n) => { if (n === step) mutate(r); } });
    await assert.rejects(readOperatorHistory({ address, sender, since: T0 - 30 * 60_000 }, history.readPage),
      /Incomplete or changing Studio history/);
    assert.equal(history.calls.length, step);
  }
});

test('a changed total cannot hide invalid metadata, rows, order, byte limits or the row cap', async () => {
  for (const corrupt of [
    r => r.pagination.page++, r => r.pagination.limit++, r => r.pagination.totalPages++,
    r => r.transactions.pop(), r => r.transactions[0].hash = hashOf(999),
    r => r.transactions[1].hash = r.transactions[0].hash,
    r => r.transactions[1].from_address = address, r => r.transactions[1].type = 9,
    r => { r.transactions[1].type = 2; delete r.transactions[1].data; },
    r => r.transactions[1].data.calldata = 'a'.repeat(32 * 1024 * 1024),
    r => r.transactions[1].created_at = new Date(T0).toISOString(),
    r => delete r.transactions[1].created_at,
  ]) {
    const history = prepended({ change: (r, n) => { if (n === 2) corrupt(r); } });
    await assert.rejects(readOperatorHistory({ address, sender, since: T0 - 30 * 60_000 }, history.readPage),
      /Incomplete or changing|overlapping|Unexpected|Missing Studio history calldata|byte limit/);
    assert.equal(history.calls.length, 2);
  }
  const cap = prepended({ count: MAX_HISTORY_SCAN_ROWS });
  await assert.rejects(readOperatorHistory({ address, sender }, cap.readPage), /Incomplete or changing/);
  assert.deepEqual(cap.calls, [[1, 4], [2, 4]]);
});

test('a changed total without the corresponding shifted rows is refused', async () => {
  const history = explorer(40, { totals: call => call === 1 ? 40 : 41 });
  await assert.rejects(readOperatorHistory({ address, sender, since: T0 - 30 * 60_000 }, history.readPage),
    /Incomplete or changing Studio history/);
});

test('rows that are not newest first cancel the bound', async () => {
  // Row 2 is newer than row 1, so the order cannot be trusted.
  const shuffled = index => index === 2 ? T0 + 60_000 : T0 - index * 60_000;
  const fits = explorer(44, { at: shuffled });
  assert.equal((await readOperatorHistory({ address, sender, since: T0 - 60_000 }, fits.readPage)).length, 44);
  assert.deepEqual(fits.pages, [1, 2, 3]);
  const tooLarge = explorer(MAX_HISTORY_SCAN_ROWS + 1, { at: shuffled });
  await assert.rejects(readOperatorHistory({ address, sender, since: T0 - 60_000 }, tooLarge.readPage),
    /Incomplete or changing Studio history/);
});

test('a row without a readable creation time cancels the bound', async () => {
  const history = explorer(44, { at: index => index === 1 ? null : T0 - index * 60_000 });
  assert.equal((await readOperatorHistory({ address, sender, since: T0 - 60_000 }, history.readPage)).length, 44);
  assert.deepEqual(history.pages, [1, 2, 3]);
});

test('a complete scan reads everything while the history fits and uses the bound only beyond the limit', async () => {
  const fits = explorer(20);
  assert.equal((await readOperatorHistory({ address, sender, since: T0 - 60_000, complete: true }, fits.readPage)).length, 20);
  assert.equal(fits.pages.length, 5);
  const beyond = explorer(MAX_HISTORY_SCAN_ROWS + 1);
  assert.equal((await readOperatorHistory({ address, sender, since: T0 - 60_000, complete: true }, beyond.readPage)).length, 4);
  assert.deepEqual(beyond.pages, [1]);
});

test('an invalid bound is refused before any read', async () => {
  const history = explorer(4);
  for (const since of [0, -1, 1.5, NaN, '2026-12-11']) {
    await assert.rejects(readOperatorHistory({ address, sender, since }, history.readPage), /Invalid Studio history lower bound/);
    await assert.rejects(recoverReceipt({}, { address, sender, method: 'adjudicate', args: ['id', 0], since }),
      /Receipt recovery requires/);
  }
  assert.deepEqual(history.pages, []);
});

test('the journal bounds a first scan and asks for a complete one once an intent exists', async () => {
  const hash = '0x' + 'c'.repeat(64), queries = [], notBefore = T0 - 3_600_000;
  const receipt = { hash, from_address: sender, to_address: address, statusName: 'FINALIZED', result: 6,
    result_name: 'MAJORITY_AGREE', leader_only: false,
    data: { calldata: { raw: [...Buffer.from(abi.calldata.encode({ method: 'finalize', args: ['id', 0] }))] } },
    consensus_data: { leader_receipt: [{ execution_result: 'SUCCESS' }],
      validators: [{ mode: 'validator', vote: 'agree', execution_result: 'SUCCESS' }] } };
  const client = {
    account: { address: sender },
    readOperatorHistory: async query => { queries.push(query); return []; },
    getTransaction: async () => receipt,
    writeContract: async () => hash,
  };
  const options = { client, address, sender, method: 'finalize', args: ['id', 0], stage: 'finalize-r0', save: async () => {}, notBefore };
  const timing = {};
  const fresh = {};
  await journaledTransaction({ ...options, transactions: fresh, timing });
  assert.deepEqual(queries, [{ address, sender, since: notBefore, complete: false }]);
  assert.equal(fresh['finalize-r0'].hash, hash);
  for (const key of ['scanStartedAt', 'scanEndedAt', 'sentAt', 'finalizedAt']) assert.equal(typeof timing[key], 'number');

  // A saved intent without a hash is an uncertain broadcast: prefer the whole history.
  queries.length = 0;
  const uncertain = { 'finalize-r0': { intent: { ...fresh['finalize-r0'].intent } } };
  await assert.rejects(journaledTransaction({ ...options, transactions: uncertain }), /Ambiguous broadcast/);
  assert.deepEqual(queries, [{ address, sender, since: notBefore, complete: true }]);

  // Without a bound the query keeps its original shape.
  queries.length = 0;
  await journaledTransaction({ ...options, notBefore: undefined, transactions: {} });
  assert.deepEqual(queries, [{ address, sender }]);
  await assert.rejects(journaledTransaction({ ...options, notBefore: -5, transactions: {} }), /exact transaction and persistent journal stage/);
});

test('multi-page scans exceeding 32 MB cumulative calldata succeed while single-row or single-page 32 MB limits still throw', async () => {
  const oneMb = 'a'.repeat(1024 * 1024);
  const count = 40; // 10 pages x 4 rows x 1 MB = 40 MB cumulative (> 32 MB), 4 MB/page (< 32 MB)
  const pages = [];
  const rows = await readOperatorHistory({ address, sender }, async ({ page, limit }) => {
    pages.push([page, limit]);
    const start = (page - 1) * limit;
    const batch = Array.from({ length: Math.min(limit, count - start) }, (_, i) => ({
      hash: hashOf(start + i + 1),
      type: 2,
      from_address: sender,
      to_address: address,
      created_at: new Date(T0 - (start + i) * 60_000).toISOString(),
      data: { calldata: oneMb },
    }));
    return { pagination: { page, limit, total: count, totalPages: Math.ceil(count / limit) }, transactions: batch };
  });
  assert.equal(rows.length, count);
  assert.equal(pages.length, 10);

  // A single 32 MB row still throws even as the only row on page 1.
  await assert.rejects(readOperatorHistory({ address, sender }, async ({ page, limit }) => ({
    pagination: { page, limit, total: 1, totalPages: 1 },
    transactions: [{
      hash: hashOf(1), type: 2, from_address: sender, to_address: address,
      created_at: new Date(T0).toISOString(), data: { calldata: 'a'.repeat(32 * 1024 * 1024) },
    }],
  })), /Studio history calldata exceeds the byte limit/);

  // A single page whose combined rows exceed 32 MB still throws.
  const seventeenMb = 'a'.repeat(17 * 1024 * 1024);
  await assert.rejects(readOperatorHistory({ address, sender }, async ({ page, limit }) => ({
    pagination: { page, limit, total: 2, totalPages: 1 },
    transactions: [1, 2].map(i => ({
      hash: hashOf(i), type: 2, from_address: sender, to_address: address,
      created_at: new Date(T0 - i * 60_000).toISOString(), data: { calldata: seventeenMb },
    })),
  })), /Studio history calldata exceeds the byte limit/);
});
