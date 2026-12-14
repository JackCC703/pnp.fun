import test from 'node:test';
import assert from 'node:assert/strict';
import {PREVERIFY_RUN_MAX_AGE_MS,listPreverifyInFlight,preverifyHoldProbe,preverifyPendingReader,preverifyRunName} from '../github/preverify-cache.mjs';
import {needsDockerPlan,preverifyWaitEnabled,releaseOnlyClaim,selectReadyClaim,signedBefore} from '../github/open-select.mjs';

const quiet={log(){},warn(){}};

// ---------------------------------------------------------------- run names

test('run names render per pull request or per claim comment',()=>{
 assert.equal(preverifyRunName({pr:12}),'Open research pre-verification PR 12');
 assert.equal(preverifyRunName({commentId:34}),'Open research pre-verification comment 34');
 assert.equal(preverifyRunName({pr:12,commentId:34}),'Open research pre-verification PR 12');
});

// ---------------------------------------------------------------- listPreverifyInFlight

const run=(overrides={})=>({status:'in_progress',created_at:new Date().toISOString(),event:'issue_comment',display_title:preverifyRunName({pr:12}),actor:{id:17},...overrides});
const listWith=async(runs,{requests,now,maxAgeMs}={})=>listPreverifyInFlight({now,maxAgeMs,github:{request:async url=>{requests?.push(url);return {workflow_runs:runs};}}});

test('the run list is read from the preverify workflow, one page filtered for active runs',async()=>{
 const requests=[];
 await listWith([],{requests});
 assert.deepEqual(requests,['/actions/workflows/preverify.yml/runs?status=in_progress&per_page=100']);
});

test('running comment runs are keyed by pull request with the actor id',async()=>{
 const {prs,comments}=await listWith([
  run(),
  run({status:'in_progress',actor:{id:99}}),
  run({display_title:preverifyRunName({pr:13}),actor:{id:5}}),
 ]);
 assert.deepEqual([...prs.keys()],[12,13]);
 assert.deepEqual([...prs.get(12)].sort(),[17,99]);
 assert.deepEqual([...prs.get(13)],[5]);
 assert.equal(comments.size,0);
});

test('manual dispatch runs are keyed by comment id',async()=>{
 const {prs,comments}=await listWith([
  run({event:'workflow_dispatch',display_title:preverifyRunName({commentId:34}),actor:undefined}),
  run({event:'workflow_dispatch',display_title:preverifyRunName({commentId:35}),status:'queued'}),
 ]);
 assert.deepEqual([...comments],[34]);
 assert.equal(prs.size,0);
});

test('completed runs are ignored, whatever their conclusion',async()=>{
 const {prs,comments}=await listWith([
  run({status:'completed',conclusion:'success'}),
  run({status:'completed',conclusion:'failure'}),
  run({status:'completed',event:'workflow_dispatch',display_title:preverifyRunName({commentId:34})}),
 ]);
 assert.equal(prs.size,0);
 assert.equal(comments.size,0);
});

test('titles that do not match the rendered run name are ignored',async()=>{
 const titles=[
  'Open research pre-verification',
  'Open research pre-verification PR',
  'Open research pre-verification PR 0',
  'Open research pre-verification PR 012x',
  'Open research pre-verification PR 12 extra',
  'open research pre-verification PR 12',
  'Open research pre-verification PR -12',
  'Open research pre-verification PR 12345678901234567890',
  'Some other workflow PR 12',
  '',
  undefined,
  7,
 ];
 const {prs,comments}=await listWith(titles.map(display_title=>run({display_title})));
 assert.equal(prs.size,0);
 assert.equal(comments.size,0);
 const dispatch=await listWith(titles.map(display_title=>run({event:'workflow_dispatch',display_title})));
 assert.equal(dispatch.comments.size,0);
});

test('a comment-triggered run without a usable actor id is ignored',async()=>{
 for(const actor of [undefined,null,{},{id:'17'},{id:0},{id:-3},{id:1.5},{id:null}]){
  const {prs}=await listWith([run({actor})]);
  assert.equal(prs.size,0,JSON.stringify(actor));
 }
});

test('a dispatch run with a PR-style title never counts for comments, and a comment run never counts for a PR',async()=>{
 const dispatchPr=await listWith([run({event:'workflow_dispatch',display_title:preverifyRunName({pr:12})})]);
 assert.equal(dispatchPr.comments.size,0);
 assert.equal(dispatchPr.prs.size,0);
 const commentTitleOnIssueComment=await listWith([run({display_title:preverifyRunName({commentId:34})})]);
 assert.equal(commentTitleOnIssueComment.comments.size,0);
 assert.equal(commentTitleOnIssueComment.prs.size,0);
 const otherEvent=await listWith([run({event:'push'}),run({event:'schedule',display_title:preverifyRunName({commentId:34})})]);
 assert.equal(otherEvent.prs.size,0);
 assert.equal(otherEvent.comments.size,0);
});

test('malformed run entries and lists are skipped without throwing',async()=>{
 const {prs}=await listWith([null,undefined,'x',{},{status:5},run({status:undefined}),run()]);
 assert.deepEqual([...prs.keys()],[12]);
 for(const body of [undefined,null,{},{workflow_runs:null},{workflow_runs:'x'},[]]){
  const empty=await listPreverifyInFlight({github:{request:async()=>body}});
  assert.equal(empty.prs.size,0);
  assert.equal(empty.comments.size,0);
 }
});

test('a failing request gives nothing pending and never throws',async()=>{
 const result=await listPreverifyInFlight({github:{request:async()=>{throw Error('GitHub 502');}}});
 assert.equal(result.prs.size,0);
 assert.equal(result.comments.size,0);
 const sync=await listPreverifyInFlight({github:{request:()=>{throw Error('sync throw');}}});
 assert.equal(sync.prs.size,0);
 const none=await listPreverifyInFlight({github:undefined});
 assert.equal(none.prs.size,0);
 assert.equal(none.comments.size,0);
});

// ---------------------------------------------------------------- preverifyPendingReader

const candidate=(pr=12,commentId=500)=>({commentId,claim:{pr}});
function reader({prs=new Map(),comments=new Set(),author=17,ttlMs,clock={t:0},prThrows=false}={}){
 const calls={list:0,pr:[]};
 const github={pr:async n=>{calls.pr.push(n);if(prThrows)throw Error('GitHub 404');return {user:{id:author}};}};
 const list=async({github:g})=>{assert.equal(g,github);calls.list++;return {prs,comments,ok:true};};
 const pending=preverifyPendingReader({github,ttlMs,now:()=>clock.t,list});
 return {pending,calls,clock};
}

test('a claim is pending when a run by the pull request author is in flight',async()=>{
 const {pending,calls}=reader({prs:new Map([[12,new Set([17])]])});
 assert.equal(await pending(candidate(12)),true);
 assert.deepEqual(calls.pr,[12]);
 assert.equal(await pending(candidate(13)),false);
});

