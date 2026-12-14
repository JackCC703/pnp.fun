// The scheduled pre-verification sweep: which claim it takes, what it costs, and how
// the worker sees the claim a sweep run is verifying.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {privateKeyToAccount} from 'viem/accounts';
import {digest,message} from '../src/security.mjs';
import {selectOpenClaim} from '../github/open-select.mjs';
import {MAX_SWEEP_COMMENT_READS,MAX_SWEEP_FUNDING_CHECKS,MAX_SWEEP_RETRY_CHECKS,SWEEP_TICK_MS,prepare,preverifyGitHub,verify,resolvePreverifyCandidate,sweepPreverifyCandidate,sweepSlot} from '../github/open-preverify.mjs';
import {failedPreverifySweep,listPreverifiedIds,listPreverifyArtifactState,listPreverifyInFlight,preverifyArtifactName,preverifyPendingReader,preverifyStartedName,sweepMarkers,verifyPreverifyEnvelope,PREVERIFY_RUN_MAX_AGE_MS} from '../github/preverify-cache.mjs';

const WALLET=privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const REPO='MuncleUscles/verified-ethereum';
const CONTRACT='0x10092E065eA4cdbc29Be45Fc832E987b12192899';
const POLICY='897e6fc105cd4187dc981d79d70cecb2de2982fd238c380297e7de9861286980';
const PROTO='943d19bb677c98d77d6f5166b78dde75475edea5';
const BASE='a'.repeat(40),HEAD='b'.repeat(40);
const CREATED='2026-12-08T08:00:00Z';
const AUTHOR=777001;
const silent={log(){},warn(){}};

function sweepReads({mode='--prepare',event='schedule',env={},responses=[],wait,now}={}){
 const calls=[],pauses=[];
 const github=preverifyGitHub({mode,repository:REPO,token:'fixture',env:{GITHUB_EVENT_NAME:event,...env},now,
  warn:silent.warn,wait:async ms=>{pauses.push(ms);await wait?.();},
  fetcher:async(url,options)=>{
   calls.push({url,...options});
   const reply=responses.shift()??503;
   return typeof reply==='number'?new Response(null,{status:reply}):Response.json(reply);
  }});
 return {github,calls,pauses};
}

test('one sweep retry handles an artifact page 503 before the scan would give up',async()=>{
 for(const event of ['schedule','workflow_run']){
  const {github,calls,pauses}=sweepReads({event,responses:[503,{artifacts:[]}]});
  assert.ok(await listPreverifyArtifactState({github}));
  assert.equal(calls[0].url,calls[1].url);
  assert.notEqual(calls[0].signal,calls[1].signal);
  await assert.rejects(github.pr(12),/^Error: GitHub 503$/);
  assert.deepEqual(pauses,[2000]);
  assert.equal(calls.length,3);
 }
});

test('concurrent failed GETs share one retry, even when the retry fails',async()=>{
 const {github,calls,pauses}=sweepReads();
 await Promise.all([github.pr(1),github.pr(2)].map(read=>assert.rejects(read,/GitHub 503/)));
 await assert.rejects(github.branchHead('research'),/GitHub 503/);
 assert.deepEqual(pauses,[2000]);
 assert.equal(calls.length,4);
});

test('writes, GETs with bodies and GraphQL are never replayed or charged against the GET retry',async()=>{
 const {github,calls,pauses}=sweepReads();
 for(const method of ['POST','PATCH','PUT','DELETE','GET'])
  await assert.rejects(github.request('/fixture',{method,body:{value:1}}),/GitHub 503/);
 await assert.rejects(github.graphql('query { viewer { login } }'),/GitHub 503/);
 assert.deepEqual(calls.map(c=>c.method),['POST','PATCH','PUT','DELETE','GET','POST']);
 assert.deepEqual(pauses,[]);
 await assert.rejects(github.pr(1),/GitHub 503/);
 assert.deepEqual(pauses,[2000]);
 assert.equal(calls.length,8);
});

test('only automatic sweep preparation retries, and only on HTTP 503',async()=>{
 for(const config of [{mode:'--verify'},{event:'issue_comment'},{event:'workflow_dispatch'},
   {env:{COMMENT_ID:'1'}},{env:{PREVERIFY_OFFSET:'0'}}]){
  const {github,calls,pauses}=sweepReads(config);
  await assert.rejects(github.pr(1),/GitHub 503/);
  assert.equal(calls.length,1);
  assert.deepEqual(pauses,[]);
 }
 for(const status of [403,404,429,500,502,504]){
  const {github,calls}=sweepReads({responses:[status]});
  await assert.rejects(github.pr(1),{message:'GitHub '+status});
  assert.equal(calls.length,1);
 }
});

test('warm sweeps protect verifier time before and after the retry delay',async()=>{
 for(const age of [0,14*60_000,15*60_000-16_000]){
  let ms=age;
  const {github,calls,pauses}=sweepReads({env:{PREVERIFY_WARM_NEXT:'[]',PREVERIFY_SWEEP_STARTED_AT:'0'},
   responses:[503,{number:1}],now:()=>ms,wait:()=>{ms+=60_000;}});
  if(age===0)assert.equal((await github.pr(1)).number,1);
  else await assert.rejects(github.pr(1),/GitHub 503/);
  assert.equal(calls.length,age===0?2:1);
  assert.equal(pauses.length,age>14*60_000?0:1);
 }
});

function problemFixture(){
 const deployment={protocolVersion:6,problem:'verified-ethereum',chainId:61999,repository:REPO,branch:'research',
  contract:CONTRACT,origin:'https://pnp.fun',policyHash:POLICY,appId:1,verifierAppId:2};
 return {policyHash:POLICY,policy:{version:7,problem:'verified-ethereum',repository:REPO,branch:'research'},
  descriptor:{schemaVersion:5,id:'verified-ethereum',repository:REPO,branch:'research',configBranch:'main',
   protocol:{repository:'MuncleUscles/pnp.fun',commit:PROTO}},deployment};
}

async function claimComment({pr,commentId,head=HEAD}){
 const claim={version:4,domain:'https://pnp.fun',chainId:61999,problem:'verified-ethereum',repository:REPO,
  pr,head,base:BASE,branch:'research',contract:CONTRACT,policy:POLICY,
  submission_path:`research/submissions/claim-${pr}.json`,submission_hash:'c'.repeat(64),
  wallet:WALLET.address,nonce:'1'.repeat(32),expires:Date.parse(CREATED)+300_000,protocol_commit:PROTO};
 const signature=await WALLET.signMessage({message:message(claim)});
 return {id:`pr-${pr}-${head.slice(0,12)}-${digest(claim).slice(0,12)}`,commentId,pr,claim,
  body:`Open-Mathematics-Claim: ${digest(claim)}\n\`\`\`json\n${JSON.stringify({claim,signature},null,2)}\n\`\`\``};
}

