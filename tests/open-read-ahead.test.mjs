import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {drainOpenClaimPipeline} from '../github/open-batch-drain.mjs';
import {OPEN_PR_QUEUE_QUERY} from '../github/open-select.mjs';
import {readAheadEnabled,stepReadMemo} from '../github/open-read-ahead.mjs';

for(const readAhead of [false,true])test('busy pipeline rechecks the selection and only reads the needed prefix, readAhead='+readAhead,async()=>{
 const hits=[],starts=[],probes=[],lines=[];
 const github={token:true,repository:'MuncleUscles/verified-ethereum',
  async graphql(query,{size,cursor}){
   assert.equal(query,OPEN_PR_QUEUE_QUERY);
   hits.push(cursor);
   const offset=cursor===null?0:Number(cursor);
   const nodes=Array.from({length:size},(_,i)=>({
    number:offset+i+1,databaseId:offset+i+1,createdAt:new Date((offset+i)*1000).toISOString(),
   }));
   return {repository:{pullRequests:{nodes,pageInfo:{hasNextPage:true,endCursor:String(offset+size)}}}};
  },
 };
 // The second scan reaches PR 57. Pre-fetching that page while the
 // first start runs must not advance the authoritative iterator.
 const result=await drainOpenClaimPipeline({
  github,readAhead,problem:{deployment:{protocolVersion:6,repository:github.repository}},
  maxClaims:2,strictBranch:async()=>false,readEvidence:async()=>null,preverifyPending:async()=>false,
  planBuild:async()=>({needs_lean:false}),claimKeys:async()=>({rejected:true}),
  selectClaim:async({github:client,listPulls,excludeCommentIds})=>{
   const first=excludeCommentIds.has(1)?57:1;
   probes.push([first,client===github]);
   let count=0;
   for await(const pr of await listPulls(client,'research',10)){
    assert.equal(pr.number,++count);
    if(pr.number===first)return {id:'c'+first,commentId:first,claim:{pr:first}};
   }
   assert.fail('Missing PR');
  },
  executeClaim:async({commentId})=>{starts.push(commentId);await tick();},
  log:{log:s=>lines.push(s),warn:s=>assert.fail(s)},
 });
 assert.equal(result.stopReason,'batch-limit');
 assert.deepEqual(starts,[1,57]);
 assert.deepEqual(hits,[null,null,'50']);
 assert.deepEqual(probes,readAhead?[[1,true],[57,false],[57,false]]:[[1,true],[57,true]]);
 assert.equal(lines.includes('Pipeline: used read-ahead.'),readAhead);
});

test('read-ahead is opt-in with the pipeline switch spelling',()=>{
 for(const value of ['1',' true ','ON',' Continuous '])assert.equal(readAheadEnabled({OPEN_WORKER_READ_AHEAD:value}),true);
 for(const value of [undefined,'','0','off','yes'])assert.equal(readAheadEnabled({OPEN_WORKER_READ_AHEAD:value}),false);
});

test('reads are stamped at start and only shared within the preceding step and five minutes',async()=>{
 let clock=9,hits=0;
 const memo=stepReadMemo({since:10,now:()=>clock,limitMs:1000,onUse:()=>hits++});
 try{
  const fresh=()=>42,old=()=>17;
  await memo.read('early',old,{ahead:true});
  clock=11;
  assert.equal(await memo.read('early',fresh,{}),42);
  await memo.read('old',old,{ahead:true});
  clock+=300_000;
  assert.equal(await memo.read('old',fresh,{}),42);
  const pending=Promise.withResolvers();
  const work=memo.read('live',()=>pending.promise,{ahead:true});
  const shared=memo.read('live',()=>assert.fail('duplicate read'),{});
  pending.resolve(19);
  assert.deepEqual(await Promise.all([work,shared]),[19,19]);
  assert.equal(hits,1);
  const failed=Promise.withResolvers();
  const rejected=memo.read('bad',()=>failed.promise,{ahead:true});
  const retry=memo.read('bad',fresh,{});
  failed.reject(Error('failed'));
  await assert.rejects(rejected,/failed/);
  assert.equal(await retry,42);
  assert.equal(await memo.read('bad',fresh,{}),42);
 }finally{memo.drop();}
});

