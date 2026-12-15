// Batch-drain up to K = 4 pre-verified or no-Docker FIFO claims per research-executor
// lock acquisition without re-running checkout/npm ci or breaking strict FIFO order.
import fs from 'node:fs';
import {execFileSync,spawn} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {GitHub} from '../src/github.mjs';
import {digest} from '../src/security.mjs';
import {verifyOpenCheckout} from '../src/open-research.mjs';
import {walletIntake} from '../src/wallet-intake.mjs';
import {EvidenceChangedElsewhere,readEvidenceFile} from './evidence-file.mjs';
import {recoverExecutorOperation,recoverResearchOperation,temporaryResearchFailure} from './research-recovery.mjs';
import {lazyOpenPullRequests,listOpenPullRequests,MAX_OPEN_PR_PAGES,pullRequestComments,loadWorkflowOpenProblem,needsDockerPlan,exactOpenReport,openIndexScope,positiveId,preverifyWaitEnabled,releaseOnlyClaim,selectOpenClaim,selectedBuildPlan,signedBefore,withChainPolicyGrace,withLiveMilestones} from './open-select.mjs';
import {createOpenOperatorClients,createOpenPriorCache,executeOpenClaim,confirmedDuplicateRegistration,publishedOpenIndexEntry,openCreditDueAt,openPipelineEnabled,safeError,WINDOW_MARGIN_MS} from './open-worker.mjs';
import {pathsCollide,requiresUpToDateBranch,submissionSlugCandidatePaths} from '../src/canonical-ancestor.mjs';
import {PREVERIFY_RUN_MAX_AGE_MS,WAIT_FOR_PREVERIFY,intakeSince,fetchVerifiedPreverifyArtifact,preverifyArtifactName,preverifyHoldProbe,preverifyPendingReader,preverifyStartedName} from './preverify-cache.mjs';
import {clientFor,sleep} from './runtime.mjs';
import {withStudioBatchPacing} from './batch-studio-client.mjs';
import {trackConfigChanged} from './open-handoff.mjs';
export {trackConfigChanged};
import {studioRpcUsage} from './studio-rpc-usage.mjs';
import {readAheadEnabled,readOnlyQueueGitHub,stepReadMemo} from './open-read-ahead.mjs';
import {createPipelineWriter,pipelineConcurrency} from './open-pipeline-writer.mjs';

const PROTOCOL_ROOT=process.env.OPEN_MATH_VERIFIER_DIR||fileURLToPath(new URL('../',import.meta.url));
const inScope=(gh,scope,fn)=>typeof gh?.withScope==='function'?gh.withScope(scope,fn):fn();
function createDrainCache(){
 return {branchHead:null,prMap:new Map(),missingReports:new Map(),upToDate:null,reports:new Map()};
}

export const DEFAULT_MAX_BATCH_CLAIMS=4;
export const DEFAULT_MIN_REMAINING_MS=15*60_000;

/**
 * Usable wall-clock budget from job start (before the 5m job-teardown margin):
 * - Policy v7/v8 (65m YAML timeout): 60m usable budget -> stops starting claims past 45m elapsed (<= 15m left).
 * - Policy v5/v6 (50m YAML timeout): 45m usable budget -> stops starting claims past 30m elapsed (<= 15m left).
 */
export function defaultJobBudgetMs(problem,env=process.env){
 const configured=Number(env.OPEN_WORKER_BUDGET_MINUTES);
 if(Number.isFinite(configured)&&configured>0)return configured*60_000;
 const usableMinutes=problem?.policy?.version>=7?60:45;
 return usableMinutes*60_000;
}

export function isPinnedSelectionTrigger(eventName,event={}){
 if(eventName==='issue_comment'||eventName==='workflow_run'||eventName==='push')return true;
 if(eventName==='workflow_dispatch'){
  return Boolean(event?.inputs?.comment_id||event?.inputs?.recover_run);
 }
 return false;
}

export function shouldRunBatchDrain({primaryCommentId}={}){
 return /^[1-9][0-9]*$/.test(String(primaryCommentId??''))&&positiveId(Number(primaryCommentId));
}

function intakeRunCache(intake){
 if(!intake||typeof intake.has!=='function')return intake;
 const hasCache=new Map();
 return {
  ...intake,
  async has(candidate,prior=''){
   const key=candidate?.claim&&positiveId(candidate.commentId)
    ?`${String(candidate.claim.wallet||'').toLowerCase()}:${digest(candidate.claim)}:${candidate.claim.pr}:${candidate.commentId}:${prior||''}`
    :null;
   if(key!==null&&hasCache.has(key))return hasCache.get(key);
   const result=await intake.has(candidate,prior);
   if(key!==null&&typeof result==='boolean')hasCache.set(key,result);
   return result;
  },
  // A wallet submission that was not there may arrive later; a long job asks again.
  forgetMissing(){for(const [key,result] of hasCache)if(result===false)hasCache.delete(key);},
 };
}

export function pinnedTriggerCommentId(eventName,event={}){
 if(eventName==='issue_comment'){
  const body=event?.comment?.body;
  if(typeof body==='string'){
   const retry=body.match(/^Open-Mathematics-Retry: ([1-9][0-9]*) (0x[a-f0-9]{64})\s*$/);
   if(retry&&positiveId(Number(retry[1])))return Number(retry[1]);
   const wake=body.match(/^Open-Mathematics-Process: ([1-9][0-9]*)\s*$/);
   if(wake&&positiveId(Number(wake[1])))return Number(wake[1]);
  }
  if(positiveId(event?.comment?.id))return event.comment.id;
 }
 if(eventName==='workflow_dispatch'){
  const raw=event?.inputs?.comment_id;
  if(typeof raw==='string'&&/^[1-9][0-9]*$/.test(raw)&&positiveId(Number(raw)))return Number(raw);
 }
 return null;
}

export function isFatalBatchError(error){
 if(error?.fatal===true)return true;
 const msg=String(error?.message||'');
 return /Wrong enrolled operator|Wrong enrolled verifier|Reviewed problem |Reviewed open research deployment required|Wrong native chain|Malformed evidence index|Malformed PR queue|Malformed comment queue|Repository enrollment required|configuration.*mismatch|differs from the reviewed|cold upgrader|live upgrader|refresh tools to the pinned protocol commit|untracked files in trusted protocol checkout|Pinned Lean image ID required|Pinned TRUSTED_RATCHET_IMAGE required|Proof verifier used a different Lean image|Invalid trusted legacy adapter manifest|GitHub PR merge status is missing|Cannot connect to the Docker daemon|No such image|isolated verification did not finish|proof check did not finish/.test(msg);
}

/**
 * Drain additional FIFO claims that require zero Docker builds (signed preverify
 * cache hit, research-note, saved attestation, or recovery-only cleanup) while
 * strict FIFO order and the > 15m wall-clock reserve hold.
 */
 export async function drainOpenClaimBatch({
 github,
 problem,
 readEvidence,
 intake,
 primaryCommentId,
 initialExcludeCommentIds=[],
 persistedSkips,
 maxBatchClaims=DEFAULT_MAX_BATCH_CLAIMS,
 jobStartMs,
 budgetMs,
 minRemainingMs=DEFAULT_MIN_REMAINING_MS,
 now=Date.now,
 env=process.env,
 selectClaim=selectOpenClaim,
 planBuild=selectedBuildPlan,
 preverifyPending=async()=>false,
 executeClaim,
 log=console,
}){
 if(typeof executeClaim!=='function')throw Error('Batch claim executor callback required');
 const processedIds=new Set();
 const primaryId=Number(primaryCommentId);
 const hasPrimary= /^[1-9][0-9]*$/.test(String(primaryCommentId??''))&&positiveId(primaryId);
 if(hasPrimary)processedIds.add(primaryId);
 for(const extra of initialExcludeCommentIds){
  const parsed=Number(extra);
  if(positiveId(parsed))processedIds.add(parsed);
 }

 const maxAdditional=Math.max(0,maxBatchClaims-(hasPrimary?1:0));
 const effectiveBudgetMs=budgetMs??defaultJobBudgetMs(problem,env);
 const envStart=Number(env.OPEN_WORKER_JOB_START_MS);
 const startMs=Number.isFinite(jobStartMs)?jobStartMs:(Number.isFinite(envStart)&&envStart>0?envStart:now());

 const outcomes=[];
 const batchIntake=intakeRunCache(intake);
 const skippedCommentIds=new Set();
 const permanentSkips=persistedSkips?.permanentSkips instanceof Set?persistedSkips.permanentSkips:new Set();
 const mutableSkips=persistedSkips?.mutableSkips instanceof Map?persistedSkips.mutableSkips:new Map();
 // Claims left for a later pass: pre-verification still running, or signed after such a claim.
 const waiting=new Map();
 let stopReason='batch-limit';

 while(outcomes.length<maxAdditional){
  const elapsedMs=Math.max(0,now()-startMs);
  const remainingMs=effectiveBudgetMs-elapsedMs;
  if(remainingMs<=minRemainingMs){
   stopReason='time-budget';
   log.log(`Stopping batch drain: ${Math.floor(remainingMs/60_000)}m remaining budget (<= ${Math.ceil(minRemainingMs/60_000)}m reserve).`);
   break;
  }

  const selected=await inScope(github,'select:scan',()=>selectClaim({
   github,
   problem,
   eventName:'schedule',
   event:{},
   readEvidence,
   intake:batchIntake,
   excludeCommentIds:waiting.size?new Set([...processedIds,...waiting.keys()]):processedIds,
   skipCommentIds:skippedCommentIds,
   permanentSkips,
   mutableSkips,
  }));
  if(!selected){
   stopReason=waiting.size?'preverify-pending':'queue-empty';
   log.log(waiting.size
    ?`Batch drain complete: ${waiting.size} claim(s) wait for a pre-verification run that is still going.`
    :'Batch drain complete: no more eligible signed claims in FIFO queue.');
   break;
  }
  if(!positiveId(selected.commentId)||processedIds.has(selected.commentId)||waiting.has(selected.commentId)){
   stopReason='already-processed';
   log.log(`Stopping batch drain: selected comment ${selected.commentId} was already attempted in this batch.`);
   break;
  }

  // A claim never passes an earlier-signed claim whose pre-verification is still running.
  // A release-only claim competes for nothing and is exempt.
  const ahead=releaseOnlyClaim(selected)?undefined:[...waiting.values()].find(item=>!signedBefore(selected,item));
  if(ahead){
   if(waiting.size>=MAX_PREVERIFY_WAITING){stopReason='preverify-pending';break;}
   waiting.set(selected.commentId,selected);
   log.log(`Batch drain leaves claim ${selected.commentId} (${selected.id}) behind claim ${ahead.commentId}, whose pre-verification is still running.`);
   continue;
  }
  // Run list before the plan: a run that ends in between has already uploaded its result.
  const running=await preverifyPending(selected);
  const plan=await planBuild({github,problem,selected,readEvidence});
  if(needsDockerPlan(plan)){
   if(waiting.size<MAX_PREVERIFY_WAITING&&running===true){
    waiting.set(selected.commentId,selected);
    log.log(`Batch drain skips claim ${selected.commentId} (${selected.id}): its pre-verification is still running.`);
    continue;
   }
   stopReason='needs-docker';
   log.log(`Stopping batch drain at FIFO claim ${selected.commentId} (${selected.id}): requires Docker verification (needs_lean=${plan?.needs_lean}, needs_ratchet=${Boolean(plan?.needs_ratchet)}); deferring to next worker job.`);
   break;
  }

  processedIds.add(selected.commentId);
  log.log(`Batch drain [${outcomes.length+1}/${maxAdditional}]: executing no-Docker claim comment ${selected.commentId} (${selected.id}).`);
  try{
   const result=await executeClaim({
    commentId:selected.commentId,
    retryHash:selected.retryHash,
    candidate:selected,
    ...(batchIntake?{intake:batchIntake}:{}),
   });
   outcomes.push({commentId:selected.commentId,id:selected.id,status:result?.deferred?'deferred':'completed'});
  }catch(error){
   if(isFatalBatchError(error))throw error;
   if(error instanceof EvidenceChangedElsewhere){
    outcomes.push({commentId:selected.commentId,id:selected.id,status:'deferred'});
    continue;
   }
   const message=safeError(error);
   if(temporaryResearchFailure(error)){
    stopReason='temporary-failure';
    log.warn(`Stopping batch drain after temporary service failure on claim ${selected.commentId} (${selected.id}): ${message}`);
    outcomes.push({commentId:selected.commentId,id:selected.id,status:'temporary-error',error:message});
    break;
   }
   log.warn(`Batch claim ${selected.commentId} (${selected.id}) finished with claim failure: ${message}`);
   outcomes.push({commentId:selected.commentId,id:selected.id,status:'claim-error',error:message});
  }
 }

 return {outcomes,processedIds:[...processedIds],stopReason};
}

