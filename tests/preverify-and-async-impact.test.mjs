import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {execFileSync} from 'node:child_process';
import {privateKeyToAccount} from 'viem/accounts';
import {canonical,digest,message} from '../src/security.mjs';
import {readOpenClaimComment,readOpenRecoveryClaim,selectOpenClaim,selectedBuildPlan} from '../github/open-select.mjs';
import {acceptedOpenProtocolCommits,loadOpenProblem,openNativeConfiguration,retiredOpenComment,validateOpenClaim,validateRetiredArchive,validateRetiredClaims} from '../src/open-research.mjs';
import {FULL_LEAN,PRIOR_V7_LIBRARIES,V7_LIBRARIES} from '../src/full-lean.mjs';
import {noteResult} from '../github/open-verify.mjs';
import {
 extractSingleJsonFromZip,fetchVerifiedPreverifyArtifact,signPreverifyRejection,verifyPreverifyEnvelope,
 PREVERIFY_REJECTION_DOMAIN,preverifyArtifactName,preverifyStartedName,
} from '../github/preverify-cache.mjs';
import {
 executeOpenClaim,reconcileOpenImpact,deferImpactCompletion,completeOpenContribution,drainElapsedCreditedImpacts,openIndexEntry,
 formatOpenTrackingComment,preverifiedOrRun,finishOpenV5Rejection,
} from '../github/open-worker.mjs';
import {createDrainPreverifyCache} from '../github/open-batch-drain.mjs';
import {resolvePreverifyCandidate,verify as preverifyVerify} from '../github/open-preverify.mjs';

const commit=x=>x.repeat(40);
const address=x=>'0x'+commit(x);
const json=value=>JSON.stringify(value,null,2)+'\n';
const contributor=privateKeyToAccount('0x'+'29'.repeat(32));
const VERIFIER_KEY='0x'+'36'.repeat(32);
const verifier=privateKeyToAccount(VERIFIER_KEY);
const stranger=privateKeyToAccount('0x'+'45'.repeat(32));
const AUTHOR=17,COMMENT=81,PR=8,CREATED='2025-11-23T00:00:00Z';
const ACCOUNT_CREATED=Date.parse(CREATED)/1000-30*86400;
const KECCAK={id:'keccak24',metric:'and_gates',direction:'minimize',baseline_value:38400,min_step_delta:64,hard_bound:1600,
 checker:'keccak24-circuit-v1',reference_hash:'7dab346df570d4f95eaab6abca9c1b420c47a9f3a8c39c07bb4cd0a01b0afa8e'};

// A signed research-note claim with a valid verifier attestation (mirrors tests/open-worker.test.mjs).
async function fixture(ve=false,track,pin=commit('1')){
 const policy={
  version:5,problem:'p-vs-np',repository:'Owner/problem',branch:'research',
  objective:'Explore useful work on either side of the P versus NP research problem.',
  toolchain:'lean4:4.19.0',allowed_axioms:['propext','Quot.sound'],admission:'open',
  notes:'Research notes are reviewed arguments and have no kernel proof status.',
 };
 if(ve)Object.assign(policy,{version:7,problem:'verified-ethereum',repository:'MuncleUscles/verified-ethereum',
  toolchain:FULL_LEAN.toolchain,allowed_axioms:FULL_LEAN.axioms,checker:FULL_LEAN.checker,libraries:V7_LIBRARIES,
  mathlib:{repository:'leanprover-community/mathlib4',commit:FULL_LEAN.mathlibCommit}});
 if(track)Object.assign(policy,{problem:track.name,repository:'MuncleUscles/'+track.name});
 const policyHash=track?.policyHash??digest(json(policy));
 const deployment={
  protocolVersion:track?6:5,problem:policy.problem,repository:policy.repository,branch:policy.branch,chainId:61999,
  contract:track?.contract??address('9'),origin:'https://example.test',verifier:verifier.address,executor:address('2'),
  windowSeconds:300,minimumGitHubAccountAgeDays:30,legacyLedgers:[],policyHash,
 };
 const problem={policy,policyHash,deployment,descriptor:{
  id:policy.problem,repository:policy.repository,branch:'research',configBranch:'main',protocol:{commit:pin},
 }};
 const artifactPath='research/notes/fixture.md';
 const submission={
  schema_version:3,problem:policy.problem,kind:'research-note',title:'Controlled mathematical fixture',
  claim:'Test the exact formal or documentary handling of a result about natural numbers.',
  novelty:'The new fixture tests open admission and introduces no claim of mathematical discovery.',
  prior_art:[],research_direction:'Reusable bounded proof components',
  provenance:{mode:'extension',sources:[],discovery_basis:'A familiar mathematical example, with no priority claim or fresh discovery.'},
  evidence:{kind:'research-note',artifact_path:artifactPath,reproduce:'Run the matching verifier in the pinned environment.'},
  dependencies:[],
  attribution:{wallet:contributor.address,contributions:'The test fixture contributor supplied the exact artifact and record.'},
  limitations:'This fixture exercises a narrow component and offers no full problem resolution.',
 };
 const recordBytes=Buffer.from(json(submission));
 const artifactText='# An unverified note\n\nThis argument is open for review.\n';
 const claim={
  version:4,domain:deployment.origin,chainId:61999,problem:policy.problem,repository:policy.repository,
  pr:PR,head:commit('8'),base:commit('9'),branch:policy.branch,contract:deployment.contract,policy:policyHash,
  submission_path:'research/submissions/fixture.json',submission_hash:digest(recordBytes),wallet:contributor.address,
  nonce:'7'.repeat(32),expires:Date.parse(CREATED)+300000,protocol_commit:problem.descriptor.protocol.commit,
 };
 const envelope={claim,signature:await contributor.signMessage({message:message(claim)})};
 const comment={id:COMMENT,user:{id:AUTHOR},created_at:CREATED,updated_at:CREATED,
  issue_url:`https://api.github.com/repos/${claim.repository}/issues/${claim.pr}`,
  body:[`Open-Mathematics-Claim: ${digest(claim)}`,'```json',json(envelope).trimEnd(),'```'].join('\n')};
 const candidate=await readOpenClaimComment({comment,problem,commentId:COMMENT});
 const evidence={...noteResult(problem,claim,artifactText),chainId:61999,contract:claim.contract,branch:claim.branch,
  worker_commit:claim.protocol_commit,wallet:claim.wallet,pr:PR,claim_digest:digest(claim),github_author_id:AUTHOR,
  comment_id:COMMENT,comment_created_at:CREATED,github_account_created_at:ACCOUNT_CREATED,github_account_type:'User',
  submission_path:claim.submission_path,submission_hash:claim.submission_hash,submission_text:recordBytes.toString('utf8'),
  evidence_kind:'research-note',artifact_path:artifactPath,proof:artifactText,submission};
 const attestation={claimDigest:digest(claim),evidence,verifier:verifier.address,
  signature:await verifier.signMessage({message:'Open Mathematics open research attestation v5\n'+canonical(evidence)})};
 return {problem,claim,candidate,attestation,comment};
}

async function retiredFixture(t){
 const f=await fixture(true),{deployment,policy,policyHash,descriptor}=f.problem;
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'retired-claims-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const root=path.join(dir,'.open-math');
 fs.mkdirSync(root);
 const write=(file,value)=>fs.writeFileSync(path.join(root,file),json(value));
 write('open-policy.json',policy);
 write('open-deployment.json',{...deployment,protocolVersion:6,upgrader:address('4'),
  codeHash:'a'.repeat(64),appId:10,verifierAppId:11});
 write('open.json',{...descriptor,schemaVersion:5,requireLicense:true,
  protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('f'),previousCommits:[...'23456789'].map(commit)},
  policy:{path:'.open-math/open-policy.json',sha256:policyHash}});
 const data={version:1,repository:deployment.repository,chainId:deployment.chainId,contract:deployment.contract,
  protocolCommit:f.claim.protocol_commit,claims:[{claimDigest:digest(f.claim),authorId:AUTHOR,commentId:COMMENT,createdAt:CREATED}]};
 const load=()=>loadOpenProblem(dir),before=load();
 const save=value=>write('retired-claims.json',value);
 save(data);
 return {...f,before,load,save,data,problem:load(),root};
}

