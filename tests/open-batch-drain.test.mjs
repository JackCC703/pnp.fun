import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {privateKeyToAccount} from 'viem/accounts';
import {digest,message} from '../src/security.mjs';
import {readOpenClaimComment,selectOpenClaim,selectedBuildPlan} from '../github/open-select.mjs';
import {
 DEFAULT_MAX_BATCH_CLAIMS,
 DEFAULT_MIN_REMAINING_MS,
 defaultJobBudgetMs,
 drainOpenClaimBatch,
 drainOpenClaimPipeline,pipelineCandidateKeys,
 isFatalBatchError,
 isPinnedSelectionTrigger,
 pinnedTriggerCommentId,
 shouldRunBatchDrain,
} from '../github/open-batch-drain.mjs';
import {executeOpenClaim} from '../github/open-worker.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const commit=x=>x.repeat(40);
const hash=x=>x.repeat(64);
const address=x=>'0x'+commit(x);
const json=value=>JSON.stringify(value,null,2)+'\n';
const contributor=privateKeyToAccount('0x'+'29'.repeat(32));
const verifier=privateKeyToAccount('0x'+'36'.repeat(32));
const AUTHOR=17;

function makeProblem(version=6){
 const policy={
  version,problem:'verified-ethereum',repository:'Owner/problem',branch:'research',
  objective:'Verify Ethereum protocol components.',
  toolchain:'lean4:4.36.0',allowed_axioms:['propext','Quot.sound'],admission:'open',
  notes:'Research notes carry no kernel proof status.',
 };
 const policyHash=digest(json(policy));
 const deployment={
  protocolVersion:version>=8?6:5,problem:policy.problem,repository:policy.repository,branch:policy.branch,
  chainId:61999,contract:address('9'),origin:'https://example.test',verifier:verifier.address,executor:address('2'),
  windowSeconds:300,minimumGitHubAccountAgeDays:30,legacyLedgers:[],policyHash,
 };
 return {
  policy,policyHash,deployment,
  descriptor:{id:policy.problem,repository:policy.repository,branch:'research',configBranch:'main',protocol:{commit:commit('1')}},
 };
}

function makeRecord(problem,{slug,note=false}){
 return {
  schema_version:3,problem:problem.policy.problem,kind:note?'research-note':'lemma',title:`Controlled batch-drain mathematical fixture ${slug}`,
  claim:'Test the exact formal or documentary FIFO batch draining of pre-verified and note claims.',
  novelty:'The fixture tests multi-claim batch selection under one lock and introduces no mathematical discovery.',
  prior_art:[],research_direction:'Reusable bounded queue batch-draining components',
  provenance:{mode:'extension',sources:[],discovery_basis:'A synthetic unit-test fixture for deterministic FIFO batch draining, with no priority claim.'},
  evidence:{
   kind:note?'research-note':'formal',
   artifact_path:note?`research/notes/${slug}.md`:`research/artifacts/${slug}.json`,
   reproduce:'Run the matching verifier in the pinned environment.',
  },
  dependencies:[],
  attribution:{wallet:contributor.address,contributions:'The test fixture contributor supplied the exact synthetic artifact and record.'},
  limitations:'This fixture exercises a narrow batch-queue component and offers no full problem resolution.',
 };
}

function gitBlob(bytes){
 const sha=createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
 return {type:'file',sha,size:bytes.length,encoding:'base64',content:bytes.toString('base64')};
}

async function makeQueuedClaim(problem,{index,note=false,preverified=false}){
 const prNumber=10+index;
 const commentId=1000+index;
 const slug=`item-${index}`;
 const createdAt=new Date(Date.parse('2026-12-07T12:00:00Z')+index*60_000).toISOString();
 const record=makeRecord(problem,{slug,note});
 const recordBytes=Buffer.from(json(record));
 const head=(index.toString(16).padStart(2,'0')).repeat(20);
 const base=commit('9');
 const submissionPath=`research/submissions/${slug}.json`;
 const claim={
  version:4,domain:problem.deployment.origin,chainId:61999,problem:problem.policy.problem,
  repository:problem.deployment.repository,pr:prNumber,head,base,branch:problem.policy.branch,
  contract:problem.deployment.contract,policy:problem.policyHash,
  submission_path:submissionPath,submission_hash:digest(recordBytes),wallet:contributor.address,
  nonce:String(index).padStart(2,'0').repeat(16),expires:Date.parse(createdAt)+300_000,
  protocol_commit:problem.descriptor.protocol.commit,
 };
 const envelope={claim,signature:await contributor.signMessage({message:message(claim)})};
 const comment={
  id:commentId,user:{id:AUTHOR},created_at:createdAt,updated_at:createdAt,
  issue_url:`https://api.github.com/repos/${claim.repository}/issues/${prNumber}`,
  body:[`Open-Mathematics-Claim: ${digest(claim)}`,'```json',json(envelope).trimEnd(),'```'].join('\n'),
 };
 const candidate=await readOpenClaimComment({comment,problem,commentId});
 const pr={
  number:prNumber,state:'open',draft:false,merged:false,mergeable:true,created_at:createdAt,
  user:{id:AUTHOR},head:{sha:head},base:{ref:'research',sha:base,repo:{full_name:claim.repository}},
 };
 return {index,prNumber,commentId,slug,submissionPath,recordBytes,claim,comment,candidate,pr,note,preverified};
}

function buildQueueHarness(problem,items,{initialEntries=[]}={}){
 const entries=[...initialEntries];
 const reports=new Map();
 const byPr=new Map(items.map(i=>[i.prNumber,i]));
 const byComment=new Map(items.map(i=>[i.commentId,i]));

 const github={
  repository:problem.deployment.repository,
  branchHead:async()=>commit('9'),
  pr:async n=>{
   const found=byPr.get(n);
   if(!found)throw Error('GitHub 404');
   return structuredClone(found.pr);
  },
  request:async url=>{
   if(url.startsWith('/pulls?')){
    return items.filter(i=>i.pr.state==='open').map(i=>structuredClone(i.pr));
   }
   const prComments=url.match(/^\/issues\/(\d+)\/comments\?/);
   if(prComments){
    const found=byPr.get(Number(prComments[1]));
    return found?[structuredClone(found.comment)]:[];
   }
   const singleComment=url.match(/^\/issues\/comments\/(\d+)$/);
   if(singleComment){
    const found=byComment.get(Number(singleComment[1]));
    if(!found)throw Error('GitHub 404');
    return structuredClone(found.comment);
   }
   const contents=url.match(/^\/contents\/([^?]+)\?ref=([a-f0-9]{40})$/);
   if(contents){
    const [,filePath,ref]=contents;
    const found=items.find(i=>i.submissionPath===filePath&&i.claim.head===ref);
    if(!found)throw Error('GitHub 404');
    return {...gitBlob(found.recordBytes),path:filePath};
   }
   throw Error('Unexpected GitHub request: '+url);
  },
 };

 const readEvidence=async file=>{
  if(file==='index.json')return {entries:structuredClone(entries)};
  if(file.startsWith('reports/')){
   const id=file.slice('reports/'.length,-'.json'.length);
   return reports.has(id)?structuredClone(reports.get(id)):null;
  }
  return null;
 };

 const fetchPreverify=async({candidate})=>{
  const found=byComment.get(candidate.commentId);
  return found?.preverified?{ok:true,attestation:{evidence:{evidence_kind:'formal'}}}:null;
 };

 const markCredited=(item,{deferred=false}={})=>{
  item.pr.merged=true;
  item.pr.state='closed';
  const scope={repository:problem.deployment.repository,chainId:problem.deployment.chainId,contract:problem.deployment.contract};
  const report={
   id:item.candidate.id,commentId:item.commentId,commentCreatedAt:item.candidate.createdAt,
   ...scope,pr:item.prNumber,head:item.claim.head,base:item.claim.base,claim:item.candidate.envelope,
   attestation:{evidence:{evidence_kind:item.note?'research-note':'formal'}},
   status:'credited',...(deferred?{}:{completedAt:'2026-12-07T12:30:00Z'}),
   transactions:{register:{hash:'0x'+hash('1')},merge:{hash:'0x'+hash('2')}},
  };
  reports.set(item.candidate.id,report);
  const filtered=entries.filter(e=>e.id!==item.candidate.id);
  entries.length=0;
  entries.push({
   id:item.candidate.id,...scope,commentId:item.commentId,status:'credited',
   needsResume:deferred,updatedAt:'2026-12-07T12:30:00Z',
  },...filtered);
 };

 return {github,readEvidence,fetchPreverify,entries,reports,byComment,markCredited};
}

