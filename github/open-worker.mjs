import {intakeEnvironment,intakeSummary,probeEnabled} from '../src/formal-intake.mjs';
import {capConfig,classifyIntakeFailure,isNewerClaimOrCommandComment,shouldAutoCloseTerminalFailure,TERMINAL_CLOSE_NOTICE} from '../src/intake-cap.mjs';
import {creditedIntakeRow,indexCreditedStatement} from './intake-index.mjs';
// Execute the reviewed open research protocol for one selected signed claim. All
// transaction stages use the same exact-call journal as the historical pilot.
import fs from 'node:fs';
import {recoverExecutorOperation,recoverResearchOperation,temporaryResearchFailure} from './research-recovery.mjs';
import {STUDIO_READ_EXIT,STUDIO_READ_MESSAGE,busyRead,contractReadLimit} from './studio-overload.mjs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {abi,createAccount} from 'genlayer-js';
import {GitHub,executeDecision,latestCheck} from '../src/github.mjs';
import {EvidenceChangedElsewhere,gitBlobSha,readEvidenceFile,serializeEvidenceFile} from './evidence-file.mjs';
import {StudioAuthority,StudioAuthorityV6,verifyFinalizedOutcome} from '../src/studio.mjs';
import {ratchetBeats} from '../src/ratchet.mjs';
import {canonical,digest} from '../src/security.mjs';
import {PRIOR_V7_LIBRARIES} from '../src/full-lean.mjs';
import {verifyOpenCheckout,withPolicyGrace} from '../src/open-research.mjs';
import {legacyRegistrationFence,REGISTRATION_WAIT_MS,exactOpenReport,loadWorkflowOpenProblem,openIndexScope,openTrackScope,positiveId,botComment,readOpenClaimComment,requireClaimAuthor,selectOpenRecoveryClaim,releaseUnfinished,staleOpenRecoveryPR,openClaimLive,advancedBranchHint,slugCollisionHint,requestPages,MAX_OPEN_PR_PAGES} from './open-select.mjs';
import {CanonicalMergeMismatch,isCanonicalAncestor,openClaimStillMergeable,pathsCollide,requiresUpToDateBranch,submissionSlugCandidatePaths} from '../src/canonical-ancestor.mjs';
import {requireOpenNative,verifyOpenAttestation} from './open-verify.mjs';
import {claimFailureOutcome,expireStaleUnmergedClaim,retireUnexecutedRelease,releaseReason} from './claim-recovery.mjs';
import {shortReceipt} from './receipt-form.mjs';
import {journaledTransaction} from './journaled-transaction.mjs';
import {walletIntake} from '../src/wallet-intake.mjs';
import {journaledReview} from './review-transaction.mjs';
import {routedImpactCall} from './federation-worker.mjs';
import {clientFor,read,readAccepted,clean,sleep,retryStudioRead,studioTransactionStatus,FinalizedExecutionError,STUDIO_CLIENT_ENDPOINT} from './runtime.mjs';
import {studioReadInterval,withStudioBatchPacing} from './batch-studio-client.mjs';
import {classifyOpenWorkerStatus} from '../scripts/open-agent.mjs';
import {requiresSubmittedClaim} from '../src/hosted-lean.mjs';
import {assertNoteAllowance,creditedIndexIds,loadCreditedRecords,selectRelatedContributions} from '../src/note-cap.mjs';
import {openBuildPlan} from './open-build-plan.mjs';
import {fetchVerifiedPreverifyArtifact,isolatedProofRejection,preverifyBeforeStart,WAIT_FOR_PREVERIFY} from './preverify-cache.mjs';
import {nativeRatchetConfig} from './open-verify.mjs';

export {selectRelatedContributions};

const PROTOCOL_ROOT=process.env.OPEN_MATH_VERIFIER_DIR||fileURLToPath(new URL('../',import.meta.url));
// Run this checkout's verifier (current admission rules) against the pinned protocol checkout.
const OPEN_VERIFY_SCRIPT=fileURLToPath(new URL('./open-verify.mjs',import.meta.url));
const terminal=new Set(['invalid','expired']);
const secrets=()=>[process.env.GITHUB_TOKEN,process.env.VERIFIER_SIGNING_KEY,process.env.EXECUTOR_SIGNING_KEY,process.env.STUDIO_API_KEY?.trim()].filter(Boolean);
// A Studio transport error can echo the keyed RPC address. Strip configured
// secrets and any Studio API key token before text reaches logs, PR comments,
// check runs or the public evidence branch.
export const redactStudioSecrets=value=>secrets().reduce((text,key)=>text.split(key).join('[redacted]'),String(value))
 .replace(/glk_[A-Za-z0-9._~-]{8,200}/g,'[redacted]');
export const safeError=error=>redactStudioSecrets(error?.message);

export async function authorizeWalletWork({intake,candidate,report,requestedRetry}){
 const {claim,commentId}=candidate;
 const submitted=await intake.has(candidate);
 if(!submitted&&!Object.hasOwn(report.transactions,'register'))
  throw Error('Awaiting the contributor wallet’s finalized Studio submission');
 if(requestedRetry&&!await intake.has(candidate,requestedRetry))
  throw Error('Awaiting the contributor wallet’s finalized request for this retry');
 if(submitted||requestedRetry){
  report.walletIntake={contract:intake.contract,wallet:claim.wallet,claimDigest:digest(claim),pr:claim.pr,commentId,
   submitted,retries:[...new Set([...(report.walletIntake?.retries||[]),...(requestedRetry?[requestedRetry]:[])])]};
 }
 return submitted;
}

export function blockedOpenConsensus(error,failure=String(error.message)){
 if(['STUDIO_REGISTER_DECIDED','STUDIO_MERGE_AWAITING_FINALITY'].includes(error.code))return false;
 return ['WORKER_ATTESTATION_MISMATCH','STUDIO_FINALIZED_OUTCOME_INVALID','STUDIO_REGISTER_UNEXECUTED'].includes(error.code)||
  /UNDETERMINED|CANCELED|LEADER_TIMEOUT|VALIDATORS_TIMEOUT|Finalized execution failed|failed receipt verification|corrected attribution requires|attribution changed before impact/.test(failure);
}

const openPriorScope=d=>d.protocolVersion===6&&d.policyHash&&
 JSON.stringify([d.chainId,d.contract.toLowerCase(),d.repository,d.policyHash]);

export function createOpenPriorCache(deployment){
 const scope=openPriorScope(deployment),records=new Map();
 return d=>scope&&openPriorScope(d)===scope?records:undefined;
}

// Select candidates from this call's index. Research-note caps always use live
// finalized reads, including for the older notes outside the recent window.
export async function prepareOpenPriorContext({attestation,candidate,authorId,deployment,entries,native,skipError=()=>false,priorCache}){
 const evidenceKind=attestation?.evidence?.evidence_kind;
 const relatedCache=evidenceKind==='formal'||evidenceKind==='ratchet'?priorCache?.(deployment):undefined;
 const records=await loadCreditedRecords({ids:creditedIndexIds(entries,{inScope:openTrackScope(deployment),evidenceKind}),
  readRecord:id=>native('get',[id]),skipError,relatedCache});
 assertNoteAllowance({evidenceKind,authorId,records});
 const s=attestation?.evidence?.submission||{};
 return selectRelatedContributions({currentId:candidate.id,authorId,records,
  dependencies:(Array.isArray(s.dependencies)?s.dependencies:[]).map(dep=>dep?.id).filter(id=>typeof id==='string'),
  title:s.title||'',claim:s.claim||'',researchDirection:s.research_direction||''});
}

function cachedRelatedContributions(cached){
 try{const value=JSON.parse(cached)?.related_contributions;return Array.isArray(value)?value:undefined;}
 catch{return undefined;}
}

// Reviewed predecessor policies whose already-registered formal proofs may
// finish settlement after a rotation without weakening verifier soundness:
// - verified-ethereum#1038 & pq-evm-blueprints#1159: objective-only rotations.
// - Wave 2 rotations (pq-theory#2133, verified-ethereum#3221, pq-evm-blueprints#3672):
//   upgraded pinned v7 Lean libraries/images and merit objectives while keeping
//   the same 6-checker Lean kernel rules; only finalized pre-rotation formal
//   registrations verified under PRIOR_V7_LIBRARIES and the pinned pre-Wave-2
//   image may settle.
// Retained policy history alone does not establish equivalent proof rules.
const PRE_WAVE2_V7_IMAGE='ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:ba418ed153df7860f7e42dd2d1bac0f94513c6b27a8518174c01b3e24521de2b';
const reviewedHistoricalPredecessor=new Map([
 ['70093dfc64fbd3586dc6f61b60e143eb2f8cde52a6041531ad22af8082c18d90',{policyHash:'4c12f3a1927907dc5b7c2f3e2a118f92573a3ccdfa3b9efb8fea01a349547e50'}],
 ['dc6cc95455727b481bfeec9c98fd4eda9dd5b797de2e347e6db824aea6cc6e04',{policyHash:'77580ddfcdad10983a0187bbc05913dd7728cb05bf148fc46fa6c280e8c1b08b'}],
 ['45d4a2302eabcd74b2006f870648a4b384f046eacd43843e38ade2c5e69e8795',{policyHash:'92c7cb7f6d4a11a52128ba14e170d1c0bd4e890fd4cc8c449d64ef56602cf675',libraries:PRIOR_V7_LIBRARIES,image:PRE_WAVE2_V7_IMAGE}],
 ['760769f149db5a1595a397dd256ee5618eac861c667f58d0096f9c9695ddb1c7',{policyHash:'70093dfc64fbd3586dc6f61b60e143eb2f8cde52a6041531ad22af8082c18d90',libraries:PRIOR_V7_LIBRARIES,image:PRE_WAVE2_V7_IMAGE}],
 ['ce21d03b3a0834b187ef10d12de70951d59b05217d25208f78b828c0ba7f44ea',{policyHash:'dc6cc95455727b481bfeec9c98fd4eda9dd5b797de2e347e6db824aea6cc6e04',libraries:PRIOR_V7_LIBRARIES,image:PRE_WAVE2_V7_IMAGE}],
]);

function cachedHasIntakeAutomation(cached){
 try{
  const parsed=JSON.parse(cached);
  const ctx=typeof parsed?.context==='string'?JSON.parse(parsed.context):null;
  return Boolean(ctx&&Object.hasOwn(ctx,'intake_automation'));
 }catch{return false;}
}

export function formatIntakeAutomation(intake){
 if(!intake||typeof intake!=='object'||intake.probe!=='available')return null;
 const parts=intake.parts;
 if(!parts||typeof parts!=='object'||!Number.isSafeInteger(parts.fallen)||!Number.isSafeInteger(parts.total)||parts.total<=0)return null;
 const tactics=parts.by_tactic&&typeof parts.by_tactic==='object'
  ?Object.keys(parts.by_tactic).filter(k=>parts.by_tactic[k]>0).sort()
  :[];
 const detail=tactics.length?` (${tactics.join(', ')})`:'';
 return `${parts.fallen}/${parts.total} closed${detail}`.slice(0,160);
}

export async function openEvidenceJSON({attestation,problem,candidate,authorId,cached,relatedContributions=[]}){
 const {claim,id,commentId,createdAt}=candidate;
 const {evidence:e,submission:s}=await verifyOpenAttestation(attestation,{problem,claim,authorId,commentId,createdAt});
 const intakeAutomation=e.evidence_kind==='formal'&&(cached===undefined||cachedHasIntakeAutomation(cached))
  ?formatIntakeAutomation(e.intake):null;
 const context=JSON.stringify({
  title:s.title,novelty:s.novelty,prior_art:s.prior_art,dependencies:s.dependencies,
  attribution:s.attribution.contributions,limitations:s.limitations,
  scope_note:'Contribution scope and novelty are separate merit questions. A GitHub author may control multiple agent wallets.',
  ...(intakeAutomation?{intake_automation:intakeAutomation}:{}),
 });
 if(context.length>12000)throw Error('Research context exceeds the contract limit');
 const evidenceJSON=JSON.stringify({
  id,problem:claim.problem,policy:claim.policy,protocol_commit:claim.protocol_commit,worker_commit:e.worker_commit,
  contract:problem.deployment.contract,repository:claim.repository,branch:claim.branch,
  pr:claim.pr,head:claim.head,base:claim.base,wallet:claim.wallet,claim_digest:digest(claim),
  submission_hash:claim.submission_hash,github_author_id:authorId,claim_comment_id:commentId,claim_comment_created_at:createdAt,
  github_account_created_at:e.github_account_created_at,github_account_type:e.github_account_type,
  statement_hash:e.statement_hash,proposition_hash:e.proposition_hash,artifact_hash:e.artifact_hash,bundle_hash:e.bundle_hash,
  verification:e.verification,claim:s.claim,kind:s.kind,research_direction:s.research_direction,provenance:s.provenance,
  dependencies:s.dependencies.map(dep=>dep.id),verified_dependencies:e.verified_dependencies.map(({id,artifact_hash,proof_body_use})=>({id,artifact_hash,proof_body_use})),
  formal_statement:e.formal_statement,proof:e.proof,context,evidence_kind:e.evidence_kind,artifact_path:e.artifact_path,
  ...(e.evidence_kind==='ratchet'?{ratchet:e.ratchet}:{}),
  // A saved report keeps its original selection so resuming never re-derives it.
  related_contributions:(cached!==undefined&&cachedRelatedContributions(cached))||relatedContributions,
 });
 if(Buffer.byteLength(evidenceJSON)>65536)throw Error('Research evidence exceeds the contract limit');
 if(cached!==undefined&&cached!==evidenceJSON)throw Error('Cached report differs from signed verifier evidence');
 return evidenceJSON;
}

// ResearchV6 stores a compact header; the digest binds every other byte.
export const V6_HEADER_FIELDS=['id','problem','policy','protocol_commit','worker_commit','contract','repository','branch','pr','head','base','wallet','claim_digest','submission_hash','github_author_id','statement_hash','proposition_hash','artifact_hash','bundle_hash','kind','evidence_kind','artifact_path','dependencies','verified_dependencies','verification'];

export function requireOpenRecord(record,evidenceJSON,{settledImpact,protocolVersion}={}){
 if(record?.digest!==digest(evidenceJSON))throw Error('Native record differs from signed verifier evidence');
 const full=JSON.parse(evidenceJSON);
 const expected=protocolVersion===6?{...Object.fromEntries(V6_HEADER_FIELDS.map(key=>[key,full[key]])),
  verified_trunk_dependencies:full.verified_trunk_dependencies??[],...(full.ratchet?{ratchet:full.ratchet}:{})}:full;
 const actual=protocolVersion===6?Object.fromEntries(Object.keys(expected).map(key=>[key,record.evidence?.[key]])):{...record.evidence};
 if(protocolVersion===6&&record.evidence_digest!==record.digest)throw Error('Native compact record lacks its evidence digest');
 // Studio may represent native integers as canonical decimal strings.
 for(const key of ['pr','github_author_id','claim_comment_id','github_account_created_at']){
  if(actual[key]===String(expected[key]))actual[key]=expected[key];
 }
 if(canonical(actual)!==canonical(expected))throw Error('Native record fields differ from signed verifier evidence');
 if(settledImpact&&(record.status!=='credited'||record.reserve_settled!==true||
  settledImpact.status!=='settled'||settledImpact.downstream!==expected.id||
  settledImpact.source_digest!==record.digest||String(settledImpact.budget)!==record.impact_reserve||
  settledImpact.returned_points!==record.reserve_returned)){
  throw Error('Finalized contribution and reserve settlement do not agree');
 }
 return record;
}

// A confirmed failed deterministic payment can be resumed with the contract's
// route-bound entry point. Keep both receipts and revalidate the original failure.
export async function settleOpenImpact({id,impact,transactions,tx,recoverOnly=false}){
 const call=routedImpactCall(id,impact);
 const previous=transactions[call.stage];
 if(call.method!=='settle_impact'||!previous?.failedReceipt)
  return tx(call.stage,call.method,call.args,recoverOnly);
 try{
  return await tx(call.stage,call.method,call.args,true);
 }catch(error){
  if(!(error instanceof FinalizedExecutionError)||error.hash!==previous.hash)throw error;
 }
 const route=impact.route_commitments_hash;
 if(typeof route!=='string'||!/^[a-f0-9]{64}$/.test(route))throw Error('Missing native settlement route commitment');
 const round=Number(impact.round);
 return tx(`settle-impact-r${round}-route0-${route}`,'settle_impact_routed',[id,round,0,route],recoverOnly);
}

