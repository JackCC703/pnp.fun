import {intakeChecks,staticIntake} from '../src/formal-intake.mjs';
import {finishFormalIntake} from '../github/open-verify.mjs';
import {verify as preverifyVerify} from '../github/open-preverify.mjs';
import {verifyPreverifyEnvelope} from '../github/preverify-cache.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {privateKeyToAccount} from 'viem/accounts';
import {abi} from 'genlayer-js';
import {canonical,digest,message} from '../src/security.mjs';
import {FULL_LEAN,PRIOR_V7_LIBRARIES,V7_LIBRARIES,validateFullLeanBundle} from '../src/full-lean.mjs';
import {sha256,openMigrationHash,validateOpenClaim,openNativeConfiguration} from '../src/open-research.mjs';
import {verifyFinalizedOutcome} from '../src/studio.mjs';
import {readOpenClaimComment,requireClaimAuthor,exactOpenReport,eligibleOpenClaim,selectOpenClaim,readOpenRecoveryClaim} from '../github/open-select.mjs';
import {
 noteResult,openVerifierFailure,readOpenBlobs,requireOpenNative,resolveOpenDependencies,validateOpenResult,
 verifyOpenAttestation,writeOpenDependencyManifest,
} from '../github/open-verify.mjs';
import {FinalizedExecutionError,clean} from "../github/runtime.mjs";
import {drainClaimExecutor} from '../github/open-batch-drain.mjs';
import {createOpenPriorCache,prepareOpenPriorContext,settleOpenImpact,verifierRun,prepareWalletWork,blockedOpenConsensus,openEvidenceJSON,requireOpenRecord,expireUnregisteredOpenReport,openClaimFailureOutcome,adjudicateOpenRecord,recoverStaleOpenRegistration,bindOpenRegistration,
 savedRegisteredEvidence,releaseOnlyForFencedClaim,dispatchedCommentId,recordOpenFailure,openIndexEntry,executeOpenClaim,
 syncOpenTrackingComment,writeOpenReport,evidenceWriteConflict,forgetOpenIndexWrites,drainElapsedCreditedImpacts} from '../github/open-worker.mjs';
import {serializeEvidenceFile} from '../github/evidence-file.mjs';

const commit=x=>x.repeat(40);
const hash=x=>x.repeat(64);
const address=x=>'0x'+commit(x);
const json=value=>JSON.stringify(value,null,2)+'\n';
const contributor=privateKeyToAccount('0x'+'29'.repeat(32));
const verifier=privateKeyToAccount('0x'+'36'.repeat(32));
const AUTHOR=17,COMMENT=81,PR=8,CREATED='2025-11-23T00:00:00Z';
const ACCOUNT_CREATED=Date.parse(CREATED)/1000-30*86400;
const A='pr-1-aaaaaaaaaaaa-111111111111',B='pr-2-bbbbbbbbbbbb-222222222222';
const attestationDomain='Open Mathematics open research attestation v5\n';

function formalBundle(dependencies=[]){
 return {version:1,definitions:[],statement:'∀ n : Nat, n = n',proof:'by\n  intro n\n  rfl',dependencies};
}

function dependency(id){
 return {id,use:'The formal component references the prior credited result directly.',
  importance:'The cited result discharges a matching requirement in this argument.'};
}

async function fixture({note=false,dependencies=[]}={}){
 const policy={
  version:5,problem:'p-vs-np',repository:'Owner/problem',branch:'research',
  objective:'Explore useful work on either side of the P versus NP research problem.',
  toolchain:'lean4:4.19.0',allowed_axioms:['propext','Quot.sound'],admission:'open',
  notes:'Research notes are reviewed arguments and have no kernel proof status.',
 };
 const policyHash=digest(json(policy));
 const deployment={
  protocolVersion:5,problem:policy.problem,repository:policy.repository,branch:policy.branch,chainId:61999,
  contract:address('9'),origin:'https://example.test',verifier:verifier.address,executor:address('2'),
  windowSeconds:300,minimumGitHubAccountAgeDays:30,legacyLedgers:[],policyHash,
 };
 const problem={policy,policyHash,deployment,descriptor:{
  id:policy.problem,repository:policy.repository,branch:'research',configBranch:'main',protocol:{commit:commit('1')},
 }};
 const artifactPath=note?'research/notes/fixture.md':'research/artifacts/fixture.json';
 const submission={
  schema_version:3,problem:policy.problem,kind:note?'research-note':'lemma',title:'Controlled mathematical fixture',
  claim:'Test the exact formal or documentary handling of a result about natural numbers.',
  novelty:'The new fixture tests open admission and introduces no claim of mathematical discovery.',
  prior_art:[],research_direction:'Reusable bounded proof components',
  provenance:{mode:'extension',sources:[],discovery_basis:'A familiar mathematical example, with no priority claim or fresh discovery.'},
  evidence:{kind:note?'research-note':'formal',artifact_path:artifactPath,reproduce:'Run the matching verifier in the pinned environment.'},
  dependencies:dependencies.map(item=>dependency(item.id)),
  attribution:{wallet:contributor.address,contributions:'The test fixture contributor supplied the exact artifact and record.'},
  limitations:'This fixture exercises a narrow component and offers no full problem resolution.',
 };
 const recordBytes=Buffer.from(json(submission));
 const artifactText=note?'# An unverified note\n\nThis argument is open for review.\n':json(formalBundle(dependencies));
 const artifactBytes=Buffer.from(artifactText);
 const claim={
  version:4,domain:deployment.origin,chainId:61999,problem:policy.problem,repository:policy.repository,
  pr:PR,head:commit('8'),base:commit('9'),branch:policy.branch,contract:deployment.contract,policy:policyHash,
  submission_path:'research/submissions/fixture.json',submission_hash:digest(recordBytes),wallet:contributor.address,
  nonce:'7'.repeat(32),expires:Date.parse(CREATED)+300000,protocol_commit:problem.descriptor.protocol.commit,
 };
 const comment=await signedComment(claim);
 const candidate=await readOpenClaimComment({comment,problem,commentId:COMMENT});
 const pr={number:PR,state:'open',merged:false,user:{id:AUTHOR},head:{sha:claim.head},
  base:{ref:claim.branch,sha:claim.base,repo:{full_name:claim.repository}}};
 const {head,base,protocol_commit,repository}=claim;
 const result=note?noteResult(problem,claim,artifactText):{
  result:'pass',mode:'isolated',production_verified:true,verified:true,verification:'verified',
  checker:'open-mathematics-v5',problem:policy.problem,repository,head,base,protocol_commit,policy:policyHash,
  statement_hash:sha256({definitions:[],statement:formalBundle().statement,dependencies}),
  proposition_hash:sha256(formalBundle().statement),formal_statement:formalBundle().statement,
  bundle_hash:digest(artifactBytes),artifact_hash:digest(artifactBytes),assembly_hash:hash('2'),
  toolchain:policy.toolchain,image:'sha256:'+hash('3'),
  proof_hash:sha256(formalBundle().proof),theorem:`B_${digest(artifactBytes)}.result`,
  dependency_bundle_hashes:Object.fromEntries(dependencies.map(dep=>[dep.id,dep.bundle_hash])),
  dependency_artifact_hashes:Object.fromEntries(dependencies.map(dep=>[dep.id,dep.bundle_hash])),
  axioms:[],sorry:false,proof_body_uses:dependencies.map(dep=>dep.id),
  verified_dependencies:dependencies.map(dep=>({id:dep.id,artifact_hash:dep.bundle_hash,proof_body_use:true,constant:`B_${dep.bundle_hash}.result`})),
 };
 const evidence={...result,chainId:61999,contract:claim.contract,branch:claim.branch,worker_commit:protocol_commit,
  wallet:claim.wallet,pr:PR,claim_digest:digest(claim),github_author_id:AUTHOR,comment_id:COMMENT,comment_created_at:CREATED,
  github_account_created_at:ACCOUNT_CREATED,github_account_type:'User',
  submission_path:claim.submission_path,submission_hash:claim.submission_hash,submission_text:recordBytes.toString('utf8'),
  evidence_kind:submission.evidence.kind,artifact_path:artifactPath,proof:artifactText,submission};
 return {problem,claim,candidate,comment,pr,recordBytes,artifactText,artifactBytes,submission,result,
  attestation:await signedAttestation(evidence,claim)};
}

async function signedComment(claim){
 const envelope={claim,signature:await contributor.signMessage({message:message(claim)})};
 return {
  id:COMMENT,user:{id:AUTHOR},created_at:CREATED,updated_at:CREATED,
  issue_url:`https://api.github.com/repos/${claim.repository}/issues/${claim.pr}`,
  body:[`Open-Mathematics-Claim: ${digest(claim)}`,'```json',json(envelope).trimEnd(),'```'].join('\n'),
 };
}

async function signedAttestation(evidence,claim,account=verifier){
 return {
  claimDigest:digest(claim),evidence,verifier:verifier.address,
  signature:await account.signMessage({message:attestationDomain+canonical(evidence)}),
 };
}

function blob(bytes){
 const sha=createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
 return {sha,size:bytes.length,encoding:'base64',content:bytes.toString('base64')};
}

function treeEntry(file,bytes){
 return {path:file,mode:'100644',type:'blob',sha:blob(bytes).sha};
}

test('the original signed author comment binds the open ledger and worker pin',async()=>{
 const {problem,claim,candidate,comment,pr}=await fixture();
 const {deployment}=problem;
 requireClaimAuthor(candidate,comment,pr,deployment);
 assert.throws(()=>requireClaimAuthor(candidate,{...comment,user:{id:AUTHOR+1}},pr,deployment),/author/);
 await assert.rejects(readOpenClaimComment({comment:{...comment,updated_at:'2026-11-23T00:00:01Z'},problem,commentId:COMMENT}),/unedited/);
 for(const update of [{contract:address('f')},{problem:'other'},{protocol_commit:commit('f')},{goal:'already-approved'}]){
  const replay=await signedComment({...claim,...update});
  await assert.rejects(readOpenClaimComment({comment:replay,problem,commentId:COMMENT}));
 }
 const report={id:candidate.id,commentId:COMMENT,commentCreatedAt:CREATED,contract:claim.contract,chainId:claim.chainId,
  repository:claim.repository,pr:PR,head:claim.head,base:claim.base,claim:candidate.envelope};
 assert.equal(exactOpenReport(candidate,report,deployment),true);
 assert.equal(exactOpenReport(candidate,{...report,commentId:COMMENT+1},deployment),false);
 const retargeted={...pr,state:'closed',base:{...pr.base,ref:'main'}};
 const options={candidate,pr:retargeted,deployment,canonicalHead:claim.base};
 assert.equal(eligibleOpenClaim(options),false);
 assert.equal(eligibleOpenClaim({...options,report}),true);
 assert.equal(eligibleOpenClaim({...options,report:{...report,status:'rejected'},entries:[{id:candidate.id,status:'rejected',needsResume:true}]}),true);
 assert.equal(eligibleOpenClaim({...options,report:{...report,status:'rejected',completedAt:CREATED},explicit:true}),false);
});

test('open admission checks the exact native configuration and chain without a goal lookup',async()=>{
 const {problem}=await fixture();
 const {deployment:d}=problem;
 const config={version:5n,problem:d.problem,repository:d.repository,branch:d.branch,verifier:d.verifier,executor:d.executor,
  window:300n,minimum_account_age_days:30n,policy:problem.policyHash,objective:problem.policy.objective,legacy_ledgers:[]};
 const client={
  getChainId:async()=>61999,
  readContract:async ({address,functionName,args,transactionHashVariant})=>{
   assert.equal(address,d.contract);
   assert.equal(functionName,'get_config');
   assert.deepEqual(args,[]);
   assert.equal(transactionHashVariant,'latest-final');
   return config;
  },
 };
 assert.equal((await requireOpenNative(problem,client)).policy,problem.policyHash);
 await assert.rejects(requireOpenNative(problem,{...client,getChainId:async()=>61500}),/Wrong native chain/);
 await assert.rejects(requireOpenNative(problem,{...client,getChainId:async()=>{throw Error('Service temporarily unavailable');}}),{code:'STUDIO_READ_BUSY'});
 await assert.rejects(requireOpenNative(problem,{...client,readContract:async()=>({...config,policy:hash('e')})}),/configuration.*mismatch/);
 await assert.rejects(requireOpenNative(problem,{...client,readContract:async()=>({...config,minimum_account_age_days:31n})}),/configuration.*mismatch/);
});

test('historical index entries cannot block a current ledger claim',async()=>{
 const {problem,claim,candidate,comment,pr}=await fixture();
 const github={
  repository:claim.repository,branchHead:async()=>claim.base,pr:async()=>pr,
  request:async endpoint=>{assert.equal(endpoint,`/issues/comments/${COMMENT}`);return comment;},
 };
 const sameScope={repository:claim.repository,chainId:claim.chainId,contract:claim.contract};
 const input={
  github,problem,eventName:'issue_comment',event:{action:'created',issue:{pull_request:{}},comment:{id:COMMENT}},
 };
 const readEvidence=entry=>async file=>file==='index.json'?{entries:[{id:candidate.id,status:'rejected',...entry}]}:null;
 assert.equal((await selectOpenClaim({...input,readEvidence:readEvidence()})).id,candidate.id);
 assert.equal((await selectOpenClaim({...input,readEvidence:readEvidence({...sameScope,contract:address('f')})})).id,candidate.id);
 assert.equal(await selectOpenClaim({...input,readEvidence:readEvidence(sameScope)}),null);
});

test('deleted or edited original comments select only a signed, scoped stale-registration cleanup',async()=>{
 const f=await fixture(),{problem,claim,candidate,comment,pr,attestation}=f,d=problem.deployment;
 const evidenceJSON=await openEvidenceJSON({attestation,problem,candidate,authorId:AUTHOR});
 const report={id:candidate.id,commentId:COMMENT,commentCreatedAt:CREATED,contract:d.contract,chainId:d.chainId,
  repository:d.repository,pr:PR,head:claim.head,base:claim.base,claim:candidate.envelope,
  attestation,evidenceJSON,status:'approved',transactions:{register:{hash:'0x'+hash('4')}}};
 const entry={id:candidate.id,contract:d.contract,chainId:d.chainId,repository:d.repository,
  commentId:COMMENT,status:'approved',needsResume:true,updatedAt:CREATED};
 for(const eventName of ['schedule','workflow_dispatch'])for(const missing of [true,false]){
  const github={repository:d.repository,branchHead:async()=>claim.base,pr:async()=>({...pr,state:'closed'}),
   request:async endpoint=>{
    if(endpoint===`/issues/comments/${COMMENT}`){if(missing)throw Error('GitHub 404');return {...comment,updated_at:'2025-11-23T00:01:00Z'};}
    if(endpoint.startsWith('/pulls?'))return [];
    assert.fail(endpoint);
   }};
  const readEvidence=async file=>file==='index.json'?{entries:[entry]}:structuredClone(report);
  const input={github,problem,eventName,event:{inputs:{comment_id:String(COMMENT)}},readEvidence};
  const cleanup=await selectOpenClaim(input);
  assert.equal(cleanup.id,candidate.id);assert.equal(cleanup.recoveryOnly,true);
  const blocked=await selectOpenClaim({...input,readEvidence:async file=>file==='index.json'?{entries:[{...entry,needsResume:false}]}:{...report,blockedConsensus:true}});
  assert.equal(blocked.recoveryOnly,true);
  for(const changed of [pr,{...pr,merged:true,state:'closed'},{...pr,state:'closed',user:{id:AUTHOR+1}}]){
   assert.equal(await selectOpenClaim({...input,github:{...github,pr:async()=>changed}}),null);
  }
  const tampered=structuredClone(report);tampered.claim.claim.wallet=address('f');
  assert.equal(await selectOpenClaim({...input,readEvidence:async file=>file==='index.json'?{entries:[entry]}:tampered}),null);
  assert.equal(await selectOpenClaim({...input,readEvidence:async file=>file==='index.json'?{entries:[entry,{...entry,id:'pr-9-aaaaaaaaaaaa-bbbbbbbbbbbb'}]}:report}),null);
  const abandoned=await selectOpenClaim({...input,github:{...github,pr:async()=>pr},readEvidence:async file=>file==='index.json'?{entries:[entry]}:{...report,status:'verifying',transactions:{}}});
  assert.equal(abandoned.abandonOnly,true);
  assert.equal(abandoned.recoveryOnly,true);
 }
 assert.equal((await readOpenRecoveryClaim({problem,commentId:COMMENT,report:{...report,transactions:{}}})).abandonOnly,true);
 await assert.rejects(readOpenRecoveryClaim({problem,commentId:COMMENT,report:{...report,attestation:undefined}}),/signed evidence/);
});

test('cleanup verifies registration and native state before release, and never releases merged or credited work',async()=>{
 const {problem,claim,candidate,pr}=await fixture();
 async function run({status='approved',current={...pr,state:'closed'},receiptError=false,nativeError=false}={}){
  const calls=[];let nativeStatus=status;
  const options={candidate:{...candidate,recoveryOnly:true},deployment:problem.deployment,authorId:AUTHOR,
   github:{pr:async()=>{calls.push('current PR');return current;},branchHead:async()=>claim.base},
   confirmRegistration:async()=>{calls.push('exact registration');if(receiptError)throw Error('Uncertain native receipt');},
   readRecord:async()=>{calls.push('bound native record');if(nativeError)throw Error('Native evidence digest mismatch');return {status:nativeStatus};},
   expire:async seen=>{assert.equal(seen,current);calls.push('journal expiration');nativeStatus='expired';return true;},
  };
  if(receiptError||nativeError||['credited','rejected'].includes(status)||current.merged===true||current===pr){
   await assert.rejects(recoverStaleOpenRegistration(options));
   assert(!calls.includes('journal expiration'));
  }else{
   assert.equal((await recoverStaleOpenRegistration(options)).status,'expired');
   assert.deepEqual(calls,['exact registration','bound native record','current PR','journal expiration','bound native record']);
  }
 }
 await run();await run({receiptError:true});await run({nativeError:true});await run({status:'credited'});await run({status:'rejected'});
 await run({current:{...pr,merged:true,state:'closed'}});await run({current:pr});
});

