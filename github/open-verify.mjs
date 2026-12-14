// Resolve immutable GitHub inputs before sending one bounded artifact bundle
// to the pinned verifier. Contributor files are data and never host scripts.
import {assessIntake,intakeMode,probeEnabled,staticIntake} from '../src/formal-intake.mjs';
import {readIntakeRows} from './intake-index.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {recoverMessageAddress} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {GitHub} from '../src/github.mjs';
import {fetchGitHubIdentity,validateGitHubIdentityEvidence} from '../src/github-identity.mjs';
import {canonical,digest,message} from '../src/security.mjs';
import {
 decodeOpenSubmission,openSubmissionBlobs,parseProblemJSON,requireOpenConfiguration,sha256,shouldRequireSubmissionLicense,stableJSON,
 validateOpenArtifactBytes,validateOpenClaim,verifyOpenCheckout,readOpenRecordInheritance,openLedgerPolicies,acceptedOpenClaimPin,
} from '../src/open-research.mjs';
import {CanonicalMergeMismatch,isCanonicalAncestor,pathsAbsentFromTree,requiresUpToDateBranch,verifyCanonicalMergeCommit} from '../src/canonical-ancestor.mjs';
import {STUDIO_READ_BUSY,STUDIO_READ_EXIT,studioRead} from './studio-overload.mjs';
import {clientFor,read} from './runtime.mjs';
import {readEvidenceFile} from './evidence-file.mjs';
import {loadWorkflowOpenProblem,positiveId,withChainPolicyGrace} from './open-select.mjs';
import {FULL_LEAN,fullLeanLimits,isFormalBundleSummary,isReviewedV7Libraries,policyEthlibLint,validateFormalBundleSummary,validateFullLeanBundle,formalBundleSummary,fullLeanTheorem} from '../src/full-lean.mjs';
import {MAX_RATCHET_ARTIFACT,leanPolicyVersion,policyRatchets,ratchetBeats,ratchetConfigOf,ratchetFormalStatement,ratchetSummary,validateRatchetResult,validateRatchetSummary} from '../src/ratchet.mjs';