// deferWindow lets a fresh merge return while the post-merge impact window runs;
// a later worker pass (drainElapsedCreditedImpacts or a resumed claim) settles it.
export async function reconcileOpenImpact({id,record,report,native,tx,waitWindow,recordState,save,witness,deferWindow=false,now=Date.now}){
 let impact=await native('get_impact',[id]);
 // ResearchV6 passes the exact registered bytes as a witness to review_impact.
 const review=round=>witness===undefined?[id,round]:[id,round,witness];
 // A zero-dependency reserve is settled inside confirm_merge (ResearchV6): no review_impact.
 if(witness!==undefined&&impact.status==='settled'&&!Object.keys(report.transactions).some(stage=>stage.startsWith('impact-'))){
  report.impact=impact;
  await recordState({settledImpact:impact});
  return {deferred:false};
 }
 // confirm_merge pays documentary work in full. An empty impact record is
 // the contract's final state for a note that has never started impact review.
 if(record.evidence.evidence_kind==='research-note' && impact.status==='not-requested' &&
    !Object.keys(report.transactions).some(stage=>stage.includes('impact'))){
  const budget=record.award_budget;
  if(impact.downstream!==id || Object.keys(impact).length!==2 ||
     (report.impact && canonical(report.impact)!==canonical(impact)) ||
     record.evidence.id!==id || record.status!=='credited' || record.verdict?.accept!==true ||
     typeof budget!=='string' || !/^[1-9][0-9]*$/.test(budget) || record.verdict.award!==budget ||
     record.initial_paid!==budget || record.credited_points!==budget ||
     record.impact_reserve!=='0' || record.reserve_returned!=='0' || record.reserve_settled!==true ||
     !Array.isArray(record.evidence.verified_dependencies) || record.evidence.verified_dependencies.length ||
     !/^[0-9a-f]{40}$/.test(record.merge_commit) || record.merge_commit!==report.outcome?.mergeCommit)
   throw Error('Native research note does not match the confirmed merge and fully paid award');
  report.impact=impact;
  return {deferred:false};
 }
 if(['not-requested','challenged'].includes(impact.status)){
  const round=Number(impact.round||0);
  // An admitted attribution case can temporarily block routing. Check that
  // condition before creating an exact write journal; a deterministic failed
  // review must not poison the eventual legitimate impact call.
  const proposal=await native('get_impact_route_proposal',[id]);
  if(Number(proposal.round)!==round)throw Error('Impact round changed before review');
  if(impact.status==='challenged'&&impact.route_commitments_hash!==proposal.route_commitments_hash)
   throw Error('Attribution route changed; reconcile recipients before the challenged impact review');
  await tx(`impact-r${round}`,'review_impact',review(round));
  impact=await native('get_impact',[id]);
 }
 report.impact=impact;
 await save();
 if(impact.status==='provisional'){
  await tx(`impact-r${impact.round}`,'review_impact',review(Number(impact.round)),true);
  const remainingMs=Number(impact.deadline)*1000+1500-now();
  if(deferWindow===true&&Number.isFinite(remainingMs)&&remainingMs>15000){
   report.impact=impact;
   await save();
   return {deferred:true};
  }
  await waitWindow(impact);
  impact=await native('get_impact',[id]);
  if(impact.status==='challenged')throw Error('Impact challenge paused reserve settlement. Credit issued at merge remains settled.');
  if(impact.status==='provisional'){
   const proposal=await native('get_impact_route_proposal',[id]);
   if(Number(proposal.round)!==Number(impact.round)||Number(proposal.routing_revision)!==Number(impact.routing_revision)||proposal.route_commitments_hash!==impact.route_commitments_hash)
    throw Error('Attribution route changed; explicit reconciliation required before settlement');
   await settleOpenImpact({id,impact,transactions:report.transactions,tx});
  }
 }
 const settledImpact=await native('get_impact',[id]);
 if(settledImpact.status!=='settled')throw Error('Native reserve settlement is still pending');
 const round=Number(settledImpact.round);
 if(!Array.isArray(settledImpact.eligible))throw Error('Settled impact eligibility is missing');
 await tx(`impact-r${round}`,'review_impact',review(round),true);
 if(settledImpact.eligible.length){
  await settleOpenImpact({id,impact:settledImpact,transactions:report.transactions,tx,recoverOnly:true});
 }
 // Reserve settlement can increase the downstream author's net credit.
 await recordState({settledImpact});
 return {deferred:false};
}

export function expireUnregisteredOpenReport(report){
 if(Object.hasOwn(report.transactions,'register'))return false;
 report.status='expired';
 report.expiredBeforeRegistration=true;
 report.completedAt=new Date().toISOString();
 delete report.blockedConsensus;
 return true;
}

function invalidateUnregisteredOpenReport(report){
 if(Object.hasOwn(report.transactions,'register'))return false;
 report.status='invalid';report.invalidBeforeRegistration=true;
 report.completedAt=new Date().toISOString();delete report.blockedConsensus;
 return true;
}

export function openClaimFailureOutcome(report,error){
 if(report.expiredBeforeRegistration===true&&!Object.hasOwn(report.transactions,'register'))return {status:'expired'};
 if(report.invalidBeforeRegistration===true&&!Object.hasOwn(report.transactions,'register'))return {status:'invalid'};
 if(error.code==='DEPENDENCY_AUDIT_LIMIT'&&!report.attestation&&!report.record&&!report.transactions.register)
  return {status:'dependency-audit-pending'};
 if(!report.record && !report.transactions.register && temporaryResearchFailure(error)) return {status:'verifying'};
 return claimFailureOutcome(report,error);
}

const MAX_TERMINAL_CLOSE_COMMENT_PAGES=3;
const FATAL_WORKER_ERROR_RE=/Wrong enrolled operator|Wrong enrolled verifier|Reviewed problem |Reviewed open research deployment required|Wrong native chain|Malformed evidence index|Malformed PR queue|Malformed comment queue|Repository enrollment required|configuration.*mismatch|differs from the reviewed|cold upgrader|live upgrader|refresh tools to the pinned protocol commit|untracked files in trusted protocol checkout|Pinned Lean image ID required|Pinned TRUSTED_RATCHET_IMAGE required|Proof verifier used a different Lean image|Invalid trusted legacy adapter manifest|GitHub PR merge status is missing|Cannot connect to the Docker daemon|No such image|isolated verification did not finish|proof check did not finish/;

export async function recordOpenFailure({report,error,failure=String(error.message),save,check,finalizedCheck,releaseOnly=false}){
 failure=redactStudioSecrets(failure);
 const {status,registrationRejection}=openClaimFailureOutcome(report,error);
 report.status=status;
 if(registrationRejection){
  report.registrationRejection=registrationRejection;
  report.completedAt=new Date().toISOString();
  delete report.blockedConsensus;
 }else{
  // A failed release leaves the fence as it found it: it never reopens a fenced claim for
  // automatic processing, and a release that timed out in Studio is not a failed review.
  report.blockedConsensus=releaseOnly?report.blockedConsensus===true:blockedOpenConsensus(error,failure);
 }
 // This marker comes only from this run's verified native decision and check
 // publication, never from a saved report. Stale-claim expiry still revokes it.
 // On ResearchV6 an approved claim stays 'provisional' on-chain until confirm_merge.
 const preserveFinalized=!registrationRejection&&finalizedCheck&&!report.mergeCommit&&['approved','credited','provisional'].includes(report.record?.status);
 report.error=failure;
 report.temporaryFailure=temporaryResearchFailure(error);
 if(status==='invalid'&&!report.temporaryFailure&&!report.blockedConsensus&&error?.fatal!==true&&!FATAL_WORKER_ERROR_RE.test(failure)){
  report.completedAt??=new Date().toISOString();
 }
 // The scheduled sweep waits RELEASE_RETRY_MS before it tries this release again.
 // An ambiguous broadcast counts as temporary, yet it may never resolve by itself.
 if((releaseOnly||releaseUnfinished(report))&&(!report.temporaryFailure||/^Ambiguous broadcast for journal stage /.test(String(error?.message))))
  report.releaseFailedAt=new Date().toISOString();
 if(preserveFinalized){
  const nowIso=new Date().toISOString();
  report.mergeFailedAt=nowIso;
  report.operationalErrors??=[];
  report.operationalErrors.push({stage:'post-finalization',message:failure,at:nowIso,
   finalizedCheck,recordStatus:report.record.status});
 }
 await save();
 if(status==='dependency-audit-pending')await check('open-mathematics/evidence','action_required','Proof checks passed · dependency credit pending',
  'The verifier reached its limit tracing proof reuse. The operator must resolve attribution before GenLayer review.',report.id);
 else if(registrationRejection)await check('open-mathematics/finalized','failure','GenLayer registration rejected',registrationRejection.reason,registrationRejection.hash);
 else if(report.status!=='credited'&&!preserveFinalized)await check(report.attestation?'open-mathematics/finalized':'open-mathematics/evidence','failure','Contribution processing stopped',report.error,report.id);
}

// A fresh concurrent registration can fail without opening a native window.
// Only the exact failed call observed by this worker can release its slot.
// The scheduler still checks the published report and terminal index entry.
const duplicateRegistrations=new WeakMap();
function duplicateRegistration(report,error,d,writer){
 const entry=report.transactions.register,failed=entry?.failedReceipt;
 if(!(error instanceof FinalizedExecutionError)||error.stage!=='register'||
    error.reason!=='statement or artifact already reserved credited or historical'||
    report.status!=='rejected'||report.registrationRejection?.reason!==error.reason||
    report.registrationRejection.hash!==error.hash||report.temporaryFailure!==false||
    report.record||report.recordAcceptedOnly||report.blockedConsensus||report.operatorStop||report.registrationPendingSince||
    !Number.isFinite(Date.parse(report.completedAt))||Object.keys(report.transactions).length!==1||
    entry?.hash!==error.hash||!/^0x[0-9a-f]{64}$/.test(error.hash)||!Number.isSafeInteger(entry.nonce)||entry.nonce<0||
    !Number.isFinite(Date.parse(entry.signedAt))||Object.keys(entry).length!==5||
    failed?.txExecutionResultName!=='FINISHED_WITH_ERROR'||failed.hash!==entry.hash||failed.method!=='register'||
    failed.from_address?.toLowerCase()!==d.verifier.toLowerCase()||failed.to_address?.toLowerCase()!==d.contract.toLowerCase()||
    canonical(failed)!==canonical(error.receipt)||typeof report.evidenceJSON!=='string')return;
 verifyFinalizedOutcome(failed,{execution:'ERROR'});
 const argsSha256=digest(abi.calldata.encode([report.evidenceJSON]));
 if(failed.argsSha256!==argsSha256||canonical(entry.intent)!==canonical({
  address:d.contract.toLowerCase(),sender:d.verifier.toLowerCase(),method:'register',argsSha256,independent:false,
 }))return;
 const result=Object.freeze({id:report.id,commentId:report.commentId,status:'registration-rejected',hash:entry.hash});
 duplicateRegistrations.set(result,{writer,reportDigest:digest(clean(report))});
 return result;
}

// Saved evidence alone cannot stand in for the native error on this exact
// attempt. A restarted writer must follow the usual recovery path.
export function confirmedDuplicateRegistration(result,writer,report){
 const witness=duplicateRegistrations.get(result);
 duplicateRegistrations.delete(result);
 return Boolean(witness&&witness.writer===writer&&!writer.stopped&&witness.reportDigest===digest(report));
}

export async function bindOpenRegistration({github,report,candidate,problem,expire,save}){
 const {claim,envelope,commentId,createdAt}=candidate;
 try{
  const selected=await github.bindAuthor(envelope,{commentId,createdAt});
  if(selected.state!=='open'||selected.merged!==false||selected.draft===true||selected.mergeable===false||
   selected.base.ref!==problem.deployment.branch||selected.head?.sha!==claim.head||
   !await openClaimLive({github,claim,pr:selected}))
   throw Error('Canonical PR changed before registration');
  return selected;
 }catch(error){
  if(!Object.hasOwn(report.transactions,'register')){
   try{
    const current=await github.pr(claim.pr);
    if(current.merged===true||await expire(current)){
     if(report.status!=='expired'&&expireUnregisteredOpenReport(report))await save();
    }else{
     let original;
     try{original=await github.request(`/issues/comments/${commentId}`);}
     catch(readError){if(readError.message!=='GitHub 404')throw readError;}
     let valid=false;
     if(original){
      try{
       const parsed=await readOpenClaimComment({comment:original,problem,commentId});
       requireClaimAuthor(parsed,original,current,problem.deployment);
       valid=parsed.createdAt===createdAt&&canonical(parsed.envelope)===canonical(envelope);
      }catch{}
     }
     if(!valid&&invalidateUnregisteredOpenReport(report))await save();
    }
   }catch(recovery){
    if(recovery instanceof EvidenceChangedElsewhere)throw recovery;
    error.message+='; stale-claim inspection: '+String(recovery.message);
   }
  }
  throw error;
 }
}

export async function adjudicateOpenRecord({id,record,tx,witness}){
 if(!['submitted','challenged'].includes(record.status))return false;
 const round=Number(record.round);
 // ResearchV6 commits the round-0 content fence in register; later rounds still begin explicitly.
 if(witness===undefined||round>=1)await tx(`begin-adjudicate-r${round}`,'begin_adjudication',[id,round]);
 await tx(`adjudicate-r${round}`,'adjudicate',witness===undefined?[id,round]:[id,round,witness]);
 return true;
}

/** Release method for a stale ResearchV6 claim: the round-0 fence is only returned when adjudicate was never attempted. */
export function openReleaseMethod(protocolVersion,transactions){
 if(protocolVersion!==6)return 'release_unmerged';
 return Object.keys(transactions).some(stage=>stage.startsWith('adjudicate-r')||stage.startsWith('begin-adjudicate-r'))?'release_unmerged':'release_unadjudicated';
}

export const WINDOW_MARGIN_MS=1500;
const STUDIO_FINALITY_WINDOW_MS=30_000;
// A window with less than this left is simply waited out.
export const WINDOW_DEFER_MIN_MS=15_000;
/** Rolling pipeline switch (ResearchV6 only): a claim's pass ends while its challenge window runs. */
export const openPipelineEnabled=(env=process.env)=>/^(1|true|on)$/i.test(String(env?.OPEN_WORKER_PIPELINE??'').trim());
/**
 * Act on Studio's ACCEPTED status for a claim's register and review transactions
 * (ResearchV6 pipeline only): the next transaction is sent, and the pass ends at the open
 * challenge window, without waiting for FINALIZED. Merge, credit, release and every
 * published outcome still wait for FINALIZED receipts and finalized state. Default off.
 */
export const openActOnAcceptedEnabled=(env=process.env)=>/^(1|true|on)$/i.test(String(env?.OPEN_WORKER_ACT_ON_ACCEPTED??'').trim());
const reportReceiptForm=env=>/^(1|true|on)$/i.test(String(env.OPEN_WORKER_SHORT_RECEIPTS??'').trim())?shortReceipt:undefined;
/**
 * Bookkeeping for one pass that may act on ACCEPTED results. `early(method)` says whether
 * a transaction may return at ACCEPTED; `note` remembers a stage that did; while one is
 * `pending()` the record is read from accepted state, because finalized state does not
 * show it yet. A successful appeal executes an accepted transaction again, so nothing
 * but the review transaction and the end of the pass may follow from such a result:
 * `settle()` waits for FINALIZED on every noted stage (through `finalize`, which throws
 * when one did not finalize as accepted) and ends early returns for the rest of the pass.
 * It resolves true when it had something to finalize, and the caller reads the record again.
 * When it throws, nothing is pending any more: the pass has failed and reads finalized state.
 */
export function openAcceptedStages({enabled=false,finalize}){
 const open=new Map();
 let active=enabled===true;
 return {
  early:method=>active&&['register','adjudicate'].includes(method),
  note(stage,call,entry){if(entry?.receipt==null)open.set(stage,call);},
  pending:()=>open.size>0,
  async settle(){
   active=false;
   if(!open.size)return false;
   // Taken out first: a stage that fails to finalize is not waited for a second time in this pass.
   const stages=[...open];
   open.clear();
   for(const [stage,call] of stages)await finalize(stage,call);
   return true;
  },
  abandon(){active=false;open.clear();},
 };
}

// A record read at ACCEPTED can outlive that execution. Check the exact native
// registration before keeping or dropping it, including on a later worker pass.
export async function settleOpenAcceptedRecord({report,readFinal,save,readRegistration,address,sender,verified,receiptForm,onDropped}){
 if(report.recordAcceptedOnly!==true)return null;
 const {register}=report.transactions;
 if(!register?.hash)return 'pending';
 const hash=register.hash;
 let outcome=verified;
 if(!outcome){
  const receipt=await readRegistration(hash),status=studioTransactionStatus(receipt);
  if(!['FINALIZED','CANCELED'].includes(status))return 'pending';
  // Reuse the journal's verification and persistence on the single native read.
  try{
   outcome=await journaledTransaction({client:{getTransaction:async()=>receipt},address,sender,method:'register',
    args:[report.evidenceJSON],transactions:report.transactions,stage:'register',recoverOnly:true,save,receiptForm});
  }catch(error){outcome=error;}
 }
 if(!(outcome instanceof Error)&&outcome.hash===hash&&outcome.receipt){
  await readFinal();
  return 'confirmed';
 }
 if(outcome.code==='STUDIO_REGISTER_DECIDED')return 'pending';
 if(outcome.hash!==hash||!(outcome instanceof FinalizedExecutionError||outcome.code==='STUDIO_REGISTER_UNEXECUTED'))throw outcome;
 delete report.record;delete report.recordAcceptedOnly;
 report.status='registration-pending';
 await save();
 // The registration decides the failure even if another stage failed first.
 onDropped?.(outcome);
 return 'dropped';
}

