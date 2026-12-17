import {validateIntakeConfig} from './formal-intake.mjs';
// Open admission: statements and directions are contribution data, never a task list.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {isAddress} from 'viem';
import {digest,validateClaim} from './security.mjs';
import {validateProvenance} from './submission.mjs';
import {readProblemFile,parseProblemJSON,sha256,stableJSON,isHash,isCommit} from './problem.mjs';
import {validateOpenPredecessor,openLedgerPolicies} from './open-snapshot.mjs';
import {FULL_LEAN,isReviewedV7Libraries,policyBaselineOnlyStatement,policyEthlibLint,policyNoSelfDefsInStatement,validateFullLeanBundle} from './full-lean.mjs';
import {assertEthlibContributingCompliance} from './ethlib-lint.mjs';
export {policyBaselineOnlyStatement,policyEthlibLint,policyNoSelfDefsInStatement};
import {MAX_RATCHET_ARTIFACT,RATCHET_CHECKERS,RATCHET_RESEARCH_KINDS,leanPolicyVersion,policyEvidenceKinds,policyRatchets,validatePolicyV8Ratchets,validateRatchetConfig,validateRatchets} from './ratchet.mjs';
import {MILESTONE_LIMIT,milestoneAdditions,milestoneRetirements,policyMilestoneConfigs,policyMilestones,policyRetiredMilestoneIds,validateMilestoneConfig,validateMilestones,validatePolicyMilestones} from './open-policy-v7.mjs';
export {MILESTONE_LIMIT,milestoneAdditions,milestoneRetirements,policyMilestoneConfigs,policyMilestones,policyRetiredMilestoneIds,validateMilestoneConfig,validateMilestones};
import {migrationSeed} from './open-v6-migration.mjs';
import {NOTE_ALLOWED_KINDS} from './note-cap.mjs';
export {readProblemFile,parseProblemJSON,sha256,stableJSON};
export {openMigrationHash,validateOpenPredecessor,validateOpenRecordOrigin,readOpenRecordInheritance,openLedgerPolicies} from './open-snapshot.mjs';
export const SUBMISSION_LICENSE_SPDX='CC0-1.0 OR MIT OR Apache-2.0';
export const TRIPLE_LICENSE_MEMBERS=new Set(['CC0-1.0','MIT','Apache-2.0']);
export function shouldRequireSubmissionLicense(problem,protocolCommit=null){
 return typeof problem==='object'&&problem?.descriptor?.requireLicense===true&&(!protocolCommit||protocolCommit===problem?.descriptor?.protocol?.commit);
}
const need=(ok,msg)=>{if(!ok)throw Error('Open research: '+msg);};
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const str=(v,min,max)=>typeof v==='string'&&v.trim().length>=min&&v.length<=max;
// Length reported in field errors: trimmed length when too short, raw length otherwise (matches str).
const got=(v,min)=>typeof v!=='string'?'non-string':v.trim().length<min?v.trim().length:v.length;
const span=(label,v,min,max)=>`${label} ${min}..${max} chars, got ${got(v,min)}`;
const repo=v=>typeof v==='string'&&/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v);
const supportedProblems=new Set(['p-vs-np','yang-mills','navier-stokes','post-quantum-signatures','keccak-proving','verified-ethereum','pq-evm-blueprints','pq-ratchets','pq-theory']);
const wallet=v=>isAddress(v||'')&&!/^0x0{40}$/i.test(v);
const slug='[a-z0-9][a-z0-9-]{0,63}';
const recordPath=new RegExp(`^research/submissions/(${slug})\\.json$`);
const artifactPath=new RegExp(`^research/(artifacts|notes)/(${slug})\\.(json|md)$`);

