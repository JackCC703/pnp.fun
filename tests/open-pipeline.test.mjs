// Rolling pipeline: a claim's pass ends while its challenge window runs, and the
// drain starts the next claim and merges each one as its window closes.
import test from 'node:test';
import {channel} from 'node:diagnostics_channel';
import {studioRpcUsage} from '../github/studio-rpc-usage.mjs';
import {EvidenceChangedElsewhere} from '../github/evidence-file.mjs';
import assert from 'node:assert/strict';
import {
 PIPELINE_IDLE_POLL_MS,PIPELINE_LONG_IDLE_MS,PIPELINE_LONG_RUN_MIN_BUDGET_MS,PIPELINE_MAX_CLAIMS,PIPELINE_END_CHECK_MS,pipelineLongRun,pipelineMaxClaims,
 PIPELINE_MAX_DEPTH,PIPELINE_MERGE_ALLOWANCE_MS,PIPELINE_PREVERIFY_IDLE_MS,PIPELINE_START_ALLOWANCE_MS,
 PIPELINE_MERGE_PASSES,PIPELINE_MERGE_RETRY_MS,PIPELINE_RECONCILE_MS,PIPELINE_SKIP_REFRESH_MS,
 drainOpenClaimPipeline,pipelineCandidateKeys,pipelineClaimKeys,pipelineConflict,
} from '../github/open-batch-drain.mjs';
import {HISTORY_BOUND_MARGIN_MS,WINDOW_DEFER_MIN_MS,claimHistoryBound,completeOpenContribution,deferOpenChallengeWindow,formatOpenTrackingComment,inFlightAcceptedIds,noteOpenInFlightAtAdjudication,
 openIndexEntry,openPipelineEnabled,runOpenV6Decision} from '../github/open-worker.mjs';

const MIN=60_000,WINDOW=300_000;
const deployment={protocolVersion:6,repository:'Owner/problem',chainId:61999,contract:'0x'+'9'.repeat(40),windowSeconds:300};
const problem={deployment,policy:{version:8}};
const scope={repository:deployment.repository,chainId:deployment.chainId,contract:deployment.contract};
const quiet={log(){},warn(){}};
const temporary=message=>Object.assign(Error(message),{code:'RESEARCH_NETWORK'});

// ---------------------------------------------------------------- worker deferral

function decisionHarness({status='submitted',accept=true,deadlineMs,clock=1_000_000_000}={}){
 const id='pr-7-aaaaaaaaaaaa-bbbbbbbbbbbb';
 const state={record:{status,round:0,verdict:status==='provisional'?{accept}:undefined,
  deadline:deadlineMs===undefined?undefined:Math.floor(deadlineMs/1000),evidence:{}}};
 const calls=[],report={evidenceJSON:'{"id":"x"}',transactions:{}};
 const tx=async(stage,method,args,recoverOnly=false)=>{
  calls.push(`${method}${recoverOnly?':recover':''}`);
  if(recoverOnly)return '0x'+'1'.repeat(64);
  if(method==='begin_adjudication')return '0x'+'3'.repeat(64);
  if(method==='adjudicate')Object.assign(state.record,{status:'provisional',verdict:{accept},round:Number(args[1]),deadline:Math.floor((clock+WINDOW)/1000)});
  else if(method==='finalize')state.record.status='rejected';
  return '0x'+'2'.repeat(64);
 };
 const waits=[],noted=[];
 const run=(overrides={})=>runOpenV6Decision({id,report,claim:{pr:7,head:'a'.repeat(40)},tx,now:()=>clock,
  native:async()=>assert.fail('no ratchet read expected'),
  recordState:async()=>structuredClone(state.record),
  waitWindow:async record=>{waits.push(record.deadline);},
  github:{pr:async()=>({merged:false,head:{sha:'a'.repeat(40)}})},
  expireIfStale:async()=>false,
  mergeAccepted:async()=>{calls.push('merge');state.record.status='credited';return {status:'credited'};},
  reconcileImpact:async()=>({deferred:false}),
  beforeAdjudicate:async record=>{noted.push(Number(record.round));},
  ...overrides});
 return {state,report,calls,waits,noted,run,advance:ms=>{clock+=ms;},id};
}

test('with deferral on, a fresh review ends the pass at the verified provisional record without sleeping or merging',async()=>{
 const h=decisionHarness();
 const outcome=await h.run({deferWindow:true});
 assert.equal(outcome.windowDeferred,true);
 assert.equal(outcome.record.status,'provisional');
 // The finalized review receipt is re-verified (recover-only) before the pass ends.
 assert.deepEqual(h.calls,['adjudicate','adjudicate:recover']);
 assert.deepEqual(h.waits,[]);
 assert.deepEqual(h.noted,[0]);

 // The later pass resumes at provisional after the deadline and merges.
 h.advance(WINDOW+2000);
 const resumed=await h.run({deferWindow:true});
 assert.equal(resumed.windowDeferred,undefined);
 assert.equal(resumed.record.status,'credited');
 assert.deepEqual(h.calls,['adjudicate','adjudicate:recover','adjudicate:recover','merge']);
 assert.equal(h.waits.length,1);
 assert.deepEqual(h.noted,[0],'a resumed provisional record is not noted again');
});

test('passing the caller record saves one Studio get and save on start and merge with identical report bytes',async t=>{
 t.mock.timers.enable({apis:['Date'],now:1_000_000_000});
 for(const status of ['submitted','provisional']){
  async function step(reuse){
   const h=decisionHarness({status,deadlineMs:0}),reads=[],saves=[];
   const save=async()=>saves.push(JSON.stringify(h.report));
   const recordState=async()=>{
    h.report.record=structuredClone(h.state.record);
    h.report.status=h.report.record.status;
    reads.push(h.report.status);
    await save();
    return h.report.record;
   };
   const record=await recordState();
   const result=await h.run({recordState,deferWindow:true,...(reuse?{initialRecord:record}:{})});
   if(result.windowDeferred)await deferOpenChallengeWindow({report:h.report,record:result.record,save});
   else await completeOpenContribution({report:h.report,claim:{wallet:'wallet'},native:async()=>'400',save});
   return {reads,saves};
  }
  const old=await step(false),current=await step(true);
  assert.deepEqual(current.reads,status==='submitted'?['submitted','provisional']:['provisional','provisional','credited']);
  assert.deepEqual(old.reads,[status,...current.reads]);
  assert.deepEqual(old.saves,[old.saves[0],...current.saves]);
  assert.equal(current.saves.at(-1),old.saves.at(-1));
 }
});

test('a stale registered PR after the window is expired before the merge decision',async()=>{
 const h=decisionHarness({status:'provisional',deadlineMs:0});
 let expired=0;
 await assert.rejects(h.run({
  waitWindow:async()=>{h.calls.push('window');},
  github:{pr:async()=>({merged:false,state:'closed'})},
  expireIfStale:async current=>{assert.equal(current.state,'closed');expired++;return true;},
 }),/Stale PR expired/);
 assert.equal(expired,1);
 assert.deepEqual(h.calls,['adjudicate:recover','window']);
});

test('without the flag the pass waits out the window exactly as before',async()=>{
 const h=decisionHarness();
 const outcome=await h.run();
 assert.equal(outcome.windowDeferred,undefined);
 assert.equal(outcome.record.status,'credited');
 assert.deepEqual(h.calls,['adjudicate','adjudicate:recover','merge']);
 assert.equal(h.waits.length,1);
});

test('a window with only seconds left is waited out instead of deferred',async()=>{
 const clock=1_000_000_000;
 const h=decisionHarness({status:'provisional',deadlineMs:clock+WINDOW_DEFER_MIN_MS-2000,clock});
 const outcome=await h.run({deferWindow:true});
 assert.equal(outcome.record.status,'credited');
 assert.equal(h.waits.length,1);
 const open=decisionHarness({status:'provisional',deadlineMs:clock+WINDOW_DEFER_MIN_MS+2000,clock});
 assert.equal((await open.run({deferWindow:true})).windowDeferred,true);
 assert.deepEqual(open.calls,['adjudicate:recover']);
});

test('a rejected verdict is finalized by the pass that resumes after the window',async()=>{
 const h=decisionHarness({accept:false});
 assert.equal((await h.run({deferWindow:true})).windowDeferred,true);
 h.advance(WINDOW+2000);
 const outcome=await h.run({deferWindow:true});
 assert.equal(outcome.rejected,true);
 assert.deepEqual(h.calls.slice(-2),['adjudicate:recover','finalize']);
 assert.equal(h.calls.includes('merge'),false);
});

test('a claim challenged during its window is reviewed again by the resuming pass and deferred with its new window',async()=>{
 const h=decisionHarness();
 await h.run({deferWindow:true});
 h.advance(WINDOW+2000);
 Object.assign(h.state.record,{status:'challenged',round:1});
 const outcome=await h.run({deferWindow:true});
 assert.equal(outcome.windowDeferred,true);
 assert.equal(outcome.record.round,1);
 assert.deepEqual(h.calls.slice(2),['begin_adjudication','adjudicate','adjudicate:recover']);
 assert.deepEqual(h.noted,[0,1]);
 assert.equal(h.calls.includes('merge'),false);
});

test('the pipeline flag and the in-flight log read only what they should',()=>{
 for(const value of ['1','true','on','TRUE',' 1 '])assert.equal(openPipelineEnabled({OPEN_WORKER_PIPELINE:value}),true,value);
 for(const value of ['','0','false','off','yes',undefined])assert.equal(openPipelineEnabled({OPEN_WORKER_PIPELINE:value}),false,String(value));
 const entries=[
  {id:'a',status:'provisional',...scope},{id:'b',status:'approved',...scope},{id:'self',status:'provisional',...scope},
  {id:'c',status:'credited',...scope},{id:'d',status:'submitted',...scope},{id:'e',status:'provisional',...scope,contract:'0x'+'8'.repeat(40)},
 ];
 assert.deepEqual(inFlightAcceptedIds(entries,deployment,'self'),['a','b']);
 assert.deepEqual(inFlightAcceptedIds(undefined,deployment,'self'),[]);
});

test('a deferred report stays resumable, records no failure, and its tracker still describes the open window',async()=>{
 const claim={pr:7,head:'a'.repeat(40),wallet:'0x'+'4'.repeat(40),policy:'p',protocol_commit:'c'.repeat(40)};
 const record={status:'provisional',deadline:1_800_000_300,round:0,award_budget:'400',evidence:{dependencies:[]}};
 const report={id:'pr-7-x',status:'provisional',record,transactions:{register:{hash:'0x'+'1'.repeat(64)},'adjudicate-r0':{hash:'0x'+'2'.repeat(64)}},
  attestation:{evidence:{evidence_kind:'formal'}},error:'fetch failed',temporaryFailure:true,blockedConsensus:true};
 let saves=0;
 const deferred=await deferOpenChallengeWindow({report,record,save:async()=>{saves++;},now:()=>Date.UTC(2026,11,11)});
 assert.deepEqual(deferred,{deadline:1_800_000_300});
 assert.equal(saves,1);
 assert.equal(report.windowDeferredAt,'2026-12-11T00:00:00.000Z');
 for(const key of ['error','temporaryFailure','blockedConsensus','completedAt'])assert.equal(Object.hasOwn(report,key),false,key);
 const entry=openIndexEntry({report,problem:{deployment:{...deployment,branch:'research'}},claim,id:report.id,commentId:55});
 assert.equal(entry.status,'provisional');
 assert.equal(entry.needsResume,true);
 const body=formatOpenTrackingComment({report,problem:{deployment:{...deployment,branch:'research'}},candidate:{claim,commentId:55}});
 assert.match(body,/Accepted provisionally \(400 pts budget\)/);
 assert.match(body,/Waiting out the \*\*5-minute\*\* challenge window/);
 for(const bad of [{status:'credited',deadline:5},{status:'provisional'},undefined])
  await assert.rejects(deferOpenChallengeWindow({report,record:bad,save:async()=>assert.fail('no save')}),/Only an open challenge window/);
});

test('each review logs the accepted claims its jury could not see, once per review transaction',async()=>{
 const entries=[{id:'a',status:'provisional',...scope},{id:'b',status:'credited',...scope},{id:'self',status:'submitted',...scope}];
 let reads=0;
 const readIndex=async()=>{reads++;return {entries};};
 const report={transactions:{}},now=()=>Date.UTC(2026,11,11);
 const note=(extra={})=>noteOpenInFlightAtAdjudication({report,record:{round:0},deployment,id:'self',readIndex,now,...extra});
 assert.equal(await note(),true);
 assert.deepEqual(report.inFlightAtAdjudication,{'adjudicate-r0':{at:'2026-12-11T00:00:00.000Z',ids:['a']}});
 // Recovering the same broadcast review keeps the snapshot taken when it was sent.
 report.transactions['adjudicate-r0']={hash:'0x'+'2'.repeat(64)};
 entries[0].status='credited';
 assert.equal(await note(),false);
 assert.equal(reads,1);
 // A wallet-requested retry is a new review and a new snapshot; so is the next round.
 assert.equal(await note({retry:'0x'+'2'.repeat(64)}),true);
 assert.deepEqual(report.inFlightAtAdjudication['adjudicate-r0'].ids,[]);
 entries.push({id:'z',status:'approved',...scope});
 assert.equal(await noteOpenInFlightAtAdjudication({report,record:{round:1},deployment,id:'self',readIndex,now}),true);
 assert.deepEqual(report.inFlightAtAdjudication['adjudicate-r1'].ids,['z']);
 assert.deepEqual(Object.keys(report.inFlightAtAdjudication),['adjudicate-r0','adjudicate-r1']);
});

test('the history bound is one hour before the signed comment, never after it',()=>{
 const created='2026-12-11T16:43:38.866Z',at=Date.parse(created);
 assert.equal(HISTORY_BOUND_MARGIN_MS,60*60_000);
 assert.equal(claimHistoryBound(created),at-HISTORY_BOUND_MARGIN_MS);
 assert.ok(claimHistoryBound(created)<at);
 assert.equal(claimHistoryBound('2026-12-11T16:43:38.866611+00:00'),at-HISTORY_BOUND_MARGIN_MS);
 // No usable comment time means no bound: the scan reads the whole history.
 for(const bad of [undefined,null,'','not a date','1970-01-01T00:10:00Z'])assert.equal(claimHistoryBound(bad),undefined,String(bad));
});

test('an unreadable evidence index is logged as unknown and does not fail the review',async()=>{
 const report={transactions:{}};
 assert.equal(await noteOpenInFlightAtAdjudication({report,record:{round:0},deployment,id:'self',now:()=>Date.UTC(2026,11,11),
  readIndex:async()=>{throw Error('GitHub unavailable');}}),true);
 assert.deepEqual(report.inFlightAtAdjudication,{'adjudicate-r0':{at:'2026-12-11T00:00:00.000Z',unavailable:true}});
});

// ---------------------------------------------------------------- conflict keys

const keys=(id,{author=1,ratchet,dependencies=[],slug=id,evidence=true}={})=>pipelineClaimKeys({id,authorId:author,
 claim:{submission_path:`research/submissions/${slug}.json`},
 evidence:evidence?{artifact_path:`research/artifacts/${slug}.json`,...(ratchet?{ratchet:{id:ratchet}}:{}),submission:{dependencies:dependencies.map(dep=>({id:dep}))}}:undefined});

