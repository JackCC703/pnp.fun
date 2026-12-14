import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {privateKeyToAccount} from 'viem/accounts';
import {digest,message} from '../src/security.mjs';
import {selectOpenClaim,selectedBuildPlan} from '../github/open-select.mjs';
import {signPreverifyRejection} from '../github/preverify-cache.mjs';

const repository='MuncleUscles/verified-ethereum';
const base='a'.repeat(40);
const base2='1'.repeat(40);
const head='b'.repeat(40);
const head2='2'.repeat(40);
const policy='c'.repeat(64);
const protocol_commit='d'.repeat(40);
const contract='0x'+'1'.repeat(40);
const createdAt='2026-12-08T08:00:00Z';
const verifierKey='0x'+'2'.repeat(64);
const verifierAccount=privateKeyToAccount(verifierKey);
const signer=privateKeyToAccount('0x'+'1'.repeat(64));
const author={__typename:'User',databaseId:314};

const deployment={
 protocolVersion:6,problem:'verified-ethereum',chainId:61999,repository,branch:'research',
 contract,origin:'https://pnp.fun',policyHash:policy,appId:1,verifierAppId:2,verifier:verifierAccount.address,
};
const problem={
 policyHash:policy,
 policy:{version:7,problem:deployment.problem,repository,branch:'research'},
 deployment,
 descriptor:{schemaVersion:5,id:deployment.problem,repository,branch:'research',configBranch:'main',
  protocol:{repository:'MuncleUscles/pnp.fun',commit:protocol_commit}},
};

async function makeSignedComment({prNumber=1,commentId=9501,claimHead=head,claimBase=base,authorId=author.databaseId,nonce='1'.repeat(32)}={}){
 const claim={
  version:4,domain:deployment.origin,chainId:61999,problem:deployment.problem,repository,
  pr:prNumber,head:claimHead,base:claimBase,branch:'research',contract,policy,
  submission_path:'research/submissions/sample.json',
  submission_hash:'e'.repeat(64),wallet:signer.address,nonce,
  expires:Date.parse(createdAt)+300_000,protocol_commit,
 };
 const envelope={claim,signature:await signer.signMessage({message:message(claim)})};
 const body=['Open-Mathematics-Claim: '+digest(claim),'```json',JSON.stringify(envelope),'```'].join('\n');
 const id=`pr-${claim.pr}-${claim.head.slice(0,12)}-${digest(claim).slice(0,12)}`;
 const comment={
  id:commentId,databaseId:commentId,body,
  created_at:createdAt,updated_at:createdAt,createdAt,updatedAt:createdAt,
  issue_url:`https://api.github.com/repos/${repository}/issues/${prNumber}`,
  user:{id:authorId,type:'User'},
  author:{__typename:'User',databaseId:authorId},
 };
 return {id,claim,envelope,body,comment};
}

function makePullItem({number=1,prHead=head,prBase=base,draft=false,mergeable=true,authorId=author.databaseId,comments=[]}={}){
 return {
  id:100+number,number,state:'open',draft,mergeable,created_at:createdAt,
  user:{id:authorId,type:'User'},
  base:{ref:'research',sha:prBase,repo:{full_name:repository}},
  head:{sha:prHead},
  _inlineComments:comments,
 };
}

function makeFullPr({number=1,prHead=head,prBase=base,draft=false,mergeable=true,authorId=author.databaseId}={}){
 return {
  number,state:'open',merged:false,draft,mergeable,
  user:{id:authorId,type:'User'},
  head:{sha:prHead},
  base:{ref:'research',sha:prBase,repo:{full_name:repository}},
 };
}