/**
 * Accepted claims that are not credited yet. The contract shows the jury credited
 * records only, so a review that starts while these are in flight does not see them.
 */
export function inFlightAcceptedIds(entries,deployment,ownId){
 return (Array.isArray(entries)?entries:[]).filter(entry=>openIndexScope(entry,deployment)&&entry.id!==ownId&&
  typeof entry.id==='string'&&['provisional','approved'].includes(entry.status)).map(entry=>entry.id).slice(0,50);
}

/** Record, before a review is requested, which accepted claims its jury will not see. */
export async function noteOpenInFlightAtAdjudication({report,record,deployment,id,readIndex,retry,now=Date.now}){
 const stage=`adjudicate-r${Number(record.round)}`;
 // A resumed pass that only recovers the same review keeps the first snapshot.
 if(report.transactions?.[stage]?.hash&&!retry&&report.inFlightAtAdjudication?.[stage])return false;
 // An audit log must not fail a review: an unreadable index is recorded as unknown.
 let ids=null;
 try{ids=inFlightAcceptedIds((await readIndex())?.entries,deployment,id);}catch{}
 report.inFlightAtAdjudication={...(report.inFlightAtAdjudication||{}),[stage]:{at:new Date(now()).toISOString(),...(ids?{ids}:{unavailable:true})}};
 return true;
}

/**
 * End a pass at a verified provisional review while its challenge window runs.
 * Not a failure and not complete: the index keeps needsResume for the merge pass.
 */
export async function deferOpenChallengeWindow({report,record,save,now=Date.now}){
 if(record?.status!=='provisional'||!Number.isSafeInteger(Number(record.deadline)))throw Error('Only an open challenge window can be deferred');
 delete report.error;delete report.temporaryFailure;delete report.blockedConsensus;
 report.windowDeferredAt=new Date(now()).toISOString();
 await save();
 return {deadline:Number(record.deadline)};
}

function ownsOpenMerge(report,approved,pr){
 if(!pr.merged||pr.head?.sha!==approved.head)return false;
 if(report.mergeIntent)return report.mergeIntent.head===approved.head&&report.mergeIntent.base===approved.base;
 // Older workers saved the verified commit after merging.
 return typeof report.mergeCommit==='string'&&report.mergeCommit===pr.merge_commit_sha;
}

/**
 * ResearchV6 decision driver. Happy path: register (done) -> adjudicate(id, 0, witness)
 * -> confirm_merge after the window, with no begin_adjudication, finalize or review_impact.
 * finalize is used only for rejected verdicts and superseded ratchet rungs, which are
 * therefore never merged into the canonical branch.
 */
export async function runOpenV6Decision({id,report,claim,native,tx,recordState,waitWindow,github,expireIfStale,mergeAccepted,reconcileImpact,
 initialRecord,deferWindow=false,resumeMerge=false,now=Date.now,beforeAdjudicate,settle,startOnly=false}){
 const witness=report.evidenceJSON;
 let record=initialRecord??await recordState();
 // `settle` is set when this pass may hold results that Studio has ACCEPTED and not yet
 // FINALIZED. Such a pass may send the first review of a freshly registered claim and end
 // at the open window (again, when a later pass is woken before the window ends),
 // nothing else: before any other step (a later round's
 // begin_adjudication included) every such result is finalized and the record is read
 // again from finalized state. settle() resolves true when it had something to finalize.
 // A pass woken while the window is still open ends there again, as the first pass did.
 const windowOpen=current=>deferWindow===true&&current.status==='provisional'&&Number(current.deadline)*1000+WINDOW_MARGIN_MS-now()>WINDOW_DEFER_MIN_MS;
 if(settle&&!(record.status==='submitted'&&Number(record.round)===0&&witness!==undefined)&&!windowOpen(record)&&await settle())record=await recordState();
 if(beforeAdjudicate&&['submitted','challenged'].includes(record.status))await beforeAdjudicate(record);
 if(await adjudicateOpenRecord({id,record,tx,witness}))record=await recordState();
 if(settle&&record.status!=='provisional'&&await settle())record=await recordState();
 if(record.status==='provisional'){
  await tx(`adjudicate-r${record.round}`,'adjudicate',[id,Number(record.round),witness],true);
  // deferWindow ends this pass at the verified provisional review while the challenge
  // window runs. A later pass under the same lock resumes here and merges or finalizes;
  // the contract accepts confirm_merge and finalize at any time after the deadline.
  const remainingMs=Number(record.deadline)*1000+WINDOW_MARGIN_MS-now();
  if(deferWindow===true&&Number.isFinite(remainingMs)&&(startOnly||remainingMs>WINDOW_DEFER_MIN_MS))
   return {record,rejected:false,deferred:false,windowDeferred:true};
  if(settle&&await settle())record=await recordState();
 }
 if(startOnly)throw Error('Concurrent start requires a provisional review. Resume with the settlement worker.');
 if(record.status==='provisional'){
  await waitWindow(record);
  record=await recordState();
  if(record.status==='challenged')throw Error('Challenge blocks merge. Resume this signed comment for another review.');
 }
 let shouldMerge=record.status==='approved'||(resumeMerge&&record.status==='credited');
 if(record.status==='provisional'){
  const round=Number(record.round),current=await github.pr(claim.pr);
  // A crash after our own canonical merge resumes into confirm_merge.
  const ownMerge=ownsOpenMerge(report,claim,current);
  if(!ownMerge){
   if(await expireIfStale(current))throw Error('Stale PR expired without locking the statement');
   if(current.merged===true)throw new CanonicalMergeMismatch('PR merged before this claim was approved');
  }
  let superseded=false;
  if(record.verdict?.accept===true&&!ownMerge&&record.evidence?.ratchet){
   const live=await native('get_ratchet',[record.evidence.ratchet.id]);
   superseded=!ratchetBeats(live,record.evidence.ratchet.metric_value,live.best_metric);
  }
  if(record.verdict?.accept!==true||superseded){
   await tx(`finalize-r${round}`,'finalize',[id,round]);
   record=await recordState();
   if(superseded)report.superseded=true;
  }else shouldMerge=true;
 }
 if(shouldMerge){
  const outcome=await mergeAccepted(record);
  if(outcome?.status==='credit-pending')return {record,creditPending:true};
  report.outcome=outcome;
  record=await recordState();
 }
 if(record.status==='rejected')return {record,rejected:true};
 if(record.status!=='credited')throw Error('Contribution awaits a resolved contract decision');
 const impact=await reconcileImpact(record);
 return {record,rejected:false,deferred:impact?.deferred===true};
}

// The comment a maintainer named when dispatching this run by hand, if any.
export function dispatchedCommentId(env=process.env){
 if(env.GITHUB_EVENT_NAME!=='workflow_dispatch'||!env.GITHUB_EVENT_PATH)return null;
 try{
  const raw=JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH,'utf8'))?.inputs?.comment_id;
  return typeof raw==='string'&&/^[1-9][0-9]*$/.test(raw)?Number(raw):null;
 }catch{return null;}
}

/**
 * A fenced registered claim is processed again only for its wallet retry or a
 * maintainer dispatch that names it. Every other run may only release the slot of
 * a PR that can no longer use the claim (`selectRelease` returns that cleanup
 * candidate, or null while the PR is current). A current PR stays fenced.
 */
export async function releaseOnlyForFencedClaim({candidate,report,retryHash,explicit=false,selectRelease}){
 if(report?.operatorStop&&!explicit)throw Error(report.error);
 if(legacyRegistrationFence(report)||candidate.recoveryOnly||report?.blockedConsensus!==true||!report.transactions?.register||retryHash)return candidate;
 const release=await selectRelease();
 if(release&&release.recoveryOnly===true&&release.abandonOnly!==true&&release.id===candidate.id&&
  release.createdAt===candidate.createdAt&&canonical(release.envelope)===canonical(candidate.envelope))return release;
 if(explicit)return candidate;
 throw Error('Fenced claim on a current PR awaits its wallet retry');
}

/**
 * Release-only cleanup does not check the saved attestation against today's
 * policy or worker pin: both rotate, and a registered slot must stay releasable.
 * It binds the saved registered bytes to this exact claim instead. The caller
 * then requires the exact native register receipt for these bytes and a native
 * record with their digest before anything is released.
 */
export function savedRegisteredEvidence({report,candidate,deployment:d}){
 const {claim,id,commentId,createdAt}=candidate;
 let e;
 try{e=JSON.parse(report.evidenceJSON);}catch{}
 if(!e||typeof e!=='object'||Array.isArray(e)||e.id!==id||e.claim_digest!==digest(claim)||
  e.contract!==d.contract||e.repository!==d.repository||e.branch!==d.branch||
  e.pr!==claim.pr||e.head!==claim.head||e.base!==claim.base||e.wallet!==claim.wallet||
  e.claim_comment_id!==commentId||e.claim_comment_created_at!==createdAt||
  !positiveId(e.github_author_id)||e.github_author_id!==report.attestation?.evidence?.github_author_id)
  throw Error('Saved registered evidence does not match this signed claim');
 return e;
}

export async function recoverStaleOpenRegistration({github,candidate,deployment,authorId,confirmRegistration,readRecord,expire}){
 if(candidate.recoveryOnly!==true)throw Error('Cleanup-only saved claim required');
 // These callbacks verify the exact native receipt and evidence digest; no
 // archive status is sufficient to grant cancellation authority.
 const confirmed=await confirmRegistration();
 if(confirmed===null)return {status:'unregistered'};
 const record=await readRecord();
 if(!['submitted','provisional','challenged','approved','expired'].includes(record.status))
  throw Error('Cleanup cannot alter credited or rejected native work');
 const current=await github.pr(candidate.claim.pr);
 if(!await staleOpenRecoveryPR({github,candidate,pr:current,authorId,deployment}))
  throw Error('Cleanup requires a stale unmerged PR with the attested original author');
 if(!await expire(current))throw Error('PR became current; cleanup refused');
 const expired=await readRecord();
 if(expired.status!=='expired')throw Error('Native expiration was not confirmed');
 return expired;
}

const execVerifier=promisify(execFile);

/**
 * Use a signed pre-verification result when one exists for this exact claim,
 * otherwise run the pinned verifier. A cached ratchet attestation is re-checked
 * against the live frontier because another rung may have merged meanwhile.
 */
export async function preverifiedOrRun({problem,candidate,authorId,github,native,evidenceKind,run,fetchPreverify=fetchVerifiedPreverifyArtifact,env=process.env,expectRejection=false,expectedProof}){
 const cached=await fetchPreverify({github,problem,candidate,authorId});
 if(expectedProof!==undefined&&(cached?.ok!==true||!cached.attestation?.evidence||digest(cached.attestation.evidence)!==expectedProof))
  throw Object.assign(Error('Concurrent proof changed after selection. Resume with fresh evidence.'),{code:'RESEARCH_NETWORK'});
 // The pipeline started this claim beside open windows, without a conflict check, because
 // its signed result was a rejection. If that is no longer what the cache says, leave the
 // claim for a later pass instead of verifying or registering it now.
 if(expectRejection&&cached?.ok!==false)
  throw Object.assign(Error('Pre-verification result changed after the pipeline judged this claim; retrying'),{code:'RESEARCH_NETWORK'});
 if(cached?.ok===true){
  const e=cached.attestation.evidence;
  if(e?.evidence_kind==='ratchet'){
   const {config,best}=await nativeRatchetConfig({problem,submission:e.submission,readNative:native});
   const value=e.ratchet?.metric_value;
   if(!ratchetBeats(config,value,best))
    throw Error(`Proof verifier rejected: Ratchet ${config.metric} ${value} does not beat the live best ${best} by ${config.min_step_delta}`);
  }
  return cached.attestation;
 }
 if(cached?.ok===false)throw Object.assign(Error(cached.error),cached.code?{code:cached.code}:{});
 // The selector skips the image build when it saw a cached result. If that cache
 // vanished before this step, retry later instead of recording a missing-image rejection.
 const needed=evidenceKind==='research-note'?null:evidenceKind==='ratchet'?'TRUSTED_RATCHET_IMAGE':'TRUSTED_LEAN_IMAGE';
 if(needed&&!env[needed])
  throw Object.assign(Error('Pre-verification cache missed after the verifier image build was skipped; retrying'),{code:'RESEARCH_NETWORK'});
 return run();
}

export async function verifierRun(problem,candidate,protocolRoot=PROTOCOL_ROOT,env=process.env){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'open-math-open-claim-'));
 try{
  const file=path.join(dir,'claim.json');
  fs.writeFileSync(file,JSON.stringify(candidate.envelope),{mode:0o600});
  // Keep the worker's network connections and timers responsive while Lean runs.
  let output;
  try{
   output=await execVerifier(process.execPath,[OPEN_VERIFY_SCRIPT,file],{
    cwd:protocolRoot,encoding:'utf8',timeout:problem.policy.version>=7?2700000:problem.policy.version>=6?1620000:120000,maxBuffer:250000+(probeEnabled(env)?32768:0),
    env:{...intakeEnvironment(env),PATH:env.PATH,GITHUB_REF:env.GITHUB_REF,GITHUB_REPOSITORY:problem.deployment.repository,
     GITHUB_TOKEN:env.GITHUB_TOKEN,VERIFIER_SIGNING_KEY:env.VERIFIER_SIGNING_KEY,
     OPEN_MATH_PROBLEM_DIR:problem.root,OPEN_MATH_VERIFIER_DIR:protocolRoot,TRUSTED_LEAN_IMAGE:env.TRUSTED_LEAN_IMAGE,TRUSTED_RATCHET_IMAGE:env.TRUSTED_RATCHET_IMAGE,
     CLAIM_COMMENT_ID:String(candidate.commentId),CLAIM_CREATED_AT:candidate.createdAt},
   });
  }catch(error){
   // Older pinned verifiers use a single stderr line for transport failures.
   const diagnostic=error.stderr?.trim()||'';
   // The SDK may have already logged a failed read to stderr.
   if(error.code===STUDIO_READ_EXIT&&diagnostic.split(/\r?\n/).at(-1)===STUDIO_READ_MESSAGE)throw busyRead();
   if(/^(fetch failed|GitHub (408|429|500|502|503|504)|GitHub public identity request timed out|GitHub public identity lookup failed|The operation was aborted due to timeout)$/.test(diagnostic))
    throw Object.assign(Error('Network unavailable during proof verification'),{code:'RESEARCH_NETWORK'});
   if(diagnostic==='Isolated verifier rejected: Isolated stage rejected input: Proof reference reduction budget exceeded')
    throw Object.assign(Error('Proof checks passed. The verifier reached its limit tracing dependency credit.'),{code:'DEPENDENCY_AUDIT_LIMIT'});
   throw Error('Proof verifier rejected: '+(diagnostic.slice(-3000)||'isolated verification did not finish'));
  }
  return JSON.parse(output.stdout);
 }finally{
  fs.rmSync(dir,{recursive:true,force:true});
 }
}

// Log only trusted stage names and a transport error code. Keep the original
// error so a service outage cannot be mistaken for a verifier or Studio verdict.
async function serviceStep(stage,operation){
 try{return await operation();}
 catch(error){
  if(temporaryResearchFailure(error)){
   const code=error.cause?.code||error.code;
   console.warn('Temporary service failure during '+stage+
    (typeof code==='string'&&/^[A-Z_]{2,40}$/.test(code)?' ('+code+')':'')+'.');
  }
  throw error;
 }
}

export function appendGithubOutput(key,value,env=process.env){
 const file=env?.GITHUB_OUTPUT;
 if(!file)return false;
 try{fs.appendFileSync(file,`${key}=${value}\n`,'utf8');return true;}
 catch{return false;}
}

export function isSettledClaimFailure({report,error,releaseOnly=false}={}){
 if(releaseOnly)return false;
 if(!report||!['invalid','rejected'].includes(report.status))return false;
 if(report.temporaryFailure===true||report.blockedConsensus===true||report.operatorStop)return false;
 if(error){
  if(error.fatal===true||temporaryResearchFailure(error)||FATAL_WORKER_ERROR_RE.test(String(error.message||'')))return false;
 }
 if(FATAL_WORKER_ERROR_RE.test(String(report.error||'')))return false;
 if(!report.registrationRejection&&classifyIntakeFailure({...report,error:report.error??error?.message})==='state')return false;
 return true;
}