test('conflict keys mirror the rules that would fail a valid claim',()=>{
 const flight=[keys('a',{author:1,ratchet:'keccak24'})];
 assert.equal(pipelineConflict(keys('b',{author:2}),flight),null);
 assert.equal(pipelineConflict(keys('b',{author:2}),[]),null);
 assert.match(pipelineConflict(keys('b',{author:1}),flight),/same GitHub author as a/);
 assert.match(pipelineConflict(keys('b',{author:2,ratchet:'keccak24'}),flight),/same ratchet as a/);
 assert.equal(pipelineConflict(keys('b',{author:2,ratchet:'other'}),flight),null);
 assert.match(pipelineConflict(keys('b',{author:2,dependencies:['a']}),flight),/depends on a/);
 assert.match(pipelineConflict(keys('b',{author:2,slug:'a'}),flight),/same submission or artifact path as a/);
 // Unknown evidence on either side never overlaps.
 assert.match(pipelineConflict(keys('b',{author:2,evidence:false}),flight),/not known yet/);
 assert.match(pipelineConflict(keys('b',{author:2}),[{id:'a',known:false}]),/not known yet/);
 assert.equal(keys('b',{author:2,evidence:false}).known,false);
 assert.equal(pipelineClaimKeys({id:'x',claim:{submission_path:'elsewhere.json'},evidence:{},authorId:3}).known,false);
});

test('candidate keys come from the saved attestation, else the signed pre-verification, else stay unknown',async()=>{
 const selected={id:'pr-1',commentId:5,claim:{pr:1,submission_path:'research/submissions/s.json'}};
 const evidence={github_author_id:42,artifact_path:'research/artifacts/s.json',ratchet:{id:'r1'},submission:{dependencies:[{id:'dep'}]}};
 const github={pr:async()=>({user:{id:42}})};
 let fetched=0;
 const fetchPreverify=async()=>{fetched++;return {ok:true,attestation:{evidence}};};
 const saved=await pipelineCandidateKeys({github,problem,selected,fetchPreverify,
  readEvidence:async()=>({status:'submitted',attestation:{evidence}})});
 assert.equal(fetched,0);
 assert.deepEqual([saved.author,saved.ratchet,saved.dependencies,saved.known,saved.savedStatus],[42,'r1',['dep'],true,'submitted']);
 const cached=await pipelineCandidateKeys({github,problem,selected,fetchPreverify,readEvidence:async()=>null});
 assert.equal(fetched,1);
 assert.deepEqual([cached.author,cached.ratchet,cached.known],[42,'r1',true]);
 const unknown=await pipelineCandidateKeys({github,problem,selected,fetchPreverify:async()=>null,readEvidence:async()=>null});
 assert.equal(unknown.known,false);
 assert.deepEqual([saved.rejected,cached.rejected,unknown.rejected],[false,false,false]);
});

test('a signed rejection marks a claim with nothing saved as rejected; its evidence stays unknown',async()=>{
 const selected={id:'pr-1',commentId:5,claim:{pr:1,submission_path:'research/submissions/s.json'}};
 const github={pr:async()=>({user:{id:42}})};
 const fetchPreverify=async()=>({ok:false,error:'Proof verifier rejected: invalid import'});
 const fresh=await pipelineCandidateKeys({github,problem,selected,fetchPreverify,readEvidence:async()=>null});
 assert.deepEqual([fresh.rejected,fresh.known,fresh.author],[true,false,42]);
 // A saved report resumes from its own journal, whatever the cache says.
 const journaled=await pipelineCandidateKeys({github,problem,selected,fetchPreverify,readEvidence:async()=>({status:'registration-pending'})});
 assert.deepEqual([journaled.rejected,journaled.known,journaled.savedStatus],[false,false,'registration-pending']);
});

// ---------------------------------------------------------------- scheduler

// A simulated track. Starting a claim costs reviewMs and opens a five-minute window;
// the merge pass costs mergeMs. The clock moves only through steps and waits.
function world(specs,{clock=0,inFlight=[]}={}){
 const claims=specs.map((spec,index)=>({commentId:100+index,id:spec.id??`c${index+1}`,author:index+1,reviewMs:2*MIN,mergeMs:MIN,...spec}));
 const index=[],reports=new Map(),events=[],reads={index:0,reports:0},expected=[];
 let running=false,maxOpen=0;
 const iso=ms=>new Date(Date.UTC(2026,11,11)+ms).toISOString();
 const evidenceOf=c=>c.unknownEvidence?undefined:{github_author_id:c.author,artifact_path:`research/artifacts/${c.slug??c.id}.json`,
  ...(c.ratchet?{ratchet:{id:c.ratchet}}:{}),...(c.statement?{statement_hash:c.statement}:{}),
  submission:{dependencies:(c.dependencies??[]).map(id=>({id}))}};
 function openWindow(c,deadlineMs){
  const entry=index.find(e=>e.id===c.id)??index[index.push({id:c.id,commentId:c.commentId,...scope})-1];
  Object.assign(entry,{status:'provisional',needsResume:true,updatedAt:iso(clock)});
  reports.set(c.id,{id:c.id,commentId:c.commentId,...scope,status:'provisional',record:{status:'provisional',deadline:Math.floor(deadlineMs/1000)},
   claim:{claim:{pr:c.commentId,submission_path:`research/submissions/${c.slug??c.id}.json`}},attestation:{evidence:evidenceOf(c)}});
 }
 for(const [position,deadlineMs] of inFlight)openWindow(claims[position],deadlineMs);
 const settle=(c,status)=>{Object.assign(index.find(e=>e.id===c.id),{status,needsResume:false,updatedAt:iso(clock)});reports.get(c.id).status=status;};
 const open=()=>index.filter(e=>e.status==='provisional'&&e.needsResume).length;
 const options={
  github:{},problem,intake:undefined,log:quiet,jobStartMs:clock,budgetMs:60*MIN,strictBranch:async()=>false,
  now:()=>clock,
  wait:async ms=>{assert.ok(ms>0);clock+=ms;},
  readEvidence:async file=>{
   if(file==='index.json'){reads.index++;return {entries:structuredClone(index)};}
   reads.reports++;
   return structuredClone(reports.get(file.slice('reports/'.length,-'.json'.length))??null);
  },
  selectClaim:async({excludeCommentIds,eventName})=>{
   assert.equal(eventName,'schedule');
   // Like the real selector, an open window is still selectable (it needs a resume): only the
   // scheduler's exclusion keeps an in-flight claim from being started a second time.
   const settled=c=>index.some(e=>e.id===c.id&&e.needsResume!==true);
   const next=claims.find(c=>!excludeCommentIds.has(c.commentId)&&!c.done&&!settled(c));
   return next?{commentId:next.commentId,id:next.id,...(next.releaseOnly?{recoveryOnly:true}:{}),claim:{pr:next.commentId,submission_path:`research/submissions/${next.slug??next.id}.json`}}:null;
  },
  planBuild:async({selected})=>claims.find(c=>c.id===selected.id).needsDocker?{needs_lean:true}:{needs_lean:false},
  claimKeys:async({selected})=>{
   const c=claims.find(item=>item.id===selected.id);
   return {...pipelineClaimKeys({id:c.id,claim:selected.claim,evidence:evidenceOf(c),authorId:c.author}),savedStatus:c.savedStatus,rejected:c.signedRejection===true};
  },
  executeClaim:async({commentId,candidate,expectPreverifyRejection})=>{
   if(expectPreverifyRejection!==undefined)expected.push([commentId,expectPreverifyRejection]);
   assert.equal(running,false,'claim steps must never overlap');
   running=true;
   try{
    const c=claims.find(item=>item.commentId===commentId),entry=index.find(e=>e.id===c.id);
    assert.equal(Boolean(candidate),!entry,'a start carries its selected candidate; a merge pass never does');
    if(!entry){
     events.push(['start',c.id,clock,open()]);
     clock+=c.reviewMs;
     if(c.failStart)throw c.failStart;
     if(c.endsAtStart){c.done=true;return {status:c.endsAtStart};}
     openWindow(c,clock+WINDOW);
     maxOpen=Math.max(maxOpen,open());
     return {status:'provisional',windowDeferred:true};
    }
    const report=reports.get(c.id);
    if(entry.creditDueAt){
     events.push(['settle',c.id,clock]);
     assert.ok(clock>=entry.creditDueAt);
     if(c.deferCredit&&!report.transactions.merge.finalityDeferredAt){
      clock++;
      report.transactions.merge.finalityDeferredAt=new Date(clock).toISOString();
      entry.creditFinalityDeferred=true;
      entry.updatedAt=iso(clock);
      return {status:entry.status,deferred:true};
     }
     delete entry.creditDueAt;
     settle(c,'credited');return {status:'credited'};
    }
    const deadlineMs=report.record.deadline*1000;
    assert.ok(clock>=deadlineMs+1500,'a merge pass only starts after the window closed');
    events.push(['merge',c.id,clock,clock-deadlineMs]);
    clock+=c.mergeMs;
    if(c.creditStatus){
     const acceptedAt=new Date(clock).toISOString();
     report.transactions={merge:{hash:'0x'+'c'.repeat(64),acceptedAt}};
     entry.status=report.status=c.creditStatus;
     entry.creditDueAt=clock+31_500;
     entry.updatedAt=iso(clock);
     return {status:'credit-pending'};
    }
    if(c.failMerge)throw c.failMerge;
    if(c.challengedOnce){c.challengedOnce=false;openWindow(c,clock+WINDOW);return {status:'provisional',windowDeferred:true};}
    settle(c,c.verdict==='reject'?'rejected':'credited');
    return {status:'credited'};
   }finally{running=false;}
  },
 };
 return {claims,index,events,reads,expected,options,now:()=>clock,maxOpen:()=>maxOpen,
  order:()=>events.map(([kind,id])=>`${kind} ${id}`),statuses:()=>Object.fromEntries(index.map(e=>[e.id,e.status]))};
}

for(const boundary of ['page','candidate','plan','conflict'])test('settlement interrupts a slow '+boundary+' read and reselects against the new head',async()=>{
 const w=world([{}, {}, {}],{inFlight:[[0,10_000]]});
 const log=[],plans=[];
 let expired=false;
 async function cross(where){
  if(expired||boundary!==where)return;
  expired=true;
  await w.options.wait(12_000);
 }
 const result=await drainOpenClaimPipeline({...w.options,maxClaims:1,
  selectClaim:async args=>{
   const candidate=await w.options.selectClaim(args);
   if(!expired&&boundary==='page'){
    await cross('page');
    args.checkBudget();
    assert.fail('must yield before the next page');
   }
   await cross('candidate');
   return candidate;
  },
  planBuild:async args=>{
   plans.push(args.selected.commentId);
   await cross('plan');
   return w.options.planBuild(args);
  },
  claimKeys:async args=>{await cross('conflict');return w.options.claimKeys(args);},
  executeClaim:async args=>{
   if(args.commentId===100)w.claims[1].done=true;
   return w.options.executeClaim(args);
  },
  log:{log:l=>log.push(l),warn:l=>assert.fail(l)}});
 assert.equal(w.events[0][2],12_000);
 assert.deepEqual(w.order(),['merge c1','start c3','merge c3']);
 assert.deepEqual(result.processedIds,[102]);
 assert.deepEqual(plans,['page','candidate'].includes(boundary)?[102]:[101,102]);
 assert.equal(log.filter(l=>l.includes('yielding selection')).length,1);
});

test('a low GitHub balance settles the open window first and reselects new work after reset',async()=>{
 const w=world([{},{}],{inFlight:[[0,2*MIN]]});
 const coreQuota=()=>({resource:'core',limit:5000,remaining:100,reset:9*60});
 let scans=0;
 await drainOpenClaimPipeline({...w.options,github:{coreQuota},budgetMs:180*MIN,idleMs:0,readAhead:true,
  selectClaim:args=>{
   assert.ok(w.now()>=9*MIN+2000);
   scans++;
   return w.options.selectClaim(args);
  }});
 assert.ok(scans>0);
 assert.deepEqual(w.order(),['merge c1','start c2','merge c2']);
 assert.equal(w.events[0][2],2*MIN+1500);
 assert.equal(w.events[1][2],9*MIN+2000);
});

test('a scan crossing the quota reserve cannot start stale work or skip it permanently',async()=>{
 const w=world([{endsAtStart:'rejected'}]);
 let scans=0;
 const coreQuota=()=>({resource:'core',limit:5000,remaining:scans?160:450,reset:5*60});
 await drainOpenClaimPipeline({...w.options,github:{coreQuota},budgetMs:180*MIN,idleMs:0,
  selectClaim:args=>{scans++;return w.options.selectClaim(args);}});
 assert.ok(scans>=2);
 assert.deepEqual(w.events,[['start','c1',5*MIN+2000,0]]);
});

test('insufficient budget leaves reserved work for a successor without waiting',async()=>{
 const w=world([{}],{clock:118*MIN});
 const coreQuota=()=>({resource:'core',limit:5000,remaining:200,reset:140*60});
 const result=await drainOpenClaimPipeline({...w.options,github:{coreQuota},jobStartMs:0,budgetMs:150*MIN});
 assert.equal(result.stopReason,'time-budget');
 assert.deepEqual(w.events,[]);
 assert.equal(w.now(),118*MIN);
});

test('a real GitHub quota failure escapes the long batch so its entry point can recover',async()=>{
 const error=Object.assign(Error('GitHub 403'),{code:'GITHUB_RATE_LIMIT',retryAfterSeconds:500});
 const w=world([{failStart:error}]);
 await assert.rejects(drainOpenClaimPipeline({...w.options,budgetMs:180*MIN}),e=>e===error);
});

test('a deferred credit recheck holds conflicts and lets unrelated claims use the last slot',async()=>{
 const w=world([{creditStatus:'provisional',deferCredit:true},{author:1},{endsAtStart:'rejected'}]);
 await drainOpenClaimPipeline({...w.options,maxDepth:1});
 assert.deepEqual(w.order(),['start c1','merge c1','settle c1','start c3']);
 assert.equal(w.index.find(e=>e.id==='c1').creditFinalityDeferred,true);
});