test('only a needed hung read is awaited, bounded by the step time limit',async()=>{
 const memo=stepReadMemo({since:0,now:()=>1,limitMs:20,onUse:()=>assert.fail('hung value')});
 void memo.read('hung',()=>new Promise(()=>{}),{ahead:true});
 assert.equal(await memo.read('other',()=>1,{}),1);
 assert.equal(await memo.read('hung',()=>2,{}),2);
 assert.equal(memo.active,false);
});

const attempts=[
 ...['POST','PUT','PATCH','DELETE'].map(method=>[method,({github})=>github.request('/contents/index.json',{method})]),
 ['mutation',({github})=>github.graphql('mutation { change }')],
 ['second operation',({github})=>github.graphql(OPEN_PR_QUEUE_QUERY+' mutation { change }')],
 ['check run',({github})=>github.request('/check-runs',{method:'POST'})],
 ['save',view=>view.save({})],['journal',view=>view.journal.save({})],
 ['transaction',view=>view.intake.writeContract({})],['executor',view=>view.executeClaim({})],
];
for(const [name,attempt] of attempts)test('read-only scan blocks '+name+' while the previous step completes',async()=>{
 const writes={evidence:[],prs:[],tx:[]},before=structuredClone(writes),warnings=[],order=[];
 const github={request:path=>writes.evidence.push(path),graphql:doc=>writes.prs.push(doc)};
 const intake={has:()=>true,writeContract:call=>writes.tx.push(call)};
 const second={commentId:2,id:'b',claim:{pr:2}},first={commentId:1,id:'a',claim:{pr:1}};
 let running=false,caught=false;
 const run=await drainOpenClaimPipeline({github,intake,problem:{deployment:{protocolVersion:6}},readAhead:true,
  maxClaims:2,strictBranch:async()=>false,readEvidence:async()=>null,planBuild:async()=>({needs_lean:false}),
  selectClaim:async view=>{
   if(view.github!==github&&running){try{await attempt(view);}catch(error){caught=true;throw error;}}
   return view.excludeCommentIds.has(1)?second:first;
  },
  executeClaim:async({commentId})=>{running=true;order.push(commentId);await tick();running=false;},
  log:{log(){},warn:s=>warnings.push(s)}});
 assert.equal(caught,true);
 assert.deepEqual(writes,before);
 assert.deepEqual(order,[1,2]);
 assert.deepEqual(run.outcomes.map(o=>o.status),['completed','completed']);
 assert.equal(run.stopReason,'batch-limit');
 assert.equal(warnings.filter(s=>s.startsWith('Pipeline: read-ahead failed:')).length,1);
});

test('the loop never joins a speculative scan hung in a probe it no longer needs',async()=>{
 const choices=[{id:'a',commentId:1,claim:{pr:1}},{id:'b',commentId:2,claim:{pr:2}}];
 const github={},starts=[];
 let probed=false;
 const result=await drainOpenClaimPipeline({github,problem:{deployment:{protocolVersion:6}},readAhead:true,maxClaims:2,
  strictBranch:async()=>false,readEvidence:async()=>null,selectClaim:async({excludeCommentIds})=>choices.find(c=>!excludeCommentIds.has(c.commentId)),
  preverifyPending:async()=>false,planBuild:async()=>({needs_lean:false}),
  // The prediction treats the stepped claim as in flight. Its step actually opens no window.
  claimKeys:async()=>{probed=true;return new Promise(()=>{});},
  executeClaim:async({commentId})=>{starts.push(commentId);await tick();},log:{log(){},warn(){}}});
 assert.equal(probed,true);
 assert.deepEqual(starts,[1,2]);
 assert.equal(result.stopReason,'batch-limit');
});

