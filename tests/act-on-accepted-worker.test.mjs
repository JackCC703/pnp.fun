// The whole worker (executeOpenClaim) on a ResearchV6 track with the pipeline on, acting on
// Studio's ACCEPTED status for register and the first review. A scripted Studio moves each
// transaction PENDING -> ACCEPTED -> FINALIZED under the test's control; `native` answers from
// finalized state only and `nativeAccepted` from accepted state. Every Studio read and write
// is logged in order in `state.events`.
import test from 'node:test';
import {crc32} from 'node:zlib';
import {EvidenceChangedElsewhere} from '../github/evidence-file.mjs';
import {REGISTRATION_WAIT_MS,legacyRegistrationFence} from '../github/open-select.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {serialize,deserialize} from 'node:v8';
import {privateKeyToAccount} from 'viem/accounts';
import {abi} from 'genlayer-js';
import {canonical,digest,message} from '../src/security.mjs';
import {FULL_LEAN,PRIOR_V7_LIBRARIES,PQ_THEORY_V7_LIBRARIES,VERIFIED_ETHEREUM_V7_LIBRARIES,V7_LIBRARIES} from '../src/full-lean.mjs';
import {sha256,openNativeConfiguration} from '../src/open-research.mjs';
import {readOpenClaimComment} from '../github/open-select.mjs';
import {drainClaimExecutor,drainOpenClaimPipeline} from '../github/open-batch-drain.mjs';
import {withStudioBatchPacing} from '../github/batch-studio-client.mjs';
import {adaptivePollDelay,FINALIZED_POLL_BUDGET_MS} from '../github/runtime.mjs';
import {runOpenWorkerStep,executeOpenClaim,noteOpenInFlightAtAdjudication,openCreditDueAt,openEvidenceJSON,V6_HEADER_FIELDS} from '../github/open-worker.mjs';

const commit=x=>x.repeat(40);
const hash=x=>x.repeat(64);
const address=x=>'0x'+commit(x);
const json=value=>JSON.stringify(value,null,2)+'\n';
const contributor=privateKeyToAccount('0x'+'29'.repeat(32));
const verifier=privateKeyToAccount('0x'+'36'.repeat(32));
const AUTHOR=17,COMMENT=81,PR=8,CREATED='2025-11-23T00:00:00Z';
const ACCOUNT_CREATED=Date.parse(CREATED)/1000-30*86400;
const attestationDomain='Open Mathematics open research attestation v5\n';
const formalBundle=()=>({version:1,definitions:[],statement:'∀ n : Nat, n = n',proof:'by\n  intro n\n  rfl',dependencies:[]});

// The signed claim and verifier attestation of a formal fixture (as in open-worker.test.mjs).
async function fixture(large,signedPolicy,{v7=false,v7Image}={}){
 const policy={version:5,problem:'p-vs-np',repository:'Owner/problem',branch:'research',
  objective:'Explore useful work on either side of the P versus NP research problem.',
  toolchain:'lean4:4.19.0',allowed_axioms:['propext','Quot.sound'],admission:'open',
  notes:'Research notes are reviewed arguments and have no kernel proof status.'};
 if(large||v7)Object.assign(policy,{version:v7?7:6,toolchain:FULL_LEAN.toolchain,allowed_axioms:FULL_LEAN.axioms,
  mathlib:{repository:'leanprover-community/mathlib4',commit:FULL_LEAN.mathlibCommit},checker:FULL_LEAN.checker,
  ...(v7?{libraries:PRIOR_V7_LIBRARIES}:{})});
 const policyHash=signedPolicy??digest(json(policy));
 const deployment={protocolVersion:5,problem:policy.problem,repository:policy.repository,branch:policy.branch,chainId:61999,
  contract:address('9'),origin:'https://example.test',verifier:verifier.address,executor:address('2'),
  windowSeconds:300,minimumGitHubAccountAgeDays:30,legacyLedgers:[],policyHash};
 const problem={policy,policyHash,deployment,descriptor:{id:policy.problem,repository:policy.repository,branch:'research',configBranch:'main',protocol:{commit:commit('1')}}};
 const artifactPath='research/artifacts/fixture.json';
 const submission={schema_version:3,problem:policy.problem,kind:'lemma',title:'Controlled mathematical fixture',
  claim:'Test the exact formal or documentary handling of a result about natural numbers.',
  novelty:'The new fixture tests open admission and introduces no claim of mathematical discovery.',
  prior_art:[],research_direction:'Reusable bounded proof components',
  provenance:{mode:'extension',sources:[],discovery_basis:'A familiar mathematical example, with no priority claim or fresh discovery.'},
  evidence:{kind:'formal',artifact_path:artifactPath,reproduce:'Run the matching verifier in the pinned environment.'},
  dependencies:[],attribution:{wallet:contributor.address,contributions:'The test fixture contributor supplied the exact artifact and record.'},
  limitations:'This fixture exercises a narrow component and offers no full problem resolution.'};
 const recordBytes=Buffer.from(json(submission));
 // A long binder exercises a large source and its printed statement with compact canonical semantics.
 const binder=large?'n'.repeat(14_550):'n',statement=`∀ (${binder} : Nat), ${binder} = 0 → True`;
 const bundle=(large||v7)?{version:2,imports:[],source:`theorem result : ${statement} := by intros; trivial`,theorem:'result',dependencies:[]}:formalBundle();
 const artifactText=json(bundle),artifactBytes=Buffer.from(artifactText);
 const claim={version:4,domain:deployment.origin,chainId:61999,problem:policy.problem,repository:policy.repository,
  pr:PR,head:commit('8'),base:commit('9'),branch:policy.branch,contract:deployment.contract,policy:policyHash,
  submission_path:'research/submissions/fixture.json',submission_hash:digest(recordBytes),wallet:contributor.address,
  nonce:'7'.repeat(32),expires:Date.parse(CREATED)+300000,protocol_commit:problem.descriptor.protocol.commit};
 const envelope={claim,signature:await contributor.signMessage({message:message(claim)})};
 const comment={id:COMMENT,user:{id:AUTHOR},created_at:CREATED,updated_at:CREATED,
  issue_url:`https://api.github.com/repos/${claim.repository}/issues/${claim.pr}`,
  body:[`Open-Mathematics-Claim: ${digest(claim)}`,'```json',json(envelope).trimEnd(),'```'].join('\n')};
 const candidate=await readOpenClaimComment({comment,problem,commentId:COMMENT});
 const pr={number:PR,state:'open',merged:false,user:{id:AUTHOR},head:{sha:claim.head},
  base:{ref:claim.branch,sha:claim.base,repo:{full_name:claim.repository}}};
 const {head,base,protocol_commit,repository}=claim;
 const result={result:'pass',mode:'isolated',production_verified:true,verified:true,verification:'verified',
  checker:'open-mathematics-v5',problem:policy.problem,repository,head,base,protocol_commit,policy:policyHash,
  statement_hash:sha256({definitions:[],statement:formalBundle().statement,dependencies:[]}),
  proposition_hash:sha256(formalBundle().statement),formal_statement:formalBundle().statement,
  bundle_hash:digest(artifactBytes),artifact_hash:digest(artifactBytes),assembly_hash:hash('2'),
  toolchain:policy.toolchain,image:'sha256:'+hash('3'),proof_hash:sha256(formalBundle().proof),theorem:`B_${digest(artifactBytes)}.result`,
  dependency_bundle_hashes:{},dependency_artifact_hashes:{},axioms:[],sorry:false,proof_body_uses:[],verified_dependencies:[]};
 if(large||v7){
  const semantics={type:['forall','Nat',['implies',['Eq','Nat',0,'zero'],'True']],definitions:[]};
  Object.assign(result,{formal_statement:statement,proposition_hash:sha256(statement),canonical_semantics:semantics,
   statement_hash:sha256(semantics),proof_hash:sha256(bundle.source),legacy_adapters:{},
   ...(v7?{image:v7Image??'ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:ba418ed153df7860f7e42dd2d1bac0f94513c6b27a8518174c01b3e24521de2b',
    export_closure_hash:hash('e'),dependency_statement_hashes:{},dependency_export_closure_hashes:{}}:{}),
   full_kernel:{version:1,lean_commit:FULL_LEAN.leanCommit,mathlib_commit:FULL_LEAN.mathlibCommit,export_hash:hash('a'),
    baseline_hash:hash('b'),...(v7?{libraries:PRIOR_V7_LIBRARIES}:{}),checker_set:['leanchecker','leanchecker-paranoid','lean4lean','nanoda','con-leche','con-ron']}});
 }
 const evidence={...result,chainId:61999,contract:claim.contract,branch:claim.branch,worker_commit:protocol_commit,
  wallet:claim.wallet,pr:PR,claim_digest:digest(claim),github_author_id:AUTHOR,comment_id:COMMENT,comment_created_at:CREATED,
  github_account_created_at:ACCOUNT_CREATED,github_account_type:'User',
  submission_path:claim.submission_path,submission_hash:claim.submission_hash,submission_text:recordBytes.toString('utf8'),
  evidence_kind:'formal',artifact_path:artifactPath,proof:artifactText,submission};
 const attestation={claimDigest:digest(claim),evidence,verifier:verifier.address,
  signature:await verifier.signMessage({message:attestationDomain+canonical(evidence)})};
 return {problem,claim,candidate,comment,pr,attestation};
}

function blob(bytes){
 const sha=createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
 return {sha,size:bytes.length,encoding:'base64',content:bytes.toString('base64')};
}

const REGISTER='0x'+hash('4'),REVIEW='0x'+hash('a'),RELEASE='0x'+hash('e');
const HASHES={register:REGISTER,adjudicate:REVIEW,confirm_merge:'0x'+hash('c')};
// The reason a register can fail with in a finalized receipt (a known registration error).
const REJECTION='statement already reserved or credited';