// Rolling pipeline (ResearchV6). The challenge window only waits, so while one
// claim's window runs the same lock holder registers and reviews the next claim and
// merges each claim as its window closes. Exactly one claim step runs at a time.
export const PIPELINE_MAX_DEPTH=3;
// Reuse discovery only for a short run of isolated failures. The next
// possible admission always starts again from a fresh FIFO listing.
const REJECTION_PREFIX_LIMIT=4;
// Keep a margin for the live recheck and publication of a signed failure.
const REJECTION_SETTLE_MARGIN_MS=30_000;
// Explicit GitHub core REST budget reserves so the worker settles all open windows
// and exits cleanly instead of hitting 0/5000 and crashing with 403.
export const SHUTDOWN_FLOOR=60;
export const SETTLEMENT_RESERVE=140;
export const START_RESERVE=50;
export const SCAN_RESERVE=80;
const GITHUB_BUDGET_WAIT_MAX_MS=10*60_000;
const COMMENT_ROWS_TTL_MS=60_000;

export function githubReserveUntil(quota,depth,now,{extra=START_RESERVE+SCAN_RESERVE}={}){
 if(quota?.resource!=='core'||!Number.isSafeInteger(quota.limit)||quota.limit<=0||
    !Number.isSafeInteger(quota.remaining)||quota.remaining<0||!Number.isSafeInteger(quota.reset))return 0;
 const until=quota.reset*1000+2000;
 if(until<=now||until-now>3602_000)return 0;
 const reserve=Math.min(Math.floor(quota.limit*0.6),SHUTDOWN_FLOOR+SETTLEMENT_RESERVE*Math.max(0,depth)+extra);
 return quota.remaining<=reserve?until:0;
}

export function effectiveParallelCapacity(quota,capacity,pendingCount=0,now=Date.now()){
 if(quota?.resource!=='core'||!Number.isSafeInteger(quota.remaining)||quota.remaining<0)return capacity;
 if(Number.isSafeInteger(quota.reset)&&quota.reset*1000+2000<=now)return capacity;
 const affordable=Math.max(0,Math.floor((quota.remaining-SHUTDOWN_FLOOR-SETTLEMENT_RESERVE*Math.max(0,pendingCount))/(START_RESERVE+SETTLEMENT_RESERVE)));
 return Math.min(capacity,affordable);
}

export function githubBudgetPaceWaitMs({quota,pendingCount=0,runningCount=0,now=Date.now()}={}){
 if(quota?.resource!=='core'||!Number.isSafeInteger(quota.limit)||quota.limit<=0||
    !Number.isSafeInteger(quota.remaining)||quota.remaining<0||!Number.isSafeInteger(quota.reset))return 0;
 const WINDOW_MS=3600_000;
 const HARD_RESERVE=SHUTDOWN_FLOOR+START_RESERVE;
 const settlementReserved=SETTLEMENT_RESERVE*(Math.max(0,pendingCount)+Math.max(0,runningCount)+1);
 const usable=Math.max(1,quota.limit-HARD_RESERVE);
 const burstSlack=Math.min(250,Math.floor(usable*0.06));
 const timeLeftMs=Math.max(0,quota.reset*1000+2000-now);
 if(timeLeftMs<=0||timeLeftMs>WINDOW_MS+2000)return 0;
 const targetMinRemaining=HARD_RESERVE+settlementReserved+usable*(timeLeftMs/WINDOW_MS)-burstSlack;
 const deficit=targetMinRemaining-quota.remaining;
 if(deficit>0&&timeLeftMs>0)return Math.ceil(deficit/(usable/WINDOW_MS));
 return 0;
}
export const PIPELINE_MAX_CLAIMS=12;
// Concurrent workers reserve settlement capacity separately from active
// starts. A review can publish a window before the next index read, so
// reserve one future settlement for each running task, including on restart.
export const PIPELINE_SETTLEMENT_LIMIT=16;
// Budget kept for a claim started now: its review, its window, and a merge pass for every open window.
export const PIPELINE_START_ALLOWANCE_MS=4*60_000;
export const PIPELINE_MERGE_ALLOWANCE_MS=150_000;
export const PIPELINE_RESCAN_MS=60_000;
// With no window open, how long one pass idles for claims whose pre-verification is still running.
export const PIPELINE_PREVERIFY_IDLE_MS=10*60_000;
// A long job: OPEN_WORKER_BUDGET_MINUTES of 120 or more. It holds the lock for hours, so the
// runner wait that follows every handover becomes rare. Only such a job waits for work,
// raises the claim limit, watches the track's pin and limits a single claim step.
export const PIPELINE_LONG_RUN_MIN_BUDGET_MS=120*60_000;
// With no window open and nothing to start, how long a long job waits before it ends.
// Counted again from zero after every claim step.
export const PIPELINE_LONG_IDLE_MS=15*60_000;
// How often an idle long job looks again. Slower than a rescan beside open windows: the
// job token's request limit is per repository and hour.
export const PIPELINE_IDLE_POLL_MS=120_000;
// How often a long job asks whether it should end early (`endEarly`).
export const PIPELINE_END_CHECK_MS=5*60_000;
// A claim that was skipped (no wallet submission yet, a draft pull request) is looked at
// again this often while the skip is young, and every skip once in PIPELINE_SKIP_FULL_MS,
// which is how often a short job's successor looked. Looking costs requests per claim, so
// old skips are not asked about every few minutes.
export const PIPELINE_SKIP_REFRESH_MS=5*60_000;
export const PIPELINE_SKIP_YOUNG_MS=15*60_000;
export const PIPELINE_SKIP_FULL_MS=60*60_000;
// A merge pass that left its claim provisional is tried again after this long, at most
// PIPELINE_MERGE_PASSES times in one job. A short job leaves the retry to the next job.
export const PIPELINE_MERGE_RETRY_MS=10*60_000;
export const PIPELINE_MERGE_PASSES=3;
// The account reconciliation that ends every job also runs this often inside a long one.
export const PIPELINE_RECONCILE_MS=60*60_000;
// A single call of a long job (a claim step, a scan, a read) may run this long; then the
// process ends as a failure, so a hang frees the lock as soon as the short job's timeout did.
export const PIPELINE_STEP_LIMIT_MS=60*60_000;
const LONG_RUN_MS_PER_CLAIM=5*60_000;
export const pipelineLongRun=budgetMs=>Number.isFinite(budgetMs)&&budgetMs>=PIPELINE_LONG_RUN_MIN_BUDGET_MS;
/** Claims one job may start: 12, or one per five minutes of a long job's budget. */
export const pipelineMaxClaims=budgetMs=>pipelineLongRun(budgetMs)?Math.max(PIPELINE_MAX_CLAIMS,Math.ceil(budgetMs/LONG_RUN_MS_PER_CLAIM)):PIPELINE_MAX_CLAIMS;
const MAX_HOLDS_PER_SCAN=6;
// In a long foreground pass, use the same listing for at most three
// groups of known conflicts instead of sleeping a minute between groups.
const LONG_CONFLICT_LIMIT=3*MAX_HOLDS_PER_SCAN;
// How many claims one pass leaves waiting on pre-verification before it stops scanning.
const MAX_PREVERIFY_WAITING=8;

const idList=value=>(Array.isArray(value)?value:[]).map(item=>typeof item==='string'?item:item?.id).filter(id=>typeof id==='string'&&id);

/**
 * What two claims must not share while both are registered and unmerged. Each key
 * mirrors a contract or merge rule that would turn a valid claim into a failure:
 * one active contribution per GitHub account, one live rung per ratchet, settled
 * dependencies only, and one submission slug per merge.
 */
export function pipelineClaimKeys({id,claim,evidence,authorId}){
 let paths=[];
 try{paths=submissionSlugCandidatePaths(claim?.submission_path);}catch{}
 if(typeof evidence?.artifact_path==='string'&&evidence.artifact_path)paths.push(evidence.artifact_path);
 const author=positiveId(Number(authorId??evidence?.github_author_id))?Number(authorId??evidence?.github_author_id):null;
 const hash=value=>typeof value==='string'&&value?value:null;
 return {id,author,...(typeof claim?.wallet==='string'?{wallet:claim.wallet.toLowerCase()}:{}),
  ...(positiveId(claim?.pr)?{pr:claim.pr}:{}),ratchet:typeof evidence?.ratchet?.id==='string'?evidence.ratchet.id:null,
  dependencies:idList(evidence?.submission?.dependencies??evidence?.dependencies),paths,
  // The contract fences a statement or bundle while any claim on it is unresolved.
  content:[hash(evidence?.statement_hash),hash(evidence?.bundle_hash)].filter(Boolean),
  // Without verified evidence the ratchet and dependencies are unknown: never overlap such a claim.
  known:Boolean(evidence)&&author!==null&&paths.length>0};
}

/**
 * Why `candidate` cannot be started while the claims in `ahead` are unresolved, or null.
 * `ahead` holds the in-flight claims and the earlier claims this scan is holding back:
 * a claim never passes an earlier one it conflicts with, so conflicting claims keep queue order.
 */
export function pipelineConflict(candidate,ahead,{reserveWallet=true}={}){
 for(const other of ahead){
  if(!candidate?.known||!other?.known)return 'its evidence or an earlier claim\'s evidence is not known yet';
  if(candidate.id===other.id)return 'same claim as '+other.id;
  if(candidate.pr&&candidate.pr===other.pr)return 'same pull request as '+other.id;
  if(reserveWallet&&candidate.wallet&&candidate.wallet===other.wallet)return 'same wallet as '+other.id;
  if(candidate.content?.some(key=>other.content?.includes(key)))return `same statement or bundle as ${other.id}`;
  if(candidate.author===other.author)return `same GitHub author as ${other.id}`;
  if(candidate.ratchet!==null&&candidate.ratchet===other.ratchet)return `same ratchet as ${other.id}`;
  if(candidate.dependencies.includes(other.id)||other.dependencies.includes(candidate.id))return `depends on ${other.id}`;
  if(candidate.paths.some(a=>other.paths.some(b=>pathsCollide(a,b))))return `same submission or artifact path as ${other.id}`;
 }
 return null;
}

/**
 * Conflict keys of a claim that has not started: its saved attestation, else its signed
 * pre-verification. `rejected` marks a claim whose only result is the verifier's signed
 * rejection: the worker refuses it before anything is registered, so it opens no window.
 */
export async function pipelineCandidateKeys({github,problem,selected,readEvidence,selectedAuthors,drainCache,now=Date.now,fetchPreverify=fetchVerifiedPreverifyArtifact}){
 let saved;
 if(drainCache?.reports?.has(selected.id)){
  const cached=drainCache.reports.get(selected.id);
  saved=cached&&typeof cached==='object'&&Object.hasOwn(cached,'data')?cached.data:cached;
 }else if(drainCache?.missingReports?.has(selected.id)){
  saved=null;
 }else{
  saved=await readEvidence(`reports/${selected.id}.json`);
  if(saved===null)drainCache?.missingReports?.set?.(selected.id,now());
  else if(saved)drainCache?.reports?.set?.(selected.id,{data:saved,at:now()});
 }
 let evidence=saved?.attestation?.evidence,authorId=evidence?.github_author_id,rejected=false;
 if(!evidence){
  const cachedPr=drainCache?.prMap?.get(selected.claim.pr);
  const prObj=cachedPr?.pr??cachedPr;
  authorId=selectedAuthors?.get(selected)??prObj?.user?.id??(await github.pr(selected.claim.pr))?.user?.id;
  const cached=await fetchPreverify({github,problem,candidate:selected,authorId,...(saved?{since:null}:{})});
  if(cached?.ok===true)evidence=cached.attestation?.evidence;
  // Only for a claim with nothing saved: a saved report has its own journal to resume.
  else if(cached?.ok===false&&!saved)rejected=true;
 }
 const parallelProof=!saved&&evidence&&['formal','ratchet'].includes(evidence.evidence_kind)&&
  selected.claim.policy===problem.policyHash&&positiveId(authorId)&&authorId===evidence.github_author_id;
 return {...pipelineClaimKeys({id:selected.id,claim:selected.claim,evidence,authorId}),savedStatus:saved?.status,rejected,
  ...(parallelProof?{proof:digest(evidence)}:{})};
}

function inFlightClaim(entry,report,deployment){
 const deadline=Number(report?.record?.deadline);
 const bound=report?.id===entry.id&&report.commentId===entry.commentId&&report.contract===deployment.contract&&
  report.chainId===deployment.chainId&&report.repository===deployment.repository;
 const creditDueAt=bound?openCreditDueAt(report):undefined;
 const window=bound&&report.status==='provisional'&&Number.isSafeInteger(deadline)&&deadline>0;
 // An unreadable in-flight report is due at once (its own pass reports the problem) and overlaps nothing.
 return {id:entry.id,pr:report?.claim?.claim?.pr??entry.pr,commentId:entry.commentId,creditPending:creditDueAt!==undefined,
  creditFinalityDeferred:creditDueAt!==undefined&&Boolean(report.transactions.merge.finalityDeferredAt),
  dueAt:creditDueAt??(window?deadline*1000+WINDOW_MARGIN_MS:0),
  keys:creditDueAt!==undefined||window?pipelineClaimKeys({id:entry.id,claim:report.claim?.claim,evidence:report.attestation?.evidence}):{id:entry.id,known:false}};
}