test('independent claims overlap their windows and each merges after its own window',async()=>{
 const w=world([{},{},{}]);
 const origin='https://studio.invalid',path='/api';
 const rpc=studioRpcUsage(origin+path),lines=[];
 const post=(route=path)=>channel('undici:request:create').publish({request:{method:'POST',origin,path:route}});
 let paced=0;
 const result=await drainOpenClaimPipeline({...w.options,github:{usage:()=>({requests:0})},
  studioUsage:()=>({...rpc.usage(),requests:paced,waitMs:paced*100,rateLimitRetries:0}),
  log:{log:line=>lines.push(line),warn(){}},
  executeClaim:call=>rpc.duringStep(async()=>{
   if(call.candidate){
    post();
    await rpc.asReader(async()=>{paced++;post();});
    post('/another-endpoint');
   }
   return w.options.executeClaim(call);
  }),
 });
 assert.ok(lines.includes('Pipeline: start step for claim 102 made 0 GitHub request(s); Studio RPC requests: 1 paced reader, 1 signer; 1 paced call(s) waited 100 ms total, 0 pacer rate-limit retries (-32029).'));
 assert.ok(lines.includes('Pipeline: merge step for claim 100 made 0 GitHub request(s); Studio RPC requests: 0 paced reader, 0 signer; 0 paced call(s) waited 0 ms total, 0 pacer rate-limit retries (-32029).'));
 assert.equal(result.stopReason,'queue-empty');
 assert.deepEqual(w.order(),['start c1','start c2','start c3','merge c1','merge c2','merge c3']);
 assert.deepEqual(w.statuses(),{c1:'credited',c2:'credited',c3:'credited'});
 // c2 and c3 started while earlier windows were open.
 assert.deepEqual(w.events.slice(0,3).map(event=>event[3]),[0,1,2]);
 // Starts at 0, 2 and 4 min; windows close at 7, 9 and 11; the last merge ends at 12.
 // One at a time this takes 3 x (2 + 5 + 1) = 24 minutes.
 assert.ok(w.now()<=12.5*MIN,`took ${w.now()/MIN} minutes`);
 assert.deepEqual(result.outcomes.map(o=>[o.id,o.kind,o.status]),[
  ['c1','start','window-open'],['c2','start','window-open'],['c3','start','window-open'],
  ['c1','merge','completed'],['c2','merge','completed'],['c3','merge','completed']]);
});

test('a closed window is merged before any new claim starts, and a late merge is still accepted',async()=>{
 // c1's review outlasts nothing, but c2's review (7 min) keeps the lock past c1's deadline.
 const w=world([{},{reviewMs:7*MIN},{}]);
 await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','start c2','merge c1','start c3','merge c2','merge c3']);
 const lateBy=w.events.find(([kind,id])=>kind==='merge'&&id==='c1')[3];
 assert.ok(lateBy>=MIN,'c1 merged about two minutes after its deadline');
});

for(const [name,second,reason] of [
 ['the same GitHub author',{author:1},/same GitHub author/],
 ['the same ratchet',{ratchet:'keccak24'},/same ratchet/],
 ['a dependency in flight',{dependencies:['c1']},/depends on c1/],
 ['the same submission slug',{slug:'c1'},/same submission or artifact path/],
]){
 test(`a claim with ${name} waits until the earlier claim leaves the flight, and an independent claim passes it`,async()=>{
  const w=world([{ratchet:'keccak24'},second,{}]);
  const held=[];
  await drainOpenClaimPipeline({...w.options,log:{log:line=>{if(/holds claim/.test(line))held.push(line);},warn(){}}});
  assert.deepEqual(w.order(),['start c1','start c3','merge c1','start c2','merge c3','merge c2']);
  assert.ok(held.length>=1);
  assert.match(held[0],reason);
  const startC2=w.events.find(([kind,id])=>kind==='start'&&id==='c2')[2];
  const mergeC1=w.events.find(([kind,id])=>kind==='merge'&&id==='c1')[2];
  assert.ok(startC2>mergeC1);
 });
}

test('a claim whose evidence is unknown starts only when no window is open, and nothing passes it',async()=>{
 const w=world([{},{unknownEvidence:true},{}]);
 await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','merge c1','start c2','merge c2','start c3','merge c3']);
});

// First run with the pipeline flag (post-quantum-signatures 48894910300, 12 Dec 2026): pr-734
// carried a signed rejection. It was held as unknown, held pr-737 and pr-778 behind it, was
// refused in 13 s once the window closed, and the pass then ended with both still waiting.
test('a claim with a signed rejection starts beside an open window and holds back no later claim',async()=>{
 const rejected={unknownEvidence:true,signedRejection:true,reviewMs:13_000,failStart:Error('Proof verifier rejected: invalid import')};
 const w=world([{},rejected,{},{}]);
 const lines=[];
 const result=await drainOpenClaimPipeline({...w.options,log:{log:line=>lines.push(line),warn(){}}});
 assert.deepEqual(w.order(),['start c1','start c2','start c3','start c4','merge c1','merge c3','merge c4']);
 // c2 was refused with c1's window open, and c3 and c4 overlapped c1 right after it.
 assert.deepEqual(w.events.slice(1,4).map(event=>event[3]),[1,1,2]);
 assert.ok(lines.some(line=>/starts claim 101 \(c2\) beside open windows/.test(line)));
 // Only that start tells the worker to expect the rejection.
 assert.deepEqual(w.expected,[[101,true]]);
 assert.ok(!lines.some(line=>/holds claim/.test(line)));
 assert.deepEqual(w.statuses(),{c1:'credited',c3:'credited',c4:'credited'});
 assert.deepEqual(result.outcomes.filter(o=>o.status==='claim-error').map(o=>o.id),['c2']);
 assert.equal(result.stopReason,'queue-empty');
});

test('a claim with a signed rejection that starts with no window open carries no expectation',async()=>{
 const w=world([{unknownEvidence:true,signedRejection:true,reviewMs:13_000,failStart:Error('Proof verifier rejected')},{}]);
 await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','start c2','merge c2']);
 assert.deepEqual(w.expected,[]);
});

test('a changed result on a rejection start stops the pass like any temporary failure and leaves the window resumable',async()=>{
 const changed={unknownEvidence:true,signedRejection:true,reviewMs:5_000,failStart:temporary('Pre-verification result changed after the pipeline judged this claim; retrying')};
 const w=world([{},changed,{}]);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','start c2']);
 assert.equal(result.stopReason,'temporary-failure');
 assert.equal(w.statuses().c1,'provisional');
});

test('without a signed rejection an unknown claim still holds back every later claim',async()=>{
 const w=world([{},{unknownEvidence:true,reviewMs:13_000,failStart:Error('Proof verifier rejected')},{}]);
 await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','merge c1','start c2','start c3','merge c3']);
});

test('after a start that opens no window the pass scans again at once instead of ending',async()=>{
 // Each refusal takes 13 s, less than the scan throttle, and leaves the flight empty.
 const quick={reviewMs:13_000,failStart:Error('Proof verifier rejected')};
 const w=world([quick,quick,{}]);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','start c2','start c3','merge c3']);
 assert.deepEqual(w.events.slice(0,3).map(event=>event[2]),[0,13_000,26_000]);
 assert.equal(result.stopReason,'queue-empty');
 assert.deepEqual(w.statuses(),{c3:'credited'});
});

test('a quick release-only step is followed by the next claim in the same pass',async()=>{
 const w=world([{releaseOnly:true,reviewMs:5_000,endsAtStart:'released'},{}]);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','start c2','merge c2']);
 assert.equal(result.stopReason,'queue-empty');
});

test('a later claim never passes a held claim it competes with',async()=>{
 // c2 is held behind c1 (same author). c3 targets c2's ratchet: started first it would take
 // the rung c2 was queued for. c4 competes with nobody and may pass both.
 const w=world([{ratchet:'r1'},{author:1,ratchet:'r2'},{ratchet:'r2'},{}]);
 const held=[];
 await drainOpenClaimPipeline({...w.options,log:{log:line=>{if(/holds claim/.test(line))held.push(line);},warn(){}}});
 const order=w.order(),at=step=>order.indexOf(step);
 assert.deepEqual(order.slice(0,2),['start c1','start c4']);
 assert.ok(at('start c2')>at('merge c1'));
 assert.ok(at('start c3')>at('merge c2'),`c3 must wait for c2: ${order.join(', ')}`);
 assert.ok(held.some(line=>/\(c3\).*same ratchet as c2/.test(line)));
 assert.deepEqual(w.statuses(),{c1:'credited',c2:'credited',c3:'credited',c4:'credited'});
});

test('claims on the same statement or bundle never overlap',async()=>{
 const w=world([{statement:'0x'+'a'.repeat(64)},{statement:'0x'+'a'.repeat(64)},{}]);
 await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','start c3','merge c1','start c2','merge c3','merge c2']);
 const a=pipelineClaimKeys({id:'a',authorId:1,claim:{submission_path:'research/submissions/a.json'},evidence:{bundle_hash:'0xb'}});
 const b=pipelineClaimKeys({id:'b',authorId:2,claim:{submission_path:'research/submissions/b.json'},evidence:{bundle_hash:'0xb',statement_hash:'0xs'}});
 assert.match(pipelineConflict(b,[a]),/same statement or bundle as a/);
});