// A ResearchV6 world: a claim whose saved report already holds the verifier attestation and
// its evidence bytes, and no `register` stage, so the pass goes straight to registration.
async function acceptedWorld({large=false,signedPolicy,v7=false,v7Image}={}){
 const f=await fixture(large,signedPolicy,{v7,v7Image}),{problem:base,claim,candidate,attestation}=f;
 // The worker checks that it runs from the track's pinned commit of the contract source.
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'open-accepted-')),root=path.join(temp,'protocol');
 fs.mkdirSync(path.join(root,'contracts'),{recursive:true});
 fs.copyFileSync(new URL('../contracts/research_v6.py',import.meta.url),path.join(root,'contracts/research_v6.py'));
 const git=(...args)=>execFileSync('git',['-c','user.name=t','-c','user.email=t@example.test','-c','commit.gpgsign=false',...args],{cwd:root,encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
 git('init','-q');git('add','contracts');git('commit','-q','-m','pin');
 const d={...base.deployment,protocolVersion:6,upgrader:address('c'),appId:1,verifierAppId:2,
  codeHash:sha256(fs.readFileSync(path.join(root,'contracts/research_v6.py')))};
 const problem={...base,deployment:d,gracePolicy:null,descriptor:{...base.descriptor,
  protocol:{commit:git('rev-parse','HEAD'),previousCommits:[claim.protocol_commit]}}};
 const evidenceJSON=await openEvidenceJSON({attestation,problem,candidate,authorId:AUTHOR});
 const id=candidate.id,file=`reports/${id}.json`;
 const report={id,mode:'live-github-studio',commentId:COMMENT,commentCreatedAt:CREATED,contract:d.contract,chainId:d.chainId,
  repository:d.repository,pr:PR,head:claim.head,base:claim.base,claim:candidate.envelope,attestation,evidenceJSON,
  status:'verifying',startedAt:CREATED,updatedAt:'2025-11-23T00:05:00Z',transactions:{}};
 const files=new Map([[file,report],['index.json',{entries:[{id,contract:d.contract,chainId:d.chainId,
  repository:d.repository,commentId:COMMENT,status:report.status,needsResume:true,updatedAt:CREATED}]}]]);
 // Studio. `script[method]` is the queue of statuses the next transaction of that method moves
 // through, one per read; the last one it reached stays. `fail[method]` makes a FINALIZED
 // receipt of that method a failed execution; `writeFails[method]` makes its broadcast throw.
 const state={pr:{...f.pr,mergeable:true,mergeable_state:'clean'},events:[],txs:[],script:{},fail:{},writeFails:{}};
 const tx=method=>state.txs.find(t=>t.method===method||(method==='release'&&t.method.startsWith('release_')));
 // Move the transaction of `method` along `statuses` on its next reads (or at once with now=true).
 const script=(method,statuses,{now=false}={})=>{
  const t=tx(method);
  if(!t){state.script[method]=[...statuses];return;}
  t.queue=[...statuses];
  if(now)t.status=t.queue.pop(),t.queue=[];
 };
 const leader=failed=>failed?[{mode:'leader',execution_result:'ERROR',result:{status:'contract_error',payload:REJECTION}}]
  :[{mode:'leader',execution_result:'SUCCESS'}];
 // The receipt shape hosted Studio returns (act-on-accepted.test.mjs), at the transaction's status.
 const receipt=t=>{
  const failed=t.status==='FINALIZED'&&t.failed;
  return {hash:t.hash,from_address:t.from,to_address:d.contract,status:t.status,result:1,result_name:'MAJORITY_AGREE',
   txExecutionResult:failed?2:1,txExecutionResultName:failed?'FINISHED_WITH_ERROR':'FINISHED_WITH_RETURN',
   leader_only:false,appealed:false,appeal_failed:0,data:{calldata:{raw:[...Buffer.from(abi.calldata.encode({method:t.method,args:t.args}))]}},
   consensus_data:{leader_receipt:leader(failed),validators:[{mode:'validator',vote:'agree',execution_result:failed?'ERROR':'SUCCESS'}]}};
 };
 const getTransaction=from=>async({hash})=>{
  const t=state.txs.find(item=>item.hash===hash);assert(t,'unknown transaction '+hash);assert.equal(t.from,from);
  if(t.queue.length)t.status=t.queue.shift();
  if(t.status==='FINALIZED'&&state.fail[t.method])t.failed=true;
  state.events.push(`read:${t.method}:${t.status}`);
  const live=receipt(t);
  return state.alterReceipt?.(live,t)??live;
 };
 const writeContract=from=>async call=>{
  state.events.push('write:'+call.functionName);
  if(state.writeFails[call.functionName])throw state.writeFails[call.functionName];
  const hash=HASHES[call.functionName]??RELEASE;
  const queue=state.script[call.functionName]??state.script[call.functionName.startsWith('release_')?'release':'']??['FINALIZED'];
  state.txs.push({hash,from,method:call.functionName,args:call.args,status:'PENDING',queue:[...queue],failed:false,
   deadline:Math.floor(Date.now()/1000)+300});
  return hash;
 };
 // Contract state from the transactions Studio has FINALIZED (and, for accepted state, ACCEPTED).
 const record=withAccepted=>{
  const applied=t=>t&&!t.failed&&(t.status==='FINALIZED'?!state.fail[t.method]:withAccepted&&t.status==='ACCEPTED');
  if(!applied(tx('register')))return null;
  const e=JSON.parse(evidenceJSON),dg=digest(evidenceJSON);
  const r={evidence:{...Object.fromEntries(V6_HEADER_FIELDS.map(k=>[k,e[k]])),verified_trunk_dependencies:[]},digest:dg,evidence_digest:dg,
   status:'submitted',round:0,verdict:null,deadline:0,adjudication_started_round:0,adjudication_finished_round:-1};
  const review=tx('adjudicate');
  if(applied(review))Object.assign(r,{status:'provisional',verdict:{accept:true,award:'400',reason_excerpt:'Useful'},deadline:review.deadline,adjudication_finished_round:0});
  if(applied(tx('confirm_merge')))Object.assign(r,{status:'credited',credited_points:'400',award_budget:'400',
   reserve_settled:true,impact_reserve:'0',reserve_returned:'0'});
  if(applied(tx('release')))r.status='expired';
  return r;
 };
 const reader=(name,withAccepted)=>async(method,args)=>{
  if(method==='get_points'){state.events.push(name+':get_points');return '400';}
  if(method==='get_impact'){
   state.events.push(name+':get_impact');
   return {status:'settled',downstream:id,source_digest:digest(evidenceJSON),budget:'0',returned_points:'0'};
  }
  assert.equal(method,'get');assert.deepEqual(args,[id]);
  const r=record(withAccepted);
  state.events.push(`${name}:get:${r?.status??'missing'}`);
  if(!r)throw Error('Unknown contribution '+id);
  return r;
 };
 const history=async()=>{state.events.push('rpc:history');return state.history??[];};
 const chain=async()=>{state.events.push('rpc:chain');return 61999;};
 const clients={
  verifier:{account:{address:verifier.address},readOperatorHistory:history,getTransaction:getTransaction(verifier.address),writeContract:writeContract(verifier.address)},
  executor:{account:{address:d.executor},readOperatorHistory:history,getTransactionCount:async()=>{state.events.push('rpc:nonce');return 5;},getChainId:chain,
   getTransaction:getTransaction(d.executor),writeContract:writeContract(d.executor)},
  reader:{getChainId:chain,getTransaction:getTransaction(d.executor),readContract:async({functionName,args,transactionHashVariant})=>{
   if(functionName==='get'){
    assert.equal(transactionHashVariant,'latest-final');
    state.events.push('merge:decision');return reader('decision',false)(functionName,args);
   }
   state.events.push('rpc:'+functionName);
   if(functionName==='get_config')return openNativeConfiguration(problem);
   if(functionName==='get_upgrade_state')return {upgrader:d.upgrader,current_code_hash:'',upgrades_frozen:false,code_revision:'1'};
   assert.fail(functionName);
  }},
  native:reader('native',false),nativeAccepted:reader('accepted',true)};
 const blobOf=data=>({...blob(Buffer.from(JSON.stringify(data)+'\n')),type:'file'});
 const checks=new Map(),mergeSha=commit('5');
 const github={
  protection:async()=>({enforce_admins:{enabled:true},required_status_checks:{strict:true,checks:[
   {context:'open-mathematics/finalized',app_id:1},{context:'open-mathematics/evidence',app_id:2}]}}),
  commit:async sha=>({sha,parents:(sha===mergeSha?[claim.base,claim.head]:[claim.base]).map(sha=>({sha})),tree:{sha:commit('6')}}),
  canonicalMerge:async(branch,sha)=>branch===claim.branch&&sha===mergeSha,
  merge:async(pr,head)=>{
   assert.equal(pr,PR);assert.equal(head,claim.head);
   Object.assign(state.pr,{merged:true,state:'closed',merge_commit_sha:mergeSha});return {merged:true,sha:mergeSha};
  },repository:d.repository,pr:async()=>structuredClone(state.pr),branchHead:async()=>claim.base,
  bindAuthor:async()=>structuredClone(state.pr),
  checks:async(head,name)=>{
   if(name!=='open-mathematics/evidence')return [checks.get(name)];
   state.events.push('checks:evidence');return state.evidenceRuns;
  },

  request:async(endpoint,options={})=>{
   if(endpoint===`/issues/comments/${COMMENT}`)return f.comment;
   const read=endpoint.match(/^\/contents\/(.+?)\?ref=evidence$/),write=options.method==='PUT'&&endpoint.match(/^\/contents\/(.+)$/);
   if(read){if(!files.has(read[1]))throw Error('GitHub 404');return {...blobOf(files.get(read[1])),path:read[1]};}
   if(write){files.set(write[1],JSON.parse(Buffer.from(options.body.content,'base64').toString()));return {};}
   if(endpoint==='/check-runs'){
    const evidence=options.body.name==='open-mathematics/evidence';
    const check={...options.body,id:evidence?(state.evidenceRuns?.at(-1)?.id??40)+1:checks.size+1,app:{id:evidence?2:1}};
    checks.set(check.name,check);
    if(evidence){state.events.push('post:evidence');state.evidenceRuns=[check];}
    return check;
   }
   if(endpoint===`/issues/${PR}/comments?per_page=100`){state.events.push('list:tracker');return [];}
   if(endpoint.startsWith('/pulls?'))return [];
   if(endpoint===`/issues/${PR}/comments`&&options.method==='POST')return {id:999};
   if(endpoint==='/issues/comments/999'&&options.method==='PATCH')return {};
   assert.fail(endpoint);
  }};
 // Studio's finality polls sleep 2.5-10 s between reads and executeOpenClaim offers no way
 // to inject the wait, so each run fires the worker's timers at once. Poll budgets still
 // count the time they would have waited, so a timeout is reached after the same reads.
 const fast=async run=>{
  const {warn,log}=console,realTimeout=globalThis.setTimeout;
  console.warn=console.log=()=>{};
  globalThis.setTimeout=(fn,ms,...args)=>realTimeout(fn,0,...args);
  try{return await run();}finally{Object.assign(console,{warn,log});globalThis.setTimeout=realTimeout;}
 };
 const saved=()=>files.get(file);
 // Studio events since a mark.
 let mark=0;
 const since=()=>{const events=state.events.slice(mark);mark=state.events.length;return events;};
 const eventPath=path.join(temp,'dispatch.json');
 fs.writeFileSync(eventPath,JSON.stringify({inputs:{comment_id:String(COMMENT)}}));
 return {state,saved,id,tx,script,since,github,clients,problem,candidate,root,files,
  snapshot:()=>({files:[...files],pr:state.pr,txs:state.txs}),
  restore(snapshot){
   for(const [name,value] of snapshot.files)files.set(name,value);
   Object.assign(state,{pr:snapshot.pr,txs:snapshot.txs});
  },dispatch:{GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_EVENT_PATH:eventPath},
  resumeAcceptedRegistration(on){
   state.txs.push({hash:REGISTER,from:d.verifier,method:'register',args:[evidenceJSON],status:'ACCEPTED',queue:[]});
   report.transactions.register={hash:REGISTER};
   if(on){
    report.transactions.register.acceptedAt=new Date().toISOString();
    report.timings={register:{at:new Date().toISOString(),totalMs:0,acceptedMs:0}};
    report.record=record(true);report.recordAcceptedOnly=true;report.status=report.record.status;
   }
  },
  index:()=>files.get('index.json').entries.find(entry=>entry.id===id),
  cleanup:()=>fs.rmSync(temp,{recursive:true,force:true}),
  // One worker pass for this comment. Resolves to the pass's result, or {error} for a failed pass.
  run:(options={},worker=executeOpenClaim)=>{
   since();
   const pass=()=>worker({commentId:String(COMMENT),problem,github,clients,protocolRoot:root,pipeline:true,actOnAccepted:true,
    intake:{contract:address('7'),has:async()=>{state.events.push('rpc:wallet_request');return true;}},...options,env:{GITHUB_RUN_ID:'1',GITHUB_EVENT_NAME:'schedule',...options.env}});
   return fast(()=>options.primary?runOpenWorkerStep(pass):pass())
    .then(result=>result,error=>({error:String(error.message).split('\n')[0],failure:String(error.message)}));
  },
 };
}

// Reads of one transaction that returned a given status.
const reads=(events,method,status)=>events.filter(event=>event===`read:${method}:${status}`).length;
const finalizedReads=events=>events.filter(event=>/^read:.*:FINALIZED$/.test(event));

// The first pass of test 1: register and review ACCEPTED, never FINALIZED, then the window is deferred.
async function acceptedPass(t,options){
 const w=await acceptedWorld(options);t.after(w.cleanup);
 w.script('register',['PENDING','ACCEPTED']);
 w.script('adjudicate',['PENDING','ACCEPTED']);
 const outcome=await w.run();
 return {w,outcome,events:w.since()};
}

test('1. switch on: register and the first review return at ACCEPTED and the pass defers the window',async t=>{
 const {w,outcome,events}=await acceptedPass(t);
 // Catches main() no longer passing acceptAccepted: Studio never finalizes, so a finality
 // wait would end the pass with a timeout instead of the deferred window.
 assert.equal(outcome.error,undefined,outcome.failure);
 assert.equal(outcome.windowDeferred,true);
 assert.equal(outcome.status,'provisional');
 assert.deepEqual(finalizedReads(events),[],'Studio never returned FINALIZED in this pass');
 // Catches reading the record from finalized state while register is not final: `native`
 // knows no record yet, so it is never asked, and the accepted reader is.
 assert.equal(events.some(event=>event.startsWith('native:')),false);
 assert.deepEqual(events.filter(e=>e.startsWith('accepted:get:')),['accepted:get:submitted','accepted:get:provisional']);
 // Order: register is sent and accepted, the record is read from accepted state, then the review.
 const at=event=>events.indexOf(event);
 assert.ok(at('write:register')<at('read:register:ACCEPTED'));
 assert.ok(at('read:register:ACCEPTED')<at('accepted:get:submitted'));
 assert.ok(at('accepted:get:submitted')<at('write:adjudicate'));
 assert.ok(at('write:adjudicate')<at('read:adjudicate:ACCEPTED'));
 assert.ok(at('read:adjudicate:ACCEPTED')<at('accepted:get:provisional'));
 assert.deepEqual(events.filter(event=>event.startsWith('write:')),['write:register','write:adjudicate']);
 const report=w.saved();
 for(const [stage,hash] of [['register',REGISTER],['adjudicate-r0',REVIEW]]){
  const entry=report.transactions[stage];
  assert.equal(entry.hash,hash,stage);
  assert.match(entry.acceptedAt,/^20\d\d-/,stage);
  assert.equal(entry.receipt,undefined,stage);
 }
 assert.equal(report.recordAcceptedOnly,true);
 assert.equal(report.status,'provisional');
 assert.equal(report.record.status,'provisional');
 assert.ok(report.windowDeferredAt);
 assert.equal(report.error,undefined);
 assert.equal(w.index().needsResume,true);
});

test('2. switch off: the same world waits for FINALIZED and never reads accepted state',async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 w.script('register',['PENDING','ACCEPTED','ACCEPTED','FINALIZED']);
 w.script('adjudicate',['PENDING','ACCEPTED','ACCEPTED','FINALIZED']);
 const outcome=await w.run({actOnAccepted:false});
 const events=w.since();
 assert.equal(outcome.error,undefined,outcome.failure);
 assert.equal(outcome.windowDeferred,true);
 // Catches a switch that is ignored (always on): the accepted reader would be used and the
 // stages would return at ACCEPTED without receipts.
 assert.equal(events.some(event=>event.startsWith('accepted:')),false,'nativeAccepted is never called');
 assert.equal(reads(events,'register','FINALIZED'),1);
 assert.equal(reads(events,'adjudicate','FINALIZED')>=1,true);
 const at=event=>events.indexOf(event);
 assert.ok(at('read:register:FINALIZED')<at('native:get:submitted'));
 assert.ok(at('native:get:submitted')<at('write:adjudicate'));
 const report=w.saved();
 for(const stage of ['register','adjudicate-r0']){
  assert.equal(report.transactions[stage].receipt.status,'FINALIZED',stage);
  assert.equal(report.transactions[stage].acceptedAt,undefined,stage);
 }
 assert.equal(Object.hasOwn(report,'recordAcceptedOnly'),false);
 assert.equal(report.status,'provisional');
});