test('one retired VE pin accepts only the original signed comment and exact verifier results',async t=>{
 await checkRetiredClaim(await retiredFixture(t));
});

async function checkRetiredClaim({claim,candidate,attestation,comment,before,problem}){
 assert.deepEqual(openNativeConfiguration(problem),openNativeConfiguration(before));
 assert.deepEqual(acceptedOpenProtocolCommits(problem),acceptedOpenProtocolCommits(before));
 assert.equal(acceptedOpenProtocolCommits(problem).length,9);
 assert.throws(()=>validateOpenClaim(claim,problem,{now:Date.parse(CREATED)}),/worker pin/);
 const read=(c,p=problem)=>readOpenClaimComment({comment:c,problem:p,commentId:c.id});
 await assert.rejects(read(comment,before),/worker pin/);
 assert.deepEqual(await read(comment),candidate);
 const later='2025-11-23T00:00:01Z';
 for(const patch of [{id:COMMENT+1},{user:{id:AUTHOR+1}},{created_at:later,updated_at:later},{updated_at:later}])
  await assert.rejects(read({...comment,...patch}),/worker pin|unedited/);
 const changed={...claim,nonce:'9'.repeat(32)};
 const envelope={claim:changed,signature:await contributor.signMessage({message:message(changed)})};
 await assert.rejects(read({...comment,body:comment.body.replace(digest(claim),digest(changed))
  .replace(json(candidate.envelope).trim(),json(envelope).trim())}),/worker pin/);
 const signed=await signPreverifyRejection({verifierKey:VERIFIER_KEY,problem,candidate,authorId:AUTHOR,error:'Invalid proof'});
 const accept={version:1,id:candidate.id,ok:true,attestation},reject={version:1,id:candidate.id,ok:false,...signed};
 const input={problem,candidate,authorId:AUTHOR};
 assert.equal((await verifyPreverifyEnvelope(accept,input)).ok,true);
 assert.equal((await verifyPreverifyEnvelope(reject,input)).ok,false);
 await assert.rejects(verifyPreverifyEnvelope(accept,{...input,problem:before}),/worker pin/);
 assert.equal(await verifyPreverifyEnvelope(reject,{...input,problem:before}),null);
 const report={id:candidate.id,claim:candidate.envelope,commentId:COMMENT,commentCreatedAt:CREATED,
  contract:claim.contract,chainId:claim.chainId,repository:claim.repository,pr:PR,head:claim.head,base:claim.base,
  transactions:{},attestation,evidenceJSON:'{}'};
 assert.equal((await readOpenRecoveryClaim({report,problem,commentId:COMMENT})).abandonOnly,true);
 await assert.rejects(readOpenRecoveryClaim({report,problem:before,commentId:COMMENT}),/worker pin/);
 const pr={number:PR,user:{id:AUTHOR},state:'open',merged:false,head:{sha:claim.head},base:{
  repo:{full_name:claim.repository},ref:claim.branch,sha:claim.base}};
 const github={repository:claim.repository,branchHead:async()=>claim.base,pr:async()=>pr,request:async()=>comment};
 const select=funded=>selectOpenClaim({github,problem,eventName:'workflow_dispatch',event:{inputs:{comment_id:String(COMMENT)}},
  readEvidence:async()=>null,intake:{has:async()=>funded}});
 assert.deepEqual(await select(true),candidate);
 assert.equal(await select(false),null);
 pr.user.id++;
 assert.equal(await select(true),null);
}

const retiredTracks=[
 {name:'verified-ethereum',contract:'0x10092E065eA4cdbc29Be45Fc832E987b12192899',
  policyHash:'70093dfc64fbd3586dc6f61b60e143eb2f8cde52a6041531ad22af8082c18d90'},
 {name:'pq-evm-blueprints',contract:'0xa066dD0c424FEc9dA22B9309dBabd57228d5114c',
  policyHash:'dc6cc95455727b481bfeec9c98fd4eda9dd5b797de2e347e6db824aea6cc6e04'},
];
async function retiredV2(track){
 const f=await fixture(true,track,commit('b'));
 const before={...f.problem,descriptor:{...f.problem.descriptor,
  protocol:{commit:commit('f'),previousCommits:[...'23456789'].map(commit)}}};
 const row={protocolCommit:f.claim.protocol_commit,claimDigest:digest(f.claim),authorId:AUTHOR,commentId:COMMENT,createdAt:CREATED};
 const data={version:2,repository:f.claim.repository,chainId:f.claim.chainId,contract:track.contract,policyHash:track.policyHash,
  claims:[{...row,protocolCommit:commit('a'),claimDigest:digest('earlier'),commentId:COMMENT-1},row]};
 validateRetiredClaims(before,data);
 return {...f,before,data,problem:{...before,retiredClaims:data}};
}

for(const track of retiredTracks)test('v2 matches the exact second pin and original signed comment for '+track.name,async()=>{
 const f=await retiredV2(track);
 await checkRetiredClaim(f);
 const {data,problem,comment}=f;
 const swapped={...data,claims:data.claims.map((row,i)=>({...row,protocolCommit:data.claims[1-i].protocolCommit}))};
 validateRetiredClaims(problem,swapped);
 await assert.rejects(readOpenClaimComment({problem:{...problem,retiredClaims:swapped},comment,commentId:comment.id}),/worker pin/);
});

test('v2 bounds apply across both pins and exceptions cannot move to another deployment or policy',async()=>{
 const {data,before}=await retiredV2(retiredTracks[1]);
 const check=(patch,p=before)=>validateRetiredClaims(p,{...data,...patch});
 const [a,b]=data.claims;
 const rows=Array.from({length:9},(_,i)=>({...(i%2?a:b),commentId:COMMENT+i,claimDigest:digest(String(i))}));
 check({claims:[a]});
 check({claims:rows.slice(0,8)});
 for(const patch of [{version:1},{version:4},{chainId:1},{policyHash:retiredTracks[0].policyHash},{contract:retiredTracks[0].contract},
  {repository:'MuncleUscles/verified-ethereum'},{protocolCommit:commit('a')},{claims:[]},{claims:rows},
  {claims:[a,b,{...rows[2],protocolCommit:commit('c')}]},{claims:[a,{...b,commentId:a.commentId}]},
  {claims:[a,{...b,claimDigest:a.claimDigest}]},...[undefined,'bad',commit('0'),commit('f'),commit('2')]
   .map(protocolCommit=>({claims:[{...a,protocolCommit}]}))])assert.throws(()=>check(patch),/retired claim/);
 for(const change of [{contract:address('9')},{policyHash:'c'.repeat(64)},{chainId:1},{protocolVersion:5},
   {repository:'MuncleUscles/pq-theory',problem:'pq-theory'}]){
  const deployment={...before.deployment,...change};
  const {repository,chainId,contract,policyHash}=deployment;
  assert.throws(()=>check({repository,chainId,contract,policyHash},{...before,deployment,policyHash}),/retired claim/);
 }
 const {protocolCommit,...legacyRow}=a;
 const {policyHash,...scope}=data;
 assert.throws(()=>validateRetiredClaims(before,{...scope,version:1,protocolCommit,claims:[legacyRow]}),/retired claim/);
});