test('a run by a different account than the pull request author does not make the claim pending',async()=>{
 const {pending}=reader({prs:new Map([[12,new Set([99])]]),author:17});
 assert.equal(await pending(candidate(12)),false);
 // Any one matching actor is enough.
 const mixed=reader({prs:new Map([[12,new Set([99,17])]]),author:17});
 assert.equal(await mixed.pending(candidate(12)),true);
});

test('a claim whose comment id has a dispatch run in flight is pending without reading the pull request',async()=>{
 const {pending,calls}=reader({comments:new Set([500])});
 assert.equal(await pending(candidate(12,500)),true);
 assert.equal(await pending({commentId:'500',claim:{pr:12}}),true);
 assert.equal(await pending(candidate(12,501)),false);
 assert.deepEqual(calls.pr,[]);
});

test('candidates without a valid pull request number are never pending and cause no list read',async()=>{
 const {pending,calls}=reader({prs:new Map([[12,new Set([17])]]),comments:new Set([500])});
 for(const value of [undefined,null,{},{commentId:500},{commentId:500,claim:{}},{commentId:500,claim:{pr:0}},{commentId:500,claim:{pr:-1}},{commentId:500,claim:{pr:'12'}},{commentId:500,claim:{pr:1.5}}])
  assert.equal(await pending(value),false,JSON.stringify(value));
 assert.equal(calls.list,0);
});

test('the run list is read once within the ttl and again after it',async()=>{
 const clock={t:1000};
 const {pending,calls}=reader({prs:new Map([[12,new Set([17])]]),ttlMs:20_000,clock});
 await pending(candidate(12));
 await pending(candidate(13));
 await pending(candidate(12,501));
 assert.equal(calls.list,1);
 clock.t+=19_999;
 await pending(candidate(12));
 assert.equal(calls.list,1);
 clock.t+=1;
 await pending(candidate(12));
 assert.equal(calls.list,2);
 await pending(candidate(12));
 assert.equal(calls.list,2);
});

test('the default ttl is twenty-five seconds',async()=>{
 const clock={t:0};
 const {pending,calls}=reader({prs:new Map(),clock});
 await pending(candidate());
 clock.t=24_999;
 await pending(candidate());
 assert.equal(calls.list,1);
 clock.t=25_000;
 await pending(candidate());
 assert.equal(calls.list,2);
});

test('a re-read reflects a run that has since ended',async()=>{
 const clock={t:0};
 const state={prs:new Map([[12,new Set([17])]])};
 const github={pr:async()=>({user:{id:17}})};
 const pending=preverifyPendingReader({github,ttlMs:1000,now:()=>clock.t,list:async()=>({prs:state.prs,comments:new Set(),ok:true})});
 assert.equal(await pending(candidate(12)),true);
 state.prs=new Map();
 assert.equal(await pending(candidate(12)),true,'still cached inside the ttl');
 clock.t=1000;
 assert.equal(await pending(candidate(12)),false);
});

test('a pull request read that fails gives null',async()=>{
 const {pending,calls}=reader({prs:new Map([[12,new Set([17])]]),prThrows:true});
 assert.equal(await pending(candidate(12)),null);
 assert.deepEqual(calls.pr,[12]);
 // A pull request without a user gives false as well.
 const noUser=preverifyPendingReader({github:{pr:async()=>({})},list:async()=>({prs:new Map([[12,new Set([17])]]),comments:new Set(),ok:true})});
 assert.equal(await noUser(candidate(12)),null);
 const badId=preverifyPendingReader({github:{pr:async()=>({user:{id:'17'}})},list:async()=>({prs:new Map([[12,new Set([17])]]),comments:new Set(),ok:true})});
 assert.equal(await badId(candidate(12)),null);
});

test('a failing list function, or a list that is not ok, gives null',async()=>{
 const pending=preverifyPendingReader({github:{pr:async()=>({user:{id:17}})},list:async()=>{throw Error('boom');}});
 assert.equal(await pending(candidate(12)),null);
 const notOk=preverifyPendingReader({github:{pr:async()=>({user:{id:17}})},list:async()=>({prs:new Map([[12,new Set([17])]]),comments:new Set([500]),ok:false})});
 assert.equal(await notOk(candidate(12,500)),null);
 const missing=preverifyPendingReader({github:{pr:async()=>({user:{id:17}})},list:async()=>({prs:new Map(),comments:new Set()})});
 assert.equal(await missing(candidate(12)),null);
});

test('github.request throwing through the default list gives null (unreadable)',async()=>{
 const pending=preverifyPendingReader({github:{request:async()=>{throw Error('GitHub 502');},pr:async()=>({user:{id:17}})}});
 assert.equal(await pending(candidate(12)),null);
});

test('the default list reads real run data end to end',async()=>{
 const github={
  request:async()=>({workflow_runs:[run(),run({status:'completed',display_title:preverifyRunName({pr:13})})]}),
  pr:async n=>({user:{id:n===12?17:17}}),
 };
 const pending=preverifyPendingReader({github});
 assert.equal(await pending(candidate(12)),true);
 assert.equal(await pending(candidate(13)),false);
});

// ---------------------------------------------------------------- small helpers

test('needsDockerPlan treats anything but an explicit no-Lean, no-ratchet plan as Docker',()=>{
 assert.equal(needsDockerPlan({needs_lean:false}),false);
 assert.equal(needsDockerPlan({needs_lean:false,needs_ratchet:false}),false);
 assert.equal(needsDockerPlan({needs_lean:true}),true);
 assert.equal(needsDockerPlan({needs_lean:false,needs_ratchet:true}),true);
 assert.equal(needsDockerPlan({}),true);
 assert.equal(needsDockerPlan(null),true);
 assert.equal(needsDockerPlan(undefined),true);
});

test('signedBefore needs two parseable times and breaks ties by the lower comment id',()=>{
 const at=(createdAt,commentId)=>({createdAt,commentId});
 assert.equal(signedBefore(at('2026-12-07T12:00:00Z',9),at('2026-12-07T12:01:00Z',1)),true);
 assert.equal(signedBefore(at('2026-12-07T12:01:00Z',1),at('2026-12-07T12:00:00Z',9)),false);
 assert.equal(signedBefore(at('2026-12-07T12:00:00Z',1),at('2026-12-07T12:00:00Z',2)),true);
 assert.equal(signedBefore(at('2026-12-07T12:00:00Z',2),at('2026-12-07T12:00:00Z',1)),false);
 assert.equal(signedBefore(at('2026-12-07T12:00:00Z',1),at('2026-12-07T12:00:00Z',1)),false);
 for(const bad of [undefined,null,'','nope'])
  for(const [a,b] of [[at(bad,1),at('2026-12-07T12:00:00Z',2)],[at('2026-12-07T12:00:00Z',1),at(bad,2)],[at(bad,1),at(bad,2)]])
   assert.equal(signedBefore(a,b),false,String(bad));
 assert.equal(signedBefore(undefined,undefined),false);
});

