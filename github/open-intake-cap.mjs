// Opening-gate in-flight cap check for `.github/workflows/intake-cap.yml`.
// Runs on `pull_request_target` (opened/reopened) without checking out contributor code.
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {recoverMessageAddress} from 'viem';
import {GitHub} from '../src/github.mjs';
import {loadOpenProblem} from '../src/open-research.mjs';
import {digest,message} from '../src/security.mjs';
import {
 capConfig,
 classifyIntakeFailure,
 classifyOpenPrsForCap,
 formatCapCloseComment,
 formatPausedHeldCloseComment,
 formatTerminalBacklogCloseComment,
 isNewerClaimOrCommandComment,
 isPostRolloutSubmission,
 isTier1Claim,
 shouldAutoCloseTerminalFailure,
} from '../src/intake-cap.mjs';
import {readEvidenceFile} from './evidence-file.mjs';
import {listOpenPrSummaries,openQueuePageLimit} from './open-select.mjs';

import {currentResearchHead,isResearchSubmissionPr} from './intake-submission.mjs';
export {isPostRolloutSubmission,isResearchSubmissionPr};
const positiveId=value=>Number.isSafeInteger(value)&&value>0;
const oneLine=err=>String(err?.message||err).replace(/[\r\n%]+/g,' ').slice(0,240);
const CLAIM_PREFIX=/^Open-Mathematics-Claim: ([a-f0-9]{64})\r?\n```json\r?\n([\s\S]+?)\r?\n```\s*$/;
const MAX_CLAIM_COMMENT_PAGES=3;
const DAY_MS=24*60*60*1000;
export const DEFAULT_SWEEP_MAX_CLOSE=50;
export const DEFAULT_SWEEP_MAX_PROBES=120;
export const MIN_GRAPHQL_RATE_LIMIT_REMAINING=500;
export const MIN_REST_RATE_LIMIT_REMAINING=800;
export const TERMINAL_BACKLOG_MIN_AGE_MS=3600_000;
export const MAX_D3_CONTRACT_CHECKS_PER_SWEEP=10;
const RATE_LIMIT_QUERY='query{rateLimit{remaining limit resetAt}}';

export async function readRestRateLimit(github){
 const core=typeof github?.coreQuota==='function'?github.coreQuota():null;
 if(core&&Number.isSafeInteger(core.remaining)){
  return {
   remaining:core.remaining,
   limit:Number.isSafeInteger(core.limit)?core.limit:null,
   resetAt:Number.isSafeInteger(core.reset)?new Date(core.reset*1000).toISOString():null,
  };
 }
 const fetcher=typeof github?.fetcher==='function'?github.fetcher:(github?.token&&typeof fetch==='function'?fetch:null);
 if(fetcher&&github?.token){
  try{
   const r=await fetcher('https://api.github.com/rate_limit',{
    method:'GET',
    headers:{
     Accept:'application/vnd.github+json',
     Authorization:`Bearer ${github.token}`,
     'X-GitHub-Api-Version':'2022-11-28',
    },
    signal:AbortSignal.timeout(15000),
   });
   if(r?.ok){
    const data=await r.json();
    const rl=data?.resources?.core;
    if(rl&&Number.isSafeInteger(rl.remaining)){
     return {
      remaining:rl.remaining,
      limit:Number.isSafeInteger(rl.limit)?rl.limit:null,
      resetAt:Number.isSafeInteger(rl.reset)?new Date(rl.reset*1000).toISOString():null,
     };
    }
   }
  }catch{
   // Best-effort budget check; fail open if unavailable.
  }
 }
 return null;
}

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
 const claimId=`pr-${claim.pr}-${claim.head.slice(0,12)}-${match[1].slice(0,12)}`;
 return {
  wallet:claim.wallet.toLowerCase(),
  claim,
  claimDigest:match[1],
  claimId,
  commentId:comment.databaseId??comment.id??null,
  commentCreatedAt:comment.created_at??comment.createdAt??null,
 };
}

async function inspectAuthorClaim(github,pr,{repository=null,maxPages=MAX_CLAIM_COMMENT_PAGES}={}){
 if(!positiveId(pr?.number)||!positiveId(pr?.authorId)||!/^[a-f0-9]{40}$/.test(pr?.headSha||'')){
  return {claimed:false,verified:false,commentId:null,commentCreatedAt:null,wallet:null,claimDigest:null,claimId:null};
 }
 for(let page=1;page<=maxPages;page++){
  const batch=await github.request(`/issues/${pr.number}/comments?per_page=100&page=${page}`);
  if(!Array.isArray(batch)){
   return {claimed:true,verified:false,commentId:null,commentCreatedAt:null,wallet:null,claimDigest:null,claimId:null};
  }
  for(const comment of batch){
   const verified=await verifyAuthorClaimComment({
    comment,
    prNumber:pr.number,
    headSha:pr.headSha,
    authorId:pr.authorId,
    repository,
   });
   if(verified){
    return {
     claimed:true,
     verified:true,
     commentId:positiveId(verified.commentId)?verified.commentId:null,
     commentCreatedAt:verified.commentCreatedAt??null,
     wallet:verified.wallet??null,
     claimDigest:verified.claimDigest??null,
     claimId:verified.claimId??null,
    };
   }
  }
  if(batch.length<100){
   return {claimed:false,verified:false,commentId:null,commentCreatedAt:null,wallet:null,claimDigest:null,claimId:null};
  }
 }
 // Reached page cap with full pages: fail closed so we never close a potentially claimed PR.
 return {claimed:true,verified:false,commentId:null,commentCreatedAt:null,wallet:null,claimDigest:null,claimId:null};
}

const PROTECTED_TIER1_STATUSES=new Set([
 'registered',
 'pending',
 'in_review',
 'credited',
 'approved',
 'verifying',
 'registration-pending',
 'submitted',
 'provisional',
 'challenged',
 'dependency-audit-pending',
]);
const NON_PROTECTED_TERMINAL_STATUSES=new Set(['invalid','rejected','expired']);