test('drains up to K = 4 total claims (1 primary + 3 pre-verified / research-note FIFO claims) and leaves #5 for the next job',async()=>{
 const problem=makeProblem(7);
 const items=[
  await makeQueuedClaim(problem,{index:1,preverified:true}),
  await makeQueuedClaim(problem,{index:2,preverified:true}),
  await makeQueuedClaim(problem,{index:3,note:true}),
  await makeQueuedClaim(problem,{index:4,preverified:true}),
  await makeQueuedClaim(problem,{index:5,preverified:true}),
 ];
 const harness=buildQueueHarness(problem,items);
 // Simulate primary claim #1 having just merged with a deferred 5-minute impact window (needsResume: true).
 harness.markCredited(items[0],{deferred:true});

 const executed=[];
 const result=await drainOpenClaimBatch({
  github:harness.github,
  problem,
  readEvidence:harness.readEvidence,
  intake:{has:async()=>true,canRetry:async()=>false},
  primaryCommentId:items[0].commentId,
  jobStartMs:1_000_000,
  now:()=>1_000_000+5*60_000,
  planBuild:args=>selectedBuildPlan({...args,fetchPreverify:harness.fetchPreverify}),
  executeClaim:async({commentId})=>{
   executed.push(commentId);
   harness.markCredited(harness.byComment.get(commentId),{deferred:true});
  },
  log:{log(){},warn(){}},
 });

 assert.equal(DEFAULT_MAX_BATCH_CLAIMS,4);
 assert.equal(result.stopReason,'batch-limit');
 assert.deepEqual(executed,[items[1].commentId,items[2].commentId,items[3].commentId]);
 assert.deepEqual(result.outcomes.map(o=>[o.commentId,o.status]),[
  [items[1].commentId,'completed'],
  [items[2].commentId,'completed'],
  [items[3].commentId,'completed'],
 ]);
 assert.deepEqual(result.processedIds,[
  items[0].commentId,items[1].commentId,items[2].commentId,items[3].commentId,
 ]);
 assert.equal(items[4].pr.state,'open','5th claim stays queued for next job');
});

test('drains up to K = 4 FIFO claims when primaryCommentId is empty (stale/already-drained issue_comment slot)',async()=>{
 const problem=makeProblem(6);
 const items=[
  await makeQueuedClaim(problem,{index:1,preverified:true}),
  await makeQueuedClaim(problem,{index:2,note:true}),
  await makeQueuedClaim(problem,{index:3,preverified:true}),
  await makeQueuedClaim(problem,{index:4,note:true}),
  await makeQueuedClaim(problem,{index:5,preverified:true}),
 ];
 const harness=buildQueueHarness(problem,items);
 const executed=[];
 const result=await drainOpenClaimBatch({
  github:harness.github,
  problem,
  readEvidence:harness.readEvidence,
  intake:{has:async()=>true,canRetry:async()=>false},
  primaryCommentId:'',
  initialExcludeCommentIds:[999],
  jobStartMs:0,
  now:()=>2*60_000,
  planBuild:args=>selectedBuildPlan({...args,fetchPreverify:harness.fetchPreverify}),
  executeClaim:async({commentId})=>{
   executed.push(commentId);
   harness.markCredited(harness.byComment.get(commentId));
  },
  log:{log(){},warn(){}},
 });

 assert.equal(result.stopReason,'batch-limit');
 assert.deepEqual(executed,[items[0].commentId,items[1].commentId,items[2].commentId,items[3].commentId]);
 assert.ok(result.processedIds.includes(999));
});

test('stops cleanly when queue becomes empty',async()=>{
 const problem=makeProblem(7);
 const items=[
  await makeQueuedClaim(problem,{index:1,preverified:true}),
  await makeQueuedClaim(problem,{index:2,note:true}),
 ];
 const harness=buildQueueHarness(problem,items);
 harness.markCredited(items[0]);
 const executed=[];
 const result=await drainOpenClaimBatch({
  github:harness.github,
  problem,
  readEvidence:harness.readEvidence,
  intake:{has:async()=>true,canRetry:async()=>false},
  primaryCommentId:items[0].commentId,
  jobStartMs:0,
  now:()=>60_000,
  planBuild:args=>selectedBuildPlan({...args,fetchPreverify:harness.fetchPreverify}),
  executeClaim:async({commentId})=>{
   executed.push(commentId);
   harness.markCredited(harness.byComment.get(commentId));
  },
  log:{log(){},warn(){}},
 });

 assert.equal(result.stopReason,'queue-empty');
 assert.deepEqual(executed,[items[1].commentId]);
});

