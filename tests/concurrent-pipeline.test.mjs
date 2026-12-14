import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {createPipelineWriter,pipelineConcurrency} from '../github/open-pipeline-writer.mjs';
import {drainOpenClaimPipeline,drainClaimExecutor,pipelineCandidateKeys,pipelineConflict} from '../github/open-batch-drain.mjs';
import {runOpenV6Decision,preverifiedOrRun,prepareWalletWork} from '../github/open-worker.mjs';
import {recoverExecutorOperation} from '../github/research-recovery.mjs';
import {journaledTransaction} from '../github/journaled-transaction.mjs';
import {abi} from 'genlayer-js';
import {digest} from '../src/security.mjs';

const scope={repository:'org/track',chainId:61999,contract:'0x'+'b'.repeat(40)};
const problem={policyHash:'f'.repeat(64),deployment:{...scope,protocolVersion:6,branch:'research'}};
const wallet=n=>'0x'+n.toString(16).padStart(40,'0');
function setup(count,{slots=8,strict=false}={}){
 let clock=0,active=0,peak=0,settling=0;
 const index={entries:[]},reports=new Map(),events=[],errors=[],log=[],seen=new Set(),writers=new Set();
 const claims=Array.from({length:count},(_,i)=>({id:'c'+(i+1),commentId:i+1,createdAt:new Date(1000+i).toISOString(),
  claim:{pr:i+1,policy:problem.policyHash,wallet:wallet(i+1),submission_path:'research/submissions/work-'+(i+1)+'.json'}}));
 const proof=claims.map(({commentId:id})=>({evidence_kind:'formal',github_author_id:id,statement_hash:digest('s'+id),
  artifact_path:'research/artifacts/work-'+id+'.json',submission:{dependencies:[]}}));
 function publish(item,deadline=300){
  const {id,commentId,claim}=item;
  const entry={...scope,id,commentId,pr:claim.pr,status:'provisional',updatedAt:new Date(clock).toISOString(),needsResume:true};
  index.entries.unshift(entry);
  reports.set('reports/'+id+'.json',{...entry,record:{deadline},attestation:{evidence:proof[commentId-1]},claim:{claim}});
 }
 const options={problem,github:{pr:async n=>({user:{id:proof[n-1].github_author_id}})},strictBranch:async()=>strict,
  env:{OPEN_WORKER_CONCURRENCY:String(slots)},maxClaims:count,budgetMs:3600_000,jobStartMs:0,now:()=>clock,wait:async ms=>{clock+=ms;},
  readEvidence:async file=>file==='index.json'?structuredClone(index):structuredClone(reports.get(file)??null),
  selectClaim:async({excludeCommentIds})=>claims.find(c=>!seen.has(c.id)&&!excludeCommentIds.has(c.commentId))??null,
  planBuild:async()=>({needs_lean:false}),
  claimKeys:args=>pipelineCandidateKeys({...args,fetchPreverify:async({candidate})=>({ok:true,
   attestation:{evidence:proof[candidate.commentId-1]}})}),
  executeClaim:async({candidate,commentId,writer,parallelStart})=>{
   const item=claims[commentId-1];
   if(writer)writers.add(writer);
   if(candidate){
    events.push('start '+commentId);
    active++;peak=Math.max(active,peak);
    if(parallelStart)assert.equal(parallelStart.proof,digest(proof[commentId-1]));
    try{
     await tick();
     publish(item);
     await tick();
     return {id:item.id,commentId,windowDeferred:true};
    }finally{active--;}
   }
   settling++;assert.equal(settling,1);
   events.push('merge '+commentId);
   index.entries=index.entries.filter(e=>e.commentId!==commentId);
   seen.add(item.id);await tick();settling--;
   return {id:item.id,commentId,status:'credited'};
  },log:{log:l=>log.push(l),warn:e=>errors.push(e)}};
 return {index,reports,events,errors,log,claims,proof,options,seen,writers,publish,
  peak:()=>peak,advance:ms=>clock+=ms,run:extra=>drainOpenClaimPipeline({...options,...extra})};
}