function isNotFoundError(error){
 return error?.status===404||error?.message==='GitHub 404';
}

async function hasTier1ProtectionForPostRolloutClaim({
 pr,
 decision,
 claimInfo,
 scopedEntries,
 fetchReport,
 hasOnChainClaim=null,
 problem=null,
 reportCache=null,
 d3Budget=null,
}){
 // Guard 1: Tier 1 classification or active Tier 1 index entry.
 if(
  decision?.tier===1||
  isTier1Claim(scopedEntries,{
   prNumber:pr.number,
   headSha:pr.headSha,
   claimId:claimInfo?.claimId??null,
   commentId:claimInfo?.commentId??null,
  })
 ){
  return {protected:true,reason:'tier1-entry'};
 }

 // Guard 2: Any scopedEntries row for (pr, head) or matching claimDigest/claimId
 // with a protected/non-terminal status or needsResume.
 const entries=Array.isArray(scopedEntries)?scopedEntries:[];
 const targetDigest=typeof claimInfo?.claimDigest==='string'&&claimInfo.claimDigest?claimInfo.claimDigest:null;
 const targetClaimId=typeof claimInfo?.claimId==='string'&&claimInfo.claimId?claimInfo.claimId:null;
 for(const entry of entries){
  if(!entry||typeof entry!=='object')continue;
  const matchesPrHead=entry.pr===pr.number&&entry.head===pr.headSha;
  const matchesDigest=Boolean(
   (targetDigest&&(entry.claimDigest===targetDigest||entry.id===targetDigest||entry.claimId===targetDigest))||
   (targetClaimId&&(entry.id===targetClaimId||entry.claimId===targetClaimId))
  );
  if(!matchesPrHead&&!matchesDigest)continue;
  if(PROTECTED_TIER1_STATUSES.has(entry.status)||entry.needsResume===true){
   return {protected:true,reason:'index-protected-status'};
  }
  if(matchesDigest&&!NON_PROTECTED_TERMINAL_STATUSES.has(entry.status)){
   return {protected:true,reason:'index-claim-non-terminal'};
  }
 }

 // Guard 3: Evidence branch journal check (reports/<claimId>.json & reports/<claimDigest>.json).
 const reportPaths=[];
 if(targetClaimId)reportPaths.push(`reports/${targetClaimId}.json`);
 if(targetDigest&&targetDigest!==targetClaimId)reportPaths.push(`reports/${targetDigest}.json`);
 if(reportPaths.length>0){
  if(typeof fetchReport!=='function')return {protected:true,reason:'report-reader-unavailable'};
  for(const file of reportPaths){
   let report=null;
   if(reportCache&&reportCache.has(file)){
    const cached=reportCache.get(file);
    if(cached==='__error__')return {protected:true,reason:'report-read-error'};
    report=cached;
   }else{
    try{
     report=await fetchReport(file);
     if(reportCache)reportCache.set(file,report??null);
    }catch(error){
     if(isNotFoundError(error)){
      if(reportCache)reportCache.set(file,null);
      report=null;
     }else{
      if(reportCache)reportCache.set(file,'__error__');
      return {protected:true,reason:'report-read-error'};
     }
    }
   }
   if(report!==null&&report!==undefined){
    return {protected:true,reason:'saved-journal'};
   }
  }
 }

 // Guard 4: Optional live on-chain check (strict === false; fail closed otherwise).
 if(typeof hasOnChainClaim==='function'){
  if(d3Budget&&d3Budget.checks>=MAX_D3_CONTRACT_CHECKS_PER_SWEEP){
   d3Budget.skippedByCheckLimit++;
   return {protected:true,reason:'d3-check-limit'};
  }
  if(d3Budget)d3Budget.checks++;
  let onChainResult;
  try{
   onChainResult=await hasOnChainClaim({pr,problem,claimInfo});
  }catch{
   if(d3Budget)d3Budget.skippedOnChain++;
   return {protected:true,reason:'on-chain-error'};
  }
  if(onChainResult!==false){
   if(d3Budget)d3Budget.skippedOnChain++;
   return {protected:true,reason:'on-chain'};
  }
 }

 return {protected:false,reason:null};
}

async function canCloseClaimedPr({
 pr,
 decision,
 claimInfo,
 config,
 scopedEntries,
 fetchReport,
 hasOnChainClaim=null,
 problem=null,
 reportCache=null,
 d3Budget=null,
}){
 if(!claimInfo?.claimed)return {allow:true,claimed:false,reason:null};
 if(!claimInfo.verified)return {allow:false,claimed:true,reason:'unverified-or-truncated'};
 if(!isPostRolloutSubmission({pr,claimInfo,cutoffMs:config?.lockoutSinceMs})){
  return {allow:false,claimed:true,reason:'pre-rollout-grandfathered'};
 }
 const guard=await hasTier1ProtectionForPostRolloutClaim({
  pr,
  decision,
  claimInfo,
  scopedEntries,
  fetchReport,
  hasOnChainClaim,
  problem,
  reportCache,
  d3Budget,
 });
 if(guard.protected)return {allow:false,claimed:true,reason:guard.reason};
 return {allow:true,claimed:true,reason:null};
}

/**
 * Check live PR comments via REST for a cryptographically verified author-signed
 * claim on `(pr.number, pr.headSha)`. Fails closed (returns `true`) if comment
 * pagination is truncated or malformed so a claimed PR is never closed.
 */
export async function hasVerifiedAuthorClaim(github,pr,{repository=null,maxPages=MAX_CLAIM_COMMENT_PAGES}={}){
 return (await inspectAuthorClaim(github,pr,{repository,maxPages})).claimed;
}

/**
 * Live race re-check: paginates PR comments via REST (up to `maxPages`, failing
 * closed by returning `true` if truncated or malformed) and returns `true` if
 * any comment with `id > afterCommentId` starts with a claim or command prefix.
 */