test('a branch that requires up-to-date pull requests keeps one window open at a time',async()=>{
 const w=world([{},{},{}]);
 const lines=[];
 const result=await drainOpenClaimPipeline({...w.options,strictBranch:async()=>true,log:{log:line=>lines.push(line),warn(){}}});
 assert.deepEqual(w.order(),['start c1','merge c1','start c2','merge c2','start c3','merge c3']);
 assert.equal(w.maxOpen(),1);
 assert.equal(result.stopReason,'queue-empty');
 assert.ok(lines.some(line=>/requires up-to-date pull requests/.test(line)));
 // The default reads the branch rules; a failed read is not treated as "not strict".
 const rules=world([{}]);
 await assert.rejects(drainOpenClaimPipeline({...rules.options,strictBranch:undefined,
  github:{request:async url=>{assert.match(url,/^\/rules\/branches\//);throw Error('rules unavailable');}}}),/rules unavailable/);
 const strict=world([{},{}]);
 await drainOpenClaimPipeline({...strict.options,strictBranch:undefined,
  github:{request:async()=>[{type:'required_status_checks',parameters:{strict_required_status_checks_policy:true}}]}});
 assert.equal(strict.maxOpen(),1);
});

test('a merge pass starts only with its allowance of job budget left',async()=>{
 // Three closed windows and budget for two merge passes: the third stays for the next job.
 const w=world([{},{},{}],{clock:20*MIN,inFlight:[[0,3*MIN],[1,2*MIN],[2,4*MIN]]});
 const result=await drainOpenClaimPipeline({...w.options,jobStartMs:0,budgetMs:20*MIN+PIPELINE_MERGE_ALLOWANCE_MS+MIN+1000});
 assert.deepEqual(w.order(),['merge c2','merge c1']);
 assert.equal(result.stopReason,'time-budget');
 assert.equal(w.statuses().c3,'provisional');
});

test('a merged claim that only needs its impact window settled is not started while windows are open',async()=>{
 const w=world([{},{savedStatus:'credited',endsAtStart:'credited'}]);
 await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','merge c1','start c2']);
});

test('a release-only claim runs at once as a single action, even next to an open window of the same author',async()=>{
 // c2 is a registered claim whose PR can no longer use it: its pass only releases the slot.
 const w=world([{},{author:1,releaseOnly:true,endsAtStart:'expired',reviewMs:30_000},{}]);
 let keysAsked=0;
 const claimKeys=w.options.claimKeys;
 const result=await drainOpenClaimPipeline({...w.options,claimKeys:async args=>{if(args.selected.id==='c2')keysAsked++;return claimKeys(args);}});
 assert.deepEqual(w.order(),['start c1','start c2','start c3','merge c1','merge c3']);
 assert.equal(keysAsked,0);
 assert.deepEqual(result.outcomes.find(o=>o.id==='c2'),{commentId:101,id:'c2',kind:'start',status:'completed'});
 assert.equal(w.maxOpen(),2,'the release opened no window');
});

test('at most three windows are open at once',async()=>{
 const w=world(Array.from({length:6},()=>({reviewMs:30_000})));
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(PIPELINE_MAX_DEPTH,3);
 assert.equal(w.maxOpen(),3);
 assert.equal(result.stopReason,'queue-empty');
 assert.equal(Object.values(w.statuses()).filter(status=>status==='credited').length,6);
 // The fourth claim starts only after a merge freed a slot; closed windows still go first.
 assert.deepEqual(w.order().slice(0,4),['start c1','start c2','start c3','merge c1']);
 assert.ok(w.order().indexOf('start c4')>w.order().indexOf('merge c1'));
});

test('a pass that starts after a crash merges the open windows it finds before anything else',async()=>{
 // Three claims were left provisional by an earlier job; their windows closed long ago.
 const w=world([{},{},{},{}],{clock:20*MIN,inFlight:[[0,3*MIN],[1,2*MIN],[2,4*MIN]]});
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['merge c2','merge c1','merge c3','start c4','merge c4']);
 assert.equal(result.stopReason,'queue-empty');
 assert.deepEqual(result.processedIds,[103]);
});

test('an open window left by an earlier job is never started again as a new claim',async()=>{
 // c1 was reviewed by a job that ended; its window is still open and this pass never started it.
 const w=world([{},{}],{clock:3*MIN,inFlight:[[0,7*MIN]]});
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c2','merge c1','merge c2']);
 assert.deepEqual(result.processedIds,[101]);
});

test('the primary claim deferred by the worker step is merged here and never started again',async()=>{
 const w=world([{},{}],{clock:3*MIN,inFlight:[[0,7*MIN]]});
 const result=await drainOpenClaimPipeline({...w.options,primaryCommentId:100});
 assert.deepEqual(w.order(),['start c2','merge c1','merge c2']);
 assert.deepEqual(result.processedIds,[100,101]);
});

test('starting stops when the job budget cannot cover a review, a window and the merges',async()=>{
 const reserve=WINDOW+PIPELINE_START_ALLOWANCE_MS+PIPELINE_MAX_DEPTH*PIPELINE_MERGE_ALLOWANCE_MS;
 // Budget leaves room to start c1 only; c2 would begin inside the reserve.
 const w=world([{},{}]);
 const result=await drainOpenClaimPipeline({...w.options,budgetMs:reserve+MIN});
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.equal(result.stopReason,'time-budget');
 assert.equal(w.statuses().c1,'credited');
 assert.equal(w.statuses().c2,undefined,'c2 stays queued for the next job');
});

test('a pass without the budget to wait and merge leaves the window open for the next job',async()=>{
 const w=world([{}],{clock:10*MIN,inFlight:[[0,14*MIN]]});
 const result=await drainOpenClaimPipeline({...w.options,jobStartMs:0,budgetMs:15*MIN});
 assert.deepEqual(w.order(),[]);
 assert.equal(result.stopReason,'time-budget');
 assert.equal(w.statuses().c1,'provisional');
 const spent=world([{}],{clock:10*MIN,inFlight:[[0,2*MIN]]});
 assert.equal((await drainOpenClaimPipeline({...spent.options,jobStartMs:0,budgetMs:10*MIN})).stopReason,'time-budget');
 assert.deepEqual(spent.order(),[]);
});

test('a temporary service failure stops the pass at once and leaves open windows resumable',async()=>{
 const w=world([{},{failStart:temporary('fetch failed')},{}]);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','start c2']);
 assert.equal(result.stopReason,'temporary-failure');
 assert.deepEqual(result.outcomes.map(o=>o.status),['window-open','temporary-error']);
 assert.equal(w.statuses().c1,'provisional');
 assert.equal(w.index.find(e=>e.id==='c1').needsResume,true);
});

test('an evidence conflict defers only that claim step',async()=>{
 const w=world([{failStart:new EvidenceChangedElsewhere()},{}]);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','start c2','merge c2']);
 assert.deepEqual(result.outcomes.map(o=>o.status),['deferred','window-open','completed']);
});

test('a claim failure does not stop the pass, and a failed merge pass is not repeated in the same job',async()=>{
 const w=world([{failMerge:Error('GitHub refused the merge')},{failStart:Error('Proof verifier rejected')},{author:1},{}]);
 const result=await drainOpenClaimPipeline(w.options);
 // c2 fails before registration; c3 shares c1's author and stays held because c1 never leaves the flight.
 assert.deepEqual(w.order(),['start c1','start c2','start c4','merge c1','merge c4']);
 assert.equal(w.events.filter(([kind,id])=>kind==='merge'&&id==='c1').length,1);
 assert.equal(w.statuses().c1,'provisional');
 assert.equal(w.statuses().c4,'credited');
 assert.equal(w.statuses().c3,undefined);
 assert.equal(result.stopReason,'queue-empty');
 assert.deepEqual(result.outcomes.filter(o=>o.status==='claim-error').map(o=>o.id),['c2','c1']);
});

test('a fatal configuration error propagates',async()=>{
 const w=world([{failStart:Error('Wrong enrolled operator')}]);
 await assert.rejects(drainOpenClaimPipeline(w.options),/Wrong enrolled operator/);
});

test('a claim that needs a Docker build ends new starts; open windows are still merged',async()=>{
 const w=world([{},{needsDocker:true},{}]);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.equal(result.stopReason,'needs-docker');
});

test('a claim reviewed again after a challenge gets a merge pass for its new window',async()=>{
 const w=world([{challengedOnce:true}]);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','merge c1','merge c1']);
 assert.equal(w.statuses().c1,'credited');
 assert.deepEqual(result.outcomes.map(o=>o.status),['window-open','window-open','completed']);
});

test('the per-job claim limit and the ResearchV6 requirement hold',async()=>{
 const w=world(Array.from({length:4},()=>({reviewMs:30_000})));
 const result=await drainOpenClaimPipeline({...w.options,maxClaims:2});
 assert.deepEqual(w.order(),['start c1','start c2','merge c1','merge c2']);
 assert.equal(result.stopReason,'batch-limit');
 await assert.rejects(drainOpenClaimPipeline({...w.options,problem:{...problem,deployment:{...deployment,protocolVersion:5}}}),/requires a ResearchV6 deployment/);
 await assert.rejects(drainOpenClaimPipeline({...w.options,executeClaim:undefined}),/executor callback required/);
});

test('waiting reads the evidence index sparingly and each open report once per change',async()=>{
 const w=world([{}]);
 await drainOpenClaimPipeline(w.options);
 // One window: the report is read when the window opens, never again while waiting.
 assert.equal(w.reads.reports,1);
 assert.ok(w.reads.index<=10,`index reads: ${w.reads.index}`);
});

// ---------------------------------------------------------------- pre-verification pending

// Adds a signing time (claim minutes after a fixed origin) and a mutable Docker/pending state to a world.
function preverifyWorld(specs,{signed,docker=[],pending=[],clock}={}){
 const w=world(specs,{clock});
 const state={docker:new Set(docker),pending:new Set(pending)};
 const log=[];
 const select=w.options.selectClaim;
 const createdAt=id=>new Date(Date.UTC(2026,11,7)+(signed?.[id]??Number(id.slice(1)))*MIN).toISOString();
 Object.assign(w.options,{
  selectClaim:async args=>{const next=await select(args);return next&&{...next,createdAt:createdAt(next.id)};},
  planBuild:async({selected})=>{log.push(`plan:${selected.id}`);return state.docker.has(selected.id)?{needs_lean:true}:{needs_lean:false};},
  preverifyPending:async selected=>{log.push(`pending:${selected.id}`);return state.pending.has(selected.id);},
 });
 return {...w,state,log};
}

test('a pending Docker claim is skipped, an earlier-signed ready claim starts, and a later-signed ready claim is held behind it',async()=>{
 const w=preverifyWorld([{},{},{}],{signed:{c1:5,c2:0,c3:9},docker:['c1'],pending:['c1']});
 const held=[];
 const result=await drainOpenClaimPipeline({...w.options,log:{log:line=>{if(/holds claim|skips claim/.test(line))held.push(line);},warn(){}}});
 assert.deepEqual(w.order(),['start c2','merge c2']);
 assert.equal(result.stopReason,'preverify-pending');
 assert.ok(held.some(line=>/skips claim 100 \(c1\)/.test(line)));
 assert.ok(held.some(line=>/holds claim 102 \(c3\) behind claim 100/.test(line)));
 assert.deepEqual(w.statuses(),{c2:'credited'});
 // After c2's merge nothing is open, so the pass idles for its whole allowance before ending.
 assert.ok(w.now()>=PIPELINE_PREVERIFY_IDLE_MS);
});

test('a later-signed ready claim is held behind a pending claim even when no window is open',async()=>{
 const w=preverifyWorld([{},{}],{signed:{c1:0,c2:5},docker:['c1'],pending:['c1']});
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),[]);
 assert.equal(result.stopReason,'preverify-pending');
 assert.deepEqual(result.processedIds,[]);
 // With no window open the pass idled for exactly its allowance before giving up.
 assert.equal(PIPELINE_PREVERIFY_IDLE_MS,10*MIN);
 assert.equal(w.now(),PIPELINE_PREVERIFY_IDLE_MS);
});

test('a pending claim is re-judged on every scan: once its plan needs no Docker it starts in the same pass',async()=>{
 const w=preverifyWorld([{},{}],{signed:{c1:5,c2:0},docker:['c1'],pending:['c1']});
 const execute=w.options.executeClaim;
 w.options.executeClaim=async args=>{
  const result=await execute(args);
  // c1's artifact arrives while c2 reviews.
  if(args.commentId===101&&args.candidate)w.state.docker.delete('c1');
  return result;
 };
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c2','start c1','merge c2','merge c1']);
 assert.equal(result.stopReason,'queue-empty');
 assert.deepEqual(w.statuses(),{c1:'credited',c2:'credited'});
});

test('a pending claim whose run ended without a result stops new starts with needs-docker on the next scan',async()=>{
 const w=preverifyWorld([{},{}],{signed:{c1:5,c2:0},docker:['c1'],pending:['c1']});
 const execute=w.options.executeClaim;
 w.options.executeClaim=async args=>{
  const result=await execute(args);
  if(args.commentId===101&&args.candidate)w.state.pending.delete('c1');
  return result;
 };
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c2','merge c2']);
 assert.equal(result.stopReason,'needs-docker');
});

test('a Docker claim that is not pending still ends starting with needs-docker',async()=>{
 const w=preverifyWorld([{},{needsDocker:true},{}],{docker:['c2']});
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.equal(result.stopReason,'needs-docker');
});

test('without a preverifyPending callback a Docker claim ends starting as before',async()=>{
 const w=world([{},{needsDocker:true}]);
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(result.stopReason,'needs-docker');
});

test('the pipeline reads the run list before the plan for each claim it judges',async()=>{
 const w=preverifyWorld([{},{}],{signed:{c1:5,c2:0},docker:['c1'],pending:['c1']});
 await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.log.slice(0,4),['pending:c1','plan:c1','pending:c2','plan:c2']);
 for(let index=0;index<w.log.length;index+=2){
  assert.match(w.log[index],/^pending:/);
  assert.equal(w.log[index+1],w.log[index].replace('pending:','plan:'));
 }
});

test('a not-pending claim with a no-Docker plan starts as usual',async()=>{
 const w=preverifyWorld([{},{}]);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','start c2','merge c1','merge c2']);
 assert.equal(result.stopReason,'queue-empty');
});

// ---------------------------------------------------------------- pre-verification: holds, bounds, idle

const countLog=(log,entry)=>log.filter(line=>line===entry).length;

test('with awaitingPreverify true the pre-verification holds are kept between scans and their claims are not planned again',async()=>{
 const run=async awaiting=>{
  const w=preverifyWorld([{},{},{}],{signed:{c1:5,c2:0,c3:9},docker:['c1'],pending:['c1']});
  const result=await drainOpenClaimPipeline({...w.options,preverifyIdleMs:0,...(awaiting?{awaitingPreverify:async()=>true}:{})});
  return {w,result};
 };
 const kept=await run(true),rejudged=await run(false);
 assert.deepEqual(kept.w.order(),['start c2','merge c2']);
 assert.deepEqual(rejudged.w.order(),['start c2','merge c2']);
assert.ok(countLog(kept.w.log,'plan:c3')<=countLog(rejudged.w.log,'plan:c3'));
 assert.ok(countLog(kept.w.log,'plan:c1')<countLog(rejudged.w.log,'plan:c1'),'c1 is not planned on every rescan while awaiting');
 assert.equal(kept.result.stopReason,'preverify-pending');
});

test('when awaitingPreverify turns false all pre-verification holds are dropped and judged again, so an arrived claim starts beside an open window',async()=>{
 const w=preverifyWorld([{},{}],{signed:{c1:5,c2:0},docker:['c1'],pending:['c1']});
 let waits=0,arrived=false;
 const wait=w.options.wait;
 w.options.wait=async ms=>{await wait(ms);waits++;if(waits===2){arrived=true;w.state.docker.delete('c1');}};
 const result=await drainOpenClaimPipeline({...w.options,awaitingPreverify:async()=>!arrived});
 assert.deepEqual(w.order(),['start c2','start c1','merge c2','merge c1']);
 assert.equal(result.stopReason,'queue-empty');
});

test('conflict holds are bounded at six per scan when no claim waits on pre-verification',async()=>{
 const w=preverifyWorld(Array.from({length:12},()=>({author:1})),{});
 let selects=0,atStart,atFirstWait;
 const select=w.options.selectClaim,execute=w.options.executeClaim,wait=w.options.wait;
 w.options.selectClaim=async args=>{selects++;return select(args);};
 w.options.executeClaim=async args=>{if(atStart===undefined&&args.candidate)atStart=selects;return execute(args);};
 w.options.wait=async ms=>{if(atFirstWait===undefined)atFirstWait=selects;return wait(ms);};
 await drainOpenClaimPipeline({...w.options,preverifyIdleMs:0});
 // One select started c1; the scan that followed held six conflicting claims and no more.
 assert.equal(atFirstWait-atStart,6);
});

test('a long foreground scan passes fifteen conflicts without two rescan sleeps and keeps every held key',async()=>{
 for(const chain of [false,true]){
  const prefix=Array.from({length:16},()=>({author:1}));
  prefix[6].ratchet='shared';
  const w=world([...prefix,...(chain?[{ratchet:'shared'},{dependencies:['c17']}]:[]),{}],{inFlight:[[0,WINDOW]]});
  const reads=[];
  await drainOpenClaimPipeline({...w.options,budgetMs:120*MIN,maxClaims:1,selectClaim:async args=>{
   const next=await w.options.selectClaim(args);
   reads.push(next.id);
   return next;
  }});
  assert.deepEqual(reads,w.claims.slice(1).map(c=>c.id));
  assert.deepEqual(w.events[0],['start',chain?'c19':'c17',0,1]);
  assert.equal(w.events[1][1],'c1');
  assert.equal(w.events[1][2],WINDOW+1500);
 }
});

test('the wider long scan is capped and excludes unknown conflicts and near settlements',async()=>{
 for(const [unknown,due,limit] of [[false,WINDOW,18],[true,WINDOW,6],[false,MIN,6]]){
  const rows=Array.from({length:25},()=>({author:1}));
  rows[4].unknownEvidence=unknown;
  const w=world(rows,{inFlight:[[0,due]]});
  let probes=0,firstWait;
  await drainOpenClaimPipeline({...w.options,budgetMs:120*MIN,maxClaims:1,
   selectClaim:args=>{probes++;return w.options.selectClaim(args);},
   wait:ms=>{firstWait??=probes;return w.options.wait(ms);}});
  assert.equal(firstWait,limit);
 }
});

for(const boundary of ['quota','settlement'])test('extended selection yields to '+boundary+' and reselects from live state',async()=>{
 const w=world([...Array.from({length:7},()=>({author:1})),{},{}],{inFlight:[[0,WINDOW]]});
 let crossed=false;
 const github={coreQuota:()=>({resource:'core',limit:5000,remaining:crossed&&boundary==='quota'?340:5000,reset:30})};
 await drainOpenClaimPipeline({...w.options,github,budgetMs:120*MIN,maxClaims:1,selectClaim:async args=>{
  const next=await w.options.selectClaim(args);
  if(!crossed&&next?.id==='c8'){
   crossed=true;
   w.claims[7].done=true;
   if(boundary==='settlement'){
    for(const c of w.claims.slice(1,7))c.done=true;
    await w.options.wait(WINDOW+1500);
   }
   args.checkBudget();
   assert.fail('must yield before another candidate read');
  }
  return next;
 }});
 assert.equal(crossed,true);
 if(boundary==='quota')assert.deepEqual(w.events[0],['start','c9',32_000,1]);
 else assert.deepEqual(w.order(),['merge c1','start c9','merge c9']);
});

test('eight pre-verification holds end the scan without needs-docker',async()=>{
 const ids=Array.from({length:10},(_,i)=>'c'+(i+1));
 const w=preverifyWorld(ids.map(()=>({})),{docker:ids,pending:ids});
 let selects=0;
 const select=w.options.selectClaim;
 w.options.selectClaim=async args=>{selects++;return select(args);};
 const result=await drainOpenClaimPipeline({...w.options,preverifyIdleMs:0});
 assert.equal(result.stopReason,'preverify-pending');
 assert.equal(selects,8);
 assert.deepEqual(w.order(),[]);
});

test('an unreadable run list behaves like not pending in the pipeline',async()=>{
 const w=preverifyWorld([{},{}],{signed:{c1:5,c2:0},docker:['c1']});
 w.options.preverifyPending=async()=>null;
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(w.order(),[],'c1 is first in the queue and nothing passes it');
 assert.equal(w.now(),0,'an unreadable list never idles');
});

test('idle: a claim whose artifact arrives while the pass idles is started in the same pass',async()=>{
 const w=preverifyWorld([{}],{docker:['c1'],pending:['c1']});
 let waits=0;
 const wait=w.options.wait;
 w.options.wait=async ms=>{await wait(ms);if(++waits===3)w.state.docker.delete('c1');};
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.ok(waits>=3);
 assert.equal(result.stopReason,'queue-empty');
 assert.deepEqual(w.statuses(),{c1:'credited'});
});

test('idle: the allowance runs out and the pass ends preverify-pending, never idling longer than the allowance',async()=>{
 const w=preverifyWorld([{}],{docker:['c1'],pending:['c1']});
 const waited=[];
 const wait=w.options.wait;
 w.options.wait=async ms=>{waited.push(ms);return wait(ms);};
 const result=await drainOpenClaimPipeline({...w.options,preverifyIdleMs:5*MIN});
 assert.equal(result.stopReason,'preverify-pending');
 assert.deepEqual(w.order(),[]);
 assert.ok(waited.length>1,'it rescanned while idling');
 assert.ok(waited.every(ms=>ms>=250&&ms<=60_000));
 const total=waited.reduce((sum,ms)=>sum+ms,0);
 assert.ok(total<=5*MIN,`idled ${total}`);
 assert.ok(total>=5*MIN-250,`idled ${total}`);
});

test('idle: a zero allowance ends the pass at once without waiting',async()=>{
 const w=preverifyWorld([{}],{docker:['c1'],pending:['c1']});
 let waits=0;
 const wait=w.options.wait;
 w.options.wait=async ms=>{waits++;return wait(ms);};
 const result=await drainOpenClaimPipeline({...w.options,preverifyIdleMs:0});
 assert.equal(result.stopReason,'preverify-pending');
 assert.equal(waits,0);
 assert.equal(w.now(),0);
});

test('idle: the pass stops idling when the job budget no longer allows starting a claim',async()=>{
 const reserve=WINDOW+PIPELINE_START_ALLOWANCE_MS+PIPELINE_MAX_DEPTH*PIPELINE_MERGE_ALLOWANCE_MS;
 const w=preverifyWorld([{}],{docker:['c1'],pending:['c1']});
 const result=await drainOpenClaimPipeline({...w.options,budgetMs:reserve+3*MIN});
 assert.equal(result.stopReason,'time-budget');
 assert.deepEqual(w.order(),[]);
 assert.ok(w.now()>=3*MIN&&w.now()<PIPELINE_PREVERIFY_IDLE_MS,`stopped at ${w.now()/MIN} minutes`);
});

test('idle: nothing idles when no claim waits on pre-verification',async()=>{
 const w=preverifyWorld([{needsDocker:true}],{docker:['c1']});
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(result.stopReason,'needs-docker');
 assert.equal(w.now(),0);
 const empty=preverifyWorld([]);
 assert.equal((await drainOpenClaimPipeline(empty.options)).stopReason,'queue-empty');
 assert.equal(empty.now(),0);
});


// ---------------------------------------------------------------- long worker job

const LONG=120*MIN;
// A preverifyWorld with a long budget; waits are recorded.
function longWorld(specs,config,overrides={}){
 const w=preverifyWorld(specs,config);
 const waited=[],wait=w.options.wait;
 Object.assign(w.options,{budgetMs:LONG,wait:async ms=>{waited.push(ms);return wait(ms);}},overrides);
 return {...w,waited};
}
const logsOf=lines=>({log:line=>lines.push(line),warn(){}});
const sum=list=>list.reduce((a,b)=>a+b,0);

test('long job constants and claim limits follow the budget',()=>{
 assert.equal(PIPELINE_LONG_RUN_MIN_BUDGET_MS,120*MIN);
 assert.equal(PIPELINE_LONG_IDLE_MS,15*MIN);
 assert.equal(PIPELINE_IDLE_POLL_MS,2*MIN);
 assert.equal(PIPELINE_END_CHECK_MS,5*MIN);
 assert.deepEqual([45,60,119,120,180,240,300].map(m=>pipelineMaxClaims(m*MIN)),[12,12,12,24,36,48,60]);
 assert.deepEqual([45,60,119,120,180,240,300].map(m=>pipelineLongRun(m*MIN)),[false,false,false,true,true,true,true]);
 assert.equal(pipelineLongRun(undefined),false);
 assert.equal(pipelineLongRun(NaN),false);
});

test('default job: an empty queue ends at once and neither sweepCanTake nor endEarly is called',async()=>{
 const w=preverifyWorld([]);
 const calls=[];
 const result=await drainOpenClaimPipeline({...w.options,sweepCanTake:async()=>{calls.push('sweep');return true;},endEarly:async()=>{calls.push('pin');return true;}});
 assert.equal(result.stopReason,'queue-empty');
 assert.equal(w.now(),0);
 assert.deepEqual(calls,[]);
});

test('default job: a needs-Docker head ends starts with needs-docker even when sweepCanTake would say true',async()=>{
 const w=preverifyWorld([{},{}],{docker:['c1'],signed:{c1:0,c2:5}});
 const calls=[];
 const result=await drainOpenClaimPipeline({...w.options,sweepCanTake:async()=>{calls.push('sweep');return true;},endEarly:async()=>{calls.push('pin');return true;}});
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(w.order(),[]);
 assert.equal(w.now(),0);
 assert.deepEqual(calls,[]);
});

test('default job with a running pre-verification keeps the old 10-minute wait, not the long idle',async()=>{
 const w=longWorld([{}],{docker:['c1'],pending:['c1']},{budgetMs:60*MIN});
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(result.stopReason,'preverify-pending');
 assert.equal(w.now(),PIPELINE_PREVERIFY_IDLE_MS);
});

test('long job, empty queue: waits idleMs in total, rescans every idlePollMs, then ends queue-empty',async()=>{
 const w=longWorld([]);
 const scanAt=[];
 const select=w.options.selectClaim;
 w.options.selectClaim=async args=>{scanAt.push(w.now());return select(args);};
 const lines=[];
 const result=await drainOpenClaimPipeline({...w.options,log:logsOf(lines)});
 assert.equal(result.stopReason,'queue-empty');
 assert.equal(sum(w.waited),PIPELINE_LONG_IDLE_MS);
 assert.equal(w.now(),PIPELINE_LONG_IDLE_MS);
 assert.ok(w.waited.every(ms=>ms>=250&&ms<=60_000));
 // A scan at once, then never sooner than idlePollMs after the last, up to the end of the idle time.
 assert.equal(scanAt[0],0);
 for(let i=1;i<scanAt.length;i++)assert.ok(scanAt[i]-scanAt[i-1]>=PIPELINE_IDLE_POLL_MS,`scans at ${scanAt}`);
 assert.ok(scanAt.at(-1)>=PIPELINE_LONG_IDLE_MS-PIPELINE_IDLE_POLL_MS,`scans at ${scanAt}`);
 assert.ok(lines.some(line=>/long job, 120m budget, up to 24 claims/.test(line)));
});

test('longRun option turns the long mode on for a short budget, and idleMs/idlePollMs are honoured',async()=>{
 const w=longWorld([],undefined,{budgetMs:60*MIN});
 const scanAt=[];
 const select=w.options.selectClaim;
 w.options.selectClaim=async args=>{scanAt.push(w.now());return select(args);};
 const result=await drainOpenClaimPipeline({...w.options,longRun:true,idleMs:6*MIN,idlePollMs:3*MIN});
 assert.equal(result.stopReason,'queue-empty');
 assert.equal(sum(w.waited),6*MIN);
 assert.deepEqual(scanAt.slice(0,2),[0,3*MIN]);
 assert.ok(scanAt.length<=3,`scans at ${scanAt}`);
 // And longRun false switches off a long budget.
 const off=longWorld([]);
 assert.equal((await drainOpenClaimPipeline({...off.options,longRun:false})).stopReason,'queue-empty');
 assert.equal(off.now(),0);
});

test('long job: a claim that appears during the idle wait is started, and a full idle period follows its step',async()=>{
 // c1 ends at its start with no window, so no merge step could reset the idle counter.
 const w=longWorld([{endsAtStart:'rejected'}]);
 const select=w.options.selectClaim;
 w.options.selectClaim=async args=>w.now()<6*MIN?null:select(args);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1']);
 assert.equal(result.stopReason,'queue-empty');
 const startedAt=w.events[0][2];
 assert.ok(startedAt>=6*MIN&&startedAt<8*MIN,`started at ${startedAt/MIN}`);
 const stepEnd=startedAt+2*MIN;
 // After the step the pass waits a whole idle period again (more than idleMs since the claim appeared).
 assert.ok(w.now()-stepEnd>=PIPELINE_LONG_IDLE_MS,`ended ${(w.now()-stepEnd)/MIN} min after the step`);
 assert.ok(w.now()-stepEnd<=PIPELINE_LONG_IDLE_MS+PIPELINE_IDLE_POLL_MS);
});

test('long job: a claim that appears during the idle wait and opens a window is merged, and a full idle period follows',async()=>{
 const w=longWorld([{}]);
 const select=w.options.selectClaim;
 w.options.selectClaim=async args=>w.now()<5*MIN?null:select(args);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.equal(result.stopReason,'queue-empty');
 const mergeEnd=w.events[1][2]+MIN;
 assert.ok(w.now()-mergeEnd>=PIPELINE_LONG_IDLE_MS);
 assert.ok(w.now()-mergeEnd<=PIPELINE_LONG_IDLE_MS+PIPELINE_IDLE_POLL_MS);
});

test('long job, needs-Docker head with the sweep able to take it: held, nothing passes it, started in queue order once it needs no Docker',async()=>{
 const w=longWorld([{},{}],{docker:['c1'],signed:{c1:0,c2:5}});
 const lines=[];
 const swept=[];
 // The sweep can take c1 until its result is there, which is also when c1 needs no Docker.
 w.options.sweepCanTake=async selected=>{swept.push(selected.id);return w.state.docker.has(selected.id);};
 const wait=w.options.wait;
 w.options.wait=async ms=>{await wait(ms);if(w.now()>=MIN)w.state.docker.delete('c1');};
 const result=await drainOpenClaimPipeline({...w.options,log:logsOf(lines)});
 // c2 did not start while c1 waited; once c1 needs no Docker both start in queue order.
 assert.deepEqual(w.order(),['start c1','start c2','merge c1','merge c2']);
 assert.ok(w.events[0][2]>=MIN,'c1 started after the wait, not at once');
 assert.equal(result.stopReason,'queue-empty');
 assert.deepEqual(swept,['c1'],'the fresh plan sees the delivered result without another probe');
 assert.equal(lines.filter(line=>/Pipeline waits at claim 100 \(c1\)/.test(line)).length,1);
});

test('long job, needs-Docker head the sweep never delivers: ends after one rescan with needs-docker and logs the wait once',async()=>{
 const w=longWorld([{},{}],{docker:['c1'],signed:{c1:0,c2:5}});
 const lines=[];
 w.options.sweepCanTake=async()=>true;
 const result=await drainOpenClaimPipeline({...w.options,log:logsOf(lines)});
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(w.order(),[]);
 assert.equal(sum(w.waited),MIN);
 assert.equal(w.now(),MIN);
 const waitsLogged=lines.filter(line=>/Pipeline waits at claim/.test(line));
 assert.equal(waitsLogged.length,1,'one line, not one per scan');
 assert.match(waitsLogged[0],/claim 100 \(c1\)/);
});

test('long job: a later active verification cannot extend the sweep wait at an earlier Docker claim',async()=>{
 // VE #1169, two ready claims, #1300 running, four more waiting for Docker.
 const w=longWorld(Array.from({length:8},()=>({})),{docker:['c1','c4','c5','c6','c7','c8'],pending:['c4']});
 const lines=[],probes=[];
 const result=await drainOpenClaimPipeline({...w.options,log:logsOf(lines),
  awaitingPreverify:async item=>item.id==='c4'&&w.now()<13*MIN,
  sweepCanTake:async item=>{probes.push(item.id);return true;}});
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(w.order(),[]);
 assert.deepEqual(probes,['c1','c1']);
 assert.deepEqual(w.waited,[MIN]);
 assert.equal(lines.filter(line=>/behind claim 100: awaiting sweep pickup/.test(line)).length,2);
 assert.ok(lines.some(line=>/skips claim 103/.test(line)));
 assert.ok(lines.some(line=>/sleeping 60000ms for sweep pickup of claim\(s\) 100/.test(line)));
 assert.ok(lines.some(line=>/FIFO claim 100/.test(line)));
});

test('long job: time spent scanning behind the unclaimed sweep counts toward its deadline',async()=>{
 for(const scanMs of [23_000,75_000]){
  const w=longWorld([{},{}],{docker:['c1']});
  const keys=w.options.claimKeys;
  let scanned=false;
  const result=await drainOpenClaimPipeline({...w.options,sweepCanTake:async()=>true,claimKeys:async args=>{
   if(!scanned){scanned=true;await w.options.wait(scanMs);}
   return keys(args);
  }});
  assert.equal(result.stopReason,'needs-docker');
  assert.equal(w.now(),Math.max(scanMs,MIN));
  assert.deepEqual(w.order(),[]);
  assert.equal(countLog(w.log,'plan:c1'),2);
 }
});

test('long job: sweep expiry preserves an earlier active claim, signed rejections and settlement',async()=>{
 const rejected={signedRejection:true,failStart:Error('Proof verifier rejected: invalid import')};
 const w=longWorld([{},rejected,{},{}],{signed:{c1:10,c2:12,c3:5,c4:13},docker:['c1','c3'],pending:['c3']});
 const wait=w.options.wait;
 w.options.wait=async ms=>{
  await wait(ms);
  if(w.now()>=4*MIN){w.state.pending.delete('c3');w.state.docker.delete('c3');}
 };
 const result=await drainOpenClaimPipeline({...w.options,sweepCanTake:async()=>true,awaitingPreverify:async item=>w.state.pending.has(item.id)});
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(w.order(),['start c2','start c3','merge c3']);
 assert.deepEqual(w.expected,[[101,true]]);
 assert.equal(w.statuses().c3,'credited');
});

test('long job, needs-Docker head with sweepCanTake false or throwing: old behaviour, needs-docker at once, no idle',async()=>{
 for(const sweepCanTake of [async()=>false,async()=>{throw Error('boom');},()=>Promise.reject(Error('rejected'))]){
  const w=longWorld([{},{}],{docker:['c1'],signed:{c1:0,c2:5}});
  const result=await drainOpenClaimPipeline({...w.options,sweepCanTake});
  assert.equal(result.stopReason,'needs-docker');
  assert.deepEqual(w.order(),[]);
  assert.equal(w.now(),0);
  assert.deepEqual(w.waited,[]);
 }
});

for(const readAhead of [false,true]){
 test(`long job: older signed work passes an unavailable Docker claim (read-ahead ${readAhead})`,async()=>{
  const w=longWorld([{},{},{},{}],{docker:['c1'],signed:{c1:10,c2:12,c3:8,c4:10}});
  const result=await drainOpenClaimPipeline({...w.options,readAhead,sweepCanTake:async()=>false,
   executeClaim:async args=>{await new Promise(resolve=>setImmediate(resolve));return w.options.executeClaim(args);}});
  assert.deepEqual(w.order(),['start c3','merge c3']);
  assert.equal(result.stopReason,'needs-docker');
  assert.deepEqual(result.processedIds,[102]);
 });
}

test('long job: the Docker lookahead lists PRs once per scan and refreshes after starting work',async()=>{
 const w=longWorld([{},{},{}],{docker:['c1'],signed:{c1:10,c2:12,c3:8}});
 let lists=0;
 const client={request:async()=>{lists++;return [];}};
 const scans=new Map();
 const result=await drainOpenClaimPipeline({...w.options,selectClaim:async args=>{
  await args.listPulls(client,'research',1);
  scans.set(args.listPulls,1+(scans.get(args.listPulls)||0));
  return w.options.selectClaim(args);
 }});
 assert.equal(result.stopReason,'needs-docker');
 assert.equal(lists,scans.size);
 assert.ok(lists>=2);
 assert.equal([...scans.values()][0],3);
 assert.deepEqual(w.order(),['start c3','merge c3']);
});

test('one foreground index per turn covers selection and sweep probes, refreshed after a write',async()=>{
 const w=longWorld([{},{},{}],{docker:['c1'],signed:{c1:10,c2:12,c3:8}});
 const seen=[],probes=[];
 const result=await drainOpenClaimPipeline({...w.options,selectClaim:async args=>{
  const index=await args.readEvidence('index.json');
  seen.push([w.reads.index,index.entries[0]?.status]);
  return w.options.selectClaim(args);
 },sweepCanTake:async(selected,read)=>{
  const index=await read('index.json');
  probes.push([w.reads.index,index.entries[0]?.status]);
  return false;
 }});
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(seen.slice(0,3),[[1,undefined],[1,undefined],[1,undefined]]);
 assert.deepEqual(probes.slice(0,2),[[1,undefined],[2,'provisional']]);
 assert.deepEqual(w.order(),['start c3','merge c3']);
});

test('long job: closing a conflicting window unblocks earlier work behind an unavailable Docker claim',async()=>{
 const w=longWorld([{},{},{author:1}],{docker:['c2'],signed:{c1:0,c2:10,c3:5}});
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','merge c1','start c3','merge c3']);
 assert.equal(result.stopReason,'needs-docker');
});

test('long job: an earlier verification can unblock work but a later verification cannot delay the Docker handoff',async()=>{
 const w=longWorld([{},{},{}],{docker:['c1','c2','c3'],pending:['c2','c3'],signed:{c1:10,c2:15,c3:5}});
 const wait=w.options.wait;
 w.options.wait=async ms=>{
  await wait(ms);
  if(w.now()>=4*MIN){w.state.pending.delete('c3');w.state.docker.delete('c3');}
 };
 w.options.awaitingPreverify=async item=>w.state.pending.has(item.id);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c3','merge c3']);
 assert.ok(w.events[0][2]>=4*MIN);
 assert.ok(w.now()<4*MIN+PIPELINE_LONG_IDLE_MS);
 assert.equal(result.stopReason,'needs-docker');
});

test('long job: an unavailable Docker claim does not block release work or a signed rejection',async()=>{
 const rejected={signedRejection:true,failStart:Error('Proof verifier rejected: invalid import')};
 const w=longWorld([{},{releaseOnly:true,endsAtStart:'expired'},rejected,{}],{docker:['c1']});
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c2','start c3']);
 assert.deepEqual(w.expected,[[102,true]]);
 assert.equal(result.stopReason,'needs-docker');
});

test('long job: foreground sees Docker evidence that arrived after a speculative scan',async()=>{
 const w=longWorld([{},{},{}],{docker:['c1'],signed:{c1:10,c2:5,c3:15}});
 const result=await drainOpenClaimPipeline({...w.options,readAhead:true,
  executeClaim:async args=>{
   await new Promise(resolve=>setImmediate(resolve));
   if(args.commentId===101)w.state.docker.delete('c1');
   return w.options.executeClaim(args);
  }});
 assert.deepEqual(w.order(),['start c2','start c1','start c3','merge c2','merge c1','merge c3']);
 assert.equal(result.stopReason,'queue-empty');
});

test('long job: the unavailable Docker lookahead stays within the verification hold limit',async()=>{
 const w=longWorld(Array.from({length:15},()=>({})),{docker:['c1']});
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),[]);
 assert.equal(w.log.filter(line=>line.startsWith('plan:')).length,8);
 assert.equal(w.now(),0);
 assert.equal(result.stopReason,'needs-docker');
});

