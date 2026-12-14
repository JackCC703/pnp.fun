import test from 'node:test';
import assert from 'node:assert/strict';
import {
 SHUTDOWN_FLOOR,
 SETTLEMENT_RESERVE,
 START_RESERVE,
 SCAN_RESERVE,
 PIPELINE_SKIP_FULL_MS,
 createDrainPreverifyCache,
 drainOpenClaimPipeline,
 effectiveParallelCapacity,
 githubBudgetPaceWaitMs,
 sweepCanTakeClaim,
} from '../github/open-batch-drain.mjs';
import {recoverExecutorOperation} from '../github/research-recovery.mjs';
import {WAIT_FOR_PREVERIFY} from '../github/preverify-cache.mjs';

const MIN=60_000;
const WINDOW=5*MIN;
const problem={
 policy:{version:7},
 policyHash:'0x'+'1'.repeat(64),
 deployment:{
  protocolVersion:6,
  repository:'owner/track',
  contract:'0x'+'2'.repeat(40),
  chainId:61999,
  branch:'research',
  windowSeconds:300,
 },
};
const scope={repository:'owner/track',contract:'0x'+'2'.repeat(40),chainId:61999};

function makeWorld(specs,{clock=0,inFlight=[]}={}){
 let time=clock;
 const claims=specs.map((spec,i)=>({
  id:`c${i+1}`,
  commentId:100+i+1,
  pr:i+1,
  createdAt:new Date(1_700_000_000_000+i*1000).toISOString(),
  author:spec.author??(i+1),
  wallet:`0x${String(i+1).padStart(40,'0')}`,
  done:false,
  ...spec,
 }));
 const indexEntries=[];
 const reportMap=new Map();
 const events=[];
 for(const [idx,dueAt] of inFlight){
  const c=claims[idx];
  c.done=true;
  const deadline=Math.floor((dueAt-1500)/1000);
  const entry={id:c.id,commentId:c.commentId,...scope,status:'provisional',needsResume:true,updatedAt:new Date(time).toISOString()};
  indexEntries.push(entry);
  reportMap.set(c.id,{
   ...entry,
   claim:{claim:{pr:c.pr,wallet:c.wallet,submission_path:`research/submissions/${c.id}.json`,policy:problem.policyHash}},
   record:{deadline},
   attestation:{evidence:{github_author_id:c.author,evidence_kind:'formal'}},
  });
 }
 const readEvidence=async file=>{
  if(file==='index.json')return {entries:[...indexEntries]};
  const m=file.match(/^reports\/(.+)\.json$/);
  return m?(reportMap.get(m[1])??null):null;
 };
 const selectClaim=async({excludeCommentIds=new Set()})=>{
  const next=claims.find(c=>!c.done&&!excludeCommentIds.has(c.commentId));
  if(!next)return null;
  return {
   id:next.id,
   commentId:next.commentId,
   createdAt:next.createdAt,
   claim:{pr:next.pr,wallet:next.wallet,submission_path:`research/submissions/${next.id}.json`,policy:problem.policyHash},
  };
 };
 const planBuild=async()=>({needs_lean:false,needs_ratchet:false});
 const claimKeys=async({selected})=>{
  const c=claims.find(x=>x.id===selected.id);
  return {
   id:c.id,
   author:c.author,
   wallet:c.wallet,
   pr:c.pr,
   ratchet:null,
   dependencies:[],
   paths:[`research/submissions/${c.id}.json`],
   content:[],
   known:true,
   proof:`proof-${c.id}`,
  };
 };
 const executeClaim=async({commentId,candidate})=>{
  const existing=indexEntries.find(e=>e.commentId===commentId&&e.needsResume);
  if(existing){
   events.push(['merge',existing.id,time]);
   existing.status='approved';
   existing.needsResume=false;
   existing.updatedAt=new Date(time).toISOString();
   return {id:existing.id,commentId,status:'approved'};
  }
  const c=claims.find(x=>x.commentId===commentId);
  c.done=true;
  events.push(['start',c.id,time]);
  if(c.failStart)throw c.failStart;
  const deadline=Math.floor((time+WINDOW)/1000);
  const entry={id:c.id,commentId:c.commentId,...scope,status:'provisional',needsResume:true,updatedAt:new Date(time).toISOString()};
  indexEntries.push(entry);
  reportMap.set(c.id,{
   ...entry,
   claim:{claim:candidate.claim},
   record:{deadline},
   attestation:{evidence:{github_author_id:c.author,evidence_kind:'formal'}},
  });
  return {id:c.id,commentId:c.commentId,windowDeferred:true,deadline};
 };
 const logs=[];
 return {
  claims,
  events,
  logs,
  now:()=>time,
  advance:ms=>{time+=ms;},
  options:{
   problem,
   readEvidence,
   selectClaim,
   planBuild,
   claimKeys,
   executeClaim,
   strictBranch:async()=>false,
   now:()=>time,
   wait:async ms=>{time+=ms;},
   log:{log:m=>logs.push(m),warn:m=>logs.push(m)},
  },
 };
}

