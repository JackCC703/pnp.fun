import test from 'node:test';
import assert from 'node:assert/strict';
import {clientFor,retryStudioRead} from '../github/runtime.mjs';
import {recoverResearchOperation,temporaryResearchFailure} from '../github/research-recovery.mjs';
import {fetchHistoryPage} from '../github/studio-history.mjs';
import {studioRead,contractReadLimit,STUDIO_READ_BUSY} from '../github/studio-overload.mjs';
import {withStudioBatchPacing} from '../github/batch-studio-client.mjs';

const busy = 'Server busy: all 8 execution slots occupied';
const expected = {code:STUDIO_READ_BUSY,message:'Studio read temporarily unavailable'};

test('pinned SDK recognizes exhausted slots, temporary service errors and HTML responses on gen_call', async t=>{
  t.mock.method(console,'error',()=>{});
  const client=clientFor();
  let payload;
  t.mock.method(globalThis,'fetch',async (_url,{body})=>{
    const {method,id}=JSON.parse(body);
    assert.equal(method,'gen_call');
    return new Response(payload.startsWith('<')?payload:
      JSON.stringify({id,jsonrpc:'2.0',error:{code:-32000,message:payload}}));
  });
  for(payload of [busy,'Service temporarily unavailable','<html>private</html>','<!DOCTYPE html>private']){
    await assert.rejects(studioRead(()=>client.readContract({
      address:'0x'+'2'.repeat(40),functionName:'get_points',args:[],transactionHashVariant:'latest-final',
    })),expected);
  }
});

test('pinned SDK -32006 retries only the known slot diagnostics, including the production suffix',async t=>{
  const log=t.mock.method(console,'error',()=>{});
  const client=clientFor(),full=busy+', retry later';
  let message;
  t.mock.method(globalThis,'fetch',async (_url,{body})=>{
    const {method,id}=JSON.parse(body);
    assert.equal(method,'gen_call');
    return new Response(JSON.stringify({id,jsonrpc:'2.0',error:{code:-32006,message}}));
  });
  const call=()=>studioRead(()=>client.readContract({
    address:'0x'+'2'.repeat(40),functionName:'get_points',args:[],transactionHashVariant:'latest-final',
  }));
  for(message of [busy,full])await assert.rejects(call(),expected);
  assert.equal(log.mock.calls.at(-1).arguments.join(' '),'GenLayer RPC error (gen_call): '+full);
  for(message of ['Version of JSON-RPC protocol is not supported.', 'Contract rejected: '+full,
      full+' because of an invalid claim', 'Server busy, retry later']){
    await assert.rejects(call(),error=>error.code===-32006&&!temporaryResearchFailure(error));
  }
});

test('pinned SDK loses gateway status for plain-text 503s but only known responses resume',async t=>{
  t.mock.method(console,'error',()=>{});
  const client=clientFor();
  let payload;
  t.mock.method(globalThis,'fetch',async (_url,{body})=>{
    assert.equal(JSON.parse(body).method,'gen_call');
    return new Response(payload,{status:503,headers:{'content-type':'text/plain'}});
  });
  const call=()=>studioRead(()=>client.readContract({
    address:'0x'+'2'.repeat(40),functionName:'get_points',args:[],transactionHashVariant:'latest-final',
  }));
  for(payload of ['Service temporarily unavailable','Bad Gateway'])await assert.rejects(call(),expected);
  payload='Bad signature';
  await assert.rejects(call(),error=>error.code===-1&&!temporaryResearchFailure(error));
});

test('exhausted read attempts reuse the journal retry budget with jitter and safe diagnostics',async t=>{
  const waits=[],restarts=[];
  let calls=0;
  t.mock.method(Math,'random',()=>0.5);
  await assert.rejects(recoverResearchOperation(()=>retryStudioRead(()=>{
    calls++;
    throw Object.assign(Error('RPC failed with private data'),{details:busy});
  },{wait:async ms=>waits.push(ms)}),{wait:async ms=>restarts.push(ms),warn:()=>{}}),expected);
  assert.equal(calls,15);
  assert.deepEqual(waits,[1350,2700,4050,5400,1350,2700,4050,5400,1350,2700,4050,5400]);
  assert.deepEqual(restarts,[13500,40500]);
});

test('HTML history is a temporary error, invalid JSON and malformed native responses stay errors',async t=>{
  let payload='<html>gateway down</html>';
  t.mock.method(globalThis,'fetch',async()=>new Response(payload));
  await assert.rejects(fetchHistoryPage({}),expected);
  payload='{invalid';
  await assert.rejects(fetchHistoryPage({}),error=>error instanceof SyntaxError&&!temporaryResearchFailure(error));
  for (const error of [Error('Contract rejected: '+busy),Error('Proof verifier rejected: Service temporarily unavailable'),
      Error('Truncated calldata bytes'),Error('Invalid finalized receipt'),Error('Server busy')]){
    await assert.rejects(studioRead(()=>{throw error;}),e=>e===error&&!temporaryResearchFailure(e));
  }
  const quota=Object.assign(Error(busy),{code:-32029,data:{window:'day'}});
  await assert.rejects(retryStudioRead(()=>{throw quota;},{wait:assert.fail}),{code:-32029,data:{window:'day'}});
});

test('shared foreground and read-ahead slots release on error, writes bypass them and are never retried',async()=>{
  const contractRead=contractReadLimit();
  const requests=[];
  let writes=0;
  const client={
    readContract(){const gate=Promise.withResolvers();requests.push(gate);return gate.promise;},
    writeContract(){writes++;throw Error(busy);},
    getTransaction(){throw Object.assign(Error('gateway'),{status:503});},
    getChainId(){},request(){},
  };
  const make=()=>withStudioBatchPacing(client,{contractRead,intervalMs:0});
  const foreground=make(),ahead=make();
  const pending=Promise.allSettled([foreground.readContract(),ahead.readContract(),foreground.readContract()]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests.length,2);
  await assert.rejects(foreground.getTransaction(),expected);
  await assert.rejects(recoverResearchOperation(()=>foreground.writeContract(),{wait:assert.fail}),
    error=>error.message===busy&&!temporaryResearchFailure(error));
  assert.equal(writes,1);
  requests[1].reject(Error('bad response'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests.length,3);
  requests[0].resolve('first');
  requests[2].resolve('third');
  assert.deepEqual((await pending).map(r=>r.status),['fulfilled','rejected','fulfilled']);
});