// One line per claim step: how many GitHub requests it made and what the job token has left
// of its hourly limit, as the last response reported it.
export function githubUsageLine({kind,item,before,after,now,studioBefore,studioAfter}){
 const made=after.requests-before.requests;
 const left=Number.isFinite(after.remaining)?`; ${after.remaining}${Number.isFinite(after.limit)?` of ${after.limit}`:''} left in the token's limit`+
  (Number.isFinite(after.reset)?`, reset in ${Math.max(0,Math.ceil((after.reset*1000-now)/60_000))}m`:''):'';
 const studio=studioBefore&&studioAfter
  ? `; Studio RPC requests: ${studioAfter.reader-studioBefore.reader} paced reader, ${studioAfter.signer-studioBefore.signer} signer; `+
    `${studioAfter.requests-studioBefore.requests} paced call(s) waited ${studioAfter.waitMs-studioBefore.waitMs} ms total, ${studioAfter.rateLimitRetries-studioBefore.rateLimitRetries} pacer rate-limit retries (-32029)`
  : '';
 return `Pipeline: ${kind} step for claim ${item.commentId} made ${made} GitHub request(s)${left}${studio}.`;
}

export async function drainOpenClaimPipeline({
 github,
 studioUsage,
 problem,
 readEvidence,
 intake,
 primaryCommentId,
 initialExcludeCommentIds=[],
 persistedSkips,
 maxClaims,
 maxDepth,
 jobStartMs,
 budgetMs,
 rescanMs=PIPELINE_RESCAN_MS,
 now=Date.now,
 wait=sleep,
 env=process.env,
 selectClaim=selectOpenClaim,
 planBuild=selectedBuildPlan,
 claimKeys=pipelineCandidateKeys,
 preverifyPending=async()=>false,
 // Cheap poll of a held claim: true while it should stay held. Default: judge it again on every scan.
 awaitingPreverify=async()=>false,
 preverifyIdleMs=PIPELINE_PREVERIFY_IDLE_MS,
 // Long jobs only.
 // `sweepCanTake(selected)`, for a claim that needs Docker: true when the pre-verification
 // sweep can still take it, 'running' when a sweep has taken it and that run is going.
 // `endEarly()`: a reason (a string) once the job should start nothing more and end, such
 // as 'config-changed'. `reconcile()`: the account reconciliation that ends every job.
 longRun,
 idleMs=PIPELINE_LONG_IDLE_MS,
 idlePollMs=PIPELINE_IDLE_POLL_MS,
 endCheckMs=PIPELINE_END_CHECK_MS,
 skipRefreshMs=PIPELINE_SKIP_REFRESH_MS,
 skipYoungMs=PIPELINE_SKIP_YOUNG_MS,
 skipFullMs=PIPELINE_SKIP_FULL_MS,
 mergeRetryMs=PIPELINE_MERGE_RETRY_MS,
 reconcileEveryMs=PIPELINE_RECONCILE_MS,
 sweepCanTake=async()=>false,
 endEarly=async()=>null,
 reconcile,
 readAhead=false,readAheadReads,readAheadLimitMs=PIPELINE_STEP_LIMIT_MS,
 strictBranch,
 executeClaim,
 log=console,
}){
 if(typeof executeClaim!=='function')throw Error('Batch claim executor callback required');
 const d=problem.deployment;
 const continuous=readAhead&&String(env.OPEN_WORKER_READ_AHEAD??'').trim().toLowerCase()==='continuous';
 if(d.protocolVersion!==6)throw Error('The rolling pipeline requires a ResearchV6 deployment');
 const windowMs=(Number.isSafeInteger(d.windowSeconds)&&d.windowSeconds>0?d.windowSeconds:300)*1000;
 const requested=pipelineConcurrency(env);
 maxDepth??=requested>1?PIPELINE_SETTLEMENT_LIMIT:PIPELINE_MAX_DEPTH;
 // On a branch that requires up-to-date pull requests every merge invalidates the other
 // open claims, so overlapping windows would expire valid claims after a paid review.
 if(maxDepth>1&&await (strictBranch??(()=>requiresUpToDateBranch(github,d.branch)))()){
  maxDepth=1;
  log.log('Pipeline: this branch requires up-to-date pull requests; one window at a time.');
 }
 const capacity=Math.min(requested,maxDepth);
 const writer=capacity>1?createPipelineWriter():null;
 if(writer){
  log.log(`Pipeline: up to ${capacity} independent starts on one contract. Serialized signing and evidence writes.`);
  log.log(`Pipeline: reserving up to ${maxDepth} settlements independently of active starts.`);
 }
 const reserveFor=slots=>windowMs+PIPELINE_START_ALLOWANCE_MS+slots*PIPELINE_MERGE_ALLOWANCE_MS;
 let startReserveMs=reserveFor(maxDepth);
 const effectiveBudgetMs=budgetMs??defaultJobBudgetMs(problem,env);
 const envStart=Number(env.OPEN_WORKER_JOB_START_MS);
 const startMs=Number.isFinite(jobStartMs)?jobStartMs:(Number.isFinite(envStart)&&envStart>0?envStart:now());
 const remaining=()=>effectiveBudgetMs-Math.max(0,now()-startMs);
 const long=longRun??pipelineLongRun(effectiveBudgetMs);
 const reserveUntil=(depth,extra=START_RESERVE+SETTLEMENT_RESERVE)=>githubReserveUntil(github?.coreQuota?.(),depth,now(),{extra});
 const scanReserveUntil=depth=>githubReserveUntil(github?.coreQuota?.(),depth,now(),{extra:SCAN_RESERVE});
 const startReserveUntil=depth=>githubReserveUntil(github?.coreQuota?.(),depth,now(),{extra:START_RESERVE});
 maxClaims??=pipelineMaxClaims(effectiveBudgetMs)*capacity;
 if(long)log.log(`Pipeline: long job, ${Math.round(effectiveBudgetMs/60_000)}m budget, up to ${maxClaims} claims; it waits up to ${Math.round(idleMs/60_000)}m for work before it ends.`);

 // Comment ids this pass will never start again as a new claim.
 const started=new Set();
 const primaryId=Number(primaryCommentId);
 const hasPrimary=/^[1-9][0-9]*$/.test(String(primaryCommentId??''))&&positiveId(primaryId);
 if(hasPrimary)started.add(primaryId);
 for(const extra of initialExcludeCommentIds)if(positiveId(Number(extra)))started.add(Number(extra));
 let startedCount=hasPrimary?1:0;

 const outcomes=[],batchIntake=intakeRunCache(intake);
 // held: comment id -> conflict keys of a claim this scan is holding back.
 // permanentSkips & mutableSkips may be hoisted across restarts by the CLI entrypoint.
 const permanentSkips=persistedSkips?.permanentSkips instanceof Set?persistedSkips.permanentSkips:new Set();
 const mutableSkips=persistedSkips?.mutableSkips instanceof Map?persistedSkips.mutableSkips:new Map();
 const skipCommentIds=new Set(),skipResumableIds=new Set(),held=new Map();
 const drainCache=createDrainCache();
 const commentRowsCache=new Map();
 // Merge passes by window: how many this job made and when the last one began.
 const mergePasses=new Map(),reports=new Map();
 // Claims started beside open windows only because their signed result is a rejection.
 const rejectedStarts=new Set();
 // Keep an active reservation through the final save, including the
 // interval before its provisional report is visible in the index.
 const running=new Map();
 let fatalStart;
 let busy=false,starting=true,halted=false,stopReason,lastScanAt=-Infinity,scannedFlight='';
 let memo,dockerBlocker,rejectionPrefix,fullHints;
 const beforeDocker=keys=>!dockerBlocker||signedBefore(keys,dockerBlocker);
 const dropMemo=()=>{memo?.drop();memo=undefined;};
 const waitingOnPreverify=()=>[...held.values()].filter(keys=>keys.preverifyPending).length;
 let preverifyIdledMs=0,idledMs=0,lastEndCheckAt=-Infinity,skipsSince=now(),allSkipsSince=now(),lastReconcileAt=now();
 // When each skip was first met at a refresh; a skip stays young for skipYoungMs after that.
 const skipMetAt=new Map();
 function refreshSkips(){
  const currentNow=now();
  const all=currentNow-allSkipsSince>=skipFullMs;
  // Never clear permanentSkips. Only expire mutableSkips entries whose retryAt <= now.
  for(const [id,entry] of [...mutableSkips]){
   const retryAt=typeof entry==='number'?entry:entry?.retryAt;
   if(!Number.isFinite(retryAt)||retryAt<=currentNow){
    mutableSkips.delete(id);
    if(!permanentSkips.has(id))skipCommentIds.delete(id);
   }
  }
  for(const [kind,ids] of [['comment',skipCommentIds],['resumable',skipResumableIds]])for(const id of [...ids]){
   if(kind==='comment'&&(permanentSkips.has(id)||mutableSkips.has(id)))continue;
   const key=`${kind}:${id}`;
   if(!skipMetAt.has(key))skipMetAt.set(key,currentNow);
   if(all||currentNow-skipMetAt.get(key)<skipYoungMs)ids.delete(id);
  }
  skipsSince=currentNow;
  if(all)allSkipsSince=currentNow;
  // A claim that is asked about again must not get the cached answer that skipped it.
  batchIntake?.forgetMissing?.();
 }
 // Eligibility alone buys one rescan. Keep its deadline across changes to the
 // flight, a later run ending, or a signed rejection starting another scan.
 const sweepDeadlines=new Map();
 const awaitingSweep=()=>[...held.values()].filter(keys=>keys.awaitingSweep&&beforeDocker(keys));
 const nextSweepCheck=()=>Math.min(...awaitingSweep().map(keys=>sweepDeadlines.get(keys.commentId)));
 // A later verification cannot unblock an earlier unclaimed Docker head.
 const runGoing=()=>[...held.values()].find(keys=>keys.preverifyPending&&!keys.awaitingSweep&&!keys.behindHead&&beforeDocker(keys)&&
  awaitingSweep().every(head=>signedBefore(keys,head)));
 const sweepWaitLogged=new Set();
 // The long job's probes are advisory: one that fails, in any way, answers no.
 // 'open': the sweep can still take the claim. 'running': it has, and that run is going.
 const endReason=async()=>{try{const reason=await endEarly();return typeof reason==='string'&&reason?reason:null;}catch{return null;}};
 const scanReads={github,readEvidence,intake:batchIntake,selectClaim,planBuild,claimKeys,preverifyPending,awaitingPreverify,sweepCanTake,drainCache};
 const scanState={held,started,skipCommentIds,skipResumableIds,permanentSkips,mutableSkips,rejectedStarts,sweepWaitLogged,log,
  stop(reason){starting=false;stopReason=reason;dropMemo();},holdsChanged:dropMemo};

 // One foreground operation owns settlement and recovery. Independently
 // verified starts share only the broadcast and evidence writers.
 async function step(kind,item,call){
  const background=Boolean(call.parallelStart);
  if(!background&&busy)throw Object.assign(Error('Pipeline claim steps must not overlap'),{fatal:true});
  if(!background)busy=true;
  const used=github?.usage?.();
  const studioBefore=studioUsage?.();
  const scope=kind==='merge'?'step:merge':'step:start';
  try{
   const result=await inScope(github,scope,()=>executeClaim(writer?{...call,writer}:call));
   if(call.isolatedRejection&&(result?.id!==item.id||result?.commentId!==item.commentId||result.status!=='invalid'))
    throw Error('Unconfirmed isolated rejection');
   outcomes.push({commentId:item.commentId,id:item.id,kind,status:result?.deferred?'deferred':result?.windowDeferred===true?'window-open':result?.status==='credit-pending'?'credit-pending':'completed'});
   if(result?.status==='credit-pending'){
    // The flight has the same ids but the merge has opened a short new wait.
    reports.delete(item.id);
    lastScanAt=-Infinity;
   }
   return result;
  }catch(error){
   dropMemo();
   // Let the lock holder recover from a reset instead of reporting a
   // successful batch when the journal could not be saved.
   if((background&&temporaryResearchFailure(error))||(long&&error?.code==='GITHUB_RATE_LIMIT'))throw error;
   if(isFatalBatchError(error))throw error;
   if(error instanceof EvidenceChangedElsewhere){
    outcomes.push({commentId:item.commentId,id:item.id,kind,status:'deferred'});
    return;
   }
   const message=safeError(error);
   if(temporaryResearchFailure(error)){
    halted=true;stopReason='temporary-failure';
    log.warn(`Stopping pipeline after temporary service failure on claim ${item.commentId} (${item.id}): ${message}`);
    outcomes.push({commentId:item.commentId,id:item.id,kind,status:'temporary-error',error:message});
   }else{
    log.warn(`Pipeline claim ${item.commentId} (${item.id}) finished with claim failure: ${message}`);
    outcomes.push({commentId:item.commentId,id:item.id,kind,status:'claim-error',error:message});
   }
  }finally{
   drainCache.missingReports.delete(item.id);
   drainCache.reports.delete(item.id);
   drainCache.branchHead=null;
   commentRowsCache.clear();
   if(kind==='merge'){
    drainCache.upToDate=null;
    drainCache.prMap.clear();
   }
   if(!background)busy=false;
   const usage=github?.usage?.();
   if(used&&usage)log.log(githubUsageLine({kind,item,before:used,after:usage,now:now(),studioBefore,studioAfter:studioUsage?.()}));
  }
 }

 function launch(selected,keys,call){
  const {id,commentId,createdAt}=selected;
  drainCache.missingReports.delete(id);
  drainCache.reports.delete(id);
  const parallelStart={id,commentId,createdAt,author:keys.author,wallet:keys.wallet,proof:keys.proof};
  const job={id,commentId,keys,pr:selected.claim.pr,active:true};
  running.set(id,job);
  log.log(`Pipeline: ${running.size}/${capacity} independent starts reserved. Starting ${id}.`);
  // Save any exception immediately, then join every task before releasing
  // the executor lock. An uncertain journal is recovered by the next run.
  job.done=step('start',selected,{...call,parallelStart}).then(result=>{
   if(result?.id===id&&result.commentId===commentId&&result.status==='registration-rejected'&&!writer.stopped){
    job.rejection={selected,result};
    return;
   }
   if(result?.id!==id||result?.commentId!==commentId||result?.windowDeferred!==true){
    starting=false;
    if(!halted)stopReason='concurrent-recovery';
   }else{
    job.window=true;
    if(Number.isSafeInteger(result.deadline)&&result.deadline>0)job.windowDueAt=result.deadline*1000+WINDOW_MARGIN_MS;
   }
  }).catch(error=>{
   fatalStart??=error;
   writer.stop();
   halted=true;
  }).finally(()=>{job.finished=true;});
 }
 // The index was read after this task finished. Require exactly the entry
 // that the confirmed report produced, including its timestamp and run.
 async function publishedRejection({selected,result},index){
  const {id,commentId,claim}=selected;
  if(!Array.isArray(index?.entries)||index.mode!=='live-github-studio'||!openIndexScope(index.deployment,d)||
     index.deployment.protocolVersion!==d.protocolVersion||index.deployment.branch!==d.branch)return false;
  const entries=index.entries.filter(e=>e.id===id&&openIndexScope(e,d));
  if(entries.length!==1||entries[0].needsResume!==false||entries[0].status!=='rejected')return false;
  const report=await readEvidence(`reports/${id}.json`);
  if(!exactOpenReport(selected,report,d)||report.status!=='rejected'||!report.completedAt||
     report.registrationRejection?.hash!==result.hash||report.transactions?.register?.hash!==result.hash||
     !confirmedDuplicateRegistration(result,writer,report))return false;
  return digest(entries[0])===digest(publishedOpenIndexEntry({report,problem,claim,id,commentId,env}));
 }
 async function waitForProgress(pending){
  // A new provisional review or a due settlement is enough to wake us.
  const delay=Math.min(...pending.map(item=>item.dueAt))-now();
  if(delay<=0)return;
  const jobs=Array.from(running.values(),job=>job.done);
  let timer;
  if(Number.isFinite(delay))jobs.push(new Promise(resolve=>{timer=setTimeout(resolve,Math.min(delay,60000));}));
  try{await Promise.race(jobs);}finally{clearTimeout(timer);}
 }

 // In-flight claims come from the evidence index on every turn, never from memory, so a
 // pass that starts after a crash or a timeout resumes them exactly like its own.
 async function readFlight(){
  return inScope(github,'drain:flight',async()=>{
   const index=await readEvidence('index.json');
   if(index&&!Array.isArray(index.entries))throw Error('Malformed evidence index');
   const flight=[];
   let resuming=false;
   for(const entry of index?.entries||[]){
    // A previous run can die between saving a registration intent and
    // writing a provisional review. Recover such journals on the ordinary
    // path. Old verification-only rows with no intent are harmless.
    if(writer&&openIndexScope(entry,d)&&!running.has(entry.id)&&entry.needsResume===true){
     if(['registration-pending','submitted','challenged'].includes(entry.status))resuming=true;
     if(entry.status==='verifying'){
      let cached=reports.get(entry.id);
      if(!cached||cached.updatedAt!==entry.updatedAt||!Object.hasOwn(cached,'registered')){
       const report=await readEvidence(`reports/${entry.id}.json`);
       drainCache.missingReports.delete(entry.id);
       if(report)drainCache.reports.set(entry.id,{data:report,at:now()});
       cached={updatedAt:entry.updatedAt,registered:!report||Boolean(report.transactions?.register)};
       reports.set(entry.id,cached);
      }
      if(cached.registered)resuming=true;
     }
    }
    if(!openIndexScope(entry,d)||(entry.status!=='provisional'&&!(entry.status==='approved'&&Number.isFinite(entry.creditDueAt)))||entry.needsResume!==true||
     !positiveId(entry.commentId)||typeof entry.id!=='string')continue;
    let cached=reports.get(entry.id);
    if(!cached||cached.updatedAt!==entry.updatedAt||!Object.hasOwn(cached,'claim')){
     const report=await readEvidence(`reports/${entry.id}.json`);
     drainCache.missingReports.delete(entry.id);
     if(report)drainCache.reports.set(entry.id,{data:report,at:now()});
     // A report save can land before its index update. A deferred registration has no merge pass.
     const stopped=report?.id===entry.id&&report.commentId===entry.commentId&&(report.registrationPendingSince||report.operatorStop);
     cached={updatedAt:entry.updatedAt,claim:stopped?null:inFlightClaim(entry,report,d)};
     reports.set(entry.id,cached);
    }
    if(cached.claim)flight.push(cached.claim);
   }
   return {flight,index,resuming};
  });
 }

 // Shared 60s-TTL comment-row lookup for non-inline PRs across nextStartable & nextRejection.
 function sharedCommentsReader(listComments,speculative=false,probeBudget,stopProbe){
  const cache=speculative?new Map():commentRowsCache;
  return async(gh,item,pages,extra=false)=>{
   if(extra)probeBudget?.();
   if(Array.isArray(item?._inlineComments))return item._inlineComments;
   const key=positiveId(item?.number)?item.number:item;
   const cached=cache.get(key);
   if(cached&&now()-cached.at<COMMENT_ROWS_TTL_MS)return cached.rows;
   if(cached)cache.delete(key);
   if(extra&&stopProbe)throw stopProbe;
   const rows=await (listComments??pullRequestComments)(gh,item,pages);
   if(Array.isArray(rows)){
    if(cache.size>=64)cache.delete(cache.keys().next().value);
    cache.set(key,{rows,at:now()});
   }
   return rows;
  };
 }

 // Next FIFO claim that can start now. A claim that conflicts with an in-flight one is
 // held until the flight changes. A later claim may pass it only if it conflicts with
 // neither the flight nor any held claim, so claims that compete keep their queue order.
 // Queue scans start by PR age, which can surface a newer signature needing Docker
 // ahead of an older ready signature. A bounded look behind it preserves signed order.
 async function nextStartable(flight,state,reads,speculative=false,checkBudget,deadline=Infinity){
  const {held,started,skipCommentIds,skipResumableIds,permanentSkips:statePermanentSkips,mutableSkips:stateMutableSkips,rejectedStarts,sweepWaitLogged,log}=state;
  const {github,readEvidence,intake,selectClaim,planBuild,claimKeys,preverifyPending,awaitingPreverify,sweepCanTake,listComments,index:indexSnapshot}=reads;
  const scanDrainCache=reads.drainCache??(speculative?createDrainCache():drainCache);
  const turnExcludedCommentIds=new Set();
  if(scanReserveUntil(flight.length))return null;
  // Fetch the queue listing once per bounded scan, including on a read-ahead
  // miss. Keep live PR and result checks per candidate. Only isolated
  // rejections may reuse this discovery.
  let listing;
  const listPulls=(gh,branch,pages,opts)=>{
   if(speculative&&reads.hints)return reads.hints;
   if(pages<=MAX_OPEN_PR_PAGES)return listing??=(reads.listPulls??listOpenPullRequests)(gh,branch,pages,opts);
   // Larger queues opt in. Each selection gets its own iterator over the
   // listing. Read-ahead can share validated page reads, never a cursor.
   return listing??=lazyOpenPullRequests(gh,branch,pages,{...opts,log,readPage:reads.readPage});
  };
  const sweepState=async selected=>{
   checkBudget?.();
   try{const answer=await sweepCanTake(selected,readEvidence,indexSnapshot);return answer===true?'open':answer==='running'?'running':null;}catch{return null;}
  };
  const stillHeld=async keys=>keys.awaitingSweep?now()<sweepDeadlines.get(keys.commentId)&&await sweepState(keys.candidate)==='open'&&await preverifyPending(keys.candidate)!==true:
   keys.sweepRun?await sweepState(keys.candidate)==='running':awaitingPreverify(keys.candidate);
  const preverifyHolds=()=>[...held.values()].filter(keys=>keys.preverifyPending||keys.behindPreverify);
  const flightKeys=flight.map(item=>item.keys);
  // Holds that depend on a pre-verification run stay while every such run is still going.
  // Once one resolves they are all judged again; new comments are later-signed and wait anyway.
  let resolved=false;
  for(const keys of held.values()){
   checkBudget?.();
   if(scanReserveUntil(flight.length))return null;
   if(keys.preverifyPending&&!keys.behindHead&&!await stillHeld(keys)){resolved=true;break;}
  }
  if(resolved){
   state.holdsChanged();
   for(const [commentId,keys] of held)if(keys.preverifyPending||keys.behindPreverify)held.delete(commentId);
  }
  let needsDocker;
  const skippedDocker=new Set(),selectedAuthors=new WeakMap();
  const extend=long&&!speculative&&flightKeys.length&&flightKeys.every(key=>key?.known);
  const limit=extend?LONG_CONFLICT_LIMIT:MAX_HOLDS_PER_SCAN;
  // Keep the keys of already-attempted windows, but only actionable
  // settlements take time from this pass. Spend at most one rescan interval.
  let stopAt=deadline-PIPELINE_MERGE_ALLOWANCE_MS;
  const atReserve=()=>halted||!starting||writer?.stopped||now()>=stopAt||
   remaining()<=startReserveMs||reserveUntil(flight.length)||
   [...running.values()].some(job=>job.finished);
  const stopProbe=Error('Conflict probe reached its reserve');
  const stopBudget=Error('Scan reached GitHub budget reserve');
  const scanBudget=()=>{checkBudget?.();if(scanReserveUntil(flight.length))throw stopBudget;};
  const probeBudget=()=>{checkBudget?.();if(atReserve())throw stopProbe;};
  const comments=sharedCommentsReader(listComments,speculative,probeBudget,stopProbe);
  const existingComments=(gh,item,pages)=>comments(gh,item,pages,true);
  // Docker barriers are local to this scan, so fresh evidence can clear them on the next one.
  for(let conflictHolds=0;conflictHolds<limit&&preverifyHolds().length+skippedDocker.size<MAX_PREVERIFY_WAITING;){
   checkBudget?.();
   if(scanReserveUntil(flight.length))break;
   const extra=conflictHolds>=MAX_HOLDS_PER_SCAN;
   if(conflictHolds===MAX_HOLDS_PER_SCAN)stopAt=Math.min(stopAt,now()+PIPELINE_RESCAN_MS);
   if(extra&&(atReserve()||skippedDocker.size||[...held.values()].some(k=>!k.known||k.savedStatus||k.behindPreverify)))break;
   let selected;
   try{
    selected=await selectClaim({github,problem,eventName:'schedule',event:{},readEvidence,intake,listPulls,listComments:extra?existingComments:comments,selectedAuthors,
     excludeCommentIds:new Set([...started,...flight.map(item=>item.commentId),...held.keys(),...skippedDocker,...turnExcludedCommentIds]),
     skipCommentIds,skipResumableIds,permanentSkips:statePermanentSkips,mutableSkips:stateMutableSkips,turnExcludedCommentIds,drainCache:scanDrainCache,
     checkBudget:extra?probeBudget:scanBudget});
   }catch(error){if(error===stopProbe||error===stopBudget)break;throw error;}
   checkBudget?.();
   if(scanReserveUntil(flight.length))break;
   if(extra&&atReserve())break;
   if(!selected||skippedDocker.has(selected.commentId))break;
   if(!positiveId(selected.commentId)||started.has(selected.commentId)){
    state.stop('already-processed');
    log.log(`Pipeline stops starting claims: comment ${selected.commentId} was already attempted in this pass.`);
    return null;
   }
   const behindDocker=needsDocker&&!signedBefore(selected,needsDocker);
   // Only the foreground needs the run list. Read it before the plan so a
   // run ending in between has already uploaded its result.
   const running=!speculative&&await preverifyPending(selected);
   checkBudget?.();
   if(scanReserveUntil(flight.length))break;
   if(extra&&atReserve())break;
   const plan=await planBuild({github,problem,selected,readEvidence,isolatedRejections:true,selectedAuthors,drainCache:scanDrainCache});
   checkBudget?.();
   if(scanReserveUntil(flight.length))break;
   if(extra&&atReserve())break;
   if(needsDockerPlan(plan)){
    // A real pre-verification hold drops the memo. Leave the live sweep
    // probe and the look behind this barrier to the foreground scan.
    if(speculative)return null;
    if(behindDocker){skippedDocker.add(selected.commentId);continue;}
    // Its Lean check is already running outside the lock: leave it and keep going.
    if(running===true){
     state.holdsChanged();
     held.set(selected.commentId,{id:selected.id,commentId:selected.commentId,createdAt:selected.createdAt,candidate:selected,preverifyPending:true});
     log.log(`Pipeline skips claim ${selected.commentId} (${selected.id}): its pre-verification is still running.`);
     continue;
    }
    // A long job waits at such a claim while the sweep can still pre-verify it outside the
    // lock. It is held like a claim whose run is going, so no later-signed claim passes it.
    // Behind an earlier-signed claim that is waited for it could not start anyway, so it
    // waits too and is judged when that claim is done; the sweep is asked about the head only.
    // A sweep that has just taken it is a run that is going, whatever the run list said.
    const behind=long&&[...held.values()].some(item=>item.preverifyPending&&!signedBefore(selected,item));
    let sweep=behind?null:long?await sweepState(selected):null;
    if(extra&&atReserve())break;
    if(sweep==='open'){
     if(!sweepDeadlines.has(selected.commentId))sweepDeadlines.set(selected.commentId,now()+PIPELINE_RESCAN_MS);
     if(now()>=sweepDeadlines.get(selected.commentId))sweep=null;
    }
    if(behind||sweep){
     if(sweep&&!sweepWaitLogged.has(`${sweep}:${selected.commentId}`)){
      sweepWaitLogged.add(`${sweep}:${selected.commentId}`);
      log.log(sweep==='open'
       ?`Pipeline waits at claim ${selected.commentId} (${selected.id}): eligible for a sweep, no active verification seen. Rechecking within ${PIPELINE_RESCAN_MS}ms.`
       :`Pipeline waits at claim ${selected.commentId} (${selected.id}): the sweep is pre-verifying it now.`);
     }
     state.holdsChanged();
     held.set(selected.commentId,{id:selected.id,commentId:selected.commentId,createdAt:selected.createdAt,candidate:selected,preverifyPending:true,
      ...(behind?{behindHead:true}:sweep==='open'?{awaitingSweep:true}:{sweepRun:true})});
     continue;
    }
    if(!long)return {needsDocker:selected};
    needsDocker=selected;
    skippedDocker.add(selected.commentId);
    continue;
   }
   // A release-only claim is one action that frees a slot: it opens no window and competes for nothing.
   if(releaseOnlyClaim(selected))return {selected};
   if(listing&&plan?.isolatedRejection===true&&!selected.retryHash&&!selected.recoveryOnly)
    return {selected,discovery:{listing,count:1,until:now()+PIPELINE_RESCAN_MS}};
   // A claim never passes an earlier-signed claim whose pre-verification is still running.
   const ahead=[...held.values()].find(item=>item.preverifyPending&&!signedBefore(selected,item));
   if(!writer&&!flight.length&&!ahead&&!behindDocker)return {selected};
   const keys=await claimKeys({github,problem,selected,readEvidence,selectedAuthors,drainCache:scanDrainCache});
   checkBudget?.();
   if(scanReserveUntil(flight.length))break;
   if(extra&&atReserve())break;
   if(!flight.length&&!ahead&&!behindDocker&&keys.savedStatus==='credited')return {selected};
   // The verifier already signed a rejection for this claim. Refusing it is one short
   // step that registers nothing, so it waits for no window and holds back no later claim.
   if(keys.rejected===true){
    log.log(`Pipeline starts claim ${selected.commentId} (${selected.id}) beside open windows: its pre-verification is a signed rejection, so it opens no window.`);
    rejectedStarts.add(selected.commentId);
    return {selected};
   }
   if(behindDocker){skippedDocker.add(selected.commentId);continue;}
   if(ahead){
    state.holdsChanged();
    held.set(selected.commentId,{...keys,behindPreverify:true});
    log.log(`Pipeline holds claim ${selected.commentId} (${selected.id}) behind claim ${ahead.commentId}: ${ahead.awaitingSweep?'awaiting sweep pickup':'pre-verification pending'}.`);
    continue;
   }
   // A merged claim whose impact window is still open would be slept on; leave it for an idle pass.
   const reason=keys.savedStatus==='credited'?'its impact window is settled by an idle pass':
    pipelineConflict(keys,[...flightKeys,...[...held.values()].filter(item=>!item.preverifyPending)],{reserveWallet:Boolean(writer)});
   if(!reason)return {selected,keys,listing};
   conflictHolds++;
   held.set(selected.commentId,{...keys,commentId:selected.commentId,createdAt:selected.createdAt});
   log.log(`Pipeline holds claim ${selected.commentId} (${selected.id}) while windows are open: ${reason}.`);
  }
  return needsDocker?{needsDocker}:null;
 }

 // The listing contains untrusted hints (including inline comments). Share
 // ruled-out skip sets and 60s comment-row cache with nextStartable.
 // Stop at the first possible pass or recovery.
 async function nextRejection(flight,prefix,checkBudget,readEvidence){
  if(scanReserveUntil(flight.length))return;
  const selectedAuthors=new WeakMap();
  const turnExcludedCommentIds=new Set();
  const comments=sharedCommentsReader(undefined,false);
  const selected=await selectClaim({github,problem,eventName:'schedule',event:{},readEvidence,intake,selectedAuthors,
   listPulls:()=>prefix.listing,listComments:comments,excludeCommentIds:new Set([...started,...flight.map(i=>i.commentId),...held.keys()]),
   skipCommentIds,skipResumableIds,permanentSkips,mutableSkips,turnExcludedCommentIds,drainCache,checkBudget});
  checkBudget?.();
  if(!positiveId(selected?.commentId)||started.has(selected.commentId)||selected.retryHash||selected.recoveryOnly)return;
  const plan=await planBuild({github,problem,selected,readEvidence,isolatedRejections:true,selectedAuthors,drainCache});
  if(plan?.isolatedRejection===true&&!needsDockerPlan(plan))
   return {selected,discovery:{...prefix,count:prefix.count+1}};
 }

 // The foreground view only consumes entries for the next scan. The speculative view
 // can publish reads, but cannot call the executor or alter the sets used for admission.
 function memoReads(cache,ahead,stepped,foreground=scanReads){
  const client=readOnlyQueueGitHub(github,ahead?cache.checkReserve:undefined);
  // A page embeds mutable draft flags and inline comments. Following a
  // second step, restart discovery from page one, including REST fallbacks.
  // Never let an earlier cursor or skip hide a newly eligible predecessor.
  const refresh=!ahead&&(cache.crossedStep||cache.renewed);
  const read=(key,load,keep)=>refresh&&cache.crossedStep&&!key.startsWith('verified:')?load():
   cache.read(key,load,{ahead,keep});
  const steppedPR=stepped.claim?.pr??stepped.pr;
  const view=Object.freeze({...client,pr:n=>refresh||n===steppedPR?client.pr(n):read(`pr:${n}`,()=>client.pr(n))});
  const base=ahead?(readAheadReads?.(view)??{...scanReads,intake}):foreground;
  // Keep speculative funding out of the intake cache passed to the executor.
  const scanIntake=ahead&&base.intake?{
   canRetry:(...args)=>{cache.checkReserve();return base.intake.canRetry(...args);},
   has:(item,prior='')=>read(`funded:${item.id}:${item.commentId}:${prior}`,()=>{
    cache.checkReserve();
    return base.intake.has(item,prior);
   },ok=>ok===true),
  }:base.intake;
  const indexed=new Set();
  async function evidence(file){
   if(ahead)cache.checkReserve();
   if(file==='index.json'){
    const index=await base.readEvidence(file);
    indexed.clear();
    for(const entry of index?.entries??[])indexed.add(entry.id);
    return index;
   }
   const id=file.slice('reports/'.length,-'.json'.length);
   if(refresh||id===stepped.id||indexed.has(id))return base.readEvidence(file);
   return read(file,()=>base.readEvidence(file),result=>result===null);
  }
  // A foreground miss is private to this scan. Share a verified result
  // between the build plan and conflict keys, without extending the life
  // of speculative entries or hiding a result that arrives after a miss.
  const verified=new Map();
  const readVerified=(key,load,keep)=>read(key,async()=>{
   if(verified.has(key))return verified.get(key);
   const value=await load();
   if(keep(value))verified.set(key,value);
   return value;
  },keep);
  function candidateRead(kind,fn,keep){
   return args=>{
    const item=args.selected;
    if(item.id===stepped.id)return fn(args);
    const load=()=>fn({...args,readVerified:ahead?read:readVerified});
    if(refresh||indexed.has(item.id))return load();
    return read(`${kind}:${item.id}:${item.commentId}:${Boolean(item.recoveryOnly)}`,load,keep);
   };
  }
  return {...base,github:view,readEvidence:evidence,intake:scanIntake,readPage:read,
   listPulls:(gh,branch,pages,opts)=>read('pull-list',()=>listOpenPullRequests(gh,branch,pages,{...opts,log:ahead?quiet:log}),Array.isArray),
   listComments:(gh,item,pages)=>Array.isArray(item._inlineComments)?item._inlineComments:
    read(`comments:${item.number}`,()=>pullRequestComments(gh,item,pages),Array.isArray),
   planBuild:candidateRead('plan',base.planBuild,plan=>!needsDockerPlan(plan)),
   claimKeys:candidateRead('keys',base.claimKeys,keys=>keys?.known===true||keys?.rejected===true),
  };
 }
 const quiet={log(){},warn(){}};
 function beginReadAhead(item,flight,depth,{settling=false,moreDue=false,listing,resume}={}){
  if(!readAhead||!starting||stopReason||startedCount>=maxClaims||remaining()<=startReserveMs||
     waitingOnPreverify()||reserveUntil(depth))return dropMemo();
  // A full pipeline blocks admission, but can prepare the next scan if a
  // settlement is near. Keep strict branches on one window and one step.
  const since=now();
  const full=depth>=maxDepth;
  if(full&&(!continuous||maxDepth===1||!listing||!flight.some(f=>f.dueAt<=since+PIPELINE_MERGE_ALLOWANCE_MS)))return dropMemo();
  // Share only authenticated artifacts across steps, leaving a merge allowance
  // before the five-minute read expiry. All entries retain their original age.
  const previous=continuous&&settling&&memo?.active&&since-memo.since<PIPELINE_MERGE_ALLOWANCE_MS?memo:null;
  if(moreDue){
   if(!previous)return dropMemo();
   previous.crossedStep=true;
   previous.reserveDepth=Math.max(previous.reserveDepth,flight.length);
   return;
  }
  // Start fresh at page one DURING the last merge, even if warming found
  // no candidates. An earlier scan cannot supply a cursor or inline comment.
  const cache=stepReadMemo({since,now,previous,limitMs:readAheadLimitMs,onTimeout:()=>log.warn('Pipeline: read-ahead failed: step time limit reached.'),onUse:()=>log.log('Pipeline: used read-ahead.')});
  dropMemo();
  memo=cache;
  cache.crossedStep=full;
  // A concurrent publication must never supply a foreground PR, plan or conflict decision.
  cache.renewed=Boolean(previous||resume);
  cache.since=since;
  cache.reserveDepth=Math.max(depth,flight.length);
  // Check again before speculative GETs, including REST fallback, and
  // at selection boundaries when another review can come due.
  // The writer is done. Stop this speculative producer without throwing
  // away completed page reads that the foreground can still consume.
  const settlementEnded=Symbol('settlement ended');
  cache.checkReserve=()=>{
   if(resume&&!resume.active)throw settlementEnded;
   if(scanReserveUntil(cache.reserveDepth)||(resume&&(writer.stopped||now()>=resume.until||remaining()<=startReserveMs)))
    cache.drop();
   cache.check();
  };
  cache.stepped=item;
  const state={held:new Map(held),started:new Set(started),skipCommentIds:new Set(skipCommentIds),skipResumableIds:new Set(skipResumableIds),
   permanentSkips:new Set(permanentSkips),mutableSkips:new Map(mutableSkips),
   rejectedStarts:new Set(),sweepWaitLogged:new Set(sweepWaitLogged),log:quiet,stop(){},holdsChanged(){}};
  if(flight.map(f=>f.id).sort().join(',')!==scannedFlight)state.held.clear();
  // Setup is inside the task as well: an unavailable reader must not fail the step.
  void Promise.resolve().then(async()=>{
   const reads={...memoReads(cache,true,item),drainCache:createDrainCache()};
   if(resume){
    // Confirm publication through the bounded read-only client. The normal
    // foreground read still owns recovery and releasing every reservation.
    const index=await reads.readEvidence('index.json');
    cache.checkReserve();
    if(!resume.jobs.every(job=>index?.entries?.some(e=>openIndexScope(e,d)&&e.id===job.id&&
        e.commentId===job.commentId&&e.needsResume===true&&e.status==='provisional')))return cache.drop();
    const read=reads.readEvidence;
    reads.readEvidence=async file=>file==='index.json'?index:read(file);
   }
   if(full){
    // At depth, a full scan would have to be repeated after settlement.
    // Warm exact artifacts only from already loaded rows with inline comments.
    // This array cannot extend the previous cursor or reach admission.
    const rows=listing.loadedPrefix?await listing.loadedPrefix():await listing;
    if(!Array.isArray(rows))return cache.drop();
    reads.hints=rows.filter(row=>Array.isArray(row._inlineComments));
    if(!reads.hints.length)return cache.drop();
   }
   return nextStartable(flight,state,reads,true,resume?cache.checkReserve:undefined);
  }).catch(error=>{
   if(error===settlementEnded)return;
   if(cache.active){cache.drop();log.warn(`Pipeline: read-ahead failed: ${safeError(error).replace(/[\r\n]+/g,' ')}`);}
  });
 }

 try{while(!halted){
  if(remaining()<=0){
   stopReason='time-budget';
   log.log('Stopping pipeline: the job budget is spent; open windows resume in the next worker job.');
   break;
  }
  // A long job would otherwise keep an old pin or configuration for hours, and keep
  // whatever else waits for the executor lock waiting: given a reason it starts nothing
  // new, settles its open windows and ends.
  if(long&&starting&&now()-lastEndCheckAt>=endCheckMs){
   lastEndCheckAt=now();
   const reason=await endReason();
   if(reason){
    starting=false;stopReason=reason;dropMemo();
    log.log(`Pipeline stops starting claims (${reason}); open windows are settled, then the job ends.`);
   }
  }
  // Accounts and points are reconciled at the end of every job; a long job also does it on the way.
  if(long&&starting&&reconcile&&!writer?.stopped&&!running.size&&!reserveUntil(maxDepth)&&now()-lastReconcileAt>=reconcileEveryMs){
   lastReconcileAt=now();
   if(busy)throw Object.assign(Error('Pipeline claim steps must not overlap'),{fatal:true});
   busy=true;
   log.log('Pipeline: reconciling accounts and points, as the end of every job does.');
   try{await reconcile();}
   catch(error){log.warn(`Account reconciliation failed; the end of the job runs it again: ${safeError(error)}`);}
   finally{busy=false;}
  }
  // Only release a reservation against a snapshot taken AFTER its last
  // write. A job completing during this read stays reserved for one turn.
  const finished=[...running.values()].filter(job=>job.finished);
  const {flight:published,index,resuming}=await readFlight();
  for(const job of finished){
   if(job.rejection&&!await publishedRejection(job.rejection,index)){
    starting=false;stopReason='concurrent-recovery';
    log.warn('Pipeline: registration rejection absent from fresh journal. Stopping admission for recovery.');
   }
   if(job.window&&!published.some(f=>f.id===job.id&&f.commentId===job.commentId)){
    starting=false;stopReason='concurrent-recovery';
    log.warn('Pipeline: completed review absent from fresh journal. Stopping admission for recovery.');
   }
   running.delete(job.id);
   lastScanAt=-Infinity;
  }
  if(halted||writer?.stopped){stopReason??='concurrent-recovery';break;}
  const flight=running.size?[...published.filter(f=>!running.has(f.id)),...running.values()]:published;
  const passKey=item=>`${item.id}:${item.creditPending?'credit':'window'}:${item.dueAt}`;
  // One merge pass per window in a short job. A long job tries a window that stayed
  // provisional again after a while, as the next job would have.
  const passed=item=>{
   const pass=mergePasses.get(passKey(item));
   return Boolean(pass)&&!(long&&pass.count<PIPELINE_MERGE_PASSES&&now()-pass.at>=mergeRetryMs);
  };
  const pending=flight.filter(item=>!item.active&&!passed(item));
  // Only live tasks occupy execution slots. Parked windows retain their
  // conflict keys and settlement reservations, including recovered ones.
  const parked=flight.filter(item=>!item.active&&!item.creditFinalityDeferred&&(item.creditPending||!passed(item))).length;
  const depth=parked+running.size;
  // The execution depth can exclude a settlement already tried this
  // turn or a credit waiting on finality. Neither has left the journal.
  const settlementFull=writer&&flight.length>=PIPELINE_SETTLEMENT_LIMIT;
  if(writer)startReserveMs=reserveFor(Math.min(PIPELINE_SETTLEMENT_LIMIT,flight.length+1));

  // 1. A closed window goes first: merge or finalize the oldest one.
  const ending=!starting||remaining()<=startReserveMs||startedCount>=maxClaims;
  const credits=ending?pending.filter(item=>item.creditPending&&!item.creditFinalityDeferred):[];
  const toSettle=credits.length?credits:pending;
  const due=toSettle.filter(item=>item.dueAt<=now()).sort((a,b)=>
   Number(a.creditFinalityDeferred)-Number(b.creditFinalityDeferred)||a.dueAt-b.dueAt||a.commentId-b.commentId)[0];
  if(due){
   // A provisional window can have been challenged. Leave room for
   // another jury round before entering that path. The expired deadline
   // itself cannot wake us, so wait only on actual review completion.
   if(writer&&!due.creditPending&&running.size>=capacity){
    await Promise.race([...running.values()].map(job=>job.done));
    continue;
   }
   fullHints=undefined;
   rejectionPrefix=undefined;
   // The steps after the drain need the margin under the job timeout, so a merge pass
   // starts only with its allowance of budget left.
   if(remaining()<PIPELINE_MERGE_ALLOWANCE_MS){
    stopReason='time-budget';
    log.log(`Stopping pipeline with ${pending.length} window(s) to settle: not enough job budget for a merge pass; the next worker job resumes them.`);
    break;
   }
   // A claim that stays provisional keeps its conflict keys.
   mergePasses.set(passKey(due),{count:(mergePasses.get(passKey(due))?.count||0)+1,at:now()});
   log.log(due.creditPending?`Pipeline: settling merge confirmation for claim ${due.commentId} (${due.id}).`:
    `Pipeline: window closed for claim ${due.commentId} (${due.id}); merging or finalizing.`);
   let resume;
   if(readAhead&&!running.size&&!reserveUntil(pending.length))
    beginReadAhead(due,flight,Math.max(0,depth-1),{settling:true,moreDue:pending.some(other=>other!==due&&other.dueAt<=now())});
   else{
    dropMemo();
    if(readAhead&&running.size&&!ending){
     // The merge never waits for a review. Only its still-open tail can
     // start one ordinary scan, once every concurrent window was saved.
     const jobs=[...running.values()];
     resume={active:true,jobs};
     void Promise.all(jobs.map(job=>job.done)).then(()=>{
      if(!resume.active||!busy||halted||writer.stopped||!jobs.every(job=>job.window&&Number.isSafeInteger(job.windowDueAt)))return;
      resume.until=Math.min(...pending.filter(other=>other!==due).map(other=>other.dueAt),...jobs.map(job=>job.windowDueAt));
      if(now()<resume.until&&!reserveUntil(flight.length))
       beginReadAhead(due,flight,due.creditFinalityDeferred?depth:Math.max(0,depth-1),{settling:true,resume});
     }).catch(()=>log.warn('Pipeline: could not resume read-ahead during settlement.'));
    }
   }
   try{await step('merge',due,{commentId:due.commentId,...(batchIntake?{intake:batchIntake}:{})});}
   finally{if(resume)resume.active=false;}
   // Defensive: no idle time is counted while a window is open, so this is already zero.
   idledMs=0;
   continue;
  }

  // 2. Otherwise start the next claim, while depth and budget allow.
  if(starting&&startedCount>=maxClaims){starting=false;stopReason='batch-limit';}
  if(starting&&remaining()<=startReserveMs){
   starting=false;stopReason='time-budget';
   log.log(`Pipeline stops starting claims: ${Math.floor(remaining()/60_000)}m of job budget left (<= ${Math.ceil(startReserveMs/60_000)}m reserve).`);
  }
  // Settle due work above even with a small balance. When the reserve is reached,
  // stop starting new claims, join running starts, settle all open windows via
  // Phase 1, and exit cleanly (stopReason = 'github-budget', exit 0) if the reset
  // is > 10m away or exceeds the job budget.
  const resetAt=starting&&reserveUntil(pending.length+running.size);
  if(resetAt){
   fullHints=undefined;
   rejectionPrefix=undefined;
   dropMemo();
   const waitUntilReset=Math.max(0,resetAt-now());
   const withinJobBudget=remaining()>=waitUntilReset+(pending.length?PIPELINE_MERGE_ALLOWANCE_MS:startReserveMs);
   const canWaitReset=long&&waitUntilReset<=GITHUB_BUDGET_WAIT_MAX_MS&&withinJobBudget;
   if(!canWaitReset){
    starting=false;
    stopReason=!withinJobBudget&&!pending.length&&!running.size?'time-budget':'github-budget';
    log.log(`Pipeline stops starting claims (${stopReason}): reserving GitHub requests for ${pending.length} open window(s) and ${running.size} running start(s) (reset in ${Math.ceil(waitUntilReset/60_000)}m).`);
   }else{
    if(running.size){await waitForProgress(pending);continue;}
    const wakeAt=Math.min(resetAt,...pending.map(item=>item.dueAt));
    const pause=Math.max(250,Math.min(wakeAt-now(),60_000));
    log.log(`Pipeline: reserving GitHub requests for ${pending.length} open window(s), waiting ${Math.ceil(pause/1000)}s.`);
    await wait(pause);
    lastScanAt=-Infinity;
    continue;
   }
  }
  const signature=flight.map(item=>item.id).sort().join(',');
  if(signature!==scannedFlight){
   rejectionPrefix=undefined;
   if(waitingOnPreverify())dropMemo();
   held.clear();
   commentRowsCache.clear();
  }
  if(!starting)dropMemo();
  const budgetCapacity=effectiveParallelCapacity(github?.coreQuota?.(),capacity,pending.length,now());
  const canStart=starting&&!settlementFull&&running.size<budgetCapacity&&depth<maxDepth;
  // A full flight cannot admit another review. The previous scan can
  // still point us at isolated signed failures that need no transaction.
  // Spend no extra queue pages here. Never use these hints for admission.
  if(fullHints){
   const listing=fullHints;
   fullHints=undefined;
   if(starting&&depth===maxDepth&&pending.every(item=>item.dueAt>now()+REJECTION_SETTLE_MARGIN_MS)){
    const rows=listing.loadedPrefix?await listing.loadedPrefix():await listing;
    const inline=rows.filter(row=>Array.isArray(row._inlineComments));
    if(inline.length)rejectionPrefix={listing:inline,count:0,until:now()+PIPELINE_RESCAN_MS,full:true};
   }
  }
  if(rejectionPrefix&&now()>=rejectionPrefix.until)rejectionPrefix=undefined;
  if(rejectionPrefix?.full&&(!starting||depth!==maxDepth||
     pending.some(item=>item.dueAt<=now()+REJECTION_SETTLE_MARGIN_MS)))rejectionPrefix=undefined;
  const failureOnly=rejectionPrefix?.full===true;
  // An idle long job looks again less often than a job that waits beside open windows.
  const scanEveryMs=long&&!pending.length?Math.max(rescanMs,idlePollMs):rescanMs;
  if(failureOnly||(canStart&&(signature!==scannedFlight||now()-lastScanAt>=scanEveryMs||now()>=nextSweepCheck()))){
   // Pace new starts/scans to the hourly GitHub budget; never delay Phase 1 due settlements.
   const paceWaitMs=!failureOnly&&canStart?githubBudgetPaceWaitMs({
    quota:github?.coreQuota?.(),pendingCount:pending.length,runningCount:running.size,now:now(),
   }):0;
   if(paceWaitMs>0){
    fullHints=undefined;
    rejectionPrefix=undefined;
    dropMemo();
    const quota=github?.coreQuota?.();
    const paceResetAt=Number.isSafeInteger(quota?.reset)?quota.reset*1000+2000:Infinity;
    const targetWakeAt=Math.min(paceResetAt,now()+paceWaitMs);
    const earliestDueAt=pending.length?Math.min(...pending.map(item=>item.dueAt)):Infinity;
    if(!pending.length&&!running.size&&remaining()<Math.max(0,targetWakeAt-now())+startReserveMs){
     starting=false;stopReason='github-budget';
     log.log(`Pipeline stops starting claims (github-budget): pacing wait (${Math.ceil(paceWaitMs/1000)}s) exceeds remaining job budget.`);
     continue;
    }
    if(running.size){await waitForProgress(pending);continue;}
    const wakeAt=Math.min(earliestDueAt,targetWakeAt);
    const pause=Math.max(250,Math.min(wakeAt-now(),60_000));
    log.log(`Pipeline: pacing starts to hourly GitHub budget, waiting ${Math.ceil(pause/1000)}s.`);
    await wait(pause);
    lastScanAt=-Infinity;
    continue;
   }
   if(long&&now()-skipsSince>=skipRefreshMs)refreshSkips();
   const cache=memo;
   const prefix=rejectionPrefix;
   rejectionPrefix=undefined;
   // A busy scan can span several minutes. Yield at a read boundary as soon
   // as settlement is due, before the next PR, proof lookup or live start.
   // Never interrupt a journalled write or carry a selection over a merge.
   const deadline=Math.min(...pending.map(item=>item.dueAt))-(failureOnly?REJECTION_SETTLE_MARGIN_MS:0);
   const dueNow=Error('Settlement due during queue selection');
   const checkBudget=Number.isFinite(deadline)?()=>{if(now()>=deadline)throw dueNow;}:undefined;
   // Each foreground turn has just read its own index under the writer
   // lock. Share that snapshot with the selectors and sweep probes for
   // this scan only. Reports stay live, and every step starts a new turn.
   const foreground={...scanReads,index,readEvidence:async file=>file==='index.json'?index:readEvidence(file)};
   let choice;
   try{
    choice=await inScope(github,'select:scan',()=>prefix?nextRejection(flight,prefix,checkBudget,foreground.readEvidence):
     nextStartable(flight,scanState,cache?.active?memoReads(cache,false,cache.stepped,foreground):foreground,false,checkBudget,deadline));
    checkBudget?.();
   }catch(error){
    if(error!==dueNow)throw error;
    if(choice?.selected)rejectedStarts.delete(choice.selected.commentId);
    lastScanAt=-Infinity;
    log.log(failureOnly?'Pipeline: ending isolated failure checks before settlement.':
     `Pipeline: yielding selection for settlement, ${now()-deadline} ms past deadline.`);
    continue;
   }finally{dropMemo();}
   if((prefix&&(!choice||now()>=prefix.until))||(choice?.discovery&&
      (remaining()<=startReserveMs||pending.some(item=>item.dueAt<=now())))){
    lastScanAt=-Infinity;
    continue;
   }
   // A scan can itself spend the reserve. Discard its selection (including
   // a possible artifact miss) before opening a window or yielding to Docker.
   if(reserveUntil(pending.length+running.size)){
    if(choice?.selected)rejectedStarts.delete(choice.selected.commentId);
    lastScanAt=-Infinity;
    continue;
   }
   lastScanAt=now();scannedFlight=signature;
   dockerBlocker=choice?.needsDocker;
   if(dockerBlocker){
    // Revisit the barrier if a real verification or a due pass can unblock older work.
    const canProgress=long&&(runGoing()||awaitingSweep().length||(pending.length>0&&[...held.values()].some(keys=>
     !keys.preverifyPending&&!keys.behindPreverify&&beforeDocker(keys))));
    if(!canProgress){
     scanState.stop('needs-docker');
     log.log(`Pipeline stops starting claims at FIFO claim ${dockerBlocker.commentId} (${dockerBlocker.id}): requires Docker verification; deferring to the next worker job.`);
    }
   }
   if(choice?.selected){
    const {selected,keys}=choice;
    if(halted||writer?.stopped||!starting||remaining()<=startReserveMs)continue;
    // Gate right before launch() / step('start') against reserve and hourly pace.
    if(startReserveUntil(pending.length+running.size)||
       (!choice.discovery&&!rejectedStarts.has(selected.commentId)&&!releaseOnlyClaim(selected)&&
        githubBudgetPaceWaitMs({quota:github?.coreQuota?.(),pendingCount:pending.length,runningCount:running.size,now:now()})>0)){
     rejectedStarts.delete(selected.commentId);
     lastScanAt=-Infinity;
     continue;
    }
    // A duplicate may have completed during selection. Read its final
    // journal before starting another claim, even an independent one.
    if([...running.values()].some(job=>job.rejection)){
     rejectedStarts.delete(selected.commentId);
     lastScanAt=-Infinity;
     continue;
    }
    const parallel=writer&&!resuming&&keys?.known&&keys.proof&&keys.wallet&&keys.author&&
     !selected.retryHash&&!selected.recoveryOnly&&!choice.discovery&&!keys.savedStatus&&
     !rejectedStarts.has(selected.commentId)&&!running.has(selected.id);
    // The isolated failure path rechecks the exact signed result, has
    // no transaction callback and uses the same evidence writer. Do not
    // drain the outstanding reviews just to close a different PR.
    const isolated=choice.discovery&&!flight.some(f=>f.id===selected.id||f.pr===selected.claim.pr);
    // Retries, stale claims, unauthenticated misses, notes and recovery
    // can take other ledger paths. Always run those in isolation.
    if(running.size&&!parallel&&!isolated){
     await waitForProgress(pending);
     lastScanAt=-Infinity;
     continue;
    }
    if(failureOnly)log.log('Pipeline: publishing isolated signed failure while all review slots are occupied.');
    started.add(selected.commentId);startedCount++;
    log.log(`Pipeline [${startedCount}/${maxClaims}]: starting claim comment ${selected.commentId} (${selected.id}) with ${pending.length} window(s) open.`);
    if(parallel){
     launch(selected,keys,{commentId:selected.commentId,candidate:selected,...(batchIntake?{intake:batchIntake}:{})});
     lastScanAt=-Infinity;
     idledMs=0;
     continue;
    }
    if(readAhead&&!choice.discovery){
     const opensWindow=!releaseOnlyClaim(selected)&&!rejectedStarts.has(selected.commentId);
     const predicted=opensWindow?[...flight,{id:selected.id,commentId:selected.commentId,keys:keys??{id:selected.id,known:false}}]:flight;
     beginReadAhead(selected,predicted,depth+Number(opensWindow),{listing:choice.listing});
    }
    const result=await step('start',selected,{commentId:selected.commentId,retryHash:selected.retryHash,candidate:selected,...(batchIntake?{intake:batchIntake}:{}),
     ...(choice.discovery?{isolatedRejection:selected,expectPreverifyRejection:true}:
      rejectedStarts.has(selected.commentId)?{expectPreverifyRejection:true}:{})});
    if(long&&readAhead&&maxDepth>1&&depth+1===maxDepth&&startedCount<maxClaims&&
       result?.windowDeferred===true&&!waitingOnPreverify())fullHints=choice.listing;
    if(choice.discovery&&!halted){
     if(result?.status!=='invalid')scanState.stop('rejection-changed');
     else if(choice.discovery.count<REJECTION_PREFIX_LIMIT&&now()<choice.discovery.until)
      rejectionPrefix=choice.discovery;
    }
    // A start that opens no window (a rejection, a release) leaves the flight as it was,
    // so the scan throttle would end the pass with claims still waiting. Look again at once.
    lastScanAt=-Infinity;
    idledMs=0;
    continue;
   }
   if(cache?.used&&!pending.length&&starting){lastScanAt=-Infinity;continue;}
  }

  // 3. Nothing to do now: wait for the earliest window, or finish.
  if(running.size){await waitForProgress(pending);continue;}
  const sweepAt=nextSweepCheck();
  if(canStart&&now()>=sweepAt)continue;
  if(!pending.length){
   // All reserved windows have had their pass. Avoid a tight idle loop
   // when only the next worker can retry them.
   if(settlementFull){stopReason??='settlement-limit';break;}
   // A long job waits for the next claim, for a running pre-verification and for the sweep
   // instead of handing the lock over: the next job could wait many minutes for a runner.
   // A pre-verification run that is going is waited for without a limit of its own: its
   // result is on its way, and the run list stops counting a run after 40 minutes.
   const going=long&&runGoing();
   if(long&&starting&&(going||idledMs<idleMs)){
    const pause=Math.max(250,Math.min(Math.min(lastScanAt+scanEveryMs,sweepAt)-now(),60_000,going?Infinity:idleMs-idledMs));
    if(Number.isFinite(sweepAt))log.log(`Pipeline: sleeping ${pause}ms for sweep pickup of claim(s) ${awaitingSweep().map(item=>item.commentId).join(', ')} before Docker handoff.`);
    else if(going)log.log(`Pipeline: sleeping ${pause}ms for active verification of claim ${going.commentId}.`);
    if(!going)idledMs+=pause;
    await wait(pause);
    continue;
   }
   if(long&&starting&&(dockerBlocker||awaitingSweep().length))stopReason??='needs-docker';
   const waitingClaims=waitingOnPreverify();
   // A claim whose Lean check is still running outside the lock is waited for while the
   // budget allows a new claim, so the run that would have verified it does not leave it behind.
   if(!long&&waitingClaims&&starting&&preverifyIdledMs<preverifyIdleMs){
    const pause=Math.max(250,Math.min(lastScanAt+rescanMs-now(),60_000,preverifyIdleMs-preverifyIdledMs));
    preverifyIdledMs+=pause;
    await wait(pause);
    continue;
   }
   stopReason??=waitingClaims?'preverify-pending':'queue-empty';
   if(stopReason==='github-budget'&&reconcile&&!writer?.stopped&&!running.size){
    log.log('Pipeline: running final account reconciliation before clean GitHub-budget exit.');
    try{await reconcile();}
    catch(error){log.warn(`Final account reconciliation failed: ${safeError(error)}`);}
   }
   log.log(waitingClaims
    ?`Pipeline complete: no open window; ${waitingClaims} claim(s) held for pre-verification.`
    :stopReason==='github-budget'
     ?'Pipeline complete: all open windows settled; exiting cleanly before GitHub budget exhaustion.'
     :'Pipeline complete: no open window and no startable claim.');
   break;
  }
  const earliest=Math.min(...toSettle.map(item=>item.dueAt));
  if(remaining()<earliest-now()+PIPELINE_MERGE_ALLOWANCE_MS){
   stopReason='time-budget';
   log.log(`Stopping pipeline with ${pending.length} window(s) open: not enough job budget to wait and merge; the next worker job resumes them.`);
   break;
  }
  const until=canStart?Math.min(earliest,lastScanAt+rescanMs,sweepAt):earliest;
  await wait(Math.max(250,Math.min(until-now(),60_000)));
 }}catch(error){
  writer?.stop();
  throw error;
 }finally{
  dropMemo();
  await Promise.all([...running.values()].map(job=>job.done));
  if(github?.requestCounts)log.log('Pipeline GitHub client totals (REST by category, GraphQL calls and cache hits): '+JSON.stringify(github.requestCounts()));
  if(typeof github?.siteCounts==='function')log.log('Pipeline GitHub call-site totals: '+JSON.stringify(github.siteCounts()));
 }
 if(fatalStart)throw fatalStart;
 return {outcomes,processedIds:[...started],stopReason:stopReason??'queue-empty'};
}