test('long job, needs-Docker head after a started claim: the open window is still merged, then the job ends needs-docker without idling',async()=>{
 const w=longWorld([{},{}],{docker:['c2'],signed:{c1:0,c2:5}});
 w.options.sweepCanTake=async()=>false;
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.equal(result.stopReason,'needs-docker');
 assert.ok(w.now()-w.events.at(-1)[2]<=2*MIN,`ended ${(w.now()-w.events.at(-1)[2])/MIN} min after the merge began`);
});

test('long job: the sweep no longer able to take the waited-for head (it tried and left no result) ends the wait at the next look',async()=>{
 const w=longWorld([{}],{docker:['c1']});
 const result=await drainOpenClaimPipeline({...w.options,sweepCanTake:async()=>w.now()<MIN});
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(w.order(),[]);
 assert.ok(w.now()>=MIN&&w.now()<=MIN+PIPELINE_IDLE_POLL_MS,`ended at ${w.now()/MIN} minutes`);
});

test('long job: when the sweep takes the waited-for head its run is waited for past idleMs, and the claim is then started',async()=>{
 const w=longWorld([{}],{docker:['c1']});
 const wait=w.options.wait;
 // The sweep takes c1 at one minute; its run ends at 32 with a result.
 w.options.wait=async ms=>{
  await wait(ms);
  if(w.now()>=MIN&&w.now()<32*MIN)w.state.pending.add('c1');
  if(w.now()>=32*MIN){w.state.pending.delete('c1');w.state.docker.delete('c1');}
 };
 const result=await drainOpenClaimPipeline({...w.options,sweepCanTake:async()=>!w.state.pending.has('c1')&&w.now()<MIN});
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.ok(w.events[0][2]>=32*MIN&&w.events[0][2]<=32*MIN+PIPELINE_IDLE_POLL_MS,`started at ${w.events[0][2]/MIN}`);
 assert.equal(result.stopReason,'queue-empty');
});