test('stale work before registration ends its queue entry but an uncertain registration remains pending',()=>{
 const report={status:'verifying',transactions:{},attestation:{},blockedConsensus:true};
 assert.equal(expireUnregisteredOpenReport(report),true);
 assert.equal(report.status,'expired');assert.ok(report.completedAt);assert.equal(report.blockedConsensus,undefined);
 assert.deepEqual(openClaimFailureOutcome(report,Error('PR changed')),{status:'expired'});
 for(const register of [{intent:{method:'register'}},{hash:'0x'+hash('4')},null]){
  const pending={status:'verifying',transactions:{register},attestation:{}};
  assert.equal(expireUnregisteredOpenReport(pending),false);assert.equal(pending.completedAt,undefined);
  assert.notEqual(openClaimFailureOutcome(pending,Error('Uncertain registration')).status,'expired');
 }
});

test('a failing final author-binding callback rereads the PR and terminates only objectively stale or invalid unregistered claims',async()=>{
 const {problem,candidate,pr,comment}=await fixture();
 for(const kind of ['closed','pushed','edited','deleted','transport','uncertain-registration']){
  const calls=[],report={status:'verifying',attestation:{},transactions:kind==='uncertain-registration'?{register:{intent:{method:'register'}}}:{}};
  const current=kind==='closed'?{...pr,state:'closed'}:kind==='pushed'?{...pr,head:{sha:commit('a')}}:pr;
  const github={
   bindAuthor:async()=>{calls.push('bind');throw Error('Author binding failed');},
   pr:async()=>{calls.push('reread PR');return current;},
   request:async()=>{calls.push('reread comment');if(kind==='deleted')throw Error('GitHub 404');return kind==='edited'?{...comment,updated_at:'2025-11-23T00:01:00Z'}:comment;},
  };
  await assert.rejects(bindOpenRegistration({github,report,candidate,problem,
   expire:async seen=>{assert.equal(seen,current);calls.push('stale check');return ['closed','pushed'].includes(kind);},
   save:async()=>calls.push('save'),
  }),/Author binding failed/);
  if(['closed','pushed'].includes(kind)){
   assert.equal(openClaimFailureOutcome(report,Error('binding')).status,'expired');assert.ok(report.completedAt);
   assert.deepEqual(calls,['bind','reread PR','stale check','save']);
  }else if(['edited','deleted'].includes(kind)){
   assert.equal(openClaimFailureOutcome(report,Error('binding')).status,'invalid');assert.ok(report.completedAt);
  }else{
   assert.equal(report.completedAt,undefined);
   assert.notEqual(openClaimFailureOutcome(report,Error('binding')).status,'invalid');
   if(kind==='uncertain-registration')assert.deepEqual(calls,['bind']);
  }
 }
});

test('the native review context carries contribution text without the attribution wallet',async()=>{
 const f=await fixture();
 const e=JSON.parse(await openEvidenceJSON({attestation:f.attestation,problem:f.problem,candidate:f.candidate,authorId:AUTHOR}));
 const context=JSON.parse(e.context);
 assert.equal(context.attribution,f.submission.attribution.contributions);
 assert(!e.context.includes(f.claim.wallet));
});

test('native attempt fencing precedes adjudication and a failed fence cannot call the model',async()=>{
 for(const status of ['submitted','challenged']){
  const calls=[];
  assert.equal(await adjudicateOpenRecord({id:A,record:{status,round:1},tx:async(...call)=>calls.push(call)}),true);
  assert.deepEqual(calls,[[`begin-adjudicate-r1`,'begin_adjudication',[A,1]],[`adjudicate-r1`,'adjudicate',[A,1]]]);
 }
 const calls=[];
 await assert.rejects(adjudicateOpenRecord({id:A,record:{status:'submitted',round:0},tx:async(stage)=>{calls.push(stage);throw Error('Fence unavailable');}}));
 assert.deepEqual(calls,['begin-adjudicate-r0']);
 assert.equal(await adjudicateOpenRecord({id:A,record:{status:'approved',round:0},tx:async()=>assert.fail('No new adjudication')}),false);
});

test('two new immutable regular blobs are accepted and extra or replaced files fail',async()=>{
 const {problem,claim,artifactBytes,recordBytes,submission}=await fixture();
 const record=blob(recordBytes),artifact=blob(artifactBytes);
 const entries=[treeEntry(claim.submission_path,recordBytes),treeEntry(submission.evidence.artifact_path,artifactBytes)];
 function github({headTree=entries,baseTree=[],differentBlob=false}={}){
  return {
   commit:async sha=>({sha,tree:{sha:sha===claim.head?commit('a'):commit('b')},parents:[{sha:claim.base}]}),
   request:async endpoint=>{
    if(endpoint.endsWith('?recursive=1')){
     const sha=endpoint.split('/').at(-1).split('?')[0];
     return {sha,truncated:false,tree:sha===commit('a')?headTree:baseTree};
    }
    if(endpoint.endsWith(record.sha))return record;
    assert.ok(endpoint.endsWith(artifact.sha));
    return differentBlob?{...blob(Buffer.from('different')),sha:artifact.sha}:artifact;
   },
  };
 }
 assert.deepEqual(await readOpenBlobs(github(),claim,problem),{artifactBytes,recordBytes,submission});
 await assert.rejects(readOpenBlobs(github({headTree:[...entries,{...entries[0],path:'README.md'}]}),claim,problem),/exactly one new record/);
 await assert.rejects(readOpenBlobs(github({baseTree:[{...entries[1],sha:commit('e')}]}),claim,problem),/exactly one new record/);
 await assert.rejects(readOpenBlobs(github({headTree:[entries[0],{...entries[1],mode:'120000'}]}),claim,problem),/plain regular/);
 await assert.rejects(readOpenBlobs(github({differentBlob:true}),claim,problem),/blob hash mismatch/);
 await assert.rejects(readOpenBlobs(github(),{...claim,submission_hash:hash('e')},problem),/Signed submission record changed/);
});

function creditFixture(problem,id,index,dependencies=[]){
 const git=prefix=>prefix.repeat(38)+index.toString(16).padStart(2,'0');
 const bytes=Buffer.from(json(formalBundle(dependencies))),evidence={
  id,problem:problem.deployment.problem,repository:problem.deployment.repository,branch:'research',
  contract:problem.deployment.contract,policy:problem.policyHash,head:git('1'),base:git('2'),
  bundle_hash:digest(bytes),artifact_hash:digest(bytes),artifact_path:`research/artifacts/credit-${index}.json`,
  evidence_kind:'formal',verification:'verified',proof:bytes.toString('utf8'),
  formal_statement:formalBundle().statement,dependencies:dependencies.map(dep=>dep.id),
 };
 return {bytes,record:{status:'credited',evidence,merge_commit:git('3')},tree:git('4')};
}

function creditedGitHub(credits,{canonical=true,parents=true}={}){
 return {
  canonicalMerge:async (branch,merge)=>{assert.equal(branch,'research');assert.ok(credits.some(item=>item.record.merge_commit===merge));return canonical;},
  commit:async sha=>{
   const item=credits.find(item=>[item.record.evidence.head,item.record.merge_commit].includes(sha));
   const e=item.record.evidence;
   return {sha,tree:{sha:item.tree},parents:sha===e.head?[{sha:e.base}]:[{sha:e.base},{sha:parents?e.head:commit('e')}]};
  },
  request:async endpoint=>{
   const sha=endpoint.split('/').at(-1).split('?')[0];
   const item=credits.find(item=>[item.tree,blob(item.bytes).sha].includes(sha));
   return endpoint.includes('/git/trees/')?{sha,truncated:false,tree:[treeEntry(item.record.evidence.artifact_path,item.bytes)]}:blob(item.bytes);
  },
 };
}

test('dependency resolution follows exact canonical credited bundles in topological order',async t=>{
 const {problem}=await fixture();
 const prior=creditFixture(problem,A,0);
 const middle=creditFixture(problem,B,1,[{id:A,bundle_hash:prior.record.evidence.bundle_hash}]);
 const candidate=await fixture({dependencies:[{id:B,bundle_hash:middle.record.evidence.bundle_hash}]});
 const credits=[prior,middle];
 const readRecord=async id=>credits.find(item=>item.record.evidence.id===id).record;
 const input={...candidate,github:creditedGitHub(credits),readRecord};
 const resolved=await resolveOpenDependencies(input);
 assert.deepEqual(resolved.artifacts.map(item=>item.id),[A,B]);
 assert.deepEqual(resolved.direct.map(item=>item.id),[B]);
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'open-worker-tests-'));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const rawManifest=fs.readFileSync(writeOpenDependencyManifest(directory,resolved),'utf8');
 const manifest=JSON.parse(rawManifest);
 assert.equal(rawManifest,json(manifest));
 assert.deepEqual(manifest.artifacts.map(item=>item.id),[A,B]);
 assert.deepEqual(fs.readFileSync(manifest.artifacts[0].path),prior.bytes);
 await assert.rejects(resolveOpenDependencies({...input,github:creditedGitHub(credits,{parents:false})}),/exact canonical merge/);
 await assert.rejects(resolveOpenDependencies({...input,github:creditedGitHub(credits,{canonical:false})}),/exact canonical merge/);
 const changeRecord=change=>async id=>{const r=await readRecord(id);return {...r,evidence:{...r.evidence,...change}};};
 await assert.rejects(resolveOpenDependencies({...input,readRecord:changeRecord({contract:address('e')})}),/exact problem ledger/);
 await assert.rejects(resolveOpenDependencies({...input,readRecord:changeRecord({verification:'not-formal'})}),/prior kernel-verified/);
 await assert.rejects(resolveOpenDependencies({...input,readRecord:changeRecord({artifact_hash:hash('e')})}),/missing immutable artifact commitments/);
 await assert.rejects(resolveOpenDependencies({...input,readRecord:changeRecord({proof:'unrelated'})}),/bytes differ/);
});

test('ResearchV6 compact dependency records (no proof text) bind sha256(bytes) to artifact_hash and bundle_hash',async()=>{
 const {problem}=await fixture();
 const prior=creditFixture(problem,A,0);
 // ResearchV6 get(id) returns only the compact header: no proof and no formal_statement.
 delete prior.record.evidence.proof;delete prior.record.evidence.formal_statement;
 const candidate=await fixture({dependencies:[{id:A,bundle_hash:prior.record.evidence.bundle_hash}]});
 const v6={...candidate.problem,deployment:{...candidate.problem.deployment,protocolVersion:6}};
 const input={...candidate,problem:v6,github:creditedGitHub([prior]),readRecord:async()=>prior.record};
 const resolved=await resolveOpenDependencies(input);
 assert.deepEqual(resolved.artifacts.map(item=>item.id),[A]);
 assert.deepEqual(resolved.artifacts[0].bytes,prior.bytes);
 assert.equal(resolved.artifacts[0].artifact_hash,digest(prior.bytes));
 // A compact v5 deployment is not accepted: v5 records must still carry and match the proof text.
 await assert.rejects(resolveOpenDependencies({...input,problem:candidate.problem}),/bytes differ/);
 // Bytes on the canonical branch that do not hash to the native commitments are refused.
 const forged={...prior,bytes:Buffer.concat([prior.bytes,Buffer.from('\n')])};
 assert.notEqual(digest(forged.bytes),prior.record.evidence.artifact_hash);
 const lie=structuredClone(prior.record);
 await assert.rejects(resolveOpenDependencies({...input,github:creditedGitHub([{...forged,record:lie}]),readRecord:async()=>lie}),/bytes differ/);
});

test('a shared subtree cannot elide a longer branch of the dependency depth check',async()=>{
 const {problem}=await fixture(),credits=[];
 for(let index=0;index<5;index++){
  const previous=credits.at(-1)?.record.evidence;
  const id=`pr-${index+1}-${String(index).repeat(12)}-${'a'.repeat(12)}`;
  credits.push(creditFixture(problem,id,index,previous?[{id:previous.id,bundle_hash:previous.bundle_hash}]:[]));
 }
 const dependencies=[credits[1],credits[4]].map(({record:{evidence}})=>({id:evidence.id,bundle_hash:evidence.bundle_hash}));
 const candidate=await fixture({dependencies});
 await assert.rejects(resolveOpenDependencies({...candidate,github:creditedGitHub(credits),
  readRecord:async id=>credits.find(item=>item.record.evidence.id===id).record}),/dependency depth limit/);
});

test('an imported credited proof remains reusable only with native-bound predecessor evidence',async()=>{
 const {problem}=await fixture(),prior=creditFixture(problem,A,0),original=structuredClone(prior.record);
 const predecessor={address:problem.deployment.contract,snapshot_hash:hash('9')};
 const candidate=await fixture({dependencies:[{id:A,bundle_hash:prior.record.evidence.bundle_hash}]});
 candidate.problem={...candidate.problem,deployment:{...candidate.problem.deployment,contract:address('e'),predecessor}};
 const provenance={inherited:true,predecessor:predecessor.address,snapshot_hash:predecessor.snapshot_hash,
  record_hash:openMigrationHash(prior.record),original_record_hash:openMigrationHash(prior.record)};
 const calls=[],input={...candidate,github:creditedGitHub([prior]),readRecord:async()=>prior.record,
  readInheritance:async id=>{calls.push(id);return provenance;}};
 const resolved=await resolveOpenDependencies(input);
 assert.deepEqual(calls,[A]);assert.deepEqual(resolved.artifacts.map(item=>item.id),[A]);
 assert.deepEqual(resolved.artifacts[0].bytes,prior.bytes);assert.deepEqual(prior.record,original);
 const noGit={commit:()=>assert.fail('Unbound records must not resolve Git objects')};
 const busy=Object.assign(Error('Studio read temporarily unavailable'),{code:'STUDIO_READ_BUSY'});
 await assert.rejects(resolveOpenDependencies({...input,github:noGit,readInheritance:async()=>{throw busy;}}),error=>error===busy);
 for(const altered of [undefined,{inherited:false},{...provenance,predecessor:address('f')},
  {...provenance,snapshot_hash:hash('f')},{...provenance,record_hash:hash('f')},
  {...provenance,original_record_hash:'bad'},{...provenance,extra:true}]){
  await assert.rejects(resolveOpenDependencies({...input,github:noGit,readInheritance:async()=>altered}),/inheritance commitment/);
 }
 await assert.rejects(resolveOpenDependencies({...input,github:noGit,readInheritance:undefined}),/authenticated predecessor/);
 const tampered=structuredClone(prior.record);tampered.evidence.proof+='\n';
 await assert.rejects(resolveOpenDependencies({...input,github:noGit,readRecord:async()=>tampered}),/inheritance commitment/);
 const foreign=structuredClone(prior.record);foreign.evidence.contract=address('f');
 await assert.rejects(resolveOpenDependencies({...input,github:noGit,readRecord:async()=>foreign,readInheritance:async()=>assert.fail('Foreign contracts must fail before provenance reads')}),/foreign contract/);
 const rejected={...prior.record,status:'rejected'};
 await assert.rejects(resolveOpenDependencies({...input,github:noGit,readRecord:async()=>rejected,readInheritance:async()=>({...provenance,record_hash:openMigrationHash(rejected)})}),/must be credited/);
});

test('formal evidence must contain observed direct proof uses and an isolated result',async()=>{
 const fixtureData=await fixture({dependencies:[{id:A,bundle_hash:hash('a')}]});
 const {result}=fixtureData;
 const options={...fixtureData,direct:[{id:A,bundle_hash:hash('a'),artifact_hash:hash('a')}]};
 assert.equal(validateOpenResult(result,options),result);

 assert.throws(()=>validateOpenResult({...result,proof_body_uses:[]},options),/surviving Lean proof body/);
 assert.throws(()=>validateOpenResult({...result,verified_dependencies:[{...result.verified_dependencies[0],artifact_hash:hash('e')}]},options),/differs from its exact credited artifact/);
 assert.throws(()=>validateOpenResult({...result,production_verified:false,mode:'local-diagnostic'},options),/Isolated production/);
 assert.throws(()=>validateOpenResult({...result,axioms:['sorryAx']},options),/Unauthorized Lean axioms/);
 assert.throws(()=>validateOpenResult({...result,artifact_hash:result.assembly_hash},options),/artifact_hash mismatch/);
 assert.throws(()=>validateOpenResult({...result,assembly_hash:undefined},options),/assembly digests/);
 assert.throws(()=>validateOpenResult({...result,dependency_artifact_hashes:{[A]:hash('e')}},options),/credited dependency commitments/);
 assert.throws(()=>validateOpenResult({...result,dependency_artifact_hashes:{[A]:hash('e')},dependency_bundle_hashes:{[A]:hash('e')}},{...options,closure:options.direct}),/closure differs/);
});

test('the checker failure witness survives a failing subprocess without implying verification',()=>{
 const result={checker:'open-mathematics-v5',result:'fail',production_verified:false,verified:false,error:'Lean rejected bundle: unsolved goals'};
 assert.equal(openVerifierFailure({stdout:JSON.stringify(result),stderr:''}),result.error);
 assert.equal(openVerifierFailure({stdout:JSON.stringify({...result,verified:true}),stderr:'process error'}),'process error');
 assert.equal(openVerifierFailure({stdout:null,stderr:null}),'proof check did not finish');
});