test('3. a resumed pass with the window still open stores both FINALIZED receipts, reads finalized state and defers again',async t=>{
 const {w}=await acceptedPass(t);
 w.script('register',['FINALIZED'],{now:true});
 w.script('adjudicate',['FINALIZED'],{now:true});
 const outcome=await w.run();
 const events=w.since();
 assert.equal(outcome.error,undefined,outcome.failure);
 assert.equal(outcome.windowDeferred,true);
 assert.deepEqual(events.filter(event=>event.startsWith('write:')),[],'no merge and no other write');
 assert.equal(events.some(event=>event.startsWith('accepted:')),false);
 assert.ok(events.includes('native:get:provisional'));
 const report=w.saved();
 for(const stage of ['register','adjudicate-r0'])assert.equal(report.transactions[stage].receipt.status,'FINALIZED',stage);
 assert.equal(Object.hasOwn(report,'recordAcceptedOnly'),false);
 assert.equal(report.status,'provisional');
 assert.equal(report.mergeCommit,undefined);
});

const rotations=[
 ['4c12f3a1927907dc5b7c2f3e2a118f92573a3ccdfa3b9efb8fea01a349547e50','70093dfc64fbd3586dc6f61b60e143eb2f8cde52a6041531ad22af8082c18d90'],
 ['77580ddfcdad10983a0187bbc05913dd7728cb05bf148fc46fa6c280e8c1b08b','dc6cc95455727b481bfeec9c98fd4eda9dd5b797de2e347e6db824aea6cc6e04'],
];

async function rotatedPass(t,[before,after]=rotations[0]){
 const {w}=await acceptedPass(t,{signedPolicy:before});
 w.script('register',['FINALIZED'],{now:true});
 w.script('adjudicate',['FINALIZED'],{now:true});
 w.problem.deployment.priorPolicyHashes=[before];
 w.problem.policy={...w.problem.policy,objective:'Require supported entry points and valid parameters for defect reports.'};
 w.problem.deployment.policyHash=w.problem.policyHash=after;
 return w;
}

for(const rotation of rotations)test('resume registered proof after objective rotation '+rotation[1].slice(0,8),async t=>{
 const w=await rotatedPass(t,rotation);
 const original=structuredClone(w.saved());
 const outcome=await w.run();
 assert.equal(outcome.error,undefined,outcome.failure);
 assert.equal(outcome.status,'provisional');
 assert.equal(outcome.windowDeferred,true);
 assert.deepEqual(w.saved().attestation,original.attestation);
 assert.equal(w.saved().evidenceJSON,original.evidenceJSON);
 assert.equal(w.saved().transactions.register.hash,REGISTER);
 assert.equal(w.saved().transactions['adjudicate-r0'].hash,REVIEW);
 const events=w.since();
 assert.equal(reads(events,'register','FINALIZED'),1);
 assert.ok(events.indexOf('read:register:FINALIZED')<events.indexOf('native:get:provisional'));
 assert.deepEqual(events.filter(e=>e.startsWith('write:')),[]);
});

test('objective rotation preserves the finality gate and credits the same verdict once',async t=>{
 const w=await rotatedPass(t);
 w.tx('adjudicate').deadline=Math.floor(Date.now()/1000)-5;
 const result=await w.run({env:{OPEN_WORKER_SHORT_RECEIPTS:'on'}});
 assert.equal(result.status,'credited',result.failure);
 const events=w.since();
 assert.ok(events.indexOf('read:adjudicate:FINALIZED')>=0);
 assert.ok(events.indexOf('read:adjudicate:FINALIZED')<events.indexOf('merge:decision'));
 assert.deepEqual(events.filter(e=>e.startsWith('write:')),['write:confirm_merge']);
 assert.equal(w.saved().transactions['adjudicate-r0'].hash,REVIEW);
 assert.equal(w.saved().prCreditedPoints,'400');
});

test('a failed registration never resumes on the strength of a historical proof',async t=>{
 const w=await rotatedPass(t);
 w.state.fail.register=true;
 await w.run();
 assert.equal(w.saved().status,'rejected');
 assert.deepEqual(w.since().filter(e=>e.startsWith('write:')),[]);
});

const wave2Rotations=[
 ['92c7cb7f6d4a11a52128ba14e170d1c0bd4e890fd4cc8c449d64ef56602cf675','45d4a2302eabcd74b2006f870648a4b384f046eacd43843e38ade2c5e69e8795',PQ_THEORY_V7_LIBRARIES,'ghcr.io/muncleuscles/open-math-pq-theory-v7@sha256:f6831fe20870b17f374e9cab73a66cb295d28f0c515f34cb009074186186530c'],
 ['70093dfc64fbd3586dc6f61b60e143eb2f8cde52a6041531ad22af8082c18d90','760769f149db5a1595a397dd256ee5618eac861c667f58d0096f9c9695ddb1c7',VERIFIED_ETHEREUM_V7_LIBRARIES,'ghcr.io/muncleuscles/open-math-verified-ethereum-v7@sha256:8a3ef58bbdd89eb43b1ec551c8828f8d1d3a709bc376877ee95ecc275a1b7b0c'],
 ['dc6cc95455727b481bfeec9c98fd4eda9dd5b797de2e347e6db824aea6cc6e04','ce21d03b3a0834b187ef10d12de70951d59b05217d25208f78b828c0ba7f44ea',V7_LIBRARIES,'ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:ad058a60f04bc578a3703cd623e110478786d696c7fe480a7fca23871ae12b52'],
];

for(const [before,after,libraries,image] of wave2Rotations)test('resume registered v7 proof after Wave 2 rotation '+after.slice(0,8),async t=>{
 const {w}=await acceptedPass(t,{signedPolicy:before,v7:true});
 w.script('register',['FINALIZED'],{now:true});
 w.script('adjudicate',['FINALIZED'],{now:true});
 w.problem.deployment.priorPolicyHashes=[before];
 w.problem.policy={...w.problem.policy,libraries,image,objective:'Wave 2 updated libraries and merit objective.'};
 w.problem.deployment.policyHash=w.problem.policyHash=after;
 w.tx('adjudicate').deadline=Math.floor(Date.now()/1000)-5;
 const result=await w.run({env:{OPEN_WORKER_SHORT_RECEIPTS:'on'}});
 assert.equal(result.status,'credited',result.failure);
 assert.deepEqual(w.since().filter(e=>e.startsWith('write:')),['write:confirm_merge']);
});

test('Wave 2 historical settlement rejects an unreviewed pre-rotation image digest',async t=>{
 const [before,after,libraries,image]=wave2Rotations[1];
 const {w}=await acceptedPass(t,{signedPolicy:before,v7:true,v7Image:'ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:'+'f'.repeat(64)});
 w.script('register',['FINALIZED'],{now:true});
 w.script('adjudicate',['FINALIZED'],{now:true});
 w.problem.deployment.priorPolicyHashes=[before];
 w.problem.policy={...w.problem.policy,libraries,image};
 w.problem.deployment.policyHash=w.problem.policyHash=after;
 const outcome=await w.run();
 assert.match(outcome.error,/Isolated production proof verification required/);
 assert.deepEqual(w.since().filter(e=>e.startsWith('write:')),[]);
});

test('a retained historical policy alone cannot resume a proof under unrelated rules',async t=>{
 const w=await rotatedPass(t,[rotations[0][0],hash('8')]);
 const outcome=await w.run();
 assert.match(outcome.error,/Formal verifier result policy mismatch/);
 assert.deepEqual(w.since().filter(e=>e.startsWith('write:')),[]);
});

test('an old preverification cannot start a registration even within grace',async t=>{
 const [before,after]=rotations[0];
 const w=await acceptedWorld({signedPolicy:before});t.after(w.cleanup);
 w.problem.gracePolicy=before;
 w.problem.deployment.priorPolicyHashes=[before];
 w.problem.deployment.policyHash=w.problem.policyHash=after;
 assert.match((await w.run()).error,/Formal verifier result policy mismatch/);
 assert.deepEqual(w.since().filter(e=>e.startsWith('write:')),[]);
});

test('an objective-only rotation cannot use a different native evidence digest',async t=>{
 const w=await rotatedPass(t);
 const native=w.clients.native;
 w.clients.native=async(...args)=>({...await native(...args),digest:hash('0')});
 const outcome=await w.run();
 assert.match(outcome.error,/Native record differs/);
 assert.deepEqual(w.since().filter(e=>e.startsWith('write:')),[]);
});

test('a resumed claim reuses its posted evidence and tracker, and restores a superseded check',async t=>{
 const {w,events}=await acceptedPass(t);
 const marker=w.saved().evidenceCheck;
 assert.deepEqual(marker,{id:41,head:commit('8'),conclusion:'success',externalId:digest(w.saved().attestation.evidence)});
 assert.equal(w.saved().trackingCommentId,999);
 assert.deepEqual(events.filter(e=>['post:evidence','list:tracker'].includes(e)),['list:tracker','post:evidence']);
 w.script('register',['FINALIZED'],{now:true});
 w.script('adjudicate',['FINALIZED'],{now:true});
 assert.equal((await w.run()).windowDeferred,true);
 assert.deepEqual(w.since().filter(e=>['post:evidence','checks:evidence','list:tracker'].includes(e)),['checks:evidence']);
 const [first]=w.state.evidenceRuns;
 w.state.evidenceRuns.push({...first,id:42,conclusion:'failure'});
 assert.equal((await w.run()).windowDeferred,true);
 assert.deepEqual(w.since().filter(e=>['post:evidence','checks:evidence'].includes(e)),['checks:evidence','post:evidence']);
 assert.equal(w.saved().evidenceCheck.id,43);
});

