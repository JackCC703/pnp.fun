// Opening-gate in-flight cap check for `.github/workflows/intake-cap.yml`.
// Runs on `pull_request_target` (opened/reopened) without checking out contributor code.
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {recoverMessageAddress} from 'viem';
import {GitHub} from '../src/github.mjs';
import {loadOpenProblem} from '../src/open-research.mjs';
import {digest,message} from '../src/security.mjs';
import {capConfig,classifyOpenPrsForCap,formatCapCloseComment} from '../src/intake-cap.mjs';
import {readEvidenceFile} from './evidence-file.mjs';
import {listOpenPrSummaries,openQueuePageLimit} from './open-select.mjs';

import {currentResearchHead,isResearchSubmissionPr} from './intake-submission.mjs';
export {isResearchSubmissionPr};
const positiveId=value=>Number.isSafeInteger(value)&&value>0;
const oneLine=err=>String(err?.message||err).replace(/[\r\n%]+/g,' ').slice(0,240);
const CLAIM_PREFIX=/^Open-Mathematics-Claim: ([a-f0-9]{64})\r?\n```json\r?\n([\s\S]+?)\r?\n```\s*$/;
const MAX_CLAIM_COMMENT_PAGES=3;
export const MIN_GRAPHQL_RATE_LIMIT_REMAINING=500;
const RATE_LIMIT_QUERY='query{rateLimit{remaining limit resetAt}}';

export async function readGraphqlRateLimit(github){
 if(typeof github?.graphql==='function'&&github.token){
  try{
   const data=await github.graphql(RATE_LIMIT_QUERY,{});
   const rl=data?.rateLimit;
   if(rl&&Number.isSafeInteger(rl.remaining)){
    return {
     remaining:rl.remaining,
     limit:Number.isSafeInteger(rl.limit)?rl.limit:null,
     resetAt:typeof rl.resetAt==='string'?rl.resetAt:null,
    };
   }
  }catch{
   // Best-effort budget check; fail open if unavailable.
  }
 }
 if(github?.rate?.resource==='graphql'&&Number.isSafeInteger(github.rate.remaining)){
  return {
   remaining:github.rate.remaining,
   limit:Number.isSafeInteger(github.rate.limit)?github.rate.limit:null,
   resetAt:Number.isSafeInteger(github.rate.reset)?new Date(github.rate.reset*1000).toISOString():null,
  };
 }
 return null;
}

/**
 * Cryptographically verify whether a single PR comment is an author-signed
 * `Open-Mathematics-Claim:` bound to `(prNumber, headSha)` (and `repository`
 * when provided). Returns `{ wallet, claim, commentId }` or `null`.
 */
export async function verifyAuthorClaimComment({comment,prNumber,headSha,authorId,repository=null}){
 if(!positiveId(prNumber)||!positiveId(authorId)||!/^[a-f0-9]{40}$/.test(headSha||''))return null;
 const commentAuthorId=comment?.author?.databaseId??comment?.user?.id??null;
 if(!positiveId(commentAuthorId)||commentAuthorId!==authorId)return null;
 const body=comment?.body;
 if(typeof body!=='string'||body.length>20000)return null;
 const match=body.match(CLAIM_PREFIX);
 if(!match)return null;
 let envelope;
 try{envelope=JSON.parse(match[2]);}catch{return null;}
 if(!envelope||typeof envelope!=='object'||Array.isArray(envelope))return null;
 const {claim,signature}=envelope;
 if(!claim||typeof claim!=='object'||Array.isArray(claim))return null;
 if(typeof signature!=='string'||!/^0x[0-9a-fA-F]{130}$/.test(signature))return null;
 if(!Number.isSafeInteger(claim.version)||claim.version<1)return null;
 if(claim.pr!==prNumber||claim.head!==headSha)return null;
 if(repository&&claim.repository!==repository)return null;
 if(typeof claim.wallet!=='string'||!/^0x[0-9a-fA-F]{40}$/.test(claim.wallet)||/^0x0{40}$/i.test(claim.wallet))return null;
 if(digest(claim)!==match[1])return null;
 let signer;
 try{signer=await recoverMessageAddress({message:message(claim),signature});}catch{return null;}
 if(signer.toLowerCase()!==claim.wallet.toLowerCase())return null;
 return {
  wallet:claim.wallet.toLowerCase(),
  claim,
  commentId:comment.databaseId??comment.id??null,
 };
}

/**
 * Check live PR comments via REST for a cryptographically verified author-signed
 * claim on `(pr.number, pr.headSha)`. Fails closed (returns `true`) if comment
 * pagination is truncated or malformed so a claimed PR is never closed.
 */