/** A queue of pull requests 1..n, each with one signed claim comment 9000+n. */
async function queue(n,{head={},listedHead={},conflicting=[],draft=[]}={}){
 const claims=[];
 for(let pr=1;pr<=n;pr++)claims.push(await claimComment({pr,commentId:9000+pr,head:head[pr]||HEAD}));
 const calls={rest:[],graphql:0};
 const github={repository:REPO,token:'t',
  graphql:async()=>{calls.graphql++;return {repository:{pullRequests:{pageInfo:{hasNextPage:false,endCursor:null},nodes:claims.map((c,i)=>({
   databaseId:5000+c.pr,number:c.pr,state:'OPEN',isDraft:draft.includes(c.pr),mergeable:conflicting.includes(c.pr)?'CONFLICTING':'MERGEABLE',
   createdAt:new Date(Date.parse(CREATED)+i*1000).toISOString(),baseRefName:'research',baseRefOid:BASE,headRefOid:listedHead[c.pr]||HEAD,
   author:{__typename:'User',databaseId:AUTHOR},
   comments:{pageInfo:{hasNextPage:false},nodes:[{databaseId:c.commentId,body:c.body,createdAt:CREATED,updatedAt:CREATED,author:{__typename:'User',databaseId:AUTHOR}}]},
  }))}}};},
  pr:async number=>{calls.rest.push('/pulls/'+number);return {number,state:'open',merged:false,draft:false,mergeable:true,user:{id:AUTHOR},
   head:{sha:listedHead[number]||HEAD},base:{ref:'research',sha:BASE,repo:{full_name:REPO}}};},
  branchHead:async branch=>{calls.rest.push('/branches/'+branch);return BASE;},
  commit:async sha=>({sha,parents:[{sha:BASE}]}),
  request:async url=>{calls.rest.push(url);
   if(url.startsWith('/actions/artifacts?name='))return {total_count:0,artifacts:[]};
   throw Error('Unexpected request '+url);},
 };
 return {claims,github,calls};
}

const known=(verified=[],attempted=[],retryable=[])=>async()=>({
 verified:new Set(verified),attempted:new Set(attempted),retryable:new Set(retryable),
});
const sweep=(q,options={})=>sweepPreverifyCandidate({github:q.github,problem:problemFixture(),entries:[],readEvidence:async()=>null,
 intake:{has:async()=>true},state:known(),pending:async()=>false,mergeable:async()=>({ok:true}),now:()=>0,log:silent,...options});

// Exercise the issue_comment path separately from a sweep. Every PR in queue() has
// the same author, and each signed comment has its own wallet submission.
function commentTrigger(q,claim,{submitted,wait,body=claim.body}){
 const {pr,commentId}=claim;
 const github={...q.github,request:async url=>{
  if(url==='/issues/comments/'+commentId)return {id:commentId,body:claim.body,user:{id:AUTHOR},
   issue_url:'https://api.github.com/repos/'+REPO+'/issues/'+pr,created_at:CREATED,updated_at:CREATED};
  return q.github.request(url);
 }};
 return resolvePreverifyCandidate({github,problem:problemFixture(),env:{},eventName:'issue_comment',
  event:{action:'created',issue:{pull_request:{},number:pr},comment:{id:body===claim.body?commentId:commentId+100,body}},
  readEvidence:async()=>null,intake:{has:submitted},wait});
}

test('two submitted PRs from one author are each eligible on their own comment without waiting for review',async()=>{
 const q=await queue(2);
 const selected=await Promise.all(q.claims.map(claim=>commentTrigger(q,claim,{
  submitted:async candidate=>candidate.commentId===claim.commentId&&candidate.claim.pr===claim.pr,
  wait:async()=>assert.fail('an already submitted claim should not sleep'),
 })));
 assert.deepEqual(selected.map(x=>[x.authorId,x.candidate.commentId]),[[AUTHOR,9001],[AUTHOR,9002]]);
 assert.equal(q.calls.graphql,0,'direct requests bypass the sweep');
});

test('a late wallet submission can wake the original claim directly after the comment poll ends',async()=>{
 const q=await queue(1),[claim]=q.claims;
 const waits=[];
 const first=await commentTrigger(q,claim,{submitted:async()=>false,wait:async ms=>waits.push(ms)});
 assert.equal(first,null,'a signature alone cannot request a proof');
 assert.deepEqual(waits,[20000,20000,20000,20000]);
 const second=await commentTrigger(q,claim,{body:'Open-Mathematics-Process: '+claim.commentId,
  submitted:async candidate=>candidate.commentId===claim.commentId,
  wait:async()=>assert.fail('no delay after finality')});
 assert.equal(second.candidate.commentId,claim.commentId);
 assert.equal(second.authorId,AUTHOR);
 assert.equal(q.calls.graphql,0);
});

test('a late intake rechecks the head before a build and refuses a superseded signed base',async()=>{
 const q=await queue(1),[claim]=q.claims;
 const pr=await q.github.pr(1);
 let reads=0;
 q.github.pr=async()=>++reads===1?pr:{...pr,head:{sha:'f'.repeat(40)}};
 let finalized=false;
 assert.equal(await commentTrigger(q,claim,{submitted:async()=>finalized,wait:async()=>{finalized=true;}}),null);
 assert.equal(reads,2);
 q.github.pr=async()=>pr;
 q.github.branchHead=async()=>'f'.repeat(40);
 const request=q.github.request;
 q.github.request=url=>{if(url.startsWith('/compare/'))throw Error('GitHub 404');return request(url);};
 assert.equal(await commentTrigger(q,claim,{submitted:async()=>true}),null);
});

test('a late wake leaves an active sweep to finish that exact claim',async()=>{
 const q=await queue(1),[claim]=q.claims;
 const request=q.github.request;
 q.github.request=async url=>{
  if(url==='/actions/workflows/preverify.yml/runs?status=in_progress&per_page=100')return {workflow_runs:[
   {id:123,status:'in_progress',display_title:'Open research pre-verification',event:'schedule'}]};
  if(url==='/actions/runs/123/artifacts?per_page=100')return {artifacts:[
   {name:preverifyStartedName(claim.id),created_at:new Date().toISOString()}]};
  return request(url);
 };
 assert.equal(await commentTrigger(q,claim,{body:'Open-Mathematics-Process: '+claim.commentId,submitted:async()=>true}),null);
});

test('a late wake ignores its own issue run but yields to a manual verification of this comment after a long queue',async()=>{
 const q=await queue(1),[claim]=q.claims;
 const request=q.github.request;
 const runs=[{id:7,event:'issue_comment',status:'in_progress',display_title:'Open research pre-verification PR 1',
  actor:{id:AUTHOR},created_at:new Date().toISOString()}];
 q.github.request=async url=>{
  if(url==='/actions/workflows/preverify.yml/runs?status=in_progress&per_page=100')return {workflow_runs:runs};
  if(url==='/actions/runs/8/jobs?filter=latest&per_page=1')return {jobs:[{run_id:8,status:'in_progress',started_at:new Date().toISOString()}]};
  return request(url);
 };
 const wake=()=>commentTrigger(q,claim,{body:'Open-Mathematics-Process: '+claim.commentId,submitted:async()=>true});
 assert.equal((await wake())?.candidate.id,claim.id);
 runs.push({id:8,event:'workflow_dispatch',status:'in_progress',display_title:'Open research pre-verification comment '+claim.commentId,
  created_at:new Date(Date.now()-2*PREVERIFY_RUN_MAX_AGE_MS).toISOString()});
 assert.equal(await wake(),null);
});