test('long mode comes from the environment when no budget is passed',async()=>{
 const w=longWorld([]);
 delete w.options.budgetMs;
 const result=await drainOpenClaimPipeline({...w.options,env:{...w.options.env,OPEN_WORKER_BUDGET_MINUTES:'120'}});
 assert.equal(result.stopReason,'queue-empty');
 assert.equal(w.now(),PIPELINE_LONG_IDLE_MS);
 const short=longWorld([]);
 delete short.options.budgetMs;
 await drainOpenClaimPipeline({...short.options,env:{...short.options.env,OPEN_WORKER_BUDGET_MINUTES:''}});
 assert.equal(short.now(),0);
});

test('long job: a pre-verification run that is going is waited for past idleMs, and its claim is then started',async()=>{
 const w=longWorld([{}],{docker:['c1'],pending:['c1']});
 // The run ends after 31 minutes, twice the idle limit.
 const wait=w.options.wait;
 w.options.wait=async ms=>{await wait(ms);if(w.now()>=31*MIN){w.state.pending.delete('c1');w.state.docker.delete('c1');}};
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.equal(result.stopReason,'queue-empty');
 assert.ok(w.now()>=31*MIN+PIPELINE_LONG_IDLE_MS,'a full idle period follows the claim');
});

test('long job: a run that ends without a result has one sweep rescan available',async()=>{
 const w=longWorld([{}],{docker:['c1'],pending:['c1']});
 const wait=w.options.wait;
 // The run ends at 20 minutes and leaves nothing; the sweep can still take the claim but never does.
 w.options.wait=async ms=>{await wait(ms);if(w.now()>=20*MIN)w.state.pending.delete('c1');};
 const result=await drainOpenClaimPipeline({...w.options,sweepCanTake:async()=>true});
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(w.order(),[]);
 assert.equal(w.now(),21*MIN);
});

test('long job: a run that is gone without a result, at a claim the sweep cannot take, ends the job needs-docker at the next look',async()=>{
 const w=longWorld([{}],{docker:['c1'],pending:['c1']});
 const wait=w.options.wait;
 // The run ends at 20 minutes and leaves nothing; the sweep cannot take the claim.
 w.options.wait=async ms=>{await wait(ms);if(w.now()>=20*MIN)w.state.pending.delete('c1');};
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(w.order(),[]);
 assert.ok(w.now()>=20*MIN&&w.now()<=22*MIN,`ended at ${w.now()/MIN} minutes`);
});

test('long job: a run that never ends is waited for until the budget allows no further start',async()=>{
 const w=longWorld([{}],{docker:['c1'],pending:['c1']});
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(result.stopReason,'time-budget');
 assert.deepEqual(w.order(),[]);
 const reserve=WINDOW+PIPELINE_START_ALLOWANCE_MS+PIPELINE_MAX_DEPTH*PIPELINE_MERGE_ALLOWANCE_MS;
 assert.ok(w.now()>=LONG-reserve-MIN&&w.now()<=LONG-reserve+MIN,`ended at ${w.now()/MIN} minutes`);
});

test('long job: the sweep is asked about the head claim only; a Docker claim behind it waits unasked',async()=>{
 const w=longWorld([{},{},{}],{signed:{c1:0,c2:5,c3:9},docker:['c1','c2']});
 const asked=[];
 const wait=w.options.wait;
 w.options.wait=async ms=>{await wait(ms);if(w.now()>=MIN)w.state.docker.delete('c1');};
 const result=await drainOpenClaimPipeline({...w.options,idleMs:6*MIN,sweepCanTake:async selected=>{asked.push(selected.id);return selected.id==='c1'&&w.state.docker.has('c1');}});
 // c1 is started once its result is there; c2 is then the head, the sweep cannot take it, starts stop.
 assert.deepEqual(w.order().filter(line=>line.startsWith('start')),['start c1']);
 assert.equal(result.stopReason,'needs-docker');
 assert.ok(asked.includes('c1'));
 assert.equal(asked.filter(id=>id==='c2').length,1,'c2 is asked about once, when it is the head');
 assert.ok(asked.indexOf('c2')>asked.lastIndexOf('c1'));
});

test('long job: a probe that throws synchronously counts as no',async()=>{
 const w=longWorld([{}],{docker:['c1']});
 const result=await drainOpenClaimPipeline({...w.options,sweepCanTake:()=>{throw Error('sync');},endEarly:()=>{throw Error('sync');}});
 assert.equal(result.stopReason,'needs-docker');
 assert.equal(w.now(),0);
});

test('long job: a reason to end early from the start starts no claim and is the stop reason',async()=>{
 const w=longWorld([{},{}]);
 let calls=0;
 const result=await drainOpenClaimPipeline({...w.options,endEarly:async()=>{calls++;return 'config-changed';}});
 assert.equal(result.stopReason,'config-changed');
 assert.deepEqual(w.order(),[]);
 assert.equal(w.now(),0,'no idle wait after the pin changed');
 assert.equal(calls,1);
});

test('long job: a reason to end early while a window is open starts nothing more, still merges, then ends',async()=>{
 const w=longWorld([{},{},{}]);
 let calls=0;
 const result=await drainOpenClaimPipeline({...w.options,endCheckMs:MIN,
  endEarly:async()=>{calls++;return w.events.some(e=>e[0]==='start')?'federation-waiting':null;}});
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.equal(result.stopReason,'federation-waiting');
 assert.deepEqual(w.statuses(),{c1:'credited'});
 assert.ok(w.now()-w.events.at(-1)[2]<=2*MIN,'no idle wait after the last merge');
});

test('long job: an endEarly that throws, or answers anything but a reason, counts as no',async()=>{
 for(const endEarly of [async()=>{throw Error('api down');},()=>Promise.reject(Error('rejected')),async()=>true,async()=>'',async()=>({})]){
  const w=longWorld([{}]);
  const result=await drainOpenClaimPipeline({...w.options,endEarly});
  assert.deepEqual(w.order(),['start c1','merge c1']);
  assert.equal(result.stopReason,'queue-empty');
 }
});

test('long job: the pin is not checked more often than endCheckMs, and not at all once starting has stopped',async()=>{
 const w=longWorld([{},{},{}]);
 const at=[];
 const result=await drainOpenClaimPipeline({...w.options,endEarly:async()=>{at.push(w.now());return false;}});
 assert.equal(result.stopReason,'queue-empty');
 assert.ok(at.length>=3);
 for(let i=1;i<at.length;i++)assert.ok(at[i]-at[i-1]>=PIPELINE_END_CHECK_MS,`checks at ${at}`);
 // A job that stopped starting (c2 needs Docker) still has c1's window to wait for and
 // merge, minutes later, and asks no more.
 const d=longWorld([{},{}],{docker:['c2'],signed:{c1:0,c2:5}});
 const calls=[];
 const stopped=await drainOpenClaimPipeline({...d.options,endCheckMs:MIN,endEarly:async()=>{calls.push(d.now());return false;}});
 assert.equal(stopped.stopReason,'needs-docker');
 assert.deepEqual(d.order(),['start c1','merge c1']);
 const mergeAt=d.events.at(-1)[2];
 assert.ok(calls.length>=1&&calls.length<=2,`checks at ${calls}`);
 assert.ok(mergeAt-calls.at(-1)>=3*MIN,`last check at ${calls.at(-1)/MIN}, merge at ${mergeAt/MIN}`);
});

test('claim limit: a long job does not stop at 12 claims, a default job stops at 12 with batch-limit',async()=>{
 const specs=()=>Array.from({length:15},()=>({reviewMs:30_000}));
 const long=longWorld(specs());
 const longResult=await drainOpenClaimPipeline(long.options);
 assert.equal(long.events.filter(e=>e[0]==='start').length,15);
 assert.equal(longResult.stopReason,'queue-empty');
 const short=world(specs());
 const shortResult=await drainOpenClaimPipeline(short.options);
 assert.equal(short.events.filter(e=>e[0]==='start').length,PIPELINE_MAX_CLAIMS);
 assert.equal(shortResult.stopReason,'batch-limit');
 // A long job stops at its own limit.
 const capped=longWorld(Array.from({length:30},()=>({reviewMs:30_000})));
 const cappedResult=await drainOpenClaimPipeline(capped.options);
 assert.equal(capped.events.filter(e=>e[0]==='start').length,24);
 assert.equal(cappedResult.stopReason,'batch-limit');
 assert.ok(capped.now()-capped.events.at(-1)[2]<=2*MIN,'no idle wait once the limit is reached');
 // An explicit maxClaims wins.
 const explicit=longWorld(specs());
 await drainOpenClaimPipeline({...explicit.options,maxClaims:3});
 assert.equal(explicit.events.filter(e=>e[0]==='start').length,3);
});

test('long job keeps the budget reserves: no start with less than the start reserve left, time-budget',async()=>{
 const reserve=WINDOW+PIPELINE_START_ALLOWANCE_MS+PIPELINE_MAX_DEPTH*PIPELINE_MERGE_ALLOWANCE_MS;
 // Remaining just under the reserve.
 const late=longWorld([{}],{clock:LONG-reserve+1,});
 const result=await drainOpenClaimPipeline({...late.options,jobStartMs:0});
 assert.equal(result.stopReason,'time-budget');
 assert.deepEqual(late.order(),[]);
 assert.equal(late.now(),LONG-reserve+1,'no idle wait either');
 // With a queue that is empty, the idle wait ends early once the reserve is reached.
 const idle=longWorld([],{clock:LONG-reserve-5*MIN});
 const idleResult=await drainOpenClaimPipeline({...idle.options,jobStartMs:0});
 assert.equal(idleResult.stopReason,'time-budget');
 assert.ok(idle.now()>=LONG-reserve-5*MIN+5*MIN-60_000&&idle.now()<LONG-reserve-5*MIN+PIPELINE_LONG_IDLE_MS);
});

// ---------------------------------------------------------------- long worker job: skips, sweep states, merge retry, reconciliation

// Like open-select: a claim seen the first time is added to the skip set (its wallet submission
// is not there yet) and is passed over while the set holds it.
function skipOnFirstSight(w,id=100){
 const select=w.options.selectClaim,seen=[];
 w.options.selectClaim=async args=>{
  if(!seen.length)args.skipCommentIds.add(id);
  seen.push([w.now(),args.skipCommentIds.has(id)]);
  return select({...args,excludeCommentIds:new Set([...args.excludeCommentIds,...args.skipCommentIds])});
 };
 return seen;
}

