import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appendGithubOutput,isSettledClaimFailure} from '../github/open-worker.mjs';
import {isFatalBatchError,maybeDispatchTimeBudgetSuccessor} from '../github/open-batch-drain.mjs';

test('appendGithubOutput appends key=value lines when GITHUB_OUTPUT is set and is non-fatal otherwise',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gh-output-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const outFile=path.join(dir,'github_output.txt');

 assert.equal(appendGithubOutput('settled_claim_failure','true',{}),false);
 assert.equal(appendGithubOutput('settled_claim_failure','true',{GITHUB_OUTPUT:outFile}),true);
 assert.equal(appendGithubOutput('other_key','123',{GITHUB_OUTPUT:outFile}),true);
 assert.equal(fs.readFileSync(outFile,'utf8'),'settled_claim_failure=true\nother_key=123\n');

 // Unwritable path (directory itself) must be non-fatal and return false.
 assert.equal(appendGithubOutput('settled_claim_failure','true',{GITHUB_OUTPUT:dir}),false);
});

test('isSettledClaimFailure returns true only for settled contributor invalid/rejected outcomes',()=>{
 // Recorded contributor proof/static/note-limit invalidation.
 assert.equal(isSettledClaimFailure({
  report:{status:'invalid',temporaryFailure:false,blockedConsensus:false},
  error:Error('Lean proof verification failed: sorry detected'),
 }),true);

 // Recorded on-chain registration rejection.
 assert.equal(isSettledClaimFailure({
  report:{status:'rejected',temporaryFailure:false,blockedConsensus:false,registrationRejection:{hash:'0x'+'a'.repeat(64),reason:'duplicate statement'}},
  error:Error('duplicate statement'),
 }),true);

 // Temporary/infra failures MUST NOT be classified as settled contributor failures.
 for(const tempError of [
  Object.assign(Error('GitHub API rate limit exceeded'),{code:'GITHUB_RATE_LIMIT'}),
  Error('GitHub 503'),
  Error('Studio history HTTP 503'),
  Object.assign(Error('Studio overloaded'),{code:'STUDIO_READ_BUSY'}),
 ]){
  assert.equal(isSettledClaimFailure({
   report:{status:'invalid',temporaryFailure:false},
   error:tempError,
  }),false,tempError.message);
 }

 assert.equal(isSettledClaimFailure({
  report:{status:'invalid',temporaryFailure:true},
  error:Error('temporary failure'),
 }),false);

 // Fatal / configuration errors MUST NOT be classified as settled contributor failures.
 const fatalFlag=Object.assign(Error('unexpected fatal error'),{fatal:true});
 assert.equal(isSettledClaimFailure({
  report:{status:'invalid',temporaryFailure:false},
  error:fatalFlag,
 }),false);

 for(const message of [
  'Wrong enrolled operator for verifier',
  'Reviewed problem configuration mismatch',
  'Malformed evidence index',
  'Proof verifier rejected: Wrong native chain',
  'Proof verifier rejected: Pinned Lean image ID required',
  'Pinned TRUSTED_RATCHET_IMAGE required',
  'Proof verifier rejected: Proof verifier used a different Lean image',
  'Wrong enrolled verifier',
  'Invalid trusted legacy adapter manifest',
  'GitHub PR merge status is missing',
  'Proof verifier rejected: isolated verification did not finish',
  'Proof verifier rejected: proof check did not finish',
  'Cannot connect to the Docker daemon at unix:///var/run/docker.sock',
  'Error response from daemon: No such image: sha256:abc',
 ]){
  assert.equal(isSettledClaimFailure({
   report:{status:'invalid',temporaryFailure:false},
   error:Error(message),
  }),false,message);
  assert.equal(isFatalBatchError(Error(message)),true,`isFatalBatchError should match: ${message}`);
 }

 // State/infra failures classified as 'state' must never emit settled_claim_failure=true.
 assert.equal(isSettledClaimFailure({
  report:{status:'invalid',temporaryFailure:false,error:'Awaiting the contributor wallet’s finalized Studio submission'},
  error:Error('Awaiting the contributor wallet’s finalized Studio submission'),
 }),false);

 // Non-terminal statuses, consensus blocks, operator stops, and recovery-only runs MUST NOT match.
 for(const status of ['verifying','registration-pending','provisional','credited','expired','dependency-audit-pending']){
  assert.equal(isSettledClaimFailure({
   report:{status,temporaryFailure:false},
   error:Error('some error'),
  }),false,status);
 }
 assert.equal(isSettledClaimFailure({
  report:{status:'invalid',temporaryFailure:false,blockedConsensus:true},
  error:Error('consensus blocked'),
 }),false);
 assert.equal(isSettledClaimFailure({
  report:{status:'invalid',temporaryFailure:false,operatorStop:{stage:'register'}},
  error:Error('operator stop'),
 }),false);
 assert.equal(isSettledClaimFailure({
  report:{status:'invalid',temporaryFailure:false},
  error:Error('recovery cleanup'),
  releaseOnly:true,
 }),false);
});