export async function canSafelyCloseTerminalPr({github,prNumber,decidedHead,decidedCommentId,branch,decidedAtMs=NaN}){
 if(!positiveId(prNumber)||!/^[a-f0-9]{40}$/.test(decidedHead||'')||typeof branch!=='string'||!branch||!positiveId(decidedCommentId)){
  return {ok:false,reason:'missing-args'};
 }
 let pr;
 try{pr=await github.request('/pulls/'+prNumber);}
 catch{return {ok:false,reason:'github-read-failed'};}
 if(!pr||typeof pr!=='object')return {ok:false,reason:'pr-unreadable'};
 if(pr.state!=='open'||pr.merged===true)return {ok:false,reason:'pr-not-open'};
 if(pr.base?.ref!==branch)return {ok:false,reason:'base-changed'};
 if(pr.head?.sha!==decidedHead)return {ok:false,reason:'head-changed'};

 for(let page=1;page<=MAX_TERMINAL_CLOSE_COMMENT_PAGES;page++){
  let batch;
  try{batch=await github.request(`/issues/${prNumber}/comments?per_page=100&page=${page}`);}
  catch{return {ok:false,reason:'github-read-failed'};}
  if(!Array.isArray(batch))return {ok:false,reason:'comments-malformed'};
  for(const comment of batch){
   if(!comment||typeof comment!=='object'||!positiveId(comment.id))return {ok:false,reason:'comments-malformed'};
   if(isNewerClaimOrCommandComment(comment,{afterCommentId:decidedCommentId,decidedAtMs})){
    return {ok:false,reason:'newer-claim-or-command'};
   }
  }
  if(batch.length<100)return {ok:true};
  if(page===MAX_TERMINAL_CLOSE_COMMENT_PAGES)return {ok:false,reason:'comments-truncated'};
 }
 return {ok:true};
}

export async function maybeCloseTerminalPr({github,report,prNumber,decidedHead,decidedCommentId,branch,env=process.env,log=console}){
 if(capConfig(env).mode!=='enforce')return {closed:false,reason:'not-enforced',failureKind:null};
 if(report?.blockedConsensus||report?.operatorStop||report?.temporaryFailure||report?.needsResume===true||!report?.completedAt){
  return {closed:false,reason:'not-terminal',failureKind:null};
 }
 const isTerminalCandidate=report?.status==='invalid'
  ||(report?.status==='rejected'&&report?.superseded!==true&&report?.record?.status==='rejected');
 if(!isTerminalCandidate)return {closed:false,reason:'not-terminal',failureKind:null};
 const failureKind=report?.failureKind??classifyIntakeFailure(report);
 if(!shouldAutoCloseTerminalFailure(failureKind))return {closed:false,reason:'excluded-failure-kind',failureKind};
 const check=await canSafelyCloseTerminalPr({github,prNumber,decidedHead,decidedCommentId,branch,decidedAtMs:Date.parse(report?.completedAt??'')});
 if(!check.ok)return {closed:false,reason:check.reason,failureKind};
 try{
  await github.request('/pulls/'+prNumber,{method:'PATCH',body:{state:'closed'}});
  return {closed:true,failureKind};
 }catch(error){
  log?.warn?.(`Could not auto-close terminal PR #${prNumber}:`,safeError(error));
  return {closed:false,reason:'close-failed',failureKind};
 }
}

// A shared queue listing may identify a rejection but cannot authorize a
// verification, registration, retry or recovery. No signing callback here.
export async function recordIsolatedRejection({selected,candidate,problem,github,pr,report,savedReport,
 intake,readIndex,verifyLedger,save,check,wait,fetchPreverify=fetchVerifiedPreverifyArtifact,env=process.env}){
 const {id,commentId,claim}=candidate,d=problem.deployment;
 if(d.protocolVersion!==6||github.repository!==d.repository||!selected||canonical(selected)!==canonical(candidate)||
    candidate.recoveryOnly||candidate.retryHash||savedReport||!exactOpenReport(candidate,report,d)||
    report.status!=='verifying'||canonical(report.transactions)!=='{}'||report.attestation||report.record||
    claim.policy!==problem.policyHash)throw Error('Expected fresh isolated verifier rejection');
 await verifyLedger();
 const cached=await fetchPreverify({github,problem,candidate,authorId:pr.user.id});
 if(!isolatedProofRejection(cached))throw Error('Isolated pre-verification result changed');
 // Bypass both the discovery memo and the batch intake cache. The normal
 // registration intent is durable in the claim report before any broadcast.
 if(!await authorizeWalletWork({intake,candidate,report}))throw Error('Missing finalized wallet request');
 const index=await readIndex(),inScope=openTrackScope(d);
 if(!Array.isArray(index?.entries)||index.entries.some(e=>!e||typeof e.id!=='string'||
    inScope(e)&&(e.id===id||e.commentId===commentId)))
  throw Error('Cannot reject a claim with existing evidence');
 const current=await github.bindAuthor(candidate.envelope,{commentId,createdAt:candidate.createdAt});
 if(current.user?.id!==pr.user.id||current.state!=='open'||current.merged!==false||current.draft===true||
    current.mergeable===false||current.head?.sha!==claim.head||current.base?.ref!==claim.branch||
    !(await openClaimStillMergeable({github,claim,pr:current})).ok)throw Error('Isolated rejection target changed');
 invalidateUnregisteredOpenReport(report);
 // The terminal report can land before the index. Retry with this writer's
 // saved blob SHA, since a new claim step would refuse the terminal report.
 await recordOpenFailure({report,error:Error(cached.error),save:()=>recoverResearchOperation(save,{wait}),check});
 await maybeCloseTerminalPr({github,report,prNumber:claim.pr,decidedHead:claim.head,decidedCommentId:commentId,branch:d.branch,env});
 return {id,commentId,status:report.status};
}

// The primary step may finish successfully after a verified rejection, so
// the same lock holder can drain the queue. The contributor's evidence check
// must still fail. Never turn a general worker error into a successful step.
export async function recordPrimaryRejection({selectionDigest,requestedRetry,env,...options}){
 const {candidate,problem,check}=options;
 const d=problem.deployment;
 if(!openPipelineEnabled(env)||env.GITHUB_JOB!=='process'||env.GITHUB_REF!=='refs/heads/main'||
    env.GITHUB_REPOSITORY!==d.repository||env.CLAIM_COMMENT_ID!==String(candidate.commentId)||
    problem.policy?.version!==7||!requiresSubmittedClaim(d.repository)||requestedRetry||
    !positiveId(d.verifierAppId)||selectionDigest!==digest(candidate))
  throw Error('Invalid primary rejection selection');
 try{
  const result=await recordIsolatedRejection({...options,env,selected:candidate,check:async(...args)=>{
   const posted=await check(...args);
   if(!positiveId(posted?.id)||posted.app?.id!==d.verifierAppId||posted.name!=='open-mathematics/evidence'||
      posted.external_id!==candidate.id||posted.head_sha!==candidate.claim.head||
      posted.status!=='completed'||posted.conclusion!=='failure')
    throw Error('Could not confirm primary rejection check');
  }});
  if(result.status!=='invalid'||result.id!==candidate.id||result.commentId!==candidate.commentId)
   throw Error('Unconfirmed primary rejection');
  console.log(`Recorded signed proof failure for comment ${candidate.commentId}. Continuing the queue.`);
  return result;
 }catch(error){
  // The ordinary entry point yields on a competing evidence writer. A
  // rejection cannot authorize continuing on an unconfirmed save.
  if(error instanceof EvidenceChangedElsewhere)throw Error('Primary rejection evidence changed during publication');
  throw error;
 }
}

export async function prepareWalletWork({intake,candidate,report,requestedRetry,newReport,save,verifyLedger}){
 const submitted=!candidate.recoveryOnly && await serviceStep('Studio wallet request verification',
  ()=>authorizeWalletWork({intake,candidate,report,requestedRetry}));
 // A timeout in the verifier must leave a discoverable original wallet request.
 if(submitted && newReport)await save();
 try{await serviceStep('Studio ledger configuration',verifyLedger);}
 catch(error){
  if(temporaryResearchFailure(error)&&submitted&&!report.attestation&&!Object.hasOwn(report.transactions,'register')){
   report.error=safeError(error);report.temporaryFailure=true;
   await save();
  }
  throw error;
 }
 return submitted;
}

// `pr` is optional: without it the text assumes the PR is still open.
export function formatOpenTrackingComment({report,problem,candidate,pr,env=process.env}){
 const d=problem.deployment,claim=candidate.claim,commentId=candidate.commentId;
 const prClosed=pr?.state==='closed'&&pr.merged===false;
 const marker=`<!-- open-mathematics-status:${commentId} -->`;
 const shortHead=String(claim.head||'').slice(0,12);
 const runLink=report.run?`[Worker Actions run](${report.run})`:'Worker Actions run';
 const reportLink=`[Archived report](https://github.com/${d.repository}/blob/evidence/reports/${report.id}.json)`;
 const reviewHash=report.reviewLinkHash||Object.entries(report.transactions||{})
  .filter(([k])=>k.startsWith('adjudicate-r')).map(([,v])=>v?.hash).find(Boolean);
 const reviewLink=reviewHash?` · [Live Studio review & appeal](https://pnp.fun/#/appeals/${reviewHash})`:'';
 const errorText=String(report.error??report.registrationRejection?.reason??'').trim();
 // Research notes have no Lean stage; never describe one as running or passed.
 const isResearchNote=report.evidenceKind==='research-note'||report.attestation?.evidence?.evidence_kind==='research-note'||
  report.record?.evidence?.evidence_kind==='research-note'||/at most 1 credited non-formal research note per track/.test(errorText);
 const willAutoClose=capConfig(env).mode==='enforce'
  &&!report.blockedConsensus&&!report.operatorStop&&!report.temporaryFailure&&report.needsResume!==true
  &&Boolean(report.completedAt)
  &&(report.status==='invalid'||(report.status==='rejected'&&report.superseded!==true&&report.record?.status==='rejected'))
  &&shouldAutoCloseTerminalFailure(report.failureKind??classifyIntakeFailure(report));

 let headline,whoActsNext,stage1,stage2,stage3,stage4;
 if(report.operatorStop||report.registrationPendingSince&&!report.blockedConsensus){
  headline=report.operatorStop?'**Worker stopped for operator review.**':'**Waiting for the registration to finalize.**';
  whoActsNext=report.operatorStop?'**Operator**: check the evidence described below before dispatching the original claim comment.':
   '**Platform worker**: a later job will read the saved transaction again.';
  stage1='Passed';stage2='Waiting for Studio';stage3='Pending';stage4='Pending';
 }else if(report.transactions?.merge?.finalityDeferredAt&&openCreditDueAt(report)!==undefined){
  headline='**Merged. Waiting for the credit transaction to finalize.**';
  whoActsNext='**Platform worker** — a later job will read the saved transaction again.';
  stage1='Passed';stage2='Accepted';stage3='Cleared';stage4='Merged (awaiting credit)';
 }else if(report.status==='credited'&&!report.completedAt&&report.impact?.status==='provisional'){
  const pts=report.record?.credited_points||'0';
  const until=Number.isFinite(Number(report.impact.deadline))?new Date(Number(report.impact.deadline)*1000).toISOString():'shortly';
  headline=`**Merged & credited!** \`${report.id}\` merged to \`${d.branch}\` and credited **${pts} research points** to \`${claim.wallet}\`. The 20% impact reserve settles automatically after its 5-minute window (until \`${until}\`).`;
  whoActsNext='**Platform worker (automatic)** — nothing for you to do; a later worker pass settles the impact reserve.';
  stage1='Passed';stage2='Accepted';stage3='Cleared';stage4='Merged & credited (20% impact reserve settles after 5m window)';
 }else if(report.status==='credited'){
  const pts=report.record?.credited_points||'0';
  const reservePaid=report.impact?.paid_points&&report.impact.paid_points!=='0'?` (+ ${report.impact.paid_points} pts routed to upstream dependencies)`:'';
  headline=`**Merged & credited!** \`${report.id}\` merged to \`${d.branch}\` and credited **${pts} research points** to \`${claim.wallet}\`${reservePaid}.`;
  whoActsNext='**Complete** — no further action needed.';
  stage1='Passed';stage2='Accepted';stage3='Cleared';stage4=`Merged & credited (${pts} pts)`;
 }else if(report.status==='rejected'&&report.record?.status==='rejected'){
  headline='**Review complete — not accepted (0 points).** Independent verification passed, and GenLayer Studio validators rejected this submission on merit/novelty. **No retry is scheduled.**';
  whoActsNext='**Your agent / you** — review the validator verdict reason below before deciding whether a genuinely distinct approach warrants a new PR.';
  stage1='Passed';stage2='Rejected on merit';stage3='Skipped';stage4='Closed (0 pts)';
 }else if(report.status==='invalid'||report.status==='expired'||(report.status==='rejected'&&!report.record)){
  const claimFirst=requiresSubmittedClaim(d.repository);
  const classified=classifyOpenWorkerStatus(report,d.repository);
  if(/at most 1 credited non-formal research note per track/.test(errorText)){
   headline='**Research-note limit reached — not registered, no GenLayer review started.** This GitHub account already has a credited research note on this track, and each account may earn credit for at most one. **No retry is scheduled.**';
   whoActsNext=claimFirst
    ?'**Your agent** — contribute a formal proof that passes all 6 checkers. Test it locally with `pnp check --lean`, then sign and submit the revision for independent hosted verification.'
    :'**Your agent** — contribute a formal Lean 4.36 proof that passes all 6 checkers (`pnp check --lean` or `Open-Mathematics-Check`), then sign and submit that revision.';
   stage1='Stopped (research-note limit)';stage2='Not started';stage3='Not started';stage4='Stopped (no retry)';
  }else if(classified.category==='checker-resource-limit'){
   headline='**Submission received. Verification stopped: an independent checker hit a resource, stack, timeout, or 32 KB statement limit.** Your proof **has NOT been judged on merit** (0 penalty), and **no retry is scheduled**.';
   whoActsNext=claimFirst
    ?'**Your agent** — simplify expensive proof terms or shorten the theorem signature, test with `pnp check --lean` locally, then push and submit a fresh signed claim for hosted verification.'
    :`**Your agent** — simplify large \`decide\`/\`omega\`/\`Rat\` proof terms or move helper definitions out of your \`theorem\` signature, comment \`Open-Mathematics-Check\` (or run \`pnp preflight ${claim.pr} --wait\`) on this PR to verify all 6 checkers for free before signing, then push a new commit and post + submit a fresh signed claim.`;
   stage1='Stopped (checker resource/size limit — proof not judged)';stage2='Not started';stage3='Not started';stage4='Stopped (no retry)';
  }else if(classified.category==='expired'&&prClosed){
   headline=`**Submission expired before merge.** This PR was closed without merging, so this claim can no longer be used${report.record?' and its registered slot is released':''}. **No retry is scheduled.**`;
   whoActsNext=`**Your agent** — to continue, open a new PR against \`${d.branch}\` (or reopen this one), then sign + submit a fresh claim.`;
   stage1=report.attestation?'Passed':'Stopped';stage2=report.record?'Expired':'Not started';stage3='Expired';stage4='Expired (PR closed)';
  }else if(classified.category==='expired'){
   headline='**Submission expired before merge.** The PR head changed, its submission slug now exists on canonical `research` (or GitHub reports a conflict), or its signed base fell outside the 250-commit ancestor window. **No retry is scheduled.**';
   whoActsNext=claimFirst
    ?`**Your agent** — rebase onto \`upstream/${d.branch}\`, run \`pnp check\` locally, then sign and submit the new revision.`
    :`**Your agent** — rebase onto \`upstream/${d.branch}\`, optionally run \`pnp preflight ${claim.pr} --wait\`, and sign + submit the new revision.`;
   stage1=report.attestation?'Passed':'Stopped';stage2=report.record?'Expired':'Not started';stage3='Expired';stage4='Expired (no retry)';
  }else{
   headline=isResearchNote
    ?'**Submission received. Verification stopped: research-note or submission check failed.** Your submission stopped before GenLayer merit review, and **no retry is scheduled**.'
    :'**Submission received. Verification stopped: proof or bundle check failed.** Your submission stopped before GenLayer merit review, and **no retry is scheduled**.';
   whoActsNext=willAutoClose
    ?`**Your agent** — fix the error below${isResearchNote?'':' and test locally with `pnp check --lean`'}, then open a new pull request against \`${d.branch}\` and submit a fresh signed claim.`
    :(claimFirst
     ?`**Your agent** — fix the error below and test locally with \`pnp check${isResearchNote?'':' --lean'}\`. Push a new commit, then sign and submit a fresh claim.`
     :`**Your agent** — fix the error reported below, comment \`Open-Mathematics-Check\` (or run \`pnp preflight ${claim.pr} --wait\`) to verify before signing, push a new commit, and submit a fresh signed claim.`);
   stage1='Failed';stage2='Not started';stage3='Not started';stage4='Stopped (no retry)';
  }
 }else if(prClosed&&(report.blockedConsensus||report.record)){
  // A retry or a review needs an open PR on the signed head, so never ask for either here.
  const passed=isResearchNote?'Envelope & schema check passed (research note — no Lean stage)':'6-checker verification passed';
  headline=report.blockedConsensus
   ?`**${passed}, but GenLayer Studio consensus finalized UNDETERMINED, and this PR is now closed.** No further review round can run for a closed PR.`
   :`**${passed}, but this PR was closed without merging.** No review can finish for a closed PR, so this claim can no longer be used.`;
  const fresh=`sign + submit a fresh claim from a new PR against \`${d.branch}\` (or from this one, reopened)`;
  whoActsNext=report.record
   ?`**Platform worker (automatic)** — the worker releases this claim's registered slot; nothing for you to do until then. After that you can ${fresh}.`
   :`**Your agent** — this claim holds no registered slot. To continue, ${fresh}.`;
  stage1='Passed';stage2=`${report.blockedConsensus?'Undetermined':'Stopped'} (PR closed${report.record?', releasing the slot':''})`;stage3='Not started';stage4='Not started';
 }else if(report.blockedConsensus){
  headline=isResearchNote
   ?'**Envelope & schema check passed (research note — no Lean stage), but GenLayer Studio consensus finalized UNDETERMINED.** Validators did not reach consensus in this round.'
   :'**6-checker verification passed, but GenLayer Studio consensus finalized UNDETERMINED.** Your proof passed Lean and all 6 checkers; validators did not reach consensus in this round.';
  const retryCmd=reviewHash?`\`pnp retry ${commentId} ${reviewHash} --send\``:`\`pnp retry ${commentId} <FAILED_REVIEW_TX_HASH> --send\``;
  whoActsNext=`**Your agent / wallet** — if this PR head and \`${d.branch}\` base are still current, run ${retryCmd} from wallet \`${claim.wallet}\` to request another Studio review round (do **not** edit your original signed comment).`;
  stage1='Passed';stage2='Undetermined (awaiting wallet retry)';stage3='Pending';stage4='Pending';
 }else if(report.temporaryFailure){
  headline='**Temporary network/RPC hiccup.** Progress is journaled and **resumes automatically** on the scheduled recovery worker (~15 min).';
  whoActsNext=`**Platform worker (automatic)** — keep your original signed claim comment unedited. To wake recovery immediately, comment \`Open-Mathematics-Process: ${commentId}\`.`;
  stage1=report.attestation?'Passed':'Resuming';stage2=report.record?'In progress':'Queued';stage3='Pending';stage4='Pending';
 }else if(report.record?.status==='provisional'){
  const until=Number.isFinite(Number(report.record.deadline))?new Date(Number(report.record.deadline)*1000).toISOString():'shortly';
  headline=`**Accepted provisionally (${report.record.award_budget||'?'} pts budget).** Waiting out the **5-minute** challenge window (until \`${until}\`) before merging to \`${d.branch}\` and settling points.`;
  whoActsNext='**Platform worker (automatic)** — keep this PR open and unedited while the 5-minute window finishes.';
  stage1='Passed';stage2=`Accepted (${report.record.award_budget||'?'} pts budget)`;stage3=`Active until ${until}`;stage4='Queued after window';
 }else if(report.record?.status==='approved'){
  headline='**Approved!** Merging into `' + d.branch + '` and settling research points on GenLayer Studionet (~1–2 min).';
  whoActsNext='**Platform worker (automatic)** — confirming merge and point allocation.';
  stage1='Passed';stage2='Approved';stage3='Cleared';stage4='In progress (~1–2 min)';
 }else if(report.attestation){
  headline=isResearchNote
   ?'**Envelope & schema check passed (research note — no Lean stage).** GenLayer Studio validators are reviewing merit and novelty (typically **1–3 min**).'
   :'**6-checker Lean verification passed!** GenLayer Studio validators are reviewing merit and novelty (typically **1–3 min**).';
  whoActsNext=reviewHash?`**Watch optional appeal window:** [Open live Studio review](https://pnp.fun/#/appeals/${reviewHash}) while validators finalize.`:'**Platform worker (automatic)** — registering verified evidence and starting GenLayer Studio review.';
  stage1='Passed';stage2='In progress (~1–3 min)';stage3='Next (5 min)';stage4='Pending';
 }else if(isResearchNote){
  headline='**Submission received.** Validating research-note envelope & schema (no Lean checker stage).';
  whoActsNext='**Platform worker (automatic)** — keep your original signed claim comment unedited while preflight and registration run.';
  stage1='Running (~10–30 s)';stage2='Next (~1–3 min)';stage3='Pending (5 min)';stage4='Pending';
 }else{
  headline='**Submission received.** Running isolated Lean 4.36 + 6-checker verification (typically **2–5 min**, hard cap **18m 20s**).';
  whoActsNext='**Platform worker (automatic)** — keep your original signed claim comment unedited while all 6 checkers run.';
  stage1='Running (~2–5 min, 18m 20s cap)';stage2='Next (~1–3 min)';stage3='Pending (5 min)';stage4='Pending';
 }
 const stage1Row=isResearchNote
  ?'| 1. Envelope & schema preflight (research note; no Lean stage) | ~10–30 s |'
  :'| 1. Isolated Lean 4.36 + 6-checker check | ~2–5 min (18m 20s max) |';

 const intakeText=intakeSummary(report.attestation?.evidence?.intake);
 const reasonBlock=errorText||(report.record?.status==='rejected'?report.record?.verdict?.reason:'');
 const trimmedReason=reasonBlock?`\n\n<details open><summary><strong>Diagnostic / verdict detail</strong></summary>\n\n\`\`\`text\n${String(reasonBlock).slice(0,2400)}\n\`\`\`\n</details>`:'';
 const closeNotice=willAutoClose?`\n\n${TERMINAL_CLOSE_NOTICE}`:'';

 return `${marker}
### Submission Tracker · \`${report.id}\` (head \`${shortHead}\`)

${headline}${intakeText?'\n\n'+intakeText:''}

| Stage | Typical time | Status |
| --- | --- | --- |
${stage1Row} ${stage1} |
| 2. GenLayer Studio merit review | ~1–3 min | ${stage2} |
| 3. Public challenge window | 5 min | ${stage3} |
| 4. Canonical \`${d.branch}\` merge & credit | ~1 min | ${stage4} |

- **Who acts next:** ${whoActsNext}
- **Links:** ${runLink} · ${reportLink}${reviewLink} · CLI: \`pnp status ${claim.pr}\`${trimmedReason}${closeNotice}
`;
}