function zipSingleFile(name,content){
 const nameBuf=Buffer.from(name,'utf8');
 const dataBuf=Buffer.from(content,'utf8');
 const crc=zlib.crc32(dataBuf)>>>0;
 const local=Buffer.alloc(30+nameBuf.length);
 local.writeUInt32LE(0x04034b50,0);
 local.writeUInt16LE(20,4);
 local.writeUInt16LE(0,6);
 local.writeUInt16LE(0,8);
 local.writeUInt32LE(crc,14);
 local.writeUInt32LE(dataBuf.length,18);
 local.writeUInt32LE(dataBuf.length,22);
 local.writeUInt16LE(nameBuf.length,26);
 nameBuf.copy(local,30);

 const cd=Buffer.alloc(46+nameBuf.length);
 cd.writeUInt32LE(0x02014b50,0);
 cd.writeUInt16LE(20,4);
 cd.writeUInt16LE(20,6);
 cd.writeUInt16LE(0,8);
 cd.writeUInt16LE(0,10);
 cd.writeUInt32LE(crc,16);
 cd.writeUInt32LE(dataBuf.length,20);
 cd.writeUInt32LE(dataBuf.length,24);
 cd.writeUInt16LE(nameBuf.length,28);
 cd.writeUInt32LE(0,42);
 nameBuf.copy(cd,46);

 const cdOffset=local.length+dataBuf.length;
 const eocd=Buffer.alloc(22);
 eocd.writeUInt32LE(0x06054b50,0);
 eocd.writeUInt16LE(1,8);
 eocd.writeUInt16LE(1,10);
 eocd.writeUInt32LE(cd.length,12);
 eocd.writeUInt32LE(cdOffset,16);
 return Buffer.concat([local,dataBuf,cd,eocd]);
}

function setEnv(t,key,value){
 const prev=process.env[key];
 if(value===undefined)delete process.env[key];
 else process.env[key]=value;
 t.after(()=>{
  if(prev===undefined)delete process.env[key];
  else process.env[key]=prev;
 });
}

test('1a. branchHead is moved below finalizedRequest and preverifyBeforeStart',async t=>{
 const c1=await makeSignedComment({prNumber:1,commentId:9501});
 const item1=makePullItem({number:1,comments:[c1.comment]});
 const pr1=makeFullPr({number:1});

 // Unfunded candidate must NOT trigger a second branchHead call.
 {
  let branchHeadCalls=0;
  const github={
   repository,
   branchHead:async()=>{branchHeadCalls++;return base;},
   pr:async()=>pr1,
  };
  const selected=await selectOpenClaim({
   github,problem,eventName:'schedule',
   listPulls:async()=>[item1],
   readEvidence:async()=>null,
   intake:{has:async()=>false},
  });
  assert.equal(selected,null);
  assert.equal(branchHeadCalls,1,'unfunded candidate must only call branchHead once at scan start');
 }

 // WAIT_FOR_PREVERIFY candidate must NOT trigger a second branchHead call.
 {
  setEnv(t,'OPEN_INTAKE_SINCE','2026-12-10T00:00:00Z');
  let branchHeadCalls=0;
  const github={
   repository,
   branchHead:async()=>{branchHeadCalls++;return base;},
   pr:async()=>pr1,
   request:async path=>{
    if(path.startsWith('/actions/artifacts'))return null; // unavailable -> WAIT_FOR_PREVERIFY
    throw Error('unexpected request '+path);
   },
  };
  const turnExcludedCommentIds=new Set();
  const selected=await selectOpenClaim({
   github,problem,eventName:'schedule',
   listPulls:async()=>[item1],
   readEvidence:async()=>null,
   intake:{has:async()=>true},
   turnExcludedCommentIds,
  });
  assert.equal(selected,null);
  assert.equal(branchHeadCalls,1,'WAIT_FOR_PREVERIFY candidate must not trigger second branchHead');
  assert.ok(turnExcludedCommentIds.has(9501),'WAIT_FOR_PREVERIFY must add commentId to turnExcludedCommentIds');
 }
});