test('the sweep takes the oldest funded claim that has no result, no run and no index entry',async()=>{
 const q=await queue(6,{head:{4:'e'.repeat(40)},conflicting:[5]});
 const [c1,c2,c3]=q.claims;
 const funded=[];
 const picked=await sweep(q,{
  state:known([c1.id]),                                    // 1 already has a result
  entries:[{id:c2.id,status:'verifying'}],                 // 2 belongs to the worker
  pending:async claim=>claim.commentId===c3.commentId,     // 3 has a run in flight
  intake:{has:async claim=>{funded.push(claim.commentId);return true;}},
 });                                                        // 4 was signed on another head, 5 conflicts
 assert.equal(picked.candidate.commentId,9006);
 assert.equal(picked.authorId,AUTHOR);
 assert.equal(picked.sweep,true);
 assert.deepEqual(funded,[9006],'Studio is asked only about a claim that could be taken');
 assert.equal(q.calls.rest.filter(url=>url.includes('open-preverify-started-')).length,0,'the sweep reads no markers');
 assert.deepEqual(q.calls.rest.filter(url=>url.startsWith('/pulls/')),['/pulls/6'],'one pull request read, for the claim taken');
});

test('an unfunded claim is passed over and costs one Studio read and no GitHub request',async()=>{
 const q=await queue(3);
 const asked=[];
 const picked=await sweep(q,{intake:{has:async claim=>{asked.push(claim.commentId);return claim.commentId===9003;}}});
 assert.equal(picked.candidate.commentId,9003);
 assert.deepEqual(asked,[9001,9002,9003]);
 assert.deepEqual(q.calls.rest.filter(url=>url.startsWith('/pulls/')),['/pulls/3']);
});

test('one tick stops after a bounded number of unfunded claims',async()=>{
 const q=await queue(MAX_SWEEP_FUNDING_CHECKS+5);
 let asked=0;
 assert.equal(await sweep(q,{intake:{has:async()=>{asked++;return false;}}}),null);
 assert.equal(asked,MAX_SWEEP_FUNDING_CHECKS);
 assert.equal(q.calls.rest.length,0);
});

test('unfunded claims at the head of the line do not block the claims behind them: the window moves each tick',async()=>{
 const q=await queue(MAX_SWEEP_FUNDING_CHECKS+5);
 const fundedId=9000+MAX_SWEEP_FUNDING_CHECKS+3;
 const tick=n=>{const asked=[];return sweep(q,{now:()=>n*SWEEP_TICK_MS,intake:{has:async claim=>{asked.push(claim.commentId);return claim.commentId===fundedId;}}}).then(picked=>({picked,asked}));};
 const first=await tick(0);
 assert.equal(first.picked,null,'the first window holds only unfunded claims');
 assert.deepEqual(first.asked,Array.from({length:MAX_SWEEP_FUNDING_CHECKS},(_,i)=>9001+i));
 const second=await tick(1);
 assert.equal(second.picked.candidate.commentId,fundedId);
 assert.deepEqual(second.asked,[fundedId-2,fundedId-1,fundedId]);
 // A queue that fits in one window is always read oldest first.
 const small=await queue(3);
 const order=[];
 await sweep(small,{now:()=>7*SWEEP_TICK_MS,intake:{has:async claim=>{order.push(claim.commentId);return false;}}});
 assert.deepEqual(order,[9001,9002,9003]);
});

test('a started marker without a confirmed failed sweep still prevents a repeat',async()=>{
 const q=await queue(3);
 const [c1]=q.claims;
 const asked=[];
 const picked=await sweep(q,{state:known([],[c1.id]),intake:{has:async claim=>{asked.push(claim.commentId);return true;}}});
 assert.equal(picked.candidate.commentId,9002);
 assert.deepEqual(asked,[9002],'the attempted claim costs no Studio read');
});

test('a confirmed failed sweep retries the exact claim through the normal live checks',async()=>{
 const q=await queue(2),[first,second]=q.claims;
 const retryChecks=[],fundingChecks=[];
 const options={state:known([],[first.id],[first.id]),retry:async inputs=>{
  retryChecks.push([inputs.id,inputs.branch]);return true;
 },intake:{has:async candidate=>{fundingChecks.push(candidate.id);return true;}}};
 assert.equal((await sweep(q,options)).candidate.id,first.id);
 assert.deepEqual(retryChecks,[[first.id,'main']]);
 assert.deepEqual(fundingChecks,[first.id]);
 for(const pending of [true,null]){
  retryChecks.length=0;fundingChecks.length=0;
  const picked=await sweep(q,{...options,pending:async candidate=>candidate.id===first.id?pending:false});
  assert.equal(picked.candidate.id,second.id);
  assert.deepEqual(retryChecks,[]);
  assert.deepEqual(fundingChecks,[second.id]);
 }
 assert.equal((await sweep(q,{...options,entries:[{id:first.id,status:'verifying'}]})).candidate.id,second.id);
 assert.equal((await sweep(q,{...options,mergeable:async({claim})=>({ok:claim.pr!==first.pr})})).candidate.id,second.id);
 assert.equal((await sweep(q,{...options,intake:{has:async candidate=>candidate.id!==first.id}})).candidate.id,second.id);
});

test('retry probes rotate and share the existing bound on funding reads',async()=>{
 const q=await queue(MAX_SWEEP_FUNDING_CHECKS+6);
 const attempted=q.claims.slice(0,4).map(candidate=>candidate.id);
 const state=known([],attempted,attempted);
 for(let tick=0;tick<2;tick++){
  const retried=[],funded=[];
  assert.equal(await sweep(q,{state,now:()=>tick*SWEEP_TICK_MS,
   retry:async({id})=>{retried.push(id);return true;},
   intake:{has:async candidate=>{funded.push(candidate.id);return false;}},
  }),null);
  assert.deepEqual(retried,q.claims.slice(tick*MAX_SWEEP_RETRY_CHECKS,(tick+1)*MAX_SWEEP_RETRY_CHECKS).map(candidate=>candidate.id));
  assert.equal(funded.length,MAX_SWEEP_FUNDING_CHECKS);
 }
});

test('a claim the worker would not select (base out of reach, slug taken) is not built',async()=>{
 const q=await queue(3);
 const checked=[];
 const picked=await sweep(q,{mergeable:async({claim,pr,canonicalHead})=>{checked.push([claim.pr,pr.number,canonicalHead]);return {ok:claim.pr!==1,reason:'base-not-canonical'};}});
 assert.equal(picked.candidate.commentId,9002);
 assert.deepEqual(checked,[[1,1,BASE],[2,2,BASE]]);
 assert.equal(q.calls.rest.filter(url=>url.startsWith('/branches/')).length,1,'the canonical head is read once per tick');
});