test('research notes retain their text and cannot carry a kernel result or monetary dependency use',async()=>{
 const {problem,candidate,attestation,claim,result,submission,artifactText}=await fixture({note:true});
 const input={problem,candidate,attestation,authorId:AUTHOR};
 const raw=await openEvidenceJSON(input),payload=JSON.parse(raw);
 assert.equal(payload.verification,'not-formal');
 assert.equal(payload.formal_statement,'');
 assert.equal(payload.proof,artifactText);
 assert.equal(JSON.parse(payload.context).title,submission.title);
 assert.equal(payload.bundle_hash,digest(artifactText));
 assert.deepEqual(payload.verified_dependencies,[]);
 assert.equal(payload.protocol_commit,claim.protocol_commit);
 assert.equal(payload.github_account_created_at,ACCOUNT_CREATED);
 assert.equal(payload.github_account_type,'User');
 assert.equal(await openEvidenceJSON({...input,cached:raw}),raw);
 await assert.rejects(openEvidenceJSON({...input,cached:raw+'\n'}),/Cached report differs/);
 for(const changed of [{...result,production_verified:true},{...result,axioms:[]},{...result,proof_body_uses:[A]}]){
  assert.throws(()=>validateOpenResult(changed,{problem,claim,submission,artifactText}));
 }
 const native={digest:digest(raw),evidence:{...payload,pr:String(PR),github_author_id:String(AUTHOR),
  claim_comment_id:String(COMMENT),github_account_created_at:String(ACCOUNT_CREATED)}};
 assert.equal(requireOpenRecord(native,raw),native);
 assert.throws(()=>requireOpenRecord({...native,evidence:{...native.evidence,protocol_commit:commit('f')}},raw),/record fields differ/);
});

test('an authorized verifier signature cannot replace the signed record bytes or exact comment identity',async()=>{
 const {problem,claim,attestation}=await fixture();
 const input={problem,claim,authorId:AUTHOR,commentId:COMMENT,createdAt:CREATED};
 assert.equal((await verifyOpenAttestation(attestation,input)).evidence.contract,claim.contract);
 const stricter={...problem,deployment:{...problem.deployment,minimumGitHubAccountAgeDays:31}};
 await assert.rejects(verifyOpenAttestation(attestation,{...input,problem:stricter}),/age|days/i);
 const foreign=await signedAttestation(attestation.evidence,claim,contributor);
 await assert.rejects(verifyOpenAttestation(foreign,input),/Unknown evidence verifier/);
 for(const change of [{comment_id:COMMENT+1},{comment_created_at:'2026-11-23T00:00:01Z'},{worker_commit:commit('f')},
  {github_account_created_at:ACCOUNT_CREATED+1},{github_account_created_at:String(ACCOUNT_CREATED)},{github_account_type:'Bot'},
  {submission_text:attestation.evidence.submission_text+'\n'},{artifact_path:'research/artifacts/other.json'}]){
  const altered=await signedAttestation({...attestation.evidence,...change},claim);
  await assert.rejects(verifyOpenAttestation(altered,input));
 }
});

test('report reconciliation requires the post-reserve native contribution snapshot',async()=>{
 const {problem,candidate,attestation}=await fixture();
 const raw=await openEvidenceJSON({problem,candidate,attestation,authorId:AUTHOR});
 const impact={downstream:candidate.id,source_digest:digest(raw),status:'settled',budget:60,
  paid_points:'40',returned_points:'20'};
 const upfront={digest:digest(raw),evidence:JSON.parse(raw),status:'credited',award_budget:'300',
  credited_points:'240',initial_paid:'240',impact_reserve:'60',reserve_returned:'0',reserve_settled:false};
 assert.equal(requireOpenRecord(upfront,raw).credited_points,'240');
 assert.throws(()=>requireOpenRecord(upfront,raw,{settledImpact:impact}),/reserve settlement do not agree/);
 const final={...upfront,credited_points:'260',reserve_returned:'20',reserve_settled:true};
 assert.equal(requireOpenRecord(final,raw,{settledImpact:impact}).credited_points,'260');
 assert.throws(()=>requireOpenRecord(final,raw,{settledImpact:{...impact,source_digest:hash('e')}}),/reserve settlement do not agree/);
});


test('finalized unresolved consensus leaves a saved claim ineligible for automatic scheduling',async()=>{
 const {problem,claim,candidate,pr}=await fixture();
 const report={id:candidate.id,commentId:COMMENT,commentCreatedAt:CREATED,contract:claim.contract,chainId:claim.chainId,
  repository:claim.repository,pr:PR,head:claim.head,base:claim.base,claim:candidate.envelope,status:'submitted'};
 const observed=JSON.parse(fs.readFileSync(new URL('fixtures/studio-consensus-outcomes.json',import.meta.url))).modernUndetermined;
 let error;try{verifyFinalizedOutcome(observed);}catch(caught){error=caught;}
 assert.equal(error.code,'STUDIO_FINALIZED_OUTCOME_INVALID');
 report.blockedConsensus=blockedOpenConsensus(error);
 assert.equal(report.blockedConsensus,true);
 assert.equal(eligibleOpenClaim({candidate,pr,deployment:problem.deployment,canonicalHead:claim.base,report}),false);
 assert.equal(blockedOpenConsensus(Error('Transaction VALIDATORS_TIMEOUT: hash')),true);
 assert.equal(blockedOpenConsensus(Error('Temporary RPC outage')),false);
});


test('full Lean evidence binds source, semantic statement, pins and every kernel',async t=>{
 const f=await fixture();
 const b={version:2,imports:['Mathlib.Data.Int.Basic'],source:'namespace Contribution\ntheorem result (n : Int) : n = n := rfl\nend Contribution\n',theorem:'Contribution.result',dependencies:[]};
 validateFullLeanBundle(b);
 const artifactText=json(b),bundleHash=sha256(artifactText),canonical_semantics={type:['forall','Int',['Eq','Int',0,0]],definitions:[]};
 f.problem.policy={...f.problem.policy,version:6,toolchain:FULL_LEAN.toolchain,allowed_axioms:FULL_LEAN.axioms,mathlib:{repository:'leanprover-community/mathlib4',commit:FULL_LEAN.mathlibCommit},checker:FULL_LEAN.checker};
 f.problem.policyHash=sha256(json(f.problem.policy));f.claim.policy=f.problem.policyHash;
 const result={...f.result,policy:f.problem.policyHash,toolchain:FULL_LEAN.toolchain,bundle_hash:bundleHash,artifact_hash:bundleHash,proof_hash:sha256(b.source),theorem:`B_${bundleHash}.Contribution.result`,formal_statement:'forall (n : Int), Eq Int n n',canonical_semantics,statement_hash:sha256(canonical_semantics),proposition_hash:sha256('forall (n : Int), Eq Int n n'),legacy_adapters:{},full_kernel:{version:1,lean_commit:FULL_LEAN.leanCommit,mathlib_commit:FULL_LEAN.mathlibCommit,export_hash:hash('a'),baseline_hash:hash('b'),checker_set:['leanchecker','leanchecker-paranoid','lean4lean','nanoda','con-leche','con-ron']}};
 // Exercise both the Actions artifact reader and the contract evidence projection.
 // The byte fixtures come from de68e36 (EthLib@7e6e4b91 / PRIOR_V7_LIBRARIES) with the same deterministic test signer.
 for(const version of [6,7]){
  const policy={...f.problem.policy,version,...(version===7?{libraries:PRIOR_V7_LIBRARIES}:{})};
  const policyHash=sha256(json(policy));
  const problem={...f.problem,policy,policyHash,deployment:{...f.problem.deployment,policyHash}};
  const claim={...f.claim,policy:policyHash};
  const candidate=await readOpenClaimComment({comment:await signedComment(claim),problem,commentId:COMMENT});
  const base={...f.attestation.evidence,...result,policy:policyHash,claim_digest:digest(claim),proof:artifactText,
   ...(version===7?{full_kernel:{...result.full_kernel,libraries:PRIOR_V7_LIBRARIES},export_closure_hash:hash('e'),
    dependency_statement_hashes:{},dependency_export_closure_hashes:{}}:{})};
  const historic=await signedAttestation(base,claim);
  const vars=Object.fromEntries(intakeChecks.map(k=>['OPEN_INTAKE_'+k.toUpperCase(),'off']));
  const opts={problem,submission:f.submission,result:{...base},staticCheck:staticIntake(b,vars),env:vars};
  await finishFormalIntake(opts);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'intake-envelope-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const env={...vars,PREVERIFY_OUT_DIR:dir,PREVERIFY_PLAN_FILE:path.join(dir,'plan.json')};
  fs.writeFileSync(env.PREVERIFY_PLAN_FILE,JSON.stringify({candidate,authorId:AUTHOR}));
  await preverifyVerify({problem,env,github:{pr:async()=>f.pr},run:()=>signedAttestation(opts.result,claim)});
  const bytes=fs.readFileSync(path.join(dir,'preverify.json'));
  const golden=new URL('./fixtures/full-lean/intake/main-preverify-v'+version+'.json',import.meta.url);
  assert.deepEqual(bytes,fs.readFileSync(golden));
  const old=JSON.parse(bytes),binding={problem,candidate,authorId:AUTHOR};
  assert.deepEqual((await verifyPreverifyEnvelope(old,binding)).attestation,historic);
  const intake={static:{status:'pass'},probe:'unavailable',duplicate:{status:'no-indexed-match'}};
  const attestation=await signedAttestation({...base,intake},claim);
  assert.equal((await verifyPreverifyEnvelope({...old,attestation},binding)).attestation.evidence.intake.probe,'unavailable');
  assert.equal(await openEvidenceJSON({...binding,attestation}),await openEvidenceJSON({...binding,attestation:historic}));
  // Newly constructed formal evidence with an available intake probe includes compact intake_automation in context.
  const closedIntake={static:{status:'pass'},probe:'available',parts:{fallen:1,total:1,by_tactic:{simp_all:1},threshold:0.5,status:'finding'}};
  const closedAtt=await signedAttestation({...base,intake:closedIntake},claim);
  const closedEvidence=await openEvidenceJSON({...binding,attestation:closedAtt});
  assert.equal(JSON.parse(JSON.parse(closedEvidence).context).intake_automation,'1/1 closed (simp_all)');
  // Replaying that newly constructed evidence stays byte-identical.
  assert.equal(await openEvidenceJSON({...binding,attestation:closedAtt,cached:closedEvidence}),closedEvidence);
  // Zero-closed probe renders "0/1 closed" without trailing parens.
  const openIntake={static:{status:'pass'},probe:'available',parts:{fallen:0,total:1,by_tactic:{},threshold:0.5,status:'pass'}};
  const openAtt=await signedAttestation({...base,intake:openIntake},claim);
  assert.equal(JSON.parse(JSON.parse(await openEvidenceJSON({...binding,attestation:openAtt})).context).intake_automation,'0/1 closed');
  // Replaying an already-registered legacy cached evidenceJSON (created without intake_automation) stays byte-identical!
  const legacyCached=await openEvidenceJSON({...binding,attestation:historic});
  assert.equal(await openEvidenceJSON({...binding,attestation:closedAtt,cached:legacyCached}),legacyCached);
 }
 const options={...f,artifactText};
 assert.equal(validateOpenResult(result,options),result);
 const large={...result,formal_statement:'theorem : '+'T'.repeat(32758)};large.proposition_hash=sha256(large.formal_statement);
 assert.equal(validateOpenResult(large,options),large);
 const oversized={...large,formal_statement:large.formal_statement+'T'};oversized.proposition_hash=sha256(oversized.formal_statement);
 assert.throws(()=>validateOpenResult(oversized,options),/semantic statement/);

 for(const mutate of [
  r=>r.full_kernel.checker_set.pop(),r=>r.full_kernel.mathlib_commit=commit('0'),
  r=>r.full_kernel.baseline_hash='',r=>r.canonical_semantics.type=['True'],
  r=>r.formal_statement='False',r=>r.proof_hash=hash('c'),r=>r.theorem='True',
  r=>r.axioms=['sorryAx'],r=>r.production_verified=false,
  r=>delete r.legacy_adapters,r=>r.legacy_adapters=null,r=>r.legacy_adapters[hash('f')]={version:1},
 ]){const changed=structuredClone(result);mutate(changed);assert.throws(()=>validateOpenResult(changed,options));}
 f.problem.policy.version=5;
 assert.throws(()=>validateOpenResult(result,options),/activated Mathlib policy/);
});

test('modern reports require exact reviewed adapters for root and transitive dependency bundles',async()=>{
 const manifestBytes=fs.readFileSync(new URL('../lean/full_lean/legacy_adapters.json',import.meta.url));
 const entry=JSON.parse(manifestBytes).adapters[0];
 const disclosure={[entry.bundle_hash]:{version:1,original_proof_hash:entry.original_proof_hash,
  compiled_proof_hash:entry.compiled_proof_hash,reason:entry.reason,manifest_hash:sha256(manifestBytes)}};
 const historical=fs.readFileSync(new URL('fixtures/full-lean/c-legacy.json',import.meta.url),'utf8');
 assert.equal(sha256(historical),entry.bundle_hash);
 for(const rootAdapter of [true,false]){
  const artifactText=rootAdapter?historical:json(formalBundle([{id:A,bundle_hash:hash('a')}]));
  const bundle=JSON.parse(artifactText),f=await fixture({dependencies:bundle.dependencies});
  f.problem.policy={...f.problem.policy,version:6,toolchain:FULL_LEAN.toolchain,allowed_axioms:FULL_LEAN.axioms};
  f.problem.policyHash=sha256(json(f.problem.policy));f.claim.policy=f.problem.policyHash;
  const canonical_semantics={type:['True'],definitions:[]},bundleHash=sha256(artifactText);
  const result={...f.result,policy:f.problem.policyHash,toolchain:FULL_LEAN.toolchain,
   bundle_hash:bundleHash,artifact_hash:bundleHash,proof_hash:sha256(bundle.proof),theorem:`B_${bundleHash}.result`,
   formal_statement:'True',proposition_hash:sha256('True'),canonical_semantics,statement_hash:sha256(canonical_semantics),
   legacy_adapters:structuredClone(disclosure),full_kernel:{version:1,lean_commit:FULL_LEAN.leanCommit,
    mathlib_commit:FULL_LEAN.mathlibCommit,export_hash:hash('a'),baseline_hash:hash('b'),
    checker_set:['leanchecker','leanchecker-paranoid','lean4lean','nanoda','con-leche','con-ron']}};
  // The adapter can occur below a direct dependency, so validate the entire authenticated closure.
  if(!rootAdapter){result.dependency_bundle_hashes[B]=entry.bundle_hash;result.dependency_artifact_hashes[B]=entry.bundle_hash;}
  const options={...f,artifactText,closure:Object.entries(result.dependency_bundle_hashes).map(([id,hash])=>({id,bundle_hash:hash,artifact_hash:hash}))};
  assert.equal(validateOpenResult(result,options),result);
  for(const mutate of [
   r=>delete r.legacy_adapters,r=>r.legacy_adapters={},
   r=>r.legacy_adapters[entry.bundle_hash].original_proof_hash=hash('c'),
   r=>r.legacy_adapters[entry.bundle_hash].compiled_proof_hash=hash('c'),
   r=>r.legacy_adapters[entry.bundle_hash].manifest_hash=hash('c'),
   r=>r.legacy_adapters[entry.bundle_hash].reason='Caller supplied reason',
   r=>r.legacy_adapters[entry.bundle_hash].version=2,
   r=>r.legacy_adapters[entry.bundle_hash].extra=true,
   r=>r.legacy_adapters[hash('f')]=structuredClone(disclosure[entry.bundle_hash]),
  ]){const changed=structuredClone(result);mutate(changed);assert.throws(()=>validateOpenResult(changed,options),/Legacy adapter disclosure/);}
  if(!rootAdapter){
   const changed=structuredClone(result);delete changed.dependency_bundle_hashes[B];delete changed.dependency_artifact_hashes[B];
   assert.throws(()=>validateOpenResult(changed,{...options,closure:undefined}),/Legacy adapter disclosure/);
   changed.legacy_adapters={};assert.equal(validateOpenResult(changed,{...options,closure:undefined}),changed);
  }
 }
});

test('full Lean bundle blocks path/config injection while allowing ordinary source syntax',()=>{
 const base={version:2,imports:['Mathlib.Tactic.Ring'],source:'-- ordinary source\ninductive Bit where | zero | one\ntheorem result : True := by trivial',theorem:'result',dependencies:[]};
 assert.equal(validateFullLeanBundle(base),base);
 for(const override of [{imports:['Mathlib']},{imports:['Mathlib.../file']},{imports:['Mathlib.Tactic.Ring','Mathlib.Tactic.Ring']},{theorem:'result; command'},{source:''},{lakefile:'run me'},{dependencies:[{id:'x',bundle_hash:hash('a')},{id:'x',bundle_hash:hash('b')}]}])assert.throws(()=>validateFullLeanBundle({...base,...override}));
});

test('only the same PR author can select a saved current review for a hash-bound retry',async()=>{
 const {problem,claim,candidate,comment,pr}=await fixture(), d=problem.deployment, txHash='0x'+hash('a');
 const report={id:candidate.id,commentId:COMMENT,commentCreatedAt:CREATED,contract:d.contract,chainId:d.chainId,
  repository:d.repository,pr:PR,head:claim.head,base:claim.base,claim:candidate.envelope,status:'submitted',blockedConsensus:true,
  record:{round:0},transactions:{'adjudicate-r0':{hash:txHash}}};
 const github={repository:claim.repository,branchHead:async()=>claim.base,pr:async()=>pr,request:async()=>comment};
 const event={action:'created',issue:{pull_request:{},number:PR},comment:{id:COMMENT+1,user:{id:AUTHOR},body:'Open-Mathematics-Retry: '+COMMENT+' '+txHash}};
 const input={github,problem,event,eventName:'issue_comment',readEvidence:async file=>file==='index.json'?{entries:[]}:report};
 assert.equal((await selectOpenClaim(input))?.retryHash,txHash);
 for(const change of [{comment:{...event.comment,user:{id:AUTHOR+1}}},{issue:{...event.issue,number:PR+1}},
  {comment:{...event.comment,body:'Open-Mathematics-Retry: '+COMMENT+' 0x'+hash('c')}}])
  assert.equal(await selectOpenClaim({...input,event:{...event,...change}}),null);
 assert.equal(await selectOpenClaim({...input,github:{...github,pr:async()=>({...pr,head:{sha:commit('b')}})}}),null);
});