/**
 * What the artifact list says about one claim: `verified` holds its id when a result is
 * live, `attempted` when a sweep already took it. Two requests by name; the whole list can
 * be thirty pages, too many for a job that asks every two minutes. Null when unreadable.
 */
export async function claimPreverifyState({github,id,now=Date.now}){
 try{
  const verified=new Set(),attempted=new Set(),running=new Set();
  let marker;
  for(const [name,found] of [[preverifyArtifactName(id),verified],[preverifyStartedName(id),attempted]]){
   const listed=await github.request(`/actions/artifacts?name=${encodeURIComponent(name)}&per_page=5`);
   if(!Array.isArray(listed?.artifacts))return null;
   const live=listed.artifacts.filter(a=>a&&a.name===name&&a.expired!==true);
   if(live.length)found.add(id);
   if(found===attempted)marker=live.sort((a,b)=>Date.parse(b.created_at||0)-Date.parse(a.created_at||0))[0];
  }
  // `running`: the sweep that took the claim has not finished and left no result yet.
  const run=marker?.workflow_run?.id;
  if(!verified.size&&Number.isSafeInteger(run)&&run>0&&now()-Date.parse(marker.created_at)<=PREVERIFY_RUN_MAX_AGE_MS){
   const status=(await github.request(`/actions/runs/${run}`))?.status;
   if(typeof status==='string'&&status!=='completed')running.add(id);
  }
  return {verified,attempted,running};
 }catch{return null;}
}