for(const track of retiredTracks)test('v3 binds twelve comments across three retired commits on '+track.name,async()=>{
 const f=await retiredV2(track);
 const [first,signed]=f.data.claims;
 const extra=Array.from({length:10},(_,i)=>({...first,protocolCommit:commit('c'),
  commentId:COMMENT+1+i,claimDigest:digest(String(i))}));
 const claims=[first,...extra,signed],data={...f.data,version:3,claims};
 const check=(patch,p=f.before)=>validateRetiredClaims(p,{...data,...patch});
 check({});
 await checkRetiredClaim({...f,problem:{...f.before,retiredClaims:data}});
 const wide=claims.map((row,i)=>({...row,authorId:Number.MAX_SAFE_INTEGER,commentId:Number.MAX_SAFE_INTEGER-i}));
 check({claims:wide});
 assert.equal(Buffer.byteLength(json({...data,claims:wide})),3671);
 const wrong={...data,claims:[first,...extra,{...signed,claimDigest:digest('different')}]};
 check(wrong);
 await assert.rejects(readOpenClaimComment({problem:{...f.before,retiredClaims:wrong},
  comment:f.comment,commentId:COMMENT}),/worker pin/);

 const replace=change=>({claims:[first,...extra,{...signed,...change}]});
 for(const patch of [{version:2},{version:'3'},{version:4},{claims:[]},
  {claims:[...claims,{...signed,commentId:COMMENT+11,claimDigest:digest('thirteenth')}]},
  replace({commentId:first.commentId}),replace({claimDigest:first.claimDigest}),
  replace({claimDigest:'a'.repeat(63)}),{claims:[first,{...extra[0],protocolCommit:commit('d')},...extra.slice(1),signed]},
  replace({protocolCommit:commit('2')}),replace({extra:1}),{protocolCommit:commit('d')}])
  assert.throws(()=>check(patch),/retired claim/);
 for(const change of [{contract:address('9')},{policyHash:'c'.repeat(64)},{chainId:1},{protocolVersion:5},
   {repository:'MuncleUscles/pq-theory',problem:'pq-theory'}]){
  const deployment={...f.before.deployment,...change};
  const {repository,chainId,contract,policyHash}=deployment;
  assert.throws(()=>check({repository,chainId,contract,policyHash},{...f.before,deployment,policyHash}),/retired claim/);
 }
});

for(const track of retiredTracks)test('an archived signature still needs its exact GitHub identity, funding and attestation on '+track.name,async()=>{
 const f=await retiredV2(track),[first,signed]=f.data.claims;
 const legacy={...f.data,version:3,claims:[first]};
 const before={...f.before,retiredClaims:legacy};
 const extra=Array.from({length:511},(_,i)=>({...signed,claimDigest:digest(String(i)),commentId:COMMENT+10+i}));
 const data={...f.data,version:4,claims:[...extra,signed]};
 validateRetiredArchive(before,data);
 const problem={...before,retiredArchive:data};
 assert.equal(retiredOpenComment(problem,COMMENT),signed);
 assert.equal(retiredOpenComment(problem,first.commentId),first);
 assert.equal(retiredOpenComment(problem,COMMENT+1),undefined);
 await checkRetiredClaim({...f,before,problem});
});

test('archive preserves separate repost identities without overwriting legacy rows or accepting different pins or authors',async()=>{
 const f=await retiredV2(retiredTracks[1]),[first,signed]=f.data.claims;
 const before={...f.before,retiredClaims:{...f.data,version:3,claims:[first]}};
 const repost={...signed,commentId:COMMENT+2};
 const data={...f.data,version:4,claims:[signed,repost]};
 const check=patch=>validateRetiredArchive(before,{...data,...patch});
 check({});
 const problem={...before,retiredArchive:data};
 const read=id=>readOpenClaimComment({problem,comment:{...f.comment,id},commentId:id});
 assert.equal((await read(COMMENT)).id,(await read(repost.commentId)).id);
 assert.equal((await read(repost.commentId)).commentId,repost.commentId);
 await assert.rejects(read(COMMENT+1),/worker pin/);
 assert.throws(()=>validateRetiredClaims(before,data),/retired claim/);
 const rows=Array.from({length:513},(_,i)=>({...signed,commentId:COMMENT+i}));
 for(const patch of [{version:3},{policyHash:retiredTracks[0].policyHash},{contract:retiredTracks[0].contract},
   {claims:[]},{claims:rows},{claims:[signed,signed]},{claims:[first]},
   {claims:[{...signed,commentId:first.commentId}]},{claims:[{...signed,claimDigest:first.claimDigest}]},
   {claims:[signed,{...repost,authorId:AUTHOR+1}]},{claims:[signed,{...repost,protocolCommit:commit('c')}]},
   {claims:[{...signed,protocolCommit:commit('2')}]},{claims:[{...signed,createdAt:'2025-02-31T00:00:00Z'}]},
   {claims:rows.slice(0,9).map((r,i)=>({...r,claimDigest:digest(String(i)),protocolCommit:(100+i).toString().padStart(40,'0')}))}])
  assert.throws(()=>check(patch),/retired claim/);
});

test('the archive is bounded, normalized, scoped and separate from the legacy file',async t=>{
 const {load,root,data}=await retiredFixture(t),file=path.join(root,'retired-archive.json');
 fs.writeFileSync(file,json(data));
 assert.throws(load,/retired claim archive/);
 fs.writeFileSync(file,JSON.stringify(data));
 assert.throws(load,/normalized JSON/);
 fs.writeFileSync(file,' '.repeat(192*1024+1));
 assert.throws(load,/bounded regular file/);
 fs.unlinkSync(file);
 fs.symlinkSync('retired-claims.json',file);
 assert.throws(load,/symlink/);
});

test('retired VE claims are bounded, normalized, unique and scoped to one retired worker and ledger',async t=>{
 const {data,load,save,root}=await retiredFixture(t),[row]=data.claims;
 const rows=Array.from({length:9},(_,i)=>({...row,commentId:COMMENT+i,claimDigest:digest(String(i))}));
 save({...data,claims:rows.slice(0,8)});
 assert.equal(load().retiredClaims.claims.length,8);
 for(const patch of [{extra:1},{version:2},{repository:'Other/verified-ethereum'},{contract:address('5')},{chainId:1},
  {protocolCommit:commit('f')},{protocolCommit:commit('2')},{protocolCommit:'invalid'},
  {claims:[]},{claims:rows},{claims:[row,{...row,commentId:11}]},{claims:[row,{...row,claimDigest:digest('other')}]},
  ...[{extra:1},{claimDigest:'a'.repeat(12)},{authorId:0},{commentId:'81'},{createdAt:'2026-02-31T00:00:00Z'}]
   .map(change=>({claims:[{...row,...change}]}))]){
  save({...data,...patch});
  assert.throws(load,/retired claim/);
 }
 const file=path.join(root,'retired-claims.json');
 fs.writeFileSync(file,JSON.stringify(data));
 assert.throws(load,/normalized/);
 fs.writeFileSync(file,json(data)+' '.repeat(4096));
 assert.throws(load,/bounded/);
 fs.unlinkSync(file);
 fs.symlinkSync('missing',file);
 assert.throws(load,/symlink/);
});

// ---------- ZIP writer test double (actions/upload-artifact v4 shape) ----------
function u16(n){const b=Buffer.alloc(2);b.writeUInt16LE(n);return b;}
function u32(n){const b=Buffer.alloc(4);b.writeUInt32LE(n>>>0);return b;}
function zipOf(files,{method=8,descriptor=true}={}){
 const locals=[],centrals=[];let offset=0;
 for(const [name,content] of Object.entries(files)){
  const data=Buffer.from(content),nameBytes=Buffer.from(name);
  const packed=method===8?zlib.deflateRawSync(data):data,crc=zlib.crc32(data);
  const flags=descriptor?0x08:0;
  const local=Buffer.concat([u32(0x04034b50),u16(20),u16(flags),u16(method),u16(0),u16(0),
   u32(descriptor?0:crc),u32(descriptor?0:packed.length),u32(descriptor?0:data.length),u16(nameBytes.length),u16(0),nameBytes,packed,
   ...(descriptor?[u32(0x08074b50),u32(crc),u32(packed.length),u32(data.length)]:[])]);
  centrals.push(Buffer.concat([u32(0x02014b50),u16(20),u16(20),u16(flags),u16(method),u16(0),u16(0),
   u32(crc),u32(packed.length),u32(data.length),u16(nameBytes.length),u16(0),u16(0),u16(0),u16(0),u32(0),u32(offset),nameBytes]));
  locals.push(local);offset+=local.length;
 }
 const cd=Buffer.concat(centrals);
 return Buffer.concat([...locals,cd,u32(0x06054b50),u16(0),u16(0),u16(centrals.length),u16(centrals.length),
  u32(cd.length),u32(offset),u16(0)]);
}