export function loadOpenProblem(directory,{requireDeployment=true}={}){
 const root=fs.realpathSync(directory),descriptor=parseProblemJSON(readProblemFile(root,'.open-math/open.json'));
 need(exact(descriptor,['schemaVersion','id','repository','branch','configBranch','protocol','policy',...(descriptor?.intake!==undefined?['intake']:[]),...(descriptor?.requireLicense!==undefined?['requireLicense']:[])])&&descriptor.schemaVersion===5,'exact open descriptor required');
 validateIntakeConfig(descriptor.intake);
 if(descriptor.requireLicense!==undefined)need(typeof descriptor.requireLicense==='boolean','requireLicense must be a boolean');
 need(supportedProblems.has(descriptor.id)&&repo(descriptor.repository)&&descriptor.branch==='research'&&descriptor.configBranch==='main','problem and canonical branches required');
 need((exact(descriptor.protocol,['repository','commit'])||exact(descriptor.protocol,['repository','commit','previousCommits']))&&repo(descriptor.protocol.repository)&&isCommit(descriptor.protocol.commit),'pinned protocol required');
 // A protocol upgrade keeps 1..8 prior worker pins so already-signed claims stay valid;
 // the worker checkout itself must still equal descriptor.protocol.commit.
 const previous=descriptor.protocol.previousCommits;
 need(previous===undefined||(Array.isArray(previous)&&previous.length>=1&&previous.length<=8&&previous.every(isCommit)&&
  new Set(previous).size===previous.length&&!previous.includes(descriptor.protocol.commit)),'previousCommits must be 1..8 unique prior protocol commits');
 need(exact(descriptor.policy,['path','sha256'])&&descriptor.policy.path==='.open-math/open-policy.json'&&isHash(descriptor.policy.sha256),'immutable evaluation policy required');
 const policyBytes=readProblemFile(root,descriptor.policy.path),policyHash=sha256(policyBytes),policy=parseProblemJSON(policyBytes);
 need(policyHash===descriptor.policy.sha256,'evaluation policy bytes changed');
 const v6=policy.version===6,v7=policy.version===7,v8=policy.version===8,modern=v6||v7||v8,libraries=v7||v8;
 const hasImage=libraries&&Object.hasOwn(policy,'image'),hasRatchets=v8&&Object.hasOwn(policy,'ratchets'),hasMilestones=libraries&&Object.hasOwn(policy,'milestones');
 const hasNoSelfCamel=libraries&&Object.hasOwn(policy,'noSelfDefsInStatement');
 const hasNoSelfSnake=libraries&&Object.hasOwn(policy,'no_self_defs_in_statement');
 need(!(hasNoSelfCamel&&hasNoSelfSnake),'specify at most one of noSelfDefsInStatement or no_self_defs_in_statement');
 const noSelfKey=hasNoSelfCamel?'noSelfDefsInStatement':hasNoSelfSnake?'no_self_defs_in_statement':null;
 const hasEthlibCamel=libraries&&Object.hasOwn(policy,'ethlibLint');
 const hasEthlibSnake=libraries&&Object.hasOwn(policy,'ethlib_lint');
 need(!(hasEthlibCamel&&hasEthlibSnake),'specify at most one of ethlibLint or ethlib_lint');
 const ethlibKey=hasEthlibCamel?'ethlibLint':hasEthlibSnake?'ethlib_lint':null;
 const hasAllowResearchNotes=libraries&&Object.hasOwn(policy,'allowResearchNotes');
 const hasResearchNoteRequireRustRepro=libraries&&Object.hasOwn(policy,'researchNoteRequireRustRepro');
 const hasBaselineOnlyStatement=libraries&&Object.hasOwn(policy,'baselineOnlyStatement');
 need(exact(policy,['version','problem','repository','branch','objective','toolchain','allowed_axioms','admission','notes',...(modern?['mathlib','checker']:[]),...(libraries?['libraries']:[]),...(hasImage?['image']:[]),...(noSelfKey?[noSelfKey]:[]),...(ethlibKey?[ethlibKey]:[]),...(hasAllowResearchNotes?['allowResearchNotes']:[]),...(hasResearchNoteRequireRustRepro?['researchNoteRequireRustRepro']:[]),...(hasBaselineOnlyStatement?['baselineOnlyStatement']:[]),...(hasRatchets?['ratchets']:[]),...(hasMilestones?['milestones']:[])])&&(modern||policy.version===5),'exact open policy required');
 if(noSelfKey)need(typeof policy[noSelfKey]==='boolean',`${noSelfKey} must be a boolean`);
 if(ethlibKey)need(typeof policy[ethlibKey]==='boolean',`${ethlibKey} must be a boolean`);
 if(hasAllowResearchNotes)need(typeof policy.allowResearchNotes==='boolean','allowResearchNotes must be a boolean');
 if(hasResearchNoteRequireRustRepro)need(typeof policy.researchNoteRequireRustRepro==='boolean','researchNoteRequireRustRepro must be a boolean');
 if(hasBaselineOnlyStatement)need(typeof policy.baselineOnlyStatement==='boolean','baselineOnlyStatement must be a boolean');
 need(!(policy.allowResearchNotes===false&&policy.researchNoteRequireRustRepro===true),'contradictory policy flags: researchNoteRequireRustRepro cannot be true when allowResearchNotes is false');
 need(policy.problem===descriptor.id&&policy.repository===descriptor.repository&&policy.branch===descriptor.branch&&policy.admission==='open','policy identity or admission mismatch');
 need(str(policy.objective,30,2000)&&str(policy.notes,30,2000)&&policy.toolchain===(modern?FULL_LEAN.toolchain:'lean4:4.19.0')&&stableJSON(policy.allowed_axioms)===stableJSON(modern?FULL_LEAN.axioms:['propext','Quot.sound']),'objective, pinned Lean and axiom policy required');
 if(modern)need(exact(policy.mathlib,['repository','commit'])&&policy.mathlib.repository==='leanprover-community/mathlib4'&&policy.mathlib.commit===FULL_LEAN.mathlibCommit&&(v8||policy.checker===FULL_LEAN.checker),'reviewed Mathlib and serialized proof checker pins required');
 // Policy v8 keeps the v7 Lean pins and may enroll quantitative ratchets.
 if(v8)validatePolicyV8Ratchets(policy);
 if(hasMilestones){
  const milestones=validatePolicyMilestones(policy);
  if(v8&&milestones.length)need(policyEvidenceKinds(policy).includes('formal'),'a ratchet-only v8 policy cannot enroll formal statement milestones');
 }
 if(libraries)need(isReviewedV7Libraries(policy.libraries),'reviewed v7 upstream library pins required');
 if(hasImage)need(typeof policy.image==='string'&&/^(?:[A-Za-z0-9][A-Za-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$/.test(policy.image),'pinned v7 Docker image digest required');
 let deployment=null;
 if(requireDeployment){
  deployment=parseProblemJSON(readProblemFile(root,'.open-math/open-deployment.json'));
  const d=deployment;
  need([5,6].includes(d.protocolVersion)&&d.problem===descriptor.id&&d.repository===descriptor.repository&&d.branch===descriptor.branch&&d.policyHash===policyHash&&d.chainId===61999,'deployment identity mismatch');
  need(wallet(d.contract)&&isHash(d.codeHash)&&wallet(d.verifier)&&wallet(d.executor)&&d.verifier.toLowerCase()!==d.executor.toLowerCase(),'separate live service roles required');
  need(!v8||d.protocolVersion===6,'policy v8 requires a ResearchV6 deployment (protocolVersion 6)');
  need(!policyMilestones(policy).length||d.protocolVersion===6,'policy milestones require a ResearchV6 deployment (protocolVersion 6)');
  if(d.protocolVersion===6){
   // The upgrader is a cold key: hot CI keys (verifier, executor) can never rewrite contract code.
   need(wallet(d.upgrader)&&![d.verifier,d.executor].some(role=>role.toLowerCase()===d.upgrader.toLowerCase()),'cold upgrader distinct from verifier and executor required');
   need(d.predecessor===undefined,'ResearchV6 migrates through pagedPredecessor, not predecessor');
   if(d.pagedPredecessor!==undefined)validatePagedPredecessor(d.pagedPredecessor,d);
   need(d.initialCodeHash===undefined||isHash(d.initialCodeHash),'initial code hash must be a sha256 digest');
   need(d.freezeOnDeploy===undefined||typeof d.freezeOnDeploy==='boolean','freezeOnDeploy must be a boolean');
   // rotate_policy moves a live ResearchV6 ledger to a new policy in place; records credited
   // earlier keep their original policy hash. New claims always use the current policyHash.
   if(d.priorPolicyHashes!==undefined)validatePriorPolicyHashes(d.priorPolicyHashes,policyHash);
  }else need(['upgrader','pagedPredecessor','initialCodeHash','freezeOnDeploy','priorPolicyHashes'].every(key=>d[key]===undefined),'ResearchV6-only deployment fields require protocolVersion 6');
  let origin;try{origin=new URL(d.origin);}catch{}need(origin?.protocol==='https:'&&!origin.username&&!origin.password,'HTTPS signing origin required');
  need(Number.isSafeInteger(d.windowSeconds)&&d.windowSeconds>=300&&d.windowSeconds<=604800,'challenge window of at least five minutes required');
  need(Number.isSafeInteger(d.minimumGitHubAccountAgeDays)&&d.minimumGitHubAccountAgeDays>=1&&d.minimumGitHubAccountAgeDays<=3650,'bounded GitHub account age rule required');
  need(['appId','verifierAppId'].every(k=>Number.isSafeInteger(d[k])&&d[k]>0),'app-bound checks required');
  need(Array.isArray(d.legacyLedgers)&&d.legacyLedgers.length<=8,'separate historical ledger references required');
  for(const l of d.legacyLedgers)need(exact(l,['chain_id','address','reserved_statement_hashes','reserved_proposition_hashes','description'])&&l.chain_id===61999&&wallet(l.address)&&str(l.description,10,1000)&&['reserved_statement_hashes','reserved_proposition_hashes'].every(k=>Array.isArray(l[k])&&l[k].length<=100&&l[k].every(isHash)),'invalid historical ledger reference');
  if(d.predecessor!==undefined)validateOpenPredecessor(d.predecessor,d);
 }
 const problem={root,descriptor,deployment,policy,policyHash};
 if(deployment){
  validateOpenConstructor(openNativeConfiguration(problem),policyRetiredMilestoneIds(policy));
  const file='.open-math/retired-claims.json';
  if(fs.lstatSync(path.join(root,file),{throwIfNoEntry:false})){
   const data=parseProblemJSON(readProblemFile(root,file,4096),'Retired claims');
   validateRetiredClaims(problem,data);
   problem.retiredClaims=data;
  }
  const archive='.open-math/retired-archive.json';
  if(fs.lstatSync(path.join(root,archive),{throwIfNoEntry:false})){
   const data=parseProblemJSON(readProblemFile(root,archive,192*1024),'Retired archive');
   validateRetiredArchive(problem,data);
   problem.retiredArchive=data;
  }
 }
 return problem;
}

export function verifyPinnedTools(protocolRoot,commit){
 need(execFileSync('git',['rev-parse','HEAD'],{cwd:protocolRoot,encoding:'utf8'}).trim()===commit,'refresh tools to the pinned protocol commit');
 execFileSync('git',['diff','--quiet','HEAD','--'],{cwd:protocolRoot,stdio:'pipe'});
 need(execFileSync('git',['ls-files','--others','--exclude-standard'],{cwd:protocolRoot,encoding:'utf8'}).trim()==='','untracked files in trusted protocol checkout');
}

export function openContractSource(deployment){
 return deployment?.protocolVersion===6?'contracts/research_v6.py':'contracts/research_v5.py';
}

export function verifyOpenCheckout(problem,protocolRoot){
 verifyPinnedTools(protocolRoot,problem.descriptor.protocol.commit);
 // After an in-place GenVM upgrade the deployment's codeHash names the upgraded
 // source; requireOpenConfiguration checks it against get_upgrade_state on chain.
 if(problem.deployment)need(sha256(fs.readFileSync(path.join(protocolRoot,openContractSource(problem.deployment))))===problem.deployment.codeHash,'deployed contract source mismatch');
}

export const MAX_PRIOR_POLICIES=16;
/** Earlier policies of this same ledger (ResearchV6 rotate_policy). Historical records and registered grace claims only. */
export function validatePriorPolicyHashes(list,policyHash){
 need(Array.isArray(list)&&list.length>=1&&list.length<=MAX_PRIOR_POLICIES&&list.every(isHash)&&new Set(list).size===list.length,`priorPolicyHashes must be 1..${MAX_PRIOR_POLICIES} unique lowercase sha256 digests`);
 need(!list.includes(policyHash),'priorPolicyHashes cannot include the current policy hash');
 return list;
}

export function validatePagedPredecessor(p,d={}){
 need(exact(p,['chain_id','address','count','pages','root'])&&p.chain_id===61999&&wallet(p.address)&&isHash(p.root),'exact paged predecessor commitment required');
 need(!d.contract||p.address.toLowerCase()!==d.contract.toLowerCase(),'a ledger cannot migrate from itself');
 need(Number.isSafeInteger(p.count)&&p.count>=0&&p.count<=4096&&p.pages===Math.ceil(p.count/16),'paged predecessor count must be 0..4096 in pages of sixteen');
 need(!(d.legacyLedgers||d.legacy_ledgers||[]).some(l=>l.address.toLowerCase()===p.address.toLowerCase()),'predecessor cannot also be a separate historical ledger');
 need(p.count>0||p.root===migrationSeed(p.address,0),'empty predecessor root must equal its seed');
 return p;
}

/** Worker pins a signed claim may carry: the current pin first, then reviewed prior pins. */
export function acceptedOpenProtocolCommits(problem){
 return [problem.descriptor.protocol.commit,...(problem.descriptor.protocol.previousCommits||[])];
}

// Versions 2 through 4 are specific to these two ledger and policy pairs. A new
// deployment or policy rotation must not inherit these exceptions.
const retiredClaimLedgers=new Map([
 ['verified-ethereum',{contract:'0x10092E065eA4cdbc29Be45Fc832E987b12192899',
  policyHash:'70093dfc64fbd3586dc6f61b60e143eb2f8cde52a6041531ad22af8082c18d90'}],
 ['pq-evm-blueprints',{contract:'0xa066dD0c424FEc9dA22B9309dBabd57228d5114c',
  policyHash:'dc6cc95455727b481bfeec9c98fd4eda9dd5b797de2e347e6db824aea6cc6e04'}],
]);
function retiredClaimScope(problem,data){
 const d=problem.deployment;
 if(d.protocolVersion!==6||problem.policy.version!==7||d.chainId!==61999||d.repository!=='MuncleUscles/'+d.problem||
    data.repository!==d.repository||data.chainId!==d.chainId||data.contract!==d.contract)return false;
 if(data.version===1)return d.problem==='verified-ethereum';
 const ledger=retiredClaimLedgers.get(d.problem);
 return [2,3,4].includes(data.version)&&ledger&&ledger.contract===d.contract&&ledger.policyHash===problem.policyHash&&
  data.policyHash===problem.policyHash&&d.policyHash===problem.policyHash;
}
const retiredCommit=(data,row)=>data.version===1?data.protocolCommit:row.protocolCommit;

// Optional data in the trusted main checkout. Never extend the general pin
// list, including for CLI signing, or read an exception from the PR branch.
export function validateRetiredClaims(problem,data){
 need(data?.version!==4,'invalid retired claim scope');
 validateRetiredRows(problem,data,false);
}

// Keep the small legacy file readable by workers still draining older jobs.
// The archive preserves individual signed comments when a busy pin retires.
export function validateRetiredArchive(problem,data){
 need(data?.version===4,'invalid retired claim archive version');
 validateRetiredRows(problem,data,true);
}

function validateRetiredRows(problem,data,archive){
 const v1=data?.version===1,v3=data?.version===3;
 need(exact(data,['version','repository','chainId','contract',v1?'protocolCommit':'policyHash','claims'])&&
  retiredClaimScope(problem,data)&&
  Array.isArray(data.claims)&&data.claims.length>=1&&data.claims.length<=(archive?512:v3?12:8),'invalid retired claim scope');
 const legacy=archive?problem.retiredClaims?.claims??[]:[];
 const ids=new Set(legacy.map(row=>row.commentId)),legacyDigests=new Set(legacy.map(row=>row.claimDigest));
 const digests=new Map(),pins=new Set(),active=acceptedOpenProtocolCommits(problem);
 const fields=['claimDigest','commentId','createdAt','authorId'];
 if(!v1)fields.push('protocolCommit');
 for(const row of data.claims){
  need(exact(row,fields)&&isHash(row.claimDigest)&&
   [row.commentId,row.authorId].every(n=>Number.isSafeInteger(n)&&n>0)&&
   typeof row.createdAt==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(row.createdAt)&&
   Number.isFinite(Date.parse(row.createdAt))&&new Date(row.createdAt).toISOString()===row.createdAt.slice(0,-1)+'.000Z'&&
   !ids.has(row.commentId)&&!legacyDigests.has(row.claimDigest),'invalid or duplicate retired claim');
  const pin=retiredCommit(data,row);
  need(isCommit(pin)&&!active.includes(pin),'invalid retired claim pin');
  // A repost has its own GitHub identity and funding. Never substitute one
  // comment for another, even when both carry the same signed envelope.
  const prior=digests.get(row.claimDigest);
  need(!prior||(archive&&prior.authorId===row.authorId&&prior.protocolCommit===pin),'duplicate retired claim digest');
  pins.add(pin);
  need(pins.size<=(archive?8:v3?3:2),'too many retired claim pins');
  ids.add(row.commentId);
  digests.set(row.claimDigest,row);
 }
}

export function retiredOpenComment(problem,commentId){
 return problem.retiredClaims?.claims.find(row=>row.commentId===commentId)??
  problem.retiredArchive?.claims.find(row=>row.commentId===commentId);
}

export function acceptedOpenClaimPin(problem,claim,{commentId,createdAt,authorId}={}){
 if(acceptedOpenProtocolCommits(problem).includes(claim.protocol_commit))return true;
 return [problem.retiredClaims,problem.retiredArchive].some(data=>data&&retiredClaimScope(problem,data)&&claim.policy===problem.policyHash&&
  claim.repository===data.repository&&claim.chainId===data.chainId&&claim.contract===data.contract&&
  data.claims.some(row=>row.commentId===commentId&&row.createdAt===createdAt&&row.authorId===authorId&&
   retiredCommit(data,row)===claim.protocol_commit&&row.claimDigest===digest(claim)));
}

const GRACE_UNTIL=/^(0|[1-9][0-9]*)$/;
/**
 * The previous policy hash a claim may still be signed under, or null. Mirrors the chain's
 * rule (get_policy_grace.open, the previous slot only) and is never wider: anything other than
 * a boolean open===true with a sha256 previous hash different from the current policy, and
 * whose deadline has not passed by the local clock, yields null.
 */
export function openGracePolicy(grace,problem,{now=Date.now()}={}){
 if(!grace||typeof grace!=='object'||Array.isArray(grace)||grace.open!==true)return null;
 if(typeof grace.previous!=='string'||!isHash(grace.previous)||grace.previous===problem.policyHash)return null;
 const until=typeof grace.until==='number'?grace.until:typeof grace.until==='bigint'?Number(grace.until):typeof grace.until==='string'&&GRACE_UNTIL.test(grace.until)?Number(grace.until):NaN;
 if(!Number.isSafeInteger(until)||until*1000<=now)return null;
 return grace.previous;
}

/** Reads get_policy_grace and returns the problem with `gracePolicy` set. Any read failure (an older contract has no such view) leaves the problem strict. */
export async function withPolicyGrace(problem,read,{now=Date.now()}={}){
 let grace;
 try{grace=await read('get_policy_grace',[]);}catch{return {...problem,gracePolicy:null};}
 return {...problem,gracePolicy:openGracePolicy(grace,problem,{now})};
}

// allowRetiredPins waives only the accepted-pin list. It is for release-only cleanup of a claim
// that is already registered: a track keeps at most eight prior pins, and a slot must stay releasable after that.
export function validateOpenClaim(claim,problem,{now=Date.now(),allowPriorPolicies=false,allowRetiredPins=false,commentId,createdAt,authorId}={}){
 const fields=['version','domain','chainId','problem','repository','pr','head','base','branch','contract','policy','submission_path','submission_hash','wallet','nonce','expires'];
 need(exact(claim,[...fields,'protocol_commit'])&&claim.version===4,'exact v4 open signed claim required');
 // The previous policy is accepted only while the chain's grace window is open (problem.gracePolicy, set by withPolicyGrace).
 const d=problem.deployment,policies=allowPriorPolicies?openLedgerPolicies(problem):[problem.policyHash];
 if(typeof problem.gracePolicy==='string'&&isHash(problem.gracePolicy)&&problem.gracePolicy!==problem.policyHash)policies.push(problem.gracePolicy);
 const pinned=allowRetiredPins?isCommit(claim.protocol_commit):acceptedOpenClaimPin(problem,claim,{commentId,createdAt,authorId});
 need(claim.repository===d.repository&&policies.includes(claim.policy)&&pinned,'wrong repository, rules or worker pin');
 const legacy=Object.fromEntries(fields.map(k=>[k,claim[k]]));legacy.version=2;
 validateClaim(legacy,{domain:d.origin,chainId:d.chainId,contract:d.contract,policy:claim.policy,branch:d.branch,problem:d.problem,now});
 need(recordPath.test(claim.submission_path)&&isCommit(claim.head)&&isCommit(claim.base),'exact immutable contribution binding required');
 return claim;
}

export function openNativeConfiguration(problem){
 const d=problem.deployment;
 if(d.protocolVersion===6){
  const ratchets=policyRatchets(problem.policy),milestones=policyMilestoneConfigs(problem.policy);
  return {version:6,problem:d.problem,repository:d.repository,branch:d.branch,verifier:d.verifier,executor:d.executor,upgrader:d.upgrader,
   window:d.windowSeconds,minimum_account_age_days:d.minimumGitHubAccountAgeDays,policy:problem.policyHash,objective:problem.policy.objective,
   legacy_ledgers:d.legacyLedgers,...(ratchets.length?{ratchets}:{}),...(milestones.length?{milestones}:{}),...(d.pagedPredecessor===undefined?{}:{paged_predecessor:d.pagedPredecessor}),
   ...(d.initialCodeHash===undefined?{}:{initial_code_hash:d.initialCodeHash}),...(d.freezeOnDeploy===undefined?{}:{freeze_on_deploy:d.freezeOnDeploy})};
 }
 return {version:5,problem:d.problem,repository:d.repository,branch:d.branch,verifier:d.verifier,executor:d.executor,window:d.windowSeconds,minimum_account_age_days:d.minimumGitHubAccountAgeDays,policy:problem.policyHash,objective:problem.policy.objective,legacy_ledgers:d.legacyLedgers,...(d.predecessor===undefined?{}:{predecessor:validateOpenPredecessor(d.predecessor,d)})};
}

/** `retiredIds`: milestones a ledger or policy already marks retired; their statement hashes may repeat in a later live entry. A deployment constructor passes none. */
export function validateOpenConstructor(c,retiredIds=new Set()){
 if(c?.version===6)return validateOpenConstructorV6(c,retiredIds);
 need(exact(c,['version','problem','repository','branch','verifier','executor','window','minimum_account_age_days','policy','objective','legacy_ledgers',...(c&&Object.hasOwn(c,'predecessor')?['predecessor']:[])])&&c.version===5,'exact v5 constructor required');
 need(supportedProblems.has(c.problem)&&typeof c.repository==='string'&&/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(c.repository)&&!['.','..'].includes(c.repository.split('/')[1])&&c.branch==='research','constructor problem identity required');
 need(wallet(c.verifier)&&wallet(c.executor)&&c.verifier.toLowerCase()!==c.executor.toLowerCase(),'distinct nonzero native roles required');
 need(Number.isSafeInteger(c.window)&&c.window>=300&&c.window<=604800&&isHash(c.policy)&&str(c.objective,30,2000),'bounded reviewed window, policy and objective required');
 need(Number.isSafeInteger(c.minimum_account_age_days)&&c.minimum_account_age_days>=1&&c.minimum_account_age_days<=3650,'bounded minimum GitHub account age required');
 need(Array.isArray(c.legacy_ledgers)&&c.legacy_ledgers.length<=8,'bounded historical ledgers required');
 const addresses=new Set();for(const l of c.legacy_ledgers){
  need(exact(l,['chain_id','address','reserved_statement_hashes','reserved_proposition_hashes','description'])&&l.chain_id===61999&&wallet(l.address)&&str(l.description,10,500)&&!addresses.has(l.address.toLowerCase()),'unique historical Studio ledger required');addresses.add(l.address.toLowerCase());
  for(const key of ['reserved_statement_hashes','reserved_proposition_hashes'])need(Array.isArray(l[key])&&l[key].length<=100&&l[key].every(isHash)&&new Set(l[key]).size===l[key].length,'unique historical content hashes required');
 }
 if(Object.hasOwn(c,'predecessor'))validateOpenPredecessor(c.predecessor,{legacyLedgers:c.legacy_ledgers});
 need(Buffer.byteLength(JSON.stringify(c))<=32768,'constructor exceeds 32,768 UTF-8 bytes');return c;
}

const V6_OPTIONAL=['ratchets','milestones','paged_predecessor','initial_code_hash','freeze_on_deploy'];

function validateOpenConstructorV6(c,retiredIds){
 const base=['version','problem','repository','branch','verifier','executor','upgrader','window','minimum_account_age_days','policy','objective','legacy_ledgers'];
 need(exact(c,[...base,...V6_OPTIONAL.filter(k=>Object.hasOwn(c,k))])&&c.version===6,'exact v6 constructor required');
 const {upgrader,ratchets,milestones,paged_predecessor,initial_code_hash,freeze_on_deploy,...rest}=c;
 validateOpenConstructor({...rest,version:5});
 need(wallet(upgrader)&&![c.verifier,c.executor].some(role=>role.toLowerCase()===upgrader.toLowerCase()),'cold upgrader distinct from verifier and executor required');
 if(ratchets!==undefined)validateRatchets(ratchets);
 if(milestones!==undefined){
  const checked=validateMilestones(milestones,{retiredIds});
  const historical=new Set(c.legacy_ledgers.flatMap(l=>l.reserved_statement_hashes));
  need(!checked.some(m=>historical.has(m.statement_hash)),'milestone statement already reserved credited or historical');
 }
 if(paged_predecessor!==undefined)validatePagedPredecessor(paged_predecessor,c);
 need(initial_code_hash===undefined||isHash(initial_code_hash),'initial code hash must be a sha256 digest');
 need(freeze_on_deploy===undefined||typeof freeze_on_deploy==='boolean','freeze_on_deploy must be a boolean');
 need(Buffer.byteLength(JSON.stringify(c))<=32768,'constructor exceeds 32,768 UTF-8 bytes');return c;
}

export function assertOpenConfiguration(actual,expected){
 validateOpenConstructor(expected,new Set(Array.isArray(actual?.milestones)?actual.milestones.filter(m=>m&&m.retired===true).map(m=>m.id):[]));
 if(expected.version===6)return assertOpenConfigurationV6(actual,expected);
 const integer=v=>{need(typeof v==='number'&&Number.isSafeInteger(v)||['string','bigint'].includes(typeof v)&&/^(0|[1-9][0-9]*)$/.test(String(v))&&Number.isSafeInteger(Number(v)),'native integer mismatch');return Number(v);};
 need(actual&&typeof actual==='object'&&!Array.isArray(actual),'native configuration mismatch');
 const normalized={...actual,version:integer(actual.version),window:integer(actual.window),minimum_account_age_days:integer(actual.minimum_account_age_days)};
 need(Array.isArray(actual.legacy_ledgers),'historical ledger mismatch');
 normalized.legacy_ledgers=actual.legacy_ledgers.map(l=>{need(l&&typeof l==='object'&&typeof l.address==='string','historical ledger mismatch');return {...l,chain_id:integer(l.chain_id),address:l.address.toLowerCase()};});
 for(const key of ['verifier','executor']){need(typeof actual[key]==='string','native role mismatch');normalized[key]=actual[key].toLowerCase();}
 const wanted={...expected,verifier:expected.verifier.toLowerCase(),executor:expected.executor.toLowerCase(),legacy_ledgers:expected.legacy_ledgers.map(l=>({...l,address:l.address.toLowerCase()}))};
 if(Object.hasOwn(actual,'predecessor')){const predecessor={...actual.predecessor,...(Object.hasOwn(actual.predecessor,'version')?{version:integer(actual.predecessor.version)}:{})};validateOpenPredecessor(predecessor,{legacyLedgers:actual.legacy_ledgers});normalized.predecessor={...predecessor,address:predecessor.address.toLowerCase()};}
 if(expected.predecessor)wanted.predecessor={...expected.predecessor,address:expected.predecessor.address.toLowerCase()};
 need(stableJSON(normalized)===stableJSON(wanted),'native configuration or role mismatch');return actual;
}

function assertOpenConfigurationV6(actual,expected){
 const integer=v=>{need(typeof v==='number'&&Number.isSafeInteger(v)||['string','bigint'].includes(typeof v)&&/^(0|[1-9][0-9]*)$/.test(String(v))&&Number.isSafeInteger(Number(v)),'native integer mismatch');return Number(v);};
 need(actual&&typeof actual==='object'&&!Array.isArray(actual)&&Array.isArray(actual.legacy_ledgers),'native configuration mismatch');
 const lower=v=>{need(typeof v==='string','native role mismatch');return v.toLowerCase();};
 const normalized={...actual,version:integer(actual.version),window:integer(actual.window),minimum_account_age_days:integer(actual.minimum_account_age_days),
  verifier:lower(actual.verifier),executor:lower(actual.executor),upgrader:lower(actual.upgrader),
  legacy_ledgers:actual.legacy_ledgers.map(l=>{need(l&&typeof l==='object'&&typeof l.address==='string','historical ledger mismatch');return {...l,chain_id:integer(l.chain_id),address:l.address.toLowerCase()};})};
 if(Object.hasOwn(actual,'ratchets')){need(Array.isArray(actual.ratchets),'native ratchet mismatch');normalized.ratchets=actual.ratchets.map(r=>validateRatchetConfig(r,{allowString:true}));}
 if(Object.hasOwn(actual,'milestones')){need(Array.isArray(actual.milestones),'native milestone mismatch');normalized.milestones=validateMilestones(actual.milestones,{allowString:true,allowClaimState:true});}
 if(Object.hasOwn(actual,'paged_predecessor')){const p=actual.paged_predecessor;need(p&&typeof p==='object'&&typeof p.address==='string','native predecessor mismatch');
  normalized.paged_predecessor={...p,chain_id:integer(p.chain_id),count:integer(p.count),pages:integer(p.pages),address:p.address.toLowerCase()};}
 const wanted={...expected,verifier:expected.verifier.toLowerCase(),executor:expected.executor.toLowerCase(),upgrader:expected.upgrader.toLowerCase(),
  legacy_ledgers:expected.legacy_ledgers.map(l=>({...l,address:l.address.toLowerCase()})),
  ...(expected.paged_predecessor?{paged_predecessor:{...expected.paged_predecessor,address:expected.paged_predecessor.address.toLowerCase()}}:{})};
 need(stableJSON(normalized)===stableJSON(wanted),'native configuration or role mismatch');return actual;
}

/** Live code identity after GenVM upgrades: the recorded hash must be the reviewed source. */
export function assertOpenUpgradeState(state,deployment){
 need(state&&typeof state==='object'&&typeof state.upgrader==='string'&&typeof state.current_code_hash==='string'&&typeof state.upgrades_frozen==='boolean','native upgrade state required');
 const revision=Number(state.code_revision);
 need(Number.isSafeInteger(revision)&&revision>=1,'native code revision required');
 need(revision===1&&state.current_code_hash===''||state.current_code_hash===deployment.codeHash,'live contract code differs from the reviewed deployment source');
 if(Object.hasOwn(deployment,'upgrader'))need(state.upgrader.toLowerCase()===deployment.upgrader.toLowerCase()||state.upgrades_frozen,'live upgrader differs from the deployment record');
 return state;
}

export async function requireOpenConfiguration(problem,read){
 const config=assertOpenConfiguration(await read('get_config',[]),openNativeConfiguration(problem));
 if(problem.deployment?.protocolVersion===6)assertOpenUpgradeState(await read('get_upgrade_state',[]),problem.deployment);
 return config;
}

export function policyAllowResearchNotes(policy){
 return policy?.allowResearchNotes!==false;
}
export function policyResearchNoteRequireRustRepro(policy){
 return Boolean(policy&&policy.researchNoteRequireRustRepro===true);
}
export function currentArtifactValidationOptions(policy){
 return {
  policyVersion:policy?.version,
  ethlibLint:policyEthlibLint(policy),
  researchNoteRequireRustRepro:policyResearchNoteRequireRustRepro(policy),
 };
}
const RUST_CRATE_PATH=/\bcrates\/[A-Za-z0-9_./-]+\.rs\b/;
const RUST_TEST_FENCE=/```rust\b(?:(?!```)[\s\S])*?#\[test\](?:(?!```)[\s\S])*?```/;
export function assertResearchNoteRustRepro(text){
 const hasPath=RUST_CRATE_PATH.test(text);
 const hasTest=RUST_TEST_FENCE.test(text);
 if(hasPath&&hasTest)return;
 const missing=[];
 if(!hasPath)missing.push('crates/.../*.rs path');
 if(!hasTest)missing.push('fenced rust #[test] code block');
 need(false,`research-note bug reports on this track require a concrete crates/.../*.rs path and a fenced rust #[test] reproducer (missing ${missing.join(' and ')})`);
}