/**
 * Whether the pre-verification sweep can still take `selected` (true): the sweep runs on
 * this track, the claim has no index entry (the sweep leaves a claim the worker already
 * owns), and no result and no earlier sweep exist for it. 'running' when a sweep has taken
 * it and that run is still going. Anything else, and unreadable state, is false.
 */
export async function sweepCanTakeClaim({github,selected,readEvidence,index,env=process.env,state=claimPreverifyState}){
 // `schedule` keeps only the scheduled sweep, which GitHub starts a few times a day.
 if(['0','off','false','schedule'].includes(String(env.OPEN_PREVERIFY_SWEEP??'').toLowerCase()))return false;
 try{
  const currentIndex=index!==undefined?index:await readEvidence('index.json');
  if(currentIndex&&!Array.isArray(currentIndex.entries))return false;
  if((currentIndex?.entries||[]).some(entry=>entry?.id===selected.id))return false;
  const known=await state({github,id:selected.id});
  if(!known||known.verified.has(selected.id))return false;
  if(known.attempted.has(selected.id))return known.running?.has(selected.id)?'running':false;
  return true;
 }catch{return false;}
}

/**
 * True when a federation run created after `since` has not finished. Federation shares
 * the executor lock, so such a run waits for this job. Anything unreadable is false.
 */