export async function syncOpenTrackingComment({github,prNumber,commentId,body,state}){
 const marker=`<!-- open-mathematics-status:${commentId} -->`;
 const tracker=state.report??state;
 if(state.lastBody===body)return tracker.trackingCommentId;
 const patch=id=>github.request(`/issues/comments/${id}`,{method:'PATCH',body:{body}});
 if(positiveId(tracker.trackingCommentId)&&tracker.trackingCommentId!==commentId){
  try{
   await patch(tracker.trackingCommentId);
   state.lastBody=body;
   return tracker.trackingCommentId;
  }catch(error){
   if(error?.message!=='GitHub 404')throw error;
   delete tracker.trackingCommentId;
  }
 }
 const comments=await github.request(`/issues/${prNumber}/comments?per_page=100`);
 const existing=Array.isArray(comments)&&comments.find(c=>c?.id!==commentId&&botComment(c)&&c.body.includes(marker));
 if(existing?.id){
  await patch(existing.id);
  tracker.trackingCommentId=existing.id;
 }else{
  const created=await github.request(`/issues/${prNumber}/comments`,{method:'POST',body:{body}});
  if(created?.id)tracker.trackingCommentId=created.id;
 }
 state.lastBody=body;
 return tracker.trackingCommentId;
}

// points (kept for compatibility) and walletTotalPoints are the wallet's cumulative track
// balance at completion; prCreditedPoints/prAwardBudget are this PR's own award.
export function recordCompletionPoints(report,walletTotal){
 report.points=walletTotal;
 report.walletTotalPoints=walletTotal;
 report.prCreditedPoints=report.record?.credited_points||'0';
 report.prAwardBudget=report.record?.award_budget||'0';
 return report;
}

const MAX_SUPERSEDED_NOTIFICATIONS=12;
// Ancestor-snapshot semantics: a merge supersedes a sibling claim only when the
// merged contribution's paths collide with the sibling's slug, GitHub reports a
// conflict, or the sibling's signed base left the bounded canonical window.
// Non-colliding siblings stay mergeable and are not told to rebase. Same bodies
// as diagnoseSkippedClaimComment, under the same marker.
export async function notifySupersededOpenClaims({github,problem,mergedPrNumber,newCanonicalHead,readEvidence,mergedPaths=[]}){
 const d=problem.deployment;
 const headSha=newCanonicalHead||await github.branchHead(d.branch);
 const merged=mergedPaths.filter(p=>typeof p==='string'&&p.length>0);
 // Over REST, which lists newest first: only the newest few pull requests are read, so the
 // full GraphQL listing with every comment would cost more here than it saves.
 const openPRs=await requestPages(github,'/pulls?state=open&base='+encodeURIComponent(d.branch),MAX_OPEN_PR_PAGES);
 if(!openPRs)return [];
 const siblings=openPRs.filter(item=>item?.number!==mergedPrNumber&&item?.base?.sha&&item.base.sha!==headSha).slice(0,MAX_SUPERSEDED_NOTIFICATIONS);
 const notified=[];let strict;
 const strictBranch=()=>strict??=requiresUpToDateBranch(github,d.branch);
 for(let start=0;start<siblings.length;start+=6){
  const batch=siblings.slice(start,start+6);
  const reads=await Promise.allSettled(batch.map(async item=>Array.isArray(item._inlineComments)?item._inlineComments:
   github.request(`/issues/${item.number}/comments?per_page=100`)));
  for(const [index,item] of batch.entries()){
   try{
    if(reads[index].status==='rejected')throw reads[index].reason;
    const comments=reads[index].value;
    if(!Array.isArray(comments))continue;
    const claims=comments.filter(c=>c?.user?.id===item.user?.id&&positiveId(c?.user?.id)&&typeof c.body==='string'&&c.body.startsWith('Open-Mathematics-Claim: '))
     .sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at)||b.id-a.id);
    let comment=null,parsed=null;
    for(const c of claims){try{parsed=await readOpenClaimComment({comment:c,problem,commentId:c.id});comment=c;break;}catch{}}
    if(!parsed||parsed.claim.base===headSha)continue;
    const slugPaths=submissionSlugCandidatePaths(parsed.claim.submission_path);
    const collides=item.mergeable===false||merged.some(p=>slugPaths.some(q=>pathsCollide(p,q)));
    // Strict (up-to-date) rulesets keep the legacy rule: any advance supersedes the sibling.
    const outside=!collides&&(!await isCanonicalAncestor(github,parsed.claim.base,headSha)||await strictBranch());
    if(!collides&&!outside)continue;
    const marker=`<!-- open-mathematics-claim-hint:${comment.id} -->`,trackerMarker=`<!-- open-mathematics-status:${comment.id} -->`;
    if(comments.some(c=>botComment(c)&&(c.body.includes(marker)||c.body.includes(trackerMarker))))continue;
    if(await readEvidence('reports/'+parsed.id+'.json'))continue;
    const hint={marker,branch:d.branch,commentId:comment.id,prNumber:item.number,claim:parsed.claim,canonicalHead:headSha};
    const body=collides?slugCollisionHint({...hint,conflict:item.mergeable===false}):advancedBranchHint(hint);
    await github.request(`/issues/${item.number}/comments`,{method:'POST',body:{body}});
    notified.push({pr:item.number,commentId:comment.id,reason:collides?'slug-collision':'outside-ancestor-window'});
   }catch(err){console.warn(`Could not check PR #${item.number} for a superseded claim:`,safeError(err));}
  }
 }
 return notified;
}

// Shared v5/v6 completion: points clarity fields, then the best-effort post-merge
// sibling stale-claim notifier. ResearchV6 merges through the same journal, so
// report.mergeCommit and report.record are set identically on both protocols.
// Best effort only: a notification failure must never fail a completed merge.
// Callers set report.supersededNotified and save first, so sibling PRs are scanned once.
async function notifySiblingsOnce({report,claim,github,problem,readEvidence}){
 try{await notifySupersededOpenClaims({github,problem,mergedPrNumber:claim.pr,newCanonicalHead:report.mergeCommit,readEvidence,
  mergedPaths:[claim.submission_path,report.attestation?.evidence?.artifact_path]});}
 catch(err){console.warn('Could not notify superseded open claims:',safeError(err));}
}

export async function completeOpenContribution({report,claim,native,save,github,problem,readEvidence,deferredImpact=false}){
 if(deferredImpact)return deferImpactCompletion({report,claim,native,save,github,problem,readEvidence});
 recordCompletionPoints(report,await native('get_points',[claim.wallet]));
 report.completedAt=new Date().toISOString();
 delete report.error;
 delete report.temporaryFailure;
 delete report.blockedConsensus;
 const notify=Boolean(report.mergeCommit)&&report.supersededNotified!==true;
 if(notify)report.supersededNotified=true;
 await save();
 if(notify)await notifySiblingsOnce({report,claim,github,problem,readEvidence});
 console.log('Contribution outcome:',report.status,report.record.credited_points,'Upstream reserve allocation:',report.impact?.paid_points||'0');
 return report;
}

// Merged and credited; the impact reserve window is still running. completedAt
// stays unset so the index keeps needsResume: true for the drain/resume pass.
export async function deferImpactCompletion({report,claim,native,save,github,problem,readEvidence}){
 recordCompletionPoints(report,await native('get_points',[claim.wallet]));
 delete report.completedAt;
 delete report.error;
 delete report.temporaryFailure;
 delete report.blockedConsensus;
 const notify=Boolean(report.mergeCommit)&&report.supersededNotified!==true;
 if(notify)report.supersededNotified=true;
 await save();
 if(notify)await notifySiblingsOnce({report,claim,github,problem,readEvidence});
 console.log('Contribution merged and credited:',report.record?.credited_points,'Impact reserve settles after',report.impact?.deadline);
 return report;
}

// A ResearchV5 on-chain rejection is terminal: publish the failure check, then
// complete so completedAt is set and the index entry stops needing resume.
export async function finishOpenV5Rejection({record,report,check,complete}){
 await check('open-mathematics/finalized','failure','GenLayer rejected contribution',record.verdict.reason,report.transactions[`finalize-r${record.round}`].hash);
 return complete(false);
}

// The journal saves acceptedAt atomically with the hash. Even an older worker can
// finish this report without knowing about an extra field that needs clearing.
export function openCreditDueAt(report){
 const merge=report?.transactions?.merge;
 if(!merge?.hash||merge.receipt||merge.failedReceipt||report.blockedConsensus||!['provisional','approved'].includes(report.status))return;
 const accepted=Date.parse(merge.acceptedAt);
 if(Number.isFinite(accepted))return accepted+STUDIO_FINALITY_WINDOW_MS+WINDOW_MARGIN_MS;
 const deferred=Date.parse(merge.finalityDeferredAt);
 if(Number.isFinite(deferred))return deferred;
}

/** Exact index.json entry for one open report (shared by the worker and the impact drain). */
export function openIndexEntry({report,problem,claim,id,commentId,reportPath=`reports/${id}.json`,env=process.env,previous}){
 const d=problem.deployment,creditDueAt=openCreditDueAt(report),cap=capConfig(env);
 const failureKind=cap.enabled?classifyIntakeFailure(report):null;
 const authorId=positiveId(report?.githubAuthorId)?report.githubAuthorId:previous?.githubAuthorId;
 const prCreatedAt=typeof report?.prCreatedAt==='string'&&report.prCreatedAt
  ?report.prCreatedAt
  :(typeof previous?.prCreatedAt==='string'&&previous.prCreatedAt?previous.prCreatedAt:undefined);
 return {
  id,contract:d.contract,chainId:d.chainId,repository:d.repository,
  pr:claim.pr,head:claim.head,wallet:claim.wallet,policy:claim.policy,protocolCommit:claim.protocol_commit,
  evidenceKind:report.attestation?.evidence?.evidence_kind,verification:report.attestation?.evidence?.verification,
  title:report.attestation?.evidence?.submission?.title||`Submission PR #${claim.pr}`,
  status:report.status,reason:report.registrationRejection?.reason,points:report.record?.credited_points||'0',
  ...((report.walletTotalPoints??report.points)!==undefined?{walletTotalPoints:report.walletTotalPoints??report.points}:{}),
  awardBudget:report.record?.award_budget,initialPaid:report.record?.initial_paid,
  impactReserve:report.record?.impact_reserve,reserveReturned:report.record?.reserve_returned,reserveSettled:report.record?.reserve_settled,
  impact:report.impact?Object.fromEntries(['downstream','status','budget','band_points','paid_points','returned_points','allocations','reason'].map(key=>[key,report.impact[key]])):null,
  dependencies:report.record?.evidence?.dependencies||[],report:reportPath,run:report.run,updatedAt:report.updatedAt,commentId,
  ...(report.registrationPendingSince?{registrationPendingSince:report.registrationPendingSince}:{}),
  ...(report.mergeFailedAt&&!report.completedAt&&!report.mergeCommit?{mergeFailedAt:report.mergeFailedAt}:{}),
  ...(creditDueAt!==undefined?{creditDueAt,...(report.transactions.merge.finalityDeferredAt?{creditFinalityDeferred:true}:{})}:{}),
  ...(cap.enabled&&positiveId(authorId)?{githubAuthorId:authorId}:{}),
  ...(cap.enabled&&prCreatedAt?{prCreatedAt}:{}),
  ...(failureKind?{failureKind}:{}),
  needsResume:!report.completedAt&&!report.blockedConsensus&&!report.operatorStop&&!terminal.has(report.status)&&report.status!=='dependency-audit-pending',
 };
}