export function validateOpenArtifactBytes(bytes,kind,{policyVersion=6,ethlibLint=false,researchNoteRequireRustRepro=false}={}){
 need(bytes instanceof Uint8Array&&['formal','research-note','ratchet'].includes(kind),'artifact bytes and evidence kind required');
 if(kind==='ratchet'){
  // Raw ratchet artifacts are data for the isolated checker; only their hash and a bounded summary go on chain.
  need(bytes.byteLength>=3&&bytes.byteLength<=MAX_RATCHET_ARTIFACT,`ratchet artifact must contain 3..50,331,648 bytes (got ${bytes.byteLength})`);
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  // Compact JSON is allowed (a pretty-printed netlist would be several times larger);
  // the isolated checker re-parses strictly (duplicate keys, floats and NaN rejected).
  let artifact;try{artifact=JSON.parse(text);}catch{need(false,'ratchet artifact must be JSON');}
  need(artifact&&typeof artifact==='object'&&!Array.isArray(artifact)&&RATCHET_CHECKERS.includes(artifact.format),'ratchet artifact must be a JSON object with a known checker format');
  return text;
 }
 const version=leanPolicyVersion({version:policyVersion});
 const maximum=kind==='formal'?(version>=7?262144:32768):12000;
 need(bytes.byteLength>=3&&bytes.byteLength<=maximum,`artifact must contain 3..${maximum.toLocaleString('en-US')} UTF-8 bytes (got ${bytes.byteLength.toLocaleString('en-US')})`);
 const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
 need(text.trim().length>0&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text),'nonempty UTF-8 artifact without control characters required');
 if(kind==='formal'){
  const b=parseProblemJSON(bytes,'Submission artifact JSON');
  if(b.version===2){validateFullLeanBundle(b,{policyVersion:leanPolicyVersion({version:policyVersion}),ethlibLint});return text;}
  need(exact(b,['version','definitions','statement','proof','dependencies'])&&b.version===1&&Array.isArray(b.definitions)&&b.definitions.length<=8&&typeof b.statement==='string'&&b.statement===b.statement.trim()&&Buffer.byteLength(b.statement)>0&&Buffer.byteLength(b.statement)<=4000&&typeof b.proof==='string'&&b.proof.startsWith('by\n')&&Buffer.byteLength(b.proof)<=12000&&Array.isArray(b.dependencies)&&b.dependencies.length<=4,'bounded exact formal bundle required; run check for expression validation');
 }else if(kind==='research-note'){
  if(ethlibLint)assertEthlibContributingCompliance(text,{kind:'markdown',prefix:'Open research: '});
  if(researchNoteRequireRustRepro)assertResearchNoteRustRepro(text);
 }
 return text;
}