test('stops cleanly in strict FIFO order when the next claim needs an unbuilt Lean or Ratchet Docker image',async()=>{
 const problem=makeProblem(7);
 const items=[
  await makeQueuedClaim(problem,{index:1,preverified:true}),
  await makeQueuedClaim(problem,{index:2,preverified:true}),
  await makeQueuedClaim(problem,{index:3,preverified:false,note:false}), // needs_lean: true!
  await makeQueuedClaim(problem,{index:4,note:true}), // must NOT jump ahead of #3!
 ];
 const harness=buildQueueHarness(problem,items);
 harness.markCredited(items[0]);

 const executed=[];
 const result=await drainOpenClaimBatch({
  github:harness.github,
  problem,
  readEvidence:harness.readEvidence,
  intake:{has:async()=>true,canRetry:async()=>false},
  primaryCommentId:items[0].commentId,
  jobStartMs:0,
  now:()=>60_000,
  planBuild:args=>selectedBuildPlan({...args,fetchPreverify:harness.fetchPreverify}),
  executeClaim:async({commentId})=>{
   executed.push(commentId);
   harness.markCredited(harness.byComment.get(commentId));
  },
  log:{log(){},warn(){}},
 });

 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(executed,[items[1].commentId],'executes #2, stops at #3 without skipping ahead to #4');
 assert.ok(!result.processedIds.includes(items[2].commentId),'unbuilt Docker claim is left unprocessed for next job');

 // Policy v8 ratchet without preverify cache hit (needs_lean: false, needs_ratchet: true) also stops cleanly.
 const ratchetStop=await drainOpenClaimBatch({
  github:{},
  problem:makeProblem(8),
  readEvidence:async()=>null,
  primaryCommentId:1001,
  jobStartMs:0,
  now:()=>60_000,
  selectClaim:async()=>({id:'pr-20-a-b',commentId:1020,claim:{pr:20}}),
  planBuild:async()=>({needs_lean:false,needs_ratchet:true}),
  executeClaim:async()=>assert.fail('must not run un-preverified ratchet without Docker build'),
  log:{log(){},warn(){}},
 });
 assert.equal(ratchetStop.stopReason,'needs-docker');
});

test('processedIds / excludeCommentIds prevents re-selecting already-attempted or deferred claims and guards against selector loops',async()=>{
 const problem=makeProblem(6);
 const items=[
  await makeQueuedClaim(problem,{index:1,preverified:true}),
  await makeQueuedClaim(problem,{index:2,preverified:true}),
 ];
 const harness=buildQueueHarness(problem,items);

 // Direct selectOpenClaim exclusion check.
 const first=await selectOpenClaim({
  github:harness.github,problem,eventName:'schedule',event:{},readEvidence:harness.readEvidence,
  excludeCommentIds:new Set([items[0].commentId]),
 });
 assert.equal(first.commentId,items[1].commentId);
 const none=await selectOpenClaim({
  github:harness.github,problem,eventName:'schedule',event:{},readEvidence:harness.readEvidence,
  excludeCommentIds:[items[0].commentId,items[1].commentId],
 });
 assert.equal(none,null);

 // Defensive guard when a custom selector ignores excludeCommentIds and repeats a commentId.
 let executions=0;
 const repeated=await drainOpenClaimBatch({
  github:{},
  problem,
  readEvidence:async()=>null,
  primaryCommentId:1001,
  jobStartMs:0,
  now:()=>0,
  selectClaim:async()=>({id:'pr-2-a-b',commentId:1002,claim:{pr:2}}),
  planBuild:async()=>({needs_lean:false,needs_ratchet:false}),
  executeClaim:async()=>{executions++;},
  log:{log(){},warn(){}},
 });
 assert.equal(executions,1);
 assert.equal(repeated.stopReason,'already-processed');
 assert.deepEqual(repeated.processedIds,[1001,1002]);
});

test('wall-clock time guard stops when <= 15 minutes of job budget remain (v6 45m/30m cutoff, v7/v8 60m/45m cutoff)',async()=>{
 assert.equal(DEFAULT_MIN_REMAINING_MS,15*60_000);
 assert.equal(defaultJobBudgetMs(makeProblem(6),{}),45*60_000);
 assert.equal(defaultJobBudgetMs(makeProblem(7),{}),60*60_000);
 assert.equal(defaultJobBudgetMs(makeProblem(8),{}),60*60_000);
 assert.equal(defaultJobBudgetMs(makeProblem(7),{OPEN_WORKER_BUDGET_MINUTES:'50'}),50*60_000);

 // Simulate Policy v7 (60m budget, 15m reserve -> 45m elapsed cutoff):
 // Claim #2 starts at 38m elapsed (22m remaining > 15m) and takes 8m -> 46m elapsed (14m remaining < 15m) -> stops before Claim #3!
 let clockMs=10_000+38*60_000;
 const executed=[];
 let selectCalls=0;
 const result=await drainOpenClaimBatch({
  github:{},
  problem:makeProblem(7),
  readEvidence:async()=>null,
  primaryCommentId:1001,
  env:{OPEN_WORKER_JOB_START_MS:'10000'},
  now:()=>clockMs,
  selectClaim:async()=>{
   selectCalls++;
   const nextId=1001+selectCalls;
   return {id:`pr-${nextId}-a-b`,commentId:nextId,claim:{pr:nextId}};
  },
  planBuild:async()=>({needs_lean:false,needs_ratchet:false}),
  executeClaim:async({commentId})=>{
   executed.push(commentId);
   clockMs+=8*60_000; // advances to 46m elapsed (14m remaining)
  },
  log:{log(){},warn(){}},
 });

 assert.equal(result.stopReason,'time-budget');
 assert.deepEqual(executed,[1002]);
 assert.equal(selectCalls,1,'does not even scan GitHub once < 15m remain');

 // Exact 15m boundary on Policy v6 (45m budget, 30m elapsed -> 15m remaining <= 15m reserve -> stops).
 const boundary=await drainOpenClaimBatch({
  github:{},
  problem:makeProblem(6),
  readEvidence:async()=>null,
  primaryCommentId:1001,
  jobStartMs:0,
  now:()=>30*60_000,
  selectClaim:async()=>assert.fail('must not select at <= 15m remaining'),
  executeClaim:async()=>assert.fail('must not execute'),
  log:{log(){},warn(){}},
 });
 assert.equal(boundary.stopReason,'time-budget');
});

test('per-claim rejections continue draining subsequent claims; temporary failures stop cleanly; fatal errors propagate',async()=>{
 const problem=makeProblem(7);
 let seq=1001;
 const perClaim=await drainOpenClaimBatch({
  github:{},
  problem,
  readEvidence:async()=>null,
  primaryCommentId:1001,
  jobStartMs:0,
  now:()=>60_000,
  selectClaim:async()=>{
   seq++;
   return seq<=1004?{id:`pr-${seq}-a-b`,commentId:seq,claim:{pr:seq}}:null;
  },
  planBuild:async()=>({needs_lean:false,needs_ratchet:false}),
  executeClaim:async({commentId})=>{
   if(commentId===1002)throw Error('Proof verifier rejected: Kernel con-leche rejected the proof');
  },
  log:{log(){},warn(){}},
 });
 assert.equal(perClaim.stopReason,'batch-limit');
 assert.deepEqual(perClaim.outcomes.map(o=>[o.commentId,o.status]),[
  [1002,'claim-error'],
  [1003,'completed'],
  [1004,'completed'],
 ]);

 // Temporary transport outage stops batch without throwing so already-settled claims stay green.
 const tempResult=await drainOpenClaimBatch({
  github:{},
  problem,
  readEvidence:async()=>null,
  primaryCommentId:1001,
  jobStartMs:0,
  now:()=>60_000,
  selectClaim:async()=>({id:'pr-2-a-b',commentId:1002,claim:{pr:2}}),
  planBuild:async()=>({needs_lean:false,needs_ratchet:false}),
  executeClaim:async()=>{throw Object.assign(Error('Pre-verification cache missed; retrying'),{code:'RESEARCH_NETWORK'});},
  log:{log(){},warn(){}},
 });
 assert.equal(tempResult.stopReason,'temporary-failure');
 assert.deepEqual(tempResult.outcomes.map(o=>[o.commentId,o.status]),[[1002,'temporary-error']]);

 // Fatal operator/config error propagates immediately.
 assert.equal(isFatalBatchError(Error('Wrong enrolled operator')),true);
 assert.equal(isFatalBatchError(Error('Proof verifier rejected: bad proof')),false);
 await assert.rejects(drainOpenClaimBatch({
  github:{},
  problem,
  readEvidence:async()=>null,
  primaryCommentId:1001,
  jobStartMs:0,
  now:()=>60_000,
  selectClaim:async()=>({id:'pr-2-a-b',commentId:1002,claim:{pr:2}}),
  planBuild:async()=>({needs_lean:false,needs_ratchet:false}),
  executeClaim:async()=>{throw Error('Wrong enrolled operator');},
  log:{log(){},warn(){}},
 }),/Wrong enrolled operator/);
});