test('4. a stale PR on a resumed pass is released only after register is FINALIZED, from finalized state',async t=>{
 const {w}=await acceptedPass(t);
 // The PR moves to another head while register is still only ACCEPTED in Studio.
 w.state.pr.head={sha:commit('b')};
 w.script('register',['ACCEPTED','ACCEPTED','FINALIZED']);
 const outcome=await w.run();
 const events=w.since();
 assert.match(outcome.error??'',/PR changed/);
 const at=event=>events.indexOf(event);
 const release=events.findIndex(event=>/^write:release_/.test(event));
 assert.notEqual(release,-1,'the stale claim is released');
 assert.deepEqual(events.filter(event=>event.startsWith('write:')),['write:release_unmerged'],'one release and nothing else');
 assert.equal(reads(events,'register','ACCEPTED'),2);
 assert.ok(at('read:register:FINALIZED')<release,'no release before register is FINALIZED');
 // The release decision read the record from finalized state, never from accepted state.
 assert.equal(events.some(event=>event.startsWith('accepted:')),false);
 const decided=events.slice(0,release).filter(event=>event.startsWith('native:'));
 assert.ok(decided.length>=1&&decided.every(event=>event!=='native:get:missing'));
 assert.ok(at(decided.at(-1))>at('read:register:FINALIZED'));
 const report=w.saved();
 assert.equal(report.transactions.register.receipt.status,'FINALIZED');
 assert.equal(Object.hasOwn(report,'recordAcceptedOnly'),false);
 assert.equal(report.record.status,'expired');
});

test('5. a register that finalizes as failed after an accepted pass ends the claim as a registration rejection',async t=>{
 const {w}=await acceptedPass(t);
 w.state.fail.register=true;
 w.script('register',['FINALIZED'],{now:true});
 const outcome=await w.run();
 const events=w.since();
 assert.ok(outcome.error,'the run fails');
 assert.deepEqual(events.filter(event=>event.startsWith('write:')),[]);
 const report=w.saved();
 assert.equal(Object.hasOwn(report,'record'),false);
 assert.equal(Object.hasOwn(report,'recordAcceptedOnly'),false);
 assert.equal(report.status,'rejected');
 assert.equal(report.registrationRejection?.hash,REGISTER);
 assert.equal(report.registrationRejection.reason,REJECTION);
 assert.ok(report.completedAt);
 assert.notEqual(report.blockedConsensus,true);
 assert.equal(w.index().needsResume,false);
 // A further run sends nothing.
 const again=await w.run();
 assert.match(again.error??'',/terminal outcome/);
 assert.deepEqual(w.since().filter(event=>event.startsWith('write:')),[]);
});

test('6. a failure after an accepted register waits once for its FINALIZED receipt and saves the finalized record',async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 w.script('register',['PENDING','ACCEPTED','ACCEPTED','ACCEPTED','FINALIZED']);
 w.state.writeFails.adjudicate=Error('Studio refused the review call');
 const outcome=await w.run();
 const events=w.since();
 assert.match(outcome.error??'',/Studio refused the review call/);
 const review=events.indexOf('write:adjudicate');
 assert.notEqual(review,-1);
 assert.equal(reads(events.slice(0,review),'register','FINALIZED'),0,'register returned at ACCEPTED before the review');
 // One finality wait: the register reads after the failed review are one run of the script,
 // ending at the single FINALIZED read, and register is never read again.
 const after=events.slice(review+1).filter(event=>event.startsWith('read:register:'));
 assert.deepEqual(after,['read:register:ACCEPTED','read:register:ACCEPTED','read:register:FINALIZED']);
 assert.equal(events.slice(review+1).filter(event=>event.startsWith('write:')).length,0,'no release');
 const at=event=>events.indexOf(event,review);
 assert.ok(at('read:register:FINALIZED')<at('native:get:submitted'),'the record is read again from finalized state');
 const report=w.saved();
 assert.equal(report.transactions.register.receipt.status,'FINALIZED');
 assert.equal(report.record.status,'submitted');
 assert.equal(Object.hasOwn(report,'recordAcceptedOnly'),false);
});

// The reads one finality wait makes before it gives up, given its adaptive delays.
function pollsPerBudget(budget=FINALIZED_POLL_BUDGET_MS){
 let waited=0,polls=0;
 for(let poll=0;;poll++){polls++;const left=budget-waited;if(left<=0)return polls;waited+=Math.min(adaptivePollDelay(poll),left);}
}

test('7. a failure after an accepted register whose finality wait times out defers once and keeps the accepted record',async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 w.script('register',['PENDING','ACCEPTED']);
 w.state.writeFails.adjudicate=Error('Studio refused the review call');
 const outcome=await w.run();
 const events=w.since();
 assert.equal(outcome.deferred,true);
 assert.match(w.saved().error,/Studio refused the review call/);
 assert.match(w.saved().error,/Finality timeout.*ACCEPTED/);
 const review=events.indexOf('write:adjudicate');
 const after=events.slice(review+1);
 // One settle: exactly one budget of register reads, all still ACCEPTED, and no second wait.
 // The last poll already bound this nonfinal receipt to the exact registration.
 assert.equal(after.filter(event=>event.startsWith('read:register:')).length,pollsPerBudget());
 assert.equal(reads(after,'register','ACCEPTED'),pollsPerBudget());
 assert.equal(after.some(event=>event.startsWith('write:')),false,'no release is attempted');
 assert.equal(after.some(event=>event.startsWith('native:')),false,'finalized state is not read while register is not final');
 const report=w.saved();
 assert.equal(report.recordAcceptedOnly,true);
 assert.equal(report.transactions.register.receipt,undefined);
 assert.equal(report.record.status,'submitted');
});

for(const actOnAccepted of [false,true])test('a first registration still PENDING at its poll budget defers, accepted switch '+actOnAccepted,async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 w.script('register',['PENDING']);
 assert.equal((await w.run({actOnAccepted})).deferred,true);
 assert.equal(reads(w.since(),'register','PENDING'),pollsPerBudget());
 const since=w.saved().registrationPendingSince;
 assert.ok(since);
 assert.equal(w.index().registrationPendingSince,since);
 assert.equal(w.index().needsResume,true);
 assert.equal(w.saved().transactions.register.hash,REGISTER);
 assert.equal((await w.run({actOnAccepted})).deferred,true);
 assert.equal(reads(w.since(),'register','PENDING'),1);
 assert.equal(w.saved().registrationPendingSince,since);
 w.script('register',['FINALIZED'],{now:true});
 assert.equal((await w.run({actOnAccepted})).windowDeferred,true);
 assert.equal(w.saved().registrationPendingSince,undefined);
 assert.equal(w.saved().transactions.register.receipt.status,'FINALIZED');
 assert.equal(w.state.events.filter(event=>event==='write:register').length,1);
});

test('8. a review that cannot be sent and a register that then finalizes as failed end as a registration rejection',async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 // Accepted first; the appeal's re-execution fails while the failure handler waits for finality.
 w.script('register',['PENDING','ACCEPTED','ACCEPTED','FINALIZED']);
 w.state.fail.register=true;
 w.state.writeFails.adjudicate=Error('Studio refused the review call');
 const outcome=await w.run();
 const events=w.since();
 assert.match(outcome.error??'',/Studio refused the review call/);
 const review=events.indexOf('write:adjudicate');
 assert.equal(reads(events.slice(0,review),'register','FINALIZED'),0,'register returned at ACCEPTED before the review');
 assert.deepEqual(events.filter(event=>event.startsWith('write:')),['write:register','write:adjudicate'],'no release');
 // The failed registration decides the outcome, not the review call that failed first.
 const report=w.saved();
 assert.equal(report.status,'rejected');
 assert.equal(report.registrationRejection?.hash,REGISTER);
 assert.equal(report.registrationRejection.reason,REJECTION);
 assert.ok(report.completedAt);
 assert.notEqual(report.blockedConsensus,true);
 assert.equal(Object.hasOwn(report,'record'),false);
 assert.equal(Object.hasOwn(report,'recordAcceptedOnly'),false);
 assert.equal(w.index().needsResume,false);
});

test('9. a failed pass whose record is still accepted-only does not start the stale-claim recovery',async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 w.script('register',['PENDING','ACCEPTED']);
 // The pull request moves to another head at the moment the review call fails.
 Object.defineProperty(w.state.writeFails,'adjudicate',{get(){w.state.pr.head={sha:commit('b')};return Error('Studio refused the review call');}});
 const outcome=await w.run();
 const events=w.since();
 assert.equal(outcome.deferred,true);
 assert.match(w.saved().error,/Studio refused the review call/);
 const after=events.slice(events.indexOf('write:adjudicate')+1);
 // One finality wait. The recovery would wait for the same finality again.
 assert.equal(after.filter(event=>event.startsWith('read:register:')).length,pollsPerBudget());
 assert.equal(after.some(event=>event.startsWith('write:')),false,'no release on a registration that is not final');
 assert.equal(after.some(event=>event.startsWith('native:')),false);
 assert.equal(w.saved().recordAcceptedOnly,true);
});

// Replay from a restart after the registration hash was saved. Only the worker
// acting at ACCEPTED could also have checkpointed the provisional record.
for(const scenario of ['appeal succeeds','finalized undetermined','canceled registration']){
 test('accepted and final-only workers resume the same registration when '+scenario,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-12T12:00:00Z')});
  const reports=[];
  for(const on of [false,true]){
   const w=await acceptedWorld();t.after(w.cleanup);
   w.resumeAcceptedRegistration(on);
   const options={actOnAccepted:on};
   if(scenario==='appeal succeeds'){
    w.script('register',['UNDETERMINED'],{now:true});
    assert.equal((await w.run(options)).deferred,true);
    assert.match(w.saved().error,/Transaction UNDETERMINED/);
    assert.equal(Boolean(w.saved().record),on);
    assert.equal(w.saved().blockedConsensus,false);
    assert.equal(w.index().needsResume,true);
    w.script('register',['APPEAL_COMMITTING','FINALIZED']);
    assert.equal((await w.run(options)).deferred,true);
    assert.equal((await w.run(options)).windowDeferred,true);
    assert.equal(w.saved().record.status,'provisional');
   }else{
    if(scenario==='finalized undetermined'){
     w.state.alterReceipt=(live,tx)=>tx.method==='register'?{...live,result:2,result_name:'MAJORITY_DISAGREE',
      lifecycle:{state:'finalized',outcome:'undetermined'}}:live;
     w.script('register',['FINALIZED'],{now:true});
    }else w.script('register',['CANCELED'],{now:true});
    assert.match((await w.run(options)).error,/Transaction (UNDETERMINED|CANCELED)/);
    assert.equal(w.saved().record,undefined);
    assert.equal(w.saved().blockedConsensus,true);assert.equal(w.index().needsResume,false);
    assert.equal(w.saved().status,'registration-pending');assert.equal(w.saved().completedAt,undefined);
    assert.equal((await w.run(options)).error,'Fenced claim on a current PR awaits its wallet retry');
    const before=w.state.events.length;
    assert.match((await w.run({...options,env:w.dispatch})).error,/Transaction (UNDETERMINED|CANCELED)/);
    assert.ok(w.state.events.slice(before).some(event=>event.startsWith('read:register:')));
    assert.deepEqual(w.state.events.filter(event=>event.startsWith('write:')),[]);
   }
   assert.equal(w.saved().transactions.register.hash,REGISTER);
   assert.equal(w.state.events.includes('write:register'),false);
   const final=structuredClone(w.saved());delete final.transactions.register.acceptedAt;
   delete final.timings.register.acceptedMs;
   reports.push(final);
  }
  assert.deepEqual(reports[1],reports[0]);
 });
}

test('11. a pass woken while the window is open and nothing is final yet defers again without waiting',async t=>{
 const {w}=await acceptedPass(t);
 const outcome=await w.run();
 const events=w.since();
 assert.equal(outcome.error,undefined,outcome.failure);
 assert.equal(outcome.windowDeferred,true);
 assert.deepEqual(events.filter(event=>event.startsWith('write:')),[]);
 // One read of each transaction, both still ACCEPTED: no finality wait under the lock.
 assert.deepEqual(events.filter(event=>event.startsWith('read:')),['read:register:ACCEPTED','read:adjudicate:ACCEPTED']);
 assert.equal(events.some(event=>event.startsWith('native:')),false);
 const report=w.saved();
 assert.equal(report.recordAcceptedOnly,true);
 assert.equal(report.status,'provisional');
 for(const stage of ['register','adjudicate-r0'])assert.equal(report.transactions[stage].receipt,undefined,stage);
});