test('wallet request gates comment events, wake hints and scheduled retries at selection and execution',async()=>{
 const {authorizeWalletWork}=await import('../github/open-worker.mjs');
 const {problem,claim,candidate,comment,pr}=await fixture(),d=problem.deployment,prior='0x'+hash('a');
 const github={repository:claim.repository,branchHead:async()=>claim.base,pr:async()=>pr,request:async()=>comment};
 const signedEvent={action:'created',issue:{pull_request:{},number:PR},comment:{id:COMMENT}};
 const wakeEvent={...signedEvent,comment:{id:COMMENT+1,body:'Open-Mathematics-Process: '+COMMENT}};
 const intake={has:async()=>false,canRetry:async()=>false,contract:address('7')};
 const input={github,problem,intake,eventName:'issue_comment',readEvidence:async()=>null};
 for(const event of [signedEvent,wakeEvent])assert.equal(await selectOpenClaim({...input,event,wait:async()=>{}}),null);
 await assert.rejects(authorizeWalletWork({intake,candidate,report:{transactions:{}}}),/finalized Studio submission/);
 intake.has=async item=>item.claim.wallet===claim.wallet;
 assert.equal((await selectOpenClaim({...input,event:wakeEvent})).id,candidate.id);
 const report={id:candidate.id,commentId:COMMENT,commentCreatedAt:CREATED,contract:d.contract,chainId:d.chainId,
  repository:d.repository,pr:PR,head:claim.head,base:claim.base,claim:candidate.envelope,status:'submitted',blockedConsensus:true,
  record:{round:0,status:'submitted'},transactions:{register:{hash:'0x'+hash('d')},'adjudicate-r0':{hash:prior}}};
 const readEvidence=async file=>file==='index.json'?{entries:[{id:candidate.id,commentId:COMMENT,chainId:d.chainId,contract:d.contract,repository:d.repository,status:'submitted'}]}:report;
 intake.has=async(item,attempt)=>item.commentId===COMMENT&&attempt===prior;
 assert.equal(await authorizeWalletWork({intake,candidate,report,requestedRetry:prior}),false); // legacy registration, recovery only
 assert.deepEqual(report.walletIntake.retries,[prior]);
 await assert.rejects(authorizeWalletWork({intake,candidate,report,requestedRetry:'0x'+hash('e')}),/finalized request for this retry/);
 assert.equal(await selectOpenClaim({...input,readEvidence,event:wakeEvent}),null);
 intake.canRetry=async(item,h,round)=>item.id===candidate.id&&h===prior&&round===0;
 const scheduled=await selectOpenClaim({...input,eventName:'schedule',readEvidence});
 assert.equal(scheduled.retryHash,prior);
 assert.equal((await selectOpenClaim({...input,event:wakeEvent,readEvidence})).retryHash,prior);
});

test('a signed comment wakes its own worker even when the wallet transaction finalizes later',async()=>{
 const {problem,claim,candidate,comment,pr}=await fixture();
 const github={repository:claim.repository,branchHead:async()=>claim.base,pr:async()=>pr,request:async()=>comment};
 let reads=0,waits=0;
 const selected=await selectOpenClaim({github,problem,eventName:'issue_comment',
  event:{action:'created',issue:{pull_request:{},number:PR},comment:{id:COMMENT}},
  readEvidence:async()=>null,intake:{has:async item=>{assert.equal(item.id,candidate.id);return ++reads===3;}},
  wait:async ms=>{assert.equal(ms,20000);waits++;}});
 assert.equal(selected.commentId,COMMENT);
 assert.deepEqual([reads,waits],[3,2]);
});

test('worker restarts only for temporary failures and preserves pre-verification work for the periodic sweep',async()=>{
 const {recoverResearchOperation}=await import('../github/research-recovery.mjs');
 const report={transactions:{}};
 const transport=new TypeError('fetch failed');
 assert.equal(openClaimFailureOutcome(report,transport).status,'verifying');
 assert.equal(openClaimFailureOutcome(report,Error('Isolated verifier rejected: invalid proof')).status,'invalid');
 const waits=[];
 await assert.rejects(recoverResearchOperation(async()=>{throw transport;},{wait:async ms=>waits.push(ms),warn:()=>{}}),/fetch failed/);
 assert.deepEqual(waits,[15000,45000]);
 const daily=Object.assign(Error('Rate limit exceeded: 100000 requests per day'),{code:-32029,data:{retry_after_seconds:6}});
 assert.equal(openClaimFailureOutcome(report,daily).status,'verifying');
 await assert.rejects(recoverResearchOperation(async()=>{throw daily;},{wait:()=>assert.fail('unexpected wait')}),err=>err===daily);
 for(const err of [Error('UNDETERMINED'),Error('Finalized execution failed'),Error('GitHub 403'),
  Error('Claim digest, signature or comment identity mismatch'),Error('Isolated verifier rejected: fetch failed'),
  Object.assign(Error('Rate limited'),{code:-32029,data:{retry_after_seconds:3600}}),daily]){
  let attempts=0;
  await assert.rejects(recoverResearchOperation(async()=>{attempts++;throw err;},{wait:()=>assert.fail('unexpected wait')}));
  assert.equal(attempts,1);
 }
});

test('periodic recovery checks for new wallet submissions ahead of a blocked merged reserve',async()=>{
 const {problem,claim,candidate,comment,pr}=await fixture();
 const old={id:'pr-1-aaaaaaaaaaaa-bbbbbbbbbbbb',status:'credited',needsResume:true,commentId:1,
  chainId:claim.chainId,contract:claim.contract,repository:claim.repository};
 const github={repository:claim.repository,branchHead:async()=>claim.base,pr:async()=>pr,request:async path=>{
  if(path.startsWith('/pulls?'))return [pr];
  if(path.startsWith('/issues/'+PR+'/comments?'))return [comment];
  assert.fail('Unexpected request: '+path);
 }};
 const result=await selectOpenClaim({github,problem,eventName:'schedule',
  readEvidence:async path=>path==='index.json'?{entries:[old]}:null,intake:{has:async()=>true}});
 assert.equal(result.id,candidate.id);
});

test('failed-run recovery rebinds only its own unfinished signed wallet request',async()=>{
 const {problem,claim,candidate,comment,pr}=await fixture();
 const repository={full_name:claim.repository};
 const workflow_run={id:123,head_repository:repository,path:'.github/workflows/research.yml',head_branch:'main',conclusion:'failure'};
 const event={action:'completed',repository,workflow_run};
 const report={id:candidate.id,commentId:COMMENT,commentCreatedAt:CREATED,claim:candidate.envelope,contract:claim.contract,
  chainId:claim.chainId,repository:claim.repository,pr:PR,head:claim.head,base:claim.base,transactions:{},status:'verifying',
  run:'https://github.com/'+claim.repository+'/actions/runs/123',error:'fetch failed'};
 const entry={...report,needsResume:true};
 const github={repository:claim.repository,branchHead:async()=>claim.base,pr:async()=>pr,request:async()=>comment};
 const select=(options={},patch={})=>selectOpenClaim({github,problem,event,eventName:'workflow_run',intake:{has:async()=>true},
  readEvidence:async path=>path==='index.json'?{entries:[entry]}:{...report,...patch},...options});
 assert.equal((await select()).commentId,COMMENT);
 assert.equal((await select({eventName:'push',event:{repository,ref:'refs/heads/main'}})).id,candidate.id);
 assert.equal((await select({}, {error:'service disconnected',temporaryFailure:true})).id,candidate.id);
 const merged={...pr,state:'closed',merged:true};
 const legacy={...report,status:'credited',record:{status:'credited',reserve_settled:false},
  transactions:{register:{hash:'0x'+hash('1')}},error:'Studio history HTTP 503',temporaryFailure:false};
 const selectLegacy=(patch={})=>select({github:{...github,pr:async()=>merged},
  readEvidence:async file=>file==='index.json'?{entries:[{...entry,status:'credited'}]}:{...legacy,...patch}});
 assert.equal((await selectLegacy())?.commentId,COMMENT);
 for(const patch of [{blockedConsensus:true},{completedAt:CREATED},{error:'Studio history HTTP 403'},
  {error:'Finalized execution failed: Studio history HTTP 503'}])assert.equal(await selectLegacy(patch),null);
 const checkpoint={error:undefined,walletIntake:{submitted:true,commentId:COMMENT,pr:PR,wallet:claim.wallet}};
 assert.equal((await select({},checkpoint)).commentId,COMMENT);
 assert.equal(await select({intake:{has:async()=>false}},checkpoint),null);
 for(const changed of [{attestation:{}},{transactions:{register:{}}},{blockedConsensus:true},{temporaryFailure:false},
    {walletIntake:{...checkpoint.walletIntake,commentId:COMMENT+1}}])
  assert.equal(await select({},{...checkpoint,...changed}),null);
 for(const patch of [{id:124},{head_branch:'research'},{head_repository:{full_name:'Other/fork'}},
  {path:'.github/workflows/other.yml'},{conclusion:'success'},{conclusion:'cancelled'}]){
  assert.equal(await select({event:{...event,workflow_run:{...workflow_run,...patch}}}),null);
 }
 for(const patch of [{completedAt:CREATED},{blockedConsensus:true},{error:'execution failed'},{temporaryFailure:false},
  {run:'https://github.com/'+claim.repository+'/actions/runs/999'},{head:commit('b')}]){
  assert.equal(await select({},patch),null);
 }
 assert.equal(await select({intake:{has:async()=>false}}),null);
});

test('the normal protected worker retrieves a failed run from its own repository before recovery',async()=>{
 const {recoverySelectionEvent}=await import('../github/open-select.mjs');
 const github={repository:'Owner/problem',request:async path=>{assert.equal(path,'/actions/runs/42');return {id:42,event:'issue_comment'};}};
 const dispatch=(target,extra={})=>recoverySelectionEvent(github,'workflow_dispatch',{inputs:{recover_run:target,...extra}});
 assert.deepEqual(await dispatch('42'),{eventName:'workflow_run',event:{repository:{full_name:'Owner/problem'},action:'completed',workflow_run:{id:42,event:'issue_comment'}}});
 assert.deepEqual(await dispatch('deployment'),{eventName:'push',event:{repository:{full_name:'Owner/problem'},ref:'refs/heads/main'}});
 for(const value of ['0','../runs/42','42.3','9007199254740992'])await assert.rejects(dispatch(value),/Invalid/);
 await assert.rejects(dispatch('42',{comment_id:'1'}),/mutually exclusive/);
 github.request=async()=>({id:42,event:'workflow_dispatch',display_title:'Automatic research recovery'});
 await assert.rejects(dispatch('42'),/Invalid/);
});

test('checkpoint the finalized wallet request before slow checks and resume its exact comment on outage',async()=>{
 const candidate={claim:{wallet:contributor.address,pr:PR},commentId:COMMENT};
 const report={transactions:{}},saved=[];
 const outage=new TypeError('fetch failed');
 const prepare=has=>prepareWalletWork({candidate,report,newReport:true,
  intake:{contract:address('4'),has:async()=>has},
  save:async()=>saved.push(structuredClone(report)),
  verifyLedger:async()=>{assert.equal(saved[0].walletIntake.commentId,COMMENT);throw outage;},
 });
 await assert.rejects(prepare(false),/finalized Studio submission/);
 assert.equal(saved.length,0);
 await assert.rejects(prepare(true),err=>err===outage);
 assert.equal(saved.length,2);
 assert.equal(saved[1].temporaryFailure,true);
 assert.equal(saved[1].walletIntake.wallet,contributor.address);
 assert.deepEqual(saved[1].transactions,{});
});

test('isolated verification leaves the worker event loop available for network I/O',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pnp-test-verifier-'));
 const execPath=process.execPath;
 t.after(()=>{process.execPath=execPath;fs.rmSync(root,{recursive:true,force:true});});
 // verifierRun always runs this checkout's open-verify.mjs; a wrapper "node" substitutes the stub.
 const script=path.join(root,'stub-verify.mjs'),node=path.join(root,'node');
 fs.writeFileSync(node,`#!/bin/sh\nexec ${JSON.stringify(execPath)} ${JSON.stringify(script)}\n`,{mode:0o755});
 process.execPath=node;
 fs.writeFileSync(script,"process.stdout.write(JSON.stringify({checked:true}));");
 const problem={root,policy:{version:6},deployment:{repository:'Owner/problem'}};
 const candidate={envelope:{},commentId:COMMENT,createdAt:CREATED};
 let responsive=false;
 setImmediate(()=>{responsive=true;});
 assert.deepEqual(await verifierRun(problem,candidate,root),{checked:true});
 assert.equal(responsive,true);
 fs.writeFileSync(script,"console.error('fetch failed');process.exitCode=1;");
 await assert.rejects(verifierRun(problem,candidate,root),{code:'RESEARCH_NETWORK'});
 fs.writeFileSync(script,"console.error('SDK RPC error');console.error('Studio read temporarily unavailable');process.exitCode=75;");
 await assert.rejects(verifierRun(problem,candidate,root),error=>{
  assert.equal(error.code,'STUDIO_READ_BUSY');
  assert.equal(openClaimFailureOutcome({transactions:{}},error).status,'verifying');
  return true;
 });
 fs.writeFileSync(script,"console.error('Studio read temporarily unavailable');process.exitCode=1;");
 await assert.rejects(verifierRun(problem,candidate,root),/Proof verifier rejected/);
 fs.writeFileSync(script,"console.error('Isolated verifier rejected: Proof reference reduction budget exceeded');process.exitCode=1;");
 await assert.rejects(verifierRun(problem,candidate,root),/Proof verifier rejected: Isolated verifier rejected: Proof reference reduction budget exceeded/);
 fs.writeFileSync(script,"console.error('Isolated verifier rejected: Isolated stage rejected input: Proof reference reduction budget exceeded');process.exitCode=1;");
 await assert.rejects(verifierRun(problem,candidate,root),error=>{
  assert.equal(error.code,'DEPENDENCY_AUDIT_LIMIT');
  assert.equal(openClaimFailureOutcome({transactions:{}},error).status,'dependency-audit-pending');
  assert.equal(openClaimFailureOutcome({transactions:{register:{hash:'saved'}}},error).status,'registration-pending');
  return true;
 });
});

test('failed reserve payment requires a verified failure and the original native route',async()=>{
 const route=hash('a'), receipt={hash:'0x'+hash('b')}, impact={round:0,routing_revision:0,route_commitments_hash:route};
 const stage='settle-impact-r0', transactions={[stage]:{hash:receipt.hash,failedReceipt:receipt}};
 for(const recoverOnly of [false,true]){
  const calls=[];
  await settleOpenImpact({id:'result',impact,transactions,recoverOnly,tx:async(...args)=>{
   calls.push(args);
   if(args[0]===stage)throw new FinalizedExecutionError(receipt);
  }});
  assert.deepEqual(calls,[[stage,'settle_impact',['result',0],true],
   [stage+'-route0-'+route,'settle_impact_routed',['result',0,0,route],recoverOnly]]);
 }
 for(const failure of [Error('Undetermined'),new FinalizedExecutionError({hash:'0x'+hash('c')})]){
  const calls=[];
  await assert.rejects(settleOpenImpact({id:'result',impact,transactions,tx:async(...args)=>{
   calls.push(args);throw failure;
  }}),error=>error===failure);
  assert.equal(calls.length,1);
 }
 const calls=[];
 await settleOpenImpact({id:'result',impact,transactions:{},tx:async(...args)=>calls.push(args)});
 assert.deepEqual(calls,[[stage,'settle_impact',['result',0],false]]);
});

const creditedNative=(id,{author=AUTHOR,kind='formal',claim='Bounded natural number lemma about controlled fixtures',direction='Reusable bounded proof components'}={})=>
 ({status:'credited',evidence:{id,github_author_id:String(author),evidence_kind:kind,claim,research_direction:direction,context:JSON.stringify({title:'Prior '+id})}});
const indexEntry=(deployment,id,changes={})=>({id,status:'credited',repository:deployment.repository,chainId:deployment.chainId,contract:deployment.contract,evidenceKind:'formal',...changes});

test('related contributions are supplied to the jury and a saved selection survives resume',async()=>{
 const {problem,candidate,attestation}=await fixture({note:true});
 const d=problem.deployment;
 const records={[A]:creditedNative(A),[B]:creditedNative(B,{author:99}),'pr-3-cccccccccccc-333333333333':creditedNative('pr-3-cccccccccccc-333333333333',{author:99,claim:'Unrelated graph colouring',direction:'Spectral sparsification'})};
 const entries=[indexEntry(d,A),indexEntry(d,B),indexEntry(d,'pr-3-cccccccccccc-333333333333'),indexEntry(d,'pr-4-dddddddddddd-444444444444',{status:'rejected'}),
  indexEntry(d,'pr-5-eeeeeeeeeeee-555555555555',{contract:address('7')}),indexEntry(d,candidate.id)];
 const reads=[];
 const related=await prepareOpenPriorContext({attestation,candidate,authorId:AUTHOR,deployment:d,entries,
  native:async(method,[id])=>{assert.equal(method,'get');reads.push(id);if(!records[id])throw Error('unknown contribution');return records[id];},
  skipError:error=>error.message==='unknown contribution'});
 assert.deepEqual(reads,[A,B,'pr-3-cccccccccccc-333333333333',candidate.id]);
 assert.deepEqual(related,[A,B]);
 const raw=await openEvidenceJSON({problem,candidate,attestation,authorId:AUTHOR,relatedContributions:related});
 assert.deepEqual(JSON.parse(raw).related_contributions,[A,B]);
 // Resuming a saved report reuses its saved selection even if a fresh selection would differ.
 assert.equal(await openEvidenceJSON({problem,candidate,attestation,authorId:AUTHOR,cached:raw,relatedContributions:[]}),raw);
 assert.equal(await openEvidenceJSON({problem,candidate,attestation,authorId:AUTHOR,cached:raw,relatedContributions:[B]}),raw);
 // Reports saved before this change carry an empty list and must still resume unchanged.
 const legacy=await openEvidenceJSON({problem,candidate,attestation,authorId:AUTHOR});
 assert.deepEqual(JSON.parse(legacy).related_contributions,[]);
 assert.equal(await openEvidenceJSON({problem,candidate,attestation,authorId:AUTHOR,cached:legacy,relatedContributions:[A]}),legacy);
});

