import test from 'node:test';
import assert from 'node:assert/strict';
import { abi } from 'genlayer-js';
import { fetchHistoryPage, readOperatorHistory } from '../github/studio-history.mjs';
import { recoverReceipt } from '../github/receipt-recovery.mjs';
import { recoverResearchOperation } from '../github/research-recovery.mjs';
import { boundedJSON } from '../src/bounded-json.mjs';

const address = '0x' + '1'.repeat(40), sender = '0x' + 'a'.repeat(40);
const query = { address, sender };
const hash = n => '0x' + n.toString(16).padStart(64, '0');
const data = method => ({ calldata: Buffer.from(abi.calldata.encode({method,args:[]})).toString('base64') });
const rows = Array.from({length:6}, (_, i) => ({
  type:2, hash:hash(i), from_address:sender, to_address:address,
  data:data(i === 5 ? 'target' : 'earlier'), consensus_history:[{large:true}],
}));
const result = (items, page, limit) => ({
  transactions:items.slice((page-1)*limit, page*limit),
  pagination:{page,limit,total:items.length,totalPages:Math.ceil(items.length/limit)},
});

test('scans all pages and checks a last-page match with the native RPC', async () => {
  const calls = [];
  const readPage = async request => {
    assert.equal(request.address,address);
    assert.equal(request.sender,sender);
    calls.push(request.page);
    return result(rows, request.page, request.limit);
  };
  const lookup = () => readOperatorHistory(query, readPage);
  const candidates = await lookup();
  assert.equal(candidates.length,6);
  assert.equal(Object.hasOwn(candidates[0], 'consensus_history'), false);
  calls.length=0;
  let nativeHash;
  await assert.rejects(recoverReceipt({
    readOperatorHistory:lookup, getTransaction:async ({hash})=>{nativeHash=hash;return null;},
  }, {...query,method:'target',args:[]}), {code:'STUDIO_MATCH_UNAVAILABLE'});
  assert.deepEqual(calls, [1,2]);
  assert.equal(nativeHash, hash(5));
});

test('missing, duplicating, changing and failed pages can never return absence', async () => {
  for (const change of [
    page=>page.transactions.pop(),
    page=>{page.transactions[0]=rows[0];},
    page=>{page.pagination.total++;},
    page=>{page.pagination.page--;},
    page=>{throw Error('Studio unavailable');},
  ]) {
    await assert.rejects(readOperatorHistory(query, async ({page,limit}) => {
      const response=result(rows,page,limit);
      if (page===2) change(response);
      return response;
    }));
  }
  assert.deepEqual(await readOperatorHistory(query, async ({page,limit})=>result([],page,limit)),[]);
});

test('an oversized page resumes at its original offset using bounded single-row reads', async () => {
  const calls=[];
  const found=await readOperatorHistory(query,async ({page,limit})=>{
    calls.push([page,limit]);
    if(page===2&&limit===4) throw Object.assign(Error('Too big'),{code:'RESPONSE_BYTE_LIMIT'});
    return result(rows,page,limit);
  });
  assert.deepEqual(calls,[[1,4],[2,4],[5,1],[6,1]]);
  assert.deepEqual(found.map(r=>r.hash),rows.map(r=>r.hash));
  await assert.rejects(readOperatorHistory(query,async ()=>{
    throw Object.assign(Error('Single row too large'),{code:'RESPONSE_BYTE_LIMIT'});
  }),/Single row too large/);
});

test('same-address and reverse-direction rows cannot conceal a forward call', async () => {
  const reversed={...rows[0],from_address:address,to_address:sender};
  const scan=(query,items)=>readOperatorHistory(query, async ({page,limit})=>result(items,page,limit));
  assert.deepEqual(await scan(query,[reversed]),[]);
  const self={...rows[0],from_address:address};
  assert.deepEqual((await scan({address,sender:address},[self])).map(r=>r.hash),[self.hash]);
  await assert.rejects(scan(query,[{...rows[0],to_address:'0x'+'b'.repeat(40)}]),/Unexpected transaction/);
});

test('caps the actual bytes even with missing or misleading content-length',async()=>{
  for(const headers of [{},{'content-length':'1'},{'content-length':'5000'}]){
    await assert.rejects(boundedJSON(new Response('0123456789',{headers}),5,'Studio history'),{code:'RESPONSE_BYTE_LIMIT'});
  }
});

test('the production query uses the Studio explorer filters and propagates transport errors',async t=>{
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url.origin,'https://explorer-studio.genlayer.com');
    assert.equal(url.pathname,'/api/transactions');
    assert.deepEqual(Object.fromEntries(url.searchParams),{address,search:sender,page:'2',limit:'4'});
    assert.equal(options.cache,'no-store');
    return new Response('unavailable',{status:503});
  });
  await assert.rejects(fetchHistoryPage({...query,page:2,limit:4}),/Studio history HTTP 503/);
});

test('a temporary history outage retries the same read without treating it as empty history',async t=>{
  const statuses=[503,200],waits=[];
  t.mock.method(globalThis,'fetch',async()=>new Response('{"items":[],"total":0}',{status:statuses.shift()}));
  const page=await recoverResearchOperation(()=>fetchHistoryPage({...query,page:1,limit:4}),{
    wait:async ms=>waits.push(ms),warn:()=>{},
  });
  assert.equal(waits.length,1);
  assert.ok(waits[0]>=12000&&waits[0]<=15000);
  assert.deepEqual(page,{items:[],total:0});
});