export async function federationWaiting({github,since}){
 try{
  const listed=await github.request('/actions/workflows/federation.yml/runs?per_page=20');
  if(!Array.isArray(listed?.workflow_runs))return false;
  return listed.workflow_runs.some(run=>run&&typeof run.status==='string'&&run.status!=='completed'&&Date.parse(run.created_at)>since);
 }catch{return false;}
}

/**
 * Run one call under a time limit. When the limit passes, `expire` is called and the call
 * is left behind: in the worker job `expire` ends the process, because a call that hangs
 * would otherwise hold the executor lock until the job timeout.
 */
export async function withStepLimit(run,{limitMs,expire,setTimer=setTimeout,clearTimer=clearTimeout}){
 if(!(limitMs>0))return run();
 const timer=setTimer(expire,limitMs);
 try{return await run();}finally{clearTimer(timer);}
}

/**
 * The environment the drain reads its budget from. A long budget belongs to the pipeline:
 * the one-claim-at-a-time drain of a track with the pipeline off keeps its usual budget.
 */
export function drainEnvironment({env,pipeline,problem}){
 return !pipeline&&pipelineLongRun(defaultJobBudgetMs(problem,env))?{...env,OPEN_WORKER_BUDGET_MINUTES:''}:env;
}

/** The job's last step, run on the way by a long job: the same script with the same two secrets. */
export function reconcileAccounts({env=process.env,start=spawn}={}){
 const {VERIFIER_SIGNING_KEY:_verifier,STUDIO_API_KEY:_studio,...rest}=env;
 return new Promise((resolve,reject)=>{
  const child=start(process.execPath,[fileURLToPath(new URL('./sync-accounts.mjs',import.meta.url)),env.OPEN_MATH_PROBLEM_DIR],{cwd:PROTOCOL_ROOT,stdio:'inherit',env:rest});
  child.once('error',reject);
  child.once('exit',code=>code===0?resolve():reject(Error(`Account reconciliation exited with ${code}`)));
 });
}