test('OPEN_WORKER_PREVERIFY_WAIT disables the wait only for 0, false or off',()=>{
 for(const value of [undefined,'','1','true','on','yes','anything',' 1 ','2'])
  assert.equal(preverifyWaitEnabled({OPEN_WORKER_PREVERIFY_WAIT:value}),true,String(value));
 for(const value of ['0','false','off','FALSE','Off',' 0 ',' off '])
  assert.equal(preverifyWaitEnabled({OPEN_WORKER_PREVERIFY_WAIT:value}),false,String(value));
 assert.equal(preverifyWaitEnabled({}),true);
 assert.equal(preverifyWaitEnabled(undefined),true);
});

// ---------------------------------------------------------------- selectReadyClaim

const T0=Date.parse('2026-12-07T12:00:00Z');
const at=minutes=>new Date(T0+minutes*60_000).toISOString();
const claim=(commentId,minutes,extra={})=>({commentId,id:`pr-${commentId}`,createdAt:minutes===null?'garbage':at(minutes),claim:{pr:commentId},...extra});

// A queue in selection order. `docker` ids need Docker; `pending` ids are still running.
function harness({queue,docker=[],pending=[],afterPolls={}}={}){
 const clock={t:5_000_000};
 const state={docker:new Set(docker),pending:new Set(pending)};
 const calls={scan:[],plan:0,pending:0,wait:[]};
 // afterPolls: poll count -> mutation, applied when that many waits have happened.
 const apply=()=>{for(const [polls,mutate] of Object.entries(afterPolls))if(calls.wait.length>=Number(polls))mutate(state);};
 const options={
  selectFirst:async()=>({selected:queue[0]??null,fallback:false}),
  scan:async exclude=>{calls.scan.push([...exclude].sort((a,b)=>a-b));return queue.find(item=>!exclude.has(item.commentId))??null;},
  plan:async item=>{calls.plan++;apply();return item&&state.docker.has(item.commentId)?{needs_lean:true}:{needs_lean:false};},
  pending:async item=>{calls.pending++;apply();return state.pending.has(item.commentId);},
  wait:async ms=>{calls.wait.push(ms);clock.t+=ms;},
  now:()=>clock.t,
  capMs:600_000,
  pollMs:30_000,
  log:quiet,
 };
 return {options,state,calls,clock};
}

test('one listing per held primary scan, refreshed after a stale head',async()=>{
 const h=harness({queue:[claim(1,0),claim(2,2),claim(3,3)],docker:[1,2],pending:[1,2]});
 let calls=0;
 const github={request:async()=>[{number:++calls}]};
 const seen=[];
 await selectReadyClaim({...h.options,stale:async item=>item.commentId===1,
  scan:async (exclude,listPulls)=>{
   if(listPulls)seen.push((await listPulls(github,'research',1))[0].number);
   return h.options.scan(exclude);
  }});
 assert.equal(calls,2);
 assert.deepEqual(seen,[1,1,1,2,2]);
});

test('an empty first selection is returned unchanged and nothing is scanned',async()=>{
 const h=harness({queue:[]});
 const result=await selectReadyClaim(h.options);
 assert.deepEqual(result,{selected:null,fallback:false,plan:{needs_lean:false},waitedMs:0});
 assert.equal(h.calls.scan.length,0);
 assert.equal(h.calls.wait.length,0);
});

test('a first claim that needs no Docker is returned exactly, even if the pending check would say yes',async()=>{
 const first=claim(100,0);
 const h=harness({queue:[first,claim(101,-5)],pending:[100]});
 const result=await selectReadyClaim({...h.options,selectFirst:async()=>({selected:first,fallback:true})});
 assert.deepEqual(result,{selected:first,fallback:true,plan:{needs_lean:false},waitedMs:0});
 assert.deepEqual(Object.keys(result).sort(),['fallback','plan','selected','waitedMs']);
 assert.equal(h.calls.scan.length,0);
});

test('a ratchet-only plan counts as needing Docker',async()=>{
 const first=claim(100,0);
 const h=harness({queue:[first],pending:[100]});
 h.options.plan=async()=>({needs_lean:false,needs_ratchet:true});
 const result=await selectReadyClaim({...h.options,capMs:60_000});
 assert.equal(result.capped,true);
 assert.ok(h.calls.scan.length>0);
});

test('a Docker claim that is not pending is returned exactly and nothing is scanned',async()=>{
 const first=claim(100,0);
 const h=harness({queue:[first,claim(101,-5)],docker:[100,101]});
 const result=await selectReadyClaim(h.options);
 assert.deepEqual(result,{selected:first,fallback:false,plan:{needs_lean:true},waitedMs:0});
 assert.equal(h.calls.scan.length,0);
 assert.equal(h.calls.wait.length,0);
 assert.equal(h.calls.pending,1);
});

test('an earlier-signed ready claim passes a pending first claim',async()=>{
 const held=claim(100,10),earlier=claim(101,0);
 const h=harness({queue:[held,earlier],docker:[100],pending:[100]});
 const result=await selectReadyClaim(h.options);
 assert.equal(result.selected,earlier);
 assert.equal(result.fallback,true);
 assert.equal(result.passed,100);
 assert.deepEqual(result.plan,{needs_lean:false});
 assert.deepEqual(h.calls.scan,[[100]]);
 assert.equal(h.calls.wait.length,0);
});

test('an earlier-signed Docker claim that is not pending also passes, with its Docker plan',async()=>{
 const held=claim(100,10),earlier=claim(101,0);
 const h=harness({queue:[held,earlier],docker:[100,101],pending:[100]});
 const result=await selectReadyClaim(h.options);
 assert.equal(result.selected,earlier);
 assert.equal(result.passed,100);
 assert.deepEqual(result.plan,{needs_lean:true});
});

test('a later-signed claim is never returned, even when it needs no Docker',async()=>{
 const held=claim(100,0),later=claim(101,5),latest=claim(102,6);
 const h=harness({queue:[held,later,latest],docker:[100],pending:[100]});
 const result=await selectReadyClaim({...h.options,capMs:90_000});
 assert.equal(result.selected,held);
 assert.equal(result.capped,true);
 assert.equal(result.passed,undefined);
 assert.deepEqual(h.calls.scan,[[100],[100,101],[100,101,102]]);
});

test('each scan excludes every comment id held so far',async()=>{
 const held=claim(100,10),laterA=claim(101,20),laterB=claim(102,30),earlier=claim(103,0);
 const h=harness({queue:[held,laterA,laterB,earlier],docker:[100],pending:[100]});
 const result=await selectReadyClaim(h.options);
 assert.deepEqual(h.calls.scan,[[100],[100,101],[100,101,102]]);
 assert.equal(result.selected,earlier);
 assert.equal(result.passed,100);
});