test('1b. drainCache.branchHead reuses head within 20s TTL and refreshes live only when returning report-less selected',async()=>{
 const c1=await makeSignedComment({prNumber:1,commentId:9501});
 const item1=makePullItem({number:1,comments:[c1.comment]});
 const pr1=makeFullPr({number:1});

 let clock=1_000_000;
 let branchHeadCalls=0;
 const drainCache={};
 const github={
  repository,
  branchHead:async()=>{branchHeadCalls++;return base;},
  pr:async()=>pr1,
 };

 // Sub-scan 1: unfunded -> 1 branchHead call (populates cache).
 assert.equal(await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence:async()=>null,intake:{has:async()=>false},
 }),null);
 assert.equal(branchHeadCalls,1);

 // Sub-scan 2 (+10s, within 20s TTL): unfunded -> 0 branchHead calls (reused from drainCache).
 clock+=10_000;
 assert.equal(await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence:async()=>null,intake:{has:async()=>false},
 }),null);
 assert.equal(branchHeadCalls,1);

 // Sub-scan 3 (+1s, still within 20s TTL): funded -> 1 live branchHead refresh on selection.
 clock+=1_000;
 const selected=await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence:async()=>null,intake:{has:async()=>true},
 });
 assert.equal(selected?.commentId,9501);
 assert.equal(branchHeadCalls,2);

 // Sub-scan 4 (+25s, past 20s TTL): refreshes branchHead at scan start.
 clock+=25_000;
 assert.equal(await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence:async()=>null,intake:{has:async()=>false},
 }),null);
 assert.equal(branchHeadCalls,3);
});

test('2a. pre-filters github.pr() using GraphQL item fields (author, conflict, head-mismatch) while preserving unindexed report recovery',async()=>{
 const wrongAuthorClaim=await makeSignedComment({prNumber:1,commentId:9501,authorId:999});
 const conflictClaim=await makeSignedComment({prNumber:2,commentId:9502,nonce:'2'.repeat(32)});
 const movedClaim=await makeSignedComment({prNumber:3,commentId:9503,claimHead:head,nonce:'3'.repeat(32)});

 const items=[
  makePullItem({number:1,authorId:author.databaseId,comments:[wrongAuthorClaim.comment]}),
  makePullItem({number:2,mergeable:false,comments:[conflictClaim.comment]}),
  makePullItem({number:3,prHead:head2,comments:[movedClaim.comment]}),
 ];

 let prCalls=0;
 const github={
  repository,
  branchHead:async()=>base,
  pr:async()=>{prCalls++;throw Error('should not call github.pr for pre-filtered items');},
 };
 const permanentSkips=new Set();
 const mutableSkips=new Map();

 const selected=await selectOpenClaim({
  github,problem,eventName:'schedule',
  listPulls:async()=>items,
  readEvidence:async()=>null,
  permanentSkips,mutableSkips,
 });
 assert.equal(selected,null);
 assert.equal(prCalls,0,'none of the three pre-filtered PRs should call github.pr()');
 assert.ok(permanentSkips.has(9501),'author mismatch is a permanent skip');
 assert.equal(mutableSkips.get(9502)?.reason,'conflict');
 assert.equal(mutableSkips.get(9503)?.reason,'head-mismatch');
 assert.equal(mutableSkips.get(9503)?.prHeadSha,head2);

 // Now verify unindexed saved report on moved head STILL permits recovery!
 const savedReport={
  id:movedClaim.id,commentId:9503,commentCreatedAt:createdAt,
  contract,chainId:61999,repository,pr:3,head,base,
  claim:movedClaim.envelope,transactions:{register:{hash:'0x'+'a'.repeat(64)}},
 };
 let recoveryPrCalls=0;
 const recoveryGithub={
  repository,
  branchHead:async()=>base,
  pr:async n=>{recoveryPrCalls++;return makeFullPr({number:n,prHead:head2});},
 };
 const recovered=await selectOpenClaim({
  github:recoveryGithub,problem,eventName:'schedule',
  listPulls:async()=>[items[2]],
  readEvidence:async file=>file===`reports/${movedClaim.id}.json`?savedReport:null,
 });
 assert.equal(recovered?.id,movedClaim.id);
 assert.equal(recoveryPrCalls,1);
});

