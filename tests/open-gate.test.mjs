// Gate and queue fallback: which runs enter the executor queue, and what a run
// that reaches the lock selects when its own claim is not selectable.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {GATE_MAX_WAITING,GATE_SCHEDULE_MAX_WAITING,countWaitingWorkerRuns,gateWaitingLimit,openGateDecision,selectOpenClaimOrQueue} from '../github/open-select.mjs';

const claim=commentId=>({id:'pr-1-'+commentId,commentId});
function selectors({triggered=null,queued=null}={}){
 const calls=[];
 return {calls,
  select:async args=>{calls.push({kind:'select',eventName:args.eventName,pollIntake:args.pollIntake});return triggered;},
  scan:async args=>{calls.push({kind:'scan',eventName:args.eventName,event:args.event,pollIntake:args.pollIntake});return queued;}};
}

test('a selectable triggering claim is used and the queue is not scanned',async()=>{
 const s=selectors({triggered:claim(7),queued:claim(9)});
 const result=await selectOpenClaimOrQueue({eventName:'issue_comment',event:{},select:s.select,scan:s.scan});
 assert.deepEqual(result,{selected:claim(7),fallback:false});
 assert.deepEqual(s.calls,[{kind:'select',eventName:'issue_comment',pollIntake:true}]);
});

test('a fresh comment waking a long worker gives an earlier-signed queue head the primary build slot',async()=>{
 const triggered={...claim(7),createdAt:'2026-12-13T16:40:00Z'};
 for(const queued of [null,triggered,{...claim(8),createdAt:'2026-12-13T16:40:01Z'},claim(1),
  {...claim(9),createdAt:'2026-12-13T16:39:59Z'}]){
  const s=selectors({triggered,queued});
  const result=await selectOpenClaimOrQueue({eventName:'issue_comment',event:{},preferOlder:true,
   pollIntake:false,select:s.select,scan:s.scan});
  assert.deepEqual(result,queued?.commentId===9?{selected:queued,fallback:true,preceded:7}:{selected:triggered,fallback:false});
  assert.deepEqual(s.calls[1],{kind:'scan',eventName:'schedule',event:{},pollIntake:false});
  assert.equal(s.calls.length,2);
 }
});

test('only the additional queue preference scan is optional when a listing fails',async()=>{
 const triggered={...claim(7),createdAt:'2026-12-13T16:40:00Z'};
 const args={eventName:'issue_comment',event:{},preferOlder:true,pollIntake:false,
  scan:async()=>{throw Error('listing failed');}};
 assert.deepEqual(await selectOpenClaimOrQueue({...args,select:async()=>triggered}),{selected:triggered,fallback:false});
 await assert.rejects(selectOpenClaimOrQueue({...args,select:async()=>null}),/listing failed/);
});

test('primary queue preference leaves manual selections, retries and recovery pinned',async()=>{
 for(const [eventName,event,extra,saved] of [
  ['workflow_dispatch',{inputs:{comment_id:'7'}}],['push',{}],['workflow_run',{}],['schedule',{}],
  ['issue_comment',{comment:{body:'Open-Mathematics-Retry: 7 0x'+'b'.repeat(64)}}],
  ['issue_comment',{}, {retryHash:'0x'+'a'.repeat(64)}],['issue_comment',{}, {recoveryOnly:true}],
  ['issue_comment',{}, {},true],
 ]){
  const triggered={...claim(7),createdAt:'2026-12-13T16:40:00Z',...extra};
  const result=await selectOpenClaimOrQueue({eventName,event,preferOlder:true,pollIntake:false,
   select:async({readEvidence})=>{await readEvidence(`reports/${triggered.id}.json`);return triggered;},
   readEvidence:async()=>saved?{}:null,scan:async()=>assert.fail('unexpected queue scan')});
  assert.deepEqual(result,{selected:triggered,fallback:false});
 }
});

