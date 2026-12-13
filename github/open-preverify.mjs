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
import {MAX_COMMENT_PAGES,openQueuePageLimit,listOpenPullRequests,loadWorkflowOpenProblem,openIndexScope,positiveId,pullRequestComments,readOpenClaimComment,requestPages,requireClaimAuthor,withChainPolicyGrace} from './open-select.mjs';
import {PREVERIFY_SWEEP_EVENTS,failedPreverifySweep,fetchVerifiedPreverifyArtifact,listPreverifyArtifactState,listPreverifyArtifacts,listPreverifyInFlight,preverifyPendingReader,signPreverifyRejection,sweepMarkers,PREVERIFY_FILE} from './preverify-cache.mjs';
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
 * MAX_SWEEP_FUNDING_CHECKS Studio reads, three or four reads for each funded claim and
 * the confirmation of the one taken. When more unverified claims wait than one tick may
 * ask about, the window over them starts one step further each tick, so claims that
 * were signed and never funded cannot hold the head of the line.
 */
export async function sweepPreverifyCandidate({github,problem,entries,readEvidence,intake,slot=0,slots=1,
 state=listPreverifyArtifactState,pending=preverifyPendingReader({github,markers:async()=>new Set()}),
 mergeable=openClaimStillMergeable,retry=failedPreverifySweep,now=Date.now,log=console}){
 const d=problem.deployment;
 if(!(slot<slots)){log.log(`Sweep: slot ${slot} is past the limit of ${slots}; nothing to do.`);return null;}
 const observedAt=now();
 const known=await state({github,now:observedAt});
 if(!known){log.log('Sweep: the artifact list could not be read; nothing selected this time.');return null;}
 const prs=await listOpenPullRequests(github,d.branch,openQueuePageLimit(d.repository));
 if(!prs)throw Error('Malformed PR queue');
 const waiting=[],attempted=[];
 let commentReads=0,skippedReads=0;
 for(const item of prs.sort(oldest)){
  // The listing already carries what a full read would refuse: closed, draft, conflicting or another base.
  if(item.state!=='open'||item.draft===true||item.mergeable===false||item.base?.ref!==d.branch)continue;
  if(!Array.isArray(item._inlineComments)&&++commentReads>MAX_SWEEP_COMMENT_READS){skippedReads++;continue;}
  const comments=await pullRequestComments(github,item,MAX_COMMENT_PAGES);
  if(!comments)throw Error('Malformed comment queue');
  for(const comment of comments.sort(oldest)){
   if(typeof comment?.body!=='string'||!comment.body.startsWith('Open-Mathematics-Claim: '))continue;
   let parsed;
   try{parsed=await readOpenClaimComment({comment,problem,commentId:comment.id});}catch{continue;}
   if(parsed.commentId%slots!==slot)continue;
   // Results and worker-owned claims stay out of the sweep; a moved head cannot run.
   if(known.verified.has(parsed.id)||entries.some(e=>e.id===parsed.id))continue;
   if(typeof item.head?.sha==='string'&&item.head.sha!==parsed.claim.head)continue;
   const retrying=known.attempted.has(parsed.id);
   if(retrying&&!known.retryable.has(parsed.id))continue;
   (retrying?attempted:waiting).push({item,comment,parsed,retrying});
  }
 }
 if(skippedReads)log.log(`Sweep: ${skippedReads} pull requests were left out because their comments need a request each.`);
 const tick=Math.floor(observedAt/SWEEP_TICK_MS);
 const retryWindow=sweepWindow(attempted,MAX_SWEEP_RETRY_CHECKS,tick);
 const window=[...retryWindow,...sweepWindow(waiting,MAX_SWEEP_FUNDING_CHECKS-retryWindow.length,tick)];
 let canonicalHead;
 // Why each claim asked about was left, so a tick that takes nothing says why in its log.
 const left=new Map();
 const leave=reason=>{left.set(reason,(left.get(reason)||0)+1);};
 for(const {item,comment,parsed,retrying} of window){
  // A run named for this claim or its pull request is already verifying it. Other sweep
  // slots take other comment ids, so their markers are not read here.
  const active=await pending(parsed);
  if(active===true){leave('its own run is in flight');continue;}
  if(retrying&&(active!==false||!await retry({github,id:parsed.id,branch:problem.descriptor.configBranch,now:observedAt}))){
   leave('earlier sweep is not eligible for retry');continue;
  }
  if(!await intake.has(parsed)){leave('not funded');continue;}
  const pr=await github.pr(item.number);
  if(!openOnClaim(pr,parsed.claim,d.branch)){leave('pull request not open on the signed head');continue;}
  try{requireClaimAuthor(parsed,comment,pr,d);}catch{leave('comment not by the pull request author');continue;}
  canonicalHead??=await github.branchHead(d.branch);
  if(!(await mergeable({github,claim:parsed.claim,pr,canonicalHead})).ok){leave('the worker would not select it');continue;}
  if(!await needsPreverify({github,problem,candidate:parsed,authorId:pr.user.id,entries,readEvidence})){leave('already attested or verified');continue;}
  if(retrying)log.log(`Sweep: retrying failed verification for ${parsed.id} (claim comment ${parsed.commentId}).`);
  else log.log(`Sweep: taking ${parsed.id} (claim comment ${parsed.commentId}), one of ${waiting.length} unverified claims.`);
  return {candidate:parsed,authorId:pr.user.id,sweep:true};
 }
 if(window.length)log.log(`Sweep: asked about ${window.length} of ${waiting.length+attempted.length} unverified claims; none can be taken now (${[...left].map(([reason,count])=>`${count} ${reason}`).join(', ')}).`);
 else log.log('Sweep: no claim is without a result, an earlier sweep or an index entry; nothing to do.');
 return null;
}