const AGENT_ATTRIBUTION_FIELDS=['model','harness','reviewer_model','effort','workflow'];
function validateAgentMetadata(agent){
 need(agent&&typeof agent==='object'&&!Array.isArray(agent),'attribution.agent must be an object');
 const keys=Object.keys(agent);
 need(keys.length>=1&&keys.every(k=>AGENT_ATTRIBUTION_FIELDS.includes(k)),'attribution.agent keys must be a subset of model, harness, reviewer_model, effort, workflow');
 for(const k of keys){
  const v=agent[k];
  need(typeof v==='string'&&v===v.trim()&&v.length>=1&&v.length<=80&&!/[\u0000-\u001f\u007f]/.test(v)&&!v.startsWith('REPLACE:'),`attribution.agent.${k} must be 1..80 plaintext chars`);
 }
}

export function validateOpenSubmission(s,{wallet:signer,problem='p-vs-np',requireLicense}={}){
 const id=typeof problem==='string'?problem:problem.descriptor.id;
 const enforceLicense=requireLicense??shouldRequireSubmissionLicense(problem);
 need(exact(s,['schema_version','problem','kind','title','claim','novelty','prior_art','research_direction','provenance','evidence','dependencies','attribution','limitations'])&&s.schema_version===3&&s.problem===id,'exact open submission schema required');
 need(['lemma','counterexample','algorithm','construction','failed-approach','infrastructure','research-note'].includes(s.kind),'unknown contribution kind');
 for(const [k,min,max] of [['title',8,160],['claim',40,3000],['novelty',40,2000],['limitations',30,2000],['research_direction',10,160]])need(str(s[k],min,max),'bounded substantive '+k+' required'+` (${min}..${max} chars, got ${got(s[k],min)})`);
 validateProvenance(s.provenance);
 need(Array.isArray(s.prior_art)&&s.prior_art.length<=8,'at most eight prior art entries');
 for(const p of s.prior_art)need(exact(p,['reference','relationship'])&&str(p.reference,5,500)&&str(p.relationship,20,1000),'describe actual relationship to prior art'+` (${span('reference',p?.reference,5,500)}; ${span('relationship',p?.relationship,20,1000)})`);
 const e=s.evidence,ratchet=e?.kind==='ratchet';
 need(exact(e,['kind','artifact_path','reproduce',...(ratchet?['ratchet']:[])])&&['formal','research-note','ratchet'].includes(e.kind)&&str(e.reproduce,20,1000),'explicit evidence kind and reproduction required'+` (kind formal|research-note|ratchet; ${span('reproduce',e?.reproduce,20,1000)})`);
 const m=typeof e.artifact_path==='string'&&e.artifact_path.match(artifactPath);
 need(m&&(e.kind==='research-note'?m[1]==='notes'&&m[3]==='md':m[1]==='artifacts'&&m[3]==='json'),'contained artifact path for evidence kind required');
 need(s.kind!=='research-note'||e.kind==='research-note','research notes cannot claim formal verification');
 if(e.kind==='research-note')need(NOTE_ALLOWED_KINDS.includes(s.kind),'research-note evidence requires kind counterexample, failed-approach or research-note; submit positive lemmas, algorithms and constructions as machine-checked formal or ratchet artifacts');
 if(ratchet){
  need(RATCHET_RESEARCH_KINDS.includes(s.kind)&&typeof e.ratchet==='string'&&/^[a-z][a-z0-9_-]{0,63}$/.test(e.ratchet),'ratchet evidence needs an algorithm, construction or infrastructure kind and an enrolled ratchet id'+` (ratchet id 1..64 chars [a-z][a-z0-9_-]*, got ${typeof e.ratchet==='string'?e.ratchet.length:'non-string'})`);
 }
 if(typeof problem==='object'&&problem?.policy){
  need(policyEvidenceKinds(problem.policy).includes(e.kind),`evidence kind ${e.kind} is not accepted by this track's policy`);
  if(ratchet)need(policyRatchets(problem.policy).some(r=>r.id===e.ratchet),'ratchet id is not enrolled in this track policy');
 }
 need(Array.isArray(s.dependencies)&&s.dependencies.length<=8,'bounded contribution dependencies required');
 const seen=new Set();for(const dep of s.dependencies){need(exact(dep,['id','use','importance'])&&str(dep.id,1,100)&&str(dep.use,30,1500)&&str(dep.importance,30,1500)&&!seen.has(dep.id),'unique dependency with substantive use required'+` (${span('id',dep?.id,1,100)}; ${span('use',dep?.use,30,1500)}; ${span('importance',dep?.importance,30,1500)})`);seen.add(dep.id);}
 const hasLicense=Object.hasOwn(s.attribution??{},'license');
 const hasAgent=Object.hasOwn(s.attribution??{},'agent');
 need(exact(s.attribution,['wallet','contributions',...(hasLicense?['license']:[]),...(hasAgent?['agent']:[])])&&wallet(s.attribution.wallet)&&s.attribution.wallet.toLowerCase()===signer?.toLowerCase()&&str(s.attribution.contributions,20,1500),'attribution must match signing wallet'+` (and ${span('contributions',s.attribution?.contributions,20,1500)})`);
 if(hasLicense)need(s.attribution.license===SUBMISSION_LICENSE_SPDX,`attribution.license must equal ${SUBMISSION_LICENSE_SPDX}`);
 if(enforceLicense)need(hasLicense,`attribution.license must equal ${SUBMISSION_LICENSE_SPDX} for new submissions on this track`);
 if(hasAgent)validateAgentMetadata(s.attribution.agent);
 need(![s.title,s.claim,s.novelty,s.limitations,s.research_direction,s.attribution.contributions].some(t=>t.startsWith('REPLACE:')),'replace template guidance with actual evidence');
 return s;
}