test('2b. drainCache.prMap memoizes github.pr() within 20s TTL and verifies selected PR live',async()=>{
 const c1=await makeSignedComment({prNumber:1,commentId:9501,nonce:'1'.repeat(32)});
 const c2=await makeSignedComment({prNumber:1,commentId:9502,nonce:'2'.repeat(32)});
 const item1=makePullItem({number:1,comments:[c1.comment,c2.comment]});

 let clock=2_000_000;
 let prCalls=0;
 let liveHead=head;
 const drainCache={prMap:new Map()};
 const github={
  repository,
  branchHead:async()=>base,
  pr:async n=>{prCalls++;return makeFullPr({number:n,prHead:liveHead});},
 };

 // Sub-scan 1: both unfunded -> 1 live github.pr(1), cached in drainCache.prMap.
 assert.equal(await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence:async()=>null,intake:{has:async()=>false},
 }),null);
 assert.equal(prCalls,1);
 assert.ok(drainCache.prMap.has(1));

 // Sub-scan 2 (+5s): still unfunded -> reuses cached PR, 0 new github.pr calls!
 clock+=5_000;
 assert.equal(await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence:async()=>null,intake:{has:async()=>false},
 }),null);
 assert.equal(prCalls,1);

 // Sub-scan 3 (+5s): funded, but live PR head moved -> live verification catches it and rejects!
 clock+=5_000;
 liveHead=head2;
 assert.equal(await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence:async()=>null,intake:{has:async()=>true},
 }),null);
 assert.equal(prCalls,2,'selecting from cached PR must perform 1 live github.pr verification');

 // Sub-scan 4 (+1s): liveHead back to head, cache updated to head2 -> update cache back to head and select.
 liveHead=head;
 drainCache.prMap.set(1,{pr:makeFullPr({number:1,prHead:head}),at:clock});
 const selected=await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence:async()=>null,intake:{has:async()=>true},
 });
 assert.equal(selected?.commentId,9501);
 assert.equal(prCalls,3,'live verification succeeded and returned selected');
});

test('3. eliminates duplicate report & preverify reads via _report/_verified and caches missingReports',async t=>{
 setEnv(t,'OPEN_INTAKE_SINCE','2026-12-01T00:00:00Z');
 const c1=await makeSignedComment({prNumber:1,commentId:9501});
 const item1=makePullItem({number:1,comments:[c1.comment]});
 const pr1=makeFullPr({number:1});

 const signedRej=await signPreverifyRejection({
  verifierKey,problem,authorId:author.databaseId,
  candidate:{id:c1.id,commentId:9501,createdAt,claim:c1.claim},
  code:null,
  error:'Proof verifier rejected: Isolated verifier rejected: bad proof',
 });
 const zipBytes=zipSingleFile('preverify.json',JSON.stringify({version:1,id:c1.id,ok:false,...signedRej}));

 let artifactListCalls=0;
 let reportReadCalls=0;
 let prCalls=0;
 const origFetch=globalThis.fetch;
 t.mock.method(globalThis,'fetch',async url=>{
  if(String(url).includes('/actions/artifacts/77/zip'))return new Response(zipBytes,{status:200});
  return origFetch(url);
 });

 const github={
  repository,
  branchHead:async()=>base,
  pr:async()=>{prCalls++;return pr1;},
  request:async path=>{
   if(path.startsWith('/actions/artifacts?name=')){
    artifactListCalls++;
    return {artifacts:[{id:77,name:`open-preverify-${c1.id}`,expired:false,size_in_bytes:zipBytes.length,created_at:'2026-12-08T08:05:00Z'}]};
   }
   throw Error('unexpected request '+path);
  },
 };

 let clock=3_000_000;
 const drainCache={missingReports:new Map(),prMap:new Map()};
 const readEvidence=async file=>{
  if(file==='index.json')return {entries:[]};
  reportReadCalls++;
  return null;
 };

 // First selectOpenClaim: reads report once, fetches preverify once.
 const selected=await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence,intake:{has:async()=>true},
 });
 assert.equal(selected?.commentId,9501);
 assert.equal(reportReadCalls,1);
 assert.equal(artifactListCalls,1);
 assert.equal(prCalls,1);
 // Non-enumerable: must not leak into Object.keys or digest(selected).
 assert.ok(!Object.keys(selected).includes('_report'));
 assert.ok(!Object.keys(selected).includes('_verified'));
 assert.equal(selected._report,null);
 assert.equal(selected._verified?.ok,false);

 // selectedBuildPlan reuses _report, _authorId, and _verified with ZERO extra calls!
 let fetchPreverifyCalls=0;
 const plan=await selectedBuildPlan({
  github,problem,selected,readEvidence,drainCache,now:()=>clock,isolatedRejections:true,
  fetchPreverify:async()=>{fetchPreverifyCalls++;return null;},
 });
 assert.deepEqual(plan,{needs_lean:false,needs_ratchet:false,isolatedRejection:true});
 assert.equal(reportReadCalls,1,'selectedBuildPlan must not re-read reports/<id>.json');
 assert.equal(prCalls,1,'selectedBuildPlan must not re-read github.pr()');
 assert.equal(fetchPreverifyCalls,0,'selectedBuildPlan must reuse selected._verified');

 // Sub-scan 2 within 45s TTL: missingReports cache prevents re-reading reports/<id>.json!
 clock+=20_000;
 await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence,intake:{has:async()=>false},
 });
 assert.equal(reportReadCalls,1,'missingReports cache must suppress repeat 404 report reads within 45s');

 // Sub-scan 3 after 45s TTL: missingReports expires and reads again.
 clock+=30_000;
 await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence,intake:{has:async()=>false},
 });
 assert.equal(reportReadCalls,2,'missingReports entry expires after 45s');
});