// The pinned protocol checkout (contract source, verify_open.py) may differ from
// the review checkout running this script; workflows pass it explicitly.
const PROTOCOL_ROOT=process.env.OPEN_MATH_VERIFIER_DIR||fileURLToPath(new URL('../',import.meta.url));
const ATTESTATION_DOMAIN='Open Mathematics open research attestation v5\n';
const SIGNATURE=/^0x[0-9a-fA-F]{130}$/;
const COMMIT=/^[a-f0-9]{40}$/;
const HASH=/^[a-f0-9]{64}$/;
const ID=/^pr-[1-9][0-9]*-[a-f0-9]{12}-[a-f0-9]{12}$/;
const IMAGE_V6=/^sha256:[a-f0-9]{64}$/;
const IMAGE_V7=/^(?:[A-Za-z0-9][A-Za-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$/;
const MAX_FORMAL=32768;
const MAX_FORMAL_V7=262144;
const MAX_NOTE=12000;
const MAX_RECORD=16000;
const MAX_CLOSURE=262144;
const MAX_VERIFIER_OUTPUT=196608;
const MAX_RATCHET_OUTPUT=393216;
const RATCHET_ARTIFACT=/^research\/artifacts\/[a-z0-9][a-z0-9-]{0,63}\.json$/;
export const RATCHET_EVIDENCE_CHECKER='open-mathematics-ratchet-v1';
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const sameAddress=(left,right)=>typeof left==='string'&&typeof right==='string'&&left.toLowerCase()===right.toLowerCase();
const ensure=(condition,reason)=>{if(!condition)throw Error(reason);};
const LEGACY_ADAPTER_BYTES=fs.readFileSync(new URL('../lean/full_lean/legacy_adapters.json',import.meta.url));
const LEGACY_ADAPTER_MANIFEST=parseProblemJSON(LEGACY_ADAPTER_BYTES);
ensure(LEGACY_ADAPTER_MANIFEST.version===1&&Array.isArray(LEGACY_ADAPTER_MANIFEST.adapters)&&
 new Set(LEGACY_ADAPTER_MANIFEST.adapters.map(entry=>entry.bundle_hash)).size===LEGACY_ADAPTER_MANIFEST.adapters.length,
 'Invalid trusted legacy adapter manifest');
const LEGACY_ADAPTER_REPORTS=new Map(LEGACY_ADAPTER_MANIFEST.adapters.map(entry=>[entry.bundle_hash,{
 version:1,original_proof_hash:entry.original_proof_hash,compiled_proof_hash:entry.compiled_proof_hash,
 reason:entry.reason,manifest_hash:sha256(LEGACY_ADAPTER_BYTES),
}]));

export async function requireOpenNative(problem,client){
 const {deployment:d}=problem;
 ensure(await studioRead(()=>client.getChainId())===d.chainId,'Wrong native chain');
 return requireOpenConfiguration(problem,(method,args)=>read(client,d.contract,method,args));
}

function text(bytes){
 return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
}

async function readTree(github,treeSha){
 ensure(typeof treeSha==='string'&&COMMIT.test(treeSha),'Immutable Git tree identifier required');
 const tree=await github.request(`/git/trees/${treeSha}?recursive=1`);
 ensure(tree.sha===treeSha&&tree.truncated===false&&Array.isArray(tree.tree)&&
  tree.tree.every(entry=>typeof entry?.path==='string')&&
  new Set(tree.tree.map(entry=>entry.path)).size===tree.tree.length,'Complete immutable tree with unique paths required');
 return tree;
}

async function readBlob(github,sha,maximum){
 ensure(typeof sha==='string'&&COMMIT.test(sha),'Immutable Git blob identifier required');
 const response=await github.request(`/git/blobs/${sha}`);
 const encodedLimit=Math.ceil(maximum/3)*4;
 ensure(response.sha===sha&&response.encoding==='base64'&&typeof response.content==='string'&&
  response.content.length<=encodedLimit+Math.ceil(encodedLimit/30)+4&&
  Number.isSafeInteger(response.size)&&response.size>=1&&response.size<=maximum,
 'Invalid immutable blob');
 const bytes=Buffer.from(response.content,'base64');
 const computed=createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
 ensure(bytes.length===response.size&&computed===sha,'Immutable blob hash mismatch');
 return bytes;
}

export async function readOpenBlobs(github,claim,problem){
 const [head,base]=await Promise.all([github.commit(claim.head),github.commit(claim.base)]);
 ensure(head.sha===claim.head&&base.sha===claim.base,'Immutable head/base commit binding required');
 const [tree,baseTree]=await Promise.all([readTree(github,head.tree?.sha),readTree(github,base.tree?.sha)]);
 const paths=openSubmissionBlobs({claim,tree,baseTree,head});
 const recordBytes=await readBlob(github,paths.submissionSha,MAX_RECORD);
 ensure(sha256(recordBytes)===claim.submission_hash,'Signed submission record changed');
 const submission=decodeOpenSubmission(recordBytes,{wallet:claim.wallet,problem,requireLicense:shouldRequireSubmissionLicense(problem,claim.protocol_commit)});
 ensure(submission.evidence.artifact_path===paths.artifactPath,'Submission artifact and immutable tree differ');
 const kind=submission.evidence.kind;
 const artifactLimit=kind==='ratchet'?MAX_RATCHET_ARTIFACT:kind==='research-note'?MAX_NOTE:(problem.policy.version>=7?MAX_FORMAL_V7:MAX_FORMAL);
 const artifactBytes=await readBlob(github,paths.artifactSha,artifactLimit);
 return {artifactBytes,recordBytes,submission};
}

function declaredDependencies(submission){
 return submission.dependencies.map(item=>item.id);
}

function parseBundle(artifactText,policyVersion=6){
 const bundle=parseProblemJSON(Buffer.from(artifactText),'Submission artifact JSON');
 if(bundle.version===2)return validateFullLeanBundle(bundle,{policyVersion:policyVersion>=7?7:6});
 ensure(object(bundle)&&Object.keys(bundle).length===5&&bundle.version===1&&
  Array.isArray(bundle.definitions)&&Array.isArray(bundle.dependencies)&&
  typeof bundle.statement==='string'&&typeof bundle.proof==='string','Exact formal bundle required');
 return bundle;
}

export function validateBundleDeps(bundle,expectedIds,policyVersion=6){
 const maxDirect=policyVersion>=7&&bundle.version===2?8:4;
 ensure(bundle.dependencies.length<=maxDirect&&bundle.dependencies.every(item=>
  object(item)&&Object.keys(item).length===2&&typeof item.id==='string'&&ID.test(item.id)&&
  typeof item.bundle_hash==='string'&&HASH.test(item.bundle_hash))&&
  stableJSON(bundle.dependencies.map(dep=>dep.id))===stableJSON(expectedIds),
 'Formal bundle dependencies must match the published submission record');
}

// Resolve one exact, previously credited record at a time. A regular blob
// reachable from an exact two-parent canonical merge is the prior input.
async function creditedArtifact(github,problem,id,readRecord,formal,readInheritance){
 const {deployment:d}=problem;
 const record=await readRecord(id);
 const e=record?.evidence;
 ensure(record?.status==='credited'&&e?.id===id&&e.repository===d.repository&&e.branch===d.branch&&
  e.problem===d.problem,
 'Dependency must be credited in this exact problem ledger and policy');
 try{await readOpenRecordInheritance(record,id,problem,readInheritance);}catch(error){
  if(error.code===STUDIO_READ_BUSY)throw error;
  throw Error('Dependency must be credited in this exact problem ledger and policy: '+error.message);
 }
 const type=e.evidence_kind;
 const formalRecord=type==='formal'&&e.verification==='verified'&&
  typeof e.artifact_path==='string'&&/^research\/artifacts\/[a-z0-9][a-z0-9-]{0,63}\.json$/.test(e.artifact_path);
 const noteRecord=type==='research-note'&&e.verification==='not-formal'&&
  typeof e.artifact_path==='string'&&/^research\/notes\/[a-z0-9][a-z0-9-]{0,63}\.md$/.test(e.artifact_path);
 // A credited ratchet can be cited by non-formal work; Lean cannot import it.
 const ratchetRecord=type==='ratchet'&&e.verification==='verified'&&object(e.ratchet)&&
  typeof e.artifact_path==='string'&&RATCHET_ARTIFACT.test(e.artifact_path);
 ensure(formalRecord||(!formal&&(noteRecord||ratchetRecord)),'A formal proof dependency requires a prior kernel-verified artifact');
 ensure([e.head,e.base,record.merge_commit].every(value=>typeof value==='string'&&COMMIT.test(value))&&
  typeof e.bundle_hash==='string'&&HASH.test(e.bundle_hash)&&
  (ratchetRecord?typeof e.artifact_hash==='string'&&HASH.test(e.artifact_hash):e.artifact_hash===e.bundle_hash),
 'Credited dependency is missing immutable artifact commitments');
 // Exact-base or ancestor-snapshot merge, both with exact tree conservation.
 let head;
 try{
  ({head}=await verifyCanonicalMergeCommit({github,branch:d.branch,headSha:e.head,baseSha:e.base,mergeSha:record.merge_commit}));
 }catch(error){
  if(error instanceof CanonicalMergeMismatch)throw Error('Credited dependency is not an exact canonical merge');
  throw error;
 }
 const tree=await readTree(github,head.tree?.sha);
 const entry=tree.tree.find(item=>item.path===e.artifact_path);
 ensure(entry?.type==='blob'&&entry.mode==='100644','Credited dependency artifact must be a plain immutable file');
 if(ratchetRecord)return {id,bundle_hash:e.bundle_hash,artifact_hash:e.artifact_hash,bytes:Buffer.alloc(0),dependencies:[]};
 const maximum=formalRecord?(problem.policy.version>=7?MAX_FORMAL_V7:MAX_FORMAL):MAX_NOTE;
 const bytes=await readBlob(github,entry.sha,maximum);
 const proof=validateOpenArtifactBytes(bytes,type,{policyVersion:problem.policy.version});
 // ResearchV6 get(id) keeps a compact header (no proof or formal_statement text). The
 // binding is sha256(bytes) == artifact_hash == bundle_hash, which the contract enforced
 // on the exact registered proof bytes (or for oversized Policy v7 bundles, the formal summary);
 // v5 records also compare the stored proof text.
 const compact=d.protocolVersion===6&&e.proof===undefined,bytesHash=sha256(bytes);
 ensure(bytesHash===e.artifact_hash&&bytesHash===e.bundle_hash&&(compact||proof===e.proof||(formalRecord&&problem.policy.version>=7&&isFormalBundleSummary(e.proof)&&!!validateFormalBundleSummary(e.proof,e))),'Credited dependency bytes differ from its native commitment');
 if(formalRecord){
  // Records credited on this ledger under an earlier policy (rotate_policy) are still this ledger's own.
  const own=sameAddress(e.contract,d.contract)&&openLedgerPolicies(problem).includes(e.policy);
  const bundle=parseBundle(proof,problem.policy.version);
  const modern=problem.policy.version>=6;
  ensure((!own||modern||(compact&&e.formal_statement===undefined)||bundle.statement===e.formal_statement)&&Array.isArray(e.dependencies),'Credited formal statement commitment mismatch');
  validateBundleDeps(bundle,e.dependencies,problem.policy.version);
  const fence=!own&&d.predecessor?.version===2?d.predecessor.semantic_fences?.find(item=>item.id===id)?.statement_hash:undefined;
  const statement_hash=fence??e.statement_hash;
  if(problem.policy.version>=7||statement_hash!==undefined){
   ensure(typeof statement_hash==='string'&&HASH.test(statement_hash),'Credited formal statement commitment mismatch');
  }
  let export_closure_hash;
  if(problem.policy.version>=7&&own){
   const saved=(await readEvidenceFile(github,`reports/${id}.json`))?.data??null;
   if(saved!==null){
    const att=saved.attestation;
    ensure(object(att)&&object(att.evidence)&&typeof att.signature==='string'&&SIGNATURE.test(att.signature)&&
     att.evidence.bundle_hash===e.bundle_hash,
     'Saved dependency attestation report is malformed or mismatched');
    const signer=await recoverMessageAddress({message:ATTESTATION_DOMAIN+canonical(att.evidence),signature:att.signature});
    ensure(sameAddress(signer,d.verifier),'Saved dependency attestation report has an untrusted signature');
    if(Object.hasOwn(att.evidence,'export_closure_hash')){
     ensure(typeof att.evidence.export_closure_hash==='string'&&HASH.test(att.evidence.export_closure_hash),
      'Saved dependency attestation report has an invalid export closure hash');
     export_closure_hash=att.evidence.export_closure_hash;
    }
   }
  }
  // Policy v7: a record inherited from a predecessor ledger was credited there under policy <= 6.
  // The trusted manifest (never the bundle) tells the checker to keep that record's v6 disclosure.
  const legacy_disclosure=problem.policy.version>=7&&!own;
  return {id,bundle_hash:e.bundle_hash,artifact_hash:e.artifact_hash,
   ...(statement_hash?{statement_hash}:{}),
   ...(export_closure_hash?{export_closure_hash}:{}),
   ...(legacy_disclosure?{legacy_disclosure:true}:{}),
   bytes,dependencies:bundle.dependencies,theorem:fullLeanTheorem(bundle,e.bundle_hash)};
 }
 return {id,bundle_hash:e.bundle_hash,artifact_hash:e.artifact_hash,bytes,dependencies:[]};
}

export async function resolveOpenDependencies({github,problem,claim,submission,artifactText,readRecord,readInheritance}){
 const policyVersion=leanPolicyVersion(problem?.policy),limits=fullLeanLimits(policyVersion);
 const formal=submission.evidence.kind==='formal',expectedIds=declaredDependencies(submission);
 const bundle=formal?parseBundle(artifactText,policyVersion):null;
 if(formal)validateBundleDeps(bundle,expectedIds,policyVersion);
 const pending=new Set(),resolved=new Map(),heights=new Map();
 const currentId=claim&&`pr-${claim.pr}-${claim.head.slice(0,12)}-${digest(claim).slice(0,12)}`;
 async function visit(id,expectedHash,depth){
  ensure(typeof id==='string'&&ID.test(id)&&id!==currentId&&!pending.has(id)&&depth<=limits.maxDepth,
   'Credited dependency cycle, self-reference or depth limit');
  if(resolved.has(id)){
   ensure(!expectedHash||resolved.get(id).bundle_hash===expectedHash,'Credited dependency bundle commitment mismatch');
   ensure(depth+heights.get(id)<=limits.maxDepth,'Credited dependency depth limit');
   return;
  }
  ensure(pending.size+resolved.size<limits.maxImported,'Credited dependency closure exceeds '+(policyVersion===7?'thirty-two':'eight')+' artifacts');
  pending.add(id);
  const artifact=await creditedArtifact(github,problem,id,readRecord,formal,readInheritance);
  ensure(!expectedHash||artifact.bundle_hash===expectedHash,'Credited dependency bundle commitment mismatch');
  let height=0;
  if(formal){
   for(const dep of artifact.dependencies){
    await visit(dep.id,dep.bundle_hash,depth+1);
    height=Math.max(height,heights.get(dep.id)+1);
   }
  }
  pending.delete(id);
  resolved.set(id,artifact);
  heights.set(id,height);
 }
 for(const [index,id] of expectedIds.entries())await visit(id,bundle?.dependencies[index].bundle_hash,1);
 const artifacts=[...resolved.values()];
 ensure(!formal||Buffer.byteLength(artifactText)+artifacts.reduce((total,item)=>total+item.bytes.length,0)<=limits.maxClosure,
  'Credited dependency closure byte limit');
 return {artifacts,direct:expectedIds.map(id=>resolved.get(id))};
}

export function writeOpenDependencyManifest(directory,dependencies){
 const artifacts=dependencies.artifacts.map((item,index)=>{
  const file=path.resolve(directory,`dependency-${index}.json`);
  fs.writeFileSync(file,item.bytes,{mode:0o600,flag:'wx'});
  return {id:item.id,bundle_hash:item.bundle_hash,artifact_hash:item.artifact_hash,path:file,
   ...(item.legacy_disclosure===true?{legacy_disclosure:true}:{})};
 });
 const manifest=path.resolve(directory,'dependencies.json');
 fs.writeFileSync(manifest,JSON.stringify({version:1,artifacts},null,2)+'\n',{mode:0o600,flag:'wx'});
 return manifest;
}

function expectedIdentity(problem,claim){
 return {
  problem:claim.problem,repository:claim.repository,head:claim.head,base:claim.base,
  protocol_commit:claim.protocol_commit,policy:problem.policyHash,
 };
}

function validateFormalResult(result,{problem,claim,artifactText,submission,direct,closure}){
 const v6=problem.policy.version===6,v7=problem.policy.version>=7,modern=v6||v7;
 const limits=fullLeanLimits(v7?7:6);
 const summary=v7&&isFormalBundleSummary(artifactText)?validateFormalBundleSummary(artifactText,result):null;
 const bundle=summary||parseBundle(artifactText,problem.policy.version);
 const expectedIds=declaredDependencies(submission);
 validateBundleDeps(bundle,expectedIds,problem.policy.version);
 const rawHash=summary?summary.artifact_sha256:sha256(artifactText);
 ensure(modern||bundle.version===1,'Full Lean requires the activated Mathlib policy (v6 or v7)');
 const expected={
  ...expectedIdentity(problem,claim),checker:'open-mathematics-v5',toolchain:problem.policy.toolchain,
  bundle_hash:rawHash,artifact_hash:rawHash,
  ...(!modern?{formal_statement:bundle.statement,proposition_hash:sha256(bundle.statement),
   statement_hash:sha256({definitions:bundle.definitions,statement:bundle.statement,dependencies:bundle.dependencies})}:{}),
  proof_hash:summary?summary.proof_hash:sha256(bundle.version===2?bundle.source:bundle.proof),theorem:fullLeanTheorem(bundle,rawHash),
 };
 for(const [key,value] of Object.entries(expected))ensure(result[key]===value,'Formal verifier result '+key+' mismatch');
 if(modern){
  ensure(typeof result.formal_statement==='string'&&result.formal_statement===result.formal_statement.trim()&&Buffer.byteLength(result.formal_statement)>0&&Buffer.byteLength(result.formal_statement)<=32768&&result.proposition_hash===sha256(result.formal_statement),'Exact verified semantic statement required');
  ensure(object(result.canonical_semantics)&&Buffer.byteLength(stableJSON(result.canonical_semantics))<=32000&&result.statement_hash===sha256(result.canonical_semantics),'Serialized statement commitment mismatch');
  const k=result.full_kernel;
  ensure(object(k)&&k.version===1&&k.lean_commit===FULL_LEAN.leanCommit&&k.mathlib_commit===FULL_LEAN.mathlibCommit&&typeof k.export_hash==='string'&&HASH.test(k.export_hash)&&typeof k.baseline_hash==='string'&&HASH.test(k.baseline_hash),'Pinned serialized proof and library baseline required');
  if(v7)ensure(Array.isArray(k.libraries)&&stableJSON(k.libraries)===stableJSON(problem.policy.libraries)&&isReviewedV7Libraries(k.libraries),'Pinned v7 upstream library baseline required');
  else ensure(!Object.hasOwn(k,'libraries'),'Unexpected v7 libraries in v6 kernel report');
  ensure(Array.isArray(k.checker_set)&&stableJSON(k.checker_set)===stableJSON(['leanchecker','leanchecker-paranoid','lean4lean','nanoda','con-leche','con-ron']),'Every pinned independent proof checker must pass');
 }
 const imageRe=v7?IMAGE_V7:IMAGE_V6;
 ensure(result.mode==='isolated'&&result.result==='pass'&&result.production_verified===true&&result.verified===true&&
  result.verification==='verified'&&result.sorry===false&&typeof result.image==='string'&&imageRe.test(result.image)&&
  (!v7||!problem.policy.image||result.image===problem.policy.image),
 'Isolated production proof verification required');
 ensure(typeof result.statement_hash==='string'&&HASH.test(result.statement_hash)&&
  typeof result.assembly_hash==='string'&&HASH.test(result.assembly_hash),'Verified statement and assembly digests required');
 ensure(Array.isArray(result.axioms)&&new Set(result.axioms).size===result.axioms.length&&
  result.axioms.every(axiom=>problem.policy.allowed_axioms.includes(axiom)),'Unauthorized Lean axioms');
 const bundleHashes=result.dependency_bundle_hashes,artifactHashes=result.dependency_artifact_hashes;
 ensure(object(bundleHashes)&&object(artifactHashes)&&Object.keys(bundleHashes).length<=limits.maxImported&&
  stableJSON(Object.keys(bundleHashes).sort())===stableJSON(Object.keys(artifactHashes).sort())&&
  Object.entries(bundleHashes).every(([id,hash])=>ID.test(id)&&typeof hash==='string'&&HASH.test(hash)&&
   artifactHashes[id]===hash),
 'Bounded credited dependency commitments required');
 const hasClosureCommitments=v7||Object.hasOwn(result,'export_closure_hash');
 if(modern){
  if(hasClosureCommitments){
   ensure(typeof result.export_closure_hash==='string'&&HASH.test(result.export_closure_hash),'Exact bundle export closure hash required');
   const expectedDepKeys=stableJSON(Object.keys(bundleHashes).sort());
   for(const [field,label] of [
    ['dependency_statement_hashes','statement'],
    ['dependency_export_closure_hashes','export closure'],
   ]){
    const map=result[field];
    ensure(object(map)&&stableJSON(Object.keys(map).sort())===expectedDepKeys&&
     Object.values(map).every(hash=>typeof hash==='string'&&HASH.test(hash)),
    `Bounded credited dependency ${label} commitments required`);
   }
  }
  const hashes=new Set([rawHash,...Object.values(bundleHashes)]);
  const expectedAdapters=Object.fromEntries([...LEGACY_ADAPTER_REPORTS].filter(([hash])=>hashes.has(hash)));
  ensure(object(result.legacy_adapters)&&stableJSON(result.legacy_adapters)===stableJSON(expectedAdapters),
   'Legacy adapter disclosure differs from the exact reviewed root and dependency artifacts');
 }
 if(closure){
  ensure(stableJSON(bundleHashes)===stableJSON(Object.fromEntries(closure.map(item=>[item.id,item.bundle_hash])))&&
   stableJSON(artifactHashes)===stableJSON(Object.fromEntries(closure.map(item=>[item.id,item.artifact_hash]))),
  'Verified dependency closure differs from canonical credited artifacts');
  ensure(!hasClosureCommitments||stableJSON(result.dependency_statement_hashes)===stableJSON(Object.fromEntries(closure.map(item=>[item.id,item.statement_hash]))),
   'Verified dependency statement commitment differs from credited artifact');
  ensure(!hasClosureCommitments||closure.every(item=>!item.export_closure_hash||result.dependency_export_closure_hashes[item.id]===item.export_closure_hash),
   'Verified dependency export closure differs from credited artifact');
 }
 const evidence=result.verified_dependencies;
 ensure(Array.isArray(result.proof_body_uses)&&Array.isArray(evidence)&&evidence.length===expectedIds.length&&
  result.proof_body_uses.length===expectedIds.length&&new Set(result.proof_body_uses).size===expectedIds.length&&
  expectedIds.every(id=>result.proof_body_uses.includes(id)&&evidence.some(use=>use?.id===id)),
 'Every declared formal dependency must occur in the surviving Lean proof body');
 for(const use of evidence){
  const index=expectedIds.indexOf(use.id),dep=bundle.dependencies[index],prior=direct?.find(item=>item.id===use.id);
  ensure(dep&&Object.keys(use).length===4&&use.proof_body_use===true&&bundleHashes[use.id]===dep.bundle_hash&&
   (modern?typeof use.constant==='string'&&use.constant.startsWith(`B_${dep.bundle_hash}.`)&&(!direct||use.constant===prior?.theorem):use.constant===`B_${dep.bundle_hash}.result`)&&use.artifact_hash===artifactHashes[use.id]&&
   (!direct||(prior&&prior.bundle_hash===dep.bundle_hash&&use.artifact_hash===prior.artifact_hash&&
    (!hasClosureCommitments||(result.dependency_statement_hashes[use.id]===prior.statement_hash&&
     (!prior.export_closure_hash||result.dependency_export_closure_hashes[use.id]===prior.export_closure_hash))))),
  'Formal dependency use differs from its exact credited artifact');
 }
 return result;
}

export function noteResult(problem,claim,artifactText){
 const noteHash=sha256('Open Mathematics research note v5\n'+artifactText),bundleHash=sha256(artifactText);
 return {...expectedIdentity(problem,claim),checker:'open-mathematics-v5-note',mode:'static-note',
  production_verified:false,verified:false,verification:'not-formal',formal_statement:'',
  statement_hash:noteHash,proposition_hash:noteHash,bundle_hash:bundleHash,artifact_hash:bundleHash,
  proof_body_uses:[],verified_dependencies:[]};
}

export function ratchetStatementHash({id,artifact_hash,metric_value}){
 return sha256('Open Mathematics ratchet v1\n'+stableJSON({id,artifact_hash,metric_value}));
}

/** Evidence fields for a ratchet, from validated isolated verifier output. Pure; tested directly. */
export function ratchetResult({problem,claim,config,verifierResult,artifactBytes,submission,image}){
 validateRatchetResult(verifierResult,{config,artifactBytes,image});
 const proof=ratchetSummary({result:verifierResult,config,artifactBytes,artifactPath:submission.evidence.artifact_path});
 const ratchet={...verifierResult.ratchet},artifact_hash=verifierResult.artifact_hash;
 const formal_statement=ratchetFormalStatement({config,metricValue:ratchet.metric_value,artifactHash:artifact_hash});
 return {...expectedIdentity(problem,claim),checker:RATCHET_EVIDENCE_CHECKER,ratchet_checker:config.checker,mode:'isolated',
  production_verified:true,verified:true,verification:'verified',image:verifierResult.image,ratchet,
  artifact_hash,bundle_hash:sha256(proof),formal_statement,proposition_hash:sha256(formal_statement),
  statement_hash:ratchetStatementHash({id:ratchet.id,artifact_hash,metric_value:ratchet.metric_value}),
  proof_body_uses:[],verified_dependencies:[],proof};
}

function validateRatchetEvidence(result,{problem,claim,submission}){
 const config=policyRatchets(problem.policy).find(r=>r.id===submission.evidence.ratchet);
 ensure(config,'Ratchet is not enrolled in this track policy');
 const r=result.ratchet;
 ensure(object(r)&&Object.keys(r).length===5&&r.id===config.id&&r.checker===config.checker&&r.metric===config.metric&&
  r.reference_hash===config.reference_hash&&Number.isSafeInteger(r.metric_value),'Ratchet attestation differs from the reviewed policy');
 const expected={...expectedIdentity(problem,claim),checker:RATCHET_EVIDENCE_CHECKER,ratchet_checker:config.checker,mode:'isolated',
  production_verified:true,verified:true,verification:'verified',
  formal_statement:ratchetFormalStatement({config,metricValue:r.metric_value,artifactHash:result.artifact_hash})};
 for(const [key,value] of Object.entries(expected))ensure(result[key]===value,'Ratchet verifier result '+key+' mismatch');
 ensure(typeof result.image==='string'&&IMAGE_V7.test(result.image)&&typeof result.artifact_hash==='string'&&HASH.test(result.artifact_hash)&&
  result.proposition_hash===sha256(result.formal_statement)&&
  result.statement_hash===ratchetStatementHash({id:r.id,artifact_hash:result.artifact_hash,metric_value:r.metric_value}),'Ratchet commitments mismatch');
 ensure(Array.isArray(result.proof_body_uses)&&!result.proof_body_uses.length&&Array.isArray(result.verified_dependencies)&&!result.verified_dependencies.length,
  'Ratchets carry no Lean proof-body dependency uses');
 ensure(!['axioms','theorem','theorems','assembly_hash','full_kernel'].some(field=>Object.hasOwn(result,field)),'Ratchets cannot carry Lean kernel results');
 if(typeof result.proof==='string')validateRatchetSummary(result.proof,{...result,artifact_path:submission.evidence.artifact_path});
 return result;
}

export function validateOpenResult(result,options){
 ensure(object(result),'Missing open research verifier result');
 if(options.submission.evidence.kind==='formal')return validateFormalResult(result,options);
 if(options.submission.evidence.kind==='ratchet')return validateRatchetEvidence(result,options);
 const expected=noteResult(options.problem,options.claim,options.artifactText);
 for(const [key,value] of Object.entries(expected))ensure(stableJSON(result[key])===stableJSON(value),'Research note result '+key+' mismatch');
 ensure(!['axioms','theorem','theorems','result','assembly_hash'].some(field=>Object.hasOwn(result,field)),
  'Research notes cannot carry kernel verification results');
 return result;
}

export async function verifyOpenAttestation(attestation,{problem,claim,authorId,commentId,createdAt}){
 const {deployment:d}=problem;
 const claimDigest=digest(claim);
 ensure(object(attestation)&&Object.keys(attestation).length===4&&attestation.claimDigest===claimDigest&&
  sameAddress(attestation.verifier,d.verifier)&&typeof attestation.signature==='string'&&SIGNATURE.test(attestation.signature)&&
  object(attestation.evidence),'Invalid open research verifier envelope');
 const e=attestation.evidence;
 const signer=await recoverMessageAddress({message:ATTESTATION_DOMAIN+canonical(e),signature:attestation.signature});
 ensure(sameAddress(signer,d.verifier),'Unknown evidence verifier');
 // A queued claim signed under a reviewed prior pin is attested with that same pin.
 if(e.worker_commit!==claim.protocol_commit||!acceptedOpenClaimPin(problem,claim,{commentId,createdAt,authorId}))
  throw Object.assign(Error('Attestation has another worker pin. Reconcile the journal under its original reviewed worker.'),{code:'WORKER_ATTESTATION_MISMATCH'});
 ensure(e.claim_digest===claimDigest&&e.pr===claim.pr&&e.chainId===d.chainId&&e.contract===d.contract&&
  e.branch===d.branch&&e.submission_path===claim.submission_path&&e.submission_hash===claim.submission_hash&&
  positiveId(commentId)&&e.comment_id===commentId&&typeof createdAt==='string'&&e.comment_created_at===createdAt&&
  positiveId(authorId)&&e.github_author_id===authorId&&e.wallet===claim.wallet,'Attestation identity mismatch');
 validateGitHubIdentityEvidence(e,{at:createdAt,minimumAgeDays:d.minimumGitHubAccountAgeDays});
 ensure(typeof e.proof==='string'&&typeof e.submission_text==='string','Exact attested artifact and submission bytes required');
 // A ratchet's proof is its bounded summary (bound to the raw artifact hash), never the raw artifact.
 const artifactText=e.evidence_kind==='ratchet'?validateRatchetSummary(e.proof,e)&&e.proof:
  (e.evidence_kind==='formal'&&problem.policy.version>=7&&isFormalBundleSummary(e.proof))
   ?validateFormalBundleSummary(e.proof,e)&&e.proof
   :validateOpenArtifactBytes(Buffer.from(e.proof),e.evidence_kind,{policyVersion:problem.policy.version,ethlibLint:policyEthlibLint(problem.policy)});
 const recordBytes=Buffer.from(e.submission_text);
 ensure(sha256(recordBytes)===claim.submission_hash,'Attested submission bytes differ from signed record');
 const submission=decodeOpenSubmission(recordBytes,{wallet:claim.wallet,problem,requireLicense:shouldRequireSubmissionLicense(problem,e.worker_commit)});
 ensure(stableJSON(e.submission)===stableJSON(submission)&&e.artifact_path===submission.evidence.artifact_path&&
  e.evidence_kind===submission.evidence.kind,'Attested submission metadata differs from its signed bytes');
 validateOpenResult(e,{problem,claim,artifactText,submission});
 return {evidence:e,submission};
}

export function openVerifierFailure({stdout,stderr}){
 try{
  const report=JSON.parse(stdout);
  if(report?.checker==='open-mathematics-v5'&&report.result==='fail'&&
   report.production_verified===false&&report.verified===false&&typeof report.error==='string'&&report.error)
   return report.error.slice(0,2800);
 }catch{
  // No valid failure object was produced. Keep a bounded process diagnostic.
 }
 return stderr?.slice(-2800)||'proof check did not finish';
}

export async function finishFormalIntake({github,problem,submission,result,staticCheck,readCredited,env=process.env}){
 let index=null;
 if(probeEnabled(env)){
  try{
   index=await readIntakeRows(github,problem.deployment.contract);
   const match=index.find(row=>row.statement_hash===result.statement_hash);
   if(match&&intakeMode('duplicate',env)==='enforce'){
    // An index entry locates a possible match. Only a finalized credited
    // native record authorizes a duplicate rejection.
    const record=await readCredited(match.id),e=record?.evidence;
    if(record?.status!=='credited'||e?.id!==match.id||e.evidence_kind!=='formal'||
       e.statement_hash!==result.statement_hash||e.repository!==problem.deployment.repository||
       !sameAddress(e.contract,problem.deployment.contract))index=null;
   }
  }
  // A missed index is reported in the result. A warning on stderr would
  // hide a subsequent rule rejection from the worker's prefix check.
  catch{index=null;}
 }
 const intake=assessIntake({env,config:problem.descriptor.intake,milestones:problem.policy.milestones,
  kind:submission.kind,statementHash:result.statement_hash,probe:result.intake_probe,index,staticCheck});
 delete result.intake_probe;
 if(intake)result.intake=intake;
 return result;
}

function runFormal({problem,claim,artifactBytes,artifactText,submission,dependencies,staticCheck}){
 const image=process.env.TRUSTED_LEAN_IMAGE;
 const imageRe=problem.policy.version>=7?IMAGE_V7:IMAGE_V6;
 ensure(typeof image==='string'&&imageRe.test(image)&&(!problem.policy.image||image===problem.policy.image),'Pinned Lean image ID required');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'open-math-artifacts-'));
 try{
  const candidate=path.join(dir,'candidate.json');
  fs.writeFileSync(candidate,artifactBytes,{mode:0o600});
  const manifest=writeOpenDependencyManifest(dir,dependencies);
  const args=['scripts/verify_open.py',candidate,'--policy',path.join(problem.root,problem.descriptor.policy.path),
   '--policy-hash',problem.policyHash,'--dependencies',manifest,'--head',claim.head,'--base',claim.base,
   '--protocol-commit',claim.protocol_commit,'--repository',claim.repository];
  const run=spawnSync('python3',args,{cwd:PROTOCOL_ROOT,encoding:'utf8',timeout:problem.policy.version>=7?2460000:problem.policy.version>=6?1200000:90000,maxBuffer:MAX_VERIFIER_OUTPUT+(probeEnabled(process.env)?32768:0),
   env:{PATH:process.env.PATH,TRUSTED_LEAN_IMAGE:image,OPEN_INTAKE_TRIVIAL:intakeMode('trivial'),
    OPEN_INTAKE_PROBE_SECONDS:process.env.OPEN_INTAKE_PROBE_SECONDS,OPEN_RUN_INTAKE_PROBE:probeEnabled(process.env)?'1':'0'}});
  if(run.status!==0)throw Error('Isolated verifier rejected: '+openVerifierFailure(run)+(staticCheck?.message?' Intake: '+staticCheck.message:''));
  const result=validateOpenResult(JSON.parse(run.stdout),{
   problem,claim,artifactText,submission,direct:dependencies.direct,closure:dependencies.artifacts,
  });
  ensure(result.image===image,'Proof verifier used a different Lean image');
  return result;
 }finally{
  fs.rmSync(dir,{recursive:true,force:true});
 }
}