test('a pinned trigger whose claim is gone falls back to the schedule scan without waiting on a wallet',async()=>{
 for(const [eventName,event] of [['issue_comment',{}],['workflow_run',{}],['push',{}],['workflow_dispatch',{inputs:{comment_id:'7'}}]]){
  const s=selectors({queued:claim(9)});
  const result=await selectOpenClaimOrQueue({eventName,event,pollIntake:false,select:s.select,scan:s.scan});
  assert.deepEqual(result,{selected:claim(9),fallback:true});
  assert.deepEqual(s.calls,[{kind:'select',eventName,pollIntake:false},{kind:'scan',eventName:'schedule',event:{},pollIntake:false}]);
 }
 const empty=selectors();
 assert.deepEqual(await selectOpenClaimOrQueue({eventName:'issue_comment',event:{},select:empty.select,scan:empty.scan}),{selected:null,fallback:true});
});

test('an unpinned trigger already scanned the queue and is not scanned twice',async()=>{
 for(const [eventName,event] of [['schedule',{}],['workflow_dispatch',{inputs:{}}],['workflow_dispatch',{}]]){
  const s=selectors({queued:claim(9)});
  assert.deepEqual(await selectOpenClaimOrQueue({eventName,event,select:s.select,scan:s.scan}),{selected:null,fallback:false});
  assert.equal(s.calls.length,1);
 }
});

test('the gate stops only a comment-triggered run that finds no work',async()=>{
 let selections=0;
 const found=value=>async()=>{selections++;return value;};
 for(const eventName of ['schedule','workflow_dispatch','workflow_run','push'])
  assert.equal((await openGateDecision({eventName,selectQueued:found({selected:null,fallback:true})})).work,true);
 assert.equal(selections,0,'non-comment triggers never run a selection in the gate');
 assert.deepEqual(await openGateDecision({eventName:'issue_comment',selectQueued:found({selected:claim(7),fallback:false})}),
  {work:true,reason:'triggering claim',commentId:7});
 assert.deepEqual(await openGateDecision({eventName:'issue_comment',selectQueued:found({selected:claim(9),fallback:true})}),
  {work:true,reason:'queued claim',commentId:9});
 assert.deepEqual(await openGateDecision({eventName:'issue_comment',selectQueued:found({selected:null,fallback:true})}),
  {work:false,reason:'no eligible claim'});
 // A selection error propagates, so the gate job fails and the process job still runs.
 await assert.rejects(openGateDecision({eventName:'issue_comment',selectQueued:async()=>{throw Error('GitHub 502');}}),/GitHub 502/);
});