test('ZIP reader extracts stored and deflated entries, including streaming data descriptors (bit 3)',()=>{
 const body={version:1,id:'pr-1-x',ok:true,pad:'y'.repeat(2000)};
 for(const options of [{method:0,descriptor:false},{method:0,descriptor:true},{method:8,descriptor:true},{method:8,descriptor:false}]){
  const zip=zipOf({'other.txt':'ignore me','preverify.json':JSON.stringify(body)},options);
  assert.deepEqual(extractSingleJsonFromZip(zip,'preverify.json'),body,JSON.stringify(options));
 }
 // Bit 3 really leaves the local header sizes at zero; only the central directory has them.
 const zip=zipOf({'preverify.json':'{}'},{method:8,descriptor:true});
 assert.equal(zip.readUInt16LE(6)&8,8);
 assert.equal(zip.readUInt32LE(18),0);
 assert.throws(()=>extractSingleJsonFromZip(zipOf({'a.json':'{}'}),'preverify.json'),/not found/);
 assert.throws(()=>extractSingleJsonFromZip(zipOf({'preverify.json':JSON.stringify({p:'z'.repeat(600000)})}),'preverify.json'),/size limit/);
 assert.throws(()=>extractSingleJsonFromZip(Buffer.from('not a zip at all, definitely not'),'preverify.json'),/end of central directory/);
 const corrupt=zipOf({'preverify.json':'{"a":1}'},{method:0,descriptor:false});
 corrupt[30+'preverify.json'.length+2]^=1;
 assert.throws(()=>extractSingleJsonFromZip(corrupt,'preverify.json'),/CRC/);
});

// ---------- signed preverify envelopes ----------
function artifactGitHub(f,artifacts){
 const calls=[];
 return {calls,repository:f.problem.deployment.repository,request:async url=>{
  calls.push(url);
  assert.equal(url,`/actions/artifacts?name=${encodeURIComponent(preverifyArtifactName(f.candidate.id))}&per_page=5`);
  return {artifacts};
 }};
}
function redirectingFetch(zip,{seen=[]}={}){
 const blob='https://blob.example.test/signed?sig=abc';
 return {seen,fetchImpl:async(url,options={})=>{
  seen.push({url,authorization:options.headers?.Authorization,redirect:options.redirect});
  if(url.startsWith('https://api.github.com/'))return {status:302,headers:{get:k=>k.toLowerCase()==='location'?blob:null}};
  if(url===blob)return {status:200,headers:{get:()=>null},arrayBuffer:async()=>zip.buffer.slice(zip.byteOffset,zip.byteOffset+zip.length)};
  throw Error('unexpected '+url);
 }};
}
const art=(id,size,extra={})=>({id,name:extra.name,size_in_bytes:size,expired:false,created_at:extra.created_at||'2026-12-01T00:00:00Z',...extra});

const cutoff='2026-12-01T01:00:00+01:00',before='2026-11-30T23:59:59Z',at='2026-12-01T00:00:00Z';

// Replay the signed, pre-intake v6/v7 fixtures with independent GitHub listing times.
async function intakeFixture(t,version=7){
 const {problem,claim}=await fixture();
 const pass=JSON.parse(fs.readFileSync(new URL(`./fixtures/full-lean/intake/main-preverify-v${version}.json`,import.meta.url)));
 const e=pass.attestation.evidence;
 Object.assign(problem.policy,{version,toolchain:e.toolchain,allowed_axioms:FULL_LEAN.axioms,libraries:e.full_kernel?.libraries??PRIOR_V7_LIBRARIES});
 problem.policyHash=problem.deployment.policyHash=claim.policy=e.policy;
 claim.submission_hash=e.submission_hash;
 const envelope={claim,signature:await contributor.signMessage({message:message(claim)})};
 const comment={id:COMMENT,user:{id:AUTHOR},created_at:CREATED,updated_at:CREATED,
  issue_url:`https://api.github.com/repos/${claim.repository}/issues/${PR}`,
  body:`Open-Mathematics-Claim: ${digest(claim)}\n\`\`\`json\n${json(envelope).trimEnd()}\n\`\`\``};
 const candidate=await readOpenClaimComment({comment,problem,commentId:COMMENT});
 const pr={number:PR,user:{id:AUTHOR},state:'open',merged:false,head:{sha:claim.head},
  base:{repo:{full_name:claim.repository},ref:claim.branch,sha:claim.base},_inlineComments:[comment]};
 const artifacts=[],zips=new Map(),skipCommentIds=new Set(),reports=new Map();
 const name=preverifyArtifactName(candidate.id);
 const github={repository:claim.repository,pr:async()=>pr,branchHead:async()=>claim.base,request:async url=>{
  if(url.startsWith('/actions/artifacts?')){
   const filter=new URLSearchParams(url.split('?')[1]).get('name');
   const rows=artifacts.filter(a=>!filter||a.name===filter);
   return {artifacts:rows,total_count:rows.length};
  }
  if(url===`/issues/comments/${COMMENT}`)return comment;
  if(url.startsWith('/pulls?'))return [pr];
  if(url.startsWith('/contents/reports/'))throw Error('GitHub 404');
  throw Error('Unexpected request '+url);
 }};
 t.mock.method(globalThis,'fetch',async url=>{
  const id=Number(url.match(/\/(\d+)\/zip$/)?.[1]);
  assert.ok(zips.has(id));
  return new Response(zips.get(id));
 });
 function upload(body,created_at){
  const zip=zipOf({'preverify.json':JSON.stringify(body)}),id=artifacts.length+1;
  artifacts.push(art(id,zip.length,{name,created_at}));
  zips.set(id,zip);
 }
 const args={github,problem,intake:{has:async()=>true},readEvidence:async file=>reports.get(file)??null};
 const prepare=(env={})=>resolvePreverifyCandidate({...args,env:{...process.env,...env},eventName:'schedule',
  sweep:{pending:async()=>false}});
 return {...args,candidate,claim,comment,pass,artifacts,reports,upload,prepare,
  select:()=>selectOpenClaim({...args,eventName:'schedule',skipCommentIds}),
  read:()=>fetchVerifiedPreverifyArtifact({github,problem,candidate,authorId:AUTHOR}),
  reject:async()=>({version:1,id:candidate.id,ok:false,...await signPreverifyRejection({
   verifierKey:VERIFIER_KEY,problem,candidate,authorId:AUTHOR,error:'Proof verifier rejected: Isolated verifier rejected: test'})})};
}

function setCutoff(t,value){
 const prior=process.env.OPEN_INTAKE_SINCE;
 if(value===undefined)delete process.env.OPEN_INTAKE_SINCE;else process.env.OPEN_INTAKE_SINCE=value;
 t.after(()=>{if(prior===undefined)delete process.env.OPEN_INTAKE_SINCE;else process.env.OPEN_INTAKE_SINCE=prior;});
}

test('sweep, comment dispatch and offset recheck the signed pass even after its original sweep',async t=>{
 setCutoff(t,cutoff);
 const f=await intakeFixture(t,6);
 f.upload({...f.pass,created_at:'2099-01-01T00:00:00Z'},before);
 f.artifacts.push({name:preverifyStartedName(f.candidate.id),created_at:before,id:22,expired:false});
 assert.equal((await f.prepare()).candidate.id,f.candidate.id);
 assert.equal((await f.prepare({COMMENT_ID:String(COMMENT)})).candidate.id,f.candidate.id);
 assert.equal((await resolvePreverifyCandidate({...f,eventName:'issue_comment',
  event:{action:'created',issue:{number:PR,pull_request:{}},comment:f.comment}})).candidate.id,f.candidate.id);
 assert.equal((await resolvePreverifyCandidate({...f,eventName:'workflow_dispatch',
  env:{PREVERIFY_OFFSET:'0',OPEN_INTAKE_SINCE:cutoff}})).candidate.id,f.candidate.id);
});