test('equal createdAt times break ties by the lower comment id',async()=>{
 const held=claim(200,5,{createdAt:at(5)});
 const lowerId=claim(100,5),higherId=claim(300,5);
 const pass=harness({queue:[held,lowerId],docker:[200],pending:[200]});
 const passed=await selectReadyClaim(pass.options);
 assert.equal(passed.selected,lowerId);
 assert.equal(passed.passed,200);
 const stay=harness({queue:[held,higherId],docker:[200],pending:[200]});
 const stayed=await selectReadyClaim({...stay.options,capMs:60_000});
 assert.equal(stayed.selected,held);
 assert.equal(stayed.capped,true);
});

test('a claim with an unparseable createdAt never passes a held claim',async()=>{
 const held=claim(100,5),unknown=claim(101,null);
 const h=harness({queue:[held,unknown],docker:[100],pending:[100]});
 const result=await selectReadyClaim({...h.options,capMs:60_000});
 assert.equal(result.selected,held);
 assert.equal(result.capped,true);
 assert.equal(result.passed,undefined);
 // A held claim with an unparseable time cannot be passed either.
 const heldUnknown=claim(100,null),dated=claim(101,0);
 const g=harness({queue:[heldUnknown,dated],docker:[100],pending:[100]});
 const second=await selectReadyClaim({...g.options,capMs:60_000});
 assert.equal(second.selected,heldUnknown);
 assert.equal(second.capped,true);
});

test('when a ready claim cannot pass, nothing is selected before the wait ends',async()=>{
 const held=claim(100,0),later=claim(101,5);
 const h=harness({queue:[held,later],docker:[100],pending:[100],afterPolls:{2:state=>state.docker.delete(100)}});
 const result=await selectReadyClaim(h.options);
 assert.equal(result.selected,held);
 assert.deepEqual(result.plan,{needs_lean:false});
 assert.equal(result.capped,undefined);
});

test('the wait polls at pollMs and returns the claim once its artifact arrives',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100],pending:[100],afterPolls:{3:state=>state.docker.delete(100)}});
 const result=await selectReadyClaim({...h.options,pollMs:30_000});
 assert.equal(result.selected,held);
 assert.equal(result.fallback,false);
 assert.deepEqual(result.plan,{needs_lean:false});
 assert.deepEqual(h.calls.wait,[30_000,30_000,30_000]);
 assert.equal(result.waitedMs,90_000);
 assert.equal(result.capped,undefined);
});

test('a run that ended without a result returns the claim with its Docker plan, not capped',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100],pending:[100],afterPolls:{2:state=>state.pending.delete(100)}});
 const result=await selectReadyClaim({...h.options,pollMs:10_000});
 assert.equal(result.selected,held);
 assert.deepEqual(result.plan,{needs_lean:true});
 assert.equal(result.capped,undefined);
 assert.equal(result.waitedMs,20_000);
 assert.deepEqual(h.calls.wait,[10_000,10_000]);
});

test('the first claim keeps its fallback flag when it is returned after the wait',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100],pending:[100],afterPolls:{1:state=>state.docker.delete(100)}});
 const result=await selectReadyClaim({...h.options,selectFirst:async()=>({selected:held,fallback:true})});
 assert.equal(result.selected,held);
 assert.equal(result.fallback,true);
});

test('after capMs the first claim is returned with its Docker plan and capped:true',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100],pending:[100]});
 const result=await selectReadyClaim({...h.options,capMs:25_000,pollMs:10_000});
 assert.equal(result.selected,held);
 assert.equal(result.capped,true);
 assert.deepEqual(result.plan,{needs_lean:true});
 assert.equal(result.fallback,false);
 // Checks at 0, 10, 20 and 30 seconds; the cap trips on the fourth.
 assert.deepEqual(h.calls.wait,[10_000,10_000,10_000]);
 assert.equal(result.waitedMs,30_000);
});

test('waitedMs reflects the fake clock, including time spent inside plan and scan',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100],pending:[100],afterPolls:{2:state=>state.docker.delete(100)}});
 const plan=h.options.plan;
 h.options.plan=async item=>{h.clock.t+=7;return plan(item);};
 const result=await selectReadyClaim({...h.options,pollMs:1000});
 assert.equal(result.waitedMs,h.clock.t-5_000_000);
 assert.ok(result.waitedMs>=2000);
});

test('scan is not called again during the wait',async()=>{
 const held=claim(100,0),later=claim(101,5);
 const h=harness({queue:[held,later],docker:[100],pending:[100],afterPolls:{5:state=>state.docker.delete(100)}});
 await selectReadyClaim({...h.options,pollMs:1000});
 assert.equal(h.calls.wait.length,5);
 assert.deepEqual(h.calls.scan,[[100],[100,101]]);
});

test('an earlier-signed pending claim is watched and returned when it resolves before the first claim',async()=>{
 const held=claim(100,10),earlierPending=claim(101,0);
 const h=harness({queue:[held,earlierPending],docker:[100,101],pending:[100,101],
  afterPolls:{2:state=>state.docker.delete(101)}});
 const result=await selectReadyClaim({...h.options,pollMs:5000});
 assert.equal(result.selected,earlierPending);
 assert.equal(result.fallback,true);
 assert.deepEqual(result.plan,{needs_lean:false});
 assert.equal(result.capped,undefined);
 assert.equal(result.waitedMs,10_000);
 assert.deepEqual(h.calls.scan,[[100],[100,101]]);
});

test('an earlier-signed pending claim whose run ended is returned with its Docker plan',async()=>{
 const held=claim(100,10),earlierPending=claim(101,0);
 const h=harness({queue:[held,earlierPending],docker:[100,101],pending:[100,101],
  afterPolls:{1:state=>state.pending.delete(101)}});
 const result=await selectReadyClaim({...h.options,pollMs:5000});
 assert.equal(result.selected,earlierPending);
 assert.equal(result.fallback,true);
 assert.deepEqual(result.plan,{needs_lean:true});
});

test('watched claims are re-judged earlier-signed first, then the first claim',async()=>{
 const held=claim(100,10),mid=claim(101,5),earliest=claim(102,0);
 const order=[];
 const h=harness({queue:[held,mid,earliest],docker:[100,101,102],pending:[100,101,102],
  afterPolls:{1:state=>{state.docker.delete(100);state.docker.delete(101);state.docker.delete(102);}}});
 const plan=h.options.plan;
 h.options.plan=async item=>{order.push(item.commentId);return plan(item);};
 // The scan finds mid before earliest only if both are still unexcluded; make the queue order match selection.
 const result=await selectReadyClaim({...h.options,pollMs:1000});
 assert.equal(result.selected,earliest);
 assert.equal(result.fallback,true);
 // After the scan phase the wait round starts with the earliest-signed watched claim.
 const wait=order.slice(order.lastIndexOf(102));
 assert.equal(wait[0],102);
});