for(const slots of [1,2,4,8])test('concurrency '+slots+' processes 16 independent claims, one settlement per claim',async()=>{
 const q=setup(16,{slots});
 const r=await q.run();
 assert.equal(q.peak(),slots);
 assert.equal(q.writers.size,slots===1?0:1);
 assert.deepEqual(q.errors,[]);
 assert.equal(q.seen.size,16);
 assert.equal(r.processedIds.length,16);
 assert.equal(r.outcomes.length,32);
 assert.equal(q.index.entries.length,0);
});
test('strict branch and malformed settings keep the ordinary single writer',async()=>{
 for(const bad of [undefined,0,-1,'2.5','2x',9,100])assert.equal(pipelineConcurrency({OPEN_WORKER_CONCURRENCY:bad}),1);
 const q=setup(4,{strict:true});
 await q.run();assert.equal(q.peak(),1);assert.equal(q.writers.size,0);
 assert.deepEqual(q.events.slice(0,4),['start 1','merge 1','start 2','merge 2']);
});

for(const conflict of ['wallet','author','statement','bundle','dependency','artifact','ratchet','pr'])
 test('holds '+conflict+' through publication and settlement while allowing unrelated starts',async()=>{
  const q=setup(3);
  const [a,b]=q.proof;
  if(conflict==='wallet')q.claims[1].claim.wallet=q.claims[0].claim.wallet;
  if(conflict==='author')b.github_author_id=a.github_author_id;
  if(conflict==='statement')b.statement_hash=a.statement_hash;
  if(conflict==='bundle')a.bundle_hash=b.bundle_hash='same';
  if(conflict==='dependency')b.submission.dependencies=[{id:'c1'}];
  if(conflict==='artifact')b.artifact_path=a.artifact_path;
  if(conflict==='ratchet')a.ratchet=b.ratchet={id:'a'};
  if(conflict==='pr')q.claims[1].claim.pr=1;
  await q.run();
  assert.deepEqual(q.errors,[]);
  assert.deepEqual(q.events.slice(0,2),['start 1','start 3']);
  assert.ok(q.events.indexOf('start 2')>q.events.indexOf('merge 1'));
  assert.equal(q.seen.size,3);
 });

test('a later independent review may settle while the first is still waiting for its receipt',async()=>{
 const q=setup(2);
 let release;
 const slower=new Promise(resolve=>{release=resolve;});
 const result=await q.run({executeClaim:async args=>{
  if(args.candidate&&args.commentId===1)await slower;
  const r=await q.options.executeClaim(args);
  if(args.candidate&&args.commentId===2)q.advance(302000);
  if(!args.candidate&&args.commentId===2)release();
  return r;
 }});
 assert.deepEqual(q.events,['start 2','merge 2','start 1','merge 1']);
 assert.equal(result.outcomes.length,4);
});

test('a rejected task stops intake and joins all outstanding work before returning',async()=>{
 const q=setup(3);
 let drained=false;
 await assert.rejects(q.run({executeClaim:async args=>{
  if(args.commentId===1){await tick();throw Object.assign(Error('operator mismatch'),{fatal:true});}
  const out=await q.options.executeClaim(args);drained=true;return out;
 }}),/operator mismatch/);
 assert.equal(drained,true);assert.equal(q.writers.size,1);
});
test('a missing durable window after a parallel start forces recovery',async()=>{
 const q=setup(1);
 const r=await q.run({executeClaim:async()=>({id:'c1',commentId:1,windowDeferred:true})});
 assert.equal(r.stopReason,'concurrent-recovery');
 assert.equal(q.errors.length,1);
});

test('a changed proof cannot fall back to Docker or authorize a concurrent review',async()=>{
 const q=setup(1);
 for(const changed of [null,{ok:false},{ok:true,attestation:{evidence:q.proof[0]}}]){
  await assert.rejects(preverifiedOrRun({candidate:q.claims[0],expectedProof:'e'.repeat(64),
   fetchPreverify:async()=>changed,run:()=>assert.fail()}),/proof changed/);
 }
});
test('start-only review leaves even an already due window for serialized settlement',async()=>{
 const record={status:'provisional',deadline:30,round:0};
 const r=await runOpenV6Decision({recordState:async()=>record,report:{},startOnly:true,deferWindow:true,
  now:()=>50000,tx:async()=>{},waitWindow:()=>assert.fail(),mergeAccepted:()=>assert.fail()});
 assert.equal(r.windowDeferred,true);
});
test('the executor forwards the private reservation but never trusts the discovered candidate',async()=>{
 const writer=createPipelineWriter(),parallelStart={id:'c1'};
 await drainClaimExecutor({pipeline:true,problem},args=>{
  assert.equal(args.writer,writer);assert.equal(args.parallelStart,parallelStart);assert.equal(args.candidate,undefined);
 })({writer,parallelStart,candidate:{spoof:true}});
});
test('conflicts compare normalized wallet addresses',()=>{
 const keys={id:'c1',known:true,author:1,wallet:'abc',paths:[],dependencies:[],ratchet:null};
 assert.match(pipelineConflict({...keys,id:'c2',author:2},[keys]),/wallet/);
});