test('when the listing carries no comments, a tick reads the comments of a bounded number of pull requests',async()=>{
 const n=MAX_SWEEP_COMMENT_READS+4;
 const q=await queue(n);
 const byPr=new Map(q.claims.map(c=>[c.pr,c]));
 // The REST fallback: no token, so no GraphQL; pull requests come without inline comments.
 delete q.github.token;
 const reads=[];
 q.github.request=async url=>{
  if(url.startsWith('/pulls?'))return url.includes('&page=1')?q.claims.map((c,i)=>({id:5000+c.pr,number:c.pr,state:'open',draft:false,
   created_at:new Date(Date.parse(CREATED)+i*1000).toISOString(),user:{id:AUTHOR},base:{ref:'research',sha:BASE},head:{sha:HEAD}})):[];
  const m=url.match(/^\/issues\/(\d+)\/comments/);
  if(m){reads.push(Number(m[1]));const c=byPr.get(Number(m[1]));
   return url.includes('&page=1')||!url.includes('page=')?[{id:c.commentId,body:c.body,created_at:CREATED,updated_at:CREATED,
    issue_url:`https://api.github.com/repos/${REPO}/issues/${c.pr}`,user:{id:AUTHOR}}]:[];}
  if(url.startsWith('/actions/artifacts?name='))return {total_count:0,artifacts:[]};
  throw Error('Unexpected request '+url);
 };
 const logged=[];
 await sweep(q,{intake:{has:async()=>false},log:{log:line=>logged.push(line),warn(){}}});
 assert.equal(new Set(reads).size,MAX_SWEEP_COMMENT_READS);
 assert.ok(logged.some(line=>line.includes('4 pull requests were left out')),logged.join('\n'));
});

test('slots split claims by comment id, so two slots never take the same claim',async()=>{
 const q=await queue(6);
 const taken=[];
 for(const slot of [0,1,2])taken.push((await sweep(q,{slot,slots:3})).candidate.commentId);
 assert.deepEqual(taken,[9003,9001,9002]);
 assert.deepEqual(taken.map(id=>id%3),[0,1,2]);
 assert.equal((await sweep(q,{slot:0,slots:1})).candidate.commentId,9001);
});

test('the pick is confirmed by name before it is taken: a result or a saved report that the first filter missed is skipped',async()=>{
 const q=await queue(2);
 const [c1,c2]=q.claims;
 // The saved report says claim 1 is already registered.
 const picked=await sweep(q,{readEvidence:async file=>file===`reports/${c1.id}.json`?{transactions:{register:{hash:'0x1'}}}:null});
 assert.equal(picked.candidate.commentId,c2.commentId);
 assert.ok(q.calls.rest.some(url=>url===`/actions/artifacts?name=${encodeURIComponent(preverifyArtifactName(c2.id))}&per_page=5`));
});

test('a pull request whose head moved after the listing takes nothing from that pull request',async()=>{
 const q=await queue(2);
 q.github.pr=async number=>({number,state:'open',merged:false,draft:false,mergeable:true,user:{id:AUTHOR},
  head:{sha:number===1?'f'.repeat(40):HEAD},base:{ref:'research',sha:BASE,repo:{full_name:REPO}}});
 assert.equal((await sweep(q)).candidate.commentId,9002);
});

test('an unreadable artifact list selects nothing instead of re-verifying the whole queue',async()=>{
 const q=await queue(2);
 let asked=0;
 assert.equal(await sweep(q,{state:async()=>null,intake:{has:async()=>{asked++;return true;}}}),null);
 assert.equal(asked,0);
 assert.equal(q.calls.graphql,0);
});

test('a scheduled run sweeps, and every other trigger keeps its own path',async()=>{
 const q=await queue(2);
 const problem=problemFixture();
 const base={github:q.github,problem,readEvidence:async()=>null,intake:{has:async()=>true}};
 const options={state:known(),pending:async()=>false,mergeable:async()=>({ok:true}),now:()=>0,log:silent};
 const swept=await resolvePreverifyCandidate({...base,env:{PREVERIFY_SWEEP_SLOT:'0',PREVERIFY_SWEEP_SLOTS:'1'},eventName:'schedule',sweep:options});
 assert.equal(swept.candidate.commentId,9001);
 assert.equal(swept.sweep,true);
 const second=await resolvePreverifyCandidate({...base,env:{PREVERIFY_SWEEP_SLOT:'1',PREVERIFY_SWEEP_SLOTS:'2'},eventName:'schedule',sweep:options});
 assert.equal(second.candidate.commentId,9001,'9001 is odd, so slot 1 of 2 takes it');
 // The end of a worker run is a sweep tick like the schedule: GitHub starts few scheduled runs.
 const afterWorker=await resolvePreverifyCandidate({...base,env:{PREVERIFY_SWEEP_SLOT:'0',PREVERIFY_SWEEP_SLOTS:'1'},eventName:'workflow_run',
  event:{action:'completed',workflow_run:{id:5,conclusion:'success'}},sweep:options});
 assert.equal(afterWorker.candidate.commentId,9001);
 assert.equal(afterWorker.sweep,true);
 // A dispatch without inputs still selects nothing, and an offset dispatch is not a sweep.
 assert.equal(await resolvePreverifyCandidate({...base,env:{},eventName:'workflow_dispatch'}),null);
 const offset=await resolvePreverifyCandidate({...base,env:{PREVERIFY_OFFSET:'0'},eventName:'workflow_dispatch'});
 assert.equal(offset.candidate.commentId,9001);
 assert.equal(offset.sweep,undefined);
});

test('sweepSlot reads the job index and total, and anything unreadable is a single slot',()=>{
 assert.deepEqual(sweepSlot({PREVERIFY_SWEEP_SLOT:'2',PREVERIFY_SWEEP_SLOTS:'3'}),{slot:2,slots:3});
 assert.deepEqual(sweepSlot({PREVERIFY_SWEEP_SLOT:'0',PREVERIFY_SWEEP_SLOTS:'1'}),{slot:0,slots:1});
 for(const env of [{},{PREVERIFY_SWEEP_SLOT:'3',PREVERIFY_SWEEP_SLOTS:'3'},{PREVERIFY_SWEEP_SLOT:'0',PREVERIFY_SWEEP_SLOTS:'0'},
  {PREVERIFY_SWEEP_SLOT:'x',PREVERIFY_SWEEP_SLOTS:'2'},{PREVERIFY_SWEEP_SLOT:'-1',PREVERIFY_SWEEP_SLOTS:'2'}])
  assert.deepEqual(sweepSlot(env),{slot:0,slots:1},JSON.stringify(env));
});