test('reserve constants are exported with expected values',()=>{
 assert.equal(SHUTDOWN_FLOOR,60);
 assert.equal(SETTLEMENT_RESERVE,140);
 assert.equal(START_RESERVE,50);
 assert.equal(SCAN_RESERVE,80);
});

test('permanentSkips survive refreshSkips past skipFullMs and recoverExecutorOperation restarts; mutableSkips expire at retryAt',async()=>{
 const persistedSkips={permanentSkips:new Set([9001]),mutableSkips:new Map([[9002,{retryAt:10*MIN}],[9003,{retryAt:90*MIN}]])};
 const seenPerScan=[];
 let time=0;
 let restartCount=0;
 const env={OPEN_WORKER_BUDGET_MINUTES:'180',OPEN_WORKER_JOB_START_MS:'1'};
 time=1000;
 await recoverExecutorOperation(async()=>{
  const runIndex=restartCount++;
  const w=makeWorld([{}],{clock:time});
  let scanCalls=0;
  await drainOpenClaimPipeline({
   ...w.options,
   persistedSkips,
   budgetMs:180*MIN,
   jobStartMs:1,
   idleMs:PIPELINE_SKIP_FULL_MS+10*MIN,
   skipRefreshMs:5*MIN,
   skipFullMs:PIPELINE_SKIP_FULL_MS,
   now:()=>time,
   wait:async ms=>{time+=ms;},
   selectClaim:async args=>{
    scanCalls++;
    seenPerScan.push({
     runIndex,
     scanCalls,
     time,
     hasPerm:args.permanentSkips.has(9001),
     hasMut2:args.mutableSkips.has(9002),
     hasMut3:args.mutableSkips.has(9003),
    });
    if(runIndex===0&&scanCalls===1){
     // Simulate a rate-limit crash on the first run after populating an extra permanent skip.
     args.permanentSkips.add(9004);
     throw Object.assign(Error('GitHub 403'),{code:'GITHUB_RATE_LIMIT',retryAfterSeconds:120});
    }
    // On the second run, advance time past skipFullMs so refreshSkips runs on the next scan.
    if(runIndex===1&&scanCalls===1){
     time+=PIPELINE_SKIP_FULL_MS+5*MIN;
     return null;
    }
    return null;
   },
  });
 },{env,batch:true,now:()=>time,wait:async ms=>{time+=ms;},warn(){}});

 assert.equal(restartCount,2);
 // After restart, permanentSkips from before AND added during run 0 are both still present.
 assert.equal(persistedSkips.permanentSkips.has(9001),true);
 assert.equal(persistedSkips.permanentSkips.has(9004),true);
 // After refreshSkips ran past skipFullMs (65m > 10m, < 90m): 9002 expired, 9003 remained.
 const afterRefresh=seenPerScan.filter(s=>s.runIndex===1&&s.time>PIPELINE_SKIP_FULL_MS);
 assert.ok(afterRefresh.length>=1);
 assert.equal(afterRefresh[0].hasPerm,true);
 assert.equal(afterRefresh[0].hasMut2,false);
 assert.equal(afterRefresh[0].hasMut3,true);
});