test('the first claim wins when it resolves and no earlier-signed claim has',async()=>{
 const held=claim(100,10),earlierPending=claim(101,0);
 const h=harness({queue:[held,earlierPending],docker:[100,101],pending:[100,101],
  afterPolls:{1:state=>{state.docker.delete(100);}}});
 const result=await selectReadyClaim({...h.options,pollMs:1000});
 assert.equal(result.selected,held);
 assert.deepEqual(result.plan,{needs_lean:false});
});

test('the scan phase is bounded',async()=>{
 const held=claim(100,0);
 const queue=[held,...Array.from({length:20},(_,index)=>claim(200+index,5+index))];
 const h=harness({queue,docker:[100],pending:[100]});
 const result=await selectReadyClaim({...h.options,capMs:60_000});
 assert.equal(result.capped,true);
 assert.ok(h.calls.scan.length<=8,`scans: ${h.calls.scan.length}`);
 assert.ok(h.calls.scan.length>=2);
});

test('a scan result that repeats a held claim ends the scan phase',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100],pending:[100]});
 let scans=0;
 h.options.scan=async()=>{scans++;return held;};
 const result=await selectReadyClaim({...h.options,capMs:30_000});
 assert.equal(scans,1);
 assert.equal(result.capped,true);
});

test('a scan result without a positive comment id is ignored',async()=>{
 const held=claim(100,10);
 const h=harness({queue:[held],docker:[100],pending:[100]});
 h.options.scan=async()=>({commentId:0,createdAt:at(0)});
 const result=await selectReadyClaim({...h.options,capMs:30_000});
 assert.equal(result.selected,held);
 assert.equal(result.capped,true);
});

// ---------------------------------------------------------------- read order

test('the run list is read before the plan for every candidate, on the first claim, a scanned claim and each wait round',async()=>{
 const held=claim(100,10),earlier=claim(101,0);
 const h=harness({queue:[held,earlier],docker:[100,101],pending:[100,101],afterPolls:{1:state=>state.docker.delete(101)}});
 const log=[];
 const {pending,plan}=h.options;
 h.options.pending=async item=>{log.push(`pending:${item.commentId}`);return pending(item);};
 h.options.plan=async item=>{log.push(`plan:${item?.commentId}`);return plan(item);};
 const result=await selectReadyClaim({...h.options,pollMs:1000});
 assert.equal(result.selected,earlier);
 // Every plan read is immediately preceded by the pending read of the same claim.
 assert.ok(log.length>=6);
 for(let index=0;index<log.length;index+=2){
  const [first,second]=[log[index],log[index+1]];
  assert.match(first,/^pending:/);
  assert.equal(second,first.replace('pending:','plan:'));
 }
 assert.deepEqual(log.slice(0,4),['pending:100','plan:100','pending:101','plan:101']);
});

test('pending is read before plan even for an empty-plan claim, and a not-pending claim with a no-Docker plan is returned without waiting or scanning',async()=>{
 const first=claim(100,0);
 const log=[];
 const h=harness({queue:[first,claim(101,-5)],docker:[],pending:[]});
 const result=await selectReadyClaim({...h.options,
  pending:async item=>{log.push(`pending:${item.commentId}`);return false;},
  plan:async item=>{log.push(`plan:${item.commentId}`);return {needs_lean:false};}});
 assert.deepEqual(log,['pending:100','plan:100']);
 assert.deepEqual(result,{selected:first,fallback:false,plan:{needs_lean:false},waitedMs:0});
 assert.equal(h.calls.scan.length,0);
 assert.equal(h.calls.wait.length,0);
});

test('a pending claim whose plan no longer needs Docker is not held',async()=>{
 const first=claim(100,0);
 const h=harness({queue:[first,claim(101,-5)],docker:[],pending:[100]});
 const result=await selectReadyClaim(h.options);
 assert.equal(result.selected,first);
 assert.equal(result.capped,undefined);
 assert.equal(h.calls.scan.length,0);
});

// ---------------------------------------------------------------- list: ok flag and run age

test('the list reports ok:true when it could be read and ok:false when it could not',async()=>{
 assert.equal((await listWith([run()])).ok,true);
 assert.equal((await listWith([])).ok,true);
 const unreadable=[
  {request:async()=>{throw Error('GitHub 502');}},
  {request:async()=>undefined},
  {request:async()=>({})},
  {request:async()=>({workflow_runs:null})},
  {request:async()=>({workflow_runs:'x'})},
  {request:async()=>[]},
  undefined,
 ];
 for(const github of unreadable){
  const result=await listPreverifyInFlight({github});
  assert.equal(result.ok,false);
  assert.equal(result.prs.size,0);
  assert.equal(result.comments.size,0);
 }
});

test('runs older than the maximum age are ignored; the cutoff is exact',async()=>{
 assert.equal(PREVERIFY_RUN_MAX_AGE_MS,40*60_000);
 const NOW=Date.parse('2026-12-11T12:00:00Z');
 const created=offsetMs=>new Date(NOW-offsetMs).toISOString();
 const names=n=>preverifyRunName({pr:n});
 const result=await listWith([
  run({display_title:names(1),created_at:created(0)}),
  run({display_title:names(2),created_at:created(PREVERIFY_RUN_MAX_AGE_MS-1000)}),
  run({display_title:names(3),created_at:created(PREVERIFY_RUN_MAX_AGE_MS)}),
  run({display_title:names(4),created_at:created(PREVERIFY_RUN_MAX_AGE_MS+1000)}),
  run({display_title:names(5),created_at:created(24*60*60_000)}),
 ],{now:()=>NOW});
 assert.deepEqual([...result.prs.keys()],[1,2,3]);
});

test('a run without a parseable created_at is ignored',async()=>{
 const NOW=Date.parse('2026-12-11T12:00:00Z');
 for(const created_at of [undefined,null,'','not a date',12]){
  const result=await listWith([run({created_at}),run({event:'workflow_dispatch',display_title:preverifyRunName({commentId:9}),created_at})],{now:()=>NOW});
  assert.equal(result.prs.size,0,String(created_at));
  assert.equal(result.comments.size,0,String(created_at));
  assert.equal(result.ok,true);
 }
});

test('maxAgeMs can be overridden and applies to dispatch runs too',async()=>{
 const NOW=Date.parse('2026-12-11T12:00:00Z');
 const created_at=new Date(NOW-5000).toISOString();
 const runs=[run({created_at}),run({event:'workflow_dispatch',display_title:preverifyRunName({commentId:9}),created_at})];
 const inside=await listWith(runs,{now:()=>NOW,maxAgeMs:5000});
 assert.equal(inside.prs.size,1);
 assert.equal(inside.comments.size,1);
 const outside=await listWith(runs,{now:()=>NOW,maxAgeMs:4999});
 assert.equal(outside.prs.size,0);
 assert.equal(outside.comments.size,0);
});

// ---------------------------------------------------------------- reader: author cache