test('more slots than the limit: the first eight split the claims and the rest take nothing',async()=>{
 assert.deepEqual(sweepSlot({PREVERIFY_SWEEP_SLOT:'1',PREVERIFY_SWEEP_SLOTS:'12'}),{slot:1,slots:8});
 assert.deepEqual(sweepSlot({PREVERIFY_SWEEP_SLOT:'11',PREVERIFY_SWEEP_SLOTS:'12'}),{slot:11,slots:8});
 const q=await queue(16);
 assert.equal(await sweep(q,{slot:11,slots:8}),null);
 assert.equal(q.calls.graphql,0,'a job past the limit lists nothing');
 assert.equal((await sweep(q,{slot:1,slots:8})).candidate.commentId,9001);
});

test('prepare writes the marker file only for a sweep',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'preverify-sweep-'));
 try{
  const q=await queue(1);
  const env=name=>({GITHUB_OUTPUT:path.join(dir,name+'.out'),PREVERIFY_PLAN_FILE:path.join(dir,name+'.plan'),
   PREVERIFY_STARTED_FILE:path.join(dir,name,'started.json'),GITHUB_EVENT_NAME:name==='sweep'?'schedule':'workflow_dispatch',
   ...(name==='sweep'?{PREVERIFY_SWEEP_SLOT:'0',PREVERIFY_SWEEP_SLOTS:'1'}:{PREVERIFY_OFFSET:'0'})});
  const common={github:q.github,problem:problemFixture(),event:{},readEvidence:async()=>null,intake:{has:async()=>true},
   buildPlan:async()=>({needs_lean:true})};
  await prepare({...common,env:env('sweep'),sweep:{state:known(),pending:async()=>false,mergeable:async()=>({ok:true}),now:()=>0,log:silent}});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'sweep','started.json'),'utf8')),{version:1,id:q.claims[0].id,comment_id:9001});
  assert.match(fs.readFileSync(path.join(dir,'sweep.out'),'utf8'),new RegExp(`^ready=true\\nid=${q.claims[0].id}\\ncomment_id=9001\\nneeds_lean=true\\nneeds_ratchet=false\\nsweep=true\\n$`));
  await prepare({...common,env:env('offset')});
  assert.equal(fs.existsSync(path.join(dir,'offset','started.json')),false);
  assert.match(fs.readFileSync(path.join(dir,'offset.out'),'utf8'),/\nsweep=false\n$/);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('the result list is read in pages of 100 and leaves out markers and expired artifacts',async()=>{
 const pages=[
  Array.from({length:100},(_,i)=>({name:preverifyArtifactName('pr-'+i),expired:false})),
  [{name:preverifyArtifactName('pr-live'),expired:false},{name:preverifyArtifactName('pr-old'),expired:true},
   {name:preverifyStartedName('pr-marked'),expired:false},{name:'other-artifact',expired:false},null],
 ];
 const urls=[];
 const ids=await listPreverifiedIds({github:{request:async url=>{urls.push(url);return {artifacts:pages[urls.length-1]};}}});
 assert.deepEqual(urls,['/actions/artifacts?per_page=100&page=1','/actions/artifacts?per_page=100&page=2']);
 assert.equal(ids.size,101);
 assert.ok(ids.has('pr-live')&&ids.has('pr-0')&&!ids.has('pr-old')&&!ids.has('pr-marked')&&!ids.has('started-pr-marked'));
 assert.equal(await listPreverifiedIds({github:{request:async()=>{throw Error('GitHub 502');}}}),null);
 assert.equal(await listPreverifiedIds({github:{request:async()=>({})}}),null);
});

const NOW=Date.parse('2026-12-12T12:00:00Z');
const run=(id,event,status,agoMs,title='Open research pre-verification')=>({id,event,status,display_title:title,
 created_at:new Date(NOW-agoMs).toISOString(),updated_at:new Date(NOW-agoMs).toISOString(),actor:{id:AUTHOR}});

test('a fresh, exact marker permits one cooled retry from a failed protected sweep',async()=>{
 const id='pr-1-abcdef123456-123456abcdef';
 const start=minutes=>new Date(NOW-minutes*60_000).toISOString();
 const marker={id:100,name:preverifyStartedName(id),expired:false,created_at:start(20),workflow_run:{id:123}};
 const origin={...run(123,'schedule','completed',50*60_000),conclusion:'failure',updated_at:start(10),
  path:'.github/workflows/preverify.yml',head_branch:'main',head_repository:{full_name:REPO},repository:{full_name:REPO}};
 const probe=async({markers=[marker],total=markers.length,source=origin,results=[],error}={})=>{
  const calls=[];
  const github={repository:REPO,request:async url=>{
   calls.push(url);
   if(error===calls.length)throw Error('GitHub 502');
   if(url.includes(marker.name))return {total_count:total,artifacts:markers};
   if(url==='/actions/runs/123')return source;
   if(url.includes(preverifyArtifactName(id)))return {total_count:results.length,artifacts:results};
   assert.fail(`unexpected ${url}`);
  }};
  return {eligible:await failedPreverifySweep({github,id,branch:'main',now:NOW}),calls};
 };
 const eligible=await probe();
 assert.equal(eligible.eligible,true);
 assert.equal(eligible.calls.length,3,'only artifact metadata and one originating run are queried');
 assert.equal((await probe({markers:[marker,marker]})).eligible,true,'duplicate artifact ids do not count as another attempt');
 assert.equal((await probe({markers:[marker,{...marker,id:101}]})).eligible,false,'two distinct live markers exhaust the retry');
 assert.equal((await probe({markers:[{...marker,created_at:start(18*60)}]})).eligible,false,'a lone retry marker is already old when the first can expire');
 assert.equal((await probe({total:6})).eligible,false,'partial metadata cannot prove a single attempt');
 assert.equal((await probe({markers:[{...marker,expired:true}]})).eligible,false);
 const result={name:preverifyArtifactName(id),expired:false};
 assert.equal((await probe({results:[result]})).eligible,false);
 assert.equal((await probe({results:[{...result,expired:true}]})).eligible,true);
 for(const conclusion of ['success','cancelled','neutral','action_required',null]){
  assert.equal((await probe({source:{...origin,conclusion}})).eligible,false);
 }
 assert.equal((await probe({source:{...origin,conclusion:'timed_out',event:'workflow_run'}})).eligible,true);
 for(const change of [{status:'in_progress'},{updated_at:start(3)},{head_branch:'dev'},
  {head_repository:{full_name:'fork/verified-ethereum'}},{repository:{full_name:'elsewhere/repo'}},
  {path:'.github/workflows/other.yml'},{event:'issue_comment'},{id:124}]){
  assert.equal((await probe({source:{...origin,...change}})).eligible,false,JSON.stringify(change));
 }
 for(const error of [1,2,3])assert.equal((await probe({error})).eligible,false);
});