test('selection and a directly invoked worker leave an older pass waiting before any write',async t=>{
 setCutoff(t,cutoff);
 const f=await intakeFixture(t);
 f.upload(f.pass,before);
 assert.equal(await f.select(),null);
 // Use a clean local checkout for the worker pin. The fixture claim keeps its prior pin.
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'intake-worker-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 execFileSync('git',['clone','--quiet','--local','--shared','.',root]);
 f.problem.descriptor.protocol={commit:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),
  previousCommits:[f.claim.protocol_commit]};
 f.problem.deployment.codeHash=digest(fs.readFileSync(path.join(root,'contracts/research_v5.py')));
 f.problem.gracePolicy=null;
 assert.deepEqual(await executeOpenClaim({commentId:COMMENT,problem:f.problem,protocolRoot:root,github:f.github,clients:{},
  env:{OPEN_INTAKE_SINCE:cutoff,TRUSTED_LEAN_IMAGE:'available'}}),{id:f.candidate.id,commentId:COMMENT,deferred:true});
 f.upload({...f.pass,created_at:'2000-01-01T00:00:00Z'},at);
 assert.equal((await f.select()).id,f.candidate.id);
 assert.deepEqual((await f.read()).attestation,f.pass.attestation);
 assert.equal(await f.prepare(),null);
});

test('older signed rejection stands and the newest authenticated result of the same name wins',async t=>{
 setCutoff(t,cutoff);
 const f=await intakeFixture(t);
 const drain=createDrainPreverifyCache(),readInDrain=()=>drain({github:f.github,problem:f.problem,candidate:f.candidate,authorId:AUTHOR});
 f.upload(await f.reject(),before);
 assert.equal((await readInDrain()).ok,false);
 assert.equal((await f.select()).id,f.candidate.id);
 assert.equal(await f.prepare(),null);
 f.upload(f.pass,at);
 assert.equal((await readInDrain()).ok,true);
 f.upload(await f.reject(),at);
 assert.equal((await readInDrain()).ok,false);
});

test('an unreadable replacement waits and a genuine cache miss still selects normally',async t=>{
 setCutoff(t,cutoff);
 const f=await intakeFixture(t);
 assert.equal((await f.select()).id,f.candidate.id);
 f.upload(f.pass,before);
 f.upload(await f.reject(),at);
 const fetch=globalThis.fetch;
 t.mock.method(globalThis,'fetch',(url,...args)=>url.endsWith('/2/zip')?new Response(null,{status:503}):fetch(url,...args));
 assert.equal(await f.select(),null);
});

test('a started worker report resumes and keeps its older cached pass',async t=>{
 setCutoff(t,cutoff);
 const f=await intakeFixture(t);
 f.upload(f.pass,before);
 const {claim,candidate}=f;
 f.reports.set(`reports/${candidate.id}.json`,{id:candidate.id,pr:PR,commentId:COMMENT,commentCreatedAt:CREATED,
  claim:candidate.envelope,repository:claim.repository,chainId:claim.chainId,contract:claim.contract,
  head:claim.head,base:claim.base,transactions:{},status:'verifying'});
 assert.equal((await f.select()).id,candidate.id);
 assert.deepEqual(await selectedBuildPlan({...f,selected:candidate}),{needs_lean:false,needs_ratchet:false});
 assert.equal(await f.prepare({COMMENT_ID:String(COMMENT)}),null);
});

test('unset and invalid cutoffs keep the old pass and the sweep name shortcut',async t=>{
 const f=await intakeFixture(t);
 f.upload(f.pass,before);
 setCutoff(t,undefined);
 for(const value of [undefined,'','tomorrow','12/1/2027','2027-02-31T12:00:00Z']){
  if(value!==undefined)process.env.OPEN_INTAKE_SINCE=value;
  assert.deepEqual((await f.read()).attestation,f.pass.attestation);
  assert.equal((await f.select()).id,f.candidate.id);
  assert.equal(await f.prepare(),null);
 }
});

test('fetchVerifiedPreverifyArtifact follows the blob redirect without the GitHub token and accepts a signed attestation',async()=>{
 const f=await fixture();
 const zip=zipOf({'preverify.json':JSON.stringify({version:1,id:f.candidate.id,ok:true,attestation:f.attestation})});
 const github=artifactGitHub(f,[art(5,zip.length,{name:preverifyArtifactName(f.candidate.id)})]);
 const net=redirectingFetch(zip);
 const result=await fetchVerifiedPreverifyArtifact({github,problem:f.problem,candidate:f.candidate,authorId:AUTHOR,token:'ghs_secret',fetchImpl:net.fetchImpl});
 assert.deepEqual(result,{ok:true,attestation:f.attestation});
 assert.equal(net.seen.length,2);
 assert.equal(net.seen[0].url,`https://api.github.com/repos/Owner/problem/actions/artifacts/5/zip`);
 assert.equal(net.seen[0].authorization,'Bearer ghs_secret');
 assert.equal(net.seen[0].redirect,'manual');
 assert.equal(net.seen[1].authorization,undefined,'signed blob URL never receives the GitHub token');
 // A different author or comment invalidates the attestation, so the cache misses.
 assert.equal(await fetchVerifiedPreverifyArtifact({github,problem:f.problem,candidate:f.candidate,authorId:AUTHOR+1,fetchImpl:net.fetchImpl}),null);
 // Expired, empty and oversized artifacts are never downloaded.
 const skipped=redirectingFetch(zip);
 const gh2=artifactGitHub(f,[art(6,zip.length,{name:preverifyArtifactName(f.candidate.id),expired:true}),
  art(7,0,{name:preverifyArtifactName(f.candidate.id)}),art(8,600000,{name:preverifyArtifactName(f.candidate.id)})]);
 assert.equal(await fetchVerifiedPreverifyArtifact({github:gh2,problem:f.problem,candidate:f.candidate,authorId:AUTHOR,fetchImpl:skipped.fetchImpl}),null);
 assert.equal(skipped.seen.length,0);
 // GitHub errors fail open.
 assert.equal(await fetchVerifiedPreverifyArtifact({github:{request:async()=>{throw Error('GitHub 403');}},problem:f.problem,candidate:f.candidate,authorId:AUTHOR,fetchImpl:net.fetchImpl}),null);
});