export async function hasNewerClaimOrCommand(github,pr,{afterCommentId=0,decidedAtMs=NaN,maxPages=MAX_CLAIM_COMMENT_PAGES}={}){
 const prNumber=typeof pr==='number'?pr:pr?.number;
 if(!positiveId(prNumber))return true;
 const cutoff=Number.isSafeInteger(afterCommentId)&&afterCommentId>=0?afterCommentId:0;
 const pages=Number.isSafeInteger(maxPages)&&maxPages>0?maxPages:MAX_CLAIM_COMMENT_PAGES;
 for(let page=1;page<=pages;page++){
  const batch=await github.request(`/issues/${prNumber}/comments?per_page=100&page=${page}`);
  if(!Array.isArray(batch))return true;
  for(const comment of batch){
   const id=comment?.id??comment?.databaseId??null;
   if(!positiveId(id))return true;
   if(id<=cutoff)continue;
   if(isNewerClaimOrCommandComment(comment,{afterCommentId:cutoff,decidedAtMs}))return true;
  }
  if(batch.length<100)return false;
 }
 // Reached page cap with full pages: fail closed.
 return true;
}

export function loadIntakeCapProblem(env=process.env,{sweep=false,loadProblem=loadOpenProblem}={}){
 const dir=env.OPEN_PROBLEM_DIR||env.OPEN_MATH_PROBLEM_DIR;
 if(!dir)throw Error('Reviewed problem directory required (OPEN_PROBLEM_DIR)');
 const problem=loadProblem(dir);
 const expectedRefs=sweep?['refs/heads/main']:['refs/heads/main',`refs/heads/${problem.descriptor.branch}`];
 if(!expectedRefs.includes(env.GITHUB_REF))
  throw Error(`Intake cap${sweep?' sweep':''} requires GITHUB_REF in ${expectedRefs.join(' | ')}, got ${env.GITHUB_REF||'(unset)'}`);
 if(env.GITHUB_REPOSITORY&&env.GITHUB_REPOSITORY!==problem.descriptor.repository)
  throw Error(`Intake cap repository mismatch: expected ${problem.descriptor.repository}, got ${env.GITHUB_REPOSITORY}`);
 return problem;
}