test('running sweep runs are listed by id whatever their age, because a tick can wait long for its slot',async()=>{
 const runs=[run(11,'schedule','in_progress',10*60_000),run(12,'schedule','pending',60_000),run(13,'schedule','queued',6*60_000),
  run(14,'schedule','completed',60_000),run(15,'schedule','in_progress',41*60_000),
  run(16,'issue_comment','in_progress',60_000,'Open research pre-verification PR 7'),run(17,'workflow_dispatch','in_progress',60_000),
  run(18,'workflow_run','in_progress',2*60_000),run(19,'workflow_run','pending',60_000)];
 const listed=await listPreverifyInFlight({github:{request:async()=>({workflow_runs:runs})},now:()=>NOW});
 assert.equal(listed.ok,true);
 assert.deepEqual([...listed.sweeps],[11,15,18],'a sweep that waits for its slot or for a runner has uploaded no marker yet');
 assert.deepEqual([...listed.prs.keys()],[7]);
});

test('the worker sees the claim a running sweep took, and asks only while a sweep is running',async()=>{
 const claim={id:'pr-5-abc',commentId:9005,claim:{pr:5}},other={id:'pr-6-def',commentId:9006,claim:{pr:6}};
 const requests=[];
 const marker=(id,agoMs=60_000,extra={})=>({name:preverifyStartedName(id),expired:false,created_at:new Date(NOW-agoMs).toISOString(),...extra});
 const github=byRun=>({request:async url=>{requests.push(url);const run=Number(url.match(/^\/actions\/runs\/(\d+)\/artifacts/)?.[1]);
  if(!run)throw Error('Unexpected request '+url);return {artifacts:byRun[run]??[]};},pr:async()=>({user:{id:AUTHOR}})});
 const list=sweeps=>async()=>({ok:true,prs:new Map(),comments:new Set(),sweeps:new Set(sweeps)});
 const reader=(byRun,sweeps)=>preverifyPendingReader({github:github(byRun),list:list(sweeps),now:()=>NOW});
 // Marker from the running sweep: the claim is being verified. One request per running
 // sweep answers for every claim until the run list is read again.
 const pending=reader({11:[marker(claim.id)]},[11]);
 assert.equal(await pending(claim),true);
 assert.equal(await pending(other),false);
 assert.equal(await pending(claim),true);
 assert.deepEqual(requests,['/actions/runs/11/artifacts?per_page=100']);
 // The marker of a sweep that has ended is not read: only the running sweep's artifacts are.
 assert.equal(await reader({11:[marker(claim.id)]},[12])(claim),false);
 assert.equal(await reader({11:[marker(claim.id,60_000,{expired:true})]},[11])(claim),false);
 assert.equal(await reader({},[11])(claim),false);
 // No sweep running: no artifact request at all.
 requests.length=0;
 assert.equal(await reader({11:[marker(claim.id)]},[])(claim),false);
 assert.deepEqual(requests,[]);
 // A named run for the claim answers first, without reading a marker.
 const named=async()=>({ok:true,prs:new Map(),comments:new Set([9005]),sweeps:new Set([11])});
 assert.equal(await preverifyPendingReader({github:github({}),list:named})(claim),true);
 assert.deepEqual(requests,[]);
});

test('a marker holds its claim for a bounded time from its upload, and an unreadable run holds nothing',async()=>{
 const id='pr-5-abc';
 const artifacts=agoMs=>({request:async()=>({artifacts:[{name:preverifyStartedName(id),expired:false,created_at:new Date(NOW-agoMs).toISOString()},
  {name:preverifyArtifactName('pr-9-result'),expired:false,created_at:new Date(NOW).toISOString()}]})});
 assert.deepEqual([...await sweepMarkers({github:artifacts(PREVERIFY_RUN_MAX_AGE_MS-1000),runs:new Set([11]),now:()=>NOW})],[id]);
 assert.deepEqual([...await sweepMarkers({github:artifacts(PREVERIFY_RUN_MAX_AGE_MS+1000),runs:new Set([11]),now:()=>NOW})],[]);
 assert.deepEqual([...await sweepMarkers({github:{request:async()=>{throw Error('GitHub 502');}},runs:new Set([11]),now:()=>NOW})],[]);
 assert.deepEqual([...await sweepMarkers({github:artifacts(0),runs:new Set(),now:()=>NOW})],[]);
});

test('the artifact list also says which claims a sweep already took',async()=>{
 const state=await listPreverifyArtifactState({github:{request:async()=>({artifacts:[
  {name:preverifyArtifactName('pr-1-a'),expired:false},{name:preverifyStartedName('pr-2-b'),expired:false},
  {name:preverifyStartedName('pr-3-c'),expired:true}]})}});
 assert.deepEqual([...state.verified],['pr-1-a']);
 assert.deepEqual([...state.attempted],['pr-2-b']);
});

test('pagination repeats are counted once and distinct markers are never shortlisted',async()=>{
 const age=minutes=>new Date(NOW-minutes*60_000).toISOString();
 const marker=(id,claim,minutes=20)=>({id,name:preverifyStartedName(claim),created_at:age(minutes),expired:false});
 const first=marker(1,'pr-first'),exhausted=marker(2,'pr-exhausted');
 const pages=[
  [first,exhausted,...Array.from({length:98},()=>null)],
  [first,{...exhausted,id:3},marker(4,'pr-fresh'),marker(5,'pr-old',7*60)],
 ];
 const state=await listPreverifyArtifactState({now:NOW,github:{request:async url=>({artifacts:pages[Number(url.at(-1))-1]})}});
 assert.deepEqual([...state.attempted],['pr-first','pr-exhausted','pr-fresh','pr-old']);
 assert.deepEqual([...state.retryable],['pr-first','pr-fresh']);
});

test('every sweep tick says in one line what it took, or why it took nothing',async()=>{
 const lines=[],log={log:line=>lines.push(line),warn(){}};
 // A claim is taken: its id and comment are named.
 const q=await queue(3);
 const picked=await sweep(q,{log,pending:async claim=>claim.commentId===9001});
 assert.equal(picked.candidate.commentId,9002);
 assert.deepEqual(lines,[`Sweep: taking ${picked.candidate.id} (claim comment 9002), one of 3 unverified claims.`]);
 // Nothing can be taken: the reasons are counted.
 lines.length=0;
 assert.equal(await sweep(q,{log,pending:async claim=>claim.commentId===9001,intake:{has:async()=>false}}),null);
 assert.deepEqual(lines,['Sweep: asked about 3 of 3 unverified claims; none can be taken now (1 its own run is in flight, 2 not funded).']);
 lines.length=0;
 assert.equal(await sweep(q,{log,mergeable:async()=>({ok:false})}),null);
 assert.deepEqual(lines,['Sweep: asked about 3 of 3 unverified claims; none can be taken now (3 the worker would not select it).']);
 // No claim waits at all: the tick is not silent.
 lines.length=0;
 const [c1,c2,c3]=q.claims;
 assert.equal(await sweep(q,{log,state:known([c1.id],[c2.id]),entries:[{id:c3.id,status:'verifying'}]}),null);
 assert.deepEqual(lines,['Sweep: no claim is without a result, an earlier sweep or an index entry; nothing to do.']);
});