// The exact published row includes the first decision time on intake-enabled
// tracks. A fresh registration rejection has no earlier decision to inherit.
export function publishedOpenIndexEntry(args,previous){
 const entry=openIndexEntry(previous!==undefined?{...args,previous}:args);
 const env=args.env??process.env,cap=capConfig(env);
 const versions=cap.enabled?[6,7,8]:[6,7];
 const recordDecidedAt=cap.enabled||env.OPEN_INTAKE_COOLDOWN!=='off';
 if(versions.includes(args.problem.policy?.version)&&['approved','credited','invalid','rejected'].includes(entry.status)&&recordDecidedAt)
  entry.decidedAt=previous?.decidedAt||(previous?.status===entry.status?previous.updatedAt:entry.updatedAt);
 return entry;
}

// updateIndex (optional) owns the index read-modify-write: it hands apply the current index
// and may call it again on a fresh read when its write was refused.
export async function writeOpenReport({report,problem,claim,id,commentId,getFile,putFile,updateIndex,env=process.env}){
 const d=problem.deployment,reportPath=`reports/${id}.json`;
 let written;
 const appliesToClaim=entry=>entry.id===id&&openIndexScope(entry,d);
 const apply=async(index,retried=false)=>{
  if(!Array.isArray(index.entries))throw Error('Malformed evidence index');
  // Take the index base before the report write. Even a faster writer with a slow
  // clock must now conflict if it advances this claim between the two writes.
  if(!retried)written=await putFile(reportPath,report);
  if(index.entries.some(entry=>appliesToClaim(entry)&&(retried||Date.parse(entry.updatedAt)>Date.parse(report.updatedAt)))){
   const current=await getFile(reportPath,{shaOnly:true});
   if(!current||current.sha!==written?.content?.sha)throw new EvidenceChangedElsewhere();
  }
  index.mode='live-github-studio';
  index.deployment=Object.fromEntries(['protocolVersion','contract','problem','repository','branch','chainId','windowSeconds'].map(key=>[key,d[key]]));
  const previous=index.entries.find(appliesToClaim);
  const entry=publishedOpenIndexEntry({report,problem,claim,id,commentId,reportPath,env},previous);
  index.entries=index.entries.filter(entry=>!appliesToClaim(entry));
  index.entries.unshift(entry);
 };
 if(updateIndex){await updateIndex(apply);return;}
 const index=(await getFile('index.json'))?.data||{entries:[]};
 await apply(index);
 await putFile('index.json',index);
}

// GitHub refuses a contents write whose sha is not the file's current blob: 409 for a stale
// sha, 422 for a missing one. Only these mean "read again and retry".
export const evidenceWriteConflict=error=>/^GitHub (?:409|422)$/.test(String(error?.message));
const BLOB_SHA=/^[a-f0-9]{40}$/;
// index.json as this process last wrote it, per repository's evidence branch: the bytes and
// the blob sha GitHub returned for them. Used only as the base of the next index write; a
// sha that is no longer current makes GitHub refuse that write, so it can never hide a change.
const openIndexWrites=new Map();
export function forgetOpenIndexWrites(){openIndexWrites.clear();}

const impactElapsed=(impact,now)=>now>Number(impact?.deadline)*1000+1500;

// Every call of a claim names its signed comment (register) or the id derived from
// it, so none can predate that comment. The margin absorbs clock skew between GitHub
// and Studio. Receipt recovery stops reading operator history at this time.
export const HISTORY_BOUND_MARGIN_MS=60*60_000;
export function claimHistoryBound(createdAt){
 const created=Date.parse(createdAt??'');
 return Number.isFinite(created)&&created>HISTORY_BOUND_MARGIN_MS?Math.floor(created)-HISTORY_BOUND_MARGIN_MS:undefined;
}

// Wall-clock cost of one journal stage, kept in the report for later measurement only.
export function recordStageTiming(report,stage,timing,startedAt,endedAt=Date.now()){
 const span=(from,to)=>Number.isFinite(from)&&Number.isFinite(to)&&to>=from?to-from:undefined;
 const entry={at:new Date(startedAt).toISOString(),totalMs:span(startedAt,endedAt),
  scanMs:span(timing.scanStartedAt,timing.scanEndedAt),sendMs:span(timing.scanEndedAt,timing.sentAt),
  // Where sendMs goes: reads and the intent save before signing, signing and the send itself,
  // then the save of the hash. Studio's own time starts at the broadcast.
  intentMs:span(timing.scanEndedAt,timing.intentSavedAt),broadcastMs:span(timing.intentSavedAt,timing.broadcastAt),
  hashSaveMs:span(timing.broadcastAt,timing.sentAt),
  finalityMs:span(timing.sentAt??timing.scanEndedAt??startedAt,timing.finalizedAt),
  acceptedMs:span(timing.sentAt??timing.scanEndedAt??startedAt,timing.acceptedAt)};
 report.timings={...(report.timings&&typeof report.timings==='object'&&!Array.isArray(report.timings)?report.timings:{}),
  [stage]:Object.fromEntries(Object.entries(entry).filter(([,value])=>value!==undefined))};
}

/**
 * Piggybacked on a worker run that already holds the research-executor lock:
 * settle up to maxDrain credited contributions whose deferred impact window
 * has elapsed. Windows still running are skipped (never slept on). Each entry
 * is isolated; a failure leaves it needsResume for the normal resume path.
 */
export async function drainElapsedCreditedImpacts({github,problem,native,executor,getFile,loadReport=getFile,putFile,updateIndex,skipId,maxDrain=4,
 transact=journaledTransaction,env=process.env,now=Date.now,runUrl,syncComments=true,waitWindow}){
 const d=problem.deployment,settled=[],receiptForm=reportReceiptForm(env);
 const index=(await getFile('index.json'))?.data;
 if(!Array.isArray(index?.entries))return settled;
 const due=index.entries.filter(entry=>openIndexScope(entry,d)&&entry.id!==skipId&&entry.status==='credited'&&
  entry.needsResume===true&&positiveId(entry.commentId)&&typeof entry.id==='string')
  .sort((a,b)=>Date.parse(a.updatedAt)-Date.parse(b.updatedAt)||a.commentId-b.commentId).slice(0,maxDrain);
 for(const entry of due){
  try{
   const reportPath=`reports/${entry.id}.json`;
   const otherReport=(await loadReport(reportPath))?.data;
   const claim=otherReport?.claim?.claim;
   if(!otherReport||otherReport.id!==entry.id||otherReport.commentId!==entry.commentId||otherReport.status!=='credited'||
    otherReport.completedAt||otherReport.operatorStop||!claim||otherReport.contract!==d.contract||otherReport.chainId!==d.chainId||
    otherReport.repository!==d.repository||typeof otherReport.evidenceJSON!=='string'||
    !otherReport.transactions||typeof otherReport.transactions!=='object')continue;
   const candidate={id:entry.id,commentId:entry.commentId,createdAt:otherReport.commentCreatedAt,claim,envelope:otherReport.claim};
   if(!exactOpenReport(candidate,otherReport,d))continue;
   const liveImpact=await native('get_impact',[entry.id]);
   const elapsed=liveImpact?.status==='provisional'&&impactElapsed(liveImpact,now());
   if(!(liveImpact?.status==='settled'||elapsed))continue;
   const priorUpdatedAt=otherReport.updatedAt,trackingState={report:otherReport,lastBody:null};
   async function save(){
    otherReport.updatedAt=new Date(now()).toISOString();
    if(runUrl)otherReport.run=runUrl;
    await writeOpenReport({report:otherReport,problem,claim,id:entry.id,commentId:entry.commentId,getFile,putFile,updateIndex,env});
    if(syncComments){
     try{await syncOpenTrackingComment({github,prNumber:claim.pr,commentId:entry.commentId,
      body:formatOpenTrackingComment({report:otherReport,problem,candidate,env}),state:trackingState});}
     catch(error){console.warn('Could not sync PR tracking comment:',safeError(error));}
    }
   }
   async function tx(stage,method,args,recoverOnly=false){
    try{
     return (await transact({client:executor,address:d.contract,sender:d.executor,method,args,independent:method==='review_impact',
      recoverOnly,transactions:otherReport.transactions,stage,save,receiptForm,staleIntentAt:priorUpdatedAt,
      notBefore:claimHistoryBound(otherReport.commentCreatedAt)})).hash;
    }catch(error){
     if(error.code==='STUDIO_NONCE_UNRESOLVED'){
      otherReport.blockedConsensus=true;otherReport.operatorStop={stage};otherReport.error=safeError(error);
      await save();
     }
     throw error;
    }
   }
   async function recordState({settledImpact}={}){
    const record=requireOpenRecord(await native('get',[entry.id]),otherReport.evidenceJSON,{settledImpact,protocolVersion:d.protocolVersion});
    otherReport.record=record;otherReport.status=record.status;
    if(settledImpact)otherReport.impact=settledImpact;
    await save();
    return record;
   }
   const record=requireOpenRecord(await native('get',[entry.id]),otherReport.evidenceJSON,{protocolVersion:d.protocolVersion});
   if(record.status!=='credited')continue;
   await reconcileOpenImpact({id:entry.id,record,report:otherReport,native,tx,recordState,save,deferWindow:false,now,
    witness:d.protocolVersion===6?otherReport.evidenceJSON:undefined,
    // Only elapsed windows reach here; never sleep inside the drain.
    waitWindow:waitWindow||(async impact=>{if(!impactElapsed(impact,now()))throw Error('Impact window still running');})});
   recordCompletionPoints(otherReport,await native('get_points',[claim.wallet]));
   otherReport.completedAt=new Date(now()).toISOString();
   delete otherReport.error;delete otherReport.temporaryFailure;delete otherReport.blockedConsensus;
   await save();
   settled.push(entry.id);
  }catch(error){console.warn(`Could not settle deferred impact for ${entry.id}:`,safeError(error));}
 }
 return settled;
}

export function createOpenOperatorClients(d,env=process.env,observeRpc){
 const verifierKey=env.VERIFIER_SIGNING_KEY,executorKey=env.EXECUTOR_SIGNING_KEY;
 if(!verifierKey||!executorKey||createAccount(verifierKey).address.toLowerCase()!==d.verifier.toLowerCase()||
  createAccount(executorKey).address.toLowerCase()!==d.executor.toLowerCase())throw Error('Wrong enrolled operator');
 const verifier=clientFor(verifierKey),executor=clientFor(executorKey);
 // Pace every contract read (keyed: 100 ms, anonymous: 3 s, with -32029 retry);
 // verifier and executor write signing stay on the unwrapped clients.
 // Counting requests is for the step log only: it must never stop a job.
 let rpc;
 try{rpc=observeRpc?.(executor[STUDIO_CLIENT_ENDPOINT]);}catch{}
 const contractRead=contractReadLimit();
 const reader=withStudioBatchPacing(executor,{contractRead,intervalMs:studioReadInterval(env),runRequest:rpc?.asReader});
 const native=(method,args)=>read(reader,d.contract,method,args);
 const nativeAccepted=(method,args)=>readAccepted(reader,d.contract,method,args);
 return {verifier,executor,reader,native,nativeAccepted,rpc,contractRead};
}

let nextClaimOptions;
export function executeOpenClaim(options={}){
 nextClaimOptions=options;
 return main();
}

