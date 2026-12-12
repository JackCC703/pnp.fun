// The scheduled pre-verification sweep: which claim it takes, what it costs, and how
// the worker sees the claim a sweep run is verifying.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {privateKeyToAccount} from 'viem/accounts';
import {digest,message} from '../src/security.mjs';
import {MAX_SWEEP_FUNDING_CHECKS,prepare,resolvePreverifyCandidate,sweepPreverifyCandidate,sweepSlot} from '../github/open-preverify.mjs';
import {listPreverifiedIds,listPreverifyInFlight,preverifyArtifactName,preverifyPendingReader,preverifyStartedName,sweepTook} from '../github/preverify-cache.mjs';

const WALLET=privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const REPO='MuncleUscles/verified-ethereum';
const CONTRACT='0x10092E065eA4cdbc29Be45Fc832E987b12192899';
const POLICY='897e6fc105cd4187dc981d79d70cecb2de2982fd238c380297e7de9861286980';
const PROTO='943d19bb677c98d77d6f5166b78dde75475edea5';
const BASE='a'.repeat(40),HEAD='b'.repeat(40);
const CREATED='2026-12-08T08:00:00Z';
const AUTHOR=777001;
const silent={log(){},warn(){}};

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
  request:async url=>{calls.rest.push(url);
   if(url.startsWith('/actions/artifacts?name='))return {total_count:0,artifacts:[]};
   throw Error('Unexpected request '+url);},
 };
 return {claims,github,calls};
}

const sweep=(q,options={})=>sweepPreverifyCandidate({github:q.github,problem:problemFixture(),entries:[],readEvidence:async()=>null,
 intake:{has:async()=>true},verified:async()=>new Set(),pending:async()=>false,log:silent,...options});

test('the sweep takes the oldest funded claim that has no result, no run and no index entry',async()=>{
 const q=await queue(6,{head:{4:'e'.repeat(40)},conflicting:[5]});
 const [c1,c2,c3]=q.claims;
 const funded=[];
 const picked=await sweep(q,{
  verified:async()=>new Set([c1.id]),                       // 1 already has a result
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
 assert.equal(await sweep(q,{verified:async()=>null,intake:{has:async()=>{asked++;return true;}}}),null);
 assert.equal(asked,0);
 assert.equal(q.calls.graphql,0);
});

test('a scheduled run sweeps, and every other trigger keeps its own path',async()=>{
 const q=await queue(2);
 const problem=problemFixture();
 const base={github:q.github,problem,readEvidence:async()=>null,intake:{has:async()=>true}};
 const options={verified:async()=>new Set(),pending:async()=>false,log:silent};
 const swept=await resolvePreverifyCandidate({...base,env:{PREVERIFY_SWEEP_SLOT:'0',PREVERIFY_SWEEP_SLOTS:'1'},eventName:'schedule',sweep:options});
 assert.equal(swept.candidate.commentId,9001);
 assert.equal(swept.sweep,true);
 const second=await resolvePreverifyCandidate({...base,env:{PREVERIFY_SWEEP_SLOT:'1',PREVERIFY_SWEEP_SLOTS:'2'},eventName:'schedule',sweep:options});
 assert.equal(second.candidate.commentId,9001,'9001 is odd, so slot 1 of 2 takes it');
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
  {PREVERIFY_SWEEP_SLOT:'x',PREVERIFY_SWEEP_SLOTS:'2'},{PREVERIFY_SWEEP_SLOT:'1',PREVERIFY_SWEEP_SLOTS:'9'},{PREVERIFY_SWEEP_SLOT:'-1',PREVERIFY_SWEEP_SLOTS:'2'}])
  assert.deepEqual(sweepSlot(env),{slot:0,slots:1},JSON.stringify(env));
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
  await prepare({...common,env:env('sweep'),sweep:{verified:async()=>new Set(),pending:async()=>false,log:silent}});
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

test('running sweep runs are listed by id, under the same age rules as every other pre-verification run',async()=>{
 const runs=[run(11,'schedule','in_progress',10*60_000),run(12,'schedule','pending',60_000),run(13,'schedule','queued',6*60_000),
  run(14,'schedule','completed',60_000),run(15,'schedule','in_progress',41*60_000),
  run(16,'issue_comment','in_progress',60_000,'Open research pre-verification PR 7'),run(17,'workflow_dispatch','in_progress',60_000)];
 const listed=await listPreverifyInFlight({github:{request:async()=>({workflow_runs:runs})},now:()=>NOW});
 assert.equal(listed.ok,true);
 assert.deepEqual([...listed.sweeps],[11],'a sweep that waits for its slot or for a runner has uploaded no marker yet');
 assert.deepEqual([...listed.prs.keys()],[7]);
});

test('the worker sees the claim a running sweep took, and asks only while a sweep is running',async()=>{
 const claim={id:'pr-5-abc',commentId:9005,claim:{pr:5}};
 const requests=[];
 const github=(marker)=>({request:async url=>{requests.push(url);return {artifacts:marker?[marker]:[]};},pr:async()=>({user:{id:AUTHOR}})});
 const list=sweeps=>async()=>({ok:true,prs:new Map(),comments:new Set(),sweeps:new Set(sweeps)});
 const marker={name:preverifyStartedName(claim.id),expired:false,workflow_run:{id:11}};
 // Marker from the running sweep: the claim is being verified.
 assert.equal(await preverifyPendingReader({github:github(marker),list:list([11])})(claim),true);
 assert.deepEqual(requests,[`/actions/artifacts?name=${encodeURIComponent(preverifyStartedName(claim.id))}&per_page=5`]);
 // Marker from a sweep that has ended (another one is running now): not held.
 assert.equal(await preverifyPendingReader({github:github(marker),list:list([12])})(claim),false);
 assert.equal(await preverifyPendingReader({github:github({...marker,expired:true}),list:list([11])})(claim),false);
 assert.equal(await preverifyPendingReader({github:github(null),list:list([11])})(claim),false);
 // No sweep running: no artifact request at all.
 requests.length=0;
 assert.equal(await preverifyPendingReader({github:github(marker),list:list([])})(claim),false);
 assert.deepEqual(requests,[]);
 // A named run for the claim answers first, without reading a marker.
 const named=async()=>({ok:true,prs:new Map(),comments:new Set([9005]),sweeps:new Set([11])});
 assert.equal(await preverifyPendingReader({github:github(null),list:named})(claim),true);
 assert.deepEqual(requests,[]);
 // An unreadable marker never holds a claim.
 assert.equal(await sweepTook({github:{request:async()=>{throw Error('GitHub 502');}},id:claim.id,runs:new Set([11])}),false);
 assert.equal(await sweepTook({github:github(marker),id:claim.id,runs:new Set()}),false);
});