test('4. permanentSkips, mutableSkips (backoff + invalidation), turnExcludedCommentIds, and legacy skipCommentIds',async t=>{
 const nonClaim={id:9100,body:'just a chat comment',created_at:createdAt,updated_at:createdAt,user:{id:314}};
 const badClaim={id:9101,body:'Open-Mathematics-Claim: invalid',created_at:createdAt,updated_at:createdAt,user:{id:314}};
 const termClaim=await makeSignedComment({prNumber:1,commentId:9102,nonce:'1'.repeat(32)});
 const unfundedClaim=await makeSignedComment({prNumber:2,commentId:9103,nonce:'2'.repeat(32)});
 const movedClaim=await makeSignedComment({prNumber:3,commentId:9104,claimHead:head,nonce:'3'.repeat(32)});

 const item1=makePullItem({number:1,comments:[nonClaim,badClaim,termClaim.comment]});
 const item2=makePullItem({number:2,comments:[unfundedClaim.comment]});
 const item3=makePullItem({number:3,prHead:head2,comments:[movedClaim.comment]});

 let clock=4_000_000;
 let intakeCalls=0;
 let funded=false;
 const permanentSkips=new Set();
 const mutableSkips=new Map();

 const github={
  repository,
  branchHead:async()=>base,
  pr:async n=>makeFullPr({number:n,prHead:n===3?item3.head.sha:head}),
 };
 const readEvidence=async file=>file==='index.json'
  ?{entries:[{id:termClaim.id,repository,chainId:61999,contract,status:'invalid'}]}
  :null;

 const runScan=()=>selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,
  listPulls:async()=>[item1,item2,item3],
  readEvidence,
  intake:{has:async()=>{intakeCalls++;return funded;}},
  permanentSkips,mutableSkips,
 });

 // Scan 1: populates permanentSkips and mutableSkips.
 assert.equal(await runScan(),null);
 assert.deepEqual([...permanentSkips].sort((a,b)=>a-b),[9100,9101,9102]);
 assert.equal(mutableSkips.get(9103)?.reason,'unfunded');
 assert.equal(mutableSkips.get(9103)?.retryAt,clock+5*60_000);
 assert.equal(mutableSkips.get(9104)?.reason,'head-mismatch');
 assert.equal(intakeCalls,1);

 // Scan 2 (+2m): unfunded still within 5m backoff -> skipped, 0 intake calls.
 clock+=2*60_000;
 assert.equal(await runScan(),null);
 assert.equal(intakeCalls,1);

 // Scan 3 (+3m = 5m total): unfunded re-checked -> backs off to 15m!
 clock+=3*60_000;
 assert.equal(await runScan(),null);
 assert.equal(intakeCalls,2);
 assert.equal(mutableSkips.get(9103)?.retryAt,clock+15*60_000);

 // Scan 4 (+15m): unfunded re-checked -> backs off to 60m!
 clock+=15*60_000;
 assert.equal(await runScan(),null);
 assert.equal(intakeCalls,3);
 assert.equal(mutableSkips.get(9103)?.retryAt,clock+60*60_000);

 // Head change on PR #3 immediately invalidates mutableSkips for 9104!
 item3.head.sha=head;
 funded=true;
 const selected=await runScan();
 assert.equal(selected?.commentId,9104,'head change must immediately invalidate mutableSkip');
 assert.ok(!mutableSkips.has(9104));

 // WAIT_FOR_PREVERIFY adds to turnExcludedCommentIds so sub-scans 2..N skip with 0 Actions calls.
 setEnv(t,'OPEN_INTAKE_SINCE','2026-12-10T00:00:00Z');
 let actionsCalls=0;
 const turnExcludedCommentIds=new Set();
 const waitGithub={
  repository,
  branchHead:async()=>base,
  pr:async n=>makeFullPr({number:n}),
  request:async path=>{
   if(path.startsWith('/actions/artifacts')){actionsCalls++;return null;}
   throw Error('unexpected '+path);
  },
 };
 assert.equal(await selectOpenClaim({
  github:waitGithub,problem,eventName:'schedule',now:()=>clock,
  listPulls:async()=>[item2],readEvidence:async()=>null,intake:{has:async()=>true},
  turnExcludedCommentIds,
 }),null);
 assert.equal(actionsCalls,1);
 assert.ok(turnExcludedCommentIds.has(9103));

 // Sub-scan 2 of same turn: skipped immediately, 0 Actions calls!
 assert.equal(await selectOpenClaim({
  github:waitGithub,problem,eventName:'schedule',now:()=>clock,
  listPulls:async()=>[item2],readEvidence:async()=>null,intake:{has:async()=>true},
  turnExcludedCommentIds,
 }),null);
 assert.equal(actionsCalls,1,'sub-scan 2 must skip turnExcludedCommentIds without hitting Actions');

 // Legacy skipCommentIds still works identically when split skips are not passed.
 setEnv(t,'OPEN_INTAKE_SINCE',undefined);
 const skipCommentIds=new Set();
 assert.equal(await selectOpenClaim({
  github,problem,eventName:'schedule',
  listPulls:async()=>[item1,item2],readEvidence,intake:{has:async()=>false},
  skipCommentIds,
 }),null);
 assert.deepEqual([...skipCommentIds].sort((a,b)=>a-b),[9100,9101,9102,9103]);
});