test('active resumable claims with saved attestations drain without Docker while unattested formal resumes stop for Docker',async()=>{
 const problem=makeProblem(7);
 const items=[
  await makeQueuedClaim(problem,{index:1,preverified:true}),
  await makeQueuedClaim(problem,{index:2,preverified:false,note:false}), // formal, no preverify, but WILL have saved attestation!
  await makeQueuedClaim(problem,{index:3,preverified:false,note:false}), // formal, no preverify, NO saved attestation -> stops!
 ];
 const harness=buildQueueHarness(problem,items);
 harness.markCredited(items[0]);
 const scope={repository:problem.deployment.repository,chainId:problem.deployment.chainId,contract:problem.deployment.contract};
 harness.reports.set(items[1].candidate.id,{
  id:items[1].candidate.id,commentId:items[1].commentId,commentCreatedAt:items[1].candidate.createdAt,
  ...scope,pr:items[1].prNumber,head:items[1].claim.head,base:items[1].claim.base,claim:items[1].candidate.envelope,
  attestation:{evidence:{evidence_kind:'formal'}},status:'approved',transactions:{register:{hash:'0x'+hash('3')}},
 });
 harness.entries.push({
  id:items[1].candidate.id,...scope,commentId:items[1].commentId,status:'approved',needsResume:true,updatedAt:'2026-12-07T12:10:00Z',
 });

 const executed=[];
 const result=await drainOpenClaimBatch({
  github:harness.github,
  problem,
  readEvidence:harness.readEvidence,
  intake:{has:async()=>true,canRetry:async()=>false},
  primaryCommentId:items[0].commentId,
  jobStartMs:0,
  now:()=>60_000,
  planBuild:args=>selectedBuildPlan({...args,fetchPreverify:harness.fetchPreverify}),
  executeClaim:async({commentId})=>{
   executed.push(commentId);
   harness.markCredited(harness.byComment.get(commentId));
  },
  log:{log(){},warn(){}},
 });

 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(executed,[items[1].commentId]);
});

test('trigger classification distinguishes pinned comment/recovery runs from unpinned schedule sweeps and render-open-workflows emits open-batch-drain',t=>{
 assert.equal(isPinnedSelectionTrigger('schedule',{}),false);
 assert.equal(isPinnedSelectionTrigger('workflow_dispatch',{inputs:{}}),false);
 assert.equal(isPinnedSelectionTrigger('workflow_dispatch',{inputs:{comment_id:'42'}}),true);
 assert.equal(isPinnedSelectionTrigger('workflow_dispatch',{inputs:{recover_run:'999'}}),true);
 assert.equal(isPinnedSelectionTrigger('issue_comment',{comment:{id:77,body:'Open-Mathematics-Claim: ...'}}),true);

 assert.equal(pinnedTriggerCommentId('issue_comment',{comment:{id:77,body:'Open-Mathematics-Claim: abc'}}),77);
 assert.equal(pinnedTriggerCommentId('issue_comment',{comment:{id:88,body:'Open-Mathematics-Process: 77'}}),77);
 assert.equal(pinnedTriggerCommentId('issue_comment',{comment:{id:89,body:`Open-Mathematics-Retry: 77 0x${hash('a')}`}}),77);
 assert.equal(pinnedTriggerCommentId('workflow_dispatch',{inputs:{comment_id:'123'}}),123);
 assert.equal(pinnedTriggerCommentId('schedule',{}),null);

 for(const version of [6,7,8]){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'batch-drain-wf-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'.open-math'));
  fs.writeFileSync(path.join(dir,'.open-math/open.json'),JSON.stringify({
   schemaVersion:5,policy:{path:'.open-math/open-policy.json'},
   protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('6')},
  }));
  fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),JSON.stringify({version}));
  execFileSync(process.execPath,['scripts/render-open-workflows.mjs',dir,commit('6')],{cwd:ROOT,encoding:'utf8'});
  const research=fs.readFileSync(path.join(dir,'.github/workflows/research.yml'),'utf8');
  assert.match(research,/id: primary\n        if: steps\.claim\.outputs\.comment_id != ''\n        timeout-minutes: (75|90)\n        continue-on-error: true\n        run: node github\/open-worker\.mjs/);
  assert.match(research,/- name: Batch-drain pre-verified claims\n        if: \$\{\{ success\(\) && steps\.claim\.outputs\.handoff != 'true' && \(steps\.primary\.outcome == 'success' \|\| steps\.primary\.outcome == 'skipped' \|\| steps\.primary\.outputs\.settled_claim_failure == 'true'\) \}\}\n        run: node github\/open-batch-drain\.mjs\n        env:\n          PRIMARY_COMMENT_ID: \$\{\{ steps\.claim\.outputs\.comment_id \}\}/);
  assert.match(research,/- name: Fail if primary step hit an unhandled error\n        if: \$\{\{ !cancelled\(\) && steps\.primary\.outcome == 'failure' && steps\.primary\.outputs\.settled_claim_failure != 'true' \}\}\n        run: exit 1/);
  assert.match(research,/run: node github\/open-batch-drain\.mjs\n        env:\n(?:          [^\n]+\n)+          STUDIO_API_KEY: \$\{\{ secrets\.STUDIO_API_KEY \}\}/);
 }
});