async function warmFixture(t,n=6,options={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'warm-sweep-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const q=await queue(n,options),problem=problemFixture(),clock={ms:Date.parse(CREATED)};
 const key='0x'+'aa'.repeat(32);
 problem.deployment.verifier=privateKeyToAccount(key).address;
 const github={...q.github,request:async url=>{
  if(url.startsWith('/issues/comments/')){
   const id=Number(url.split('/').pop()),claim=q.claims.find(c=>c.commentId===id);
   return {id,user:{id:AUTHOR},issue_url:'https://api.github.com/repos/'+REPO+'/issues/'+claim.pr,
    body:claim.body,created_at:CREATED,updated_at:CREATED};
  }
  return q.github.request(url);
 }};
 const funded=[];
 const args={problem,github,now:()=>clock.ms,event:{},readEvidence:async file=>file==='index.json'?{entries:[]}:null,
  buildPlan:async()=>({needs_lean:true}),intake:{has:async c=>{funded.push(c.commentId);return true;}},
  sweep:{state:known(),pending:async()=>false,mergeable:async()=>({ok:true}),log:silent}};
 const env=(round,next)=>({
  GITHUB_REPOSITORY:REPO,GITHUB_SHA:BASE,GITHUB_REF:'refs/heads/main',GITHUB_EVENT_NAME:'schedule',
  GITHUB_OUTPUT:path.join(root,round+'.out'),PREVERIFY_SWEEP_STARTED_AT:String(Date.parse(CREATED)/1000),
  PREVERIFY_SWEEP_SLOT:'0',PREVERIFY_SWEEP_SLOTS:'1',TRUSTED_LEAN_IMAGE:'sha256:'+'1'.repeat(64),
  PREVERIFY_PLAN_FILE:path.join(root,round===1?'':String(round),'plan.json'),
  PREVERIFY_OUT_DIR:path.join(root,round===1?'out':String(round)),
  PREVERIFY_STARTED_FILE:path.join(root,String(round),'started.json'),
  ...(round===1?{}:{PREVERIFY_WARM_ROUND:String(round),PREVERIFY_WARM_NEXT:next})});
 const next=env=>fs.readFileSync(env.GITHUB_OUTPUT,'utf8').match(/^next=(.+)$/m)?.[1];
 const hints=JSON.stringify(q.claims.slice(1).map(({id,commentId})=>({id,commentId})));
 return {q,args,env,next,hints,clock,funded,key};
}

test('a funded sweep retry with the wrong parent yields to the next claim before setup',async t=>{
 const other='c'.repeat(40);
 const {q,args,env,next}=await warmFixture(t,3,{head:{1:other},listedHead:{1:other}});
 const [bad,good,last]=q.claims;
 args.sweep.state=known([],[bad.id],[bad.id]);
 args.sweep.retry=async()=>true;
 const reads=[],plans=[];
 args.github.commit=async sha=>{
  reads.push(sha);
  return {sha,parents:[{sha:sha===other?'d'.repeat(40):BASE}]};
 };
 args.buildPlan=async({candidate})=>{plans.push(candidate.id);return {needs_lean:true};};
 const e=env(1);
 assert.equal((await prepare({...args,env:e})).candidate.id,good.id);
 assert.deepEqual(reads,[other,HEAD]);
 assert.deepEqual(plans,[good.id]);
 assert.equal(JSON.parse(fs.readFileSync(e.PREVERIFY_STARTED_FILE)).id,good.id);
 assert.deepEqual(JSON.parse(next(e)),[{id:last.id,commentId:last.commentId}]);
});

test('warm probes skip a merge and a root commit without publishing a result for either',async t=>{
 const heads={2:'c'.repeat(40),3:'d'.repeat(40)};
 const {q,args,env,hints,funded}=await warmFixture(t,5,{head:heads,listedHead:heads});
 args.github.commit=async sha=>({sha,parents:sha===heads[2]?[{sha:BASE},{sha:HEAD}]:sha===heads[3]?[]:[{sha:BASE}]});
 const e=env(2,hints);
 assert.equal((await prepare({...args,env:e})).candidate.id,q.claims[3].id);
 assert.deepEqual(funded,[9002,9003,9004]);
 assert.equal(JSON.parse(fs.readFileSync(e.PREVERIFY_STARTED_FILE)).id,q.claims[3].id);
 assert.equal(fs.existsSync(path.join(e.PREVERIFY_OUT_DIR,'preverify.json')),false);
});

test('a wrong parent leaves no plan or marker and the ordinary worker still selects that exact claim',async t=>{
 const {q,args,env}=await warmFixture(t,1),[claim]=q.claims;
 const e=env(1);
 args.github.commit=async sha=>({sha,parents:[{sha:'f'.repeat(40)}]});
 args.buildPlan=async()=>assert.fail('no Docker plan');
 assert.equal(await prepare({...args,env:e}),null);
 assert.equal(fs.readFileSync(e.GITHUB_OUTPUT,'utf8'),'ready=false\n');
 for(const name of ['PREVERIFY_PLAN_FILE','PREVERIFY_STARTED_FILE','PREVERIFY_OUT_DIR'])assert.equal(fs.existsSync(e[name]),false);
 const event={action:'created',issue:{pull_request:{},number:claim.pr},comment:{id:claim.commentId,body:claim.body}};
 assert.equal((await selectOpenClaim({...args,event,eventName:'issue_comment'})).id,claim.id);
});

test('only an exact parent mismatch skips a funded claim or its Process wake',async()=>{
 const q=await queue(1),[claim]=q.claims;
 const wake=body=>commentTrigger(q,claim,{submitted:async()=>true,body});
 let reads=0;
 q.github.commit=async sha=>{reads++;return {sha,parents:[{sha:'c'.repeat(40)}]};};
 assert.equal(await wake(claim.body),null);
 assert.equal(await wake('Open-Mathematics-Process: '+claim.commentId),null);
 assert.equal(reads,2);
 for(const commit of [async()=>{throw Error('GitHub 503');},async()=>({sha:BASE,parents:[]}),
  async sha=>({sha}),async sha=>({sha,parents:[{}]}),async sha=>({sha,parents:[{sha:BASE}]})]){
  q.github.commit=commit;
  assert.equal((await wake(claim.body)).candidate.id,claim.id);
 }
 const limit=Object.assign(Error('GitHub 429'),{code:'GITHUB_RATE_LIMIT'});
 q.github.commit=async()=>{throw limit;};
 await assert.rejects(wake(claim.body),error=>error===limit);
});

test('a later research tip does not change the required signed parent',async()=>{
 const q=await queue(1),[claim]=q.claims;
 const tip='d'.repeat(40);
 const pr=await q.github.pr(1);
 q.github.pr=async()=>({...pr,base:{...pr.base,sha:tip}});
 q.github.branchHead=async()=>tip;
 q.github.commit=async sha=>({sha,parents:[{sha:BASE}]});
 assert.equal((await sweep(q)).candidate.id,claim.id);
 q.github.commit=async sha=>({sha,parents:[{sha:tip}]});
 assert.equal(await sweep(q),null);
});

test('unfunded and already cached claims do not read commits or create signed structural rejections',async t=>{
 const {q,args,env,key}=await warmFixture(t,3);
 const [cached,unfunded,valid]=q.claims,reads=[];
 args.sweep.state=known([cached.id]);
 args.intake={has:async c=>c.id!==unfunded.id};
 args.github.commit=async sha=>{reads.push(sha);return {sha,parents:[{sha:BASE}]};};
 const e=env(1);
 assert.equal((await prepare({...args,env:e})).candidate.id,valid.id);
 assert.deepEqual(reads,[HEAD]);
 const run=async()=>{throw Error('Proof verifier rejected: Open research: one contribution commit directly on signed canonical base required');};
 await assert.rejects(verify({...args,run,env:{...e,VERIFIER_SIGNING_KEY:key}}),/one contribution commit/);
 assert.equal(fs.existsSync(path.join(e.PREVERIFY_OUT_DIR,'preverify.json')),false);
});

test('four warm claims keep their own markers, plans and signed results, then stop with work still waiting',async t=>{
 const {q,args,env,next,funded,key}=await warmFixture(t);
 let hints;
 const signed=[];
 for(let round=1;round<=4;round++){
  const e=env(round,hints);
  const selected=await prepare({...args,env:e});
  const claim=q.claims[round-1];
  assert.equal(selected.candidate.id,claim.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(e.PREVERIFY_STARTED_FILE)),{version:1,id:claim.id,comment_id:claim.commentId});
  const envelope=await verify({...args,env:{...e,VERIFIER_SIGNING_KEY:key},run:async(_,candidate)=>{
   assert.equal(candidate.id,claim.id);
   throw Error('Proof verifier rejected: Isolated verifier rejected: fixture');
  }});
  assert.equal(envelope.id,claim.id);
  const result=JSON.parse(fs.readFileSync(path.join(e.PREVERIFY_OUT_DIR,'preverify.json')));
  const opts={problem:args.problem,candidate:selected.candidate,authorId:AUTHOR};
  assert.equal((await verifyPreverifyEnvelope(result,opts))?.ok,false);
  for(const previous of signed)assert.equal(await verifyPreverifyEnvelope(previous,opts),null);
  signed.push(result);
  hints=next(e);
  if(round<4)assert.deepEqual(JSON.parse(hints).map(x=>x.commentId),q.claims.slice(round).map(c=>c.commentId));
  else assert.equal(hints,undefined);
 }
 assert.deepEqual(funded,[9001,9002,9003,9004]);
 assert.equal(q.calls.graphql,1,'no repeat discovery');
});