test('long job: a skip that stays is asked about every skipRefreshMs while it is young, then once in skipFullMs',async()=>{
 // The claim stays skipped (its wallet submission never arrives): every look puts it back.
 const w=longWorld([{}]);
 const looks=[];
 w.options.selectClaim=async args=>{
  if(!args.skipCommentIds.has(100)){looks.push(w.now());args.skipCommentIds.add(100);}
  return null;
 };
 await drainOpenClaimPipeline({...w.options,idleMs:100*MIN,skipRefreshMs:5*MIN,skipYoungMs:15*MIN,skipFullMs:60*MIN});
 const within=(from,to)=>looks.filter(at=>at>=from&&at<to).length;
 assert.equal(looks[0],0);
 assert.ok(within(1,22*MIN)>=3&&within(1,22*MIN)<=4,`young looks at ${looks.map(at=>at/MIN)}`);
 assert.equal(within(22*MIN,60*MIN),0,`an old skip is left alone: ${looks.map(at=>at/MIN)}`);
 assert.equal(within(60*MIN,66*MIN),1,`every skip is asked about once in skipFullMs: ${looks.map(at=>at/MIN)}`);
 assert.equal(within(66*MIN,100*MIN),0);
});

test('long job skip constants',()=>{
 assert.equal(PIPELINE_SKIP_REFRESH_MS,5*MIN);
 assert.equal(PIPELINE_MERGE_RETRY_MS,10*MIN);
 assert.equal(PIPELINE_MERGE_PASSES,3);
 assert.equal(PIPELINE_RECONCILE_MS,60*MIN);
});

test('long job: a skipped claim is looked at again once skipRefreshMs has passed, and is started',async()=>{
 const w=longWorld([{endsAtStart:'rejected'}]);
 const seen=skipOnFirstSight(w);
 const result=await drainOpenClaimPipeline(w.options);
 assert.deepEqual(w.order(),['start c1']);
 assert.equal(result.stopReason,'queue-empty');
 const startedAt=w.events[0][2];
 assert.ok(startedAt>=PIPELINE_SKIP_REFRESH_MS&&startedAt<=PIPELINE_SKIP_REFRESH_MS+PIPELINE_IDLE_POLL_MS,`started at ${startedAt/MIN}`);
 // Scans before the refresh still saw the skip.
 assert.ok(seen.filter(([at])=>at>0&&at<PIPELINE_SKIP_REFRESH_MS).every(([,skipped])=>skipped));
 // skipRefreshMs is honoured.
 const slow=longWorld([{endsAtStart:'rejected'}]);
 skipOnFirstSight(slow);
 await drainOpenClaimPipeline({...slow.options,skipRefreshMs:9*MIN});
 assert.ok(slow.events[0][2]>=9*MIN&&slow.events[0][2]<=9*MIN+PIPELINE_IDLE_POLL_MS,`started at ${slow.events[0][2]/MIN}`);
});

test('default job: the skip sets are never cleared, so a skipped claim is not started however long windows stay open',async()=>{
 const w=world([{},{},{},{},{},{},{}]);
 const seen=skipOnFirstSight(w);
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(result.stopReason,'queue-empty');
 assert.ok(!w.order().includes('start c1'));
 assert.deepEqual(w.order().filter(line=>line.startsWith('start')),['start c2','start c3','start c4','start c5','start c6','start c7']);
 const late=seen.filter(([at])=>at>=PIPELINE_SKIP_REFRESH_MS);
 assert.ok(late.length>=2,`scans at ${seen.map(([at])=>at/MIN)}`);
 assert.ok(seen.every(([,skipped])=>skipped),'every scan still sees the skip');
});

test('the intake answers cached by the drain: a long job asks again for a missing submission after skipRefreshMs, a default job never',async()=>{
 const candidate={commentId:100,claim:{pr:100,wallet:'0xAbC',submission_path:'research/submissions/c1.json'}};
 const run=async(w,options={})=>{
  const asked=[];
  const select=w.options.selectClaim;
  w.options.selectClaim=async args=>{
   const there=await args.intake.has(candidate);
   return select(there?args:{...args,excludeCommentIds:new Set([...args.excludeCommentIds,100])});
  };
  // The wallet submission arrives one minute into the job.
  const intake={has:async()=>{asked.push(w.now());return w.now()>=MIN;}};
  const result=await drainOpenClaimPipeline({...w.options,intake,...options});
  return {asked,result};
 };
 const long=longWorld([{endsAtStart:'rejected'}]);
 const {asked}=await run(long);
 assert.equal(asked.length,2,`asked at ${asked.map(at=>at/MIN)}`);
 assert.equal(asked[0],0);
 assert.ok(asked[1]>=PIPELINE_SKIP_REFRESH_MS&&asked[1]<=PIPELINE_SKIP_REFRESH_MS+PIPELINE_IDLE_POLL_MS);
 assert.deepEqual(long.order(),['start c1']);
 assert.equal(long.events[0][2],asked[1]);
 const short=world([{},{},{},{},{},{},{}]);
 const shortRun=await run(short);
 assert.deepEqual(shortRun.asked,[0],'the cached no is never asked again');
 assert.ok(short.now()>PIPELINE_SKIP_REFRESH_MS);
 assert.ok(!short.order().includes('start c1'));
});

test('long job: a head claim the sweep is pre-verifying is waited for past idleMs without idle time, logged once, then started',async()=>{
 const w=longWorld([{}],{docker:['c1']});
 const lines=[];
 const wait=w.options.wait;
 w.options.wait=async ms=>{await wait(ms);if(w.now()>=30*MIN)w.state.docker.delete('c1');};
 const result=await drainOpenClaimPipeline({...w.options,log:logsOf(lines),sweepCanTake:async()=>w.now()<30*MIN?'running':false});
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.equal(result.stopReason,'queue-empty');
 assert.ok(w.events[0][2]>=30*MIN&&w.events[0][2]<=30*MIN+PIPELINE_IDLE_POLL_MS,`started at ${w.events[0][2]/MIN}`);
 assert.equal(lines.filter(line=>/Pipeline waits at claim 100 \(c1\): the sweep is pre-verifying it now/.test(line)).length,1);
 assert.equal(lines.filter(line=>/Pipeline waits at claim/.test(line)).length,1);
});

test('long job: a sweep run that ends without a result, at a claim that still needs Docker, ends starts with needs-docker at the next look',async()=>{
 const w=longWorld([{}],{docker:['c1']});
 const result=await drainOpenClaimPipeline({...w.options,sweepCanTake:async()=>w.now()<30*MIN?'running':false});
 assert.equal(result.stopReason,'needs-docker');
 assert.deepEqual(w.order(),[]);
 assert.ok(w.now()>=30*MIN&&w.now()<=30*MIN+PIPELINE_IDLE_POLL_MS,`ended at ${w.now()/MIN}`);
});

test('long job: the sweep taking the waited-for head moves the hold from waiting to running; a second speculative wait cannot restart',async()=>{
 // The sweep can take c1 for one minute, runs it until 40, and the run leaves a result.
 const w=longWorld([{}],{docker:['c1']});
 const lines=[];
 const wait=w.options.wait;
 w.options.wait=async ms=>{await wait(ms);if(w.now()>=40*MIN)w.state.docker.delete('c1');};
 const result=await drainOpenClaimPipeline({...w.options,log:logsOf(lines),sweepCanTake:async()=>w.now()<MIN?true:w.now()<40*MIN?'running':false});
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.equal(result.stopReason,'queue-empty');
 assert.ok(w.events[0][2]>=40*MIN&&w.events[0][2]<=40*MIN+PIPELINE_IDLE_POLL_MS,`started at ${w.events[0][2]/MIN}`);
 const waits=lines.filter(line=>/Pipeline waits at claim 100/.test(line));
 assert.equal(waits.length,2);
 assert.match(waits[0],/eligible for a sweep, no active verification seen/);
 assert.match(waits[1],/sweep is pre-verifying it now/);
 // A live run that ends without a result cannot renew an expired sweep deadline.
 const back=longWorld([{}],{docker:['c1']});
 const ended=await drainOpenClaimPipeline({...back.options,sweepCanTake:async()=>back.now()<MIN||back.now()>=20*MIN?true:'running'});
 assert.equal(ended.stopReason,'needs-docker');
 assert.ok(back.now()>=20*MIN&&back.now()<=20*MIN+PIPELINE_IDLE_POLL_MS,`ended at ${back.now()/MIN}`);
});

test('long job: a claim held for the sweep gets one fresh scan; a Docker claim behind it is not asked about',async()=>{
 const w=longWorld([{},{}],{docker:['c1','c2'],signed:{c1:0,c2:5}});
 const asked=[],selected=[],scans=new Set();
 const select=w.options.selectClaim;
 w.options.selectClaim=async args=>{scans.add(w.now());const next=await select(args);if(next)selected.push(next.id);return next;};
 const result=await drainOpenClaimPipeline({...w.options,sweepCanTake:async candidate=>{asked.push([w.now(),candidate.id]);return true;}});
 assert.equal(result.stopReason,'needs-docker');
 assert.equal(w.now(),MIN);
 assert.deepEqual(selected,['c1','c2','c1','c2']);
 assert.equal(countLog(w.log,'plan:c1'),2);
 assert.equal(countLog(w.log,'plan:c2'),2);
 assert.ok(asked.every(([,id])=>id==='c1'),'c2 is never asked about');
 // One probe per scan.
 assert.deepEqual([...scans],[0,MIN]);
 assert.deepEqual(asked.map(([at])=>at),[...scans]);
});

test('long job: a comment-triggered run started at a claim held for the sweep turns the hold into a running one, waited for past idleMs',async()=>{
 const w=longWorld([{}],{docker:['c1']});
 const lines=[];
 const wait=w.options.wait;
 w.options.wait=async ms=>{
  await wait(ms);
  if(w.now()>=MIN&&w.now()<30*MIN)w.state.pending.add('c1');
  if(w.now()>=30*MIN){w.state.pending.delete('c1');w.state.docker.delete('c1');}
 };
 const result=await drainOpenClaimPipeline({...w.options,log:logsOf(lines),sweepCanTake:async()=>true});
 assert.deepEqual(w.order(),['start c1','merge c1']);
 assert.equal(result.stopReason,'queue-empty');
 assert.ok(w.events[0][2]>=30*MIN&&w.events[0][2]<=30*MIN+PIPELINE_IDLE_POLL_MS,`started at ${w.events[0][2]/MIN}`);
 assert.ok(lines.some(line=>/skips claim 100 \(c1\): its pre-verification is still running/.test(line)));
});

// A merge pass that fails leaves its claim provisional, as the world's failMerge does.
const mergesOf=(w,id)=>w.events.filter(([kind,claim])=>kind==='merge'&&claim===id).map(event=>event[2]);

test('long job: a merge pass that leaves its claim provisional is tried again after mergeRetryMs, at most three passes',async()=>{
 const w=longWorld([{failMerge:Error('GitHub refused the merge')}]);
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(result.stopReason,'queue-empty');
 const merges=mergesOf(w,'c1');
 assert.equal(merges.length,PIPELINE_MERGE_PASSES);
 for(let i=1;i<merges.length;i++){
  assert.ok(merges[i]-merges[i-1]>=PIPELINE_MERGE_RETRY_MS&&merges[i]-merges[i-1]<=PIPELINE_MERGE_RETRY_MS+MIN,`merges at ${merges.map(at=>at/MIN)}`);
 }
 assert.ok(w.now()-merges.at(-1)>=PIPELINE_LONG_IDLE_MS,'the job outlived another retry interval and made no fourth pass');
 assert.equal(w.statuses().c1,'provisional');
 // mergeRetryMs is honoured.
 const quick=longWorld([{failMerge:Error('GitHub refused the merge')}]);
 await drainOpenClaimPipeline({...quick.options,mergeRetryMs:3*MIN});
 const quickMerges=mergesOf(quick,'c1');
 assert.equal(quickMerges.length,3);
 assert.ok(quickMerges[1]-quickMerges[0]>=3*MIN&&quickMerges[1]-quickMerges[0]<=4*MIN,`merges at ${quickMerges.map(at=>at/MIN)}`);
});

test('a claim whose first merge pass fails ends credited on the second pass of a long job, and stays provisional after the one pass of a default job',async()=>{
 const failOnce=w=>{
  w.claims[0].failMerge=Error('GitHub refused the merge');
  const execute=w.options.executeClaim;
  w.options.executeClaim=async args=>{try{return await execute(args);}finally{if(!args.candidate)delete w.claims[0].failMerge;}};
 };
 const long=longWorld([{}]);
 failOnce(long);
 assert.equal((await drainOpenClaimPipeline(long.options)).stopReason,'queue-empty');
 const merges=mergesOf(long,'c1');
 assert.equal(merges.length,2);
 assert.ok(merges[1]-merges[0]>=PIPELINE_MERGE_RETRY_MS&&merges[1]-merges[0]<=PIPELINE_MERGE_RETRY_MS+MIN);
 assert.deepEqual(long.statuses(),{c1:'credited'});
 const short=world([{}]);
 failOnce(short);
 await drainOpenClaimPipeline(short.options);
 assert.equal(mergesOf(short,'c1').length,1);
 assert.deepEqual(short.statuses(),{c1:'provisional'});
});

test('default job: one merge pass per window even while the job runs on well past mergeRetryMs',async()=>{
 const w=world([{failMerge:Error('GitHub refused the merge')},...Array.from({length:10},()=>({}))]);
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(result.stopReason,'queue-empty');
 const merges=mergesOf(w,'c1');
 assert.equal(merges.length,1);
 assert.ok(w.events.at(-1)[2]-merges[0]>PIPELINE_MERGE_RETRY_MS+MIN,`last step at ${w.events.at(-1)[2]/MIN}, merge at ${merges[0]/MIN}`);
});

// Steps and reconciliations as [kind, start, end] on the world's clock.
function reconcileWorld(specs,overrides,{fail=()=>false}={}){
 const w=longWorld(specs,undefined,overrides);
 const spans=[],warnings=[];
 const execute=w.options.executeClaim,tick=w.options.wait;
 w.options.executeClaim=async args=>{const at=w.now();try{return await execute(args);}finally{spans.push(['step',at,w.now()]);}};
 let calls=0;
 w.options.reconcile=async()=>{
  const at=w.now(),call=calls++;
  try{await tick(30_000);if(fail(call))throw Error('sync-accounts exited with 1');}
  finally{spans.push(['reconcile',at,w.now()]);}
 };
 w.options.log={log(){},warn:line=>warnings.push(line)};
 return {...w,spans,warnings,reconciles:()=>spans.filter(([kind])=>kind==='reconcile')};
}