test('a verifier-signed rejection is honoured; tampered, wrong-signer or wrong-pin rejections are ignored',async()=>{
 const f=await fixture();
 const signed=await signPreverifyRejection({verifierKey:VERIFIER_KEY,problem:f.problem,candidate:f.candidate,authorId:AUTHOR,
  code:undefined,error:'Proof verifier rejected: Research note artifact is empty'});
 const envelope={version:1,id:f.candidate.id,ok:false,...signed};
 const opts={problem:f.problem,candidate:f.candidate,authorId:AUTHOR};
 assert.deepEqual(await verifyPreverifyEnvelope(envelope,opts),{ok:false,code:undefined,error:'Proof verifier rejected: Research note artifact is empty'});
 // End to end through the artifact path.
 const zip=zipOf({'preverify.json':JSON.stringify(envelope)});
 const result=await fetchVerifiedPreverifyArtifact({github:artifactGitHub(f,[art(9,zip.length,{name:preverifyArtifactName(f.candidate.id)})]),
  ...opts,fetchImpl:redirectingFetch(zip).fetchImpl});
 assert.equal(result.ok,false);
 // Codes survive.
 const coded=await signPreverifyRejection({verifierKey:VERIFIER_KEY,...opts,code:'DEPENDENCY_AUDIT_LIMIT',error:'limit'});
 assert.deepEqual(await verifyPreverifyEnvelope({version:1,id:f.candidate.id,ok:false,...coded},opts),{ok:false,code:'DEPENDENCY_AUDIT_LIMIT',error:'limit'});

 const tampered=structuredClone(envelope);tampered.rejection.error='something else';
 assert.equal(await verifyPreverifyEnvelope(tampered,opts),null);
 const wrongSigner={...envelope,signature:await stranger.signMessage({message:PREVERIFY_REJECTION_DOMAIN+canonical(envelope.rejection)})};
 assert.equal(await verifyPreverifyEnvelope(wrongSigner,opts),null);
 await assert.rejects(signPreverifyRejection({verifierKey:'0x'+'45'.repeat(32),...opts,error:'x'}),/Wrong enrolled verifier/);
 assert.equal(await verifyPreverifyEnvelope(envelope,{...opts,authorId:AUTHOR+1}),null);
 assert.equal(await verifyPreverifyEnvelope(envelope,{...opts,candidate:{...f.candidate,commentId:COMMENT+1}}),null);
 assert.equal(await verifyPreverifyEnvelope({...envelope,id:'pr-9-other'},opts),null);
 // A rejection signed under a worker pin the deployment no longer accepts is ignored.
 const pinless={...f.problem,descriptor:{...f.problem.descriptor,protocol:{commit:commit('2')}}};
 assert.equal(await verifyPreverifyEnvelope(envelope,{...opts,problem:pinless}),null);
 // Tampered rejection in a ZIP: cache miss (null), never a throw.
 const badZip=zipOf({'preverify.json':JSON.stringify(tampered)});
 assert.equal(await fetchVerifiedPreverifyArtifact({github:artifactGitHub(f,[art(10,badZip.length,{name:preverifyArtifactName(f.candidate.id)})]),
  ...opts,fetchImpl:redirectingFetch(badZip).fetchImpl}),null);
});

test('a claim the pipeline started as a signed rejection is refused only while the cache still says so',async()=>{
 const f=await fixture();
 let ran=0;const run=async()=>{ran++;return 'fresh';};
 const base={problem:f.problem,candidate:f.candidate,authorId:AUTHOR,github:{},native:async()=>assert.fail('no native read'),run,
  env:{TRUSTED_LEAN_IMAGE:'sha256:'+'3'.repeat(64)},expectRejection:true};
 await assert.rejects(preverifiedOrRun({...base,fetchPreverify:async()=>({ok:false,error:'Proof verifier rejected: bad'})}),
  error=>error.message==='Proof verifier rejected: bad'&&error.code===undefined);
 // An acceptance that appeared meanwhile is not registered beside open windows without a
 // conflict check, and a vanished result is not verified there even with the image at hand.
 for(const cached of [{ok:true,attestation:f.attestation},null,undefined]){
  await assert.rejects(preverifiedOrRun({...base,fetchPreverify:async()=>cached}),
   error=>error.code==='RESEARCH_NETWORK'&&/result changed/.test(error.message));
 }
 assert.equal(ran,0);
});

test('worker preverifiedOrRun: cached attestation, cached rejection, superseded ratchet and cache miss',async()=>{
 const f=await fixture();
 let ran=0;const run=async()=>{ran++;return 'fresh';};
 const base={problem:f.problem,candidate:f.candidate,authorId:AUTHOR,github:{},native:async()=>assert.fail('no native read'),run,
  env:{TRUSTED_LEAN_IMAGE:'sha256:'+'3'.repeat(64)}};
 assert.equal(await preverifiedOrRun({...base,fetchPreverify:async()=>({ok:true,attestation:f.attestation})}),f.attestation);
 await assert.rejects(preverifiedOrRun({...base,fetchPreverify:async()=>({ok:false,error:'Proof verifier rejected: bad'})}),
  error=>error.message==='Proof verifier rejected: bad'&&error.code===undefined);
 await assert.rejects(preverifiedOrRun({...base,fetchPreverify:async()=>({ok:false,code:'DEPENDENCY_AUDIT_LIMIT',error:'limit'})}),
  error=>error.code==='DEPENDENCY_AUDIT_LIMIT');
 assert.equal(ran,0);
 assert.equal(await preverifiedOrRun({...base,fetchPreverify:async()=>null}),'fresh');
 assert.equal(ran,1);
 // The selector skipped the image build but the cache vanished: retry, never a missing-image rejection.
 await assert.rejects(preverifiedOrRun({...base,env:{},fetchPreverify:async()=>null}),error=>error.code==='RESEARCH_NETWORK');
 assert.equal(await preverifiedOrRun({...base,env:{},evidenceKind:'research-note',fetchPreverify:async()=>null}),'fresh');

 // Ratchet: re-check the live frontier.
 const ratchetProblem={policy:{version:8,ratchets:[KECCAK]},deployment:f.problem.deployment};
 const attestation={evidence:{evidence_kind:'ratchet',submission:{evidence:{kind:'ratchet',ratchet:'keccak24'}},ratchet:{id:'keccak24',metric_value:38000}}};
 const nativeWith=best=>async(method,args)=>{assert.equal(method,'get_ratchet');assert.deepEqual(args,['keccak24']);return {...KECCAK,best_metric:best};};
 assert.equal(await preverifiedOrRun({...base,problem:ratchetProblem,native:nativeWith(38400),fetchPreverify:async()=>({ok:true,attestation})}),attestation);
 await assert.rejects(preverifiedOrRun({...base,problem:ratchetProblem,native:nativeWith(37900),fetchPreverify:async()=>({ok:true,attestation})}),
  /^Error: Proof verifier rejected: Ratchet and_gates 38000 does not beat the live best 37900 by 64$/);
});

test('open-preverify --verify writes a signed result, signs deterministic rejections and caches no network failure',async t=>{
 const f=await fixture();
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'preverify-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const planFile=path.join(dir,'plan.json'),out=path.join(dir,'out');
 fs.writeFileSync(planFile,JSON.stringify({candidate:f.candidate,authorId:AUTHOR}));
 const env={PREVERIFY_PLAN_FILE:planFile,PREVERIFY_OUT_DIR:out,VERIFIER_SIGNING_KEY:VERIFIER_KEY};
 const github={pr:async()=>({state:'open',merged:false,draft:false,base:{ref:'research'},head:{sha:f.claim.head},user:{id:AUTHOR}})};
 const opts={problem:f.problem,candidate:f.candidate,authorId:AUTHOR};
 await preverifyVerify({env,github,problem:f.problem,run:async()=>f.attestation});
 const ok=JSON.parse(fs.readFileSync(path.join(out,'preverify.json'),'utf8'));
 assert.deepEqual(await verifyPreverifyEnvelope(ok,opts),{ok:true,attestation:f.attestation});
 const kernel='Proof verifier rejected: Isolated verifier rejected: Kernel con-leche rejected the proof';
 await preverifyVerify({env,github,problem:f.problem,run:async()=>{throw Error(kernel);}});
 const rejected=JSON.parse(fs.readFileSync(path.join(out,'preverify.json'),'utf8'));
 assert.deepEqual(await verifyPreverifyEnvelope(rejected,opts),{ok:false,code:undefined,error:kernel});
 fs.rmSync(out,{recursive:true});
 const ratchet='Proof verifier rejected: Isolated ratchet verifier rejected: not equivalent';
 await preverifyVerify({env,github,problem:f.problem,run:async()=>{throw Error(ratchet);}});
 assert.equal((await verifyPreverifyEnvelope(JSON.parse(fs.readFileSync(path.join(out,'preverify.json'),'utf8')),opts)).error,ratchet);
 fs.rmSync(out,{recursive:true});
 await preverifyVerify({env,github,problem:f.problem,
  run:async()=>{throw Object.assign(Error('Proof checks passed. The verifier reached its limit tracing dependency credit.'),{code:'DEPENDENCY_AUDIT_LIMIT'});}});
 assert.equal((await verifyPreverifyEnvelope(JSON.parse(fs.readFileSync(path.join(out,'preverify.json'),'utf8')),opts)).code,'DEPENDENCY_AUDIT_LIMIT');
 fs.rmSync(out,{recursive:true});
 // State-dependent rejections are never cached: an upstream queued PR may settle first.
 assert.equal(await preverifyVerify({env,github,problem:f.problem,
  run:async()=>{throw Error('Proof verifier rejected: Dependency must be credited in this exact problem ledger and policy');}}),null);
 assert.equal(fs.existsSync(path.join(out,'preverify.json')),false);
 for(const message of ['Proof verifier rejected: Ratchet gas 1 does not beat the live best 2 by 3','Proof verifier rejected: nope','GitHub 502']){
  await assert.rejects(preverifyVerify({env,github,problem:f.problem,run:async()=>{throw Error(message);}}),{message});
  assert.equal(fs.existsSync(path.join(out,'preverify.json')),false,message);
 }
 await assert.rejects(preverifyVerify({env,github,problem:f.problem,
  run:async()=>{throw Object.assign(Error('Network unavailable during proof verification'),{code:'RESEARCH_NETWORK'});}}),/Network/);
 assert.equal(fs.existsSync(path.join(out,'preverify.json')),false);
 // A moved PR head caches nothing.
 const moved={pr:async()=>({state:'open',merged:false,base:{ref:'research'},head:{sha:commit('c')},user:{id:AUTHOR}})};
 assert.equal(await preverifyVerify({env,github:moved,problem:f.problem,run:async()=>assert.fail('must not run')}),null);
});