export function ratchetVerifierFailure({stdout,stderr}){
 try{
  const report=JSON.parse(stdout);
  if(report?.result==='fail'&&report.production_verified===false&&typeof report.error==='string'&&report.error)return report.error.slice(0,2800);
 }catch{
  // No valid failure object was produced. Keep a bounded process diagnostic.
 }
 return stderr?.slice(-2800)||'ratchet check did not finish';
}

/**
 * Run scripts/verify_ratchet.py in the pinned TRUSTED_RATCHET_IMAGE and return its validated
 * production result. Shared by the worker (which then builds the attested evidence) and the
 * zero-gas preflight (which only reports the metric). Never trusts contributor prose.
 */
export function runIsolatedRatchet({artifactBytes,config,spawn=spawnSync,env=process.env}){
 const image=env.TRUSTED_RATCHET_IMAGE;
 ensure(typeof image==='string'&&IMAGE_V7.test(image),'Pinned TRUSTED_RATCHET_IMAGE required');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'open-math-ratchet-'));
 try{
  const artifact=path.join(dir,'artifact.json'),cfg=path.join(dir,'ratchet.json');
  fs.writeFileSync(artifact,artifactBytes,{mode:0o600});
  fs.writeFileSync(cfg,JSON.stringify(config),{mode:0o600});
  const run=spawn('python3',['scripts/verify_ratchet.py','--checker',config.checker,'--artifact',artifact,'--ratchet-config',cfg],
   {cwd:PROTOCOL_ROOT,encoding:'utf8',timeout:1560000,maxBuffer:MAX_RATCHET_OUTPUT,env:{PATH:env.PATH,TRUSTED_RATCHET_IMAGE:image}});
  if(run.status!==0)throw Error('Isolated ratchet verifier rejected: '+ratchetVerifierFailure(run));
  let verifierResult;try{verifierResult=JSON.parse(run.stdout);}catch{throw Error('Isolated ratchet verifier produced no JSON result');}
  validateRatchetResult(verifierResult,{config,artifactBytes,image});
  return {verifierResult,image};
 }finally{
  fs.rmSync(dir,{recursive:true,force:true});
 }
}