test('the pull request author is read once per pull request, across repeated calls and ttl refreshes',async()=>{
 const clock={t:0};
 const {pending,calls}=reader({prs:new Map([[12,new Set([17])],[13,new Set([17])]]),ttlMs:1000,clock});
 for(let round=0;round<3;round++){
  assert.equal(await pending(candidate(12)),true);
  assert.equal(await pending(candidate(12,501)),true);
  clock.t+=1000;
 }
 assert.ok(calls.list>=3);
 assert.deepEqual(calls.pr,[12]);
 assert.equal(await pending(candidate(13)),true);
 assert.deepEqual(calls.pr,[12,13]);
});

test('an author that could not be read is not cached',async()=>{
 let fail=true,reads=0;
 const pending=preverifyPendingReader({
  github:{pr:async()=>{reads++;if(fail)throw Error('GitHub 502');return {user:{id:17}};}},
  list:async()=>({prs:new Map([[12,new Set([17])]]),comments:new Set(),ok:true}),
 });
 assert.equal(await pending(candidate(12)),null);
 fail=false;
 assert.equal(await pending(candidate(12)),true);
 assert.equal(reads,2);
 assert.equal(await pending(candidate(12)),true);
 assert.equal(reads,2);
});

test('a candidate without a valid pull request number is false with no list read, even when the list is unreadable',async()=>{
 let lists=0;
 const pending=preverifyPendingReader({github:{},list:async()=>{lists++;return {prs:new Map(),comments:new Set(),ok:false};}});
 assert.equal(await pending({commentId:1,claim:{pr:0}}),false);
 assert.equal(await pending({commentId:1}),false);
 assert.equal(lists,0);
 assert.equal(await pending(candidate(12)),null);
 assert.equal(lists,1);
});

// ---------------------------------------------------------------- preverifyHoldProbe

function probe(running,artifacts=[]){
 const calls=[];
 const stillHeld=preverifyHoldProbe({
  github:{tag:'gh'},
  pending:async item=>{calls.push(`pending:${item.id}`);return running;},
  listArtifacts:async ({github,id})=>{assert.equal(github.tag,'gh');calls.push(`artifacts:${id}`);return artifacts;},
 });
 return {stillHeld,calls};
}

test('the hold probe forces a fresh plan on lookup failure instead of holding indefinitely',async()=>{
 const {stillHeld,calls}=probe(null,[]);
 assert.equal(await stillHeld({id:'pr-1'}),false);
 assert.deepEqual(calls,['pending:pr-1']);
});

test('the hold probe releases a claim whose run is not in flight without listing artifacts',async()=>{
 const {stillHeld,calls}=probe(false,[]);
 assert.equal(await stillHeld({id:'pr-1'}),false);
 assert.deepEqual(calls,['pending:pr-1']);
 // Anything but exactly true or null counts as not running.
 const other=probe(undefined,[]);
 assert.equal(await other.stillHeld({id:'pr-2'}),false);
});

test('the hold probe holds a running claim only while no artifact is listed, and reads pending first',async()=>{
 const empty=probe(true,[]);
 assert.equal(await empty.stillHeld({id:'pr-1'}),true);
 assert.deepEqual(empty.calls,['pending:pr-1','artifacts:pr-1']);
 const uploaded=probe(true,[{name:'a'}]);
 assert.equal(await uploaded.stillHeld({id:'pr-1'}),false);
 assert.deepEqual(uploaded.calls,['pending:pr-1','artifacts:pr-1']);
});

// ---------------------------------------------------------------- selectReadyClaim: unreadable, awaiting, passed, release-only, stale

// Replace pending with a script per comment id: values are consumed per call, the last repeats.
function scriptPending(h,script){
 const used={};
 h.options.pending=async item=>{
  const values=script[item.commentId]??[false];
  const index=Math.min(used[item.commentId]??0,values.length-1);
  used[item.commentId]=(used[item.commentId]??0)+1;
  return values[index];
 };
}

test('releaseOnlyClaim is true for a recovery claim that is not abandon-only',()=>{
 assert.equal(releaseOnlyClaim({recoveryOnly:true}),true);
 assert.equal(releaseOnlyClaim({recoveryOnly:true,abandonOnly:false}),true);
 assert.equal(releaseOnlyClaim({recoveryOnly:true,abandonOnly:true}),false);
 assert.equal(releaseOnlyClaim({}),false);
 assert.equal(releaseOnlyClaim(undefined),false);
});

test('an unreadable first read behaves like not pending: the first selection is returned, nothing is scanned',async()=>{
 const first=claim(100,0);
 const h=harness({queue:[first,claim(101,-5)],docker:[100]});
 scriptPending(h,{100:[null]});
 const result=await selectReadyClaim(h.options);
 assert.deepEqual(result,{selected:first,fallback:false,plan:{needs_lean:true},waitedMs:0});
 assert.equal(h.calls.scan.length,0);
 assert.equal(h.calls.wait.length,0);
});

test('one unreadable read in the middle of a wait does not end the wait',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100],afterPolls:{3:state=>state.docker.delete(100)}});
 scriptPending(h,{100:[true,true,null,false]});
 const result=await selectReadyClaim({...h.options,pollMs:1000});
 assert.equal(result.selected,held);
 assert.deepEqual(result.plan,{needs_lean:false});
 assert.equal(result.capped,undefined);
 assert.deepEqual(h.calls.wait,[1000,1000,1000]);
 assert.equal(result.waitedMs,3000);
});

test('an unreadable read with a Docker plan keeps waiting until the cap, then builds under the lock',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100]});
 scriptPending(h,{100:[true,null]});
 const result=await selectReadyClaim({...h.options,capMs:5000,pollMs:1000});
 assert.equal(result.capped,true);
 assert.deepEqual(result.plan,{needs_lean:true});
 assert.equal(result.waitedMs,5000);
});

test('a claim for which awaiting is true is skipped on a poll without reading its plan',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100],pending:[100],afterPolls:{3:state=>state.docker.delete(100)}});
 let awaitingCalls=0;
 const result=await selectReadyClaim({...h.options,pollMs:1000,
  awaiting:async item=>{awaitingCalls++;assert.equal(item,held);return awaitingCalls<=2;}});
 // plan: once at the first decision, then none while awaiting; the third poll judges it fully.
 assert.equal(awaitingCalls,3);
 assert.equal(h.calls.plan,2);
 assert.equal(result.selected,held);
 assert.deepEqual(result.plan,{needs_lean:false});
 assert.deepEqual(h.calls.wait,[1000,1000,1000]);
});

test('when awaiting stays true the wait runs to the cap without any plan read',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100],pending:[100]});
 const result=await selectReadyClaim({...h.options,pollMs:1000,capMs:3000,awaiting:async()=>true});
 assert.equal(result.capped,true);
 assert.equal(h.calls.plan,1);
});