test('executeOpenClaim forwards options cleanly and open-batch-drain CLI drains the queue without a primary claim',async t=>{
 const problem=makeProblem(6);
 await assert.rejects(executeOpenClaim({commentId:'',problem,env:{}}),/Selected signed claim comment ID required/);

 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'batch-drain-cli-'));
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 const protoDir=path.join(tmp,'protocol'),probDir=path.join(tmp,'problem');
 fs.mkdirSync(path.join(protoDir,'contracts'),{recursive:true});
 fs.copyFileSync(path.join(ROOT,'contracts/research_v5.py'),path.join(protoDir,'contracts/research_v5.py'));
 const git=(...args)=>execFileSync('git',args,{cwd:protoDir,encoding:'utf8',
  env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
 git('init','-q');git('add','contracts/research_v5.py');
 git('-c','user.name=t','-c','user.email=t@example.test','commit','-q','-m','pin');
 const pinSha=git('rev-parse','HEAD');

 const cliPolicy={
  version:5,problem:'verified-ethereum',repository:'Owner/problem',branch:'research',
  objective:'Verify Ethereum protocol components with bounded formal and documentary claims.',
  toolchain:'lean4:4.19.0',allowed_axioms:['propext','Quot.sound'],admission:'open',
  notes:'Research notes are reviewed arguments and carry no kernel proof status.',
 };
 fs.mkdirSync(path.join(probDir,'.open-math'),{recursive:true});
 const policyBytes=json(cliPolicy),policySha=digest(policyBytes);
 fs.writeFileSync(path.join(probDir,'.open-math/open-policy.json'),policyBytes);
 fs.writeFileSync(path.join(probDir,'.open-math/open.json'),json({
  schemaVersion:5,id:cliPolicy.problem,repository:cliPolicy.repository,
  branch:'research',configBranch:'main',
  protocol:{repository:'MuncleUscles/pnp.fun',commit:pinSha},
  policy:{path:'.open-math/open-policy.json',sha256:policySha},
 }));
 fs.writeFileSync(path.join(probDir,'.open-math/open-deployment.json'),json({
  ...problem.deployment,
  policyHash:policySha,
  codeHash:digest(fs.readFileSync(path.join(ROOT,'contracts/research_v5.py'))),
  appId:1,verifierAppId:2,
 }));
 const eventPath=path.join(tmp,'event.json');
 fs.writeFileSync(eventPath,'{}');

 // No primary claim no longer skips the drain: the CLI goes on to open its operator
 // clients, which this key-less environment refuses. Reaching that point proves the scan runs.
 const runCli=eventName=>{
  try{
   execFileSync(process.execPath,[path.join(ROOT,'github/open-batch-drain.mjs')],{
    cwd:ROOT,encoding:'utf8',stdio:'pipe',
    env:{
     PATH:process.env.PATH,
     OPEN_MATH_PROBLEM_DIR:probDir,
     OPEN_MATH_VERIFIER_DIR:protoDir,
     GITHUB_REF:'refs/heads/main',
     GITHUB_REPOSITORY:problem.deployment.repository,
     GITHUB_EVENT_NAME:eventName,
     GITHUB_EVENT_PATH:eventPath,
     PRIMARY_COMMENT_ID:'',
    },
   });
  }catch(error){return {stdout:String(error.stdout),stderr:String(error.stderr),status:error.status};}
  return {status:0};
 };
 const sweep=runCli('schedule');
 assert.equal(sweep.status,1);
 assert.match(sweep.stdout,/Primary FIFO scan selected no claim; checking the queue once more/);
 assert.match(sweep.stderr,/Wrong enrolled operator/);

 assert.equal(shouldRunBatchDrain({primaryCommentId:''}),false);
 assert.equal(shouldRunBatchDrain({primaryCommentId:'0'}),false);
 assert.equal(shouldRunBatchDrain({primaryCommentId:'101'}),true);
 for(const [eventName,payload] of [
  ['issue_comment',{action:'created',issue:{pull_request:{},number:1},comment:{id:77,body:'Open-Mathematics-Claim: ...'}}],
  ['workflow_dispatch',{inputs:{recover_run:'999'}}],
  ['workflow_dispatch',{inputs:{comment_id:'77'}}],
 ]){
  fs.writeFileSync(eventPath,JSON.stringify(payload));
  const pinned=runCli(eventName);
  assert.equal(pinned.status,1);
  assert.match(pinned.stdout,/No primary claim selected for this trigger; draining the queue/);
  assert.match(pinned.stderr,/Wrong enrolled operator/);
 }
});

test('drainOpenClaimBatch caches intake.has and skipped open-PR comments within one run without persisting across runs',async()=>{
 const problem=makeProblem(7);
 const items=[
  await makeQueuedClaim(problem,{index:1,preverified:true}), // primary (credited)
  await makeQueuedClaim(problem,{index:2,preverified:true}), // unfunded in run 1 -> funded in run 2
  await makeQueuedClaim(problem,{index:3,note:true}),        // unfunded in run 1
  await makeQueuedClaim(problem,{index:4,preverified:true}), // funded -> drained
  await makeQueuedClaim(problem,{index:5,note:true}),        // funded -> drained
  await makeQueuedClaim(problem,{index:6,preverified:true}), // funded -> drained
 ];
 const harness=buildQueueHarness(problem,items);
 harness.markCredited(items[0]);

 const funded=new Set([items[3].commentId,items[4].commentId,items[5].commentId]);
 const hasCalls=new Map(),prCalls=new Map();
 const origPr=harness.github.pr;
 harness.github.pr=async n=>{prCalls.set(n,(prCalls.get(n)||0)+1);return origPr(n);};
 const intake={
  has:async candidate=>{
   hasCalls.set(candidate.commentId,(hasCalls.get(candidate.commentId)||0)+1);
   return funded.has(candidate.commentId);
  },
  canRetry:async()=>false,
 };
 const executed=[];
 const run1=await drainOpenClaimBatch({
  github:harness.github,
  problem,
  readEvidence:harness.readEvidence,
  intake,
  primaryCommentId:items[0].commentId,
  jobStartMs:0,
  now:()=>60_000,
  planBuild:args=>selectedBuildPlan({...args,fetchPreverify:harness.fetchPreverify}),
  executeClaim:async({commentId,candidate,intake:batchIntake})=>{
   // Reusing batchIntake inside executeClaim avoids a duplicate intake.has query for the selected claim.
   assert.equal(await batchIntake.has(candidate),true);
   executed.push(commentId);
   harness.markCredited(harness.byComment.get(commentId));
  },
  log:{log(){},warn(){}},
 });
 assert.equal(run1.stopReason,'batch-limit');
 assert.deepEqual(executed,[items[3].commentId,items[4].commentId,items[5].commentId]);
 // Unfunded claims (#2 and #3) and selected claims (#4, #5, #6) were each queried at most once in run 1.
 assert.equal(hasCalls.get(items[1].commentId),1);
 assert.equal(hasCalls.get(items[2].commentId),1);
 assert.equal(hasCalls.get(items[3].commentId),1);
 assert.equal(hasCalls.get(items[4].commentId),1);
 assert.equal(hasCalls.get(items[5].commentId),1);
 assert.equal(prCalls.get(items[1].prNumber),1);
 assert.equal(prCalls.get(items[2].prNumber),1);

 // A fresh run has no stale negative cache: once #2 is funded, run 2 detects and drains it immediately.
 funded.add(items[1].commentId);
 const run2Executed=[];
 const run2=await drainOpenClaimBatch({
  github:harness.github,
  problem,
  readEvidence:harness.readEvidence,
  intake,
  primaryCommentId:items[5].commentId,
  jobStartMs:0,
  now:()=>60_000,
  planBuild:args=>selectedBuildPlan({...args,fetchPreverify:harness.fetchPreverify}),
  executeClaim:async({commentId})=>{
   run2Executed.push(commentId);
   harness.markCredited(harness.byComment.get(commentId));
  },
  log:{log(){},warn(){}},
 });
 assert.equal(run2.stopReason,'queue-empty');
 assert.deepEqual(run2Executed,[items[1].commentId]);
 assert.equal(hasCalls.get(items[1].commentId),2);
});