function runRatchet({problem,claim,artifactBytes,submission,config}){
 const {verifierResult,image}=runIsolatedRatchet({artifactBytes,config});
 return ratchetResult({problem,claim,config,verifierResult,artifactBytes,submission,image});
}

/** The native ratchet config must equal the reviewed policy entry, and the metric must beat the live best. */
export async function nativeRatchetConfig({problem,submission,readNative}){
 const live=await readNative('get_ratchet',[submission.evidence.ratchet]);
 const config=ratchetConfigOf(live);
 const reviewed=policyRatchets(problem.policy).find(r=>r.id===config.id);
 ensure(reviewed&&stableJSON(reviewed)===stableJSON(config),'Native ratchet config differs from the reviewed policy');
 return {config,best:live.best_metric};
}

// Ancestor-snapshot admission: the signed base may trail the live branch along
// bounded canonical history. Returns the canonical head the paths must be absent from.
export async function requireOpenClaimBase({github,claim,pr,branch}){
 ensure(pr.state==='open'&&pr.merged===false&&pr.draft!==true&&pr.mergeable!==false&&pr.base?.ref===branch,
  'PR is not an open, mergeable pull request on the canonical branch');
 const canonicalHead=await github.branchHead(branch);
 // Strict (up-to-date) rulesets keep exact-base admission.
 ensure(canonicalHead===claim.base||!await requiresUpToDateBranch(github,branch),'Canonical branch advanced; rebase and sign a new claim');
 ensure(await isCanonicalAncestor(github,claim.base,canonicalHead)&&
  (pr.base.sha===claim.base||pr.base.sha===canonicalHead||await isCanonicalAncestor(github,pr.base.sha,canonicalHead)),
  'Canonical branch diverged from the signed base; rebase and sign a new claim');
 return canonicalHead;
}