test('12. a review that finalizes as failed after acceptance is not credited and the record is read from finalized state',async t=>{
 const {w}=await acceptedPass(t);
 w.state.fail.adjudicate=true;
 w.script('register',['FINALIZED'],{now:true});
 w.script('adjudicate',['FINALIZED'],{now:true});
 const outcome=await w.run();
 const events=w.since();
 assert.match(outcome.error??'',/Finalized execution failed/);
 assert.deepEqual(events.filter(event=>event.startsWith('write:')),[],'no merge, no release, no second review in this pass');
 assert.equal(events.some(event=>event.startsWith('accepted:')),false);
 assert.ok(events.includes('native:get:submitted'),'finalized state has no review');
 const report=w.saved();
 assert.equal(report.transactions.register.receipt.status,'FINALIZED');
 assert.equal(report.transactions['adjudicate-r0'].receipt,undefined);
 assert.equal(report.record.status,'submitted');
 assert.equal(report.record.verdict,null,'the accepted verdict is no longer published');
 assert.equal(Object.hasOwn(report,'recordAcceptedOnly'),false);
 assert.equal(report.mergeCommit,undefined);
});

test('13. the merge pass after the deadline finalizes both stages and reads finalized state before the merge decision',async t=>{
 const {w}=await acceptedPass(t);
 w.tx('adjudicate').deadline=Math.floor(Date.now()/1000)-5;
 w.script('register',['ACCEPTED','FINALIZED']);
 w.script('adjudicate',['ACCEPTED','FINALIZED']);
 const outcome=await w.run();
 const events=w.since();
 assert.equal(outcome.status,'credited',outcome.failure);
 const merge=events.indexOf('merge:decision');
 assert.notEqual(merge,-1,'the pass reached the merge');
 const before=events.slice(0,merge);
 assert.deepEqual(before.filter(event=>event.startsWith('write:')),[]);
 for(const method of ['register','adjudicate'])assert.equal(reads(before,method,'FINALIZED')>=1,true,method+' is FINALIZED before the merge');
 // The last record read before the merge is from finalized state, after both receipts.
 const lastRead=before.findLast(event=>/^(native|accepted):/.test(event));
 assert.equal(lastRead,'native:get:provisional');
 assert.ok(before.lastIndexOf(lastRead)>before.indexOf('read:adjudicate:FINALIZED'));
 const report=w.saved();
 for(const stage of ['register','adjudicate-r0'])assert.equal(report.transactions[stage].receipt.status,'FINALIZED',stage);
 assert.equal(Object.hasOwn(report,'recordAcceptedOnly'),false);
 assert.equal(report.transactions.merge.hash,HASHES.confirm_merge);
});

test('a busy finalized merge read holds the claim and resumes without another judgment',async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 assert.equal((await w.run()).windowDeferred,true);
 w.tx('adjudicate').deadline=Math.floor(Date.now()/1000)-5;
 const reader=w.clients.reader;
 let busy=true;
 w.clients.reader=withStudioBatchPacing({...reader,request:assert.fail,writeContract:assert.fail,
  readContract(args){
   if(busy&&args.functionName==='get')throw Error('Server busy: all 8 execution slots occupied');
   return reader.readContract(args);
  }},{intervalMs:0});
 assert.equal((await w.run()).error,'Studio read temporarily unavailable');
 assert.equal(w.saved().temporaryFailure,true);
 assert.equal(w.saved().transactions.merge,undefined);
 assert.equal(w.saved().transactions['adjudicate-r0'].hash,REVIEW);
 assert.deepEqual(w.since().filter(e=>e.startsWith('write:')),[]);
 busy=false;
 const result=await w.run();
 assert.equal(result.status,'credited',result.failure);
 assert.deepEqual(w.since().filter(e=>e.startsWith('write:')),['write:confirm_merge']);
});

const studioReads=events=>events.filter(event=>/^(read|rpc|native|accepted|decision):/.test(event));
const receiptOptions=value=>({env:{OPEN_WORKER_SHORT_RECEIPTS:value}});

function assertStage(entry,hash,short){
 assert.equal(entry.hash,hash);
 assert.equal(entry.receipt.hash,hash);
 if(short){
  assert.equal(entry.receipt.form,'short-v1');
  assert.equal(entry.receipt.data,undefined);
  assert.equal(entry.receipt.consensus_data,undefined);
 }else{
  assert.equal(entry.receipt.form,undefined);
  assert.ok(entry.receipt.data.calldata.raw.length);
  assert.ok(entry.receipt.consensus_data.leader_receipt.length);
 }
}

for(const scenario of ['credit','accepted credit','registration rejection','failed consensus','release']){
 test('short and full reports produce identical Studio reads and outcomes for '+scenario,async t=>{
  const traces=[];
  for(const short of [false,true]){
   const w=await acceptedWorld();t.after(w.cleanup);
   const options=receiptOptions(short?' ON ':'off'),accepted=scenario!=='credit';
   const status=accepted?'ACCEPTED':'FINALIZED';
   w.script('register',[status]);w.script('adjudicate',[status]);
   const start=await w.run({...options,actOnAccepted:accepted});
   assert.equal(start.windowDeferred,true,start.failure);
   const startReads=studioReads(w.since());
   for(const [stage,hash] of [['register',REGISTER],['adjudicate-r0',REVIEW]]){
    const entry=w.saved().transactions[stage];
    if(accepted){
     assert.equal(entry.hash,hash);assert.ok(entry.acceptedAt);assert.equal(entry.receipt,undefined);
    }else assertStage(entry,hash,short);
   }
   w.tx('adjudicate').deadline=Math.floor(Date.now()/1000)-5;
   w.script('register',['FINALIZED'],{now:true});
   w.script('adjudicate',[scenario==='failed consensus'?'CANCELED':'FINALIZED'],{now:true});
   if(scenario==='registration rejection')w.state.fail.register=true;
   if(scenario==='release')w.state.pr.head={sha:commit('b')};
   const end=await w.run({...options,actOnAccepted:accepted}),report=w.saved();
   const endReads=studioReads(w.since());
   if(scenario==='credit'||scenario==='accepted credit'){
    assert.equal(end.status,'credited',end.failure);
    assert.equal(report.prCreditedPoints,'400');
    assertStage(report.transactions.merge,HASHES.confirm_merge,short);
    assertStage(report.transactions['adjudicate-r0'],REVIEW,short);
   }else if(scenario==='registration rejection'){
    assert.equal(report.status,'rejected',end.failure);
    assert.deepEqual(report.registrationRejection,{hash:REGISTER,reason:REJECTION});
    assert.equal(report.transactions.register.failedReceipt.method,'register');
    assert.equal(report.transactions.register.receipt,undefined);
   }else if(scenario==='failed consensus'){
    assert.match(end.error,/CANCELED/);
    assert.equal(report.blockedConsensus,true);
    assert.equal(report.transactions.merge,undefined);
    assert.equal(report.transactions['adjudicate-r0'].hash,REVIEW);
   }else{
    assert.match(end.error,/PR changed/);
    assert.equal(report.record.status,'expired');
    assertStage(report.transactions.expire,RELEASE,short);
   }
   if(scenario!=='registration rejection')assertStage(report.transactions.register,REGISTER,short);
   traces.push({startReads,endReads,outcome:[report.status,report.record?.status,report.prCreditedPoints,report.registrationRejection]});
  }
  assert.deepEqual(traces[1],traces[0]);
  t.diagnostic(`Studio reads in both modes: ${traces[0].startReads.length} on start, ${traces[0].endReads.length} on resume`);
 });
}

test('the merge pass preserves old full stages and stores only a short confirmation after enabling the switch',async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 assert.equal((await w.run(receiptOptions('no'))).windowDeferred,true);
 const old=JSON.stringify(w.saved().transactions);
 w.tx('adjudicate').deadline=Math.floor(Date.now()/1000)-5;
 const result=await w.run(receiptOptions('1'));
 assert.equal(result.status,'credited',result.failure);
 const {merge,...prior}=w.saved().transactions;
 assert.equal(JSON.stringify(prior),old);
 assertStage(merge,HASHES.confirm_merge,true);
});

test('tampering with a stored outcome cannot decide a merge or excuse a bad live receipt',async t=>{
 for(const change of ['cache only','method','args','execution','sender']){
  const w=await acceptedWorld();t.after(w.cleanup);
  const options=receiptOptions('true');
  assert.equal((await w.run(options)).windowDeferred,true);
  const entry=w.saved().transactions['adjudicate-r0'];
  assertStage(entry,REVIEW,true);
  if(change==='cache only')Object.assign(entry.receipt,{hash:REGISTER,status:'CANCELED',execution_result:'ERROR'});
  else if(change==='execution')w.state.fail.adjudicate=true;
  else w.state.alterReceipt=(live,tx)=>{
   if(tx.method!=='adjudicate')return live;
   if(change==='sender')live.from_address=address('b');
   if(change==='method'||change==='args')live.data.calldata.raw=[...abi.calldata.encode({
    method:change==='method'?'finalize':tx.method,args:change==='args'?['other']:tx.args})];
   return live;
  };
  w.tx('adjudicate').deadline=Math.floor(Date.now()/1000)-5;
  const outcome=await w.run(options),report=w.saved();
  assert.ok(w.since().includes('read:adjudicate:FINALIZED'));
  if(change==='cache only'){
   assert.equal(outcome.status,'credited',outcome.failure);
   assert.equal(report.transactions['adjudicate-r0'].receipt.execution_result,'SUCCESS');
  }else{
   assert.match(outcome.error,/Wrong contract method|unexpected sender|Finalized execution failed/);
   if(change==='execution')assert.equal(report.transactions['adjudicate-r0'].failedReceipt.hash,REVIEW);
   assert.equal(report.transactions.merge,undefined,change);
   assert.equal(report.prCreditedPoints,undefined,change);
  }
 }
});

test('a credited report containing 60 KB of registered evidence stays below 150 KB',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-12T12:00:00Z')});
 const w=await acceptedWorld({large:true});t.after(w.cleanup);
 const options=receiptOptions('on');
 assert.equal((await w.run(options)).windowDeferred,true);
 w.tx('adjudicate').deadline=Math.floor(Date.now()/1000)-5;
 const result=await w.run(options);
 assert.equal(result.status,'credited',result.failure);
 const report=w.saved(),evidence=Buffer.byteLength(report.evidenceJSON),bytes=Buffer.byteLength(JSON.stringify(report)+'\n');
 t.diagnostic(JSON.stringify({evidence,bytes}));
 assert.ok(evidence>=60_000&&evidence<=65_536,String(evidence));
 assert.ok(bytes<150_000,String(bytes));
});

async function mergeWorld(t){
 const {w}=await acceptedPass(t);
 w.tx('adjudicate').deadline=Math.floor(Date.now()/1000)-5;
 w.script('register',['FINALIZED']);
 w.script('adjudicate',['FINALIZED']);
 return w;
}