for(const failure of ['wallet checkpoint','lost broadcast reply','saved hash'])
 test('a transient failure after '+failure+' resumes the exact journal without replaying the reservation',async t=>{
  t.mock.method(console,'warn',()=>{});
  const q=setup(1,{slots:2}),item=q.claims[0],file='reports/'+item.id+'.json';
  const mode=[],writes=[],history=[],pauses=[],writers=new Set();
  const address=scope.contract,sender=wallet(99),hash='0x'+'8'.repeat(64),method='register',args=['{"id":"c1"}'];
  const calldata=Buffer.from(abi.calldata.encode({method,args}));
  const receipt={hash,from_address:sender,to_address:address,statusName:'FINALIZED',result:6,result_name:'MAJORITY_AGREE',
   leader_only:false,data:{calldata:{raw:[...calldata]}},consensus_data:{leader_receipt:[{execution_result:'SUCCESS'}]}};
  const client={account:{address:sender},readOperatorHistory:async()=>history,getTransaction:async()=>receipt,
   async writeContractWithIntent(call,before){
    await before({nonce:7});
    writes.push(call.functionName);
    history.push({...receipt,type:2,data:{calldata:calldata.toString('base64')}});
    if(failure==='lost broadcast reply')throw new TypeError('fetch failed');
    return hash;
   }};
  let fault=true;
  const execute=drainClaimExecutor({pipeline:true,problem},async({writer,parallelStart})=>{
   writers.add(writer);mode.push(parallelStart?'parallel':'serial');
   const saved=await q.options.readEvidence(file);
   if(saved&&parallelStart)throw Error('Concurrent claim reservation changed');
   const report=saved??{...scope,id:item.id,commentId:item.commentId,status:'verifying',transactions:{}};
   const save=()=>writer.evidence(async()=>{
    q.reports.set(file,structuredClone(report));
    q.index.entries=[{...scope,id:item.id,commentId:item.commentId,status:report.status,needsResume:true}];
    if(fault&&failure==='saved hash'&&report.transactions.register?.hash){
     fault=false;throw new TypeError('fetch failed');
    }
   });
   await prepareWalletWork({intake:{contract:wallet(98),has:async()=>true},candidate:item,report,newReport:!saved,save,
    verifyLedger:async()=>{if(fault&&failure==='wallet checkpoint'){fault=false;throw new TypeError('fetch failed');}}});
   await journaledTransaction({writer,client,address,sender,method,args,stage:'register',transactions:report.transactions,save});
   q.seen.add(item.id);
   return {id:item.id,commentId:item.commentId,status:'submitted'};
  });
  await recoverExecutorOperation(()=>q.run({executeClaim:execute}),{batch:true,env:{},wait:async ms=>pauses.push(ms)});
  assert.deepEqual(mode,['parallel','serial']);
  assert.equal(writers.size,2);
  assert.deepEqual(pauses,[15000]);
  assert.deepEqual(writes,['register']);
  assert.equal(q.reports.get(file).transactions.register.receipt?.hash,hash);
 });

test('a completed merge attempt keeps its keys without disabling discovery behind another author',async()=>{
 const q=setup(19,{slots:2});
 for(let i=2;i<17;i++)q.proof[i].github_author_id=2;
 q.proof[17].github_author_id=1; // still conflicts with the earlier provisional
 q.publish(q.claims[0],1);
 q.publish(q.claims[1],300);
 q.advance(5000);
 const attempts=[];
 await q.run({maxClaims:1,budgetMs:120*60_000,idleMs:0,executeClaim:async args=>{
  attempts.push([args.candidate?'start':'merge',args.commentId,q.options.now()]);
  if(args.commentId===1)return {id:'c1',commentId:1,status:'provisional',deferred:true};
  return q.options.executeClaim(args);
 }});
 assert.deepEqual(attempts.slice(0,2),[['merge',1,5000],['start',19,5000]]);
});

test('one live review can overlap a start after fifteen conflicts on its author',async()=>{
 const q=setup(17,{slots:2});
 for(let i=1;i<16;i++)q.proof[i].github_author_id=1;
 // An ordinary start yields to the next tick. Discovery must reach 17
 // before the first review publishes a window.
 await q.run({maxClaims:2,budgetMs:120*60_000,idleMs:0});
 assert.deepEqual(q.events.slice(0,2),['start 1','start 17']);
 assert.equal(q.peak(),2);
 assert.equal(q.writers.size,1);
});