/** Neither added file may exist (or prefix-collide) on the live canonical tree. */
export async function requireOpenPathsAbsent({github,claim,canonicalHead,artifactPath}){
 if(canonicalHead===claim.base)return;
 const live=await github.commit(canonicalHead);
 ensure(live?.sha===canonicalHead,'Immutable canonical head binding required');
 ensure(pathsAbsentFromTree(await readTree(github,live.tree?.sha),[claim.submission_path,artifactPath]),
  'Submission slug already exists on the canonical branch; rename the slug or rebase and sign a new claim');
}

async function main(){
 const [claimFile]=process.argv.slice(2);
 ensure(claimFile,'Usage: node github/open-verify.mjs signed-claim.json');
 const commentId=Number(process.env.CLAIM_COMMENT_ID),createdAt=process.env.CLAIM_CREATED_AT;
 ensure(/^[1-9][0-9]*$/.test(process.env.CLAIM_COMMENT_ID||'')&&positiveId(commentId)&&Number.isFinite(Date.parse(createdAt)),
  'Selected claim comment ID and original creation time required');
 const loaded=loadWorkflowOpenProblem(process.env),d=loaded.deployment;
 verifyOpenCheckout(loaded,PROTOCOL_ROOT);
 const client=clientFor();
 const problem=await withChainPolicyGrace(loaded,client);
 const {claim,signature}=JSON.parse(fs.readFileSync(claimFile,'utf8'));
 const retired=problem.retiredClaims?.claims.find(row=>row.commentId===commentId);
 validateOpenClaim(claim,problem,{now:Date.parse(createdAt),commentId,createdAt,authorId:retired?.authorId});
 ensure(typeof signature==='string'&&SIGNATURE.test(signature),'Invalid claim signature');
 const signer=await recoverMessageAddress({message:message(claim),signature});
 ensure(sameAddress(signer,claim.wallet),'Invalid wallet claim');
 const github=new GitHub({repository:d.repository,token:process.env.GITHUB_TOKEN});
 const pr=await github.bindAuthor({claim,signature},{commentId,createdAt});
 if(retired)ensure(pr.user.id===retired.authorId,'Retired claim author changed');
 // Ancestor-snapshot admission: the signed base may trail the live branch along
 // bounded canonical history; the paths are rechecked against the live tree below.
 const canonicalHead=await requireOpenClaimBase({github,claim,pr,branch:d.branch});
 const identity=await fetchGitHubIdentity({
  github,authorId:pr.user.id,login:pr.user.login,at:createdAt,minimumAgeDays:d.minimumGitHubAccountAgeDays,
 });
 await requireOpenNative(problem,client);
 const {artifactBytes,recordBytes,submission}=await readOpenBlobs(github,claim,problem);
 await requireOpenPathsAbsent({github,claim,canonicalHead,artifactPath:submission.evidence.artifact_path});
 const kind=submission.evidence.kind;
 const artifactText=validateOpenArtifactBytes(artifactBytes,kind,{policyVersion:problem.policy.version,ethlibLint:policyEthlibLint(problem.policy)});
 const formalV2=kind==='formal'&&[6,7].includes(problem.policy.version)&&JSON.parse(artifactText).version===2;
 const staticCheck=formalV2?staticIntake(JSON.parse(artifactText)):undefined;
 const dependencies=await resolveOpenDependencies({github,problem,claim,submission,artifactText,
  readRecord:id=>read(client,d.contract,'get',[id]),readInheritance:id=>read(client,d.contract,'get_inheritance',[id])});
 let result;
 if(kind==='ratchet'){
  const {config,best}=await nativeRatchetConfig({problem,submission,readNative:(method,args)=>read(client,d.contract,method,args)});
  result=runRatchet({problem,claim,artifactBytes,submission,config});
  ensure(ratchetBeats(config,result.ratchet.metric_value,best),`Ratchet ${config.metric} ${result.ratchet.metric_value} does not beat the live best ${best} by ${config.min_step_delta}`);
 }else result=kind==='formal'?
  runFormal({problem,claim,artifactBytes,artifactText,submission,dependencies,staticCheck}):noteResult(problem,claim,artifactText);
 if(formalV2)await finishFormalIntake({github,problem,submission,result,staticCheck,readCredited:id=>read(client,d.contract,'get',[id])});
 const claimDigest=digest(claim);
 const evidence={...result,claim_digest:claimDigest,worker_commit:claim.protocol_commit,
  wallet:claim.wallet,pr:claim.pr,chainId:d.chainId,contract:d.contract,branch:d.branch,
  submission_path:claim.submission_path,submission_hash:claim.submission_hash,submission_text:text(recordBytes),
  github_author_id:pr.user.id,...identity,comment_id:commentId,comment_created_at:createdAt,submission,
  proof:kind==='ratchet'?result.proof:(kind==='formal'&&problem.policy.version>=7&&Buffer.byteLength(artifactText,'utf8')>MAX_FORMAL)?formalBundleSummary({artifactText,artifactPath:submission.evidence.artifact_path,result}):artifactText,evidence_kind:kind,artifact_path:submission.evidence.artifact_path};
 const verifier=privateKeyToAccount(process.env.VERIFIER_SIGNING_KEY);
 ensure(sameAddress(verifier.address,d.verifier),'Wrong enrolled verifier');
 const attestation={evidence,claimDigest,verifier:verifier.address,
  signature:await verifier.signMessage({message:ATTESTATION_DOMAIN+canonical(evidence)})};
 console.log(JSON.stringify(attestation));
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main().catch(error=>{
  const sensitive=[process.env.GITHUB_TOKEN,process.env.VERIFIER_SIGNING_KEY].filter(Boolean);
  console.error(sensitive.reduce((message,key)=>message.split(key).join('[redacted]'),String(error.message)));
  process.exitCode=error.code===STUDIO_READ_BUSY?STUDIO_READ_EXIT:1;
 });
}