for(const stop of ['intent save','commit save conflict','commit save failure','crash after merge','final check save']){
 test('merge recovery from the remote report after '+stop,async t=>{
  if(process.env.TEST_MERGE_REMOTE){
   const w=await acceptedWorld();t.after(w.cleanup);
   w.restore(deserialize(fs.readFileSync(0)));
   w.github.merge=async()=>assert.fail('the PR already merged');
   const outcome=await w.run();
   assert.equal(outcome.status,'credited',outcome.failure);
   assert.equal(w.saved().mergeCommit,w.state.pr.merge_commit_sha);
   assert.equal(w.state.events.filter(e=>e==='write:confirm_merge').length,1);
   return;
  }
  const w=await mergeWorld(t);
  const request=w.github.request,merge=w.github.merge;
  let interrupt=true,merges=0;
  w.github.request=async(url,options)=>{
   if(interrupt&&options?.method==='PUT'&&url.startsWith('/contents/reports/')){
    const next=JSON.parse(Buffer.from(options.body.content,'base64'));
    if(stop==='commit save conflict'&&next.mergeCommit)throw new EvidenceChangedElsewhere();
    if(stop==='commit save failure'&&next.mergeCommit||stop==='intent save'&&next.mergeIntent||
      stop==='final check save'&&next.finalizedCheck)throw Error(stop);
   }
   return request(url,options);
  };
  w.github.merge=async(...args)=>{
   merges++;
   assert.equal(w.saved().mergeIntent?.head,w.state.pr.head.sha,'intent must be durable before the GitHub merge');
   assert.equal(w.saved().mergeIntent.base,w.state.pr.base.sha);
   assert.ok(Number.isFinite(Date.parse(w.saved().mergeIntent.at)));
   const result=await merge(...args);
   if(interrupt&&stop==='crash after merge')throw new EvidenceChangedElsewhere();
   return result;
  };
  const failed=await w.run();
  assert.ok(failed.error);
  assert.equal(merges,['intent save','final check save'].includes(stop)?0:1);
  assert.equal(w.saved().mergeCommit,undefined);
  assert.equal(w.state.events.includes('write:confirm_merge'),false);
  if(merges===1){
   // Only the fake remote evidence, GitHub PR and Studio transactions survive the worker.
   execFileSync(process.execPath,['--test','--experimental-test-isolation=none','--test-name-pattern=^merge recovery from the remote report after '+stop+'$',
    fileURLToPath(import.meta.url)],{env:{...process.env,NODE_TEST_CONTEXT:'',TEST_MERGE_REMOTE:'1'},input:serialize(w.snapshot())});
   return;
  }
  interrupt=false;
  const outcome=await w.run();
  assert.equal(outcome.status,'credited',outcome.failure);
  assert.equal(w.saved().mergeCommit,w.state.pr.merge_commit_sha);
  assert.equal(merges,1);
  assert.equal(w.state.events.filter(e=>e==='write:confirm_merge').length,1);
 });
}

for(const proof of ['no intent','different head','different base','wrong parents','off branch','open PR']){
 test('saved merge intent recovery checks '+proof,async t=>{
  const w=await mergeWorld(t),report=w.saved();
  if(proof!=='no intent')report.mergeIntent={head:proof==='different head'?commit('e'):report.head,
   base:proof==='different base'?commit('e'):report.base,at:new Date().toISOString()};
  if(proof!=='open PR')Object.assign(w.state.pr,{merged:true,state:'closed',merge_commit_sha:commit('5')});
  if(proof==='wrong parents')w.github.commit=async sha=>({sha,parents:[],tree:{sha:commit('6')}});
  if(proof==='off branch')w.github.canonicalMerge=async()=>false;
  const outcome=await w.run();
  if(proof==='open PR')assert.equal(outcome.status,'credited',outcome.failure);
  else{
   assert.equal(outcome.deferred,true);
   assert.equal(w.saved().blockedConsensus,true);assert.equal(w.index().needsResume,false);
   assert.match(w.saved().error,/PR merged before|approved base and head|canonical branch/);
   assert.equal(w.state.events.includes('write:confirm_merge'),false);
  }
 });
}

for(const on of [false,true])for(const final of ['success','undetermined']){
 test(`lost register hash recovers UNDETERMINED then finalized ${final}, accepted switch ${on}`,async t=>{
  const w=await acceptedWorld();t.after(w.cleanup);
  w.resumeAcceptedRegistration(false);
  delete w.saved().transactions.register.hash;
  // Lose the hash save after the verifier has already signed.
  const call=w.tx('register'),bytes=Buffer.from(abi.calldata.encode({method:'register',args:call.args}));
  w.saved().transactions.register.intent={address:w.saved().contract.toLowerCase(),sender:call.from.toLowerCase(),
   method:'register',argsSha256:createHash('sha256').update(abi.calldata.encode(call.args)).digest('hex'),independent:false};
  w.clients.verifier.readOperatorHistory=async()=>[{hash:REGISTER,type:2,from_address:call.from,
   to_address:w.saved().contract,data:{calldata:bytes.toString('base64')}}];
  w.script('register',['UNDETERMINED'],{now:true});
  const options={actOnAccepted:on};
  assert.equal((await w.run(options)).deferred,true);
  assert.equal(w.saved().blockedConsensus,false);
  assert.equal(w.saved().transactions.register.hash,REGISTER);
  assert.equal(w.saved().transactions.register.receipt,undefined);
  assert.ok(w.saved().registrationPendingSince);
  assert.equal(reads(w.since(),'register','UNDETERMINED'),1);
  w.script('register',['FINALIZED'],{now:true});
  if(final==='undetermined')w.state.alterReceipt=live=>({...live,result:2,result_name:'MAJORITY_DISAGREE',
   lifecycle:{state:'finalized',outcome:'undetermined'}});
  const outcome=await w.run(options);
  if(final==='success'){
   assert.equal(outcome.windowDeferred,true,outcome.failure);
   assert.equal(w.saved().transactions.register.receipt.hash,REGISTER);
  }else{
   assert.match(outcome.error,/Transaction UNDETERMINED/);
   assert.equal(w.saved().blockedConsensus,true);
   assert.equal(w.index().needsResume,false);
  }
  assert.equal(w.saved().registrationPendingSince,undefined);
  assert.equal(w.state.events.includes('write:register'),false);
 });
}

test('registration wait age fences the claim and dispatch verifies its saved hash after finality',async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-12T12:00:00Z')});
 w.resumeAcceptedRegistration(true);
 w.script('register',['UNDETERMINED'],{now:true});
 assert.equal((await w.run()).deferred,true);
 assert.equal(await w.run({primary:true}),0,'a deferred primary step lets the workflow drain');
 const since=w.saved().registrationPendingSince;
 assert.equal(REGISTRATION_WAIT_MS,150*60_000);
 t.mock.timers.tick(REGISTRATION_WAIT_MS-1);
 assert.equal((await w.run()).deferred,true);
 assert.equal(w.saved().registrationPendingSince,since);
 assert.equal(w.saved().blockedConsensus,false);
 t.mock.timers.tick(1);
 assert.equal((await w.run()).deferred,true);
 assert.equal(w.saved().registrationPendingSince,since);
 assert.equal(w.saved().blockedConsensus,true);
 assert.equal(w.index().needsResume,false);
 assert.equal(w.saved().transactions.register.hash,REGISTER);
 assert.equal(w.saved().completedAt,undefined);
 assert.match((await w.run()).error,/Inspect the saved hash/);
 w.script('register',['FINALIZED'],{now:true});
 assert.equal((await w.run({env:w.dispatch})).windowDeferred,true);
 assert.equal(w.saved().operatorStop,undefined);
});

test('only the exact historical nonfinal register fence reopens automatically',async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 w.resumeAcceptedRegistration(false);
 const report=w.saved();
 report.blockedConsensus=true;report.status='registration-pending';
 report.error=`Matching Studio transaction ${REGISTER} has not finalized (LEADER_TIMEOUT)`;
 assert.equal(legacyRegistrationFence(report),true);
 for(const altered of [{completedAt:CREATED},{error:report.error+' (other failure)'},{error:report.error.replace(REGISTER,REVIEW)},
  {transactions:{register:{hash:REGISTER,failedReceipt:{hash:REGISTER}}}},{transactions:{register:{hash:REGISTER,receipt:{hash:REGISTER}}}}])
  assert.equal(legacyRegistrationFence({...report,...altered}),false);
 w.script('register',['FINALIZED'],{now:true});
 assert.equal((await w.run()).windowDeferred,true);
 assert.equal(w.saved().blockedConsensus,undefined);
});

test('unidentified consumed register nonce fences only the claim until a dispatch recovers its hash',async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 const verifier=w.clients.verifier;
 verifier.writeContractWithIntent=async(call,sign)=>{
  await sign({nonce:5,signedAt:new Date().toISOString()});
  return verifier.writeContract(call);
 };
 verifier.getTransactionCount=async()=>6;
 const request=w.github.request;
 w.github.request=async(url,options)=>{
  if(options?.method==='PUT'&&url.startsWith('/contents/reports/')&&JSON.parse(Buffer.from(options.body.content,'base64')).transactions.register?.hash)
   throw new EvidenceChangedElsewhere();
  return request(url,options);
 };
 assert.match((await w.run()).error,/Evidence changed/);
 w.github.request=request;
 assert.equal(w.saved().transactions.register.nonce,5);
 assert.equal((await w.run()).deferred,true);
 assert.match(w.saved().error,/nonce 5, stage register/);
 assert.equal(w.saved().blockedConsensus,true);assert.equal(w.index().needsResume,false);
 assert.equal(w.saved().completedAt,undefined);
 assert.ok(w.saved().transactions.register.intent);
 assert.match((await w.run()).error,/Check Studio history/);
 const tx=w.tx('register');
 verifier.readOperatorHistory=async()=>[{hash:REGISTER,type:2,from_address:tx.from,to_address:w.saved().contract,
  data:{calldata:Buffer.from(abi.calldata.encode({method:'register',args:tx.args})).toString('base64')}}];
 assert.equal((await w.run({env:w.dispatch})).windowDeferred,true);
 assert.equal(w.saved().transactions.register.receipt.hash,REGISTER);
 assert.equal(w.saved().operatorStop,undefined);
 assert.equal(w.state.events.filter(e=>e==='write:register').length,1);
});

test('a warm scan sends the same requests through the real executor as a cold scan',async t=>{
 async function run(readAhead){
  const w=await acceptedWorld();t.after(w.cleanup);
  const githubEvents=[],logs=[];
  const jobGitHub={...w.github};
  for(const [name,fn] of Object.entries(jobGitHub))if(typeof fn==='function')jobGitHub[name]=(...args)=>{
   githubEvents.push(name==='request'?`${args[1]?.method??'GET'} ${args[0]}`:name);
   return fn(...args);
  };
  const intake={contract:address('7'),has:async()=>{w.state.events.push('rpc:wallet_request');return true;}};
  const execute=drainClaimExecutor({github:jobGitHub},async options=>{
   // Even an unused PR or client hint crossing this boundary widens the executor API.
   assert.deepEqual(Object.keys(options).sort(),['commentId','expectPreverifyRejection','github','intake','retryHash']);
   assert.equal(options.github,jobGitHub);
   const result=await w.run(options);
   assert.equal(result.error,undefined,result.failure);
   return result;
  });
  const seed={commentId:1,id:'first',claim:{pr:1}};
  const scanGitHub={pr:async()=>w.state.pr,request:async()=>w.state.pr};
  w.script('register',['ACCEPTED']);w.script('adjudicate',['ACCEPTED']);
  const result=await drainOpenClaimPipeline({readAhead,maxClaims:2,strictBranch:async()=>false,github:scanGitHub,
   problem:w.problem,readEvidence:async()=>null,intake,
   selectClaim:async({excludeCommentIds,github})=>{
    if(!excludeCommentIds.has(1))return seed;
    if(excludeCommentIds.has(COMMENT))return null;
    await github.pr(PR);
    return w.candidate;
   },
   planBuild:async()=>({needs_lean:false}),claimKeys:async()=>({known:false}),
   executeClaim:call=>call.commentId===1?new Promise(resolve=>setImmediate(resolve)):execute(call),
   log:{log:s=>logs.push(s),warn:s=>logs.push(s)}});
  assert.equal(result.outcomes.at(-1).status,'window-open',JSON.stringify(result.outcomes));
  assert.equal(logs.includes('Pipeline: used read-ahead.'),readAhead);
  assert.ok(githubEvents.includes('pr')&&githubEvents.includes('bindAuthor')&&githubEvents.includes('GET /issues/comments/'+COMMENT));
  return {github:githubEvents,studio:w.since()};
 }
 assert.deepEqual(await run(true),await run(false));
});

for(const change of ['deleted comment','moved head'])test('the real executor sends no Studio transaction for a '+change+' after selection',async t=>{
 const w=await acceptedWorld();t.after(w.cleanup);
 const github={...w.github};
 if(change==='deleted comment'){
  github.request=(path,options)=>{
   if(path==='/issues/comments/'+COMMENT)throw Error('GitHub 404');
   return w.github.request(path,options);
  };
 }else w.state.pr.head.sha=commit('b');
 await w.run({github});
 assert.deepEqual(w.state.txs,[]);
});