test('selection under the lock never waits for a wallet submission, while the gate still polls',async()=>{
 const problem=makeProblem(7);
 const item=await makeQueuedClaim(problem,{index:1,note:true});
 const harness=buildQueueHarness(problem,[item]);
 const event={action:'created',issue:{pull_request:{},number:item.prNumber},comment:{id:item.commentId,body:item.comment.body,user:{id:AUTHOR}}};
 for(const [pollIntake,expectedWaits] of [[true,4],[false,0]]){
  let waits=0,asked=0;
  const selected=await selectOpenClaim({github:harness.github,problem,eventName:'issue_comment',event,readEvidence:harness.readEvidence,
   intake:{has:async()=>{asked++;return false;},canRetry:async()=>false},wait:async()=>{waits++;},pollIntake});
  assert.equal(selected,null);
  assert.equal(waits,expectedWaits);
  assert.equal(asked,expectedWaits+1);
 }
});

test('a repeated queue scan skips saved claims it already found unselectable, only when asked to remember them',async()=>{
 const problem=makeProblem(7);
 const item=await makeQueuedClaim(problem,{index:1,preverified:true});
 const scope={repository:problem.deployment.repository,chainId:problem.deployment.chainId,contract:problem.deployment.contract};
 // A saved claim whose original comment is gone and that has no report to recover from.
 const stale={id:'pr-99-'+'a'.repeat(12)+'-'+'b'.repeat(12),...scope,commentId:7777,status:'verifying',needsResume:true,updatedAt:'2026-12-01T00:00:00Z'};
 const harness=buildQueueHarness(problem,[item],{initialEntries:[stale]});
 let lookups=0;
 const request=harness.github.request;
 harness.github.request=async url=>{if(url==='/issues/comments/7777')lookups++;return request(url);};
 const scan=extra=>selectOpenClaim({github:harness.github,problem,eventName:'schedule',event:{},readEvidence:harness.readEvidence,
  intake:{has:async()=>true,canRetry:async()=>false},...extra});
 assert.equal((await scan()).commentId,item.commentId);
 assert.equal((await scan()).commentId,item.commentId);
 assert.equal(lookups,2,'without a memory every scan re-reads the stale claim');
 const skipResumableIds=new Set();
 assert.equal((await scan({skipResumableIds})).commentId,item.commentId);
 assert.deepEqual([...skipResumableIds],[stale.id]);
 assert.equal((await scan({skipResumableIds})).commentId,item.commentId);
 assert.equal(lookups,3,'the remembered claim is not read again');
});

// ---------------------------------------------------------------- pre-verification pending

const PREVERIFY_T0=Date.parse('2026-12-07T12:00:00Z');
const waitingClaim=(commentId,minutes)=>({id:`pr-${commentId}-a-b`,commentId,createdAt:new Date(PREVERIFY_T0+minutes*60_000).toISOString(),claim:{pr:commentId}});

// Queue order is selection order; ids in `docker` need Docker, ids in `pending` have a run in flight.
function preverifyDrainHarness({queue,docker=[],pending=[]}){
 const state={docker:new Set(docker),pending:new Set(pending)};
 const calls={executed:[],order:[],selectExcludes:[]};
 const options={
  github:{},problem:makeProblem(8),readEvidence:async()=>null,primaryCommentId:'',jobStartMs:0,now:()=>60_000,
  budgetMs:60*60_000,
  selectClaim:async({excludeCommentIds})=>{
   calls.selectExcludes.push([...excludeCommentIds].sort((a,b)=>a-b));
   return queue.find(item=>!excludeCommentIds.has(item.commentId))??null;
  },
  planBuild:async({selected})=>{calls.order.push(`plan:${selected.commentId}`);return state.docker.has(selected.commentId)?{needs_lean:true}:{needs_lean:false};},
  preverifyPending:async selected=>{calls.order.push(`pending:${selected.commentId}`);return state.pending.has(selected.commentId);},
  executeClaim:async({commentId})=>{calls.executed.push(commentId);},
  log:{log(){},warn(){}},
 };
 return {options,state,calls};
}

test('a Docker claim with a pre-verification run in flight is skipped, not a stop; an earlier-signed ready claim still runs and later-signed claims stay behind it',async()=>{
 const pendingClaim=waitingClaim(100,5),earlier=waitingClaim(101,0),later=waitingClaim(102,9),latest=waitingClaim(103,10);
 const h=preverifyDrainHarness({queue:[pendingClaim,earlier,later,latest],docker:[100],pending:[100]});
 const result=await drainOpenClaimBatch(h.options);
 assert.deepEqual(h.calls.executed,[101]);
 assert.equal(result.stopReason,'preverify-pending');
 assert.deepEqual(result.outcomes.map(o=>[o.commentId,o.status]),[[101,'completed']]);
 assert.deepEqual(result.processedIds,[101]);
 assert.ok(!h.calls.order.includes('plan:102'),'a later-signed claim is not even planned behind a waiting claim');
});

test('when only waiting claims remain the drain ends with preverify-pending and executes nothing',async()=>{
 const h=preverifyDrainHarness({queue:[waitingClaim(100,0),waitingClaim(101,1)],docker:[100],pending:[100]});
 const result=await drainOpenClaimBatch(h.options);
 assert.equal(result.stopReason,'preverify-pending');
 assert.deepEqual(h.calls.executed,[]);
 assert.deepEqual(result.outcomes,[]);
 assert.deepEqual(result.processedIds,[]);
});

test('a Docker claim that is not pending still stops with needs-docker', async()=>{
 const h=preverifyDrainHarness({queue:[waitingClaim(100,0),waitingClaim(101,1)],docker:[100],pending:[]});
 const result=await drainOpenClaimBatch(h.options);
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(h.calls.executed,[]);
 // A pending claim elsewhere in the queue does not turn a later needs-docker stop into a skip.
 const mixed=preverifyDrainHarness({queue:[waitingClaim(100,0),waitingClaim(101,1)],docker:[100,101],pending:[101]});
 assert.equal((await drainOpenClaimBatch(mixed.options)).stopReason,'needs-docker');
});

test('without a preverifyPending callback a Docker claim stops the drain as before',async()=>{
 const h=preverifyDrainHarness({queue:[waitingClaim(100,0)],docker:[100],pending:[100]});
 const {preverifyPending,...options}=h.options;
 assert.equal((await drainOpenClaimBatch(options)).stopReason,'needs-docker');
});