function countDistinctUncreditedAccounts24h(prs,classification,now){
 const seen=new Set();
 for(const pr of prs){
  const authorId=pr?.authorId??pr?.user?.id??null;
  if(!positiveId(authorId))continue;
  const ts=Date.parse(pr.createdAt??pr.created_at??'');
  if(!Number.isFinite(ts)||now-ts>DAY_MS)continue;
  const decision=decisionForPr(classification?.byPrNumber,pr.number);
  const inUncreditedPool=decision!==null
   ?Boolean(decision.inUncreditedPool)
   :(classification?.capIndex?.accountStats(authorId,now)?.creditedAllTime===0);
  if(inUncreditedPool)seen.add(authorId);
 }
 return seen.size;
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
 readReport,
 checkSubmissionFiles,
 checkClaimed,
 hasOnChainClaim=null,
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
 const fetchReport=readReport??(async file=>(await readEvidenceFile(github,file))?.data??null);
 const verifySubmission=checkSubmissionFiles??(prNumber=>isResearchSubmissionPr(github,prNumber));
 const isClaimed=checkClaimed??(targetPr=>hasVerifiedAuthorClaim(github,targetPr,{repository}));
 const fetchRateLimit=checkRateLimit??(()=>readGraphqlRateLimit(github));
 const checkClaimWithDetails=async targetPr=>{
  if(checkClaimed){
   const claimed=Boolean(await isClaimed(targetPr));
   return {claimed,verified:claimed,commentId:null,commentCreatedAt:null,wallet:null,claimDigest:null,claimId:null};
  }
  return inspectAuthorClaim(github,targetPr,{repository});
 };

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
 const distinctUncreditedAccounts24h=countDistinctUncreditedAccounts24h(prs,classification,now);

 // Fail-open: when not provably over cap / locked out (including on truncated listings), never close.
 if(!decision?.overCapAtOpen){
  const summary={
   event:'intake-cap',
   action:'allow',
   pr:currentPr.number,
   authorId:currentPr.authorId,
   authorLogin:currentPr.authorLogin,
   distinctUncreditedAccounts24h,
   truncated:Boolean(truncated),
   ...(rateLimit?{rateLimit}:{}),
  };
  log.log(JSON.stringify(summary));
  return {action:'allow',pr:currentPr.number,distinctUncreditedAccounts24h,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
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
    distinctUncreditedAccounts24h,
    truncated:Boolean(truncated),
    ...(rateLimit?{rateLimit}:{}),
   };
   log.log(JSON.stringify(summary));
   return {action:'skip-incomplete-files',pr:currentPr.number,distinctUncreditedAccounts24h,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
  }
  if(!isSubmission){
   const summary={
    event:'intake-cap',
    action:'skip-non-submission',
    pr:currentPr.number,
    authorId:currentPr.authorId,
    authorLogin:currentPr.authorLogin,
    distinctUncreditedAccounts24h,
    truncated:Boolean(truncated),
    ...(rateLimit?{rateLimit}:{}),
   };
   log.log(JSON.stringify(summary));
   return {action:'skip-non-submission',pr:currentPr.number,distinctUncreditedAccounts24h,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
  }
 }

 const isReasonEnforced=r=>r==='failure-lockout'?config.lockoutMode==='enforce':r==='account-cap'?config.mode==='enforce':false;
 const reasons=(Array.isArray(decision.openCloseReasons)&&decision.openCloseReasons.length
  ?decision.openCloseReasons
  :[
   ...(decision.lockedOut?['failure-lockout']:[]),
   ...(decision.accountRank!=null&&decision.cap!=null&&decision.accountRank>decision.cap?['account-cap']:[]),
  ]).filter(r=>r!=='uncredited-pool');
 if(!reasons.length){
  const summary={
   event:'intake-cap',
   action:'allow',
   pr:currentPr.number,
   authorId:currentPr.authorId,
   authorLogin:currentPr.authorLogin,
   distinctUncreditedAccounts24h,
   truncated:Boolean(truncated),
   ...(rateLimit?{rateLimit}:{}),
  };
  log.log(JSON.stringify(summary));
  return {action:'allow',pr:currentPr.number,distinctUncreditedAccounts24h,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
 }
 const enforcedReasons=reasons.filter(isReasonEnforced);
 const shouldEnforce=decision.enforcedOpenClose!==undefined
  ?Boolean(decision.enforcedOpenClose)&&enforcedReasons.length>0
  :enforcedReasons.length>0;
 const reason=(shouldEnforce?enforcedReasons[0]:null)??(decision.openCloseReason!=='uncredited-pool'?decision.openCloseReason:null)??reasons[0]??'account-cap';

 if(shouldEnforce){
  const scopedEntries=Array.isArray(classification?.scopedEntries)?classification.scopedEntries:indexEntries;
  if(!headVerified&&!await currentResearchHead(github,currentPr,targetBranch))return {action:'skip-stale',pr:currentPr.number};
  const claimInfo=await checkClaimWithDetails(currentPr);
  const claimGate=await canCloseClaimedPr({
   pr:currentPr,
   decision,
   claimInfo,
   config,
   scopedEntries,
   fetchReport,
   hasOnChainClaim,
   problem,
  });
  if(!claimGate.allow){
   log.log(JSON.stringify({
    event:'intake-cap',
    action:'skip-claimed',
    pr:currentPr.number,
    authorId:currentPr.authorId,
    authorLogin:currentPr.authorLogin,
    skipReason:claimGate.reason,
    distinctUncreditedAccounts24h,
    truncated:Boolean(truncated),
    ...(rateLimit?{rateLimit}:{}),
   }));
   return {action:'skip-claimed',pr:currentPr.number,skipReason:claimGate.reason,distinctUncreditedAccounts24h,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
  }
  const closeDecision=reason!==decision.openCloseReason?{...decision,openCloseReason:reason}:decision;
  const comment=formatCapCloseComment({decision:closeDecision,config,repo:repository,claimed:claimGate.claimed});
  await github.request(`/issues/${currentPr.number}/comments`,{method:'POST',body:{body:comment}});
  if(!await currentResearchHead(github,currentPr,targetBranch))return {action:'skip-stale',pr:currentPr.number};
  const postClaimInfo=await checkClaimWithDetails(currentPr);
  if(postClaimInfo.claimed){
   const sameVerifiedPostRolloutClaim=claimGate.claimed&&postClaimInfo.verified&&postClaimInfo.commentId===claimInfo.commentId;
   if(!sameVerifiedPostRolloutClaim){
    log.log(JSON.stringify({
     event:'intake-cap',
     action:'skip-claimed',
     pr:currentPr.number,
     authorId:currentPr.authorId,
     authorLogin:currentPr.authorLogin,
     distinctUncreditedAccounts24h,
     truncated:Boolean(truncated),
     ...(rateLimit?{rateLimit}:{}),
    }));
    return {action:'skip-claimed',pr:currentPr.number,distinctUncreditedAccounts24h,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
   }
  }
  await github.request(`/pulls/${currentPr.number}`,{method:'PATCH',body:{state:'closed'}});
  log.log(JSON.stringify({
   event:'intake-cap',
   action:'closed',
   pr:currentPr.number,
   authorId:currentPr.authorId,
   authorLogin:currentPr.authorLogin,
   reason,
   claimed:claimGate.claimed,
   distinctUncreditedAccounts24h,
   truncated:Boolean(truncated),
   ...(rateLimit?{rateLimit}:{}),
  }));
  return {action:'closed',pr:currentPr.number,reason,claimed:claimGate.claimed,comment,distinctUncreditedAccounts24h,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
 }

 log.log(JSON.stringify({
  event:'intake-cap',
  action:'report',
  pr:currentPr.number,
  authorId:currentPr.authorId,
  authorLogin:currentPr.authorLogin,
  reason,
  distinctUncreditedAccounts24h,
  truncated:Boolean(truncated),
  ...(rateLimit?{rateLimit}:{}),
  decision,
 }));
 return {action:'report',pr:currentPr.number,reason,distinctUncreditedAccounts24h,truncated:Boolean(truncated),...(rateLimit?{rateLimit}:{}),decision};
}

export async function runIntakeCapSweep({
 github,
 problem,
 config,
 listOpenPrs,
 readIndex,
 readReport,
 checkSubmissionFiles,
 checkClaimed,
 checkNewerClaimOrCommand,
 hasOnChainClaim=null,
 checkRateLimit,
 checkRestRateLimit,
 maxClose=DEFAULT_SWEEP_MAX_CLOSE,
 minRestRemaining=MIN_REST_RATE_LIMIT_REMAINING,
 maxProbes=DEFAULT_SWEEP_MAX_PROBES,
 now=Date.now(),
 log=console,
}){
 if(!config?.enabled){
  log.log(JSON.stringify({event:'intake-cap-sweep',action:'disabled'}));
  return {action:'disabled'};
 }
 const limit=Number.isSafeInteger(maxClose)&&maxClose>=0?maxClose:DEFAULT_SWEEP_MAX_CLOSE;
 const minRest=Number.isSafeInteger(minRestRemaining)&&minRestRemaining>=0?minRestRemaining:MIN_REST_RATE_LIMIT_REMAINING;
 const probeLimit=Number.isSafeInteger(maxProbes)&&maxProbes>=0?maxProbes:DEFAULT_SWEEP_MAX_PROBES;
 const targetBranch=problem.descriptor.branch;
 const repository=problem.descriptor.repository;
 const [owner,repo]=repository.split('/');
 const maxPrs=openQueuePageLimit(repository)*100;
 const fetchPrs=listOpenPrs??(()=>listOpenPrSummaries(github,{owner,repo,baseRefName:targetBranch,maxPrs}));
 const fetchIndex=readIndex??(async()=>(await readEvidenceFile(github,'index.json'))?.data??null);
 const fetchReport=readReport??(async file=>(await readEvidenceFile(github,file))?.data??null);
 const verifySubmission=checkSubmissionFiles??(prNumber=>isResearchSubmissionPr(github,prNumber));
 const isClaimed=checkClaimed??(targetPr=>hasVerifiedAuthorClaim(github,targetPr,{repository}));
 const checkNewerCommand=checkNewerClaimOrCommand??((targetPr,opts)=>hasNewerClaimOrCommand(github,targetPr,opts));
 const fetchRateLimit=checkRateLimit??(()=>readGraphqlRateLimit(github));
 const fetchRestRateLimit=checkRestRateLimit??(()=>readRestRateLimit(github));

 let rateLimit=await fetchRateLimit(github);
 if(rateLimit&&Number.isSafeInteger(rateLimit.remaining)&&rateLimit.remaining<MIN_GRAPHQL_RATE_LIMIT_REMAINING){
  log.warn(`::warning::Intake cap sweep skipped to protect worker GraphQL quota (remaining=${rateLimit.remaining}, min=${MIN_GRAPHQL_RATE_LIMIT_REMAINING})`);
  log.log(JSON.stringify({event:'intake-cap-sweep',action:'skip-rate-limit',rateLimit}));
  return {action:'skip-rate-limit',rateLimit};
 }

 const restRateLimit=await fetchRestRateLimit(github);
 if(restRateLimit&&Number.isSafeInteger(restRateLimit.remaining)&&restRateLimit.remaining<minRest){
  log.warn(`::warning::Intake cap sweep skipped to protect worker REST quota (remaining=${restRateLimit.remaining}, min=${minRest})`);
  log.log(JSON.stringify({event:'intake-cap-sweep',action:'skip-rate-limit',restRateLimit,...(rateLimit?{rateLimit}:{})}));
  return {action:'skip-rate-limit',restRateLimit,...(rateLimit?{rateLimit}:{})};
 }

 const [listedResult,indexData]=await Promise.all([fetchPrs(),fetchIndex()]);
 const {prs:listedPrs,truncated,rateLimit:listedRateLimit}=listedResult||{};
 if(listedRateLimit&&Number.isSafeInteger(listedRateLimit.remaining)){
  rateLimit=listedRateLimit;
 }
 if(rateLimit&&Number.isSafeInteger(rateLimit.remaining)&&rateLimit.remaining<MIN_GRAPHQL_RATE_LIMIT_REMAINING){
  log.warn(`::warning::Intake cap sweep skipped after listing to protect worker GraphQL quota (remaining=${rateLimit.remaining}, min=${MIN_GRAPHQL_RATE_LIMIT_REMAINING})`);
  log.log(JSON.stringify({event:'intake-cap-sweep',action:'skip-rate-limit',rateLimit}));
  return {action:'skip-rate-limit',rateLimit};
 }

 const all=Array.isArray(listedPrs)?listedPrs:[];
 const prs=all.filter(item=>item?.isSubmission===true);
 const indexEntries=Array.isArray(indexData?.entries)?indexData.entries:Array.isArray(indexData)?indexData:[];
 const classification=classifyOpenPrsForCap({
  prs,
  indexEntries,
  deployment:problem.deployment,
  config,
  now,
 });
 const distinctUncreditedAccounts24h=countDistinctUncreditedAccounts24h(prs,classification,now);
 const isReasonEnforced=r=>r==='failure-lockout'?config.lockoutMode==='enforce':r==='account-cap'?config.mode==='enforce':false;

 const inFlight=Array.isArray(classification?.inFlightPrs)?classification.inFlightPrs:prs;
 const scopedEntries=Array.isArray(classification?.scopedEntries)?classification.scopedEntries:indexEntries;
 const closed=[];
 const closedSet=new Set();
 const claimedPrNumbers=new Set();
 const claimedCommentIdByPr=new Map();
 const reported=[];
 const terminalClosed=[];
 const terminalReported=[];
 const d3Closed=[];
 const errors=[];
 let candidates=0;
 let closedPostRolloutClaimed=0;
 let skippedClaimed=0;
 let skippedStale=0;
 let skippedNonSubmission=0;
 let skippedByLimit=0;
 let probedCount=0;
 let skippedByProbeLimit=0;
 let restBudgetStopped=false;
 let terminalCandidates=0;
 let terminalSkippedRace=0;
 const d3Budget={checks:0,skippedOnChain:0,skippedByCheckLimit:0};
 let d3SkippedRace=0;
 const reportCache=new Map();

 const restQuotaExhausted=()=>{
  const q=typeof github?.coreQuota==='function'?github.coreQuota():null;
  return Boolean(q&&Number.isSafeInteger(q.remaining)&&q.remaining<minRest);
 };

 const checkClaimWithDetails=async targetPr=>{
  if(checkClaimed){
   const claimed=Boolean(await isClaimed(targetPr));
   return {claimed,verified:claimed,commentId:null,commentCreatedAt:null,wallet:null,claimDigest:null,claimId:null};
  }
  return inspectAuthorClaim(github,targetPr,{repository});
 };

 const allowPostRolloutTier2=Number.isFinite(config.lockoutSinceMs);
 const postRolloutInFlight=[];
 const preRolloutInFlight=[];
 for(const pr of inFlight){
  const createdMs=Date.parse(pr?.createdAt??pr?.created_at??'');
  if(allowPostRolloutTier2&&Number.isFinite(createdMs)&&createdMs>=config.lockoutSinceMs){
   postRolloutInFlight.push(pr);
  }else{
   preRolloutInFlight.push(pr);
  }
 }

 const processInFlightCapCandidates=async(list,{enforceProbeCap=false}={})=>{
  for(const pr of list){
   if(restQuotaExhausted()){
    restBudgetStopped=true;
    break;
   }
   if(closedSet.has(pr.number))continue;
   const decision=decisionForPr(classification?.byPrNumber,pr.number);
   // Hard invariant: never close Tier 1 (registered) and never close for uncredited-pool.
   // Pre-rollout Tier 2 (signed claim) is grandfathered; post-rollout over-limit signed claims
   // are evaluated when config.lockoutSinceMs is set and must pass all Tier-1 safety guards.
   if(!decision||decision.tier===1)continue;
   if(decision.tier===2&&!allowPostRolloutTier2)continue;
   const isOverCap=Boolean(decision.overCapAtOpen)||
    (decision.accountRank!=null&&decision.cap!=null&&decision.accountRank>decision.cap)||
    (decision.walletRank!=null&&decision.cap!=null&&decision.walletRank>decision.cap);
   if(!isOverCap)continue;
   const reasons=(Array.isArray(decision.openCloseReasons)&&decision.openCloseReasons.length
    ?decision.openCloseReasons
    :[
     ...(decision.lockedOut?['failure-lockout']:[]),
     ...((decision.accountRank!=null&&decision.cap!=null&&decision.accountRank>decision.cap)||
      (decision.walletRank!=null&&decision.cap!=null&&decision.walletRank>decision.cap)?['account-cap']:[]),
    ]).filter(r=>r!=='uncredited-pool');
   if(!reasons.length)continue;
   const enforcedReasons=reasons.filter(isReasonEnforced);
   const shouldEnforce=decision.enforcedOpenClose!==undefined
    ?Boolean(decision.enforcedOpenClose)&&enforcedReasons.length>0
    :enforcedReasons.length>0;

   if(!shouldEnforce){
    reported.push({pr:pr.number,reason:decision.openCloseReason??reasons[0]});
    continue;
   }

   candidates++;
   if(closed.length>=limit){
    skippedByLimit++;
    continue;
   }
   if(enforceProbeCap&&probedCount>=probeLimit){
    skippedByProbeLimit++;
    continue;
   }
   if(enforceProbeCap)probedCount++;

   try{
    const isSubmission=await verifySubmission(pr.number);
    if(isSubmission!==true){
     skippedNonSubmission++;
     continue;
    }
    if(!await currentResearchHead(github,pr,targetBranch)){
     skippedStale++;
     continue;
    }
    const rawClaimInfo=await checkClaimWithDetails(pr);
    const claimInfo=!rawClaimInfo.claimed&&decision.tier===2
     ?{
       claimed:true,
       verified:true,
       commentId:positiveId(pr.claimCommentId)?pr.claimCommentId:null,
       commentCreatedAt:pr.claimCommentCreatedAt??null,
       wallet:pr.signedWallet??decision.wallet??null,
       claimDigest:pr.claimDigest??null,
       claimId:pr.claimId??null,
      }
     :rawClaimInfo;
    const claimGate=await canCloseClaimedPr({
     pr,
     decision,
     claimInfo,
     config,
     scopedEntries,
     fetchReport,
     hasOnChainClaim,
     problem,
     reportCache,
     d3Budget,
    });
    if(!claimGate.allow){
     if(claimInfo.verified){
      claimedPrNumbers.add(pr.number);
      if(positiveId(claimInfo.commentId))claimedCommentIdByPr.set(pr.number,claimInfo.commentId);
     }
     skippedClaimed++;
     continue;
    }
    const reason=enforcedReasons[0]??decision.openCloseReason??reasons[0]??'account-cap';
    const closeDecision=reason!==decision.openCloseReason?{...decision,openCloseReason:reason}:decision;
    const comment=formatCapCloseComment({decision:closeDecision,config,repo:repository,claimed:claimGate.claimed});
    await github.request(`/issues/${pr.number}/comments`,{method:'POST',body:{body:comment}});
    if(!await currentResearchHead(github,pr,targetBranch)){
     skippedStale++;
     continue;
    }
    const postClaimInfo=await checkClaimWithDetails(pr);
    if(postClaimInfo.claimed){
     const sameVerifiedPostRolloutClaim=claimGate.claimed&&postClaimInfo.verified&&postClaimInfo.commentId===claimInfo.commentId;
     if(!sameVerifiedPostRolloutClaim){
      if(postClaimInfo.verified){
       claimedPrNumbers.add(pr.number);
       if(positiveId(postClaimInfo.commentId))claimedCommentIdByPr.set(pr.number,postClaimInfo.commentId);
      }
      skippedClaimed++;
      continue;
     }
    }
    await github.request(`/pulls/${pr.number}`,{method:'PATCH',body:{state:'closed'}});
    closed.push(pr.number);
    closedSet.add(pr.number);
    if(claimGate.claimed)closedPostRolloutClaimed++;
   }catch(error){
    errors.push({pr:pr.number,error:oneLine(error)});
    if(error?.code==='GITHUB_RATE_LIMIT'){
     restBudgetStopped=true;
     break;
    }
   }
  }
 };

 // Stage 1: High-yield post-rollout over-cap PRs.
 if(!restBudgetStopped){
  await processInFlightCapCandidates(postRolloutInFlight,{enforceProbeCap:false});
 }

 // Stage 2: Terminal backlog flush — close open research submission PRs whose current head
 // already reached a qualifying terminal verdict at least 1 hour ago.
 // Track the latest entry of ANY status per (pr, head) so a newer expired,
 // superseded, checker-limit, state, or credited entry always overrides/clears
 // an older qualifying invalid/rejected entry on the same head.
 const protectedTerminalKeys=new Set();
 const latestByKey=new Map();
 const maxCommentIdByKey=new Map();
 for(const entry of scopedEntries){
  if(!entry||!positiveId(entry.pr)||typeof entry.head!=='string'||!entry.head)continue;
  const key=`${entry.pr}:${entry.head}`;
  if(positiveId(entry.commentId)){
   const prevId=maxCommentIdByKey.get(key)??0;
   if(entry.commentId>prevId)maxCommentIdByKey.set(key,entry.commentId);
  }
  if(
   entry.status==='credited'||
   entry.status==='approved'||
   entry.needsResume===true||
   isTier1Claim([entry],{prNumber:entry.pr,headSha:entry.head})
  ){
   protectedTerminalKeys.add(key);
   continue;
  }
  const ts=Date.parse(entry.decidedAt??entry.updatedAt??'');
  const prev=latestByKey.get(key);
  if(!prev){
   latestByKey.set(key,{entry,ts});
  }else{
   const prevTs=Number.isFinite(prev.ts)?prev.ts:-Infinity;
   const curTs=Number.isFinite(ts)?ts:-Infinity;
   const prevCommentId=positiveId(prev.entry.commentId)?prev.entry.commentId:0;
   const curCommentId=positiveId(entry.commentId)?entry.commentId:0;
   if(curTs>prevTs||(curTs===prevTs&&curCommentId>=prevCommentId)){
    latestByKey.set(key,{entry,ts});
   }
  }
 }

 if(!restBudgetStopped){
  for(const pr of prs){
   if(restQuotaExhausted()){
    restBudgetStopped=true;
    break;
   }
   if(closedSet.has(pr.number))continue;
   if(!positiveId(pr?.number)||typeof pr?.headSha!=='string'||!pr.headSha)continue;
   const key=`${pr.number}:${pr.headSha}`;
   if(protectedTerminalKeys.has(key))continue;
   const match=latestByKey.get(key);
   if(!match)continue;
   const {entry,ts:decidedMs}=match;
   if((entry.status!=='invalid'&&entry.status!=='rejected')||entry.needsResume===true||entry.superseded===true)continue;
   if(!Number.isFinite(decidedMs)||now-decidedMs<TERMINAL_BACKLOG_MIN_AGE_MS)continue;

   let failureKind=typeof entry.failureKind==='string'&&entry.failureKind.trim()?entry.failureKind.trim():null;
   let report=null;
   if(failureKind&&!shouldAutoCloseTerminalFailure(failureKind))continue;
   if(!failureKind){
    if(config.mode==='enforce'&&closed.length>=limit){
     skippedByLimit++;
     continue;
    }
    if(typeof entry.id!=='string'||!entry.id)continue;
    if(reportCache.has(entry.id)){
     report=reportCache.get(entry.id);
    }else{
     try{
      report=await fetchReport(`reports/${entry.id}.json`);
     }catch(error){
      if(error?.code==='GITHUB_RATE_LIMIT'){
       errors.push({pr:pr.number,stage:'terminal-backlog',error:oneLine(error)});
       restBudgetStopped=true;
       break;
      }
      report=null;
     }
     reportCache.set(entry.id,report);
    }
    if(!report)continue;
    failureKind=classifyIntakeFailure(report);
    if(!shouldAutoCloseTerminalFailure(failureKind))continue;
   }

   if(config.mode!=='enforce'){
    terminalReported.push({
     pr:pr.number,
     headSha:pr.headSha,
     entryId:entry.id??null,
     failureKind,
    });
    log.log(JSON.stringify({
     event:'intake-cap-sweep-terminal',
     action:'report',
     pr:pr.number,
     headSha:pr.headSha,
     entryId:entry.id??null,
     failureKind,
    }));
    continue;
   }

   terminalCandidates++;
   if(closed.length>=limit){
    skippedByLimit++;
    continue;
   }

   try{
    const isSubmission=await verifySubmission(pr.number);
    if(isSubmission!==true){
     skippedNonSubmission++;
     continue;
    }
    if(!await currentResearchHead(github,pr,targetBranch)){
     skippedStale++;
     continue;
    }
    const afterCommentId=Math.max(
     positiveId(entry.commentId)?entry.commentId:0,
     positiveId(report?.commentId)?report.commentId:0,
     maxCommentIdByKey.get(key)??0
    );
    if(await checkNewerCommand(pr,{afterCommentId,decidedAtMs:decidedMs})){
     terminalSkippedRace++;
     continue;
    }
    const comment=formatTerminalBacklogCloseComment({failureKind,prNumber:pr.number});
    await github.request(`/issues/${pr.number}/comments`,{method:'POST',body:{body:comment}});
    if(!await currentResearchHead(github,pr,targetBranch)){
     skippedStale++;
     continue;
    }
    if(await checkNewerCommand(pr,{afterCommentId,decidedAtMs:decidedMs})){
     terminalSkippedRace++;
     continue;
    }
    await github.request(`/pulls/${pr.number}`,{method:'PATCH',body:{state:'closed'}});
    closed.push(pr.number);
    closedSet.add(pr.number);
    terminalClosed.push(pr.number);
   }catch(error){
    errors.push({pr:pr.number,stage:'terminal-backlog',error:oneLine(error)});
    if(error?.code==='GITHUB_RATE_LIMIT'){
     restBudgetStopped=true;
     break;
    }
   }
  }
 }

 // Stage 3: Pre-rollout over-cap PRs (capped at maxProbes to avoid burning REST quota on grandfathered claims).
 if(!restBudgetStopped){
  await processInFlightCapCandidates(preRolloutInFlight,{enforceProbeCap:true});
 }

 // Stage 4 (Decision D3): close held signed-claim PRs belonging to paused accounts ONLY
 // when lockoutMode === 'enforce' AND a live contract read confirms no claim is
 // registered on-chain for (pr.number, pr.headSha). Always fail closed.
 if(!restBudgetStopped&&config.lockoutMode==='enforce'&&typeof hasOnChainClaim==='function'){
  for(const pr of inFlight){
   if(restQuotaExhausted()){
    restBudgetStopped=true;
    break;
   }
   if(closedSet.has(pr.number))continue;
   const decision=decisionForPr(classification?.byPrNumber,pr.number);
   if(!decision||decision.tier===1)continue;
   const isHeldSigned=decision.tier===2||claimedPrNumbers.has(pr.number);
   if(!isHeldSigned)continue;
   const stats=decision.stats;
   if(!stats?.lockedOut||!(stats.zeroUntilMs>now))continue;
   if(d3Budget.checks>=MAX_D3_CONTRACT_CHECKS_PER_SWEEP){
    d3Budget.skippedByCheckLimit++;
    continue;
   }
   if(closed.length>=limit){
    skippedByLimit++;
    continue;
   }
   try{
    const isSubmission=await verifySubmission(pr.number);
    if(isSubmission!==true){
     skippedNonSubmission++;
     continue;
    }
    if(!await currentResearchHead(github,pr,targetBranch)){
     skippedStale++;
     continue;
    }
    const afterCommentId=positiveId(pr.latestCommentId)
     ?pr.latestCommentId
     :positiveId(pr.claimCommentId)
      ?pr.claimCommentId
      :positiveId(pr.signedClaimCommentId)
       ?pr.signedClaimCommentId
       :(claimedCommentIdByPr.get(pr.number)??0);
    if(await checkNewerCommand(pr,{afterCommentId})){
     d3SkippedRace++;
     continue;
    }
    d3Budget.checks++;
    let onChainResult;
    try{
     onChainResult=await hasOnChainClaim({pr,problem});
    }catch(error){
     d3Budget.skippedOnChain++;
     errors.push({pr:pr.number,stage:'d3-contract-check',error:oneLine(error)});
     continue;
    }
    // Strict fail-closed check: only close when contract read explicitly returns false.
    if(onChainResult!==false){
     d3Budget.skippedOnChain++;
     continue;
    }
    const streak=decision.penaltyStreak
     ??Math.max(stats.account?.penaltyStreak??0,stats.wallet?.penaltyStreak??0);
    const comment=formatPausedHeldCloseComment({zeroUntilMs:stats.zeroUntilMs,streak});
    await github.request(`/issues/${pr.number}/comments`,{method:'POST',body:{body:comment}});
    if(!await currentResearchHead(github,pr,targetBranch)){
     skippedStale++;
     continue;
    }
    if(await checkNewerCommand(pr,{afterCommentId})){
     d3SkippedRace++;
     continue;
    }
    await github.request(`/pulls/${pr.number}`,{method:'PATCH',body:{state:'closed'}});
    closed.push(pr.number);
    closedSet.add(pr.number);
    d3Closed.push(pr.number);
   }catch(error){
    errors.push({pr:pr.number,stage:'d3',error:oneLine(error)});
    if(error?.code==='GITHUB_RATE_LIMIT'){
     restBudgetStopped=true;
     break;
    }
   }
  }
 }

 const action=config.mode==='enforce'||config.lockoutMode==='enforce'?'enforce':'report';
 const summary={
  event:'intake-cap-sweep',
  action,
  mode:config.mode,
  lockoutMode:config.lockoutMode,
  openSubmissionPrs:prs.length,
  candidates,
  closed:closed.length,
  closedPrs:closed,
  closedPostRolloutClaimed,
  reported:reported.length,
  terminalCandidates,
  terminalClosed:terminalClosed.length,
  terminalClosedPrs:terminalClosed,
  terminalReported:terminalReported.length,
  terminalSkippedRace,
  d3Checks:d3Budget.checks,
  d3Closed:d3Closed.length,
  d3ClosedPrs:d3Closed,
  d3SkippedOnChain:d3Budget.skippedOnChain,
  d3SkippedByCheckLimit:d3Budget.skippedByCheckLimit,
  d3SkippedRace,
  probedCount,
  skippedByProbeLimit,
  restBudgetStopped,
  skippedClaimed,
  skippedStale,
  skippedNonSubmission,
  skippedByLimit,
  errors:errors.length,
  maxClose:limit,
  distinctUncreditedAccounts24h,
  truncated:Boolean(truncated),
  ...(rateLimit?{rateLimit}:{}),
  ...(restRateLimit?{restRateLimit}:{}),
 };
 log.log(JSON.stringify(summary));
 return {
  action,
  closed,
  closedPostRolloutClaimed,
  reported,
  terminalClosed,
  terminalReported,
  terminalSkippedRace,
  d3Closed,
  d3Checks:d3Budget.checks,
  d3SkippedOnChain:d3Budget.skippedOnChain,
  d3SkippedByCheckLimit:d3Budget.skippedByCheckLimit,
  d3SkippedRace,
  probedCount,
  skippedByProbeLimit,
  restBudgetStopped,
  skippedClaimed,
  skippedStale,
  skippedNonSubmission,
  skippedByLimit,
  errors,
  distinctUncreditedAccounts24h,
  truncated:Boolean(truncated),
  ...(rateLimit?{rateLimit}:{}),
  ...(restRateLimit?{restRateLimit}:{}),
 };
}

export async function main(env=process.env,log=console,argv=process.argv.slice(2)){
 const sweep=Array.isArray(argv)&&argv.includes('--sweep');
 const config=capConfig(env);
 if(!config.enabled){
  log.log(JSON.stringify({event:sweep?'intake-cap-sweep':'intake-cap',action:'disabled'}));
  return {action:'disabled'};
 }
 const problem=loadIntakeCapProblem(env,{sweep});
 const github=new GitHub({repository:problem.descriptor.repository,token:env.GITHUB_TOKEN});
 if(sweep){
  const rawMax=typeof env.OPEN_INTAKE_SWEEP_MAX_CLOSE==='string'?env.OPEN_INTAKE_SWEEP_MAX_CLOSE.trim():'';
  const parsedMax=rawMax?Number(rawMax):NaN;
  const maxClose=Number.isSafeInteger(parsedMax)&&parsedMax>=0?parsedMax:DEFAULT_SWEEP_MAX_CLOSE;
  try{
   return await runIntakeCapSweep({github,problem,config,maxClose,log});
  }catch(error){
   log.warn(`::warning::Intake cap sweep failed open: ${oneLine(error)}`);
   return {action:'fail-open',error:oneLine(error)};
  }
 }
 if(!env.GITHUB_EVENT_PATH)throw Error('GITHUB_EVENT_PATH is required');
 const event=JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH,'utf8'));
 const pr=event?.pull_request;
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