const creditOptions=value=>({env:{OPEN_WORKER_CREDIT_AFTER_FINALITY:value}});
// A worker without this change must finish a report this one left pending. To replay a
// real older revision, set OPEN_WORKER_REPLAY_REV to a commit in the local repository
// (the parent of this change). Without it only this code with the switch off is run.
const REPLAY_REV=/^[0-9a-f]{7,40}$/.test(process.env.OPEN_WORKER_REPLAY_REV??'')?process.env.OPEN_WORKER_REPLAY_REV:null;
let previous;
async function previousWorker(){
 if(!REPLAY_REV)return null;
 if(!previous){
  // Extract the old dependency graph as well as its entry point. Packages resolve
  // from this worktree's node_modules, so replay needs no install or network.
  const root=path.resolve('.data/worker-replay/'+REPLAY_REV);
  fs.mkdirSync(root,{recursive:true});
  const archive=execFileSync('git',['archive',REPLAY_REV,'github','src','scripts','lean/full_lean/legacy_adapters.json'],{maxBuffer:16*1024*1024});
  execFileSync('tar',['-xf','-','-C',root],{input:archive});
  previous=(await import(pathToFileURL(path.join(root,'github/open-worker.mjs')))).executeOpenClaim;
 }
 return previous;
}

// Capture the GitHub request arguments, including the actual base64 report PUT
// bodies. The Studio fake records its own requests in the same trace.
async function creditMergeWorld(t,worker=executeOpenClaim,options={}){
 const w=await acceptedWorld();t.after(w.cleanup);
 const calls=[],bodies=[],checks=[],saves=[];
 const github={...w.github};
 for(const [name,fn] of Object.entries(github))if(typeof fn==='function')github[name]=(...args)=>{
  calls.push([name,...structuredClone(args)]);
  w.state.events.push('github:'+name);
  if(name==='request'){
   const [route,request]=args;
   if(request?.method==='PUT'){
    const bytes=Buffer.from(request.body.content,'base64');
    saves.push([route,bytes]);
    if(w.state.beforePut)w.state.beforePut(route,JSON.parse(bytes));
   }
   if(request?.body?.body)bodies.push(request.body.body);
   if(route==='/check-runs')checks.push(request.body);
  }
  return fn(...args);
 };
 const run=(opts=options,which=worker)=>w.run({...opts,github},which);
 w.script('register',['ACCEPTED']);w.script('adjudicate',['ACCEPTED']);
 const start=await run();
 assert.equal(start.windowDeferred,true,start.failure??'expected an open challenge window');
 w.tx('adjudicate').deadline=Math.floor(Date.now()/1000)-5;
 w.script('register',['FINALIZED'],{now:true});
 w.script('adjudicate',['FINALIZED'],{now:true});
 w.script('confirm_merge',['ACCEPTED','FINALIZED']);
 return {...w,run,calls,bodies,checks,saves};
}

function assertUncredited(w){
 const report=w.saved(),entry=w.index();
 assert.equal(report.status,'provisional');
 assert.equal(report.record.status,'provisional');
 assert.equal(report.outcome,undefined);
 for(const key of ['prCreditedPoints','walletTotalPoints','points','completedAt','impact','supersededNotified'])assert.equal(report[key],undefined,key);
 assert.equal(entry.status,'provisional');assert.equal(entry.points,'0');
 assert.ok(w.bodies.every(body=>!body.includes('Merged & credited')));
 assert.ok(w.checks.every(check=>!/credited/i.test(check.output.title+' '+check.output.summary)));
 assert.ok(!w.state.events.some(event=>event.endsWith(':get_impact')||event.endsWith(':get_points')));
 assert.ok(!w.calls.some(([name,route])=>name==='request'&&route.startsWith('/pulls?')));
 // No intermediate upload may leak credit and then undo it before the pass ends.
 for(const [route,bytes] of w.saves){
  const put=JSON.parse(bytes);
  if(route.includes('/reports/')){
   assert.notEqual(put.status,'credited');assert.notEqual(put.record?.status,'credited');
   assert.notEqual(put.outcome?.status,'credited');assert.equal(put.prCreditedPoints,undefined);
  }else if(route.endsWith('/index.json'))assert.ok(put.entries.every(e=>e.status!=='credited'&&(!e.points||e.points==='0')));
 }
}

function publication(w){
 const report=structuredClone(w.saved());
 delete report.timings.merge;
 delete report.transactions.merge.acceptedAt;
 // GitHub assigns a fresh check id when a restarted pass verifies the merge.
 if(report.finalizedCheck)delete report.finalizedCheck.id;
 return {report,entry:w.index(),comments:w.bodies.filter((body,i)=>body!==w.bodies[i-1])};
}

test('credit switch off preserves all requests and uploaded bytes of the previous start and merge',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-12T12:00:00Z')});
 const old=await previousWorker(),traces=[];
 for(const [worker,options] of [[old??executeOpenClaim,{}],[executeOpenClaim,{}],[executeOpenClaim,creditOptions('off')]]){
  const w=await creditMergeWorld(t,worker,options);
  const end=await w.run();assert.equal(end.status,'credited',end.failure??'expected the worker to finish the credit');
  assert.equal(w.saved().transactions.merge.receipt.status,'FINALIZED');
  traces.push({requests:w.calls,order:w.state.events,saves:w.saves});
 }
 assert.deepEqual(traces[1],traces[0]);assert.deepEqual(traces[2],traces[0]);
});

test('credit pending publishes only after the saved merge hash verifies at finality',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-12T12:00:00Z')});
 const off=await creditMergeWorld(t);
 assert.equal((await off.run()).status,'credited');
 const w=await creditMergeWorld(t,executeOpenClaim,creditOptions(' ON '));
 assert.equal((await w.run()).status,'credit-pending');
 const report=w.saved();
 assert.equal(report.mergeCommit,w.state.pr.merge_commit_sha);
 assert.equal(report.transactions.merge.hash,HASHES.confirm_merge);
 assert.equal(report.transactions.merge.receipt,undefined);
 assert.ok(report.transactions.merge.acceptedAt);
 assertUncredited(w);
 assert.equal(w.index().creditDueAt,Date.parse(report.transactions.merge.acceptedAt)+31_500);
assert.equal(w.index().needsResume,true);
 const next={transactions:{}};
 await noteOpenInFlightAtAdjudication({report:next,record:{round:0},deployment:w.problem.deployment,id:'next',
  readIndex:async()=>({entries:[w.index()]})});
 assert.deepEqual(next.inFlightAtAdjudication['adjudicate-r0'].ids,[w.id]);
 // Finality landed before the next job's first read of the record.
 w.script('confirm_merge',['FINALIZED'],{now:true});
 const outcome=await w.run();
 assert.equal(outcome.status,'credited',outcome.failure??'unexpected worker outcome');
 assert.equal(w.state.txs.filter(t=>t.method==='confirm_merge').length,1);
 assert.equal(w.saved().transactions.merge.receipt.status,'FINALIZED');
 assert.deepEqual(publication(w),publication(off));
});

for(const verdict of ['failed','undetermined'])test('credit pending clears after finalized '+verdict,async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-12T12:00:00Z')});
 const results=[];
 for(const on of [false,true]){
  const w=await creditMergeWorld(t,executeOpenClaim,creditOptions(on?'true':'off'));
  w.state.fail.confirm_merge=true;
  if(verdict==='undetermined')w.state.alterReceipt=(r,tx)=>tx.method==='confirm_merge'&&tx.status==='FINALIZED'?
   {...r,result:2,result_name:'MAJORITY_DISAGREE',lifecycle:{state:'finalized',outcome:'undetermined'},txExecutionResult:1,
    txExecutionResultName:'FINISHED_WITH_RETURN',consensus_data:{leader_receipt:[{execution_result:'SUCCESS'}]}}:r;
  let outcome=await w.run();
  if(on){
   assert.equal(outcome.status,'credit-pending',outcome.failure??'unexpected worker outcome');
   assertUncredited(w);
   outcome=await w.run();
  }
  assert.match(outcome.error,/Finalized execution failed|Invalid finalized consensus/);
  assert.equal(w.state.pr.merged,true);
  assert.equal(w.saved().transactions.merge.acceptedAt,undefined);
  assert.equal(openCreditDueAt(w.saved()),undefined);
  assert.equal(w.index().creditDueAt,undefined);
  assertUncredited(w);
  assert.equal(w.state.txs.filter(t=>t.method==='confirm_merge').length,1);
  results.push({...publication(w),mergeTiming:w.saved().timings.merge});
 }
 assert.deepEqual(results[1],results[0]);
});

test('pending merge replay on the previous worker and with the switch disabled',async t=>{
 for(const worker of [await previousWorker(),executeOpenClaim].filter(Boolean))for(const alreadyFinal of [false,true]){
  const w=await creditMergeWorld(t,executeOpenClaim,creditOptions('1'));
  assert.equal((await w.run()).status,'credit-pending');
  if(alreadyFinal)w.script('confirm_merge',['FINALIZED'],{now:true});
  else w.script('confirm_merge',['ACCEPTED','FINALIZED']);
  const end=await w.run(creditOptions('off'),worker);
  assert.equal(end.status,'credited',end.failure??'expected the worker to finish the credit');
  assert.equal(w.index().needsResume,false);assert.equal(w.index().points,'400');
  assert.equal(w.saved().prCreditedPoints,'400');assert.ok(w.saved().completedAt);
  assert.equal(openCreditDueAt(w.saved()),undefined);
  assert.equal(w.state.txs.filter(t=>t.method==='confirm_merge').length,1);
  if(worker===executeOpenClaim||!alreadyFinal)assert.equal(w.saved().transactions.merge.receipt.status,'FINALIZED');
  else assert.equal(w.saved().transactions.merge.receipt,undefined);
 }
});

for(const [on,historyStatus] of [[true,'FINALIZED'],[false,'FINALIZED'],[false,'UNDETERMINED'],[false,'CANCELED']])
test(`a lost confirm_merge hash recovers from ${historyStatus} history, switch ${on}`,async t=>{
 const w=await creditMergeWorld(t,executeOpenClaim,creditOptions('1'));
 w.state.beforePut=(route,data)=>{
  if(route.includes('/reports/')&&data.transactions.merge?.hash)throw new EvidenceChangedElsewhere();
 };
 assert.ok((await w.run()).error);
 assert.ok(w.saved().transactions.merge.intent);
 assert.equal(w.saved().transactions.merge.hash,undefined);
 delete w.state.beforePut;
 const tx=w.tx('confirm_merge');
 w.state.history=[{hash:tx.hash,from_address:tx.from,to_address:w.problem.deployment.contract,type:2,
  data:{calldata:Buffer.from(abi.calldata.encode({method:tx.method,args:tx.args})).toString('base64')}}];
 const options=creditOptions(on?'1':'off');
 w.script('confirm_merge',[historyStatus],{now:true});
 if(historyStatus==='CANCELED'){
  assert.match((await w.run(options)).error,/CANCELED/);
  assert.equal(w.saved().transactions.merge.hash,tx.hash);
  assert.equal(w.index().needsResume,false);
  assertUncredited(w);
  return;
 }
 if(historyStatus==='UNDETERMINED'){
  assert.equal((await w.run(options)).deferred,true);
  assert.equal(reads(w.since(),'confirm_merge','UNDETERMINED'),1);
  assert.equal(w.saved().transactions.merge.hash,tx.hash);
  assert.equal(w.saved().transactions.merge.acceptedAt,undefined);
  assert.equal(w.index().creditFinalityDeferred,true);
  assertUncredited(w);
  w.script('confirm_merge',['FINALIZED'],{now:true});
 }
 const end=await w.run(options);
 assert.equal(end.status,'credited',end.failure??'expected the worker to finish the credit');
 assert.equal(w.saved().transactions.merge.receipt.hash,tx.hash);
 assert.equal(w.state.txs.filter(t=>t.method==='confirm_merge').length,1);
});