test('the run list is read before the plan for each claim the batch drain judges',async()=>{
 const h=preverifyDrainHarness({queue:[waitingClaim(100,5),waitingClaim(101,0)],docker:[100],pending:[100]});
 await drainOpenClaimBatch(h.options);
 assert.deepEqual(h.calls.order,['pending:100','plan:100','pending:101','plan:101']);
});

test('a claim that is not pending and has a no-Docker plan runs without a Lean build',async()=>{
 const h=preverifyDrainHarness({queue:[waitingClaim(100,0)],docker:[],pending:[]});
 const result=await drainOpenClaimBatch(h.options);
 assert.deepEqual(h.calls.executed,[100]);
 assert.equal(result.stopReason,'queue-empty');
 assert.deepEqual(h.calls.order,['pending:100','plan:100']);
});

test('waiting claims are excluded from later selections in the same drain',async()=>{
 const h=preverifyDrainHarness({queue:[waitingClaim(100,5),waitingClaim(101,0)],docker:[100],pending:[100]});
 await drainOpenClaimBatch(h.options);
 assert.deepEqual(h.calls.selectExcludes[0],[]);
 assert.ok(h.calls.selectExcludes.slice(1).every(excluded=>excluded.includes(100)));
});

test('the batch limit still ends the drain after executed claims when a pending claim waits',async()=>{
 const queue=[waitingClaim(100,50),...Array.from({length:6},(_,i)=>waitingClaim(101+i,i))];
 const h=preverifyDrainHarness({queue,docker:[100],pending:[100]});
 const result=await drainOpenClaimBatch({...h.options,maxBatchClaims:3});
 assert.equal(h.calls.executed.length,3);
 assert.equal(result.stopReason,'batch-limit');
});

test('a selection that returns an id already waiting stops with already-processed instead of spinning',async()=>{
 const h=preverifyDrainHarness({queue:[waitingClaim(100,0)],docker:[100],pending:[100]});
 let selections=0;
 const result=await drainOpenClaimBatch({...h.options,selectClaim:async()=>{selections++;return waitingClaim(100,0);}});
 assert.equal(result.stopReason,'already-processed');
 assert.equal(selections,2);
 assert.deepEqual(h.calls.executed,[]);
});

test('a release-only claim runs even when signed after a waiting pending claim; an abandon-only recovery claim does not',async()=>{
 const pendingClaim=waitingClaim(100,0);
 const release={...waitingClaim(101,9),recoveryOnly:true};
 const h=preverifyDrainHarness({queue:[pendingClaim,release],docker:[100],pending:[100]});
 const result=await drainOpenClaimBatch(h.options);
 assert.deepEqual(h.calls.executed,[101]);
 assert.equal(result.stopReason,'preverify-pending');
 const abandon={...waitingClaim(101,9),recoveryOnly:true,abandonOnly:true};
 const g=preverifyDrainHarness({queue:[pendingClaim,abandon],docker:[100],pending:[100]});
 const second=await drainOpenClaimBatch(g.options);
 assert.deepEqual(g.calls.executed,[]);
 assert.equal(second.stopReason,'preverify-pending');
});

test('an unreadable run list (null) behaves like not pending in the batch drain',async()=>{
 const h=preverifyDrainHarness({queue:[waitingClaim(100,0)],docker:[100]});
 const result=await drainOpenClaimBatch({...h.options,preverifyPending:async()=>null});
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(h.calls.executed,[]);
});

for(const pipeline of [false,true])test('pending registration yields to two fresh claims for three jobs, pipeline '+pipeline,async()=>{
 const problem=makeProblem(8),items=[];
 const waiting=await makeQueuedClaim(problem,{index:1,note:true}),scope={repository:problem.deployment.repository,
  chainId:problem.deployment.chainId,contract:problem.deployment.contract};
 const stamp=new Date().toISOString();
 items.push(waiting);
 for(let index=2;index<=7;index++)items.push(await makeQueuedClaim(problem,{index,note:true}));
 const h=buildQueueHarness(problem,items);
 const available=new Set([waiting.commentId]);
 h.entries.push({...scope,id:waiting.candidate.id,commentId:waiting.commentId,needsResume:true,
  status:'registration-pending',updatedAt:stamp,registrationPendingSince:stamp});
 h.reports.set(waiting.candidate.id,{...scope,id:waiting.candidate.id,pr:waiting.prNumber,head:waiting.claim.head,base:waiting.claim.base,
  commentId:waiting.commentId,commentCreatedAt:waiting.candidate.createdAt,claim:waiting.candidate.envelope,
  status:'registration-pending',transactions:{register:{hash:'0x'+hash('1')}},registrationPendingSince:stamp});
 for(let job=0;job<3;job++){
  const fresh=[];
  for(const index of [2+job*2,3+job*2]){
   const item=items[index-1];
   available.add(item.commentId);fresh.push(item.commentId);
  }
  const opts={github:h.github,problem,readEvidence:h.readEvidence,intake:{has:async item=>available.has(item.commentId),canRetry:async()=>false}};
  const primary=await selectOpenClaim({...opts,eventName:'schedule'});
  assert.equal(primary.commentId,fresh[0]);
  h.markCredited(h.byComment.get(primary.commentId));
  const attempts=[];
  const result=await (pipeline?drainOpenClaimPipeline:drainOpenClaimBatch)({...opts,primaryCommentId:primary.commentId,
   jobStartMs:1,now:()=>1,maxDepth:1,maxClaims:5,planBuild:async()=>({needs_lean:false}),longRun:false,
   executeClaim:async({commentId})=>{
    attempts.push(commentId);
    if(commentId===waiting.commentId)return {deferred:true};
    h.markCredited(h.byComment.get(commentId));
   },log:{log(){},warn(){}}});
  assert.deepEqual(attempts,[fresh[1],waiting.commentId]);
  assert.deepEqual(result.outcomes.map(o=>o.status),['completed','deferred']);
  assert.equal(result.stopReason,'queue-empty');
 }
});