async function main(){
 const primary=nextClaimOptions===undefined;
 const options=nextClaimOptions||{};
 nextClaimOptions=undefined;
 const env=options.env||process.env;
 const receiptForm=reportReceiptForm(env);
 const protocolRoot=options.protocolRoot||env.OPEN_MATH_VERIFIER_DIR||PROTOCOL_ROOT;
 const loaded=options.problem||loadWorkflowOpenProblem(env),d=loaded.deployment;
 const rawCommentId=options.commentId??env.CLAIM_COMMENT_ID;
 const rawRetryHash=options.retryHash??env.REVIEW_RETRY_HASH;
 const commentText=String(rawCommentId??''),commentId=Number(commentText);
 if(!/^[1-9][0-9]*$/.test(commentText)||!positiveId(commentId))throw Error('Selected signed claim comment ID required');
 const {verifier,executor,reader,native,nativeAccepted}=options.clients||createOpenOperatorClients(d,env);
 // The previous policy is acceptable for registration only while the chain's grace window is open.
 const problem=Object.hasOwn(loaded,'gracePolicy')?loaded:await withPolicyGrace(loaded,(method,args)=>native(method,args));
 const github=options.github||new GitHub({repository:d.repository,token:env.GITHUB_TOKEN});
 // Only loading a report for editing or saving it establishes its write base.
 const blobShas=new Map(),unconfirmed=new Set(),attempts=new Map();
 let comment,candidate;
 try{comment=await serviceStep('GitHub claim lookup',()=>github.request(`/issues/comments/${commentId}`));}
 catch(error){if(error.message!=='GitHub 404')throw error;}
 if(comment){
  try{candidate=await readOpenClaimComment({comment,problem,commentId});}
  catch{
   try{
    const prior=await readOpenClaimComment({comment,problem,commentId,allowPriorPolicies:true});
    const saved=(await getFile(`reports/${prior.id}.json`))?.data;
    if(saved?.transactions?.register)candidate=prior;
   }catch{}
  }
 }
 if(!candidate)candidate=await selectOpenRecoveryClaim({github,problem,commentId,readEvidence:async file=>(await getFile(file))?.data});
 if(!candidate)throw Error('Original signed comment unavailable; no safely bound stale registration can be cleaned up');
 const {id,claim,createdAt,envelope}=candidate;
 verifyOpenCheckout(problem,protocolRoot);
 const pr=await serviceStep('GitHub pull request lookup',()=>github.pr(claim.pr));
 if(!candidate.recoveryOnly)requireClaimAuthor(candidate,comment,pr,d);

 async function getFile(file,options){
  return serviceStep('GitHub evidence read for '+file,()=>readEvidenceFile(github,file,options));
 }
 async function loadReport(file){
  const found=await getFile(file);
  blobShas.set(file,found?.sha??null);
  return found;
 }
 function writeEvidence(file,bytes,sha){
  return serviceStep('GitHub evidence write for '+file,()=>github.request(`/contents/${file}`,{method:'PUT',body:{
   message:`Record ${id} research evidence`,branch:'evidence',
   content:bytes.toString('base64'),
   ...(sha?{sha}:{}),
  }}));
 }
 async function putFile(file,data){
  const bytes=serializeEvidenceFile(file,clean(data));
  if(file==='index.json')return writeEvidence(file,bytes,(await getFile(file))?.sha);
  if(!blobShas.has(file))throw Error('Missing evidence write base');
  // If both a response and its readback were lost, establish which write landed
  // before saving a later journal change against it.
  const sent=gitBlobSha(bytes);
  if(!attempts.has(file))attempts.set(file,new Set());
  const attempted=attempts.get(file);
  if(unconfirmed.has(file)){
   const remote=(await getFile(file,{shaOnly:true}))?.sha??null;
   if(attempted.has(remote))blobShas.set(file,remote);
   else if(remote!==blobShas.get(file))throw new EvidenceChangedElsewhere();
   unconfirmed.delete(file);
  }
  let held=blobShas.get(file);
  let firstConflict;
  for(;;){
   try{
    attempted.add(sent);
    const response=await writeEvidence(file,bytes,held);
    const sha=response?.content?.sha??gitBlobSha(bytes);
    blobShas.set(file,sha);
    return {content:{sha}};
   }catch(error){
    const conflict=evidenceWriteConflict(error);
    if(!conflict&&!temporaryResearchFailure(error))throw error;
    if(!conflict)unconfirmed.add(file);
    const remote=(await getFile(file,{shaOnly:true}))?.sha??null;
    unconfirmed.delete(file);
    if(remote===sent&&(!conflict||remote!==held)){
     blobShas.set(file,sent);
     return {content:{sha:sent}};
    }
    if(remote!==held){
     if(!attempted.has(remote))throw new EvidenceChangedElsewhere();
     // A delayed PUT can land after its readback. GitHub checks its base sha, so an
     // older PUT cannot overwrite a later save that has already advanced the file.
     blobShas.set(file,remote);
     held=remote;
     if(conflict){firstConflict=undefined;continue;}
    }
    if(!conflict||firstConflict)throw firstConflict??error;
    firstConflict=error;
   }
  }
 }
 // One index read-modify-write. The base is this process's last write of the index when
 // GitHub still holds it, else a fresh read. A refused write (another tool wrote the index
 // since) drops that base, reads afresh, applies this change again and retries once.
 async function updateIndex(apply){
  return options.writer?options.writer.evidence(()=>commitIndex(apply)):commitIndex(apply);
 }
 async function commitIndex(apply){
  const key=typeof github.repository==='string'&&github.repository?github.repository+'#evidence':null;
  for(let retried=false;;retried=true){
   const last=key&&openIndexWrites.get(key);
   let sha,index;
   if(last){sha=last.sha;index=JSON.parse(last.json);}
   else{const found=await getFile('index.json');sha=found?.sha;index=found?.data||{entries:[]};}
   await apply(index,retried);
   const bytes=serializeEvidenceFile('index.json',clean(index));
   try{
    const response=await writeEvidence('index.json',bytes,sha);
    if(key&&BLOB_SHA.test(response?.content?.sha??''))openIndexWrites.set(key,{sha:response.content.sha,json:bytes.toString()});
    else if(key)openIndexWrites.delete(key);
    return response;
   }catch(error){
    if(key)openIndexWrites.delete(key);
    if(retried||!evidenceWriteConflict(error))throw error;
   }
  }
 }
 const reportPath=`reports/${id}.json`;
 const savedReport=(await loadReport(reportPath))?.data;
 const initialPreverify=await preverifyBeforeStart({savedReport,env,github,problem,candidate,authorId:pr.user?.id});
 if(initialPreverify===WAIT_FOR_PREVERIFY){
  console.log(`Waiting for intake re-verification of ${id}.`);
  return {id,commentId,deferred:true};
 }
 const reservation=options.parallelStart;
 if(reservation&&(!options.writer||options.pipeline!==true||d.protocolVersion!==6||rawRetryHash||candidate.recoveryOnly||
    savedReport||reservation.id!==id||reservation.commentId!==commentId||reservation.createdAt!==createdAt||
    reservation.author!==pr.user.id||reservation.wallet!==claim.wallet?.toLowerCase()||
    !/^[a-f0-9]{64}$/.test(reservation.proof)))
  throw Error('Concurrent claim reservation changed. Reselect under the executor lock.');
 // The substitute carries the same id, comment time and signed envelope as the comment's claim.
 candidate=await releaseOnlyForFencedClaim({candidate,report:savedReport,retryHash:rawRetryHash,explicit:dispatchedCommentId(env)===commentId,
  selectRelease:()=>selectOpenRecoveryClaim({github,problem,commentId,readEvidence:async file=>(await getFile(file))?.data})});
 // Cleanup of a registered claim: release its slot, nothing else.
 const releaseOnly=candidate.recoveryOnly===true&&candidate.abandonOnly!==true;
 const priorUpdatedAt=savedReport?.updatedAt;
 // A credited-but-unfinished report only needs its impact reserve settled (it was
 // picked at the tail of an empty queue), so wait out any remaining seconds now.
 const impactResumeOnly=savedReport?.status==='credited'&&!savedReport?.completedAt;
 const report=savedReport||{
  id,mode:'live-github-studio',contract:d.contract,chainId:d.chainId,repository:d.repository,pr:claim.pr,
  head:claim.head,base:claim.base,claim:envelope,commentId,commentCreatedAt:createdAt,transactions:{},
  startedAt:new Date().toISOString(),status:'verifying',
 };
 if(capConfig(env).enabled){
  if(positiveId(pr?.user?.id)&&!report.githubAuthorId)report.githubAuthorId=pr.user.id;
  if(typeof pr?.created_at==='string'&&pr.created_at&&!report.prCreatedAt)report.prCreatedAt=pr.created_at;
 }
 if(!exactOpenReport(candidate,report,d)||!report.transactions||typeof report.transactions!=='object'||
  Array.isArray(report.transactions))throw Error('Report binding mismatch');
 if(terminal.has(report.status)||(report.status==='rejected'&&report.completedAt))throw Error('This exact claim has a terminal outcome');
 if(legacyRegistrationFence(report)){
  // Clear the obsolete fence before any save can add a receipt and hide its old signature.
  report.registrationPendingSince=Number.isFinite(Date.parse(report.updatedAt))?report.updatedAt:new Date().toISOString();
  delete report.blockedConsensus;
 }
 const trackingState={report,lastBody:null};
 // The report as this run's last successful save wrote it, minus updatedAt and run. Null
 // before the first save and after any failed one, since a failed save may have written
 // part of its state (say the report but not the index): the next save then always writes.
 let lastWritten=null,indexedIntake=false;
 async function save(){
  const {updatedAt:_,run:__,...content}=report,written=JSON.stringify(clean(content));
  // A save that would upload the same bytes as this run's previous one is skipped, and
  // updatedAt stays as saved. The first save of a run always writes: the queue retries
  // resumable claims oldest updatedAt first, so it is what moves a stuck claim to the back.
  if(written!==lastWritten){
   lastWritten=null;
   report.updatedAt=new Date().toISOString();
   report.run=`https://github.com/${d.repository}/actions/runs/${env.GITHUB_RUN_ID}`;
   await writeOpenReport({report,problem,claim,id,commentId,getFile,putFile,updateIndex,env});
   const row=!indexedIntake&&creditedIntakeRow(report);
   if(row){
    try{await indexCreditedStatement(github,d.contract,row);indexedIntake=true;}
    catch{console.warn('Intake index update pending for '+id);}
   }
   lastWritten=written;
  }
  if(!candidate.recoveryOnly||releaseOnly){
   try{
    const body=formatOpenTrackingComment({report,problem,candidate,pr,env});
    await syncOpenTrackingComment({github,prNumber:claim.pr,commentId,body,state:trackingState});
   }catch(commentError){
    console.warn('Could not sync PR tracking comment:',safeError(commentError));
   }
  }
 }
 const requestedRetry=rawRetryHash||undefined;
 if(requestedRetry&&!/^0x[a-f0-9]{64}$/.test(requestedRetry))throw Error('Invalid retry transaction hash');
 if(primary&&env.OPEN_PRIMARY_REJECTION){
  return recordPrimaryRejection({selectionDigest:env.OPEN_PRIMARY_REJECTION,requestedRetry,env,
   candidate,problem,github,pr,report,savedReport,intake:walletIntake(problem,reader),
   readIndex:async()=>(await getFile('index.json'))?.data,verifyLedger:()=>requireOpenNative(problem,reader),save,check});
 }
 if(Object.hasOwn(options,'isolatedRejection')){
  if(!options.isolatedRejection||requestedRetry||options.pipeline!==true||options.expectPreverifyRejection!==true)
   throw Error('Invalid rejection-only pipeline request');
  return recordIsolatedRejection({selected:options.isolatedRejection,candidate,problem,github,pr,report,savedReport,
   intake:walletIntake(problem,reader),readIndex:async()=>(await getFile('index.json'))?.data,
   verifyLedger:()=>requireOpenNative(problem,reader),save,check,env});
 }
 // Recheck at the signing boundary, including manually dispatched runs.
 // Know before the first save whether the tracker should describe a Lean stage.
 // openBuildPlan never throws and falls back to needs_lean:true on any doubt.
 if(!report.evidenceKind&&!report.attestation&&!candidate.recoveryOnly){
  const plan=await openBuildPlan({github,problem,candidate,authorId:pr.user?.id});
  if(plan.needs_lean===false)report.evidenceKind=plan.needs_ratchet===true?'ratchet':'research-note';
 }
 const walletSubmitted=await prepareWalletWork({intake:options.intake||walletIntake(problem,reader),candidate,report,requestedRetry,
  newReport:!savedReport,save,verifyLedger:()=>requireOpenNative(problem,reader)});
 let verifiedRegistration;
 async function tx(stage,client,method,args,recoverOnly=false,{final=false}={}){
  async function publishReview(){
   const hash=report.transactions[stage]?.hash;
   if(method!=='adjudicate'||!hash||report.reviewLinkHash===hash)return;
   const url='https://muncleuscles.github.io/p-vs-np/#/appeals/'+hash;
   console.log('Follow this Studio review and appeal before finality:',url);
   await github.request('/check-runs',{method:'POST',body:{
    name:'open-mathematics/studio-review',head_sha:claim.head,status:'completed',conclusion:'neutral',
    external_id:hash,details_url:url,output:{title:'Follow the Studio review',summary:
     `[Open the review and appeal](${url}). Watch now. Studio opens a short appeal window at its decision. The page shows the live deadline. Review transaction: \`${hash}\`.`},
   }});
   report.reviewLinkHash=hash;
  }
  async function saveTransaction(){
   if(method==='adjudicate'&&requestedRetry&&report.transactions[stage]?.undeterminedAttempts?.includes(requestedRetry))
    delete report.blockedConsensus;
   await save();
   if(method==='adjudicate'&&report.transactions[stage]?.hash&&report.reviewLinkHash!==report.transactions[stage].hash){
    try { await publishReview(); }
    catch(error){ console.warn('Could not publish the Studio review check:',safeError(error)); return; }
    await save();
   }
  }
  const transact=method==='adjudicate'?journaledReview:journaledTransaction;
  const saved=report.transactions[stage],pendingMerge=stage==='merge'&&Boolean(saved?.acceptedAt||saved?.finalityDeferredAt);
  const timing={},startedAt=Date.now();
  // `final` calls decide a release or a recovery: they never return at ACCEPTED.
  // A merge may yield only on its first send, after all earlier stages have settled.
  const earlyMerge=method==='confirm_merge'&&creditAfterFinality&&!saved&&!recoverOnly;
  const early=!final&&(earlyMerge||accepted.early(method));
  try{
   const result=await transact({
    client,address:d.contract,sender:client===verifier?d.verifier:d.executor,method,args,writer:options.writer,
    independent:['adjudicate','review_impact'].includes(method),recoverOnly,transactions:report.transactions,stage,save:saveTransaction,receiptForm,
    retryHash:method==='adjudicate'&&!recoverOnly?requestedRetry:undefined,staleIntentAt:priorUpdatedAt,
    deferPendingRegistration:method==='register'&&Boolean(report.registrationPendingSince),
    trackPendingMerge:method==='confirm_merge'&&d.protocolVersion===6,
    deferPendingMerge:method==='confirm_merge'&&Boolean(saved?.finalityDeferredAt),
    notBefore:claimHistoryBound(createdAt),timing,...(early?{acceptAccepted:true}:{}),
   });
   if(stage==='register'&&result.receipt){
    verifiedRegistration=result;
    if(report.registrationPendingSince){
     delete report.registrationPendingSince;
     if(!releaseOnly||report.operatorStop){delete report.blockedConsensus;delete report.error;}
    }
   }
   if(report.operatorStop?.stage===stage){
    delete report.operatorStop;delete report.blockedConsensus;delete report.error;
   }
   if(earlyMerge&&result.acceptedReceipt)return {creditPending:true};
   if(stage==='merge'){
    needsMergeReceipt=false;
    if(saved?.finalityDeferredAt){
     delete saved.finalityDeferredAt;
     delete report.error;
    }
   }
   if(early&&!earlyMerge)accepted.note(stage,{client,method,args},result);
   return result.hash;
  }catch(error){
   if(pendingMerge&&blockedOpenConsensus(error)){
    delete saved.acceptedAt;
    delete saved.finalityDeferredAt;
    if(report.timings?.merge)delete report.timings.merge.acceptedMs;
   }
   if(stage==='register'&&(error instanceof FinalizedExecutionError||
    ['STUDIO_REGISTER_DECIDED','STUDIO_REGISTER_UNEXECUTED'].includes(error.code)))verifiedRegistration=error;
   throw error;
  }finally{
   // A stage that already held its receipt, or the same accepted transaction, is only
   // re-verified: keep its first timing. A retry that replaced the transaction is timed afresh.
   const known=Boolean(saved?.receipt)||((pendingMerge||Boolean(saved?.acceptedAt))&&report.transactions[stage]?.hash===saved.hash);
   if(!known)recordStageTiming(report,stage,timing,startedAt);
  }
 }
 async function check(name,conclusion,title,summary,externalId){
  const evidence=name==='open-mathematics/evidence',appId=evidence?d.verifierAppId:d.appId;
  const marker=report.evidenceCheck,output={title,summary:summary.slice(0,60000)};
  if(evidence&&conclusion==='success'&&marker?.head===claim.head&&marker.conclusion===conclusion&&marker.externalId===externalId){
   // A different claim on this head may have replaced the check. Restore it if it is gone.
   try{
    const latest=latestCheck(await github.checks(claim.head,name),{head:claim.head,name,appId});
    if(latest&&latest.id===marker.id&&latest.status==='completed'&&latest.conclusion===conclusion&&latest.external_id===externalId&&
     latest.output?.title===output.title&&latest.output.summary===output.summary)return;
   }catch{
    // If the lookup fails, publish through the usual checked POST.
   }
  }
  const result=await github.request('/check-runs',{method:'POST',body:{
   name,head_sha:claim.head,status:'completed',conclusion,external_id:externalId,output,
  }});
  if(result.app?.id!==appId)throw Error('Wrong check publisher');
  if(evidence&&conclusion==='success'&&positiveId(result.id))report.evidenceCheck={id:result.id,head:claim.head,conclusion,externalId};
  return result;
 }
 const pipeline=d.protocolVersion===6&&(options.pipeline??openPipelineEnabled(env))===true;
 let windowDeferred,creditPending=false;
 // Off unless OPEN_WORKER_ACT_ON_ACCEPTED is set. A retry and a recovery pass never use it.
 const actOnAccepted=pipeline&&typeof nativeAccepted==='function'&&(options.actOnAccepted??openActOnAcceptedEnabled(env))===true&&
  !requestedRetry&&!candidate.recoveryOnly;
 const creditAfterFinality=actOnAccepted&&/^(1|true|on)$/i.test(String(env.OPEN_WORKER_CREDIT_AFTER_FINALITY??'').trim());
 // A restart can first see the credited native record before the journal has its receipt.
 const priorMerge=report.transactions.merge;
 const resumeMerge=d.protocolVersion===6&&Boolean(priorMerge&&(!priorMerge.receipt||!report.outcome));
 let needsMergeReceipt=resumeMerge;
 const accepted=openAcceptedStages({
  enabled:actOnAccepted,
  finalize:(stage,call)=>tx(stage,call.client,call.method,call.args,true,{final:true})});
 // Log which accepted claims the jury could not see, so the exposure can be audited.
 const noteInFlightAtAdjudication=record=>noteOpenInFlightAtAdjudication({report,record,deployment:d,id,retry:requestedRetry,
  readIndex:async()=>(await getFile('index.json'))?.data});
 async function waitWindow(record){
  const deadline=Number(record.deadline)*1000+WINDOW_MARGIN_MS;
  if(!Number.isSafeInteger(deadline))throw Error('Invalid native deadline');
  while(Date.now()<=deadline)await sleep(Math.min(5000,Math.max(500,deadline-Date.now())));
 }
 let evidenceValidated=false,finalizedCheck;
 const mergeJournal={
  ownsMerge:(approved,pr)=>ownsOpenMerge(report,approved,pr),
  beforeMerge:async({head,base})=>{
   report.mergeIntent={head,base,at:new Date().toISOString()};
   await save();
  },
  // The published check is also on GitHub, bound to the native receipt. A fresh pass
  // can publish it again. Only the durable intent allows recovery of a missing commit.
  finalizedCheck:async check=>{finalizedCheck=check;report.finalizedCheck=check;await save();},
  record:async(_,sha)=>{report.mergeCommit=sha;delete report.mergeFailedAt;await save();},
 };
 const completeContribution=(deferredImpact=false)=>completeOpenContribution({report,claim,native,save,github,problem,deferredImpact,readEvidence:async file=>(await getFile(file))?.data});
 async function recordState({settledImpact}={}){
  const acceptedOnly=accepted.pending();
  const record=requireOpenRecord(await (acceptedOnly?nativeAccepted:native)('get',[id]),report.evidenceJSON,{settledImpact,protocolVersion:d.protocolVersion});
  // The driver recovers the exact merge call before this record can reach a save.
  if(needsMergeReceipt&&record.status==='credited')return record;
  report.record=record;
  report.status=record.status;
  // The saved record and status come from accepted state until a later read of finalized state.
  if(acceptedOnly)report.recordAcceptedOnly=true;else delete report.recordAcceptedOnly;
  if(settledImpact)report.impact=settledImpact;
  await save();
  return record;
 }
 async function confirmRecoveredRegistration(){
  try{return await tx('register',verifier,'register',[report.evidenceJSON],true,{final:true});}
  catch(error){
   if(error?.code==='RECOVERY_STAGE_MISSING'&&!Object.hasOwn(report.transactions,'register'))return null;
   throw error;
  }
 }
 async function expireIfStale(current){
  // A release is decided on finalized state only.
  if(accepted.pending())await accepted.settle();
  // A saved release that Studio never executed is set aside first, so the PR is checked again.
  await retireUnexecutedRelease({report,save,
   transactionStatus:async hash=>studioTransactionStatus(await retryStudioRead(()=>executor.getTransaction({hash}))),
   recordStatus:async()=>(await recordState()).status});
  const expired=await expireStaleUnmergedClaim({
   pr:current,claim,branchHead:branch=>github.branchHead(branch),
   isValidOpenClaimOnBranch:({pr})=>openClaimLive({github,claim,pr}),
   registered:Object.hasOwn(report.transactions,'register'),expirationStarted:Object.hasOwn(report.transactions,'expire'),
   confirmRegistration:confirmRecoveredRegistration,
   readRecord:async()=>Object.hasOwn(report.transactions,'register')?recordState():{status:'unregistered'},
   release:reason=>tx('expire',executor,openReleaseMethod(d.protocolVersion,report.transactions),[id,releaseReason(reason,report.releaseAttempts)]),
  });
  if(expired&&expireUnregisteredOpenReport(report))await save();
  return expired;
 }

 async function freshClaim(){
  if(Object.hasOwn(report.transactions,'register')||report.evidenceJSON!==undefined)throw Error('Saved claim lost its verifier attestation');
  // expireIfStale verifies ancestry and path uniqueness; GitHub's PR base may already show a newer canonical head.
  if(await expireIfStale(pr)||pr.merged!==false)throw Error('PR changed; rebase and sign a new claim');
  return preverifiedOrRun({problem,candidate,authorId:pr.user.id,github,native,env,expectRejection:options.expectPreverifyRejection===true,
   // Reuse the result checked before the first save, including a cache miss.
   fetchPreverify:args=>initialPreverify===undefined?fetchVerifiedPreverifyArtifact({...args,since:null}):initialPreverify,
   expectedProof:reservation?.proof,evidenceKind:report.evidenceKind,run:()=>verifierRun(problem,candidate,protocolRoot,env)});
 }
 async function processPrimary(){
  const attestation=report.attestation||await serviceStep('isolated proof verification',freshClaim);
  report.evidenceKind=attestation.evidence?.evidence_kind||report.evidenceKind;
  const previous=reviewedHistoricalPredecessor.get(problem.policyHash);
  const historicProof=d.protocolVersion===6&&!candidate.recoveryOnly&&previous!==undefined&&
   d.priorPolicyHashes?.includes(previous.policyHash)&&attestation.evidence?.policy===previous.policyHash&&
   attestation.evidence.evidence_kind==='formal'&&typeof report.evidenceJSON==='string'&&
   /^0x[0-9a-f]{64}$/.test(report.transactions.register?.hash);
  if(historicProof){
   // A saved journal alone cannot authorize recovery. Require the exact final
   // call and native record before checking the original signed proof below.
   if(!await confirmRecoveredRegistration())throw Error('Historical proof requires a finalized registration');
   requireOpenRecord(await native('get',[id]),report.evidenceJSON,{protocolVersion:d.protocolVersion});
  }
  let relatedContributions=[];
  if(report.evidenceJSON===undefined&&!candidate.recoveryOnly){
   const entries=(await getFile('index.json'))?.data?.entries||[];
   try{
    relatedContributions=await prepareOpenPriorContext({attestation,candidate,authorId:pr.user.id,deployment:d,entries,
     native:(method,args)=>serviceStep('Studio prior record read',()=>native(method,args)),
     skipError:error=>!temporaryResearchFailure(error),priorCache:pipeline?options.priorCache:undefined});
   }catch(error){
    // Nothing was registered; close this claim so the tracker tells the author now.
    if(error.code==='NOTE_ACCOUNT_LIMIT')invalidateUnregisteredOpenReport(report);
    throw error;
   }
  }
  if(releaseOnly)savedRegisteredEvidence({report,candidate,deployment:d});
  else{
   // Override only the expected signed identity (and reviewed pre-rotation v7
   // library/image pins when settling a finalized Wave 2 predecessor), never the
   // active verifier rules, merit objective, wallet intake, or claim registration policy.
   const proofProblem=historicProof?{
    ...problem,
    policyHash:previous.policyHash,
    policy:previous.libraries||previous.image!==undefined?{
     ...problem.policy,
     ...(previous.libraries?{libraries:previous.libraries}:{}),
     ...(previous.image!==undefined?{image:previous.image}:{}),
    }:problem.policy,
   }:problem;
   report.evidenceJSON=await openEvidenceJSON({attestation,problem:proofProblem,candidate,authorId:pr.user.id,cached:report.evidenceJSON,relatedContributions});
  }
  report.attestation=attestation;
  evidenceValidated=true;
  if(candidate.recoveryOnly){
   if(candidate.abandonOnly){
    if(!invalidateUnregisteredOpenReport(report))throw Error('Registration journal appeared; cleanup requires native reconciliation');
    report.recovery='Original signed comment became unavailable before any saved registration intent. No native transaction was requested.';
    await save();
    await check('open-mathematics/finalized','failure','Unregistered claim invalidated',report.recovery,id);
    return;
   }
   // Recovery is deliberately narrower than processing an intact author comment.
   // The saved journal is only a hint; a fresh exact successful native receipt
   // and evidence-bound native record are required before releasing a slot.
   const recoveredOutcome=await recoverStaleOpenRegistration({github,candidate,deployment:d,authorId:attestation.evidence.github_author_id,
    confirmRegistration:confirmRecoveredRegistration,
    readRecord:recordState,expire:expireIfStale});
   if(recoveredOutcome?.status==='unregistered'){
    if(!invalidateUnregisteredOpenReport(report))throw Error('Registration journal reappeared during unbroadcast recovery');
    report.recovery='This signed claim could no longer be processed, and its unbroadcast registration intent was confirmed absent from Studio.';
    delete report.error;delete report.blockedConsensus;
    await save();
    await check('open-mathematics/finalized','failure','Unregistered claim invalidated',report.recovery,id);
    return;
   }
   report.completedAt=new Date().toISOString();
   report.recovery='Released the registered slot of stale unmerged work from its exact saved registered evidence: its PR closed or changed, or its original signed comment became unavailable.';
   delete report.error;delete report.blockedConsensus;
   await save();
   await check('open-mathematics/finalized','failure','Stale contribution expired',report.recovery,report.transactions.expire?.hash||id);
   return;
  }
  const currentPR=await github.pr(claim.pr);
  if(await expireIfStale(currentPR)||(currentPR.merged===true&&(currentPR.head.sha!==claim.head||currentPR.base.ref!==d.branch)))
   throw Error('PR changed; rebase and sign a new claim');
  await save();
  const summary=attestation.evidence.evidence_kind==='formal'?'Pinned Lean proof and signed submission verified':'Signed research note checked for format. No formal verification.';
  await check('open-mathematics/evidence','success',summary,JSON.stringify(attestation.evidence,null,2),digest(attestation.evidence));
  if(!Object.hasOwn(report.transactions,'register')){
   await bindOpenRegistration({github,report,candidate,problem,expire:expireIfStale,save});
  }
  if(!historicProof)await tx('register',verifier,'register',[report.evidenceJSON],!walletSubmitted);
  let record=await recordState();
  if(requestedRetry&&(!['submitted','challenged'].includes(record.status)||
   Number(record.adjudication_started_round)!==Number(record.round)||
   Number(record.adjudication_finished_round)===Number(record.round)||
   report.transactions[`adjudicate-r${record.round}`]?.hash!==requestedRetry))
   throw Error('Retry no longer matches an unfinished review of this exact signed claim');
  if(d.protocolVersion===6){
   const executorTx=(stage,method,args,recoverOnly)=>tx(stage,executor,method,args,recoverOnly);
   const mergeAccepted=async current=>{
    const adjudicated=report.transactions[`adjudicate-r${current.round}`];
    const registry=new Map([[id,{mode:'live',evidenceJSON:report.evidenceJSON,evidenceDigest:digest(report.evidenceJSON),
     adjudicationTx:adjudicated.hash,round:current.round}]]);
    // The authority only reads finalized state. The journal below owns the write.
    const chain=new StudioAuthorityV6({client:reader,contract:d.contract,chainId:d.chainId,
     policy:problem.policyHash,priorPolicies:d.priorPolicyHashes??[],registry,github,appId:d.appId,verifierAppId:d.verifierAppId,branch:d.branch});
    chain.confirmMerge=async(_,head,merge)=>tx('merge',executor,'confirm_merge',[id,head,merge],current.status==='credited');
    return executeDecision({id,chain,github,evidenceCheck:'open-mathematics/evidence',journal:mergeJournal});
   };
   const outcome=await runOpenV6Decision({id,report,claim,native,tx:executorTx,initialRecord:record,recordState,waitWindow,github,expireIfStale,mergeAccepted,
    startOnly:Boolean(reservation),
    deferWindow:pipeline,resumeMerge,beforeAdjudicate:noteInFlightAtAdjudication,settle:()=>accepted.settle(),
    reconcileImpact:current=>reconcileOpenImpact({id,record:current,report,native,waitWindow,recordState,save,tx:executorTx,witness:report.evidenceJSON,deferWindow:!impactResumeOnly})});
   record=outcome.record;
   if(outcome.creditPending){
    creditPending=true;
    delete report.error;delete report.temporaryFailure;delete report.blockedConsensus;
    await save();
    return;
   }
   if(outcome.windowDeferred){
    windowDeferred=await deferOpenChallengeWindow({report,record,save});
    console.log('Challenge window open until',new Date(Number(record.deadline)*1000).toISOString()+'; merge deferred to a later pass under this lock.');
    return;
   }
   if(outcome.rejected){
    const receipt=report.transactions[`finalize-r${record.round}`]?.hash||report.transactions.merge?.hash||id;
    await check('open-mathematics/finalized','failure','GenLayer rejected contribution',String(record.verdict?.settlement_reason||record.verdict?.reason_excerpt||record.verdict?.reason||'Rejected'),receipt);
   }
   await completeContribution(outcome.deferred===true);
   if(outcome.rejected){
    await maybeCloseTerminalPr({github,report,prNumber:claim.pr,decidedHead:claim.head,decidedCommentId:commentId,branch:d.branch,env});
   }
   return;
  }
  if(await adjudicateOpenRecord({id,record,tx:(stage,method,args)=>tx(stage,executor,method,args)})){
   record=await recordState();
  }
  if(record.status==='provisional'){
   await tx(`adjudicate-r${record.round}`,executor,'adjudicate',[id,Number(record.round)],true);
   await waitWindow(record);
   record=await recordState();
   if(record.status==='challenged')throw Error('Challenge blocks merge. Resume this signed comment for another review.');
   if(record.status==='provisional'){
    const current=await github.pr(claim.pr);
    if(await expireIfStale(current))throw Error('Stale PR expired without locking the statement');
    if(current.merged===true)throw new CanonicalMergeMismatch('PR merged before this claim was approved');
    await tx(`finalize-r${record.round}`,executor,'finalize',[id,Number(record.round)]);
    record=await recordState();
   }
  }
  if(['approved','credited','rejected'].includes(record.status)){
   await tx(`adjudicate-r${record.round}`,executor,'adjudicate',[id,Number(record.round)],true);
   await tx(`finalize-r${record.round}`,executor,'finalize',[id,Number(record.round)],true);
  }
  const finalized=report.transactions[`finalize-r${record.round}`];
  if(record.status==='rejected'){
   await finishOpenV5Rejection({record,report,check,complete:completeContribution});
   await maybeCloseTerminalPr({github,report,prNumber:claim.pr,decidedHead:claim.head,decidedCommentId:commentId,branch:d.branch,env});
   return;
  }else if(['approved','credited'].includes(record.status)){
   const adjudicated=report.transactions[`adjudicate-r${record.round}`];
   const registry=new Map([[id,{
    mode:'live',evidenceJSON:report.evidenceJSON,evidenceDigest:digest(report.evidenceJSON),
    adjudicationTx:adjudicated.hash,finalizeTx:finalized.hash,round:record.round,
   }]]);
   const chain=new StudioAuthority({client:executor,contract:d.contract,chainId:d.chainId,
    policy:problem.policyHash,registry,github,appId:d.appId,verifierAppId:d.verifierAppId,branch:d.branch});
   chain.confirmMerge=async(_,head,merge)=>tx('merge',executor,'confirm_merge',[id,head,merge],record.status==='credited');
   report.outcome=await executeDecision({id,chain,github,evidenceCheck:'open-mathematics/evidence',journal:mergeJournal});
   record=await recordState();
   const impact=await reconcileOpenImpact({id,record,report,native,waitWindow,recordState,save,deferWindow:!impactResumeOnly,
    tx:(stage,method,args,recoverOnly)=>tx(stage,executor,method,args,recoverOnly)});
   await completeContribution(impact?.deferred===true);
   return;
  }else{
   throw Error('Contribution awaits a resolved contract decision');
  }
 }
 try{await processPrimary();}
 catch(error){
  if(error instanceof EvidenceChangedElsewhere)throw error;
  let failure=safeError(error),cause=error;
  // Recovery below reads the record and may release the claim: finalized state only.
  if(accepted.pending()){
   try{await accepted.settle();}
   catch(settleError){
    if(settleError instanceof EvidenceChangedElsewhere)throw settleError;
    failure+='\nAccepted transaction did not finalize as accepted: '+safeError(settleError);
    // A registration that failed after all decides the outcome, whatever failed first.
    if(settleError===verifiedRegistration)cause=settleError;
   }
  }
  accepted.abandon();
  // The saved record may come from accepted state. Confirm it from finalized state, or
  // drop it when the registration finalized as failed (a successful appeal executes an
  // accepted transaction again), so the report says what it would say with the switch off.
  if(await settleOpenAcceptedRecord({report,readFinal:recordState,save,
   address:d.contract,sender:d.verifier,verified:verifiedRegistration,receiptForm,onDropped:error=>{cause=error;},
   readRegistration:hash=>retryStudioRead(()=>verifier.getTransaction({hash}))}).catch(readError=>{
   if(readError instanceof EvidenceChangedElsewhere)throw readError;
   failure+='\nFinalized record: '+safeError(readError);return 'unread';
  })==='dropped')console.warn('Registration did not finalize as accepted; the accepted record was dropped.');
  if(cause.code==='STUDIO_MERGE_AWAITING_FINALITY'){
   report.transactions.merge.finalityDeferredAt??=new Date().toISOString();
   report.error=safeError(cause);
   delete report.temporaryFailure;delete report.blockedConsensus;
   await save();
   console.warn('Merge confirmation deferred:',report.error);
   return {id,commentId,status:report.status,deferred:true};
  }
  if(cause.code==='STUDIO_REGISTER_DECIDED'||cause.code==='STUDIO_NONCE_UNRESOLVED'||cause instanceof CanonicalMergeMismatch){
   const registration=cause.code==='STUDIO_REGISTER_DECIDED';
   if(registration)report.registrationPendingSince??=new Date().toISOString();
   const needsOperator=!registration||Date.now()-Date.parse(report.registrationPendingSince)>=REGISTRATION_WAIT_MS;
   if(needsOperator)report.operatorStop={stage:registration?'register':cause.stage??'merge'};
   report.blockedConsensus=needsOperator||(releaseOnly&&report.blockedConsensus===true);
   report.status=registration?'registration-pending':openClaimFailureOutcome(report,cause).status;
   const detail=registration&&!needsOperator?failure:safeError(cause);
   report.error=registration&&needsOperator?'Registration still awaits finality. Inspect the saved hash in Studio. '+detail:detail;
   report.temporaryFailure=false;
   await save();
   console.warn('Claim deferred:',report.error);
   return {id,commentId,status:report.status,deferred:true};
  }
  if(cause===verifiedRegistration&&cause.code!=='STUDIO_REGISTER_DECIDED'){
   delete report.registrationPendingSince;delete report.operatorStop;
  }
  // While the record is still accepted-only the registration is not final, and the recovery
  // would wait for the same finality again; the next pass or the release sweep covers it.
  if(!candidate.recoveryOnly&&evidenceValidated&&report.recordAcceptedOnly!==true&&report.record&&
     ['submitted','provisional','challenged','approved'].includes(report.record.status)){
   try{await expireIfStale(await github.pr(claim.pr));}
   catch(recovery){
    if(recovery instanceof EvidenceChangedElsewhere)throw recovery;
    failure+='\nStale-claim recovery: '+safeError(recovery);
   }
  }
  // Retry publishing the known outcome without recomputing the submitted proof.
  await recordOpenFailure({report,error:cause,failure,save:()=>recoverResearchOperation(save),check,finalizedCheck,releaseOnly:candidate.recoveryOnly===true});
  if(!candidate.recoveryOnly){
   await maybeCloseTerminalPr({github,report,prNumber:claim.pr,decidedHead:claim.head,decidedCommentId:commentId,branch:d.branch,env});
  }
  if(temporaryResearchFailure(cause))throw cause;
  if(reservation&&!options.writer.stopped&&cause===error&&cause===verifiedRegistration){
   const duplicate=duplicateRegistration(report,cause,d,options.writer);
   if(duplicate)return duplicate;
  }
  if(primary&&isSettledClaimFailure({report,error:cause,releaseOnly:candidate.recoveryOnly===true})){
   appendGithubOutput('settled_claim_failure','true',env);
  }
  throw Error(failure);
 }
 if(creditPending)return {id,commentId,status:'credit-pending',dueAt:openCreditDueAt(report)};
 // Settle other merged contributions whose impact window already elapsed.
 // Best effort only: a drain hiccup must never fail the primary claim.
 try{
  const drained=reservation?[]:await drainElapsedCreditedImpacts({github,problem,native,executor,getFile,loadReport,putFile,updateIndex,skipId:id,env,
   transact:args=>journaledTransaction({...args,writer:options.writer}),
   runUrl:`https://github.com/${d.repository}/actions/runs/${env.GITHUB_RUN_ID}`});
  if(drained.length)console.log('Settled deferred impact reserves:',drained.join(', '));
 }catch(error){console.warn('Could not drain elapsed impact windows:',safeError(error));}
 return {id,commentId,status:report.status,...(windowDeferred?{windowDeferred:true,deadline:windowDeferred.deadline}:{})};
}

export async function runOpenWorkerStep(run=main){
 try{await recoverExecutorOperation(run);}
 catch(error){
  if(error instanceof EvidenceChangedElsewhere)console.warn(error.message);
  else{console.error(safeError(error));return 1;}
 }
 return 0;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)process.exitCode=await runOpenWorkerStep();