test('maybeDispatchTimeBudgetSuccessor dispatches on time-budget with progress when no successor is parked',async()=>{
 const calls=[];
 const github={
  async request(endpoint,init){
   calls.push({endpoint,init});
   if(endpoint.startsWith('/actions/workflows/research.yml/runs')){
    return {workflow_runs:[{id:1,status:'in_progress'},{id:2,status:'completed'}]};
   }
   return null;
  },
 };
 const logs=[];
 const res=await maybeDispatchTimeBudgetSuccessor({
  github,
  stopReason:'time-budget',
  outcomes:[{commentId:101,id:'claim-1',status:'completed'}],
  log:{log:m=>logs.push(m),warn:m=>logs.push('WARN:'+m)},
 });
 assert.deepEqual(res,{dispatched:true,reason:'dispatched'});
 assert.equal(calls.length,2);
 assert.equal(calls[0].endpoint,'/actions/workflows/research.yml/runs?per_page=10');
 assert.equal(calls[1].endpoint,'/actions/workflows/research.yml/dispatches');
 assert.equal(calls[1].init.method,'POST');
 assert.deepEqual(calls[1].init.body,{ref:'main'});
});

test('maybeDispatchTimeBudgetSuccessor skips on non-time-budget stopReason or 0 outcomes without API calls',async()=>{
 let calls=0;
 const github={async request(){calls++;return {};}};

 for(const stopReason of ['queue-empty','github-budget','needs-docker','batch-limit','preverify-pending']){
  const res=await maybeDispatchTimeBudgetSuccessor({
   github,
   stopReason,
   outcomes:[{commentId:1,status:'completed'}],
  });
  assert.deepEqual(res,{dispatched:false,reason:'not-time-budget'},stopReason);
 }

 const zeroProgress=await maybeDispatchTimeBudgetSuccessor({
  github,
  stopReason:'time-budget',
  outcomes:[],
 });
 assert.deepEqual(zeroProgress,{dispatched:false,reason:'no-progress'});
 assert.equal(calls,0,'must not hit GitHub API when skipped');
});

test('maybeDispatchTimeBudgetSuccessor skips dispatch when a queued, waiting, or pending run already exists',async()=>{
 for(const status of ['queued','waiting','pending']){
  const calls=[];
  const github={
   async request(endpoint,init){
    calls.push({endpoint,init});
    return {workflow_runs:[{id:1,status:'in_progress'},{id:2,status}]};
   },
  };
  const res=await maybeDispatchTimeBudgetSuccessor({
   github,
   stopReason:'time-budget',
   outcomes:[{commentId:101,status:'completed'}],
   log:{log(){},warn(){}},
  });
  assert.deepEqual(res,{dispatched:false,reason:'successor-already-parked'},status);
  assert.equal(calls.length,1,'must only check runs and never POST dispatches');
 }
});

test('maybeDispatchTimeBudgetSuccessor is non-fatal when GitHub API fails',async()=>{
 const warnings=[];
 const github={
  async request(endpoint){
   if(endpoint.includes('/dispatches'))throw Error('GitHub 403 Resource not accessible by integration');
   return {workflow_runs:[]};
  },
 };
 const res=await maybeDispatchTimeBudgetSuccessor({
  github,
  stopReason:'time-budget',
  outcomes:[{commentId:101,status:'completed'}],
  branch:'custom-main',
  workflow:'research.yml',
  log:{log(){},warn:m=>warnings.push(m)},
 });
 assert.equal(res.dispatched,false);
 assert.equal(res.reason,'dispatch-failed');
 assert.match(res.error,/403/);
 assert.equal(warnings.length,1);
});