// A signed queue using the real selector, plan and conflict keys. Record only the
// requests between executor calls, so moving a request is distinguishable from adding one.
async function readAheadQueue(readAhead,{arrives=false,change,failFirst=false,elapsed=1000,skip}={}){
 const problem=makeProblem(8),items=await Promise.all([1,2].map(index=>makeQueuedClaim(problem,{index,preverified:true})));
 const [first,second]=items,scope=problem.deployment,trace=[],logs=[],signed=new Map(),reports=new Map();
 let phase='initial',clock=1_000_000,windows=[],visible=!arrives,deleted=false;
 for(const item of items)item.pr.user.id=item.comment.user.id=item.index;
 if(skip==='draft')second.pr.draft=true;
 const active=()=>items.filter(item=>item===first||visible);
 const record=event=>trace.push([phase,event]);
 const github={repository:scope.repository,token:true,
  graphql:async()=>{
   record('list');
   return {repository:{pullRequests:{pageInfo:{},nodes:active().map(({pr,comment})=>({
    number:pr.number,state:'OPEN',isDraft:pr.draft,createdAt:pr.created_at,baseRefName:pr.base.ref,headRefOid:pr.head.sha,
    comments:{pageInfo:{hasNextPage:false},nodes:deleted&&pr.number===second.prNumber?[]:[
     {databaseId:comment.id,body:comment.body,createdAt:comment.created_at,updatedAt:comment.updated_at,author:{databaseId:pr.user.id}}]},
   }))}}};
  },
  pr:n=>github.request('/pulls/'+n),branchHead:async()=> (await github.request('/git/ref/heads/research')).object.sha,
  request:async path=>{
   if(path.startsWith('/git/ref/')){record('ref');return {object:{type:'commit',sha:commit('9')}};}
   const item=items.find(i=>path==='/pulls/'+i.prNumber);
   if(item){record('pr'+item.index);return structuredClone(item.pr);}
   if(path==='/contents/index.json?ref=evidence'){record('index');return {entries:structuredClone(windows)};}
   const report=items.find(i=>path===`/contents/reports/${i.candidate.id}.json?ref=evidence`);
   if(report){record('report'+report.index);return structuredClone(reports.get(report.index)??null);}
   const artifact=items.find(i=>path==='/actions/artifacts?name='+i.candidate.id);
   if(artifact){record('artifact'+artifact.index);return {ok:true,attestation:{evidence:{github_author_id:artifact.index}}};}
   throw Error('Unexpected request '+path);
  },
 };
 const readEvidence=file=>github.request(`/contents/${file}?ref=evidence`);
 const fetchPreverify=async({github,candidate})=>{
  if(!signed.has(candidate.id))signed.set(candidate.id,await github.request('/actions/artifacts?name='+candidate.id));
  return signed.get(candidate.id);
 };
 const result=await drainOpenClaimPipeline({github,problem,readEvidence,readAhead,maxClaims:2,strictBranch:async()=>false,
  intake:{has:async item=>item.commentId!==second.commentId||skip!=='unfunded'},
  jobStartMs:clock,now:()=>clock,wait:async ms=>{clock+=ms;},
  log:{log:s=>logs.push(s),warn:s=>logs.push(s)},
  planBuild:args=>selectedBuildPlan({...args,fetchPreverify}),claimKeys:args=>pipelineCandidateKeys({...args,fetchPreverify}),
  executeClaim:async({commentId})=>{
   const item=items.find(i=>i.commentId===commentId);
   if(reports.has(item.index)){windows=windows.filter(w=>w.id!==item.candidate.id);return;}
   if(item===second){
    phase='second';
    if(change==='deleted at entry')deleted=true;
    if(change==='moved at entry')second.pr.head.sha=commit('a');
    // The executor's live state at entry can differ from both scans.
    if(deleted||item.pr.head.sha!==item.claim.head)throw Error('Claim changed before registration');
    return;
   }
   phase='step';
   await new Promise(resolve=>setImmediate(resolve));
   clock+=elapsed;visible=true;
   if(change==='deleted')deleted=true;
   if(change==='moved')second.pr.head.sha=commit('a');
   phase='gap';
   if(failFirst)throw Error('Claim failure');
   const entry={id:item.candidate.id,commentId,repository:scope.repository,chainId:scope.chainId,contract:scope.contract,status:'provisional',
    needsResume:true,updatedAt:new Date(clock).toISOString()};
   windows.push(entry);
   reports.set(item.index,{...entry,claim:{claim:item.claim},record:{deadline:Math.floor(clock/1000)+300},
    attestation:{evidence:{github_author_id:item.index}}});
   return {windowDeferred:true};
  }});
 const events=phase=>trace.filter(([when])=>when===phase).map(([,event])=>event);
 return {result,logs,initial:events('initial'),step:events('step'),gap:events('gap'),tail:events('second')};
}

test('two signed claims use one index per turn and move the listing and candidate reads out of the gap',async()=>{
 const off=await readAheadQueue(false),on=await readAheadQueue(true);
 assert.deepEqual(on.result,off.result);
 assert.deepEqual(off.initial,['index','ref','list','pr1','report1','ref','artifact1']);
 assert.deepEqual(off.step,[]);
 assert.deepEqual(off.gap,['index','report1','ref','list','pr2','report2','ref','artifact2']);
 assert.deepEqual(off.tail,Array(8).fill('index'));
 assert.deepEqual(on.tail,off.tail);
 assert.deepEqual(on.initial,off.initial);
 assert.deepEqual(on.gap,['index','report1','ref','ref']);
 assert.equal(on.step.filter(s=>s==='list').length,1);
 assert.equal(on.logs.filter(s=>s==='Pipeline: used read-ahead.').length,1);
});

test('a failed step discards a prepared listing and all candidate reads',async()=>{
 const run=await readAheadQueue(true,{failFirst:true});
 assert.equal(run.result.outcomes[0].status,'claim-error');
 assert.ok(run.step.includes('list'));
 assert.ok(run.gap.includes('list')&&run.gap.includes('pr2'));
 assert.ok(!run.logs.includes('Pipeline: used read-ahead.'));
});

test('a five-minute step rereads its expired listing and candidate',async()=>{
 const run=await readAheadQueue(true,{elapsed:300_000});
 assert.ok(run.step.includes('list'));
 assert.ok(run.gap.includes('list')&&run.gap.includes('pr2'));
});

test('a comment posted during the step is picked up exactly one scan later',async()=>{
 const off=await readAheadQueue(false,{arrives:true}),on=await readAheadQueue(true,{arrives:true});
 assert.deepEqual(on.result,off.result);
 assert.deepEqual(off.gap.slice(0,4),['index','report1','ref','list']);
 assert.deepEqual(on.gap.slice(0,5),['index','report1','ref','index','list']);
 assert.equal(on.gap.filter(r=>r==='pr2').length,off.gap.filter(r=>r==='pr2').length);
});

for(const change of ['deleted','moved'])test('a '+change+' claim seen during read-ahead cannot start a registration',async()=>{
 const off=await readAheadQueue(false,{change}),on=await readAheadQueue(true,{change});
 assert.equal(off.result.outcomes.some(o=>o.commentId===1002),false);
 assert.deepEqual(on.result.outcomes.filter(o=>o.commentId===1002).map(o=>o.status),['claim-error']);
});

for(const skip of ['draft','unfunded'])test('both scans skip a '+skip+' signed claim',async()=>{
 const off=await readAheadQueue(false,{skip}),on=await readAheadQueue(true,{skip});
 assert.deepEqual(on.result,off.result);
 assert.deepEqual(on.result.processedIds,[1001]);
 assert.equal(on.result.stopReason,'queue-empty');
});

for(const change of ['deleted at entry','moved at entry'])test('both starts reject a claim '+change+' after the authoritative scan',async()=>{
 const off=await readAheadQueue(false,{change}),on=await readAheadQueue(true,{change});
 assert.deepEqual(on.result,off.result);
 assert.deepEqual(on.result.outcomes.filter(o=>o.commentId===1002).map(o=>o.status),['claim-error']);
});