export function decodeOpenSubmission(bytes,options){
 need(bytes.byteLength<=16000,'record exceeds 16,000 bytes');
 return validateOpenSubmission(parseProblemJSON(bytes,'Submission record JSON'),options);
}

export function openSubmissionBlobs({claim,tree,baseTree,head}){
 const m=claim.submission_path.match(recordPath);need(m,'valid submission path required');
 need(head.parents?.length===1&&head.parents[0].sha===claim.base,'one contribution commit directly on signed canonical base required');
 for(const t of [tree,baseTree])need(!t.truncated&&Array.isArray(t.tree)&&new Set(t.tree.map(e=>e.path)).size===t.tree.length,'complete unique immutable tree required');
 const old=new Map(baseTree.tree.filter(e=>e.type!=='tree').map(e=>[e.path,e])),current=new Map(tree.tree.filter(e=>e.type!=='tree').map(e=>[e.path,e]));
 const changed=[...new Set([...old.keys(),...current.keys()])].filter(p=>['sha','mode','type'].some(k=>old.get(p)?.[k]!==current.get(p)?.[k]));
 const artifact=changed.find(p=>p!==claim.submission_path),a=artifact?.match(artifactPath);
 need(changed.length===2&&changed.includes(claim.submission_path)&&a&&a[2]===m[1]&&((a[1]==='artifacts'&&a[3]==='json')||(a[1]==='notes'&&a[3]==='md'))&&changed.every(p=>!old.has(p)),'add exactly one new record and matching new artifact; no other changes');
 const blob=p=>{const e=current.get(p);need(e?.mode==='100644'&&e.type==='blob'&&isCommit(e.sha),'plain regular immutable files required');return e.sha;};
 return {artifactPath:artifact,artifactSha:blob(artifact),submissionSha:blob(claim.submission_path)};
}