// ---------- non-blocking impact window ----------
const ID='pr-3-cccccccccccc-333333333333';
function creditedState({deadline,protocolVersion=5}={}){
 const evidenceJSON=JSON.stringify({id:ID,evidence_kind:'formal',verified_dependencies:[{id:'pr-1-aaaaaaaaaaaa-111111111111'}],dependencies:['pr-1-aaaaaaaaaaaa-111111111111']});
 const record={digest:digest(evidenceJSON),evidence:JSON.parse(evidenceJSON),status:'credited',round:0,
  award_budget:'500',credited_points:'400',initial_paid:'400',impact_reserve:'100',reserve_returned:'0',reserve_settled:false};
 const state={impact:{downstream:ID,status:'provisional',round:0,routing_revision:0,route_commitments_hash:'d'.repeat(64),deadline,budget:'100'},sent:[]};
 const settle=()=>{
  state.impact={downstream:ID,status:'settled',round:0,eligible:[],budget:'100',returned_points:'0',source_digest:record.digest,paid_points:'100'};
  Object.assign(record,{reserve_settled:true,credited_points:'400'});
 };
 const native=async(method,args)=>{
  if(method==='get_impact'){assert.deepEqual(args,[ID]);return structuredClone(state.impact);}
  if(method==='get_impact_route_proposal')return {round:0,routing_revision:0,route_commitments_hash:'d'.repeat(64)};
  if(method==='get')return structuredClone(record);
  if(method==='get_points')return '1400';
  throw Error('unexpected read '+method);
 };
 const tx=async(stage,method,args,recoverOnly=false)=>{
  state.sent.push({stage,method,args,recoverOnly});
  if(method==='settle_impact'&&!recoverOnly)settle();
  return '0x'+'e'.repeat(64);
 };
 return {evidenceJSON,record,state,native,tx,protocolVersion};
}

test('deferWindow returns immediately while >15s of the impact window remains; deferral keeps needsResume and notifies siblings once',async()=>{
 const now=Date.now();
 const s=creditedState({deadline:Math.floor(now/1000)+300});
 const report={id:ID,status:'credited',transactions:{merge:{hash:'0x1'}},record:s.record,mergeCommit:commit('f'),
  attestation:{evidence:{artifact_path:'research/artifacts/c.json'}}};
 let saves=0,waited=0;
 const result=await reconcileOpenImpact({id:ID,record:s.record,report,native:s.native,tx:s.tx,save:async()=>{saves++;},
  recordState:async()=>assert.fail('not settled yet'),waitWindow:async()=>{waited++;},deferWindow:true});
 assert.deepEqual(result,{deferred:true});
 assert.equal(waited,0,'never sleeps the 5-minute window');
 assert.deepEqual(s.state.sent,[{stage:'impact-r0',method:'review_impact',args:[ID,0],recoverOnly:true}]);
 assert.equal(report.impact.status,'provisional');
 assert.ok(saves>=1);

 // Near the deadline (<=15 s left) the window is waited out and settled in this run.
 const near=creditedState({deadline:Math.floor(now/1000)+5});
 const nearReport={id:ID,status:'credited',transactions:{merge:{hash:'0x1'}}};
 const nearResult=await reconcileOpenImpact({id:ID,record:near.record,report:nearReport,native:near.native,tx:near.tx,save:async()=>{},
  recordState:async({settledImpact})=>assert.equal(settledImpact.status,'settled'),waitWindow:async()=>{waited++;},deferWindow:true});
 assert.deepEqual(nearResult,{deferred:false});
 assert.equal(waited,1);
 // Without deferWindow (explicit resume of a credited entry) the window is always waited.
 const resume=creditedState({deadline:Math.floor(now/1000)+300});
 assert.deepEqual(await reconcileOpenImpact({id:ID,record:resume.record,report:{id:ID,transactions:{}},native:resume.native,tx:resume.tx,
  save:async()=>{},recordState:async()=>{},waitWindow:async()=>{waited++;}}),{deferred:false});
 assert.equal(waited,2);

 // Deferred completion: points recorded, completedAt unset (index needsResume: true), siblings notified once.
 const problem={policyHash:'h'.repeat(64),deployment:{protocolVersion:5,contract:address('9'),chainId:61999,repository:'Owner/problem',branch:'research'}};
 const claim={pr:3,head:commit('3'),wallet:address('a'),submission_path:'research/submissions/c.json',protocol_commit:commit('1')};
 const pulls=[];
 const github={branchHead:async()=>commit('f'),request:async url=>{if(url.startsWith('/pulls'))pulls.push(url);return [];}};
 const entries=[];
 const save=async()=>{entries.push(openIndexEntry({report,problem,claim,id:ID,commentId:99}));};
 report.error='stale';report.temporaryFailure=true;
 await deferImpactCompletion({report,claim,native:s.native,save,github,problem,readEvidence:async()=>null});
 assert.equal(report.completedAt,undefined);
 assert.equal(report.walletTotalPoints,'1400');
 assert.equal(report.prCreditedPoints,'400');
 assert.equal(report.error,undefined);
 assert.equal(report.temporaryFailure,undefined);
 assert.equal(report.supersededNotified,true);
 assert.equal(entries.at(-1).needsResume,true);
 assert.equal(entries.at(-1).status,'credited');
 assert.equal(pulls.length,1);
 // The tracker says merged & credited with the reserve pending, not stuck.
 const body=formatOpenTrackingComment({report,problem,candidate:{claim,commentId:99}});
 assert.match(body,/Merged & credited \(20% impact reserve settles after 5m window\)/);
 assert.match(body,/Merged & credited!/);
 // A later settlement pass completes without re-scanning siblings.
 report.impact={...report.impact,status:'settled'};
 await completeOpenContribution({report,claim,native:s.native,save,github,problem,readEvidence:async()=>null});
 assert.equal(pulls.length,1);
 assert.equal(entries.at(-1).needsResume,false);
 assert.ok(report.completedAt);
 assert.doesNotMatch(formatOpenTrackingComment({report,problem,candidate:{claim,commentId:99}}),/reserve settles after/);
});