test('long job: reconcile runs every reconcileEveryMs while claims start, never at the start and never during a claim step; a failure does not stop the job',async()=>{
 const every=10*MIN;
 const w=reconcileWorld(Array.from({length:20},()=>({})),{reconcileEveryMs:every},{fail:call=>call===0});
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(result.stopReason,'queue-empty');
 assert.equal(w.events.filter(e=>e[0]==='start').length,20);
 const runs=w.reconciles();
 assert.ok(runs.length>=3,`reconciled at ${runs.map(([,at])=>at/MIN)}`);
 assert.ok(runs[0][1]>=every&&runs[0][1]<=every+3*MIN,`first at ${runs[0][1]/MIN}`);
 for(let i=1;i<runs.length;i++)assert.ok(runs[i][1]-runs[i-1][1]>=every&&runs[i][1]-runs[i-1][1]<=every+3*MIN,`reconciled at ${runs.map(([,at])=>at/MIN)}`);
 for(const [,from,to] of runs)for(const [kind,start,end] of w.spans)if(kind==='step')assert.ok(end<=from||start>=to,`step ${start/MIN}-${end/MIN} overlaps reconcile ${from/MIN}-${to/MIN}`);
 // The first reconciliation failed: it was logged and the next claim still started.
 assert.equal(w.warnings.filter(line=>/Account reconciliation failed/.test(line)).length,1);
 assert.ok(w.events.some(([kind,,at])=>kind==='start'&&at>=runs[0][2]));
 assert.equal(PIPELINE_RECONCILE_MS,60*MIN);
});

test('long job: reconcile is not called once starting has stopped, and a default job never calls it',async()=>{
 const every=4*MIN;
 const w=reconcileWorld(Array.from({length:12},()=>({})),{reconcileEveryMs:every,maxClaims:8});
 const result=await drainOpenClaimPipeline(w.options);
 assert.equal(result.stopReason,'batch-limit');
 const lastStartEnd=w.spans.filter(([kind])=>kind==='step')[w.events.findLastIndex(e=>e[0]==='start')][2];
 assert.ok(w.reconciles().length>=2);
 assert.ok(w.reconciles().every(([,at])=>at<=lastStartEnd),`reconciled at ${w.reconciles().map(([,at])=>at/MIN)}, last start ended ${lastStartEnd/MIN}`);
 assert.ok(w.now()-lastStartEnd>every,'windows were still merged for longer than the interval');
 const short=reconcileWorld(Array.from({length:12},()=>({})),{budgetMs:60*MIN,reconcileEveryMs:MIN});
 await drainOpenClaimPipeline(short.options);
 assert.ok(short.now()>10*MIN);
 assert.deepEqual(short.reconciles(),[]);
});

test('long job: any reason from endEarly is the stop reason and is named in the log',async()=>{
 const w=longWorld([{},{}]);
 const lines=[];
 const result=await drainOpenClaimPipeline({...w.options,log:logsOf(lines),endEarly:async()=>'federation-waiting'});
 assert.equal(result.stopReason,'federation-waiting');
 assert.deepEqual(w.order(),[]);
 assert.ok(lines.some(line=>line.startsWith('Pipeline stops starting claims (federation-waiting)')));
});

for(const [name,specs,options] of [
 ['FIFO',[{},{},{}],{}],
 ['same author',[{},{author:1},{}],{}],
 ['pending pre-verification',[{},{needsDocker:true},{}],{preverifyPending:async item=>item.id==='c2',awaitingPreverify:async()=>true,preverifyIdleMs:0}],
 ['short job needs Docker',[{},{needsDocker:true}],{}],
 ['budget spent',[{reviewMs:45*MIN},{}],{}],
 ['first step opens no window',[{endsAtStart:'credited'},{}],{}],
]){
 test('read-ahead preserves starts, holds, skips and outcomes for '+name,async()=>{
  async function run(readAhead){
   const w=world(specs),lines=[];
   const result=await drainOpenClaimPipeline({...w.options,...options,readAhead,
    log:{log:s=>{if(!s.includes('read-ahead'))lines.push(s);},warn:s=>lines.push(s)},
    executeClaim:async args=>{await new Promise(resolve=>setImmediate(resolve));return w.options.executeClaim(args);}});
   return {result,lines,events:w.events};
  }
  assert.deepEqual(await run(true),await run(false));
 });
}

test('one speculative scan per eligible step, none past the batch limit, depth or job end',async()=>{
 for(const [overrides,expected] of [
  [{maxClaims:2},1],[{maxClaims:1},0],[{maxClaims:1,maxDepth:1},0],[{maxClaims:2,readAhead:false},0],
  [{longRun:true,endEarly:async()=>'config-changed'},0],[{budgetMs:MIN},0],
 ]){
  const w=world([{},{}]),starts=[];
  await drainOpenClaimPipeline({...w.options,readAhead:true,...overrides,
   readAheadReads:github=>{starts.push(github);return w.options;}});
  assert.equal(starts.length,expected);
 }
});

test('a speculative hold is private even when the real step leaves the flight unchanged',async()=>{
 const w=world([{endsAtStart:'credited'},{}]);
 const log=[],base=w.options.executeClaim;
 const result=await drainOpenClaimPipeline({...w.options,maxClaims:2,readAhead:true,log:{log:s=>log.push(s),warn:s=>log.push(s)},
  executeClaim:async args=>{await new Promise(resolve=>setImmediate(resolve));return base(args);}});
 assert.deepEqual(result.processedIds,[100,101]);
 assert.ok(!log.some(s=>s.includes('holds claim')));
});

test('a strict single-slot worker prepares only while merging',async()=>{
 const w=world([{},{}]),steps=[],tasks=[];
 await drainOpenClaimPipeline({...w.options,maxClaims:2,maxDepth:1,readAhead:true,
  executeClaim:async args=>{steps.push(args.candidate?'start':'merge');await new Promise(r=>setImmediate(r));return w.options.executeClaim(args);},
  readAheadReads:()=>{tasks.push(steps.at(-1));return {...w.options,preverifyPending:async()=>false};}});
 assert.deepEqual(steps,['start','merge','start','merge']);
 assert.deepEqual(tasks,['merge']);
});

// Two older windows expire while the third review is running. The fourth
// claim competes with the third, but the fifth can start after settlement.
test('consecutive settlements retain exact verified artifacts but refresh the full queue and mutable state',async()=>{
 const w=world([{mergeMs:30_000},{mergeMs:30_000},{reviewMs:MIN},{author:3},{},{}],
  {inFlight:[[0,10_000],[1,15_000]]});
 const listings=[],scans=[],plans=[],downloads=[],prs=[];
 let phase='initial';
 const github={repository:'MuncleUscles/verified-ethereum',token:true,
  pr(n){return this.request('/pulls/'+n);},
  request:async path=>{prs.push([phase,path]);return {number:104};},
  graphql:async(_query,{cursor})=>{
   listings.push([phase,cursor]);
   const nodes=Array.from({length:7},(_,i)=>({number:100+i,databaseId:100+i,createdAt:new Date(1000*i).toISOString(),
    comments:{nodes:[],pageInfo:{hasNextPage:false}}}));
   return {repository:{pullRequests:{nodes,pageInfo:{hasNextPage:true,endCursor:'unneeded'}}}};
  },
 };
 const result=await drainOpenClaimPipeline({...w.options,github,readAhead:true,env:{OPEN_WORKER_READ_AHEAD:'continuous'},maxClaims:2,
  selectClaim:async args=>{
   const next=await w.options.selectClaim(args);
   for await(const row of await args.listPulls(args.github,'research',10))if(row.number===next?.claim.pr)break;
   if(next?.id==='c5')await args.github.pr(104);
   return next;
  },
  planBuild:async args=>{
   if(args.selected.id==='c5'){
    plans.push(phase);
    if(args.readVerified)await args.readVerified('verified:c5',async()=>{downloads.push(phase);return {ok:true};},Boolean);
   }
   return w.options.planBuild(args);
  },
  claimKeys:async args=>{
   const keys=await w.options.claimKeys(args);
   // A conflict learned after the speculative read must hold c5 too.
   if(args.selected.id==='c5'&&phase==='after-101')keys.author=3;
   return keys;
  },
  executeClaim:async args=>{
   phase='during-'+args.commentId;
   await new Promise(resolve=>setImmediate(resolve));
   const outcome=await w.options.executeClaim(args);
   phase='after-'+args.commentId;
   return outcome;
  },
  log:{log:s=>{if(s.includes('used read-ahead'))scans.push(phase);},warn:s=>assert.fail(s)},
 });
 assert.deepEqual(w.order(),['start c3','merge c1','merge c2','start c6','merge c3','merge c6']);
 assert.deepEqual(result.processedIds,[102,105]);
 assert.deepEqual(listings,[['initial',null],['during-101',null]]);
 assert.deepEqual(plans,['during-102','during-101','after-101']);
 assert.deepEqual(prs.map(p=>p[0]),['during-102','during-101','after-101']);
 assert.deepEqual(downloads,['during-102']);
 assert.deepEqual(scans,['after-101']);
});

test('with no loaded prefix, only the last of two due settlements prepares a new listing',async()=>{
 for(const fail of [false,true]){
  const w=world([{mergeMs:fail?MIN:3*MIN,failMerge:fail?Error('merge failed'):null},{mergeMs:MIN},{}],
   {clock:MIN,inFlight:[[0,10_000],[1,15_000]]});
  const scans=[];
  await drainOpenClaimPipeline({...w.options,maxClaims:1,readAhead:true,env:{OPEN_WORKER_READ_AHEAD:'continuous'},
   readAheadReads:()=>{scans.push(w.now());return w.options;},
   executeClaim:async args=>{await new Promise(resolve=>setImmediate(resolve));return w.options.executeClaim(args);}});
  assert.deepEqual(scans,[fail?2*MIN:4*MIN]);
  assert.deepEqual(w.order().slice(0,3),['merge c1','merge c2','start c3']);
 }
});

for(const readAhead of [false,true])for(const status of ['provisional','approved']){
 test(`credit pending holds its keys and depth slot (${status}, read-ahead ${readAhead})`,async()=>{
  const w=world([{creditStatus:status,mergeMs:0},{author:1},{reviewMs:1000},{reviewMs:1000}],{clock:10_000,inFlight:[[0,1000]]});
  const result=await drainOpenClaimPipeline({...w.options,maxDepth:2,readAhead});
  assert.equal(result.outcomes[0].status,'credit-pending');
  assert.deepEqual(w.order().slice(0,3),['merge c1','start c3','settle c1']);
  assert.equal(w.events[2][2],41_500);
  assert.ok(w.order().indexOf('start c2')>2);
  assert.ok(w.order().indexOf('start c4')>2);
  assert.equal(w.statuses().c1,'credited');
 });
}

for(const end of ['queue-empty','time-budget','config-changed']){
 test('job settles pending credit before ending for '+end,async()=>{
  const w=world([{creditStatus:'provisional',mergeMs:0}],{clock:10_000,inFlight:[[0,1000]]});
  const ending=end==='config-changed'?{longRun:true,endCheckMs:0,endEarly:()=>w.events.length?end:null}:
   end==='time-budget'?{budgetMs:31_500+PIPELINE_MERGE_ALLOWANCE_MS}:{};
  const result=await drainOpenClaimPipeline({...w.options,...ending,readAhead:true});
  assert.deepEqual(w.order(),['merge c1','settle c1']);
  assert.equal(result.stopReason,end);
  assert.equal(w.events.at(-1)[2],41_500);
 });
}

test('job ending below the wait and merge allowance leaves credit for the next job',async()=>{
 const w=world([{creditStatus:'approved',mergeMs:0}],{clock:10_000,inFlight:[[0,1000]]});
 const end=await drainOpenClaimPipeline({...w.options,budgetMs:31_500+PIPELINE_MERGE_ALLOWANCE_MS-1});
 assert.equal(end.stopReason,'time-budget');
 assert.deepEqual(w.order(),['merge c1']);
 assert.equal(w.index[0].needsResume,true);
 const next=await drainOpenClaimPipeline({...w.options,readAhead:true});
 assert.deepEqual(w.order(),['merge c1','settle c1']);
 assert.equal(next.outcomes[0].kind,'merge');
 assert.equal(w.index[0].needsResume,false);
});

test('an ending job settles pending credit before another due merge uses its allowance',async()=>{
 const w=world([{creditStatus:'provisional',mergeMs:0},{mergeMs:MIN}],{clock:10_000,inFlight:[[0,1000],[1,2000]]});
 const end=await drainOpenClaimPipeline({...w.options,longRun:true,endCheckMs:0,endEarly:()=>w.events.length?'config-changed':null});
 assert.equal(end.stopReason,'config-changed');
 assert.deepEqual(w.order(),['merge c1','settle c1','merge c2']);
});

test('speculative GET stops at the GitHub reserve while the single writer finishes',async()=>{
 const w=world([{endsAtStart:'rejected'},{endsAtStart:'rejected'}]);
 const seen=[];
 let limited=false;
 const github={coreQuota:()=>({resource:'core',limit:5000,remaining:limited?100:900,reset:5*60}),
  request:async path=>{seen.push(path);limited=true;return {};}};
 const out=await drainOpenClaimPipeline({...w.options,github,readAhead:true,longRun:true,maxClaims:2,
  readAheadReads:client=>({...w.options,selectClaim:async()=>{
   await client.request('/pulls/1');
   await client.request('/pulls/2');
  }}),
  executeClaim:async args=>{
   await new Promise(resolve=>setImmediate(resolve));
   return w.options.executeClaim(args);
  }});
 assert.deepEqual(seen,['/pulls/1']);
 assert.deepEqual(w.order(),['start c1','start c2']);
 assert.equal(out.stopReason,'batch-limit');
 assert.ok(w.events[1][2]>=5*MIN+2000);
});

for(const reason of ['time','missing inline comments'])test('extended conflicts yield on '+reason+' before another plan',async()=>{
 const w=world([...Array.from({length:7},()=>({author:1})),{}],{inFlight:[[0,WINDOW]]});
 let crossed=false,resumed=false;
 await drainOpenClaimPipeline({...w.options,budgetMs:120*MIN,maxClaims:1,selectClaim:async args=>{
  const next=await w.options.selectClaim(args);
  if(next?.id!=='c8')return next;
  if(crossed){resumed=true;return next;}
  crossed=true;
  if(reason==='time'){
   await w.options.wait(MIN);
   args.checkBudget();
  }else await args.listComments({request:()=>assert.fail('no REST on extra probe')},{number:1},3);
  assert.fail('extended probe must yield');
 }});
 assert.ok(crossed&&resumed);
 assert.equal(w.events[0][1],'c8');
});

test('overlong comment threads are read once across conflict probes and refreshed on the next scan',async()=>{
 const w=world([...Array.from({length:16},()=>({author:1})),{},{author:1}],{inFlight:[[0,WINDOW]]});
 const row={number:77,_inlineComments:null},gets=[],observed=[];
 const gh={request:async url=>{
  gets.push(url);
  return Array.from({length:100},(_,k)=>({id:gets.length*100+k}));
 }};
 await drainOpenClaimPipeline({...w.options,budgetMs:120*MIN,maxClaims:2,selectClaim:async args=>{
  const rows=await args.listComments(gh,row,3);
  assert.equal(rows.length,300);
  observed.push(rows[0].id);
  return w.options.selectClaim(args);
 }});
 assert.deepEqual(observed.slice(0,16),Array(16).fill(100));
 assert.equal(observed[16],400);
 assert.deepEqual(gets.slice(0,6),[1,2,3,1,2,3].map(p=>'/issues/77/comments?per_page=100&page='+p));
 assert.equal(w.events[0][1],'c17');
});
