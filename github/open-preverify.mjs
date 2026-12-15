#!/usr/bin/env node
// Parallel signed pre-verification (for .github/workflows/preverify.yml).
// --prepare picks one funded, fresh claim that has no attestation or cached
// result yet; --verify runs the pinned verifier outside the serialized
// research-executor lock and writes a signed preverify.json for upload as
// artifact `open-preverify-<id>`. Never registers, merges or spends gas.
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {GitHub} from '../src/github.mjs';
import {walletIntake} from '../src/wallet-intake.mjs';
import {requiresSubmittedClaim} from '../src/hosted-lean.mjs';
import {verifyOpenCheckout} from '../src/open-research.mjs';
import {readEvidenceFile} from './evidence-file.mjs';
import {openBuildPlan} from './open-build-plan.mjs';
import {MAX_COMMENT_PAGES,capTrackScope,classifyQueuePrsForCap,createSelectionCapState,openQueuePageLimit,listOpenPullRequests,loadWorkflowOpenProblem,openIndexScope,positiveId,pullRequestComments,readOpenClaimComment,requestPages,requireClaimAuthor,reserveActiveSlot,shouldHoldForCap,withChainPolicyGrace,wouldHoldEvalInReport,wouldHoldInReport} from './open-select.mjs';
import {isResearchSubmissionPr} from './intake-submission.mjs';
import {capConfig,evaluateCandidateForSelection,isTier1Claim} from '../src/intake-cap.mjs';
import {PREVERIFY_SWEEP_EVENTS,WAIT_FOR_PREVERIFY,intakeSince,failedPreverifySweep,fetchVerifiedPreverifyArtifact,listPreverifyArtifactState,listPreverifyArtifacts,preverifyArtifactName,preverifyPendingReader,preverifyStartedName,signPreverifyRejection,PREVERIFY_FILE} from './preverify-cache.mjs';
import {redactStudioSecrets,verifierRun} from './open-worker.mjs';
import {clientFor} from './runtime.mjs';
import {openClaimStillMergeable} from '../src/canonical-ancestor.mjs';
import {withStudioBatchPacing} from './batch-studio-client.mjs';

const PROTOCOL_ROOT=process.env.OPEN_MATH_VERIFIER_DIR||fileURLToPath(new URL('../',import.meta.url));
const DEFAULT_PLAN='/tmp/open-preverify-plan.json';
const MAX_SCAN=200;
const DEFAULT_STARTED='/tmp/open-preverify-started/started.json';
// A sweep asks Studio about at most this many unverified claims, so signed claims that
// were never funded cannot make one tick expensive.
export const MAX_SWEEP_FUNDING_CHECKS=20;
export const MAX_SWEEP_RETRY_CHECKS=2;
export const MAX_SWEEP_SLOTS=8;
// Pull requests whose comments the queue listing did not carry cost one request each.
export const MAX_SWEEP_COMMENT_READS=20;
// The sweep's schedule: the start of its window over the unverified claims moves once per tick.
export const SWEEP_TICK_MS=15*60_000;
// Keep the full 45-minute verifier allowance and five minutes for upload in
// a 65-minute sweep job. Only the pinned Lean image is reused.
const WARM_START_LIMIT_MS=15*60_000;
const MAX_WARM_PROBES=3;