test('recoverExecutorOperation handles 2+ consecutive GITHUB_RATE_LIMIT failures in a bounded loop',async()=>{
 const start=1_800_000_000_000;
 const env={OPEN_WORKER_BUDGET_MINUTES:'180',OPEN_WORKER_JOB_START_MS:String(start)};
 let time=start,attempts=0;
 const waits=[];
 const failure=()=>Object.assign(Error('GitHub 403'),{code:'GITHUB_RATE_LIMIT',retryAfterSeconds:300});
 const out=await recoverExecutorOperation(async()=>{
  attempts++;
  if(attempts<=3)throw failure();
  return 'ok-after-3-resets';
 },{env,batch:true,now:()=>time,wait:async ms=>{waits.push(ms);time+=ms;},warn(){}});
 assert.equal(out,'ok-after-3-resets');
 assert.equal(attempts,4);
 assert.deepEqual(waits,[302_000,302_000,302_000]);

 // Still stops when pause + 20m exceeds deadline.
 let lateTime=start+155*MIN;
 await assert.rejects(
  recoverExecutorOperation(async()=>{throw failure();},{env,batch:true,now:()=>lateTime,wait:async ms=>{lateTime+=ms;},warn(){}}),
  e=>e.code==='GITHUB_RATE_LIMIT',
 );
});

test('clean exit 0 (stopReason = github-budget) settles open windows and runs reconciliation before hitting 0/5000',async()=>{
 // 1 window already open, due at 2m; quota remaining is 220 (below reserve for 1 open window), reset is 30m away (> 10m).
 const w=makeWorld([{},{}],{inFlight:[[0,2*MIN]]});
 let reconciled=0;
 const github={
  coreQuota:()=>({resource:'core',limit:5000,remaining:220,reset:30*60}),
 };
 const result=await drainOpenClaimPipeline({
  ...w.options,
  github,
  budgetMs:180*MIN,
  idleMs:0,
  reconcile:async()=>{reconciled++;},
 });
 assert.equal(result.stopReason,'github-budget');
 // Open window c1 was settled; c2 was NOT started.
 assert.deepEqual(w.events.map(([k,id])=>`${k} ${id}`),['merge c1']);
 assert.equal(reconciled,1);
});

test('effectiveParallelCapacity clamps concurrency under low budget and resets after quota.reset',()=>{
 const reset=1000;
 // With 0 pending, each slot needs START_RESERVE (50) + SETTLEMENT_RESERVE (140) = 190 above SHUTDOWN_FLOOR (60).
 assert.equal(effectiveParallelCapacity({resource:'core',remaining:60+190*2,reset},4,0,0),2);
 assert.equal(effectiveParallelCapacity({resource:'core',remaining:60+190*1+100,reset},4,0,0),1);
 // With 2 pending windows already open, 2*140=280 is reserved for them.
 assert.equal(effectiveParallelCapacity({resource:'core',remaining:60+280+190,reset},4,2,0),1);
 assert.equal(effectiveParallelCapacity({resource:'core',remaining:60+280+189,reset},4,2,0),0);
 // Once reset time has passed, full capacity is restored.
 assert.equal(effectiveParallelCapacity({resource:'core',remaining:0,reset},4,2,reset*1000+2000),4);
});

test('githubBudgetPaceWaitMs spreads starts evenly, allows burstSlack, and never delays due settlements',async()=>{
 const limit=5000;
 const now=0;
 const reset=3600; // full hour left
 // At start of hour with full budget, burstSlack allows immediate start (0ms wait).
 assert.equal(githubBudgetPaceWaitMs({quota:{resource:'core',limit,remaining:4900,reset},pendingCount:0,runningCount:0,now}),0);
 // After burning 2,000 requests in 10 minutes (3,000 left with 50m left), pacing returns a positive wait.
 const paceWait=githubBudgetPaceWaitMs({quota:{resource:'core',limit,remaining:3000,reset},pendingCount:0,runningCount:0,now:10*MIN});
 assert.ok(paceWait>5*MIN&&paceWait<20*MIN,`expected reasonable pace wait, got ${paceWait}`);
 // Near end of hour with plenty left, wait is 0.
 assert.equal(githubBudgetPaceWaitMs({quota:{resource:'core',limit,remaining:1200,reset},pendingCount:0,runningCount:0,now:50*MIN}),0);

 // In a live pipeline, a due window settles immediately even while starts are being paced!
 const w=makeWorld([{},{}],{clock:10*MIN,inFlight:[[0,10*MIN]]});
 const github={
  coreQuota:()=>({resource:'core',limit:5000,remaining:3000,reset:3600}),
 };
 const result=await drainOpenClaimPipeline({
  ...w.options,
  github,
  jobStartMs:0,
  budgetMs:30*MIN, // 20m left (> 16.5m startReserveMs); pace wait (~13m) + startReserveMs (~16.5m) > 20m -> exits cleanly after settling c1!
  idleMs:0,
 });
 // c1 settled at exact clock 10*MIN with ZERO pacing delay.
 assert.deepEqual(w.events[0],['merge','c1',10*MIN]);
 assert.equal(result.stopReason,'github-budget');
});

