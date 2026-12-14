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
test('eight parked windows leave all eight execution slots available after restart',async()=>{
 const q=setup(17);
 for(const item of q.claims.slice(0,8))q.publish(item);
 await q.run();
 assert.equal(q.peak(),8);
 assert.deepEqual(q.events.slice(0,8),Array.from({length:8},(_,i)=>'start '+(9+i)));
 assert.match(q.events[8],/^merge /);
 assert.equal(q.seen.size,17);
 assert.deepEqual(q.errors,[]);
});
test('two active slots keep refilling before any of sixteen independent windows closes',async()=>{
 const q=setup(16,{slots:2});
 await q.run();
 assert.equal(q.peak(),2);
 assert.equal(q.events.findIndex(e=>e.startsWith('merge ')),16);
 assert.equal(q.seen.size,16);
});
test('concurrent admission budgets for actual settlement debt including the next start',async()=>{
 const q=setup(5);
 const r=await q.run({budgetMs:300000+240000+2*150000+1});
 assert.equal(r.stopReason,'time-budget');
 assert.deepEqual(q.events,['start 1','start 2','merge 1','merge 2']);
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

// A's window closes while B and C are still reviewing. B finishes first,
// then C publishes while A is settling. Only D's discovery may overlap A.
async function overlap({mode='normal',slots=3,readAhead=true,continuous=false,delay=0}={}){
 const q=setup(slots+1,{slots});
 const during=[],pages=[],checks=[],starts=[],ended=new Set(),lateGets=[],releasePage=Promise.withResolvers();
 const ready=Promise.withResolvers();
 let phase='initial',limited=false,indexPaused=false;
 const run=q.run({readAhead,env:{...q.options.env,OPEN_WORKER_READ_AHEAD:continuous?'continuous':'1'},
  maxClaims:mode==='limit'?slots:slots+1,longRun:mode==='quota',
  readEvidence:async file=>{
   if(mode==='slow-page'&&phase==='after'&&file==='index.json'){
    indexPaused=true;
    releasePage.resolve();
    await tick();
    indexPaused=false;
   }
   return q.options.readEvidence(file);
  },
  github:{...q.options.github,repository:scope.repository,token:true,
   coreQuota:()=>({resource:'core',limit:5000,remaining:limited?100:5000,reset:600}),
   request:async path=>{
    if(indexPaused)lateGets.push(path);
    return q.options.github.pr(Number(path.split('/').at(-1)));
   },graphql:async()=>{
    pages.push(phase);
    if(mode==='slow-page'&&phase==='merge')await releasePage.promise;
    const nodes=q.claims.map(({commentId:n})=>({number:n,databaseId:n,createdAt:new Date(n*1000).toISOString(),
     comments:{nodes:[],pageInfo:{hasNextPage:false}}}));
    return {repository:{pullRequests:{nodes,pageInfo:{hasNextPage:false}}}};
   }},
  preverifyPending:async c=>mode==='held'&&phase==='after'&&c.commentId===slots+1,
  awaitingPreverify:async()=>phase==='after',
  planBuild:async({selected})=>({needs_lean:mode==='held'&&phase==='after'&&selected.commentId===slots+1}),
  readAheadReads:github=>({...q.options,claimKeys,readEvidence:async file=>{
   if(mode==='slow-index')for(let i=0;i<10;i++)await tick();
   return q.options.readEvidence(file);
  },selectClaim:async args=>{
   during.push([phase,ended.size]);
   if(mode==='probe-error')throw Error('offline probe failed');
   if(mode==='write')await github.request('/pulls/1',{method:'POST'});
   return select(args);
  }}),
  selectClaim:select,
  claimKeys,
  executeClaim:async args=>{
   const {candidate,commentId:n,writer}=args;
   if(candidate){
    starts.push([phase,n]);
    if(n===1){
     // Let all starts reserve before waking settlement.
     await tick();
     q.publish(candidate,1);
     q.advance(3000);
     return {id:candidate.id,commentId:n,windowDeferred:true,deadline:1};
    }
    if(n<=slots){
     await ready.promise;
     for(let i=0;i<delay+(n===slots?2:0);i++)await tick();
     if(mode==='fatal'&&n===slots)throw Object.assign(Error('review write failed'),{fatal:true});
     if(mode==='missing'&&n===slots)return {id:candidate.id,commentId:n,windowDeferred:true,deadline:300};
     if(mode==='stopped'&&n===slots)writer.stop();
     if(mode==='quota'&&n===slots)limited=true;
     if(mode==='budget'&&n===slots)q.advance(3500000);
     const deadline=mode==='due'&&n===slots?1:300;
     q.publish(candidate,deadline);
     ended.add(n);
     return {id:candidate.id,commentId:n,windowDeferred:true,deadline};
    }
    return q.options.executeClaim(args);
   }
   if(n===1){
    phase='merge';
    ready.resolve();
    if(mode!=='late')for(let i=0;i<delay+6;i++)await tick();
    if(mode==='merge-error')throw Object.assign(Error('merge failed'),{fatal:true});
    phase='after';
    limited=false;
   }else phase='later';
   return q.options.executeClaim(args);
  }});
 async function claimKeys(args){
  const keys=await q.options.claimKeys(args);
  if(args.selected.commentId===slots+1){
   checks.push(phase);
   if(mode==='changed'&&phase==='after')keys.author=2;
  }
  return keys;
 }
 async function select(args){
  const next=await q.options.selectClaim(args);
  if(next?.commentId===slots+1){
   for await(const row of await args.listPulls(args.github,'research',10))if(row.number===next.claim.pr)break;
  }
  return next;
 }
 const result=await run;
 return {during,pages,checks,starts,result,q,lateGets};
}

test('the last published parallel review resumes one read-only scan during the same settlement',async()=>{
 for(const slots of [2,3,4,8])for(const continuous of [false,true]){
  const a=await overlap({slots,continuous}),b=await overlap({slots,continuous,readAhead:false});
  assert.deepEqual(a.during,[['merge',slots-1]]);
  assert.deepEqual(a.pages,['merge']);
  assert.deepEqual(a.checks,['merge','after']);
  assert.deepEqual(b.during,[]);
  assert.deepEqual(b.pages,['after']);
  assert.deepEqual(a.starts,b.starts);
  assert.deepEqual(a.result,b.result);
  assert.deepEqual(a.q.errors,[]);
  assert.equal(a.q.writers.size,1);
  assert.equal(a.q.seen.size,slots+1);
 }
});

test('resumed preparation discards a speculative conflict decision',async()=>{
 const a=await overlap({mode:'changed'});
 assert.deepEqual(a.pages,['merge','later']);
 assert.deepEqual(a.checks,['merge','after','later']);
 assert.equal(a.starts.at(-1)[0],'later');
 assert.ok(a.q.events.indexOf('merge 2')<a.q.events.indexOf('start 4'));
 assert.equal(a.q.seen.size,4);
});

test('a live pre-verification hold overrides the warmed build plan',async()=>{
 const a=await overlap({mode:'held'});
 assert.equal(a.starts.at(-1)[0],'later');
 assert.ok(a.q.log.some(l=>l.includes('its pre-verification is still running')));
});

for(const mode of ['quota','budget','due','limit','late','slow-index','stopped','missing'])
 test('no concurrent preparation on '+mode,async()=>{
  const a=await overlap({mode,delay:1});
  assert.equal(a.during.filter(([phase])=>phase==='merge').length,0);
  assert.ok(!a.pages.includes('merge'));
  if(mode==='stopped'||mode==='missing')assert.equal(a.result.stopReason,'concurrent-recovery');
  if(['budget','limit','stopped','missing'].includes(mode))assert.equal(a.starts.length,3);
  assert.ok(!a.starts.some(([phase])=>phase==='merge'));
 });

for(const mode of ['probe-error','write'])test('a failed or prohibited speculative read uses the foreground path: '+mode,async()=>{
 const a=await overlap({mode});
 assert.deepEqual(a.during,[['merge',2]]);
 assert.deepEqual(a.pages,['after']);
 assert.equal(a.q.errors.length,1);
 assert.match(a.q.errors[0],mode==='write'?/GitHub GET/:/offline probe failed/);
 assert.equal(a.q.seen.size,4);
});
test('fatal review and settlement errors still reject the concurrent drain',async()=>{
 await assert.rejects(overlap({mode:'fatal'}),/review write failed/);
 await assert.rejects(overlap({mode:'merge-error'}),/merge failed/);
});

test('settling a delayed credit does not open a speculative slot at full depth',async()=>{
 const q=setup(4,{slots:2}),ready=Promise.withResolvers(),warm=[];
 q.publish(q.claims[0]);
 Object.assign(q.index.entries[0],{creditDueAt:1000,creditFinalityDeferred:true});
 q.reports.get('reports/c1.json').transactions={merge:{hash:'0x'+'5'.repeat(64),finalityDeferredAt:new Date(1000).toISOString()}};
 let phase='initial';
 await q.run({readAhead:true,maxDepth:2,maxClaims:3,
  readAheadReads:()=>{warm.push(phase);return q.options;},
  executeClaim:async args=>{
   const {candidate,commentId}=args;
   if(candidate&&commentId<4){
    if(commentId===3)q.advance(2000);
    await ready.promise;
    q.publish(candidate);
    return {id:candidate.id,commentId,windowDeferred:true,deadline:300};
   }
   if(!candidate&&commentId===1){
    phase='credit';
    ready.resolve();
    await tick();
    phase='after';
   }
   return q.options.executeClaim(args);
  }});
 assert.ok(!warm.includes('credit'));
 assert.equal(q.seen.size,4);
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

test('merge exit fences speculative requests when a page resolves during the foreground index read',async()=>{
 const a=await overlap({mode:'slow-page'});
 assert.deepEqual(a.during,[['merge',2]]);
 assert.deepEqual(a.lateGets,[]);
 assert.equal(a.q.seen.size,4);
});

for(const deferredCredit of [false,true])test('an unsettled '+(deferredCredit?'deferred credit':'provisional retry')+' still reserves one of sixteen places',async()=>{
 const q=setup(17);
 for(const item of q.claims.slice(0,16))q.publish(item,item.commentId===1?1:300);
 if(deferredCredit){
  const first=q.index.entries.find(e=>e.commentId===1);
  Object.assign(first,{creditDueAt:1000,creditFinalityDeferred:true});
  q.reports.get('reports/c1.json').transactions={merge:{hash:'0x'+'5'.repeat(64),finalityDeferredAt:new Date(1000).toISOString()}};
 }
 q.advance(3000);
 let debt;
 await q.run({maxClaims:1,executeClaim:async args=>{
  if(args.commentId===1)return {id:'c1',commentId:1,status:'provisional',deferred:true};
  if(args.candidate)debt=q.index.entries.length;
  return q.options.executeClaim(args);
 }});
 assert.ok(debt<16,'a seventeenth reservation must wait for an actual exit, saw '+debt);
 assert.deepEqual(q.index.entries.map(e=>e.id),['c1']);
});

test('a due window can re-enter review without creating a ninth active jury',async()=>{
 const q=setup(9);
 q.publish(q.claims[0],1);
 let active=0,atMerge;
 await q.run({maxClaims:8,executeClaim:async args=>{
  if(!args.candidate){
   if(args.commentId===1)atMerge=active;
   return q.options.executeClaim(args);
  }
  active++;
  if(args.commentId===9)q.advance(3000);
  try{return await q.options.executeClaim(args);}finally{active--;}
 }});
 assert.equal(q.peak(),8);
 assert.ok(atMerge<8,'due retry while '+atMerge+' reviews were active');
 assert.equal(q.seen.size,9);
});