/** The slot of a scheduled sweep job and how many slots run: {slot,slots}. Anything unreadable is one slot. */
export function sweepSlot(env={}){
 const whole=value=>/^(0|[1-9][0-9]?)$/.test(String(value??''))?Number(value):NaN;
 const slots=whole(env.PREVERIFY_SWEEP_SLOTS),slot=whole(env.PREVERIFY_SWEEP_SLOT);
 if(!(slots>=1)||!(slot>=0&&slot<slots))return {slot:0,slots:1};
 // Jobs past the limit keep their index and match no claim, instead of all taking slot 0.
 return {slot,slots:Math.min(slots,MAX_SWEEP_SLOTS)};
}
const oldest=(a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||a.id-b.id;

function sweepWindow(items,limit,tick){
 const count=Math.min(items.length,limit);
 const start=items.length>count?(tick*count)%items.length:0;
 return Array.from({length:count},(_,index)=>items[(start+index)%items.length]);
}
// Any recorded outcome means the worker already owns this claim.
const blocked=entry=>['invalid','expired','rejected','credited','dependency-audit-pending'].includes(entry.status);

const openOnClaim=(pr,claim,branch)=>pr?.state==='open'&&pr.merged===false&&pr.draft!==true&&pr.mergeable!==false&&
 pr.base?.ref===branch&&pr.head?.sha===claim.head;

// Cost hint only, mirroring openSubmissionBlobs. A claim can pass the ancestor
// window and still name a different base from its contribution's actual parent.
// Only skip an exact, unambiguous mismatch. The executor still owns the claim.
async function wrongParent(github,{claim,id},log=console){
 if(!requiresSubmittedClaim(claim.repository))return false;
 let head;
 try{head=await github.commit(claim.head);}
 catch(error){
  if(error?.code==='GITHUB_RATE_LIMIT')throw error;
  log.warn?.(`Pre-verification: could not read the signed head for ${id}; keeping the full verifier checks.`);
  return false;
 }
 if(head?.sha!==claim.head||!Array.isArray(head.parents)||
    !head.parents.every(p=>typeof p?.sha==='string'&&/^[a-f0-9]{40}$/.test(p.sha)))return false;
 if(head.parents.length===1&&head.parents[0].sha===claim.base)return false;
 log.log(`Pre-verification: skipping ${id}; the signed base is not the sole parent of the signed head. No result cached.`);
 return true;
}

/** The exact PR comment, bound to its PR author and still on its signed head. */
async function readCandidate({github,problem,comment,commentId}){
 const d=problem.deployment,prefix=`https://api.github.com/repos/${d.repository}/issues/`;
 if(comment?.id!==commentId||typeof comment.issue_url!=='string'||!comment.issue_url.startsWith(prefix))return null;
 const number=Number(comment.issue_url.slice(prefix.length));
 if(!positiveId(number))return null;
 let item;
 try{item=await readOpenClaimComment({comment,problem,commentId});}catch{return null;}
 const pr=await github.pr(number);
 try{requireClaimAuthor(item,comment,pr,d);}catch{return null;}
 return openOnClaim(pr,item.claim,d.branch)?{candidate:item,pr}:null;
}

/**
 * The scheduled sweep: a funded claim that has no pre-verification result and no run,
 * so a claim whose own run never produced one (wallet funded late, a failed or cancelled
 * run, an artifact past its retention) does not have to be built under the executor
 * lock. Slots split claims by comment id, so two slots never take the same one.
 *
 * One retry can follow a failed sweep when its marker is fresh and no result exists.
 * A claim the worker would not select (base too far behind, slug taken) is not taken.
 *
 * The cost is bounded: the queue listing, one artifact page per 100 artifacts, one run
 * list, at most MAX_SWEEP_COMMENT_READS comment reads and MAX_SWEEP_RETRY_CHECKS
 * retry probes, then at most
 * MAX_SWEEP_FUNDING_CHECKS Studio reads, up to one extra commit read per otherwise
 * eligible funded claim in addition to the usual three or four reads, and
 * the confirmation of the one taken. When more unverified claims wait than one tick may
 * ask about, the window over them starts one step further each tick, so claims that
 * were signed and never funded cannot hold the head of the line.
 */
export async function sweepPreverifyCandidate({github,problem,entries,trackEntries,readEvidence,intake,env=process.env,since=intakeSince(problem,env),slot=0,slots=1,
 state=listPreverifyArtifactState,pending=preverifyPendingReader({github,markers:async()=>new Set()}),
 mergeable=openClaimStillMergeable,retry=failedPreverifySweep,now=Date.now,log=console}){
 const d=problem.deployment;
 if(!(slot<slots)){log.log(`Sweep: slot ${slot} is past the limit of ${slots}; nothing to do.`);return null;}
 const observedAt=now();
 const known=await state({github,now:observedAt,since});
 if(!known){log.log('Sweep: the artifact list could not be read; nothing selected this time.');return null;}
 const prs=await listOpenPullRequests(github,d.branch,openQueuePageLimit(d.repository),{capFiles:capConfig(env).enabled});
 if(!prs)throw Error('Malformed PR queue');
 const cap=capConfig(env);
 const sortedPrs=[...prs].sort(oldest);
 const capState=cap.enabled?createSelectionCapState({indexEntries:trackEntries??entries,deployment:d,config:cap,now:observedAt}):null;
 const reservedPrs=new Set();
 const waiting=[],attempted=[];
 let commentReads=0,skippedReads=0,heldByCap=0;
 for(const item of sortedPrs){
  // The listing already carries what a full read would refuse: closed, draft, conflicting or another base.
  if(item.state!=='open'||item.draft===true||item.mergeable===false||item.base?.ref!==d.branch)continue;
  // B2/C11: only skip explicit non-submissions (isSubmission === false); incomplete file pages (null) stay under cap.
  const skipCapForNonSubmission=item.isSubmission===false;
  if(!Array.isArray(item._inlineComments)&&++commentReads>MAX_SWEEP_COMMENT_READS){skippedReads++;continue;}
  const comments=await pullRequestComments(github,item,MAX_COMMENT_PAGES);
  if(!comments)throw Error('Malformed comment queue');
  for(const comment of comments.sort(oldest)){
   if(typeof comment?.body!=='string'||!comment.body.startsWith('Open-Mathematics-Claim: '))continue;
   let parsed;
   try{parsed=await readOpenClaimComment({comment,problem,commentId:comment.id});}catch{continue;}
   if(parsed.claim.pr!==item.number||(positiveId(item.user?.id)&&comment.user?.id!==item.user.id))continue;
   // Results and worker-owned claims stay out of the sweep; a moved head cannot run.
   if(entries.some(e=>e.id===parsed.id))continue;
   if(typeof item.head?.sha==='string'&&item.head.sha!==parsed.claim.head)continue;
   const alreadyVerified=known.verified.has(parsed.id)&&!known.older?.has(parsed.id);
   if(alreadyVerified){
    if(cap.enabled&&!skipCapForNonSubmission&&!isTier1Claim(capState.scopedEntries,{prNumber:item.number,headSha:item.head?.sha,claimId:parsed.id,commentId:comment.id})){
     reserveActiveSlot(capState,{authorId:item.user?.id,wallet:parsed.claim.wallet,prNumber:item.number,reservedPrs,config:cap,now:observedAt});
    }
    continue;
   }
   if(cap.enabled&&!skipCapForNonSubmission){
    const evalResult=evaluateCandidateForSelection({
     authorId:item.user?.id,
     wallet:parsed.claim.wallet,
     prNumber:item.number,
     headSha:item.head?.sha??parsed.claim.head,
     claimId:parsed.id,
     commentId:comment.id,
     capState,
     config:cap,
     now:observedAt,
    });
    if(evalResult.enforcedHold){heldByCap++;continue;}
    if(wouldHoldEvalInReport(evalResult,cap)){
     log.log(`Sweep (report only): would hold PR #${item.number} (${evalResult.holdReason||'failure-lockout'}).`);
    }
   }
   if(parsed.commentId%slots!==slot)continue;
   const retrying=known.attempted.has(parsed.id);
   if(retrying&&!known.retryable.has(parsed.id))continue;
   (retrying?attempted:waiting).push({item,comment,parsed,retrying});
  }
 }
 if(heldByCap)log.log(`Sweep: held ${heldByCap} pull request${heldByCap===1?'':'s'} under the in-flight cap.`);
 if(skippedReads)log.log(`Sweep: ${skippedReads} pull requests were left out because their comments need a request each.`);
 const tick=Math.floor(observedAt/SWEEP_TICK_MS);
 const retryWindow=sweepWindow(attempted,MAX_SWEEP_RETRY_CHECKS,tick);
 const window=[...retryWindow,...sweepWindow(waiting,MAX_SWEEP_FUNDING_CHECKS-retryWindow.length,tick)];
 let canonicalHead;
 // Why each claim asked about was left, so a tick that takes nothing says why in its log.
 const left=new Map();
 const leave=reason=>{left.set(reason,(left.get(reason)||0)+1);};
 for(const [index,{item,comment,parsed,retrying}] of window.entries()){
  // A run named for this claim or its pull request is already verifying it. Other sweep
  // slots take other comment ids, so their markers are not read here.
  const active=await pending(parsed);
  if(active===true){leave('its own run is in flight');continue;}
  if(retrying&&(active!==false||!await retry({github,id:parsed.id,branch:problem.descriptor.configBranch,now:observedAt,since:known.older?.has(parsed.id)?since:null}))){
   leave('earlier sweep is not eligible for retry');continue;
  }
  if(!await intake.has(parsed)){leave('not funded');continue;}
  const pr=await github.pr(item.number);
  if(!openOnClaim(pr,parsed.claim,d.branch)){leave('pull request not open on the signed head');continue;}
  try{requireClaimAuthor(parsed,comment,pr,d);}catch{leave('comment not by the pull request author');continue;}
  canonicalHead??=await github.branchHead(d.branch);
  if(!(await mergeable({github,claim:parsed.claim,pr,canonicalHead})).ok){leave('the worker would not select it');continue;}
  if(!await needsPreverify({github,problem,candidate:parsed,authorId:pr.user.id,entries,readEvidence,since,listed:known.older?.has(parsed.id)})){leave('already attested or verified');continue;}
  if(await wrongParent(github,parsed,log)){leave('signed base is not the sole parent');continue;}
  if(retrying)log.log(`Sweep: retrying failed verification for ${parsed.id} (claim comment ${parsed.commentId}).`);
  else log.log(`Sweep: taking ${parsed.id} (claim comment ${parsed.commentId}), one of ${waiting.length} unverified claims.`);
  // Carry only the remaining identifiers from this slot's bounded FIFO
  // window. No previous verdict, signature, funding decision or PR data.
  const next=window.slice(index+1).filter(row=>!row.retrying&&row.parsed.id!==parsed.id)
   .map(({parsed:{id,commentId}})=>({id,commentId}));
  return {candidate:parsed,authorId:pr.user.id,sweep:true,next};
 }
 if(window.length)log.log(`Sweep: asked about ${window.length} of ${waiting.length+attempted.length} unverified claims; none can be taken now (${[...left].map(([reason,count])=>`${count} ${reason}`).join(', ')}).`);
 else log.log('Sweep: no claim is without a result, an earlier sweep or an index entry; nothing to do.');
 return null;
}

/** Fresh work only: a saved attestation, terminal entry or valid cached result needs nothing. */
async function needsPreverify({github,problem,candidate,authorId,entries,readEvidence,since,listed=false,checkCache=true}){
 if(entries.some(e=>e.id===candidate.id&&blocked(e)))return false;
 const report=await readEvidence(`reports/${candidate.id}.json`);
 if(report?.attestation||report?.completedAt||report?.transactions?.register)return false;
 if(checkCache){
  const cached=await fetchVerifiedPreverifyArtifact({github,problem,candidate,authorId,since:report?null:since,staleResult:WAIT_FOR_PREVERIFY});
  // A name-only shortcut can be overridden only by an authenticated old pass.
  return cached===WAIT_FOR_PREVERIFY||(!listed&&!cached);
 }
 return true;
}

export async function resolvePreverifyCandidate({github,problem,env=process.env,event={},eventName=env.GITHUB_EVENT_NAME,
 readEvidence,intake,wait=delay,sweep={}}){
 const d=problem.deployment,since=intakeSince(problem,env);
 let commentId,poll=false;
 if(env.COMMENT_ID){
  if(!/^[1-9][0-9]*$/.test(env.COMMENT_ID))return null;
  commentId=Number(env.COMMENT_ID);
 }else if(eventName==='issue_comment'&&event.action==='created'&&event.issue?.pull_request){
  const body=String(event.comment?.body||'');
  const wake=body.match(/^Open-Mathematics-Process: ([1-9][0-9]*)\s*$/);
  if(wake)commentId=Number(wake[1]);
  else if(body.startsWith('Open-Mathematics-Claim: '))commentId=event.comment?.id;
  else return null;
  poll=true;
 }else if(!PREVERIFY_SWEEP_EVENTS.includes(eventName)&&(env.PREVERIFY_OFFSET===undefined||env.PREVERIFY_OFFSET===''||!/^(0|[1-9][0-9]?)$/.test(env.PREVERIFY_OFFSET))){
  return null;
 }
 const index=await readEvidence('index.json');
 const allIndexEntries=Array.isArray(index?.entries)?index.entries:[];
 const entries=allIndexEntries.filter(e=>e&&openIndexScope(e,d));
 const cap=capConfig(env);
 const trackEntries=cap.enabled?allIndexEntries.filter(e=>e&&capTrackScope(d)(e)):entries;
 if(commentId===undefined&&PREVERIFY_SWEEP_EVENTS.includes(eventName))
  return sweepPreverifyCandidate({github,problem,entries,trackEntries,readEvidence,intake,env,since,...sweepSlot(env),...sweep});
 if(commentId!==undefined){
  if(!positiveId(commentId))return null;
  let comment;
  try{comment=await github.request(`/issues/comments/${commentId}`);}
  catch(error){if(error.message!=='GitHub 404')throw error;return null;}
  const found=await readCandidate({github,problem,comment,commentId});
  if(!found)return null;
  const {candidate,pr}=found;
  if(poll&&event.issue?.number!==candidate.claim.pr)return null;
  if(cap.enabled&&!isTier1Claim(trackEntries,{prNumber:pr.number,headSha:pr.head?.sha,claimId:candidate.id,commentId:candidate.commentId})){
   const prs=await listOpenPullRequests(github,d.branch,openQueuePageLimit(d.repository),{capFiles:cap.enabled});
   if(!prs)throw Error('Malformed PR queue');
   const allPrs=[...prs].sort(oldest);
   const listedEntry=allPrs.find(item=>item?.number===pr.number);
   let decision=null;
   if(listedEntry?.isSubmission!==false){
    let workingPrs=allPrs;
    let skipNonSub=false;
    if(!listedEntry||listedEntry.isSubmission==null){
     if(!await isResearchSubmissionPr(github,pr.number))skipNonSub=true;
     else workingPrs=listedEntry
      ?allPrs.map(item=>item?.number===pr.number?{...item,isSubmission:true,signedWallet:candidate.claim.wallet}:item)
      :[...allPrs,{...pr,isSubmission:true,signedWallet:candidate.claim.wallet}];
    }
    if(!skipNonSub){
     const nowMs=(sweep?.now??Date.now)();
     let {classification}=await classifyQueuePrsForCap({prs:workingPrs,problem,indexEntries:trackEntries,config:cap,now:nowMs});
     decision=classification.byPrNumber.get(pr.number)??null;
     if(!decision||decision.tier===1){
      const capState=createSelectionCapState({indexEntries:trackEntries,deployment:d,config:cap,now:nowMs});
      decision=evaluateCandidateForSelection({
       authorId:pr.user?.id,wallet:candidate.claim.wallet,prNumber:pr.number,headSha:pr.head?.sha??candidate.claim.head,
       claimId:candidate.id,commentId:candidate.commentId,capState,config:cap,now:nowMs,
      });
     }else if(decision.wallet?.toLowerCase()!==candidate.claim.wallet?.toLowerCase()){
      const withWallet=workingPrs.map(item=>item?.number===pr.number?{...item,signedWallet:candidate.claim.wallet}:item);
      ({classification}=await classifyQueuePrsForCap({prs:withWallet,problem,indexEntries:trackEntries,config:cap,now:nowMs}));
      decision=classification.byPrNumber.get(pr.number)??null;
     }
    }
   }
   if(shouldHoldForCap(decision,cap)){
    console.log(`Pre-verification: holding PR #${pr.number} (${candidate.id}, ${decision.holdReason||decision.openCloseReason||'account-cap'}).`);
    return null;
   }
   if(wouldHoldInReport(decision,cap)){
    console.log(`Pre-verification (report only): would hold PR #${pr.number} (${candidate.id}, ${decision.holdReason||'failure-lockout'}).`);
   }
  }
  if(!await needsPreverify({github,problem,candidate,authorId:pr.user.id,entries,readEvidence,since}))return null;
  let ready=await intake.has(candidate),waited=false;
  // The contributor may broadcast just after posting the signed comment.
  for(let attempt=0;poll&&!ready&&attempt<4;attempt++){
   waited=true;
   await wait(20000);
   ready=await intake.has(candidate);
  }
  if(!ready)return null;
  if(requiresSubmittedClaim(d.repository)){
   // A contributor can push or close the PR while the wallet request is finalizing.
   // Use the worker's ancestor rules so unrelated research merges remain eligible.
   const current=waited?await github.pr(candidate.claim.pr):pr;
   if(!openOnClaim(current,candidate.claim,d.branch)||current.user?.id!==pr.user.id||
      !(await openClaimStillMergeable({github,claim:candidate.claim,pr:current})).ok)return null;
   // Per-PR concurrency serializes comments, but a delayed wake can overlap a sweep.
   // Ignore our own comment run while looking for an active sweep marker.
   if(poll&&event.comment.id!==candidate.commentId){
    const pending=preverifyPendingReader({github,ignoreIssueComments:true});
    if(await pending(candidate))return null;
   }
   if(await wrongParent(github,candidate))return null;
  }
  return {candidate,authorId:pr.user.id};
 }
 if(env.PREVERIFY_OFFSET===undefined||env.PREVERIFY_OFFSET==='')return null;
 if(!/^(0|[1-9][0-9]?)$/.test(env.PREVERIFY_OFFSET))return null;
 const offset=Number(env.PREVERIFY_OFFSET),eligible=[];
 const prs=await listOpenPullRequests(github,d.branch,openQueuePageLimit(d.repository),{capFiles:capConfig(env).enabled});
 if(!prs)throw Error('Malformed PR queue');
 const sortedPrs=[...prs].sort(oldest);
 const offsetNow=(sweep?.now??Date.now)();
 const offsetCapState=cap.enabled?createSelectionCapState({indexEntries:trackEntries,deployment:d,config:cap,now:offsetNow}):null;
 const offsetReservedPrs=new Set();
 let scanned=0;
 for(const item of sortedPrs){
  if(item.state!=='open'||item.draft===true||item.base?.ref!==d.branch)continue;
  const skipCapForNonSubmission=item.isSubmission===false;
  const comments=await pullRequestComments(github,item,MAX_COMMENT_PAGES);
  if(!comments)throw Error('Malformed comment queue');
  let pr=null;
  for(const comment of comments.sort(oldest)){
   if(typeof comment?.body!=='string'||!comment.body.startsWith('Open-Mathematics-Claim: '))continue;
   let parsed;
   try{parsed=await readOpenClaimComment({comment,problem,commentId:comment.id});}catch{continue;}
   if(parsed.claim.pr!==item.number||(positiveId(item.user?.id)&&comment.user?.id!==item.user.id))continue;
   if(entries.some(e=>e.id===parsed.id&&blocked(e)))continue;
   if(cap.enabled&&!skipCapForNonSubmission){
    const evalResult=evaluateCandidateForSelection({
     authorId:item.user?.id,
     wallet:parsed.claim.wallet,
     prNumber:item.number,
     headSha:item.head?.sha??parsed.claim.head,
     claimId:parsed.id,
     commentId:comment.id,
     capState:offsetCapState,
     config:cap,
     now:offsetNow,
    });
    if(evalResult.enforcedHold){
     console.log(`Pre-verification: holding PR #${item.number} (${evalResult.holdReason||'account-cap'}).`);
     continue;
    }
    if(wouldHoldEvalInReport(evalResult,cap)){
     console.log(`Pre-verification (report only): would hold PR #${item.number} (${evalResult.holdReason||'failure-lockout'}).`);
    }
   }
   if(++scanned>MAX_SCAN)return eligible[offset]||null;
   pr??=await github.pr(item.number);
   if(!openOnClaim(pr,parsed.claim,d.branch))continue;
   try{requireClaimAuthor(parsed,comment,pr,d);}catch{continue;}
   const artifacts=await listPreverifyArtifacts({github,id:parsed.id});
   if(artifacts.length&&(since===null||artifacts.every(a=>Date.parse(a.created_at)>=since))){
    if(cap.enabled&&!skipCapForNonSubmission&&!isTier1Claim(offsetCapState.scopedEntries,{prNumber:item.number,headSha:item.head?.sha,claimId:parsed.id,commentId:comment.id})){
     reserveActiveSlot(offsetCapState,{authorId:item.user?.id,wallet:parsed.claim.wallet,prNumber:item.number,reservedPrs:offsetReservedPrs,config:cap,now:offsetNow});
    }
    continue;
   }
   if(!await needsPreverify({github,problem,candidate:parsed,authorId:pr.user.id,entries,readEvidence,
    since,listed:artifacts.length>0,checkCache:artifacts.length>0}))continue;
   if(!await intake.has(parsed))continue;
   eligible.push({candidate:parsed,authorId:pr.user.id});
   if(eligible.length>offset)return eligible[offset];
  }
 }
 return eligible[offset]||null;
}

function output(env,text){
 if(!env.GITHUB_OUTPUT)throw Error('GitHub output file required');
 fs.appendFileSync(env.GITHUB_OUTPUT,text);
}

function warmTimeLeft(env,now,reserveMs=0){
 const age=now()-Number(env.PREVERIFY_SWEEP_STARTED_AT)*1000;
 return age>=0&&age+reserveMs<WARM_START_LIMIT_MS;
}

// One extra REST read per automatic selection, shared by all pages and
// candidates. Retry the failed GET itself, never the sweep or an upload.
export function preverifyGitHub({mode,env=process.env,wait=delay,now=Date.now,warn=console.warn,...options}){
 if(mode!=='--prepare'||!PREVERIFY_SWEEP_EVENTS.includes(env.GITHUB_EVENT_NAME)||env.COMMENT_ID||env.PREVERIFY_OFFSET)
  return new GitHub({...options,maxRateLimitRetries:0});
 const backoffMs=2000;
 // Leave room for GitHub.request's full 15-second timeout on warm rounds.
 const timeLeft=extra=>env.PREVERIFY_WARM_NEXT===undefined||warmTimeLeft(env,now,extra+15_000);
 class SweepGitHub extends GitHub {
  #retried=false;
  async request(path,options={}){
   const {method='GET',body,maxResponseBytes}=options;
   if(method!=='GET'||body!==undefined)return super.request(path,options);
   const get=()=>super.request(path,{method:'GET',maxResponseBytes});
   try{return await get();}
   catch(error){
    if(this.#retried||error?.message!=='GitHub 503'||error.code||!timeLeft(backoffMs))throw error;
    this.#retried=true;
    warn('Sweep: GitHub 503. Retrying one read in 2 seconds.');
    await wait(backoffMs);
    if(!timeLeft(0))throw error;
    return get();
   }
  }
 }
 return new SweepGitHub({...options,maxRateLimitRetries:0});
}

// Hints from the first scan are never authority. Re-fetch the exact signed
// comment and the current head in a fresh process, and stop on ambiguity.
async function warmSweep({env,github,problem,readEvidence,intake,now,
 pending=preverifyPendingReader({github,markers:async()=>new Set()}),mergeable=openClaimStillMergeable}){
 const d=problem.deployment,image=env.TRUSTED_LEAN_IMAGE,since=intakeSince(problem,env);
 if(!PREVERIFY_SWEEP_EVENTS.includes(env.GITHUB_EVENT_NAME)||env.GITHUB_REF!=='refs/heads/main'||
   env.COMMENT_ID||env.PREVERIFY_OFFSET||env.GITHUB_REPOSITORY!==d.repository||!requiresSubmittedClaim(d.repository)||
   ![7,8].includes(problem.policy.version)||problem.policy.checker==='equivalence-ratchet-v1'||
   !/^(?:[A-Za-z0-9][A-Za-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$/.test(image)||problem.policy.image&&image!==problem.policy.image||
   !/^[234]$/.test(env.PREVERIFY_WARM_ROUND)||!warmTimeLeft(env,now))return null;
 const {slot,slots}=sweepSlot(env);
 if(slot>=slots||String(slot)!==env.PREVERIFY_SWEEP_SLOT||String(slots)!==env.PREVERIFY_SWEEP_SLOTS)return null;
 const hints=JSON.parse(env.PREVERIFY_WARM_NEXT);
 if(!Array.isArray(hints)||!hints.length||hints.length>=MAX_SWEEP_FUNDING_CHECKS)return null;
 if(!/^[a-f0-9]{40}$/.test(env.GITHUB_SHA)||await github.branchHead('main')!==env.GITHUB_SHA)return null;
 const index=await readEvidence('index.json');
 if(!Array.isArray(index?.entries))return null;
 const cap=capConfig(env);
 const trackEntries=cap.enabled?index.entries.filter(e=>e&&capTrackScope(d)(e)):null;
 const capState=cap.enabled?createSelectionCapState({indexEntries:trackEntries,deployment:d,config:cap,now:now()}):null;
 for(const [i,{commentId,id}] of hints.slice(0,MAX_WARM_PROBES).entries()){
  if(!warmTimeLeft(env,now)||!positiveId(commentId)||commentId%slots!==slot)return null;
  if(index.entries.some(entry=>entry.id===id))continue;
  let comment;
  try{comment=await github.request(`/issues/comments/${commentId}`);}
  catch(error){if(error.message==='GitHub 404')continue;throw error;}
  const found=await readCandidate({github,problem,comment,commentId});
  if(!found||found.candidate.id!==id)continue;
  const {candidate,pr}=found;
  // C13: re-check hinted claim against current cap/lockout state before starting the warm round.
  if(cap.enabled){
   const evalResult=evaluateCandidateForSelection({
    authorId:pr.user?.id,
    wallet:candidate.claim.wallet,
    prNumber:pr.number,
    headSha:pr.head?.sha??candidate.claim.head,
    claimId:candidate.id,
    commentId:candidate.commentId,
    capState,
    config:cap,
    now:now(),
   });
   if(evalResult.enforcedHold){
    console.log(`Sweep: holding warm follow-up PR #${pr.number} (${candidate.id}, ${evalResult.holdReason||'account-cap'}).`);
    continue;
   }
   if(wouldHoldEvalInReport(evalResult,cap)){
    console.log(`Sweep (report only): would hold warm follow-up PR #${pr.number} (${candidate.id}, ${evalResult.holdReason||'failure-lockout'}).`);
   }
  }
  if(await pending(candidate)!==false||!await intake.has(candidate))continue;
  if(!(await mergeable({github,claim:candidate.claim,pr})).ok)continue;
  // A continuation never retries a sweep. A marker from before the cutoff
  // can be disregarded only with the old signed pass that sweep produced.
  let clear=true,priorMarker=false,priorResult=false;
  for(const name of [preverifyStartedName(id),preverifyArtifactName(id)]){
   const page=await github.request(`/actions/artifacts?name=${encodeURIComponent(name)}&per_page=1`);
   if(page?.total_count===0&&Array.isArray(page.artifacts)&&!page.artifacts.length)continue;
   const newest=page?.artifacts?.[0];
   if(since===null||newest?.name!==name||!(Date.parse(newest.created_at)<since)){clear=false;break;}
   if(name===preverifyStartedName(id))priorMarker=true;else priorResult=true;
  }
  if(!clear||(priorMarker&&!priorResult))continue;
  if(!await needsPreverify({github,problem,candidate,authorId:pr.user.id,entries:index.entries,readEvidence,
   since,listed:priorResult,checkCache:priorResult}))continue;
  if(await wrongParent(github,candidate))continue;
  return {candidate,authorId:pr.user.id,sweep:true,next:hints.slice(i+1).filter(row=>row.id!==id)};
 }
 return null;
}

export async function prepare({env=process.env,github,problem,event,readEvidence,intake,buildPlan=openBuildPlan,wait,sweep,now=Date.now}={}){
 const warm=env.PREVERIFY_WARM_NEXT!==undefined;
 const selected=warm?await warmSweep({github,problem,env,readEvidence,intake,now,...sweep}):
  await resolvePreverifyCandidate({github,problem,env,event,readEvidence,intake,wait,sweep});
 if(!selected){
  if(warm)console.log('Sweep: no eligible follow-up within this slot and time budget.');
  output(env,'ready=false\n');return null;
 }
 const {candidate,authorId}=selected;
 const plan=await buildPlan({github,problem,candidate});
 const needsLean=plan.needs_lean!==false,needsRatchet=plan.needs_ratchet===true;
 if(warm&&(!needsLean||needsRatchet||!warmTimeLeft(env,now))){output(env,'ready=false\n');return null;}
 if(warm){
  fs.mkdirSync(path.dirname(env.PREVERIFY_PLAN_FILE),{mode:0o700});
  console.log(`Sweep: warm claim ${env.PREVERIFY_WARM_ROUND}/4, ${candidate.id} (comment ${candidate.commentId}).`);
 }
 fs.writeFileSync(env.PREVERIFY_PLAN_FILE||DEFAULT_PLAN,JSON.stringify({candidate,authorId}),{mode:0o600,flag:'wx'});
 if(selected.sweep===true){
  // Uploaded as `open-preverify-started-<id>`: the worker reads it to see which claim this run took.
  const started=env.PREVERIFY_STARTED_FILE||DEFAULT_STARTED;
  fs.mkdirSync(path.dirname(started),{recursive:true});
  fs.writeFileSync(started,JSON.stringify({version:1,id:candidate.id,comment_id:candidate.commentId}));
 }
 output(env,`ready=true\nid=${candidate.id}\ncomment_id=${candidate.commentId}\nneeds_lean=${needsLean}\nneeds_ratchet=${needsRatchet}\nsweep=${selected.sweep===true}\n`);
 if(selected.sweep&&needsLean&&!needsRatchet&&selected.next?.length&&warmTimeLeft(env,now)&&env.PREVERIFY_WARM_ROUND!=='4')
  output(env,`next=${JSON.stringify(selected.next)}\n`);
 return selected;
}

export const cacheableRejection=error=>error?.code==='DEPENDENCY_AUDIT_LIMIT'||
 /Proof verifier rejected: Isolated (ratchet )?verifier rejected:/.test(String(error?.message));

export async function verify({env=process.env,github,problem,run=verifierRun}={}){
 const {candidate,authorId}=JSON.parse(fs.readFileSync(env.PREVERIFY_PLAN_FILE||DEFAULT_PLAN,'utf8'));
 const pr=await github.pr(candidate.claim.pr);
 if(!openOnClaim(pr,candidate.claim,problem.deployment.branch)||pr.user?.id!==authorId){
  console.log('PR changed before pre-verification; nothing cached.');
  return null;
 }
 const outDir=env.PREVERIFY_OUT_DIR;
 if(!outDir)throw Error('PREVERIFY_OUT_DIR required');
 fs.mkdirSync(outDir,{recursive:true});
 const file=path.join(outDir,PREVERIFY_FILE);
 let envelope;
 try{
  const attestation=await run(problem,candidate,PROTOCOL_ROOT,env);
  envelope={version:1,id:candidate.id,ok:true,attestation};
 }catch(error){
  // Cache only rejections fixed by immutable bytes and already-verified dependencies.
  // State-dependent failures (uncredited upstream, PR state, ratchet frontier,
  // transport) leave no artifact so the worker reruns fresh on its turn.
  if(!cacheableRejection(error)){
   const message=redactStudioSecrets(error?.message);
   if(/Dependency must be credited/.test(String(error?.message))){
    console.log(`Pre-verification deferred for ${candidate.id}: ${message}; nothing cached.`);
    return null;
   }
   throw error;
  }
  const signed=await signPreverifyRejection({verifierKey:env.VERIFIER_SIGNING_KEY,problem,candidate,authorId,
   code:error.code,error:redactStudioSecrets(error.message)});
  envelope={version:1,id:candidate.id,ok:false,...signed};
 }
 fs.writeFileSync(file,JSON.stringify(envelope));
 console.log(`Pre-verification ${envelope.ok?'passed':'rejected'} for ${candidate.id}; wrote ${file}.`);
 return envelope;
}

async function main(){
 const mode=process.argv[2];
 if(!['--prepare','--verify'].includes(mode))throw Error('Usage: open-preverify.mjs --prepare|--verify');
 const loaded=loadWorkflowOpenProblem(process.env);
 verifyOpenCheckout(loaded,PROTOCOL_ROOT);
 if(mode==='--prepare'&&process.env.PREVERIFY_WARM_NEXT!==undefined&&!warmTimeLeft(process.env,Date.now)){
  output(process.env,'ready=false\n');
  console.log('Sweep: preserving verifier and upload time; no more claims.');
  return;
 }
 const github=preverifyGitHub({mode,repository:loaded.deployment.repository,token:process.env.GITHUB_TOKEN});
 const reader=withStudioBatchPacing(clientFor());
 const problem=await withChainPolicyGrace(loaded,reader);
 if(mode==='--verify')return verify({github,problem});
 const event=process.env.GITHUB_EVENT_PATH?JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH,'utf8')):{};
 const readEvidence=async file=>(await readEvidenceFile(github,file))?.data??null;
 return prepare({github,problem,event,readEvidence,intake:walletIntake(problem,reader)});
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main().catch(error=>{
  console.error(redactStudioSecrets(error?.message));
  process.exitCode=1;
 });
}