test('createDrainPreverifyCache caches verified post-intake ok results and briefly caches WAIT_FOR_PREVERIFY even when OPEN_INTAKE_SINCE is set',async()=>{
 const prev=process.env.OPEN_INTAKE_SINCE;
 process.env.OPEN_INTAKE_SINCE='2026-12-10T00:00:00Z';
 try{
  let time=1_000_000;
  let calls=0;
  let mode='wait';
  const fetchPreverify=createDrainPreverifyCache(async()=>{
   calls++;
   if(mode==='wait')return WAIT_FOR_PREVERIFY;
   if(mode==='ok')return {ok:true,attestation:{evidence:{evidence_kind:'formal'}}};
   if(mode==='rej')return {ok:false,error:'rejected'};
   return null;
  },{now:()=>time,waitTtlMs:40_000});

  const args={problem,candidate:{id:'c1',commentId:101,createdAt:'2026-12-14T00:00:00Z'},authorId:7};
  // WAIT_FOR_PREVERIFY is cached for 40s.
  assert.equal(await fetchPreverify(args),WAIT_FOR_PREVERIFY);
  time+=20_000;
  assert.equal(await fetchPreverify(args),WAIT_FOR_PREVERIFY);
  assert.equal(calls,1);
  // After 40s TTL expires, it re-fetches; with OPEN_INTAKE_SINCE active, verified
  // results are not permanently cached so newer post-cutoff artifacts are observed.
  time+=25_000;
  mode='ok';
  const res1=await fetchPreverify(args);
  assert.equal(res1.ok,true);
  assert.equal(calls,2);
  mode='rej';
  const res2=await fetchPreverify(args);
  assert.equal(res2.ok,false);
  assert.equal(calls,3);

  // Without OPEN_INTAKE_SINCE (since: null), verified results are cached permanently.
  const argsNoSince={problem,candidate:{id:'c2',commentId:102,createdAt:'2026-12-14T00:00:00Z'},authorId:8,since:null};
  const rej1=await fetchPreverify(argsNoSince);
  const rej2=await fetchPreverify(argsNoSince);
  assert.equal(rej1.ok,false);
  assert.equal(rej2,rej1);
  assert.equal(calls,4);
 }finally{
  if(prev===undefined)delete process.env.OPEN_INTAKE_SINCE;
  else process.env.OPEN_INTAKE_SINCE=prev;
 }
});

test('drain wraps scopes via github.withScope and logs github.siteCounts when available',async()=>{
 const w=makeWorld([{}]);
 const scopes=[];
 const github={
  withScope(scopeName,fn){scopes.push(scopeName);return fn();},
  siteCounts(){return {'select:scan':2,'step:start':3,'step:merge':1,'drain:flight':2};},
  requestCounts(){return {pulls:1,git:1,actions:1,evidence:1,write:1,other:0,graphql:1,cached:0};},
 };
 await drainOpenClaimPipeline({...w.options,github,idleMs:0});
 assert.ok(scopes.includes('drain:flight'));
 assert.ok(scopes.includes('select:scan'));
 assert.ok(scopes.includes('step:start'));
 assert.ok(scopes.includes('step:merge'));
 assert.ok(w.logs.some(line=>line.includes('Pipeline GitHub call-site totals:')&&line.includes('"select:scan":2')));
});

test('sweepCanTakeClaim reuses fresh index snapshot without calling readEvidence',async()=>{
 let indexReads=0;
 const canTake=await sweepCanTakeClaim({
  github:{},
  selected:{id:'c1'},
  index:{entries:[{id:'c1'}]},
  readEvidence:async()=>{indexReads++;return {entries:[]};},
  env:{OPEN_PREVERIFY_SWEEP:'1'},
  state:async()=>assert.fail('should not query actions when claim is already indexed'),
 });
 assert.equal(canTake,false);
 assert.equal(indexReads,0);
});