for(const status of ['UNDETERMINED','ACCEPTED'])test('unfinalized merge '+status+' retains its hash and can later settle',async t=>{
 const w=await creditMergeWorld(t,executeOpenClaim,creditOptions('1'));
 assert.equal((await w.run()).status,'credit-pending');
 const before=w.saved().transactions.merge;
 w.script('confirm_merge',[status],{now:true});
 assert.equal((await w.run(creditOptions('off'))).deferred,true);
 assert.equal(reads(w.since(),'confirm_merge',status),status==='ACCEPTED'?pollsPerBudget():1);
 assertUncredited(w);
 assert.equal(w.saved().transactions.merge.acceptedAt,before.acceptedAt);
 assert.equal(w.saved().transactions.merge.hash,before.hash);
 assert.equal(w.saved().blockedConsensus,undefined);
 assert.equal(w.index().needsResume,true);
 assert.equal(w.index().creditFinalityDeferred,true);
 assert.equal(w.index().creditDueAt,Date.parse(before.acceptedAt)+31_500);

 w.script('confirm_merge',['APPEAL_COMMITTING'],{now:true});
 assert.equal((await w.run(creditOptions('off'))).deferred,true);
 assert.equal(reads(w.since(),'confirm_merge','APPEAL_COMMITTING'),1);
 assertUncredited(w);

 w.script('confirm_merge',['FINALIZED'],{now:true});
 assert.equal((await w.run(creditOptions('off'))).status,'credited');
 assert.equal(w.saved().transactions.merge.receipt.hash,before.hash);
 assert.equal(w.saved().transactions.merge.finalityDeferredAt,undefined);
 assert.equal(w.index().creditFinalityDeferred,undefined);
 assert.equal(w.index().needsResume,false);
 assert.equal(w.state.events.filter(event=>event==='write:confirm_merge').length,1);
});

test('a credited native record cannot bypass a mismatched finalized merge receipt',async t=>{
 const w=await creditMergeWorld(t,executeOpenClaim,creditOptions('1'));
 assert.equal((await w.run()).status,'credit-pending');
 w.script('confirm_merge',['FINALIZED'],{now:true});
 w.state.alterReceipt=(r,tx)=>tx.method==='confirm_merge'?{...r,from_address:address('f')}:r;
 const end=await w.run();
 assert.match(end.error,/unexpected sender/);
 assert.equal(w.saved().transactions.merge.receipt,undefined);
 assertUncredited(w);
});

test('credit deferral requires both the pipeline and acting on accepted',async t=>{
 for(const disabled of [{pipeline:false},{actOnAccepted:false}]){
  const w=await creditMergeWorld(t);
  const end=await w.run({...creditOptions('1'),...disabled});
  assert.equal(end.status,'credited',end.failure??'expected the worker to finish the credit');
  assert.equal(w.saved().transactions.merge.acceptedAt,undefined);
  assert.equal(w.saved().transactions.merge.receipt.status,'FINALIZED');
 }
});

test('only an exact successful accepted merge may yield the pass',async t=>{
 for(const field of ['hash','to_address','from_address','method','args','execution']){
  const w=await creditMergeWorld(t,executeOpenClaim,creditOptions('1'));
  w.state.alterReceipt=(r,tx)=>{
   if(tx.method!=='confirm_merge'||tx.status!=='ACCEPTED')return r;
   if(field==='method'||field==='args')r.data.calldata.raw=[...abi.calldata.encode({
    method:field==='method'?'other':tx.method,args:field==='args'?['other']:tx.args})];
   else if(field==='execution')r.txExecutionResult=2;
   else r[field]=field==='hash'?REGISTER:address('b');
   return r;
  };
  const end=await w.run();
  if(field==='execution'){
   assert.equal(end.status,'credited',end.failure??'expected the worker to finish the credit');
   assert.equal(w.saved().transactions.merge.receipt.status,'FINALIZED');
  }else{
   assert.match(end.error,/Invalid finalized execution receipt|Wrong contract method|unexpected sender/);
   assertUncredited(w);
  }
  assert.equal(w.saved().transactions.merge.acceptedAt,undefined);
 }
});

test('a resumed confirmation still at ACCEPTED waits for FINALIZED on the same hash',async t=>{
 const w=await creditMergeWorld(t,executeOpenClaim,creditOptions('1'));
 const pending=await w.run();
 assert.equal(pending.status,'credit-pending');
 assert.equal(pending.dueAt,w.index().creditDueAt);
 w.script('confirm_merge',['ACCEPTED','FINALIZED']);
 const end=await w.run(),events=w.since();
 assert.equal(end.status,'credited',end.failure??'resume must wait for finality');
 assert.deepEqual(events.filter(e=>e.startsWith('read:confirm_merge')),['read:confirm_merge:ACCEPTED','read:confirm_merge:FINALIZED']);
 assert.ok(events.indexOf('native:get:credited')>events.indexOf('read:confirm_merge:FINALIZED'));
 assert.equal(events.some(e=>e.startsWith('write:')),false);
});

// A signed artifact for a fresh reservation. Exercise the real cache reader,
// signer journal, failure publication and scheduler without contacting GitHub.
function storedPreverify(id,attestation){
 const data=Buffer.from(JSON.stringify({version:1,id,ok:true,attestation})),name=Buffer.from('preverify.json');
 const local=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22);
 local.writeUInt32LE(0x04034b50);local.writeUInt16LE(name.length,26);
 central.writeUInt32LE(0x02014b50);central.writeUInt16LE(name.length,28);
 for(const [b,o] of [[local,14],[central,16]]){
  b.writeUInt32LE(crc32(data),o);b.writeUInt32LE(data.length,o+4);b.writeUInt32LE(data.length,o+8);
 }
 end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);
 end.writeUInt32LE(central.length+name.length,12);end.writeUInt32LE(local.length+name.length+data.length,16);
 return Buffer.concat([local,name,data,central,name,end]);
}
const duplicateContent='statement or artifact already reserved credited or historical';
async function duplicatePass(t,{reason=duplicateContent,mutate,fail,large=false}={}){
 const w=await acceptedWorld({large});
 t.after(w.cleanup);
 const {problem,candidate,files,github,clients,id}=w;
 const attestation=w.saved().attestation,zip=storedPreverify(id,attestation);
 files.delete(`reports/${id}.json`);files.set('index.json',{entries:[]});
 t.mock.method(globalThis,'fetch',async()=>new Response(zip));
 const request=github.request;
 let checks=0;
 github.request=async(path,options)=>{
  if(path.startsWith('/actions/artifacts?'))return {artifacts:[{name:'open-preverify-'+id,id:1,size_in_bytes:zip.length}]};
  const result=await request(path,options);
  if(path==='/check-runs'&&options.body.name==='open-mathematics/finalized'){
   checks++;
   if(fail==='check')throw Error('check response lost');
  }
  return result;
 };
 w.state.fail.register=true;
 w.state.alterReceipt=r=>{
  r.consensus_data.leader_receipt[0].result.payload=reason;
  if(fail==='wrong sender')r.from_address=address('6');
  return r;
 };
 clients.verifier.writeContractWithIntent=async(call,before)=>{
  await before({nonce:5,signedAt:new Date().toISOString()});
  const hash=await clients.verifier.writeContract(call);
  if(fail==='broadcast')throw Error('broadcast response lost');
  return hash;
 };
 const next={id:'next',claim:{...candidate.claim,pr:PR+1},commentId:COMMENT+1,createdAt:CREATED};
 const calls=[],log=[];
 const env={GITHUB_RUN_ID:'1',OPEN_WORKER_CONCURRENCY:'8',OPEN_WORKER_SHORT_RECEIPTS:'1',GITHUB_EVENT_NAME:'schedule'};
 const execute=drainClaimExecutor({env,github,clients,problem,protocolRoot:w.root,pipeline:true,actOnAccepted:true});
 const result=await drainOpenClaimPipeline({env,github,problem,maxClaims:2,strictBranch:async()=>false,
  intake:{contract:address('7'),has:async()=>true},readEvidence:async file=>structuredClone(files.get(file)??null),
  selectClaim:async({excludeCommentIds})=>[candidate,next].find(c=>!excludeCommentIds.has(c.commentId)),
  planBuild:async()=>({needs_lean:false}),
  claimKeys:async({selected})=>({id:selected.id,author:AUTHOR,wallet:candidate.claim.wallet.toLowerCase(),known:true,
   dependencies:[],paths:[],ratchet:null,...(selected===candidate?{proof:digest(attestation.evidence)}:{})}),
  executeClaim:async args=>{
   calls.push(args.commentId);
   if(args.commentId===COMMENT+1)return {id:next.id,commentId:next.commentId,status:'invalid'};
   const outcome=await execute(args);
   if(fail==='stopped')args.writer.stop();
   const changed=mutate?.(w.saved(),w.index(),files,outcome);
   return changed?.status==='registration-rejected'?changed:outcome;
  },log:{log:s=>log.push(s),warn:s=>log.push(s)}});
 return {result,w,calls,checks,log};
}
test('the first intake decision timestamp is part of the exact duplicate registration entry',async t=>{
 const before=process.env.OPEN_INTAKE_COOLDOWN;
 process.env.OPEN_INTAKE_COOLDOWN='report';
 t.after(()=>{if(before===undefined)delete process.env.OPEN_INTAKE_COOLDOWN;else process.env.OPEN_INTAKE_COOLDOWN=before;});
 const {w,calls,log}=await duplicatePass(t,{large:true});
 assert.equal(w.saved().registrationRejection?.reason,duplicateContent,JSON.stringify(log));
 assert.equal(w.index().decidedAt,w.saved().updatedAt);
 assert.deepEqual(calls,[COMMENT,COMMENT+1],JSON.stringify(log));
});

test('a finalized duplicate registration releases the slot after publishing the exact report and index',async t=>{
 const {result,w,calls,checks,log}=await duplicatePass(t);
 assert.equal(w.saved().registrationRejection?.reason,duplicateContent,JSON.stringify(log));
 assert.deepEqual(calls,[COMMENT,COMMENT+1],JSON.stringify(log));
 assert.equal(result.stopReason,'batch-limit');
 assert.equal(checks,1);
 assert.deepEqual(w.state.events.filter(e=>e.startsWith('write:')),['write:register']);
 assert.equal(w.index().needsResume,false);
});

for(const [name,mutate] of [
 ['missing report',(r,i,files)=>files.delete(i.report)],
 ['stale report',r=>r.updatedAt=CREATED],
 ['stale index',(r,i)=>i.updatedAt=CREATED],
 ['missing index',(r,i,files)=>files.get('index.json').entries=[]],
 ['missing index file',(r,i,files)=>files.delete('index.json')],
 ['wrong decision timestamp',(r,i)=>i.decidedAt=CREATED],
 ['wrong deployment',(r,i,files)=>files.get('index.json').deployment.contract=address('6')],
 ['duplicate entry',(r,i,files)=>files.get('index.json').entries.push(structuredClone(i))],
 ['resumable entry',(r,i)=>i.needsResume=true],
 ['wrong scope',(r,i)=>i.contract=address('6')],
 ['wrong claim',r=>r.claim.claim.nonce=hash('a')],
 ['wrong head',(r,i)=>i.head=commit('5')],
 ['wrong comment',r=>r.commentId++],
 ['wrong hash',r=>r.transactions.register.hash=REVIEW],
 ['wrong nonce',r=>r.transactions.register.nonce++],
 ['no receipt',r=>delete r.transactions.register.failedReceipt],
 ['changed calldata',r=>r.evidenceJSON+=' '],
 ['success receipt',r=>r.transactions.register.receipt={hash:REGISTER}],
 ['other stage',r=>r.transactions['adjudicate-r0']={hash:REVIEW}],
 ['unconfirmed response',(r,i,files,outcome)=>({...outcome})],
])test('parallel registration stops on '+name,async t=>{
 const {result,calls,w}=await duplicatePass(t,{mutate,large:name==='wrong decision timestamp'});
 assert.equal(result.stopReason,'concurrent-recovery');
 assert.deepEqual(calls,[COMMENT]);
 assert.deepEqual(w.state.events.filter(e=>e.startsWith('write:')),['write:register']);
});

for(const fail of ['broadcast','check','stopped','wrong sender','other rejection'])
 test('parallel registration cannot continue on '+fail,async t=>{
  const {result,calls,w}=await duplicatePass(t,{fail,reason:fail==='other rejection'?REJECTION:duplicateContent});
  assert.equal(result.stopReason,'concurrent-recovery');
  assert.deepEqual(calls,[COMMENT]);
  assert.deepEqual(w.state.events.filter(e=>e.startsWith('write:')),['write:register']);
 });