test('5. drainCache.upToDate caches requiresUpToDateBranch for 5m (300_000 ms)',async()=>{
 const c1=await makeSignedComment({prNumber:1,commentId:9501,claimBase:base2});
 const item1=makePullItem({number:1,prBase:base2,comments:[c1.comment]});
 const pr1=makeFullPr({number:1,prBase:base2});

 let clock=5_000_000;
 let rulesCalls=0;
 const drainCache={};
 const github={
  repository,
  branchHead:async()=>base,
  pr:async()=>pr1,
  commit:async sha=>({sha,tree:{sha:'9'.repeat(40)}}),
  tree:async sha=>({sha,truncated:false,tree:[]}),
  request:async path=>{
   if(path.startsWith('/rules/branches/research')){
    rulesCalls++;
    return [{type:'pull_request',parameters:{required_status_checks:[]}}];
   }
   if(path.startsWith('/compare/'))return {status:'ahead',ahead_by:1,behind_by:0,merge_base_commit:{sha:base2}};
   if(path.startsWith('/git/trees/'))return {sha:'9'.repeat(40),truncated:false,tree:[]};
   throw Error('unexpected request '+path);
  },
 };

 // Scan 1: calls /rules/branches/research once and caches in drainCache.upToDate.
 assert.equal(await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence:async()=>null,intake:{has:async()=>false},
 }),null);
 assert.equal(rulesCalls,1);
 assert.equal(drainCache.upToDate?.value,false);

 // Scan 2 (+4m, within 5m TTL): 0 new /rules/branches/research calls!
 clock+=4*60_000;
 assert.equal(await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence:async()=>null,intake:{has:async()=>false},
 }),null);
 assert.equal(rulesCalls,1);

 // Scan 3 (+2m = 6m total, past 5m TTL): refreshes /rules/branches/research!
 clock+=2*60_000;
 assert.equal(await selectOpenClaim({
  github,problem,eventName:'schedule',now:()=>clock,drainCache,
  listPulls:async()=>[item1],readEvidence:async()=>null,intake:{has:async()=>false},
 }),null);
 assert.equal(rulesCalls,2);
});