test('the worker refuses a second credited research note from the same GitHub account before registration',async()=>{
 const {problem,candidate,attestation}=await fixture({note:true});
 const d=problem.deployment,noteId='pr-6-ffffffffffff-666666666666';
 const entries=[indexEntry(d,A),indexEntry(d,noteId,{evidenceKind:'research-note'})];
 const native=async(_,[id])=>id===noteId?creditedNative(id,{kind:'research-note'}):creditedNative(id);
 await assert.rejects(prepareOpenPriorContext({attestation,candidate,authorId:AUTHOR,deployment:d,entries,native}),
  error=>error.code==='NOTE_ACCOUNT_LIMIT'&&error.message.includes(`already credited in ${noteId}`)&&/at most 1 credited non-formal research note per track/.test(error.message));
 // Another author's note and this author's formal work never block a first note.
 const other=async(_,[id])=>id===noteId?creditedNative(id,{kind:'research-note',author:99}):creditedNative(id);
 assert.deepEqual(await prepareOpenPriorContext({attestation,candidate,authorId:AUTHOR,deployment:d,entries,native:other}),[A,noteId]);
 // An unconfirmed index claim does not count: the record must be credited on chain.
 const pending=async(_,[id])=>id===noteId?{...creditedNative(id,{kind:'research-note'}),status:'provisional'}:creditedNative(id);
 assert.deepEqual(await prepareOpenPriorContext({attestation,candidate,authorId:AUTHOR,deployment:d,entries,native:pending}),[A]);
 // Transient read failures propagate so the run resumes instead of skipping the cap.
 await assert.rejects(prepareOpenPriorContext({attestation,candidate,authorId:AUTHOR,deployment:d,entries,
  native:async()=>{throw Error('GitHub 503');},skipError:error=>error.message!=='GitHub 503'}),/GitHub 503/);
 // Formal submissions by the same author remain unlimited.
 const formal=await fixture();
 assert.deepEqual(await prepareOpenPriorContext({attestation:formal.attestation,candidate:formal.candidate,authorId:AUTHOR,deployment:d,entries,native}),[A,noteId]);
});

const priorDeployment={protocolVersion:6,repository:'Owner/problem',chainId:61999,contract:address('9'),policyHash:hash('d')};
const priorEntries=(start,d=priorDeployment)=>Array.from({length:12},(_,i)=>indexEntry(d,`prior-${start+i}`));
const priorAttestation=kind=>({evidence:{evidence_kind:kind,submission:{title:'Reusable bounded components'}}});

test('a pipeline drain reuses overlapping priors in current index order and starts cold on a new drain',async()=>{
 const first=priorEntries(1),next=[priorEntries(13)[0],...first.slice(0,11)];
 const scans=[first,next,next],uncachedReads=[],cachedReads=[];
 const load=(entries,reads,priorCache)=>prepareOpenPriorContext({deployment:priorDeployment,entries,priorCache,
  attestation:priorAttestation('formal'),candidate:{id:'next'},authorId:AUTHOR,
  native:async(method,[id])=>{assert.equal(method,'get');reads.push(id);return creditedNative(id);}});
 const executor=()=>drainClaimExecutor({pipeline:true,problem:{deployment:priorDeployment}},({commentId,priorCache})=>
  load(scans[commentId-1],cachedReads,priorCache));
 const execute=executor();
 for(const [i,entries] of scans.entries()){
  assert.deepEqual(await execute({commentId:i+1}),await load(entries,uncachedReads));
 }
 assert.equal(uncachedReads.length,36);
 assert.deepEqual(cachedReads,[...first.map(e=>e.id),next[0].id]);
 assert.deepEqual(await executor()({commentId:2}),next.map(e=>e.id));
 assert.deepEqual(cachedReads.slice(13),next.map(e=>e.id));
});

test('compact V6 headers select the same related IDs with and without cached projections',async()=>{
 const deployment=priorDeployment,priorCache=createOpenPriorCache(deployment),entries=priorEntries(1).slice(0,3);
 const ids=entries.map(e=>e.id),reads=[];
 const native=async(_,[id])=>{
  reads.push(id);
  const author=id===ids[0]?99:AUTHOR;
  return {status:'credited',digest:hash('c'),evidence_digest:hash('c'),
   evidence:{id,github_author_id:String(author),evidence_kind:'formal',kind:'lemma'},
   prior_card:{id,claim:'Reusable bounded components',formal_statement:'∀ n : Nat, n = n',evidence_kind:'formal'}};
 };
 const load=cache=>prepareOpenPriorContext({deployment,entries,native,priorCache:cache,
  attestation:priorAttestation('formal'),candidate:{id:'next'},authorId:AUTHOR});
 // Compact V6 headers read prior_card claim/formal_statement: same-author IDs first, then cross-author overlap.
 const expected=[...ids.slice(1),ids[0]];
 assert.deepEqual(await load(),expected);
 assert.deepEqual(await load(priorCache),expected);
 assert.deepEqual(await load(priorCache),expected);
 assert.deepEqual(reads,[...ids,...ids]);
});

test('the prior cache belongs to one chain, ledger, repository and policy and retains only two windows',async()=>{
 const priorCache=createOpenPriorCache(priorDeployment),first=priorEntries(1);
 const reads=[];
 const load=(deployment,entries)=>prepareOpenPriorContext({deployment,entries,priorCache,
  attestation:priorAttestation('ratchet'),candidate:{id:'next'},authorId:AUTHOR,
  native:async(_,[id])=>{reads.push(id);return creditedNative(id);}});
 await load(priorDeployment,first);
 for(const changes of [{chainId:1},{contract:address('8')},{repository:'Other/problem'},{policyHash:hash('e')},{protocolVersion:5}]){
  const deployment={...priorDeployment,...changes};
  reads.length=0;
  assert.deepEqual(await load(deployment,priorEntries(1,deployment)),first.map(e=>e.id));
  assert.deepEqual(reads,first.map(e=>e.id));
 }
 reads.length=0;
 await load({...priorDeployment},first);
 assert.deepEqual(reads,[]);
 await load(priorDeployment,priorEntries(13));
 await load(priorDeployment,priorEntries(25));
 const stored=priorCache(priorDeployment);
 assert.equal(stored.size,24);
 const projection=stored.get('prior-25');
 assert.ok(Object.isFrozen(projection));
 assert.deepEqual(Object.keys(projection),['id','status','github_author_id','evidence_kind','title','claim','research_direction']);
 reads.length=0;
 await load(priorDeployment,first);
 assert.deepEqual(reads,first.map(e=>e.id));
});

test('a warm prior cache still reads every capped note candidate from finalized state',async()=>{
 const d=priorDeployment,priorCache=createOpenPriorCache(d),entries=priorEntries(1);
 entries[0].evidenceKind='research-note';
 const oldNote=indexEntry(d,'older-note',{evidenceKind:'research-note'});
 const reads=[];
 const native=async(_,[id])=>{
  reads.push(id);
  if(id===entries[0].id)return creditedNative(id,{kind:'research-note',author:99});
  return id===oldNote.id?creditedNative(id,{kind:'research-note'}):creditedNative(id);
 };
 const load=(kind,read=native)=>prepareOpenPriorContext({deployment:d,entries:[...entries,oldNote],priorCache,
  attestation:priorAttestation(kind),candidate:{id:'next'},authorId:AUTHOR,native:read});
 await load('formal');
 reads.length=0;
 await assert.rejects(load('research-note'),error=>error.code==='NOTE_ACCOUNT_LIMIT'&&error.priorNoteId===oldNote.id);
 assert.deepEqual(reads,[...entries.map(e=>e.id),oldNote.id]);
 const outage=Error('Studio unavailable');
 await assert.rejects(load('research-note',async(method,args)=>{
  if(args[0]===entries[0].id)throw outage;
  return native(method,args);
 }),error=>error===outage);
});

test('failed reads and invalid or provisional priors are eligible for a fresh read next time',async()=>{
 const d=priorDeployment,priorCache=createOpenPriorCache(d),entries=priorEntries(1).slice(0,6);
 const ids=entries.map(e=>e.id),seen=[];
 const fatal=Error('Studio unavailable'),unknown=Error('unknown contribution');
 const load=native=>prepareOpenPriorContext({deployment:d,entries,priorCache,
  attestation:priorAttestation('formal'),candidate:{id:'next'},authorId:AUTHOR,native,skipError:error=>error===unknown});
 await assert.rejects(load(async(_,[id])=>{
  if(id===ids[0])throw unknown;
  if(id===ids[1])return {...creditedNative(id),status:'provisional'};
  if(id===ids[2])return creditedNative('other-id');
  if(id===ids[3])return creditedNative(id,{kind:null,author:0});
  if(id===ids[4])throw fatal;
  return creditedNative(id);
 }),error=>error===fatal);
 assert.deepEqual(await load(async(_,[id])=>{seen.push(id);return creditedNative(id);}),ids);
 assert.deepEqual(seen,ids.slice(0,5));
 assert.deepEqual(await load(async()=>assert.fail('expected a cached prior')),ids);
});

// Ancestor-snapshot merges (keccak-proving#202): a credited dependency merged as
// [P, head] with P a canonical descendant of its signed base is importable only with
// exact tree conservation (P plus the two approved files, nothing else).
function ancestorCreditedGitHub(item,{mergeExtra=null,replay=false}={}){
 const e=item.record.evidence,P=commit('7'),record=e.artifact_path.replace('artifacts','submissions');
 const recordEntry={path:record,mode:'100644',type:'blob',sha:commit('a')};
 const seed={path:'README.md',mode:'100644',type:'blob',sha:commit('b')};
 const other={path:'research/artifacts/other.json',mode:'100644',type:'blob',sha:commit('c')};
 const added=[treeEntry(e.artifact_path,item.bytes),recordEntry];
 const trees={[commit('d')]:[seed],[commit('e')]:[seed,...added],[commit('f')]:replay?[seed,other,...added]:[seed,other],
  [item.tree]:[seed,other,...added,...(mergeExtra?[mergeExtra]:[])]};
 const commits={[e.base]:{tree:commit('d'),parents:[]},[e.head]:{tree:commit('e'),parents:[{sha:e.base}]},
  [P]:{tree:commit('f'),parents:[{sha:e.base}]},[item.record.merge_commit]:{tree:item.tree,parents:[{sha:P},{sha:e.head}]}};
 return {
  canonicalMerge:async(branch,merge)=>{assert.equal(branch,'research');return merge===item.record.merge_commit;},
  commit:async sha=>({sha,tree:{sha:commits[sha].tree},parents:commits[sha].parents}),
  request:async endpoint=>{
   const compare=endpoint.match(/^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/);
   if(compare){assert.deepEqual([compare[1],compare[2]],[e.base,P]);return {status:'ahead',ahead_by:1,behind_by:0,merge_base_commit:{sha:e.base}};}
   const sha=endpoint.split('/').at(-1).split('?')[0];
   if(endpoint.includes('/git/trees/'))return {sha,truncated:false,tree:trees[sha]};
   return blob(item.bytes);
  },
 };
}

test('a dependency merged via an ancestor-snapshot merge is importable only with exact tree conservation',async()=>{
 const {problem}=await fixture();
 const prior=creditFixture(problem,A,0);
 const candidate=await fixture({dependencies:[{id:A,bundle_hash:prior.record.evidence.bundle_hash}]});
 const input={...candidate,readRecord:async()=>prior.record};
 const resolved=await resolveOpenDependencies({...input,github:ancestorCreditedGitHub(prior)});
 assert.deepEqual(resolved.artifacts.map(item=>item.id),[A]);
 assert.deepEqual(resolved.artifacts[0].bytes,prior.bytes);
 // A merge tree carrying an extra file, or a replay of files already on P, is not a credited merge.
 await assert.rejects(resolveOpenDependencies({...input,github:ancestorCreditedGitHub(prior,{mergeExtra:{path:'lean/Trusted.lean',mode:'100644',type:'blob',sha:commit('9')}})}),/exact canonical merge/);
 await assert.rejects(resolveOpenDependencies({...input,github:ancestorCreditedGitHub(prior,{replay:true})}),/exact canonical merge/);
});

test('protocol.previousCommits: an attestation signed under a prior worker pin verifies after the upgrade',async()=>{
 const {problem,claim,attestation}=await fixture();
 const input={problem,claim,authorId:AUTHOR,commentId:COMMENT,createdAt:CREATED};
 const upgraded={...problem,descriptor:{...problem.descriptor,protocol:{commit:commit('5'),previousCommits:[claim.protocol_commit]}}};
 assert.equal(attestation.evidence.worker_commit,claim.protocol_commit);
 assert.equal((await verifyOpenAttestation(attestation,{...input,problem:upgraded})).evidence.worker_commit,claim.protocol_commit);
 // Unlisted pins and a worker pin that differs from the claim's pin stay rejected.
 const dropped={...problem,descriptor:{...problem.descriptor,protocol:{commit:commit('5')}}};
 await assert.rejects(verifyOpenAttestation(attestation,{...input,problem:dropped}),error=>error.code==='WORKER_ATTESTATION_MISMATCH');
 const crossed=await signedAttestation({...attestation.evidence,worker_commit:commit('5')},claim);
 await assert.rejects(verifyOpenAttestation(crossed,{...input,problem:upgraded}),error=>error.code==='WORKER_ATTESTATION_MISMATCH');
});

// --- A registered claim whose PR can no longer use it is released, and only released ---

const retiredPin=problem=>({...problem,descriptor:{...problem.descriptor,protocol:{commit:commit('5'),previousCommits:[commit('6')]}}});

async function registeredClaim(changes={}){
 const f=await fixture(),{problem,claim,candidate,attestation}=f,d=problem.deployment;
 const evidenceJSON=await openEvidenceJSON({attestation,problem,candidate,authorId:AUTHOR});
 const report={id:candidate.id,commentId:COMMENT,commentCreatedAt:CREATED,contract:d.contract,chainId:d.chainId,
  repository:d.repository,pr:PR,head:claim.head,base:claim.base,claim:candidate.envelope,attestation,evidenceJSON,
  status:'submitted',blockedConsensus:true,error:'Transaction UNDETERMINED: 0x'+hash('a'),record:{status:'submitted',round:0},
  transactions:{register:{hash:'0x'+hash('4')},'adjudicate-r0':{hash:'0x'+hash('a')}},...changes};
 const entry={id:candidate.id,contract:d.contract,chainId:d.chainId,repository:d.repository,commentId:COMMENT,
  status:report.status,needsResume:!report.blockedConsensus,updatedAt:CREATED};
 const select=({problem:rules=problem,pr=f.pr,saved=report,entries=[entry],eventName='schedule',event={}}={})=>selectOpenClaim({
  problem:rules,eventName,event,readEvidence:async file=>file==='index.json'?{entries}:structuredClone(saved),
  github:{repository:d.repository,branchHead:async()=>claim.base,pr:async()=>pr,request:async endpoint=>{
   if(endpoint===`/issues/comments/${COMMENT}`)return f.comment;
   if(endpoint.startsWith('/pulls?'))return [];
   assert.fail(endpoint);
  }}});
 return {...f,d,evidenceJSON,report,entry,select,closed:{...f.pr,state:'closed'}};
}
const dispatch={eventName:'workflow_dispatch',event:{inputs:{comment_id:String(COMMENT)}}};
const releaseOnly=(selected,candidate)=>{
 assert.equal(selected?.id,candidate.id);assert.equal(selected.recoveryOnly,true);assert.equal(selected.abandonOnly,false);
};

test('the scheduled sweep releases a fenced registered claim once its PR can no longer use it',async()=>{
 const {candidate,pr,report,select,closed}=await registeredClaim();
 // An open PR on its signed head stays fenced exactly as before.
 assert.equal(await select(),null);
 // Closed, on another head, retargeted, or open on its signed head but in conflict with the branch.
 for(const stale of [closed,{...pr,head:{sha:commit('b')}},{...pr,base:{...pr.base,ref:'main'}},{...pr,mergeable:false}])
  releaseOnly(await select({pr:stale}),candidate);
 // Merged work, another author's PR and finished reports are never released.
 assert.equal(await select({pr:{...closed,merged:true}}),null);
 assert.equal(await select({pr:{...closed,user:{id:AUTHOR+1}}}),null);
 assert.equal(await select({pr:closed,saved:{...report,status:'expired',completedAt:CREATED}}),null);
 // A fenced report with no registration holds no native slot and stays fenced.
 assert.equal(await select({pr:closed,saved:{...report,status:'verifying',record:undefined,transactions:{}}}),null);
 // A contributor's wake or retry comment on the closed PR starts nothing.
 const issue={pull_request:{},number:PR};
 for(const body of ['Open-Mathematics-Process: '+COMMENT,'Open-Mathematics-Retry: '+COMMENT+' 0x'+hash('a')])
  assert.equal(await select({pr:closed,eventName:'issue_comment',event:{action:'created',issue,comment:{id:COMMENT+1,user:{id:AUTHOR},body}}}),null);
});

test('a release that just failed is not retried by every sweep',async()=>{
 const {candidate,report,select,closed}=await registeredClaim();
 const failedAt=ms=>({...report,releaseFailedAt:new Date(Date.now()-ms).toISOString()});
 assert.equal(await select({pr:closed,saved:failedAt(60_000)}),null);
 releaseOnly(await select({pr:closed,saved:failedAt(7*3600_000)}),candidate);
 // A stamp dated in the future, or an unreadable one, holds nothing back.
 releaseOnly(await select({pr:closed,saved:failedAt(-30*86400_000)}),candidate);
 releaseOnly(await select({pr:closed,saved:{...report,releaseFailedAt:'soon'}}),candidate);
 // A maintainer dispatch is never held back.
 assert.equal((await select({pr:closed,saved:failedAt(60_000),...dispatch}))?.id,candidate.id);
});