// A scan may use a memoized client. The drain owns the execution clients and
// the cache of finalized prior projections for this pipeline run.
export function drainClaimExecutor(options,execute=executeOpenClaim){
 const deployment=options.problem?.deployment;
 const claimOptions=options.pipeline===true&&deployment?.protocolVersion===6?
  {...options,priorCache:createOpenPriorCache(deployment)}:options;
 const run=({commentId,retryHash,intake,expectPreverifyRejection,isolatedRejection,writer,parallelStart})=>execute({
  ...claimOptions,commentId,retryHash,intake,expectPreverifyRejection,...(isolatedRejection!==undefined?{isolatedRejection}:{}),
  ...(writer?{writer}:{}),...(parallelStart?{parallelStart}:{})});
 // A reservation requires a fresh claim. Even the wallet checkpoint makes
 // re-entry with that reservation invalid. Join the other starts first,
 // then let recoverExecutorOperation reselect against the saved journals.
 return call=>call.parallelStart?run(call):recoverResearchOperation(()=>run(call));
}

// The build plan and conflict keys can share a signed result for this pass.
export function createDrainPreverifyCache(fetchArtifact=fetchVerifiedPreverifyArtifact,{now=Date.now,waitTtlMs=40_000}={}){
 const preverified=new Map();
 const isVerifiedResult=result=>Boolean(result)&&(result.ok===true||result.ok===false);
 return (args,readVerified)=>{
  // A repost has the same claim ID, but the signature binds the original comment.
  const {id,commentId,createdAt}=args.candidate;
  const hasSince=args.since!==null&&intakeSince(args.problem)!==null;
  const sinceKey=args.since===null?'nosince':String(intakeSince(args.problem)??'none');
  const key=`${id}:${args.authorId}:${commentId}:${createdAt}:${sinceKey}`;
  if(readVerified&&!hasSince)return readVerified(`verified:${key}`,()=>fetchArtifact(args),isVerifiedResult);
  const entry=preverified.get(key);
  if(entry&&now()<entry.expiresAt)return entry.promise;
  if(entry)preverified.delete(key);
  // Keep verified results when no intake cutoff is active, cache WAIT_FOR_PREVERIFY briefly
  // (30-45s) even with OPEN_INTAKE_SINCE so sub-scans don't re-hit Actions, and drop
  // misses/cutoff-bound results so newer post-cutoff artifacts are observed immediately.
  const fetched=fetchArtifact(args);
  const record={promise:fetched,expiresAt:Infinity};
  preverified.set(key,record);
  fetched.then(result=>{
   if(preverified.get(key)!==record)return;
   if(isVerifiedResult(result)&&!hasSince){record.expiresAt=Infinity;return;}
   if(result===WAIT_FOR_PREVERIFY){record.expiresAt=now()+waitTtlMs;return;}
   preverified.delete(key);
  },()=>{if(preverified.get(key)===record)preverified.delete(key);});
  return fetched;
 };
}