test('the gate command lets every non-comment trigger queue without selecting, and refuses to run without an output file',()=>{
 const script=fileURLToPath(new URL('../github/open-select.mjs',import.meta.url));
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'open-gate-'));
 try{
  for(const eventName of ['schedule','workflow_dispatch','workflow_run','push']){
   const output=path.join(dir,`${eventName}.out`);
   // No problem directory, token or event file: these triggers must not need any of them.
   const run=spawnSync(process.execPath,[script,'--gate'],{encoding:'utf8',env:{PATH:process.env.PATH,GITHUB_EVENT_NAME:eventName,GITHUB_OUTPUT:output}});
   assert.equal(run.status,0,run.stderr);
   assert.equal(fs.readFileSync(output,'utf8'),'work=true\n');
   assert.match(run.stdout,eventName==='schedule'?/this scheduled run queues for the executor/:/always queues for the executor/);
  }
  const missing=spawnSync(process.execPath,[script,'--gate'],{encoding:'utf8',env:{PATH:process.env.PATH,GITHUB_EVENT_NAME:'schedule'}});
  assert.notEqual(missing.status,0);
  // A comment trigger is really selected: without a problem directory the gate fails, and a failed gate lets the run through.
  const output=path.join(dir,'comment.out');
  const comment=spawnSync(process.execPath,[script,'--gate'],{encoding:'utf8',env:{PATH:process.env.PATH,GITHUB_EVENT_NAME:'issue_comment',GITHUB_OUTPUT:output}});
  assert.notEqual(comment.status,0);
  assert.equal(fs.existsSync(output)?fs.readFileSync(output,'utf8'):'','');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('covered ordinary claims always stop before selection regardless of quota headers',()=>{
 const script=fileURLToPath(new URL('../github/open-select.mjs',import.meta.url));
 const repo='org/track',dir=fs.mkdtempSync(path.join(os.tmpdir(),'open-gate-'));
 try{
  const pathEvent=path.join(dir,'event.json'),preload=path.join(dir,'stub.mjs');
  fs.writeFileSync(preload,`globalThis.fetch=async url=>{
   console.log(url);
   if(process.env.UNREADABLE)throw Error('offline');
   const headers=process.env.MISSING?{}:{'x-ratelimit-resource':process.env.RESOURCE||'core',
    'x-ratelimit-limit':'5000','x-ratelimit-remaining':process.env.LEFT||'5000',
    'x-ratelimit-reset':String(Math.floor(Date.now()/1000)+(process.env.STALE?-1:process.env.FUTURE?3700:300))};
   const status=new URL(url).searchParams.get('status');
   const runs=process.env.EMPTY?[]:
    process.env.ONLY_WAITING?(status==='waiting'?[{id:42,created_at:new Date().toISOString()}]:[]):
    process.env.ONLY_SELF?(status==='pending'?[{id:777,created_at:new Date().toISOString()}]:[]):
    [{id:42,created_at:new Date().toISOString()}];
   return Response.json({total_count:runs.length,workflow_runs:runs},{headers});
  };`);
  const body=['Open-Mathematics-Claim: '+'a'.repeat(64),'```json','{}','```'].join('\n');
  const pendingUrl=(n=1)=>`https://api.github.com/repos/org/track/actions/workflows/research.yml/runs?status=pending&per_page=${n}`;
  const waitingUrl=(n=1)=>`https://api.github.com/repos/org/track/actions/workflows/research.yml/runs?status=waiting&per_page=${n}`;
  const queuedUrl=(n=1)=>`https://api.github.com/repos/org/track/actions/workflows/research.yml/runs?status=queued&per_page=${n}`;
  for(const [text,extra,urls,covered] of [
   [body,{},[pendingUrl()],true],[body,{LEFT:'0'},[pendingUrl()],true],[body,{LEFT:'3001'},[pendingUrl()],true],
   [body,{LEFT:'5000'},[pendingUrl()],true],[body,{RESOURCE:'graphql'},[pendingUrl()],true],
   [body,{MISSING:'1'},[pendingUrl()],true],[body,{STALE:'1'},[pendingUrl()],true],[body,{FUTURE:'1'},[pendingUrl()],true],
   [body,{ONLY_WAITING:'1'},[pendingUrl(),waitingUrl()],true],
   [body,{ONLY_SELF:'1',GITHUB_RUN_ID:'777'},[pendingUrl(2),waitingUrl(2),queuedUrl(2)],false],
   [body,{EMPTY:'1'},[pendingUrl(),waitingUrl(),queuedUrl()],false],
   [body,{UNREADABLE:'1'},[pendingUrl()],false],[body,{OPEN_GATE_MAX_WAITING:'off'},[],false],
   [body,{GITHUB_REPOSITORY:'other/track'},[],false],[body,{GITHUB_REF:'refs/heads/research'},[],false],
   [body.replaceAll('\n','\r\n'),{},[],false],['Open-Mathematics-Claim: stale',{},[],false],
   ['Open-Mathematics-Process: 5',{},[],false],['Open-Mathematics-Retry: 5 0x'+'b'.repeat(64),{},[],false],
  ]){
   fs.writeFileSync(pathEvent,JSON.stringify({action:'created',repository:{full_name:repo},issue:{number:1,pull_request:{}},
    comment:{id:123,body:text}}));
   const output=path.join(dir,'output');
   fs.writeFileSync(output,'');
   const run=spawnSync(process.execPath,['--import',preload,script,'--gate'],{encoding:'utf8',
    env:{PATH:process.env.PATH,GITHUB_EVENT_NAME:'issue_comment',GITHUB_OUTPUT:output,GITHUB_REF:'refs/heads/main',
     GITHUB_EVENT_PATH:pathEvent,GITHUB_REPOSITORY:repo,GITHUB_TOKEN:'test',OPEN_GATE_MAX_WAITING:'1',...extra}});
   assert.equal(run.status===0,covered,'every other case needs the missing problem checkout');
   assert.equal(fs.readFileSync(output,'utf8'),covered?'work=false\n':'');
   assert.deepEqual(run.stdout.split('\n').filter(l=>l.startsWith('https:')),urls);
  }
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('a claim or wake comment does not queue when enough worker runs already wait, and its claim is reported as waiting',async()=>{
 const found=value=>async()=>value;
 const counted=[];
 const waitingRuns=value=>async()=>{counted.push(value);return value;};
 const wake={comment:{id:70,body:'Open-Mathematics-Process: 7'}};
 for(const event of [{comment:{id:7,body:'Open-Mathematics-Claim: abc'}},wake]){
  // At the limit the run stays out; one below it queues as before.
  assert.deepEqual(await openGateDecision({eventName:'issue_comment',event,selectQueued:found({selected:claim(7),fallback:false}),waitingRuns:waitingRuns(4),maxWaiting:4}),
   {work:false,reason:'executor queue covered',commentId:7,waiting:4});
  assert.deepEqual(await openGateDecision({eventName:'issue_comment',event,selectQueued:found({selected:claim(7),fallback:false}),waitingRuns:waitingRuns(3),maxWaiting:4}),
   {work:true,reason:'triggering claim',commentId:7});
 }
 // The fallback claim is somebody else's: the same rule applies.
 assert.equal((await openGateDecision({eventName:'issue_comment',event:wake,selectQueued:found({selected:claim(9),fallback:true}),waitingRuns:waitingRuns(100),maxWaiting:4})).work,false);
 // Without a selectable claim the count is never read: the "no eligible claim" answer and its hint are unchanged.
 counted.length=0;
 assert.deepEqual(await openGateDecision({eventName:'issue_comment',event:wake,selectQueued:found({selected:null,fallback:true}),waitingRuns:waitingRuns(100),maxWaiting:4}),
  {work:false,reason:'no eligible claim'});
 assert.deepEqual(counted,[]);
});

test('retry comments, dispatches and recovery runs are never stopped by the count',async()=>{
 const selectQueued=async()=>({selected:claim(7),fallback:false});
 const full=async()=>100;
 assert.deepEqual(await openGateDecision({eventName:'issue_comment',event:{comment:{id:71,body:'Open-Mathematics-Retry: 7 0x'+'a'.repeat(64)}},selectQueued,waitingRuns:full,maxWaiting:4}),
  {work:true,reason:'triggering claim',commentId:7});
 for(const eventName of ['workflow_dispatch','workflow_run','push'])
  assert.deepEqual(await openGateDecision({eventName,event:{inputs:{comment_id:'7'}},selectQueued,waitingRuns:full,maxWaiting:4,scheduleMaxWaiting:8}),
   {work:true,reason:'non-comment trigger'});
});

test('a scheduled run stays out only above its own higher limit',async()=>{
 const never=async()=>{throw Error('a scheduled run never selects in the gate');};
 assert.deepEqual(await openGateDecision({eventName:'schedule',selectQueued:never,waitingRuns:async()=>8,maxWaiting:4,scheduleMaxWaiting:8}),
  {work:false,reason:'executor queue covered',waiting:8});
 assert.deepEqual(await openGateDecision({eventName:'schedule',selectQueued:never,waitingRuns:async()=>7,maxWaiting:4,scheduleMaxWaiting:8}),
  {work:true,reason:'non-comment trigger'});
 assert.ok(GATE_SCHEDULE_MAX_WAITING>GATE_MAX_WAITING,'the schedule keeps queueing after comment runs stop');
});

test('an unreadable count or a rule turned off stops nothing',async()=>{
 const selectQueued=async()=>({selected:claim(7),fallback:false});
 const event={comment:{id:7,body:'Open-Mathematics-Claim: abc'}};
 for(const waiting of [null,undefined,NaN,-1,'100',1.5]){
  assert.equal((await openGateDecision({eventName:'issue_comment',event,selectQueued,waitingRuns:async()=>waiting,maxWaiting:4})).work,true,String(waiting));
  assert.equal((await openGateDecision({eventName:'schedule',waitingRuns:async()=>waiting,scheduleMaxWaiting:8})).work,true,String(waiting));
 }
 let read=0;
 const counting=async()=>{read++;return 100;};
 assert.equal((await openGateDecision({eventName:'issue_comment',event,selectQueued,waitingRuns:counting,maxWaiting:0})).work,true);
 assert.equal((await openGateDecision({eventName:'schedule',waitingRuns:counting,scheduleMaxWaiting:0})).work,true);
 assert.equal((await openGateDecision({eventName:'issue_comment',event,selectQueued})).work,true,'the default is off for direct callers');
 assert.equal(read,0,'a rule that is off does not spend a request');
});

test('the limit comes from a repository variable: empty keeps the default, 0/off/false turns the rule off',()=>{
 for(const raw of [undefined,null,'','  ','abc','-3','4.5','1000','0x4'])assert.equal(gateWaitingLimit(raw,4),4,String(raw));
 for(const raw of ['0','off','OFF','false',' 0 '])assert.equal(gateWaitingLimit(raw,4),0,raw);
 assert.equal(gateWaitingLimit('12',4),12);
 assert.equal(gateWaitingLimit(' 2 ',4),2);
});

test('the count queries pending first in one request, falls back to waiting/queued only below limit, excludes currentRunId, and never throws',async()=>{
 const NOW=Date.parse('2026-12-12T12:00:00Z');
 const mkRun=(hoursAgo,id)=>({...(id!==undefined?{id}:{}),created_at:new Date(NOW-hoursAgo*3_600_000).toISOString()});
 const waiting=(...hoursAgo)=>hoursAgo.map(h=>mkRun(h));
 const byStatus=map=>{
  const paths=[];
  return {
   paths,
   github:{request:async url=>{
    paths.push(url);
    const status=new URL('https://x'+url).searchParams.get('status');
    const answer=Object.hasOwn(map,status)?map[status]:{total_count:0,workflow_runs:[]};
    if(answer instanceof Error)throw answer;
    return answer;
   }},
  };
 };
 // Pending alone meets limit: single request, returns total_count.
 {
  const {paths,github}=byStatus({pending:{total_count:37,workflow_runs:waiting(0.1,0.5,1,2)}});
  assert.equal(await countWaitingWorkerRuns(github,{limit:4,now:()=>NOW}),37);
  assert.deepEqual(paths,['/actions/workflows/research.yml/runs?status=pending&per_page=4']);
 }
 // Empty across all three statuses.
 {
  const {paths,github}=byStatus({});
  assert.equal(await countWaitingWorkerRuns(github,{limit:4,now:()=>NOW}),0);
  assert.deepEqual(paths,[
   '/actions/workflows/research.yml/runs?status=pending&per_page=4',
   '/actions/workflows/research.yml/runs?status=waiting&per_page=4',
   '/actions/workflows/research.yml/runs?status=queued&per_page=4',
  ]);
 }
 // Below limit in pending, met in waiting: stops before querying queued.
 {
  const {paths,github}=byStatus({
   pending:{total_count:1,workflow_runs:[mkRun(1,101)]},
   waiting:{total_count:3,workflow_runs:[mkRun(0.5,102),mkRun(1,103),mkRun(2,104)]},
   queued:{total_count:5,workflow_runs:[mkRun(0.1,105)]},
  });
  assert.equal(await countWaitingWorkerRuns(github,{limit:4,now:()=>NOW}),4);
  assert.deepEqual(paths,[
   '/actions/workflows/research.yml/runs?status=pending&per_page=4',
   '/actions/workflows/research.yml/runs?status=waiting&per_page=4',
  ]);
 }
 // Deduplicates a run that transitions between statuses across calls.
 {
  const {github}=byStatus({
   pending:{total_count:1,workflow_runs:[mkRun(1,101)]},
   waiting:{total_count:2,workflow_runs:[mkRun(1,101),mkRun(1,102)]},
   queued:{total_count:1,workflow_runs:[mkRun(1,103)]},
  });
  assert.equal(await countWaitingWorkerRuns(github,{limit:4,now:()=>NOW}),3);
 }
 // Excludes currentRunId from both workflow_runs and total_count, requesting size+1.
 {
  const {paths,github}=byStatus({
   pending:{total_count:5,workflow_runs:[mkRun(0.1,999),mkRun(0.2,101),mkRun(0.3,102),mkRun(0.4,103),mkRun(0.5,104)]},
  });
  assert.equal(await countWaitingWorkerRuns(github,{limit:4,now:()=>NOW,currentRunId:'999'}),4);
  assert.deepEqual(paths,['/actions/workflows/research.yml/runs?status=pending&per_page=5']);
 }
 {
  const {github}=byStatus({
   pending:{total_count:1,workflow_runs:[mkRun(0.1,999)]},
  });
  assert.equal(await countWaitingWorkerRuns(github,{limit:1,now:()=>NOW,currentRunId:999}),0);
 }
 // Runs that have waited more than 12 hours are no sign that the queue moves: they do not count.
 {
  const {github}=byStatus({pending:{total_count:100,workflow_runs:waiting(1,2,13,30)}});
  assert.equal(await countWaitingWorkerRuns(github,{limit:4,now:()=>NOW}),2);
 }
 {
  const {github}=byStatus({pending:{total_count:100,workflow_runs:waiting(13,25,26,27)}});
  assert.equal(await countWaitingWorkerRuns(github,{limit:4,now:()=>NOW}),0);
 }
 // Stale >12h queued phantom runs are ignored while a fresh queued run (5 min old) is counted.
 {
  const {github}=byStatus({
   queued:{total_count:3,workflow_runs:[mkRun(240,201),mkRun(240,202),mkRun(13,203)]},
  });
  assert.equal(await countWaitingWorkerRuns(github,{limit:1,now:()=>NOW}),0);
 }
 {
  const {github}=byStatus({
   queued:{total_count:3,workflow_runs:[mkRun(5/60,204),mkRun(240,201),mkRun(240,202)]},
  });
  assert.equal(await countWaitingWorkerRuns(github,{limit:4,now:()=>NOW}),1);
 }
 // Fallback to updated_at when created_at is missing; missing/unparseable timestamps fail safe (counted).
 {
  const {github}=byStatus({
   queued:{total_count:3,workflow_runs:[
    {id:301,updated_at:new Date(NOW-13*3_600_000).toISOString()},
    {id:302,updated_at:new Date(NOW-5*60_000).toISOString()},
    {id:303},
   ]},
  });
  assert.equal(await countWaitingWorkerRuns(github,{limit:4,now:()=>NOW}),2);
 }
 for(const bad of [Error('GitHub 502'),null,{},{total_count:'37'},{total_count:-1},[],{total_count:3}]){
  const {github}=byStatus({pending:bad});
  assert.equal(await countWaitingWorkerRuns(github,{limit:4,now:()=>NOW}),null);
 }
});