test('a registered claim outlives its worker pin for release only',async()=>{
 const {problem,claim,candidate,pr,report,entry,select,closed}=await registeredClaim();
 const rules=retiredPin(problem),now=Date.parse(CREATED);
 assert.throws(()=>validateOpenClaim(claim,rules,{now,allowPriorPolicies:true}),/worker pin/);
 const unfenced={...report,blockedConsensus:false,error:undefined};
 for(const saved of [report,unfenced])for(const trigger of [{},dispatch]){
  releaseOnly(await select({problem:rules,pr:closed,saved,...trigger}),candidate);
  releaseOnly(await select({problem:rules,pr:{...pr,head:{sha:commit('b')}},saved,...trigger}),candidate);
  // Never while the PR is open on its signed head, never once merged.
  assert.equal(await select({problem:rules,saved,...trigger}),null);
  assert.equal(await select({problem:rules,pr:{...closed,merged:true},saved,...trigger}),null);
  // A claim that was never registered still needs an accepted pin, saved or fresh.
  assert.equal(await select({problem:rules,pr:closed,saved:{...saved,status:'verifying',record:undefined,transactions:{}},...trigger}),null);
  assert.equal(await select({problem:rules,pr:closed,saved:null,entries:[],...trigger}),null);
 }
 releaseOnly(await readOpenRecoveryClaim({problem:rules,commentId:COMMENT,report}),candidate);
 await assert.rejects(readOpenRecoveryClaim({problem:rules,commentId:COMMENT,report:{...report,transactions:{}}}),/worker pin/);
 // Only the pin list is waived; the claim must still be an exact claim for this ledger.
 assert.equal(validateOpenClaim(claim,rules,{now,allowRetiredPins:true}),claim);
 for(const change of [{protocol_commit:'retired'},{policy:hash('e')},{repository:'Other/problem'},{contract:address('f')}])
  assert.throws(()=>validateOpenClaim({...claim,...change},rules,{now,allowRetiredPins:true}));
 assert.equal(entry.status,'submitted');
});

test('release-only cleanup binds the saved registered bytes without the signing-time pin or policy',async()=>{
 const {problem,candidate,attestation,evidenceJSON,report}=await registeredClaim();
 const release={...candidate,recoveryOnly:true,abandonOnly:false},rules=retiredPin(problem);
 // Full attestation verification follows today's pin list, so it cannot gate a release.
 await assert.rejects(openEvidenceJSON({attestation,problem:rules,candidate,authorId:AUTHOR,cached:evidenceJSON}),error=>error.code==='WORKER_ATTESTATION_MISMATCH');
 assert.equal(savedRegisteredEvidence({report,candidate:release,deployment:rules.deployment}).github_author_id,AUTHOR);
 const saved=JSON.parse(evidenceJSON);
 for(const change of [{id:B},{pr:PR+1},{head:commit('b')},{base:commit('b')},{claim_digest:hash('e')},{wallet:address('f')},
  {github_author_id:AUTHOR+1},{contract:address('f')},{repository:'Other/problem'},{branch:'main'},{claim_comment_id:COMMENT+1},{claim_comment_created_at:'2025-11-23T00:00:01Z'}])
  assert.throws(()=>savedRegisteredEvidence({report:{...report,evidenceJSON:JSON.stringify({...saved,...change})},candidate:release,deployment:problem.deployment}),/Saved registered evidence/,JSON.stringify(change));
 for(const evidenceJSON of ['{','null','[]',undefined])
  assert.throws(()=>savedRegisteredEvidence({report:{...report,evidenceJSON},candidate:release,deployment:problem.deployment}),/Saved registered evidence/);
});

test('a fenced registered claim reaches the worker only for a wallet retry, a maintainer dispatch or its release',async()=>{
 const {candidate,report}=await registeredClaim();
 const release={...candidate,recoveryOnly:true,abandonOnly:false};
 let asked=0;
 const run=(changes={})=>releaseOnlyForFencedClaim({candidate,report,retryHash:undefined,explicit:false,selectRelease:async()=>{asked++;return release;},...changes});
 assert.equal(await run(),release);
 assert.equal(await run({explicit:true}),release);
 // The PR is current again: a sweep-selected run stops before it touches anything.
 await assert.rejects(run({selectRelease:async()=>null}),/awaits its wallet retry/);
 assert.equal(await run({explicit:true,selectRelease:async()=>null}),candidate);
 // A release candidate for other bytes, or an abandon-only one, is never substituted.
 for(const other of [{...release,abandonOnly:true},{...release,id:B},{...release,createdAt:'2025-11-23T00:00:01Z'},{...release,envelope:{...release.envelope,signature:'0x'+'1'.repeat(130)}}])
  await assert.rejects(run({selectRelease:async()=>other}),/awaits its wallet retry/);
 asked=0;
 assert.equal(await run({retryHash:'0x'+hash('a')}),candidate);
 assert.equal(await run({report:{...report,blockedConsensus:false}}),candidate);
 assert.equal(await run({report:{...report,transactions:{}}}),candidate);
 assert.equal(await run({report:undefined}),candidate);
 assert.equal(await run({candidate:release}),release);
 assert.equal(asked,0);
});

test('a failed release-only run keeps the consensus fence and records when it failed',async()=>{
 const {problem,claim,candidate,report}=await registeredClaim();
 const error=Error('Cleanup requires a stale unmerged PR with the attested original author');
 const fail=async(saved,options)=>{const copy=structuredClone(saved);await recordOpenFailure({report:copy,error,save:async()=>{},check:async()=>{},...options});return copy;};
 const index=saved=>openIndexEntry({report:saved,problem,claim,id:candidate.id,commentId:COMMENT});
 const kept=await fail(report,{releaseOnly:true});
 assert.equal(kept.blockedConsensus,true);assert.equal(kept.status,'submitted');assert.equal(index(kept).needsResume,false);
 assert.ok(Number.isFinite(Date.parse(kept.releaseFailedAt)));
 // An ordinary run still clears a fence its own error does not justify.
 const ordinary=await fail(report);
 assert.equal(ordinary.blockedConsensus,false);assert.equal(ordinary.releaseFailedAt,undefined);
 // A release-only run adds no fence of its own, and a network failure is simply retried.
 assert.equal((await fail({...report,blockedConsensus:false},{releaseOnly:true})).blockedConsensus,false);
 const network=structuredClone(report);
 await recordOpenFailure({report:network,error:Object.assign(Error('fetch failed'),{code:'RESEARCH_NETWORK'}),save:async()=>{},check:async()=>{},releaseOnly:true});
 assert.equal(network.blockedConsensus,true);assert.equal(network.releaseFailedAt,undefined);
});

test('only a manual dispatch that names the comment counts as a maintainer dispatch',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'open-math-event-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const event=value=>{const file=path.join(dir,'event.json');fs.writeFileSync(file,typeof value==='string'?value:JSON.stringify(value));return file;};
 const env=(name,value)=>({GITHUB_EVENT_NAME:name,GITHUB_EVENT_PATH:event(value)});
 assert.equal(dispatchedCommentId(env('workflow_dispatch',{inputs:{comment_id:String(COMMENT)}})),COMMENT);
 for(const inputs of [{},{comment_id:''},{comment_id:'0'},{comment_id:COMMENT},{recover_run:'5'}])
  assert.equal(dispatchedCommentId(env('workflow_dispatch',{inputs})),null);
 assert.equal(dispatchedCommentId(env('schedule',{inputs:{comment_id:String(COMMENT)}})),null);
 assert.equal(dispatchedCommentId(env('workflow_dispatch','{')),null);
 assert.equal(dispatchedCommentId({GITHUB_EVENT_NAME:'workflow_dispatch'}),null);
});