const PARKED_RUN_STATUSES=new Set(['queued','waiting','pending']);

/**
 * Self-handoff when a warm runner stops on `time-budget`: if it made progress
 * (`outcomes.length > 0`) and no successor run is already parked (`queued` /
 * `waiting` / `pending`), dispatch a fresh `research.yml` run on `branch`.
 * Non-fatal: any GitHub API error is logged and swallowed.
 */
export async function maybeDispatchTimeBudgetSuccessor({
 github,
 stopReason,
 outcomes,
 branch='main',
 workflow='research.yml',
 log=console,
}){
 if(stopReason!=='time-budget')return {dispatched:false,reason:'not-time-budget'};
 if(!Array.isArray(outcomes)||outcomes.length===0)return {dispatched:false,reason:'no-progress'};
 try{
  const listed=await github.request(`/actions/workflows/${workflow}/runs?per_page=10`);
  const runs=Array.isArray(listed?.workflow_runs)?listed.workflow_runs:[];
  if(runs.some(run=>run&&PARKED_RUN_STATUSES.has(run.status))){
   log.log?.(`Time-budget handoff skipped: a successor ${workflow} run is already queued/waiting.`);
   return {dispatched:false,reason:'successor-already-parked'};
  }
  await github.request(`/actions/workflows/${workflow}/dispatches`,{
   method:'POST',
   body:{ref:branch},
  });
  log.log?.(`Dispatched successor ${workflow} run on ${branch} after time-budget stop (${outcomes.length} claim step(s) completed).`);
  return {dispatched:true,reason:'dispatched'};
 }catch(error){
  log.warn?.(`Could not dispatch time-budget successor ${workflow}: ${safeError(error)}`);
  return {dispatched:false,reason:'dispatch-failed',error:safeError(error)};
 }
}

async function main({persistedSkips}={}){
 const loaded=loadWorkflowOpenProblem(process.env),d=loaded.deployment;
 verifyOpenCheckout(loaded,PROTOCOL_ROOT);
 const pipeline=d.protocolVersion===6&&openPipelineEnabled(process.env);
 const longJob=pipeline&&pipelineLongRun(defaultJobBudgetMs(loaded,process.env));
 // Every call a long job waits on is limited, so no hang holds the executor lock for hours.
 const stepLimit={limitMs:longJob?PIPELINE_STEP_LIMIT_MS:0,expire:()=>{
  console.error(`A call of the long job ran for ${PIPELINE_STEP_LIMIT_MS/60_000} minutes; ending the job so the executor lock is freed. Claims resume from their journals.`);
  process.exit(1);
 }};
 const limited=call=>(...args)=>withStepLimit(()=>call(...args),stepLimit);
 const primaryRaw=process.env.PRIMARY_COMMENT_ID??process.env.CLAIM_COMMENT_ID??'';
 const hasPrimary=shouldRunBatchDrain({primaryCommentId:primaryRaw});
 const eventName=process.env.GITHUB_EVENT_NAME||'';
 let event={};
 if(process.env.GITHUB_EVENT_PATH&&fs.existsSync(process.env.GITHUB_EVENT_PATH)){
  try{event=JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));}catch{}
 }
 // Every run that holds the executor lock drains the queue, so interrupted claims
 // do not depend on the schedule. Selection finds nothing quickly when it is empty.
 if(!hasPrimary){
  console.log(isPinnedSelectionTrigger(eventName,event)
   ?'No primary claim selected for this trigger; draining the queue.'
   :'Primary FIFO scan selected no claim; checking the queue once more.');
 }
 const github=new GitHub({repository:d.repository,token:process.env.GITHUB_TOKEN});
 const clients=createOpenOperatorClients(d,process.env,pipeline?studioRpcUsage:undefined);
 const problem=await withLiveMilestones(await withChainPolicyGrace(loaded,clients.reader),clients.reader);
 const intake=walletIntake(problem,clients.reader);
 // A long job reads the evidence branch hundreds of times: one read that fails for a
 // moment is tried again here instead of restarting the whole pass.
 const readFile=file=>readEvidenceFile(github,file);
 const readEvidence=limited(async file=>(await (longJob?recoverResearchOperation(()=>readFile(file)):readFile(file)))?.data??null);
 const jobStart=Number(process.env.OPEN_WORKER_JOB_START_MS)||Date.now();
 let configTree;
 if(longJob){try{configTree=execFileSync('git',['rev-parse','HEAD:.open-math'],{cwd:loaded.root,encoding:'utf8'}).trim();}catch{}}
 const fetchPreverify=createDrainPreverifyCache();
 const plan=args=>selectedBuildPlan({...args,fetchPreverify:req=>fetchPreverify(req,args.readVerified)});
 const keys=args=>pipelineCandidateKeys({...args,fetchPreverify:req=>fetchPreverify(req,args.readVerified)});
 const preverifyPending=preverifyWaitEnabled(process.env)?preverifyPendingReader({github}):async()=>false;
 const awaitingPreverify=preverifyHoldProbe({github,pending:preverifyPending});
 const readAhead=pipeline&&readAheadEnabled(process.env);
 let aheadIntake;
 function readAheadReads(github){
  aheadIntake??=walletIntake(problem,withStudioBatchPacing(clientFor(),{contractRead:clients.contractRead}));
  const readEvidence=async file=>(await readEvidenceFile(github,file))?.data??null;
  const waiting=preverifyWaitEnabled(process.env);
  const pending=waiting?preverifyPendingReader({github}):async()=>false;
  return {intake:aheadIntake,readEvidence,selectClaim:args=>selectOpenClaim({...args,trace:{phase:'ahead'}}),
   preverifyPending:pending,awaitingPreverify:preverifyHoldProbe({github,pending}),
   sweepCanTake:waiting?selected=>sweepCanTakeClaim({github,selected,readEvidence}):async()=>false,
   planBuild:plan,claimKeys:keys};
 }
 const execute=drainClaimExecutor({env:process.env,problem,github,clients,protocolRoot:PROTOCOL_ROOT,pipeline});
 const result=await (pipeline?drainOpenClaimPipeline:drainOpenClaimBatch)({
  github,
  studioUsage:clients.rpc?()=>({...clients.reader.usage(),...clients.rpc.usage()}):undefined,
  problem,
  readEvidence,
  intake,
  readAhead,readAheadReads,
  persistedSkips,
  primaryCommentId:hasPrimary?Number(primaryRaw):undefined,
  env:drainEnvironment({env:process.env,pipeline,problem:loaded}),
  selectClaim:limited(args=>recoverResearchOperation(()=>selectOpenClaim({...args,trace:{phase:'foreground'}}))),
  planBuild:limited(args=>recoverResearchOperation(()=>plan(args))),
  claimKeys:limited(args=>recoverResearchOperation(()=>keys(args))),
  preverifyPending:limited(preverifyPending),
  awaitingPreverify:limited(awaitingPreverify),
  // With the wait for pre-verification off, the job cannot see a sweep's run either.
  sweepCanTake:limited(preverifyWaitEnabled(process.env)?(selected,readEvidence,index)=>sweepCanTakeClaim({github,selected,readEvidence,index,env:process.env}):async()=>false),
  endEarly:limited(async()=>await trackConfigChanged({github,branch:loaded.descriptor?.configBranch,tree:configTree})?'config-changed':
   await federationWaiting({github,since:jobStart})?'federation-waiting':null),
  reconcile:longJob?limited(()=>reconcileAccounts()):undefined,
  executeClaim:limited(call=>clients.rpc?clients.rpc.duringStep(()=>execute(call)):execute(call)),
 });
 if(result.outcomes.length){
  console.log(`${pipeline?'Pipeline':'Batch drain'} ran ${result.outcomes.length} claim step(s) (stopReason=${result.stopReason}).`);
 }
 if(result.stopReason==='time-budget'){
  await maybeDispatchTimeBudgetSuccessor({
   github,
   stopReason:result.stopReason,
   outcomes:result.outcomes,
   branch:loaded.descriptor?.configBranch||'main',
  });
 }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const persistedSkips={permanentSkips:new Set(),mutableSkips:new Map()};
 recoverExecutorOperation(()=>main({persistedSkips}),{batch:true}).catch(error=>{
  console.error(safeError(error));
  process.exitCode=1;
 });
}