test('read-ahead stops at the first verification barrier and stays off during the hold',async()=>{
 const items=[1,2,3,4].map(n=>({id:'c'+n,commentId:n,claim:{pr:n}}));
 const github={pr:n=>github.request('/pulls/'+n),request:path=>{trace.push([phase,path]);return {};}};
 const trace=[],held=[],probes=[];
 let phase='initial';
 const result=await drainOpenClaimPipeline({github,problem:{deployment:{protocolVersion:6}},readAhead:true,maxClaims:3,
  strictBranch:async()=>false,readEvidence:async()=>null,preverifyIdleMs:0,
  preverifyPending:async c=>{probes.push([phase,c.commentId]);return c.commentId===2;},
  awaitingPreverify:async()=>true,
  selectClaim:async({github,excludeCommentIds})=>{
   const item=items.find(c=>!excludeCommentIds.has(c.commentId));
   if(item)await github.pr(item.claim.pr);
   return item;
  },
  planBuild:async({selected})=>({needs_lean:selected.commentId===2}),
  claimKeys:async({selected})=>({id:selected.id,rejected:true}),
  executeClaim:async({commentId})=>{phase='step'+commentId;await tick();phase='gap';},
  log:{log:s=>{if(s.includes('skips claim'))held.push(s);},warn:s=>assert.fail(s)}});
 assert.deepEqual(result.processedIds,[1,3,4]);
 assert.equal(held.length,1);
 assert.deepEqual(trace.filter(([p])=>p.startsWith('step')),[['step1','/pulls/2']]);
 assert.deepEqual(trace.filter(([p])=>p==='gap'),[['gap','/pulls/3'],['gap','/pulls/4']]);
 assert.deepEqual(probes,[['initial',1],['gap',2],['gap',3],['gap',4]]);
});

for(const arrived of [false,true])test('foreground after a read-ahead miss shares only verified results, late arrival='+arrived,async()=>{
 const items=[1,2,3].map(n=>({id:'c'+n,commentId:n,claim:{pr:n}}));
 const downloads=[];
 // c2 needs Docker, so c3 is read only in the foreground. Its plan
 // needs no Docker. Only a signed rejection may bypass the hold.
 const signed=({readVerified,selected})=>readVerified('verified:'+selected.id,async()=>{
  downloads.push(selected.id);
  return arrived&&downloads.length===1?null:{ok:false};
 },Boolean);
 const result=await drainOpenClaimPipeline({github:{},problem:{deployment:{protocolVersion:6}},readAhead:true,maxClaims:2,
  strictBranch:async()=>false,readEvidence:async()=>null,preverifyIdleMs:0,
  preverifyPending:async c=>c.commentId===2,awaitingPreverify:async()=>true,
  selectClaim:async({excludeCommentIds})=>items.find(c=>!excludeCommentIds.has(c.commentId)),
  planBuild:async args=>{
   if(args.selected.commentId===3)await signed(args);
   return {needs_lean:args.selected.commentId===2};
  },
  claimKeys:async args=>({rejected:(await signed(args))?.ok===false}),
  executeClaim:async()=>{await tick();},log:{log(){},warn:s=>assert.fail(s)}});
 assert.deepEqual(result.processedIds,[1,3]);
 assert.deepEqual(downloads,arrived?['c3','c3']:['c3']);
});

test('a fresh scan inherits only completed signed results without extending their lifetime',async()=>{
 let clock=10,resolve;
 const options={now:()=>clock,limitMs:5_000,onUse(){}};
 const first=stepReadMemo({...options,since:clock});
 const read=(cache,key,value)=>cache.read(key,()=>value,{ahead:true,keep:Boolean});
 const pending=read(first,'verified:pending',new Promise(r=>resolve=r));
 await read(first,'verified:exact','signed');
 await read(first,'verified:missing',null);
 await read(first,'pull-page:one','stale');
 await read(first,'comments:1','stale');
 clock+=30_000;
 const second=stepReadMemo({...options,since:clock,previous:first});
 first.drop();
 resolve('late');
 await pending;
 for(const key of ['verified:pending','verified:missing','pull-page:one','comments:1','verified:repost'])
  assert.equal(await read(second,key,'fresh'),'fresh',key);
 assert.equal(await read(second,'verified:exact','wrong'),'signed');
 clock=300_010;
 assert.equal(await read(second,'verified:exact','rechecked'),'rechecked');
 second.drop();
});
