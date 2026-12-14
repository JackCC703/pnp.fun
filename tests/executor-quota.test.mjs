import test from 'node:test';
import assert from 'node:assert/strict';
import {GitHub} from '../src/github.mjs';
import {recoverExecutorOperation,recoverResearchOperation} from '../github/research-recovery.mjs';
import {githubReserveUntil} from '../github/open-batch-drain.mjs';

const start=1_800_000_000_000;
const env={OPEN_WORKER_BUDGET_MINUTES:'180',OPEN_WORKER_JOB_START_MS:String(start)};
const denied=(seconds=540)=>Object.assign(Error('GitHub 403'),{code:'GITHUB_RATE_LIMIT',retryAfterSeconds:seconds});
const fail=()=>assert.fail('unexpected wait');

test('only the lock holder waits out a long reset and starts over from the journal once',async()=>{
 const waits=[],failure=denied();
 let attempts=0;
 const operation=async()=>{if(!attempts++)throw failure;return 42;};
 const options={env,wait:ms=>waits.push(ms),warn(){},now:()=>start+10_000};
 assert.equal(await recoverExecutorOperation(operation,options),42);
 assert.deepEqual(waits,[542000]);
 await assert.rejects(recoverResearchOperation(()=>{throw failure;},{wait:fail}),e=>e===failure);
 await assert.rejects(recoverExecutorOperation(()=>{throw failure;},options),e=>e===failure);
 assert.deepEqual(waits,[542000,542000]);
});

test('exhausted or invalid budgets and unrelated errors never take the long wait',async()=>{
 for(const [variables,elapsed,error] of [
  [{},0,denied()],[{...env,OPEN_WORKER_BUDGET_MINUTES:'60'},0,denied()],
  [env,160*60_000,denied()],[env,0,denied(3601)],[env,0,denied(3550)],
  [env,0,Error('GitHub 403')],[env,0,Object.assign(Error('GitHub 429'),{retryAfterSeconds:300})],
 ]){
  await assert.rejects(recoverExecutorOperation(()=>{throw error;},{env:variables,now:()=>start+elapsed,wait:fail}),e=>e===error);
 }
});

test('a late reset fits a long batch even past the selection timeout',async()=>{
 let time=start,attempts=0;
 const result=await recoverExecutorOperation(()=>{
  if(!attempts++){time+=120*60_000;throw denied();}
  return 'resumed';
 },{env,batch:true,now:()=>time,wait:ms=>{time+=ms;},warn(){}});
 assert.equal(time,start+120*60_000+542000);
 assert.equal(result,'resumed');
});

test('concurrent responses and other resources cannot inflate the core budget',()=>{
 const gh=new GitHub({repository:'owner/track'});
 const record=(remaining,reset,resource='core')=>gh.noteResponse({headers:new Headers({
  'x-ratelimit-remaining':String(remaining),'x-ratelimit-resource':resource,
  'x-ratelimit-limit':'5000','x-ratelimit-reset':String(reset)})});
 const reset=start/1000+540;
 record(230,reset);
 record(580,reset);
 record(4300,reset-300,'actions_runner_registration');
 assert.equal(gh.coreQuota().remaining,230);
 assert.equal(githubReserveUntil(gh.coreQuota(),1,start),start+542000);
 assert.equal(githubReserveUntil(gh.coreQuota(),0,start),0);
 assert.equal(githubReserveUntil(gh.coreQuota(),1,start+542000),0);
 record(4500,reset+3600);
 record(0,reset);
 assert.equal(gh.coreQuota().remaining,4500);
 assert.equal(githubReserveUntil(gh.coreQuota(),3,start),0);
});

test('REST and GraphQL primary limits preserve the reset signal on 429 and GraphQL 200',async()=>{
 for(const [graphql,status] of [[false,429],[true,429],[true,200]]){
  const gh=new GitHub({repository:'owner/track',token:'test',fetcher:async()=>new Response(JSON.stringify({
   errors:[{type:'RATE_LIMITED'}]}),{status,headers:{
    'x-ratelimit-remaining':'0','x-ratelimit-reset':String(Math.floor(Date.now()/1000)+540)}})});
  await assert.rejects(graphql?gh.graphql('query {}'):gh.pr(2),e=>e.code==='GITHUB_RATE_LIMIT'&&e.retryAfterSeconds>530);
 }
});