export async function hasVerifiedAuthorClaim(github,pr,{repository=null,maxPages=MAX_CLAIM_COMMENT_PAGES}={}){
 if(!positiveId(pr?.number)||!positiveId(pr?.authorId)||!/^[a-f0-9]{40}$/.test(pr?.headSha||''))return false;
 for(let page=1;page<=maxPages;page++){
  const batch=await github.request(`/issues/${pr.number}/comments?per_page=100&page=${page}`);
  if(!Array.isArray(batch))return true;
  for(const comment of batch){
   if(await verifyAuthorClaimComment({
    comment,
    prNumber:pr.number,
    headSha:pr.headSha,
    authorId:pr.authorId,
    repository,
   }))return true;
  }
  if(batch.length<100)return false;
 }
 // Reached page cap with full pages: fail closed so we never close a potentially claimed PR.
 return true;
}

export function loadIntakeCapProblem(env=process.env){
 const dir=env.OPEN_PROBLEM_DIR||env.OPEN_MATH_PROBLEM_DIR;
 if(!dir)throw Error('Reviewed problem directory required (OPEN_PROBLEM_DIR)');
 const problem=loadOpenProblem(dir);
 const expectedRef=`refs/heads/${problem.descriptor.branch}`;
 if(env.GITHUB_REF!==expectedRef)
  throw Error(`Intake cap requires GITHUB_REF=${expectedRef}, got ${env.GITHUB_REF||'(unset)'}`);
 if(env.GITHUB_REPOSITORY&&env.GITHUB_REPOSITORY!==problem.descriptor.repository)
  throw Error(`Intake cap repository mismatch: expected ${problem.descriptor.repository}, got ${env.GITHUB_REPOSITORY}`);
 return problem;
}

function normalizeEventPr(pr,now){
 return {
  number:pr.number,
  id:pr.id??null,
  createdAt:pr.created_at??pr.createdAt??new Date(now).toISOString(),
  headSha:pr.head?.sha??pr.headSha??null,
  authorId:pr.user?.id??pr.authorId??null,
  authorLogin:pr.user?.login??pr.authorLogin??null,
  isDraft:Boolean(pr.draft??pr.isDraft),
 };
}

function decisionForPr(byPrNumber,prNumber){
 if(byPrNumber instanceof Map)return byPrNumber.get(prNumber)??null;
 if(byPrNumber&&typeof byPrNumber==='object')return byPrNumber[prNumber]??byPrNumber[String(prNumber)]??null;
 return null;
}