test('warm admission stops before reads for a non-sweep, exhausted time, missing image, invalid slot or fifth round',async t=>{
 const {args,env,hints,clock}=await warmFixture(t);
 const base=env(2,hints);
 const reject=async change=>{
  const e={...base,...change};
  assert.equal(await prepare({...args,env:e,github:{branchHead:async()=>assert.fail('unexpected read')}}),null);
  assert.equal(fs.existsSync(e.PREVERIFY_STARTED_FILE),false);
  assert.equal(fs.existsSync(e.PREVERIFY_PLAN_FILE),false);
 };
 for(const change of [{GITHUB_EVENT_NAME:'issue_comment'},{GITHUB_EVENT_NAME:'workflow_dispatch'},{COMMENT_ID:'9002'},
  {PREVERIFY_OFFSET:'0'},{GITHUB_REF:'refs/heads/other'},{TRUSTED_LEAN_IMAGE:'image:latest'},{GITHUB_REPOSITORY:'other/verified-ethereum'},
  {PREVERIFY_SWEEP_SLOT:'2'},{PREVERIFY_WARM_ROUND:'5'},{PREVERIFY_SWEEP_STARTED_AT:undefined},{PREVERIFY_WARM_NEXT:'[]'}])await reject(change);
 clock.ms+=15*60_000;
 await reject({});
});

test('warm selection uses the same slot and current author, signature, funding, active run, merge and evidence checks',async t=>{
 const {q,args,env,hints,funded}=await warmFixture(t,9);
 const e={...env(2,hints),GITHUB_EVENT_NAME:'workflow_run'};
 const candidate=q.claims[1];
 const only={...e,PREVERIFY_WARM_NEXT:JSON.stringify([JSON.parse(hints)[0]])};
 const none=async over=>{
  assert.equal(await prepare({...args,env:only,...over}),null);
  assert.equal(fs.existsSync(e.PREVERIFY_STARTED_FILE),false);
 };
 await none({env:{...only,PREVERIFY_SWEEP_SLOTS:'2',PREVERIFY_SWEEP_SLOT:'1'}});
 await none({github:{...args.github,branchHead:async()=>'9'.repeat(40)}});
 await none({readEvidence:async()=>({entries:[{id:candidate.id,status:'submitted'}]})});
 await none({readEvidence:async file=>file==='index.json'?{entries:[]}:{transactions:{register:{}}}});
 await none({github:{...args.github,pr:async pr=>({...await args.github.pr(pr),user:{id:42}})}});
 await none({github:{...args.github,pr:async pr=>({...await args.github.pr(pr),head:{sha:BASE}})}});
 await none({github:{...args.github,request:async url=>({...await args.github.request(url),body:'edited'})}});
 await none({sweep:{...args.sweep,pending:async()=>true}});
 await none({sweep:{...args.sweep,pending:async()=>null}});
 await none({sweep:{...args.sweep,mergeable:async()=>({ok:false})}});
 await none({intake:{has:async()=>false}});
 await none({buildPlan:async()=>({needs_lean:true,needs_ratchet:true})});
 for(const name of [preverifyStartedName(candidate.id),preverifyArtifactName(candidate.id)])
  await none({github:{...args.github,request:async url=>url.includes(name)?{total_count:1,artifacts:[{name}]}:args.github.request(url)}});
 funded.length=0;
 const selected=await prepare({...args,env:e,intake:{has:async c=>{funded.push(c.commentId);return c.commentId===9004;}}});
 assert.equal(selected.candidate.commentId,9004);
 assert.deepEqual(funded,[9002,9003,9004]);
});

test('warm lookup stops after three probes and rechecks the budget before publishing a marker',async t=>{
 const {args,env,hints,clock,funded}=await warmFixture(t);
 const e=env(2,hints);
 assert.equal(await prepare({...args,env:e,intake:{has:async c=>{funded.push(c.commentId);return false;}}}),null);
 assert.deepEqual(funded,[9002,9003,9004]);
 assert.equal(await prepare({...args,env:e,buildPlan:async()=>{clock.ms+=15*60_000;return {needs_lean:true};}}),null);
 assert.equal(fs.existsSync(e.PREVERIFY_PLAN_FILE),false);
 assert.equal(fs.existsSync(e.PREVERIFY_STARTED_FILE),false);
});