test('a watched earlier-signed claim that resolves is returned with fallback and passed set to the first claim',async()=>{
 const held=claim(100,10),earlier=claim(101,0);
 const h=harness({queue:[held,earlier],docker:[100,101],pending:[100,101],afterPolls:{2:state=>state.docker.delete(101)}});
 const result=await selectReadyClaim({...h.options,pollMs:1000});
 assert.equal(result.selected,earlier);
 assert.equal(result.fallback,true);
 assert.equal(result.passed,100);
});

test('the first claim resolving returns its own fallback and no passed',async()=>{
 const held=claim(100,10),earlier=claim(101,0);
 for(const fallback of [false,true]){
  const h=harness({queue:[held,earlier],docker:[100,101],pending:[100,101],afterPolls:{1:state=>state.docker.delete(100)}});
  const result=await selectReadyClaim({...h.options,pollMs:1000,selectFirst:async()=>({selected:held,fallback})});
  assert.equal(result.selected,held);
  assert.equal(result.fallback,fallback);
  assert.equal(Object.hasOwn(result,'passed'),false);
 }
});

test('a release-only claim is returned at once with passed, even when signed after the held claim',async()=>{
 const held=claim(100,0),release=claim(101,9,{recoveryOnly:true});
 const h=harness({queue:[held,release],docker:[100],pending:[100]});
 const result=await selectReadyClaim(h.options);
 assert.equal(result.selected,release);
 assert.equal(result.fallback,true);
 assert.equal(result.passed,100);
 assert.equal(h.calls.wait.length,0);
});

test('an abandon-only recovery claim is not exempt and cannot pass a held claim signed earlier',async()=>{
 const held=claim(100,0),abandon=claim(101,9,{recoveryOnly:true,abandonOnly:true});
 const h=harness({queue:[held,abandon],docker:[100],pending:[100]});
 const result=await selectReadyClaim({...h.options,capMs:5000,pollMs:1000});
 assert.equal(result.selected,held);
 assert.equal(result.capped,true);
});

test('stale is consulted on every fourth poll only, and scan is not called during the wait',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100],pending:[100]});
 const staleCalls=[];
 const result=await selectReadyClaim({...h.options,pollMs:1000,capMs:10_000,
  stale:async item=>{staleCalls.push(h.calls.wait.length);assert.equal(item,held);return false;}});
 assert.equal(result.capped,true);
 assert.deepEqual(staleCalls,[4,8]);
 assert.deepEqual(h.calls.scan,[[100]]);
});

test('a stale claim is dropped and the restart returns a ready claim with fallback',async()=>{
 const held=claim(100,0),ready=claim(101,5);
 const h=harness({queue:[held,ready],docker:[100],pending:[100]});
 const result=await selectReadyClaim({...h.options,pollMs:1000,stale:async item=>item===held});
 assert.equal(result.selected,ready);
 assert.equal(result.fallback,true);
 assert.deepEqual(result.plan,{needs_lean:false});
 assert.equal(result.waitedMs,4000);
 assert.deepEqual(h.calls.scan.at(-1),[100]);
});

test('a restart that finds nothing returns the empty selection with the plan of null',async()=>{
 const held=claim(100,0);
 const h=harness({queue:[held],docker:[100],pending:[100]});
 const result=await selectReadyClaim({...h.options,pollMs:1000,stale:async()=>true});
 assert.deepEqual(result,{selected:null,fallback:true,plan:{needs_lean:false},waitedMs:4000});
});

test('a restart can select another pending claim and wait again; the dropped id stays excluded from every later scan',async()=>{
 const stale=claim(100,0),next=claim(101,5);
 const h=harness({queue:[stale,next],docker:[100,101],pending:[100,101],afterPolls:{6:state=>state.docker.delete(101)}});
 const result=await selectReadyClaim({...h.options,pollMs:1000,stale:async item=>item===stale});
 assert.equal(result.selected,next);
 assert.equal(result.fallback,true);
 assert.deepEqual(result.plan,{needs_lean:false});
 assert.equal(result.waitedMs,6000);
 assert.deepEqual(h.calls.scan,[[100],[100,101],[100],[100,101]]);
 for(const excluded of h.calls.scan)assert.ok(excluded.includes(100));
});

test('the cap counts from the original start across restarts',async()=>{
 const stale=claim(100,0),next=claim(101,5);
 const h=harness({queue:[stale,next],docker:[100,101],pending:[100,101]});
 const result=await selectReadyClaim({...h.options,pollMs:1000,capMs:6000,stale:async item=>item===stale});
 assert.equal(result.selected,next);
 assert.equal(result.capped,true);
 assert.deepEqual(result.plan,{needs_lean:true});
 assert.equal(result.waitedMs,6000);
});

test('after more than two restarts a still-pending claim is returned with its Docker plan',async()=>{
 const queue=[claim(100,0),claim(101,1),claim(102,2),claim(103,3),claim(104,4)];
 const h=harness({queue,docker:[100,101,102,103,104],pending:[100,101,102,103,104]});
 const result=await selectReadyClaim({...h.options,pollMs:1000,capMs:600_000,stale:async()=>true});
 assert.equal(result.selected.commentId,103);
 assert.equal(result.fallback,true);
 assert.deepEqual(result.plan,{needs_lean:true});
 assert.equal(result.capped,undefined);
 assert.equal(result.waitedMs,12_000);
});

test('the filtered page finds older active checks buried under skipped comments, with no pending-only holds',async()=>{
 const active=Array.from({length:12},(_,i)=>run({id:i+1,display_title:preverifyRunName({pr:i+1})}));
 const mixed=[...active.slice(0,4),...Array.from({length:96},()=>run({status:'completed'}))];
 const requests=[];
 const pending=preverifyPendingReader({github:{
  request:async url=>{
   requests.push(url);
   return {workflow_runs:url.includes('status=in_progress')?active:mixed};
  },
  pr:async()=>({user:{id:17}}),
 }});
 for(let pr=1;pr<=12;pr++)assert.equal(await pending(candidate(pr)),true);
 assert.equal(requests.length,1);
 for(const status of ['queued','pending','requested','waiting','completed','unexpected']){
  const list=await listWith([run({status}),run({status,event:'workflow_dispatch',display_title:preverifyRunName({commentId:500})})]);
  assert.equal(list.prs.size+list.comments.size,0,status);
 }
});