/** Fresh work only: a saved attestation, terminal entry or valid cached result needs nothing. */
async function needsPreverify({github,problem,candidate,authorId,entries,readEvidence,checkCache=true}){
 if(entries.some(e=>e.id===candidate.id&&blocked(e)))return false;
 const report=await readEvidence(`reports/${candidate.id}.json`);
 if(report?.attestation||report?.completedAt||report?.transactions?.register)return false;
 if(checkCache&&await fetchVerifiedPreverifyArtifact({github,problem,candidate,authorId}))return false;
 return true;
}

export async function resolvePreverifyCandidate({github,problem,env=process.env,event={},eventName=env.GITHUB_EVENT_NAME,
 readEvidence,intake,wait=delay,sweep={}}){
 const d=problem.deployment;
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
 const entries=(Array.isArray(index?.entries)?index.entries:[]).filter(e=>e&&openIndexScope(e,d));
 if(commentId===undefined&&PREVERIFY_SWEEP_EVENTS.includes(eventName))
  return sweepPreverifyCandidate({github,problem,entries,readEvidence,intake,...sweepSlot(env),...sweep});
 if(commentId!==undefined){
  if(!positiveId(commentId))return null;
  let comment;
  try{comment=await github.request(`/issues/comments/${commentId}`);}
  catch(error){if(error.message!=='GitHub 404')throw error;return null;}
  const found=await readCandidate({github,problem,comment,commentId});
  if(!found)return null;
  const {candidate,pr}=found;
  if(poll&&event.issue?.number!==candidate.claim.pr)return null;
  if(!await needsPreverify({github,problem,candidate,authorId:pr.user.id,entries,readEvidence}))return null;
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
    const active=await listPreverifyInFlight({github});
    if(active.comments.has(candidate.commentId)||
       (await sweepMarkers({github,runs:active.sweeps})).has(candidate.id))return null;
   }
  }
  return {candidate,authorId:pr.user.id};
 }
 if(env.PREVERIFY_OFFSET===undefined||env.PREVERIFY_OFFSET==='')return null;
 if(!/^(0|[1-9][0-9]?)$/.test(env.PREVERIFY_OFFSET))return null;
 const offset=Number(env.PREVERIFY_OFFSET),eligible=[];
 const prs=await listOpenPullRequests(github,d.branch,openQueuePageLimit(d.repository));
 if(!prs)throw Error('Malformed PR queue');
 let scanned=0;
 for(const item of prs.sort(oldest)){
  if(item.state!=='open'||item.draft===true||item.base?.ref!==d.branch)continue;
  const comments=await pullRequestComments(github,item,MAX_COMMENT_PAGES);
  if(!comments)throw Error('Malformed comment queue');
  let pr=null;
  for(const comment of comments.sort(oldest)){
   if(typeof comment?.body!=='string'||!comment.body.startsWith('Open-Mathematics-Claim: '))continue;
   let parsed;
   try{parsed=await readOpenClaimComment({comment,problem,commentId:comment.id});}catch{continue;}
   if(entries.some(e=>e.id===parsed.id&&blocked(e)))continue;
   if(++scanned>MAX_SCAN)return eligible[offset]||null;
   pr??=await github.pr(item.number);
   if(!openOnClaim(pr,parsed.claim,d.branch))continue;
   try{requireClaimAuthor(parsed,comment,pr,d);}catch{continue;}
   // Any live artifact (even one still being uploaded by a sibling job) means skip.
   if((await listPreverifyArtifacts({github,id:parsed.id})).length)continue;
   if(!await needsPreverify({github,problem,candidate:parsed,authorId:pr.user.id,entries,readEvidence,checkCache:false}))continue;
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

export async function prepare({env=process.env,github,problem,event,readEvidence,intake,buildPlan=openBuildPlan,wait,sweep}={}){
 const selected=await resolvePreverifyCandidate({github,problem,env,event,readEvidence,intake,wait,sweep});
 if(!selected){output(env,'ready=false\n');return null;}
 const {candidate,authorId}=selected;
 const plan=await buildPlan({github,problem,candidate});
 const needsLean=plan.needs_lean!==false,needsRatchet=plan.needs_ratchet===true;
 fs.writeFileSync(env.PREVERIFY_PLAN_FILE||DEFAULT_PLAN,JSON.stringify({candidate,authorId}),{mode:0o600});
 if(selected.sweep===true){
  // Uploaded as `open-preverify-started-<id>`: the worker reads it to see which claim this run took.
  const started=env.PREVERIFY_STARTED_FILE||DEFAULT_STARTED;
  fs.mkdirSync(path.dirname(started),{recursive:true});
  fs.writeFileSync(started,JSON.stringify({version:1,id:candidate.id,comment_id:candidate.commentId}));
 }
 output(env,`ready=true\nid=${candidate.id}\ncomment_id=${candidate.commentId}\nneeds_lean=${needsLean}\nneeds_ratchet=${needsRatchet}\nsweep=${selected.sweep===true}\n`);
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
  const attestation=await run(problem,candidate,PROTOCOL_ROOT);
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
 const github=new GitHub({repository:loaded.deployment.repository,token:process.env.GITHUB_TOKEN});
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