// The whole worker over stubbed GitHub, evidence branch and Studio: a registered
// claim, the verifier's exact register receipt, and an executor that counts writes.
const REGISTER='0x'+hash('4'),REVIEW='0x'+hash('a'),RELEASES=['e','f','c','d','1','2'].map(x=>'0x'+hash(x));
async function releaseWorld({retired=false,fenced=true,pr:prChange={},commentGone=false,eventName='schedule',inputs={},
 writeFails=null,outcomes=[],report:reportChange={},registered:registeredChange,strict=false,repository}={}){
 const f=await fixture(),{problem:base,claim,candidate,attestation}=f;
 // The worker checks that it runs from the track's pinned commit of the contract source.
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'open-release-')),root=path.join(temp,'protocol'),eventPath=path.join(temp,'event.json');
 fs.mkdirSync(path.join(root,'contracts'),{recursive:true});
 fs.copyFileSync(new URL('../contracts/research_v5.py',import.meta.url),path.join(root,'contracts/research_v5.py'));
 const git=(...args)=>execFileSync('git',['-c','user.name=t','-c','user.email=t@example.test','-c','commit.gpgsign=false',...args],{cwd:root,encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
 git('init','-q');git('add','contracts');git('commit','-q','-m','pin');
 fs.writeFileSync(eventPath,JSON.stringify({inputs}));
 const d={...base.deployment,appId:1,verifierAppId:2,codeHash:sha256(fs.readFileSync(path.join(root,'contracts/research_v5.py')))};
 const problem={...base,deployment:d,gracePolicy:null,descriptor:{...base.descriptor,
  protocol:{commit:git('rev-parse','HEAD'),previousCommits:retired?[]:[claim.protocol_commit]}}};
 // `registered` is what the verifier put on chain; the report normally saves the same bytes.
 const signed=await openEvidenceJSON({attestation,problem:base,candidate,authorId:AUTHOR});
 const registered=registeredChange?JSON.stringify({...JSON.parse(signed),...registeredChange}):signed;
 const report={id:candidate.id,commentId:COMMENT,commentCreatedAt:CREATED,contract:d.contract,chainId:d.chainId,
  repository:d.repository,pr:PR,head:claim.head,base:claim.base,claim:candidate.envelope,attestation,evidenceJSON:registered,
  status:'submitted',...(fenced?{blockedConsensus:true,error:'Transaction UNDETERMINED: '+REVIEW}:{}),
  record:{status:'submitted',round:0},updatedAt:'2025-11-23T01:00:00Z',
  transactions:{register:{hash:REGISTER},'begin-adjudicate-r0':{hash:'0x'+hash('b')},'adjudicate-r0':{hash:REVIEW}},...reportChange};
 const file=`reports/${candidate.id}.json`;
 const files=new Map([[file,report],['index.json',{entries:[{id:candidate.id,contract:d.contract,chainId:d.chainId,
  repository:d.repository,commentId:COMMENT,status:report.status,needsResume:!report.blockedConsensus,updatedAt:CREATED}]}]]);
 // `outcomes[n]` is how Studio ends the n-th release it accepts: FINALIZED unless named otherwise.
 const state={native:'submitted',pr:{...f.pr,...prChange},writeFails,outcomes,writes:[],releases:[],puts:0,tracker:[],checks:[],evidence:[]};
 const receipt=(hash,from,method,args)=>({hash,from_address:from,to_address:d.contract,statusName:'FINALIZED',result:6,
  result_name:'MAJORITY_AGREE',leader_only:false,data:{calldata:{raw:[...Buffer.from(abi.calldata.encode({method,args}))]}},
  consensus_data:{leader_receipt:[{execution_result:'SUCCESS'}],validators:[{mode:'validator',vote:'agree',execution_result:'SUCCESS'}]}});
 const clients={
  verifier:{account:{address:verifier.address},readOperatorHistory:async()=>[],
   getTransaction:async({hash})=>{assert.equal(hash,REGISTER);return receipt(REGISTER,verifier.address,'register',[registered]);},
   writeContract:async call=>{state.writes.push('verifier:'+call.functionName);throw Error('the verifier never writes for a release');}},
  executor:{account:{address:d.executor},readOperatorHistory:async()=>[],getTransactionCount:async()=>5,
   getTransaction:async({hash})=>{
    const sent=state.releases.find(item=>item.hash===hash);assert(sent,'unknown release '+hash);
    const result=receipt(hash,d.executor,sent.call.functionName,sent.call.args);
    if(sent.outcome==='ERROR'){
     result.consensus_data={leader_receipt:[{execution_result:'ERROR',result:{status:'contract_error',payload:'only unmerged active work can expire'}}],
      validators:[{mode:'validator',vote:'agree',execution_result:'ERROR'}]};
    }else if(sent.outcome!=='FINALIZED')result.statusName=sent.outcome;
    return result;
   },
   writeContract:async call=>{
    state.writes.push('executor:'+call.functionName);
    if(state.writeFails)throw state.writeFails;
    const outcome=state.outcomes[state.releases.length]??'FINALIZED',hash=RELEASES[state.releases.length];
    state.releases.push({hash,call,outcome});
    if(outcome==='FINALIZED')state.native='expired';
    return hash;
   }},
  reader:{getChainId:async()=>61999,readContract:async({functionName})=>{
   assert.equal(functionName,'get_config');return openNativeConfiguration(problem);}},
  native:async(method,args)=>{
   assert.equal(method,'get');assert.deepEqual(args,[candidate.id]);
   return {status:state.native,round:0,digest:digest(registered),evidence:JSON.parse(registered)};
  }};
 // A lost broadcast in these runs comes from the same nonce-aware signer as production.
 if(writeFails)clients.executor.writeContractWithIntent=async(call,beforeSign)=>{
  await beforeSign({nonce:5});
  return clients.executor.writeContract(call);
 };
 // strict: the evidence branch as GitHub keeps it. Exact bytes and blob shas, a write naming a
 // stale sha refused with 409 and one naming none for an existing file with 422, and a PUT
 // response carrying the new sha. state.evidence logs each evidence request, and
 // state.beforeEvidence runs first (to play another writer, or refuse a request).
 const stored=new Map(),bytesOf=name=>stored.get(name)??Buffer.from(JSON.stringify(files.get(name))+'\n');
 const github={repository:repository??d.repository,pr:async()=>state.pr,branchHead:async()=>claim.base,request:async(endpoint,options={})=>{
  if(endpoint===`/issues/comments/${COMMENT}`){if(commentGone)throw Error('GitHub 404');return f.comment;}
  const read=endpoint.match(/^\/contents\/(.+?)\?ref=evidence$/),write=options.method==='PUT'&&endpoint.match(/^\/contents\/(.+)$/);
  if(strict&&(read||write)){
   state.evidence.push(read?'GET '+read[1]:`PUT ${write[1]} ${options.body.sha??'-'}`);
   await state.beforeEvidence?.(read?'GET':'PUT',(read||write)[1],options.body);
  }
  if(read){if(!files.has(read[1]))throw Error('GitHub 404');return {...blob(bytesOf(read[1])),type:'file',path:read[1]};}
  if(write&&strict){
   const name=write[1],bytes=Buffer.from(options.body.content,'base64');
   if(files.has(name)&&!options.body.sha)throw Error('GitHub 422');
   if(files.has(name)?options.body.sha!==blob(bytesOf(name)).sha:options.body.sha)throw Error('GitHub 409');
   files.set(name,JSON.parse(bytes.toString()));stored.set(name,bytes);state.puts++;
   return {content:{path:name,sha:blob(bytes).sha}};
  }
  if(write){files.set(write[1],JSON.parse(Buffer.from(options.body.content,'base64').toString()));state.puts++;return {};}
  if(endpoint==='/check-runs'){state.checks.push(options.body);return {app:{id:options.body.name==='open-mathematics/evidence'?2:1}};}
  if(endpoint===`/issues/${PR}/comments?per_page=100`||endpoint.startsWith('/pulls?'))return [];
  if(endpoint===`/issues/${PR}/comments`&&options.method==='POST'){state.tracker.push(options.body.body);return {id:999};}
  if(endpoint==='/issues/comments/999'&&options.method==='PATCH'){state.tracker.push(options.body.body);return {};}
  assert.fail(endpoint);
 }};
 const quiet=async run=>{
  const {warn,log}=console;console.warn=console.log=()=>{};
  try{return await run();}finally{Object.assign(console,{warn,log});}
 };
 const saved=()=>files.get(file);
 return {state,saved,candidate,files,file,problem,claim,github,
  // Another tool writes an evidence file (index.json in its indented form).
  put:(name,data)=>{files.set(name,structuredClone(data));stored.set(name,Buffer.from(name==='index.json'?JSON.stringify(data,null,2)+'\n':JSON.stringify(data)+'\n'));},
  sha:name=>files.has(name)?blob(bytesOf(name)).sha:null,
  // The worker keeps its last index write per process; a world never leaks it into the next test.
  cleanup:()=>{forgetOpenIndexWrites();fs.rmSync(temp,{recursive:true,force:true});},
  // One worker run for this comment. Resolves to the error message of a failed run.
  run:(options={})=>quiet(()=>executeOpenClaim({commentId:String(COMMENT),problem,github,clients,protocolRoot:root,
   intake:{contract:address('7'),has:async()=>assert.fail('a release never consults the wallet intake')},...options,
   env:{GITHUB_RUN_ID:'1',GITHUB_EVENT_NAME:eventName,GITHUB_EVENT_PATH:eventPath,...options.env}})).then(()=>null,error=>String(error.message).split('\n')[0]),
  select:(eventName='schedule',event={})=>quiet(()=>selectOpenClaim({problem,eventName,event,github,
   readEvidence:async name=>structuredClone(files.get(name)??null)})),
  // Move the last failed release attempt, and the report's last save, into the past.
  age:ms=>{saved().releaseFailedAt=saved().updatedAt=new Date(Date.now()-ms).toISOString();},
 };
}
const CLOSED={state:'closed'},ONE_RELEASE=['executor:release_unmerged'];

test('the worker releases a registered claim on an unusable PR with one release and nothing else',async t=>{
 const cases={
  'fenced, swept':{pr:CLOSED},
  'fenced, dispatched':{pr:CLOSED,eventName:'workflow_dispatch',inputs:{comment_id:String(COMMENT)}},
  'fenced, head moved':{pr:{head:{sha:commit('b')}}},
  'fenced, retired pin':{pr:CLOSED,retired:true},
  'retired pin':{pr:CLOSED,retired:true,fenced:false},
  'comment deleted':{pr:CLOSED,fenced:false,commentGone:true},
 };
 for(const [name,options] of Object.entries(cases)){
  const w=await releaseWorld(options);t.after(w.cleanup);
  assert.equal(await w.run(),null,name);
  assert.deepEqual(w.state.writes,ONE_RELEASE,name);
  const report=w.saved();
  assert.equal(report.status,'expired',name);assert(report.completedAt,name);
  assert.deepEqual(Object.keys(report.transactions).sort(),['adjudicate-r0','begin-adjudicate-r0','expire','register'],name);
  if(options.pr===CLOSED)assert.match(w.state.tracker.at(-1),/closed without merging, so this claim can no longer be used and its registered slot is released/,name);
  // Finished: neither the sweep nor a dispatch selects it again.
  assert.equal(await w.select(),null,name);
  assert.equal(await w.select('workflow_dispatch',{inputs:{comment_id:String(COMMENT)}}),null,name);
 }
});

test('the worker writes nothing for a fenced claim whose PR is current or merged, or for an unregistered claim on a retired pin',async t=>{
 const untouched=async(options,error)=>{
  const w=await releaseWorld(options);t.after(w.cleanup);
  const before=structuredClone(w.saved());
  assert.match(await w.run(),error);
  assert.deepEqual(w.state.writes,[]);assert.equal(w.state.puts,0);assert.deepEqual(w.state.tracker,[]);
  assert.deepEqual(w.saved(),before);
 };
 await untouched({},/awaits its wallet retry/);
 await untouched({pr:{mergeable:null}},/awaits its wallet retry/);
 await untouched({pr:{draft:true}},/awaits its wallet retry/);
 await untouched({pr:{...CLOSED,merged:true}},/awaits its wallet retry/);
 // A dispatch naming another comment is not a maintainer's request for this one.
 await untouched({eventName:'workflow_dispatch',inputs:{comment_id:String(COMMENT+1)}},/awaits its wallet retry/);
 await untouched({pr:CLOSED,retired:true,fenced:false,report:{transactions:{},record:undefined,evidenceJSON:undefined}},/no safely bound stale registration can be cleaned up/);
});

test('the worker refuses a release when the saved registered bytes are not this signed claim',async t=>{
 // The receipt and the native digest agree with the saved bytes, so only the claim binding can refuse.
 for(const registered of [{wallet:address('f')},{head:commit('b')},{pr:PR+1},{branch:'main'}]){
  const w=await releaseWorld({pr:CLOSED,registered});t.after(w.cleanup);
  assert.match(await w.run(),/Saved registered evidence does not match this signed claim/,JSON.stringify(registered));
  assert.deepEqual(w.state.writes,[]);assert.equal(w.saved().status,'submitted');assert.equal(w.saved().blockedConsensus,true);
 }
});

test('a failed release keeps the fence, waits out the sweep backoff and is then sent again',async t=>{
 const w=await releaseWorld({pr:CLOSED,writeFails:Error('execution reverted')});t.after(w.cleanup);
 assert.match(await w.run(),/execution reverted/);
 let report=w.saved();
 assert.equal(report.status,'submitted');assert.equal(report.blockedConsensus,true);assert(report.releaseFailedAt);
 assert.doesNotMatch(w.state.tracker.at(-1),/pnp retry|validators are reviewing/);
 assert.equal(await w.select(),null);
 // A maintainer does not wait.
 assert.equal((await w.select('workflow_dispatch',{inputs:{comment_id:String(COMMENT)}}))?.id,w.candidate.id);
 w.age(7*3600_000);
 releaseOnly(await w.select(),w.candidate);
 w.state.writeFails=null;
 assert.equal(await w.run(),null);
 assert.deepEqual(w.state.writes,[...ONE_RELEASE,...ONE_RELEASE]);
 assert.equal(w.saved().status,'expired');
});

test('a release whose broadcast is uncertain does not take every sweep, and is sent again once it is known lost',async t=>{
 const w=await releaseWorld({pr:CLOSED,writeFails:Object.assign(Error('fetch failed'),{code:'RESEARCH_NETWORK'})});t.after(w.cleanup);
 // A network failure is retried at once; the journal then cannot tell whether the call went out.
 assert.match(await w.run(),/fetch failed/);
 releaseOnly(await w.select(),w.candidate);
 w.state.writeFails=null;
 assert.match(await w.run(),/Ambiguous broadcast for journal stage expire/);
 assert.deepEqual(w.state.writes,ONE_RELEASE);
 assert.equal(w.saved().blockedConsensus,true);
 assert.equal(await w.select(),null);
 w.age(7*3600_000);
 assert.equal(await w.run(),null);
 assert.deepEqual(w.state.writes,[...ONE_RELEASE,...ONE_RELEASE]);
 assert.equal(w.saved().status,'expired');
});

test('a release that Studio never executed, or whose broadcast was reverted, is sent again as a distinct call',async t=>{
 const reverted=Error('Transaction reverted: EVM tx 0x'+hash('d')+'. deposit too low');
 const cases=[
  ...['LEADER_TIMEOUT','UNDETERMINED','VALIDATORS_TIMEOUT','CANCELED'].map(status=>[status,{outcomes:[status]},RegExp('Transaction '+status)]),
  ['studio-envelope-reverted',{writeFails:reverted},/deposit too low/],
 ];
 for(const fenced of [true,false])for(const [cause,options,error] of cases){
  const w=await releaseWorld({pr:CLOSED,fenced,retired:!fenced,...options});t.after(w.cleanup);
  assert.match(await w.run(),error,cause);
  assert.equal(w.saved().status,'submitted');assert.equal(w.saved().blockedConsensus===true,fenced);
  // The failed release waits out the backoff like any other.
  assert.equal(await w.select(),null,cause);
  w.age(7*3600_000);w.state.writeFails=null;
  releaseOnly(await w.select(),w.candidate);
  assert.equal(await w.run(),null,cause);
  assert.deepEqual(w.state.writes,[...ONE_RELEASE,...ONE_RELEASE],cause);
  const report=w.saved(),sent=w.state.releases.map(item=>item.call.args);
  assert.equal(report.status,'expired');assert(report.completedAt);
  assert.equal(report.releaseAttempts.length,1);assert.equal(report.releaseAttempts[0].cause,cause);
  assert.equal(report.transactions.expire.hash,w.state.releases.at(-1).hash);
  // Same record, a reason no earlier call carried.
  assert.equal(sent.at(-1)[0],w.candidate.id);assert.match(sent.at(-1)[1],/ Release attempt 2\.$/);
  if(sent.length===2)assert.notEqual(sent[0][1],sent[1][1]);
  assert.equal(await w.select(),null,cause);
 }
});

test('a release is sent at most four times, then left alone',async t=>{
 const w=await releaseWorld({pr:CLOSED,outcomes:Array(8).fill('LEADER_TIMEOUT')});t.after(w.cleanup);
 for(let run=0;run<6;run++){
  assert.match(await w.run(),/Transaction LEADER_TIMEOUT/);
  assert.equal(await w.select(),null);
  w.age(7*3600_000);
 }
 assert.equal(w.state.writes.length,4);
 assert.equal(w.saved().releaseAttempts.length,3);
 assert.equal(w.saved().blockedConsensus,true);assert.equal(w.saved().status,'submitted');
 assert.deepEqual(w.state.releases.map(item=>item.call.args[1].match(/Release attempt (\d)\.$/)?.[1]),[undefined,'2','3','4']);
});

test('a release that never ran is not sent again once the PR is current again',async t=>{
 const w=await releaseWorld({pr:CLOSED,outcomes:['UNDETERMINED']});t.after(w.cleanup);
 assert.match(await w.run(),/Transaction UNDETERMINED/);
 w.state.pr={...w.state.pr,state:'open'};w.age(7*3600_000);
 assert.equal(await w.select(),null);
 assert.match(await w.run(),/awaits its wallet retry/);
 assert.deepEqual(w.state.writes,ONE_RELEASE);
 assert.equal(w.saved().status,'submitted');
});

test('a second release that lost the race to the first completes without a third',async t=>{
 // The first call ends UNDETERMINED, is appealed and runs late; the second then fails in the contract.
 const w=await releaseWorld({pr:CLOSED,outcomes:['UNDETERMINED','ERROR']});t.after(w.cleanup);
 assert.match(await w.run(),/Transaction UNDETERMINED/);
 w.age(7*3600_000);
 assert.match(await w.run(),/Finalized execution failed/);
 assert.equal(w.saved().status,'submitted');
 w.state.native='expired';w.age(7*3600_000);
 releaseOnly(await w.select(),w.candidate);
 assert.equal(await w.run(),null);
 assert.deepEqual(w.state.writes,[...ONE_RELEASE,...ONE_RELEASE]);
 const report=w.saved();
 assert.equal(report.status,'expired');assert(report.completedAt);
 assert.deepEqual(report.releaseAttempts.map(item=>item.cause),['UNDETERMINED','record-already-expired']);
});

test('a failed release on the ordinary path waits out the same backoff',async()=>{
 const {candidate,report,select,closed}=await registeredClaim();
 const saved=ms=>({...report,blockedConsensus:false,error:'Transaction LEADER_TIMEOUT: 0x'+hash('e'),
  transactions:{...report.transactions,expire:{hash:'0x'+hash('e')}},releaseFailedAt:new Date(Date.now()-ms).toISOString()});
 assert.equal(await select({pr:closed,saved:saved(60_000)}),null);
 assert.equal((await select({pr:closed,saved:saved(7*3600_000)}))?.id,candidate.id);
 assert.equal((await select({pr:closed,saved:saved(60_000),...dispatch}))?.id,candidate.id);
 // A release that succeeded, or a claim with no release, is not held back by an old stamp.
 const done={...saved(60_000),transactions:{...report.transactions,expire:{hash:'0x'+hash('e'),receipt:{hash:'0x'+hash('e')}}}};
 assert.equal((await select({pr:closed,saved:done}))?.id,candidate.id);
 assert.equal((await select({pr:closed,saved:{...saved(60_000),transactions:report.transactions}}))?.id,candidate.id);
});

test('an unfenced claim with an intact comment gets its second release from the ordinary path\'s own recovery',async t=>{
 const w=await releaseWorld({pr:CLOSED,fenced:false,outcomes:['LEADER_TIMEOUT']});t.after(w.cleanup);
 const intake={contract:address('7'),has:async()=>true,canRetry:async()=>false};
 assert.equal((await w.select())?.recoveryOnly,undefined);
 // The run reports the first release's failure; its stale-claim recovery has already sent the second.
 assert.match(await w.run({intake}),/Transaction LEADER_TIMEOUT/);
 assert.deepEqual(w.state.writes,[...ONE_RELEASE,...ONE_RELEASE]);
 const report=w.saved();
 assert.equal(report.status,'expired');assert.equal(report.record.status,'expired');
 assert.deepEqual(report.releaseAttempts.map(item=>item.cause),['LEADER_TIMEOUT']);
 assert.equal(await w.select(),null);
 assert.equal(await w.select('workflow_dispatch',{inputs:{comment_id:String(COMMENT)}}),null);
});

test('a release that fails on the ordinary path is not selected again by every sweep',async t=>{
 const w=await releaseWorld({pr:CLOSED,fenced:false,writeFails:Error('execution reverted')});t.after(w.cleanup);
 const intake={contract:address('7'),has:async()=>true,canRetry:async()=>false};
 assert.match(await w.run({intake}),/execution reverted/);
 assert.equal(w.saved().status,'submitted');assert(w.saved().releaseFailedAt);
 assert.equal(await w.select(),null);
 assert.equal((await w.select('workflow_dispatch',{inputs:{comment_id:String(COMMENT)}}))?.id,w.candidate.id);
 w.age(7*3600_000);w.state.writeFails=null;
 assert.equal((await w.select())?.id,w.candidate.id);
 // The ordinary path ends a stale claim with this error once the slot is released.
 assert.match(await w.run({intake}),/PR changed; rebase and sign a new claim/);
 assert.equal(w.saved().status,'expired');assert.equal(w.saved().record.status,'expired');
 assert.equal(await w.select(),null);
});

// --- The save path: what each save reads and writes on the evidence branch ---

const shaOf=bytes=>blob(bytes).sha;
const withoutStamp=({updatedAt,run,...content})=>content;
// Records every evidence PUT a strict world receives (file, the sha it names, its bytes).
// refuse(upload,uploads) may name an error GitHub answers that PUT with instead.
function uploads(w,refuse=()=>null){
 const seen=[];
 w.state.beforeEvidence=(op,name,body)=>{
  if(op!=='PUT')return;
  const bytes=Buffer.from(body.content,'base64'),upload={name,sha:body.sha,bytes,data:JSON.parse(bytes.toString())};
  seen.push(upload);
  const error=refuse(upload,seen);
  if(error){upload.refused=true;throw Error(error);}
 };
 return seen;
}
const putsOf=(seen,name)=>seen.filter(upload=>upload.name===name&&!upload.refused);
const otherEntry=d=>({id:'pr-9-999999999999-999999999999',contract:d.contract,chainId:d.chainId,repository:d.repository,
 commentId:COMMENT+9,status:'credited',needsResume:false,updatedAt:CREATED});

test('a save writes the report under the sha it already holds and the index from its own last write',async t=>{
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 const loaded=w.sha(w.file),index=w.sha('index.json'),seen=uploads(w);
 assert.equal(await w.run(),null);
 const log=w.state.evidence,first=log.findIndex(entry=>entry.startsWith('PUT '));
 // The load and the release selection read; the impact drain reads the index after the claim.
 assert.deepEqual(log.slice(0,first),[`GET ${w.file}`,'GET index.json',`GET ${w.file}`,'GET index.json']);
 assert.equal(log.at(-1),'GET index.json');
 const reports=putsOf(seen,w.file),indexes=putsOf(seen,'index.json');
 assert.equal(reports.length,7);assert.equal(indexes.length,7);
 // No read before any report write; one index read, at the first save only. Each write names
 // the sha of the load, then the sha GitHub returned for this run's previous write of that file.
 assert.deepEqual(log.slice(first,-1),reports.flatMap((_,i)=>[
  `PUT ${w.file} ${i?shaOf(reports[i-1].bytes):loaded}`,
  `PUT index.json ${i?shaOf(indexes[i-1].bytes):index}`]));
 assert.deepEqual(w.saved(),reports.at(-1).data);
});

test('a new report is first written without a sha, then under the sha its first write returned',async t=>{
 const w=await releaseWorld({fenced:false,strict:true});t.after(w.cleanup);
 w.files.delete(w.file);
 const seen=uploads(w);
 await w.run({intake:{contract:address('7'),has:async()=>true}});
 const reports=putsOf(seen,w.file);
 assert.equal(reports.length,2);
 assert.equal(reports[0].sha,undefined);
 assert.equal(reports[1].sha,shaOf(reports[0].bytes));
 assert.deepEqual(w.state.evidence.filter(entry=>entry.includes(w.file)),
  [`GET ${w.file}`,`PUT ${w.file} -`,`PUT ${w.file} ${shaOf(reports[0].bytes)}`]);
 assert.deepEqual(w.saved(),reports[1].data);
});

const changed='Evidence changed by another writer';
const intakeReady={contract:address('7'),has:async()=>true};

test('a stale worker leaves the other registration and every failure channel alone, then resumes its hash',async t=>{
 for(const when of ['first PUT','retry','created']){
  const w=await releaseWorld({fenced:false,strict:true});t.after(w.cleanup);
  const remote=structuredClone(w.saved());
  if(when==='created')w.files.delete(w.file);
  else w.put(w.file,{...remote,transactions:{}});
  let attempts=0;
  uploads(w,upload=>{
   if(upload.name!==w.file)return;
   if(++attempts===1&&when==='retry')return 'GitHub 409';
   w.put(w.file,remote);
  });
  assert.equal(await w.run({intake:intakeReady}),changed,when);
  assert.equal(attempts,when==='retry'?2:1,when);
  assert.deepEqual(w.saved(),remote);
  assert.deepEqual([w.state.puts,w.state.tracker,w.state.checks,w.state.writes],[0,[],[],[]]);
  w.state.beforeEvidence=null;
  Object.assign(w.state.pr,CLOSED);
  assert.match(await w.run({intake:intakeReady}),/PR changed/);
  assert.equal(w.saved().transactions.register.receipt.hash,REGISTER);
  assert.deepEqual(w.state.writes,ONE_RELEASE);
 }
});

test('a recovery lookup cannot rebase the older report that the worker edits',async t=>{
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 const held=w.sha(w.file),remote={...w.saved(),note:'saved during selection'};
 let reads=0;
 w.state.beforeEvidence=(op,file)=>{
  if(file===w.file&&op==='GET'&&++reads===2)w.put(file,remote);
 };
 assert.equal(await w.run(),changed);
 assert.deepEqual(w.saved(),remote);
 assert.deepEqual(w.state.evidence.filter(line=>line.startsWith('PUT ')),[`PUT ${w.file} ${held}`]);
 assert.deepEqual(w.state.checks,[]);
});

test('a conflict on a journal intent suppresses the rollback save as well',async t=>{
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 const seen=uploads(w,upload=>{
  if(upload.name===w.file&&upload.data.transactions.expire)w.put(w.file,{...w.saved(),note:'another writer'});
 });
 assert.equal(await w.run(),changed);
 assert.ok(seen.at(-1).data.transactions.expire);
 assert.equal(seen.filter(x=>x.name===w.file).length,3);
 assert.deepEqual(w.state.checks,[]);assert.deepEqual(w.state.writes,[]);
});

test('a report changed by deletion stays deleted',async t=>{
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 const seen=uploads(w,upload=>{if(upload.name===w.file)w.files.delete(w.file);});
 assert.equal(await w.run(),changed);assert.equal(seen.length,1);assert.equal(w.files.has(w.file),false);
});

test('a lost report response is recognized by the exact uploaded bytes',async t=>{
 for(const response of ['GitHub 409','GitHub 502']){
  const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
  const seen=uploads(w,upload=>{
   if(seen.length===1){w.put(w.file,upload.data);return response;}
  });
  assert.equal(await w.run(),null);
  const pos=w.state.evidence.findIndex(line=>line.startsWith('PUT '));
  assert.deepEqual(w.state.evidence.slice(pos+1,pos+3),[`GET ${w.file}`,`PUT index.json ${seen[1].sha}`]);
  assert.equal(seen.filter(u=>u.name===w.file).length,7);
 }
});

test('a later save reconciles a lost response whose first readback also failed',async t=>{
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 let lost=false,reads=0,landed;
 w.state.beforeEvidence=(op,file,body)=>{
  if(file!==w.file)return;
  if(op==='PUT'&&!lost){
   lost=true;
   w.put(file,JSON.parse(Buffer.from(body.content,'base64')));
   landed=w.sha(file);
   throw Error('GitHub 502');
  }
  if(op==='GET'&&lost&&++reads===1)throw Error('GitHub 503');
 };
 assert.match(await w.run(),/GitHub 503/);
 assert.equal(reads,2);
 assert.ok(w.state.evidence.includes(`PUT ${w.file} ${landed}`));
 assert.match(w.saved().error,/GitHub 503/);
});

test('an unchanged report retries once with its held sha and checks a second conflict',async t=>{
 {
  const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
  const seen=uploads(w,upload=>upload.name===w.file&&seen.filter(u=>u.name===w.file).length===2?'GitHub 422':null);
  assert.equal(await w.run(),null);
  const reports=seen.filter(u=>u.name===w.file);
  const put=`PUT ${w.file} ${reports[1].sha}`,first=w.state.evidence.indexOf(put);
  assert.deepEqual(w.state.evidence.slice(first,first+3),[put,`GET ${w.file}`,put]);
  assert.equal(reports.length,8);
 }
 // Refused twice: the save fails as any failed write does, and the failure is then recorded.
 {
  const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
  const seen=uploads(w,upload=>upload.name===w.file?({2:'GitHub 409',3:'GitHub 422'})[seen.filter(u=>u.name===w.file).length]:null);
  assert.match(await w.run(),/GitHub 409/);
  const attempts=seen.filter(u=>u.name===w.file);
  assert.deepEqual(attempts.map(u=>Boolean(u.refused)),[false,true,true,false]);
  assert.match(w.saved().error,/GitHub 409/);
  const put=`PUT ${w.file} ${attempts[1].sha}`,first=w.state.evidence.indexOf(put);
  assert.deepEqual(w.state.evidence.slice(first,first+4),[put,`GET ${w.file}`,put,`GET ${w.file}`]);
 }
 // Any other refusal is never retried.
 {
  const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
  const seen=uploads(w,upload=>upload.name===w.file&&seen.filter(u=>u.name===w.file).length===2?'GitHub 500':null);
  assert.match(await w.run(),/GitHub 500/);
  const attempts=seen.filter(u=>u.name===w.file);
  assert.equal(attempts.filter(u=>u.refused).length,1);
  // The next report write is the failure record, not a retry of the refused one.
  assert.match(attempts[2].data.error,/GitHub 500/);
 }
});

test('a conflicting index cannot roll back a newer report and index for this claim',async t=>{
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 let advanced,index;
 const seen=uploads(w,upload=>{
  if(upload.name!=='index.json'||index)return;
  advanced={...w.saved(),updatedAt:CREATED,transactions:{...w.saved().transactions,expire:{hash:RELEASES[0]}}};
  index={entries:[{...upload.data.entries[0],status:'expired',needsResume:false,updatedAt:CREATED}]};
  w.put(w.file,advanced);w.put('index.json',index);
 });
 assert.equal(await w.run(),changed);
 assert.deepEqual(w.saved(),advanced);assert.deepEqual(w.files.get('index.json'),index);
 assert.equal(seen.length,2);assert.deepEqual(w.state.checks,[]);assert.deepEqual(w.state.writes,[]);
});

test('a later index timestamp still permits the writer whose report is on GitHub',async t=>{
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 const index=w.files.get('index.json');index.entries[0].updatedAt='2099-01-01T00:00:00Z';w.put('index.json',index);
 assert.equal(await w.run(),null);
 const log=w.state.evidence,first=log.findIndex(line=>line.startsWith('PUT '));
 assert.equal(log[first+1],`GET ${w.file}`);
 assert.equal(w.files.get('index.json').entries[0].status,'expired');
});

test('an index written by another tool between saves is read again, keeps its change and gets this claim\'s entry',async t=>{
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 const d=w.problem.deployment;
 let other;
 const seen=uploads(w,upload=>{
  if(upload.name==='index.json'&&seen.filter(u=>u.name==='index.json').length===3){
   const index=structuredClone(w.files.get('index.json'));
   index.entries.push(otherEntry(d));
   w.put('index.json',index);other=w.sha('index.json');
  }
 });
 assert.equal(await w.run(),null);
 const indexes=seen.filter(u=>u.name==='index.json');
 assert.equal(indexes[2].refused,undefined);
 const log=w.state.evidence,refused=log.indexOf(`PUT index.json ${shaOf(indexes[1].bytes)}`);
 assert.deepEqual(log.slice(refused+1,refused+4),['GET index.json',`GET ${w.file}`,`PUT index.json ${other}`]);
 const entries=w.files.get('index.json').entries;
 assert.deepEqual(entries.find(entry=>entry.id===otherEntry(d).id),otherEntry(d));
 const own=entries.filter(entry=>entry.id===w.candidate.id);
 assert.equal(own.length,1);assert.equal(own[0].status,'expired');assert.equal(own[0].updatedAt,w.saved().updatedAt);
 // Later saves write on top of the merged index without reading it again.
 assert.equal(indexes.at(-1).sha,shaOf(indexes.at(-2).bytes));
});

test('a save that would upload what this run last saved is skipped; the first save of a run never is',async t=>{
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 const seen=uploads(w);
 assert.equal(await w.run(),null);
 // This release run saves nine times; two of them change nothing and write nothing.
 const reports=putsOf(seen,w.file);
 assert.equal(reports.length,7);assert.equal(putsOf(seen,'index.json').length,7);
 for(let i=1;i<reports.length;i++)assert.notDeepEqual(withoutStamp(reports[i].data),withoutStamp(reports[i-1].data),'save '+i);
 // A run whose first save changes nothing still writes it, with a new updatedAt.
 // The register receipt and native record this run saved make the next run's first save a no-op.
 const again=await releaseWorld({pr:CLOSED,strict:true,report:{...withoutStamp(reports[0].data),
  trackingCommentId:reports[1].data.trackingCommentId,record:reports[1].data.record}});t.after(again.cleanup);
 const before=structuredClone(again.saved()),seenAgain=uploads(again);
 assert.equal(await again.run(),null);
 const first=putsOf(seenAgain,again.file)[0];
 assert.deepEqual(withoutStamp(first.data),withoutStamp(before));
 assert.notEqual(first.data.updatedAt,before.updatedAt);
 // The record save that changed something last run changes nothing now, so one fewer write.
 assert.equal(putsOf(seenAgain,again.file).length,6);
});

test('a save that failed part-way is never skipped, so the journal\'s rollback of a signing intent is written',async t=>{
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 // The release intent reaches the report, then its index write fails.
 const seen=uploads(w,upload=>upload.name==='index.json'&&seen.filter(u=>u.name==='index.json').length===3?'GitHub 500':null);
 assert.match(await w.run(),/GitHub 500/);
 const reports=putsOf(seen,w.file);
 assert.ok(reports[2].data.transactions.expire);
 // The rollback equals what the save before the intent wrote, and is still written.
 assert.deepEqual(withoutStamp(reports[3].data),withoutStamp(reports[1].data));
 assert.match(reports[4].data.error,/GitHub 500/);
});

test('the uploaded report and index bytes are exactly what the former save path uploaded',async t=>{
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 const index=structuredClone(w.files.get('index.json')),seen=uploads(w);
 assert.equal(await w.run(),null);
 for(const upload of seen)assert.ok(upload.bytes.equals(serializeEvidenceFile(upload.name,clean(upload.data))),upload.name);
 // The former path, given the first saved report and the index as it was.
 const old=new Map([['index.json',index]]),sent=[];
 await writeOpenReport({report:structuredClone(seen[0].data),problem:w.problem,claim:w.claim,id:w.candidate.id,commentId:COMMENT,
  getFile:async file=>old.has(file)?{data:structuredClone(old.get(file)),sha:'0'.repeat(40)}:null,
  putFile:async(file,data)=>{sent.push(serializeEvidenceFile(file,clean(data)));old.set(file,clean(data));}});
 assert.ok(sent[0].equals(seen[0].bytes));
 assert.ok(sent[1].equals(seen[1].bytes));
 assert.match(sent[1].toString(),/^\{\n  "entries"/);
});

test('the index this process last wrote is kept per repository, and a later run recovers when it went stale',async t=>{
 const w=await releaseWorld({pr:CLOSED,writeFails:Error('execution reverted'),strict:true});t.after(w.cleanup);
 const firstRun=uploads(w);
 assert.match(await w.run(),/execution reverted/);
 const lastIndex=shaOf(putsOf(firstRun,'index.json').at(-1).bytes);
 // Another repository's evidence branch never starts from this one's index.
 const elsewhere=await releaseWorld({pr:CLOSED,strict:true,repository:'Owner/elsewhere'});t.after(elsewhere.cleanup);
 const seenElsewhere=uploads(elsewhere),index=elsewhere.sha('index.json');
 assert.equal(await elsewhere.run(),null);
 const log=elsewhere.state.evidence,firstIndex=log.findIndex(entry=>entry.startsWith('PUT index.json'));
 assert.deepEqual(log.slice(firstIndex-2,firstIndex+1),['GET index.json',`PUT ${elsewhere.file} ${seenElsewhere[0].sha}`,`PUT index.json ${index}`]);
 assert.equal(putsOf(seenElsewhere,'index.json').length,7);assert.equal(log.filter(entry=>entry.startsWith('PUT index.json')).length,7);
 // Meanwhile another tool rewrote the first repository's index. The next run in this process
 // starts from its own last write without reading, is refused, reads afresh and keeps that change.
 const d=w.problem.deployment,changed=structuredClone(w.files.get('index.json'));
 changed.entries.push(otherEntry(d));w.put('index.json',changed);
 const other=w.sha('index.json');
 w.age(7*3600_000);w.put(w.file,w.saved());w.state.writeFails=null;
 const from=w.state.evidence.length;uploads(w);
 assert.equal(await w.run(),null);
 const again=w.state.evidence.slice(from),put=again.findIndex(entry=>entry.startsWith('PUT index.json'));
 assert.ok(again[put-1].startsWith(`PUT ${w.file} `));
 assert.deepEqual(again.slice(put,put+4),[`PUT index.json ${lastIndex}`,'GET index.json',`GET ${w.file}`,`PUT index.json ${other}`]);
 const entries=w.files.get('index.json').entries;
 assert.deepEqual(entries.find(entry=>entry.id===otherEntry(d).id),otherEntry(d));
 assert.equal(entries.find(entry=>entry.id===w.candidate.id).status,'expired');
});

test('only a refusal for the sha counts as a write conflict',()=>{
 for(const status of [409,422])assert.equal(evidenceWriteConflict(Error('GitHub '+status)),true);
 for(const message of ['GitHub 404','GitHub 403','GitHub 500','GitHub 4090','fetch failed','409'])
  assert.equal(evidenceWriteConflict(Error(message)),false,message);
 assert.equal(evidenceWriteConflict(undefined),false);
});

test('a switch-off release uploads the same report bytes as the worker before short receipts',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-12T12:00:00Z')});
 const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
 const seen=uploads(w);
 assert.equal(await w.run({env:{OPEN_WORKER_SHORT_RECEIPTS:'off'}}),null);
 // Digest of the actual evidence PUT body from the worker before short receipts on this fixed
 // clock. The check marker and tracker id were added to reports later and are set aside here.
 const {evidenceCheck:_check,trackingCommentId:_tracker,...before}=JSON.parse(putsOf(seen,w.file).at(-1).bytes.toString());
 // So is the later split of each stage's send time.
 for(const timing of Object.values(before.timings??{}))for(const key of ['intentMs','broadcastMs','hashSaveMs'])delete timing[key];
 const bytes=serializeEvidenceFile(w.file,before);
 assert.equal(digest(bytes),'4e506f73fd0f26afb5a3b47c36503e7519eeeaa654f70eeda5ed8d6bf56b4dff');
});

test('the elapsed impact drain verifies its own report stage and honors the track receipt switch',async()=>{
 for(const value of ['off','true']){
  const {problem,candidate,report,entry,evidenceJSON}=await registeredClaim(),{id}=candidate,d=problem.deployment;
  const file='reports/'+id+'.json',impactHash='0x'+hash('3');
  report.status=entry.status='credited';
  entry.needsResume=true;
  report.transactions['impact-r0']={hash:impactHash};
  const files=new Map([['index.json',{entries:[entry]}],[file,report]]);
  const record={evidence:JSON.parse(evidenceJSON),digest:digest(evidenceJSON),status:'credited',
   credited_points:'100',impact_reserve:'0',reserve_settled:true,reserve_returned:'0'};
  const impact={status:'settled',round:0,eligible:[],downstream:id,source_digest:record.digest,budget:'0',returned_points:'0'};
  const reads=[];
  const settled=await drainElapsedCreditedImpacts({problem,env:{OPEN_WORKER_SHORT_RECEIPTS:value},syncComments:false,
   getFile:async name=>({data:structuredClone(files.get(name))}),putFile:async(name,data)=>files.set(name,structuredClone(data)),
   native:async method=>({get:record,get_impact:impact,get_points:'100'})[method],
   executor:{getTransaction:async({hash})=>{
    reads.push(hash);
    return {hash,from_address:d.executor,to_address:d.contract,statusName:'FINALIZED',result:6,result_name:'MAJORITY_AGREE',
     leader_only:false,data:{calldata:{raw:[...abi.calldata.encode({method:'review_impact',args:[id,0]})]}},
     consensus_data:{leader_receipt:[{execution_result:'SUCCESS'}],validators:[{mode:'validator',vote:'agree',execution_result:'SUCCESS'}]}};
   }}});
  assert.deepEqual(settled,[id]);
  assert.deepEqual(reads,[impactHash]);
  const stage=files.get(file).transactions['impact-r0'];
  assert.equal(stage.hash,impactHash);
  assert.equal(stage.receipt.hash,impactHash);
  assert.equal(stage.receipt.form,value==='true'?'short-v1':undefined);
  assert.equal(Boolean(stage.receipt.data),value==='off');
 }
});

test('a deleted saved tracker is found or recreated once and other PATCH failures propagate',async()=>{
 for(const replacement of [null,12]){
  const calls=[],report={trackingCommentId:11};
  const github={request:async(path,options)=>{
   calls.push([options?.method??'GET',path]);
   if(path==='/issues/comments/11')throw Error('GitHub 404');
   if(!options)return replacement?[{id:replacement,user:{type:'Bot'},body:'<!-- open-mathematics-status:42 -->'}]:[];
   return {id:13};
  }};
  const sync=()=>syncOpenTrackingComment({github,prNumber:7,commentId:42,body:'state',state:{report}});
  const id=replacement??13;
  assert.equal(await sync(),id);
  assert.equal(report.trackingCommentId,id);
  assert.deepEqual(calls,[['PATCH','/issues/comments/11'],['GET','/issues/7/comments?per_page=100'],
   replacement?['PATCH','/issues/comments/12']:['POST','/issues/7/comments']]);
  calls.length=0;
  assert.equal(await sync(),id);
  assert.deepEqual(calls,[['PATCH','/issues/comments/'+id]]);
  github.request=async()=>{throw Error('GitHub 503');};
  await assert.rejects(sync(),/GitHub 503/);
  assert.equal(report.trackingCommentId,id);
 }
});

test('a late report PUT becomes the next save base only while its exact bytes are current',async t=>{
 for(const foreign of [false,true]){
  const w=await releaseWorld({pr:CLOSED,strict:true});t.after(w.cleanup);
  let delayed,base,reads=0,landed,lateWrites=0;
  w.state.beforeEvidence=(op,file,body)=>{
   if(file!==w.file)return;
   if(op==='PUT'&&!delayed){
    base=body.sha;
    delayed=JSON.parse(Buffer.from(body.content,'base64'));
    throw Error('GitHub 502');
   }
   if(op==='GET'&&delayed)reads++;
   if(op==='PUT'&&reads===1&&!landed){
    assert.equal(w.sha(file),base);
    w.put(file,delayed);landed=w.sha(file);
    if(foreign)w.put(file,{...delayed,note:'another writer'});
   }
   if(op==='PUT'&&body.sha===landed)lateWrites++;
  };
  const error=await w.run();
  if(foreign){
   assert.equal(error,changed);assert.equal(w.saved().note,'another writer');
   assert.equal(lateWrites,0);
  }else{
   assert.match(error,/GitHub 502/);
   assert.equal(lateWrites,1);
   assert.match(w.saved().error,/GitHub 502/);
   w.state.beforeEvidence=null;
   const content=Buffer.from(JSON.stringify(delayed)+'\n').toString('base64');
   await assert.rejects(w.github.request('/contents/'+w.file,{method:'PUT',body:{sha:base,content}}),/GitHub 409/);
   assert.match(w.saved().error,/GitHub 502/);
  }
 }
});