export async function evaluateOpenPrCap({
 github,
 problem,
 pr,
 config,
 listOpenPrs,
 readIndex,
 checkSubmissionFiles,
 checkClaimed,
 checkRateLimit,
 now=Date.now(),
 log=console,
}){
 if(!config?.enabled){
  log.log(JSON.stringify({event:'intake-cap',action:'disabled',pr:pr?.number??null}));
  return {action:'disabled',pr:pr?.number??null};
 }
 const targetBranch=problem.descriptor.branch;
 const baseRef=pr?.base?.ref??pr?.baseRef??null;
 if(!positiveId(pr?.number)||pr.state!=='open'||baseRef!==targetBranch){
  log.log(JSON.stringify({event:'intake-cap',action:'skip',reason:'not-open-or-wrong-base',pr:pr?.number??null,state:pr?.state??null,baseRef}));
  return {action:'skip',reason:'not-open-or-wrong-base',pr:pr?.number??null};
 }

 const currentPr=normalizeEventPr(pr,now);
 const repository=problem.descriptor.repository;
 const [owner,repo]=repository.split('/');
 const maxPrs=openQueuePageLimit(repository)*100;
 const fetchPrs=listOpenPrs??(()=>listOpenPrSummaries(github,{owner,repo,baseRefName:targetBranch,maxPrs}));
 const fetchIndex=readIndex??(async()=>(await readEvidenceFile(github,'index.json'))?.data??null);
 const verifySubmission=checkSubmissionFiles??(prNumber=>isResearchSubmissionPr(github,prNumber));
 const isClaimed=checkClaimed??(targetPr=>hasVerifiedAuthorClaim(github,targetPr,{repository}));
 const fetchRateLimit=checkRateLimit??(()=>readGraphqlRateLimit(github));

 let rateLimit=await fetchRateLimit(github);
 if(rateLimit&&Number.isSafeInteger(rateLimit.remaining)&&rateLimit.remaining<MIN_GRAPHQL_RATE_LIMIT_REMAINING){
  log.warn(`::warning::Intake cap skipped to protect worker GraphQL quota (remaining=${rateLimit.remaining}, min=${MIN_GRAPHQL_RATE_LIMIT_REMAINING})`);
  log.log(JSON.stringify({event:'intake-cap',action:'skip-rate-limit',pr:currentPr.number,rateLimit}));
  return {action:'skip-rate-limit',pr:currentPr.number,rateLimit};
 }

 const [listedResult,indexData]=await Promise.all([fetchPrs(),fetchIndex()]);
 const {prs:listedPrs,truncated,rateLimit:listedRateLimit}=listedResult||{};
 if(listedRateLimit&&Number.isSafeInteger(listedRateLimit.remaining)){
  rateLimit=listedRateLimit;
 }
 if(rateLimit&&Number.isSafeInteger(rateLimit.remaining)&&rateLimit.remaining<MIN_GRAPHQL_RATE_LIMIT_REMAINING){
  log.warn(`::warning::Intake cap skipped after listing to protect worker GraphQL quota (remaining=${rateLimit.remaining}, min=${MIN_GRAPHQL_RATE_LIMIT_REMAINING})`);
  log.log(JSON.stringify({event:'intake-cap',action:'skip-rate-limit',pr:currentPr.number,rateLimit}));
  return {action:'skip-rate-limit',pr:currentPr.number,rateLimit};
 }

 // Filter before ranking. REST pull summaries carry no file evidence; incomplete (null) file pages stay out of cap enforcement.
 const all=Array.isArray(listedPrs)?listedPrs:[];
 const listed=all.find(item=>item?.number===currentPr.number);
 const prs=all.filter(item=>item?.isSubmission===true);
 let submissionVerified=false;
 let headVerified=false;
 if(listed&&listed.headSha!==currentPr.headSha)return {action:'skip-stale',pr:currentPr.number};
 if(listed?.isSubmission===false)return {action:'skip-non-submission',pr:currentPr.number};
 if(listed?.isSubmission===null){
  log.log(JSON.stringify({event:'intake-cap',action:'skip-incomplete-files',pr:currentPr.number,authorId:currentPr.authorId,authorLogin:currentPr.authorLogin,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{})}));
  return {action:'skip-incomplete-files',pr:currentPr.number,truncated:Boolean(truncated)};
 }
 if(listed?.isSubmission!==true){
  // GitHub may not have indexed the event yet. Check only this PR.
  const verified=await verifySubmission(currentPr.number);
  if(verified===null){
   log.log(JSON.stringify({event:'intake-cap',action:'skip-incomplete-files',pr:currentPr.number,authorId:currentPr.authorId,authorLogin:currentPr.authorLogin,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{})}));
   return {action:'skip-incomplete-files',pr:currentPr.number,truncated:Boolean(truncated)};
  }
  if(!verified)return {action:'skip-non-submission',pr:currentPr.number};
  submissionVerified=true;
  if(!await currentResearchHead(github,currentPr,targetBranch))return {action:'skip-stale',pr:currentPr.number};
  headVerified=true;
  prs.push(currentPr);
 }

 const indexEntries=Array.isArray(indexData?.entries)?indexData.entries:Array.isArray(indexData)?indexData:[];
 const classification=classifyOpenPrsForCap({
  prs,
  indexEntries,
  deployment:problem.deployment,
  config,
  now,
 });
 const decision=decisionForPr(classification?.byPrNumber,currentPr.number);

 // Fail-open: when not provably over cap / pool / locked out (including on truncated listings), never close.
 if(!decision?.overCapAtOpen){
  const summary={
   event:'intake-cap',
   action:'allow',
   pr:currentPr.number,
   authorId:currentPr.authorId,
   authorLogin:currentPr.authorLogin,
   truncated:Boolean(truncated),
   ...(rateLimit?{rateLimit}:{}),
  };
  log.log(JSON.stringify(summary));
  return {action:'allow',pr:currentPr.number,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
 }

 // Count and act on research submissions only; maintenance/pin-rotation PRs are never closed.
 if(!submissionVerified){
  const isSubmission=await verifySubmission(currentPr.number);
  if(isSubmission===null){
   const summary={
    event:'intake-cap',
    action:'skip-incomplete-files',
    pr:currentPr.number,
    authorId:currentPr.authorId,
    authorLogin:currentPr.authorLogin,
    truncated:Boolean(truncated),
    ...(rateLimit?{rateLimit}:{}),
   };
   log.log(JSON.stringify(summary));
   return {action:'skip-incomplete-files',pr:currentPr.number,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
  }
  if(!isSubmission){
   const summary={
    event:'intake-cap',
    action:'skip-non-submission',
    pr:currentPr.number,
    authorId:currentPr.authorId,
    authorLogin:currentPr.authorLogin,
    truncated:Boolean(truncated),
    ...(rateLimit?{rateLimit}:{}),
   };
   log.log(JSON.stringify(summary));
   return {action:'skip-non-submission',pr:currentPr.number,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
  }
 }

 const isReasonEnforced=r=>r==='failure-lockout'?config.lockoutMode==='enforce':config.mode==='enforce';
 const reasons=Array.isArray(decision.openCloseReasons)&&decision.openCloseReasons.length
  ?decision.openCloseReasons
  :[
   ...(decision.lockedOut?['failure-lockout']:[]),
   ...(decision.accountRank!=null&&decision.cap!=null&&decision.accountRank>decision.cap?['account-cap']:[]),
   ...(decision.inUncreditedPool&&config.uncreditedPool!=null&&decision.poolRank!=null&&decision.poolRank>config.uncreditedPool?['uncredited-pool']:[]),
  ];
 if(!reasons.length)reasons.push(decision.openCloseReason??'cap');
 const enforcedReasons=reasons.filter(isReasonEnforced);
 const shouldEnforce=decision.enforcedOpenClose!==undefined
  ?Boolean(decision.enforcedOpenClose)
  :enforcedReasons.length>0;
 const reason=(shouldEnforce?enforcedReasons[0]:null)??decision.openCloseReason??reasons[0]??'cap';

 if(shouldEnforce){
  if(!headVerified&&!await currentResearchHead(github,currentPr,targetBranch))return {action:'skip-stale',pr:currentPr.number};
  if(await isClaimed(currentPr)){
   log.log(JSON.stringify({
    event:'intake-cap',
    action:'skip-claimed',
    pr:currentPr.number,
    authorId:currentPr.authorId,
    authorLogin:currentPr.authorLogin,
    truncated:Boolean(truncated),
    ...(rateLimit?{rateLimit}:{}),
   }));
   return {action:'skip-claimed',pr:currentPr.number,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
  }
  const closeDecision=reason!==decision.openCloseReason?{...decision,openCloseReason:reason}:decision;
  const comment=formatCapCloseComment({decision:closeDecision,config,repo:repository});
  await github.request(`/issues/${currentPr.number}/comments`,{method:'POST',body:{body:comment}});
  if(!await currentResearchHead(github,currentPr,targetBranch))return {action:'skip-stale',pr:currentPr.number};
  if(await isClaimed(currentPr)){
   log.log(JSON.stringify({
    event:'intake-cap',
    action:'skip-claimed',
    pr:currentPr.number,
    authorId:currentPr.authorId,
    authorLogin:currentPr.authorLogin,
    truncated:Boolean(truncated),
    ...(rateLimit?{rateLimit}:{}),
   }));
   return {action:'skip-claimed',pr:currentPr.number,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
  }
  await github.request(`/pulls/${currentPr.number}`,{method:'PATCH',body:{state:'closed'}});
  log.log(JSON.stringify({
   event:'intake-cap',
   action:'closed',
   pr:currentPr.number,
   authorId:currentPr.authorId,
   authorLogin:currentPr.authorLogin,
   reason,
   truncated:Boolean(truncated),
   ...(rateLimit?{rateLimit}:{}),
  }));
  return {action:'closed',pr:currentPr.number,reason,comment,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
 }

 log.log(JSON.stringify({
  event:'intake-cap',
  action:'report',
  pr:currentPr.number,
  authorId:currentPr.authorId,
  authorLogin:currentPr.authorLogin,
  reason,
  truncated:Boolean(truncated),
  ...(rateLimit?{rateLimit}:{}),
  decision,
 }));
 return {action:'report',pr:currentPr.number,reason,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
}

export async function main(env=process.env,log=console){
 const config=capConfig(env);
 if(!config.enabled){
  log.log(JSON.stringify({event:'intake-cap',action:'disabled'}));
  return {action:'disabled'};
 }
 const problem=loadIntakeCapProblem(env);
 if(!env.GITHUB_EVENT_PATH)throw Error('GITHUB_EVENT_PATH is required');
 const event=JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH,'utf8'));
 const pr=event?.pull_request;
 const github=new GitHub({repository:problem.descriptor.repository,token:env.GITHUB_TOKEN});
 try{
  return await evaluateOpenPrCap({github,problem,pr,config,log});
 }catch(error){
  // Fail-open on transient GitHub API or network errors so we never block PR creation.
  log.warn(`::warning::Intake cap check failed open: ${oneLine(error)}`);
  return {action:'fail-open',error:oneLine(error)};
 }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main().catch(error=>{
  console.warn(`::warning::Intake cap check exited with error: ${oneLine(error)}`);
  process.exitCode=1;
 });
}