test('a ResearchV5 on-chain rejection completes the report so the index never re-selects it',async()=>{
 const problem={policyHash:'h'.repeat(64),deployment:{protocolVersion:5,contract:address('9'),chainId:61999,repository:'Owner/problem',branch:'research'}};
 const claim={pr:3,head:commit('3'),wallet:address('a'),submission_path:'research/submissions/c.json',protocol_commit:commit('1')};
 const record={status:'rejected',round:1,credited_points:'0',verdict:{reason:'Not novel.'}};
 const finalizeHash='0x'+'f'.repeat(64);
 const report={id:ID,status:'rejected',record,transactions:{'finalize-r1':{hash:finalizeHash}},error:'stale',temporaryFailure:true,blockedConsensus:{}};
 const entries=[],checks=[],pulls=[];
 const save=async()=>{entries.push(openIndexEntry({report,problem,claim,id:ID,commentId:99}));};
 const github={request:async url=>{pulls.push(url);return [];}};
 const native=async method=>{assert.equal(method,'get_points');return '0';};
 await finishOpenV5Rejection({record,report,check:async(...args)=>{checks.push(args);},
  complete:deferredImpact=>completeOpenContribution({report,claim,native,save,github,problem,deferredImpact,readEvidence:async()=>null})});
 assert.deepEqual(checks,[['open-mathematics/finalized','failure','GenLayer rejected contribution','Not novel.',finalizeHash]]);
 assert.ok(report.completedAt);
 assert.equal(report.error,undefined);
 assert.equal(report.temporaryFailure,undefined);
 assert.equal(report.blockedConsensus,undefined);
 assert.equal(entries.at(-1).status,'rejected');
 assert.equal(entries.at(-1).needsResume,false);
 assert.equal(pulls.length,0,'no merge, so no sibling notification');
});

test('drainElapsedCreditedImpacts settles elapsed windows without sleeping and skips running ones',async()=>{
 const now=Date.parse('2026-12-06T12:00:00Z');
 const deployment={protocolVersion:5,contract:address('9'),chainId:61999,repository:'Owner/problem',branch:'research',executor:address('2')};
 const problem={policyHash:'h'.repeat(64),deployment};
 const elapsed=creditedState({deadline:now/1000-60});
 const running=creditedState({deadline:now/1000+200});
 const make=(id,pr,comment,state)=>{
  const claim={pr,head:commit(String(pr)),base:commit('9'),wallet:address('a'),submission_path:`research/submissions/s${pr}.json`,protocol_commit:commit('1')};
  return {id,commentId:comment,commentCreatedAt:CREATED,contract:deployment.contract,chainId:deployment.chainId,repository:deployment.repository,
   pr,head:claim.head,base:claim.base,claim:{claim,signature:'0x'},status:'credited',evidenceJSON:state.evidenceJSON,
   transactions:{merge:{hash:'0x1'},'impact-r0':{hash:'0x2'}},record:state.record,updatedAt:'2026-12-06T11:50:00Z',supersededNotified:true};
 };
 const IDS={elapsed:ID,running:'pr-4-dddddddddddd-444444444444',primary:'pr-5-eeeeeeeeeeee-555555555555',done:'pr-6-ffffffffffff-666666666666'};
 const files=new Map();
 const scope={contract:deployment.contract,chainId:deployment.chainId,repository:deployment.repository};
 files.set('index.json',{entries:[
  {id:IDS.running,...scope,status:'credited',needsResume:true,commentId:2,updatedAt:'2026-12-06T11:40:00Z'},
  {id:IDS.elapsed,...scope,status:'credited',needsResume:true,commentId:1,updatedAt:'2026-12-06T11:45:00Z'},
  {id:IDS.primary,...scope,status:'credited',needsResume:true,commentId:3,updatedAt:'2026-12-06T11:00:00Z'},
  {id:IDS.done,...scope,status:'credited',needsResume:false,commentId:4,updatedAt:'2026-12-06T11:00:00Z'},
 ]});
 files.set(`reports/${IDS.elapsed}.json`,make(IDS.elapsed,3,1,elapsed));
 files.set(`reports/${IDS.running}.json`,make(IDS.running,4,2,running));
 const getFile=async file=>files.has(file)?{data:structuredClone(files.get(file))}:null;
 const putFile=async(file,data)=>{files.set(file,structuredClone(data));};
 // The running entry must never reach a transaction or a full record read.
 const native=async(method,args)=>{
  if(args?.[0]===IDS.running){assert.equal(method,'get_impact');return running.native(method,[ID]);}
  if(args?.[0]===IDS.primary||args?.[0]===IDS.done)assert.fail('skipped entries are not read');
  return elapsed.native(method,args);
 };
 const transact=async({stage,method,args,recoverOnly,transactions,client,sender})=>{
  assert.equal(client,'executor-client');assert.equal(sender,deployment.executor);
  const hash=await elapsed.tx(stage,method,args,recoverOnly);
  transactions[stage]??={hash};
  return {hash};
 };
 const comments=[];
 const github={request:async(url,options)=>{if(options?.method)comments.push(url);return [];}};
 const started=Date.now();
 const settled=await drainElapsedCreditedImpacts({github,problem,native,executor:'executor-client',getFile,putFile,skipId:IDS.primary,
  // Default waitWindow throws unless the window already elapsed: zero sleep by construction.
  transact,now:()=>now,runUrl:'https://github.com/Owner/problem/actions/runs/1'});
 assert.ok(Date.now()-started<2000);
 assert.deepEqual(settled,[IDS.elapsed]);
 assert.deepEqual(elapsed.state.sent.map(s=>[s.stage,s.method,s.recoverOnly]),[
  ['impact-r0','review_impact',true],['settle-impact-r0','settle_impact',false],['impact-r0','review_impact',true]]);
 const saved=files.get(`reports/${IDS.elapsed}.json`);
 assert.ok(saved.completedAt);
 assert.equal(saved.impact.status,'settled');
 assert.equal(saved.walletTotalPoints,'1400');
 assert.equal(saved.run,'https://github.com/Owner/problem/actions/runs/1');
 const index=files.get('index.json').entries;
 assert.equal(index.find(e=>e.id===IDS.elapsed).needsResume,false);
 assert.equal(index.find(e=>e.id===IDS.running).needsResume,true);
 assert.equal(files.get(`reports/${IDS.running}.json`).completedAt,undefined);
 assert.ok(comments.length>=1,'tracking comment synced best-effort');
 // maxDrain bounds the work.
 const none=await drainElapsedCreditedImpacts({github,problem,native,executor:'executor-client',getFile,putFile,skipId:IDS.primary,
  transact,now:()=>now,maxDrain:0});
 assert.deepEqual(none,[]);
});

// ---------- open-select build plan ----------
test('open-select skips Docker builds for saved attestations, cleanup-only claims and verified preverify hits',async()=>{
 const selected={id:'pr-1-x',claim:{pr:1}};
 const github={pr:async()=>({user:{id:AUTHOR}})};
 const noBuild={needs_lean:false,needs_ratchet:false};
 const planned=[];
 const buildPlan=async()=>{planned.push(1);return {needs_lean:true,needs_ratchet:false};};
 assert.deepEqual(await selectedBuildPlan({github,problem:{},selected,readEvidence:async()=>({attestation:{}}),buildPlan,
  fetchPreverify:async()=>assert.fail('saved attestation needs no lookup')}),noBuild);
 assert.deepEqual(await selectedBuildPlan({github,problem:{},selected:{...selected,recoveryOnly:true},readEvidence:async()=>null,buildPlan,
  fetchPreverify:async()=>assert.fail('cleanup needs no lookup')}),noBuild);
 let asked;
 assert.deepEqual(await selectedBuildPlan({github,problem:{},selected,readEvidence:async()=>null,buildPlan,
  fetchPreverify:async args=>{asked=args;return {ok:false,error:'x'};}}),noBuild);
 assert.equal(asked.authorId,AUTHOR);
 assert.equal(asked.candidate,selected);
 assert.equal(planned.length,0);
 assert.deepEqual(await selectedBuildPlan({github,problem:{},selected,readEvidence:async()=>null,buildPlan,fetchPreverify:async()=>null}),
  {needs_lean:true,needs_ratchet:false});
 assert.equal(planned.length,1);
 // Any lookup error falls back to the normal plan.
 assert.deepEqual(await selectedBuildPlan({github:{pr:async()=>{throw Error('GitHub 502');}},problem:{},selected,readEvidence:async()=>null,buildPlan}),
  {needs_lean:true,needs_ratchet:false});
 assert.deepEqual(await selectedBuildPlan({github,problem:{},selected:null,readEvidence:async()=>null}),{needs_lean:true});
});