test('a late active job is checked only for its matching author or manual dispatch and once per attempt',async()=>{
 let clock=Date.parse('2026-12-12T03:00:00Z');
 const created_at=new Date(clock-3*PREVERIFY_RUN_MAX_AGE_MS).toISOString();
 const live={id:123,run_attempt:1,created_at,run_started_at:created_at};
 const runs=[run(live),run({...live,id:124,actor:{id:18},display_title:preverifyRunName({pr:13})}),
  run({...live,id:125,event:'workflow_dispatch',display_title:preverifyRunName({commentId:777})})];
 const starts=new Map([[123,clock-60_000],[125,clock-60_000]]);
 const calls=[];
 const github={pr:async()=>({user:{id:17}}),request:async url=>{
  if(url.includes('status=in_progress'))return {workflow_runs:runs};
  const id=Number(url.match(/^\/actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=1$/)?.[1]);
  calls.push(id);
  return {jobs:[{run_id:id,run_attempt:runs.find(r=>r.id===id).run_attempt,status:'in_progress',started_at:new Date(starts.get(id)).toISOString()}]};
 }};
 const pending=preverifyPendingReader({github,now:()=>clock});
 assert.equal(await pending(candidate(999)),false);
 assert.equal(await pending(candidate(13)),false);
 assert.deepEqual(calls,[]);
 assert.equal(await pending(candidate(12)),true);
 assert.equal(await pending(candidate(99,777)),true);
 clock+=PREVERIFY_RUN_MAX_AGE_MS-60_000;
 assert.equal(await pending(candidate(12)),true,'inclusive cutoff');
 clock++;
 assert.equal(await pending(candidate(12)),false,'a stale job cannot renew its own clock');
 assert.equal(await pending(candidate(99,777)),false);
 assert.deepEqual(calls,[123,125]);
 clock+=30_000;
 runs[0].run_attempt=2;
 starts.set(123,clock);
 assert.equal(await pending(candidate(12)),true);
 assert.deepEqual(calls,[123,125,123]);
 runs.length=0;
 clock+=30_000;
 assert.equal(await pending(candidate(12)),false,'completed run is dropped');
});

test('an old workflow alone, a recent update or an unrelated job cannot authorize waiting',async()=>{
 const clock=Date.parse('2026-12-12T03:00:00Z');
 const at=age=>new Date(clock-age).toISOString();
 const old=run({id:9,run_attempt:2,created_at:at(2*PREVERIFY_RUN_MAX_AGE_MS),updated_at:at(0),run_started_at:at(0)});
 const job={run_id:9,run_attempt:2,status:'in_progress',started_at:at(0)};
 for(const change of [{status:'queued'},{status:'pending'},{status:'completed'},{run_attempt:1},{run_id:10},
  {started_at:at(PREVERIFY_RUN_MAX_AGE_MS+1)},{started_at:at(-1)},{started_at:'invalid'},null]){
  let calls=0;
  const github={pr:async()=>({user:{id:17}}),request:async url=>{
   if(url.includes('status=in_progress'))return {workflow_runs:[old]};
   calls++;
   if(!change)throw Error('unavailable');
   return {jobs:[{...job,...change}]};
  }};
  const pending=preverifyPendingReader({github,now:()=>clock});
  assert.equal(await pending(candidate()),false,JSON.stringify(change));
  assert.equal(await pending(candidate()),false);
  assert.equal(calls,1);
 }
});

test('an uploaded result releases a late active hold for signature checking immediately',async()=>{
 const clock=Date.parse('2026-12-12T03:00:00Z');
 const old=run({id:9,created_at:new Date(clock-2*PREVERIFY_RUN_MAX_AGE_MS).toISOString()});
 const github={pr:async()=>({user:{id:17}}),request:async url=>url.includes('status=in_progress')?{workflow_runs:[old]}:
  {jobs:[{run_id:9,status:'in_progress',started_at:new Date(clock-1000).toISOString()}]}};
 const pending=preverifyPendingReader({github,now:()=>clock});
 const artifacts=[];
 const held=preverifyHoldProbe({github,pending,listArtifacts:async()=>artifacts});
 assert.equal(await held(candidate()),true);
 artifacts.push({name:'result'});
 assert.equal(await held(candidate()),false);
});

// A cold job can spend several minutes pulling Lean while holding the
// executor. The optional scan may only move a verified earlier signature.
const coldOptions=(h,overrides={})=>({...h.options,preferVerified:true,
 fresh:async()=>true,verifiedPlan:async item=>h.state.docker.has(item.commentId)?null:{needs_lean:false},...overrides});

test('a cold primary yields only to a signature earlier than every eligible row it crosses',async()=>{
 for(const [stamp,expected] of [[20,100],[5,102],[10,100],[null,100]]){
  const h=harness({queue:[claim(100,30),claim(101,10),claim(102,stamp)],docker:[100,101]});
  const result=await selectReadyClaim(coldOptions(h));
  assert.equal(result.selected.commentId,expected);
  assert.equal(result.plan.needs_lean,expected===100);
  assert.equal(result.passed,expected===100?undefined:100);
  assert.equal(h.calls.pending,1);
  assert.deepEqual(h.calls.wait,[]);
 }
 const h=harness({queue:[claim(100,30),claim(99,30)],docker:[100]});
 assert.equal((await selectReadyClaim(coldOptions(h))).selected.commentId,99);
});

test('unknowns, recovery, failed reads and incomplete results keep the original selection',async()=>{
 for(const extra of [{retryHash:'0xab'},{recoveryOnly:true},{abandonOnly:true},{createdAt:'?'}]){
  for(const index of [0,1]){
   const queue=[claim(100,30),claim(101,10),claim(102,5)];
   Object.assign(queue[index],extra);
   const h=harness({queue,docker:[100]});
   const result=await selectReadyClaim(coldOptions(h));
   assert.equal(result.selected,queue[0]);
   assert.equal(h.calls.scan.length,index);
  }
 }
 for(const opts of [{fresh:async()=>false},{fresh:async item=>item.commentId!==101},
  {pending:async()=>null},{scan:async()=>{throw Error('offline');}},{fresh:async()=>{throw Error('no evidence');}},
  {verifiedPlan:async()=>{throw Error('no cache');}},{verifiedPlan:async()=>null},
  {verifiedPlan:async()=>({needs_lean:true})},{verifiedPlan:async()=>({needs_lean:false,needs_ratchet:true})},
  {plan:async()=>({needs_lean:false,needs_ratchet:true})}]){
  const h=harness({queue:[claim(100,30),claim(101,5)],docker:[100]});
  const result=await selectReadyClaim(coldOptions(h,opts));
  assert.equal(result.selected.commentId,100);
  assert.equal(result.fallback,false);
  assert.deepEqual(h.calls.wait,[]);
 }
});

test('cold probe caps both candidates and time and never accepts a late answer',async()=>{
 const h=harness({queue:Array.from({length:6},(_,i)=>claim(100+i,20-i)),docker:[100,101,102,103,104]});
 assert.equal((await selectReadyClaim(coldOptions(h))).selected.commentId,100);
 assert.equal(h.calls.scan.length,4);
 const slow=harness({queue:[claim(100,20),claim(101,5)],docker:[100]});
 const result=await selectReadyClaim(coldOptions(slow,{verifiedPlan:async()=>{
  slow.clock.t+=30_000;
  return {needs_lean:false};
 }}));
 assert.equal(result.selected.commentId,100);
 assert.equal(slow.calls.scan.length,1);
});
