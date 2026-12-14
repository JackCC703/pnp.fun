#!/usr/bin/env node
// Backlog audit & cleanup tool for the per-contributor in-flight cap.
// Dry-run by default: prints the pre-rollout report and action plan.
// Acts ONLY with `--run`, and NEVER closes Tier 1 (registered) or Tier 2 (claimed) PRs.
//
// Usage:
//   node scripts/intake-cap-backlog.mjs --repo MuncleUscles/pq-evm-blueprints [--pool 100] [--json]
//   node scripts/intake-cap-backlog.mjs --all-tracks [--pool 100] [--mode enforce] [--lockout-mode enforce]
//   node scripts/intake-cap-backlog.mjs --repo MuncleUscles/pq-evm-blueprints --run --max-close 50
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {GitHub} from '../src/github.mjs';
import {readEvidenceFile} from '../github/evidence-file.mjs';
import {capConfig,classifyOpenPrsForCap,formatCapCloseComment,hasEnforcedReason,isReasonEnforced,trackScopeAddresses} from '../src/intake-cap.mjs';
import {hasVerifiedAuthorClaim,verifyAuthorClaimComment} from '../github/open-intake-cap.mjs';

export const ALL_TRACKS=[
 'MuncleUscles/pq-evm-blueprints',
 'MuncleUscles/verified-ethereum',
 'MuncleUscles/post-quantum-signatures',
 'MuncleUscles/keccak-proving',
 'MuncleUscles/pq-theory',
 'MuncleUscles/pq-ratchets',
];

import {addsResearchRecord,currentResearchHead,isResearchSubmissionPr} from '../github/intake-submission.mjs';
const MAX_BACKLOG_COMMENT_PAGES=5;
export const WORK_CONSERVING_MIN_ELIGIBLE=35;
const ACTIVE_INDEX_STATUSES=new Set([
 'verifying','registration-pending','submitted','provisional','challenged','approved','dependency-audit-pending',
 'registered','pending','adjudicating','credit-pending','undetermined',
]);
const DECIDED_STATUSES=new Set(['credited','approved','rejected','invalid']);
const DAY_MS=24*60*60*1000;
const WINDOW_14D_MS=14*DAY_MS;
const positiveId=value=>Number.isSafeInteger(value)&&value>0;

export const BACKLOG_PR_QUERY=`query($owner:String!,$name:String!,$branch:String!,$cursor:String,$size:Int!){
  repository(owner:$owner,name:$name){
    pullRequests(states:OPEN,baseRefName:$branch,first:$size,after:$cursor,orderBy:{field:CREATED_AT,direction:ASC}){
      pageInfo{hasNextPage endCursor}
      nodes{
        databaseId number isDraft createdAt updatedAt headRefOid baseRefName
        author{__typename login ...on User{databaseId} ...on Bot{databaseId} ...on Organization{databaseId} ...on Mannequin{databaseId}}
        files(first:20){
          pageInfo{hasNextPage} nodes{path changeType}
        }
        comments(first:100){
          pageInfo{hasNextPage}
          nodes{
            databaseId body createdAt updatedAt
            author{__typename ...on User{databaseId} ...on Bot{databaseId} ...on Organization{databaseId} ...on Mannequin{databaseId}}
          }
        }
      }
    }
  }
}`;

export function parseArgs(argv){
 const opts={
  repos:[],
  allTracks:false,
  run:false,
  pool:null,
  mode:'enforce',
  lockoutMode:'enforce',
  maxClose:Infinity,
  branch:'research',
  maxPrs:5000,
  evidenceDir:null,
  evidenceDirMap:null,
  json:false,
 };
 for(let i=0;i<argv.length;i++){
  const arg=argv[i];
  if(arg==='--repo'){
   const value=argv[++i];
   if(!value||!/^[\w.-]+\/[\w.-]+$/.test(value))throw Error(`Invalid --repo: ${value}`);
   opts.repos.push(value);
  }else if(arg==='--all-tracks')opts.allTracks=true;
  else if(arg==='--run')opts.run=true;
  else if(arg==='--pool'){
   const value=argv[++i];
   if(value==='off'){
    opts.pool='off';
   }else{
    const n=Number(value);
    if(!Number.isSafeInteger(n)||n<1||n>10000)throw Error('--pool must be an integer 1..10000 or off');
    opts.pool=n;
   }
  }else if(arg==='--mode'){
   const value=argv[++i];
   if(!['report','enforce'].includes(value))throw Error('--mode must be report or enforce');
   opts.mode=value;
  }else if(arg==='--lockout-mode'){
   const value=argv[++i];
   if(!['off','report','enforce'].includes(value))throw Error('--lockout-mode must be off, report, or enforce');
   opts.lockoutMode=value;
  }else if(arg==='--max-close'){
   const n=Number(argv[++i]);
   if(!Number.isSafeInteger(n)||n<0)throw Error('--max-close must be a non-negative integer');
   opts.maxClose=n;
  }else if(arg==='--branch')opts.branch=argv[++i]||'research';
  else if(arg==='--max-prs'){
   const n=Number(argv[++i]);
   if(!Number.isSafeInteger(n)||n<1)throw Error('--max-prs must be a positive integer');
   opts.maxPrs=n;
  }else if(arg==='--evidence-dir'){
   const value=argv[++i];
   if(!value)throw Error('--evidence-dir requires a directory path');
   opts.evidenceDir=value;
  }else if(arg==='--evidence-dir-map'){
   const raw=argv[++i];
   if(!raw)throw Error('--evidence-dir-map requires a JSON object');
   let parsed;
   try{parsed=JSON.parse(raw);}catch{throw Error('Invalid JSON for --evidence-dir-map');}
   if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('--evidence-dir-map must be a JSON object');
   opts.evidenceDirMap=parsed;
  }else if(arg==='--json')opts.json=true;
  else if(arg==='--help'||arg==='-h'){
   console.log('Usage: node scripts/intake-cap-backlog.mjs --repo <owner/repo> | --all-tracks [--pool <N>] [--mode enforce] [--lockout-mode enforce] [--evidence-dir <dir>] [--evidence-dir-map <json>] [--run] [--max-close <N>] [--json]');
   process.exit(0);
  }else throw Error(`Unknown argument: ${arg}`);
 }
 if(opts.allTracks)opts.repos=[...ALL_TRACKS];
 if(!opts.repos.length)throw Error('Provide --repo <owner/repo> or --all-tracks');
 return opts;
}

function resolveGitHubToken(env=process.env){
 if(env.GITHUB_TOKEN?.trim())return env.GITHUB_TOKEN.trim();
 if(env.GH_TOKEN?.trim())return env.GH_TOKEN.trim();
 try{
  const token=execFileSync('gh',['auth','token'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
  return token||null;
 }catch{
  return null;
 }
}

const pageTooHeavy=err=>/^GitHub 50[234]$/.test(err?.message||'')||['TimeoutError','AbortError'].includes(err?.name)||
 (err?.code==='GITHUB_GRAPHQL_ERROR'&&/time(d)? ?out/i.test(err.message||''));

export async function fetchOpenPrsForBacklog(github,{branch='research',maxPrs=5000}={}){
 const [owner,name]=github.repository.split('/');
 const prs=[];
 let cursor=null,size=50,truncated=false;
 while(prs.length<maxPrs){
  let data;
  for(;;){
   const variables={owner,name,branch,cursor,size:Math.min(size,maxPrs-prs.length)};
   try{
    data=await github.graphql(BACKLOG_PR_QUERY,variables);
    break;
   }catch(err){
    if(!pageTooHeavy(err)||size<=10)throw err;
    size=Math.max(10,Math.ceil(size/2));
   }
  }
  const conn=data?.repository?.pullRequests;
  if(!Array.isArray(conn?.nodes))throw Error('Malformed GraphQL pullRequests response');
  for(const node of conn.nodes){
   if(!node||!positiveId(node.number))continue;
   const authorId=positiveId(node.author?.databaseId)?node.author.databaseId:null;
   const isSubmission=node.baseRefName===branch?addsResearchRecord(node.files):false;
   const comments=(node.comments?.nodes||[]).filter(Boolean);
   let verifiedClaim=null;
   for(const c of comments){
    const verified=await verifyAuthorClaimComment({
     comment:c,
     prNumber:node.number,
     headSha:node.headRefOid??null,
     authorId,
     repository:github.repository,
    });
    if(verified){verifiedClaim=verified;break;}
   }
   let hasSignedClaim=Boolean(verifiedClaim);
   let signedWallet=verifiedClaim?.wallet??null;
   let claimCommentId=verifiedClaim?.commentId??null;
   if(!hasSignedClaim&&node.comments?.pageInfo?.hasNextPage){
    // >100 comments: paginate via REST, or fail closed (treat as potentially claimed so never closed).
    let resolved=false;
    if(typeof github.request==='function'){
     try{
      for(let page=2;page<=MAX_BACKLOG_COMMENT_PAGES;page++){
       const batch=await github.request(`/issues/${node.number}/comments?per_page=100&page=${page}`);
       if(!Array.isArray(batch))break;
       for(const c of batch){
        const verified=await verifyAuthorClaimComment({
         comment:c,
         prNumber:node.number,
         headSha:node.headRefOid??null,
         authorId,
         repository:github.repository,
        });
        if(verified){
         hasSignedClaim=true;
         signedWallet=verified.wallet;
         claimCommentId=verified.commentId;
         resolved=true;
         break;
        }
       }
       if(resolved)break;
       if(batch.length<100){resolved=true;break;}
      }
     }catch{
      // Fail closed below.
     }
    }
    if(!resolved)hasSignedClaim=true;
   }
   const lastActivityMs=Math.max(
    Date.parse(node.updatedAt||node.createdAt)||0,
    ...comments.map(c=>Date.parse(c.updatedAt||c.createdAt)||0)
   );
   prs.push({
    number:node.number,
    id:node.databaseId??null,
    createdAt:node.createdAt,
    updatedAt:node.updatedAt||node.createdAt,
    lastActivityAt:lastActivityMs?new Date(lastActivityMs).toISOString():node.createdAt,
    headSha:node.headRefOid??null,
    authorId,
    authorLogin:node.author?.login??null,
    isDraft:Boolean(node.isDraft),
    isSubmission,
    hasSignedClaim,
    signedWallet,
    claimCommentId,
   });
  }
  if(!conn.pageInfo?.hasNextPage||!conn.pageInfo.endCursor)break;
  cursor=conn.pageInfo.endCursor;
  if(prs.length>=maxPrs){truncated=true;break;}
 }
 return {prs,truncated};
}

async function fetchDeploymentFromMain(github){
 try{
  const meta=await github.request('/contents/.open-math/open-deployment.json?ref=main');
  if(meta?.encoding==='base64'&&typeof meta.content==='string'){
   return JSON.parse(Buffer.from(meta.content.replace(/[\r\n]/g,''),'base64').toString('utf8'));
  }
 }catch{
  return null;
 }
 return null;
}

function decisionForPr(byPrNumber,prNumber){
 if(byPrNumber instanceof Map)return byPrNumber.get(prNumber)??null;
 if(byPrNumber&&typeof byPrNumber==='object')return byPrNumber[prNumber]??byPrNumber[String(prNumber)]??null;
 return null;
}

function isRegisteredInIndex(entry){
 if(!entry||typeof entry!=='object')return false;
 if(ACTIVE_INDEX_STATUSES.has(entry.status))return true;
 if(entry.registered===true&&!DECIDED_STATUSES.has(entry.status)&&entry.status!=='expired')return true;
 return false;
}

function computeTopCreditedWallets({indexEntries,deployment,submissionPrs,prOutcomes,byAccount,now}){
 const scope=trackScopeAddresses(deployment);
 const scoped=indexEntries.filter(entry=>
  scope.size===0||!entry.contract||scope.has(entry.contract.toLowerCase())
 );
 const wallets=new Map();
 for(const entry of scoped){
  const wallet=typeof entry.wallet==='string'?entry.wallet.toLowerCase():null;
  if(!wallet)continue;
  let rec=wallets.get(wallet);
  if(!rec){
   rec={wallet,authorIds:new Set(),creditedAll:0,credited14d:0,decided14d:0,openPrs:0,untouched:0,held:0,wouldClose:0};
   wallets.set(wallet,rec);
  }
  if(positiveId(entry.githubAuthorId))rec.authorIds.add(entry.githubAuthorId);
  if(entry.status==='credited')rec.creditedAll++;
  const ts=Date.parse(entry.decidedAt??entry.updatedAt??'');
  if(DECIDED_STATUSES.has(entry.status)&&Number.isFinite(ts)&&now-ts<=WINDOW_14D_MS){
   rec.decided14d++;
   if(entry.status==='credited')rec.credited14d++;
  }
 }

 const authorToWallets=new Map();
 for(const rec of wallets.values()){
  for(const aid of rec.authorIds){
   let list=authorToWallets.get(aid);
   if(!list){list=[];authorToWallets.set(aid,list);}
   list.push(rec);
  }
 }
 for(const pr of submissionPrs){
  const linked=pr.authorId!==null?authorToWallets.get(pr.authorId):null;
  if(!linked)continue;
  const outcome=prOutcomes.get(pr.number);
  for(const rec of linked){
   rec.openPrs++;
   if(outcome==='would-close')rec.wouldClose++;
   else if(outcome==='held')rec.held++;
   else rec.untouched++;
  }
 }

 const sorted=[...wallets.values()]
  .filter(w=>w.creditedAll>0)
  .sort((a,b)=>b.creditedAll-a.creditedAll||b.credited14d-a.credited14d||a.wallet.localeCompare(b.wallet))
  .slice(0,20);

 return sorted.map(w=>{
  const share14d=w.decided14d>0?w.credited14d/w.decided14d:0;
  // Cap formula: 2 + round(credited14d * share14d), ceiling 50 (base 2 for credited accounts).
  const fallbackCap=Math.min(50,2+Math.round(w.credited14d*share14d));
  let minCap=Infinity;
  for(const aid of w.authorIds){
   const acct=byAccount instanceof Map?(byAccount.get(String(aid))??byAccount.get(aid)):(byAccount?.[String(aid)]??byAccount?.[aid]);
   const capVal=acct?.stats?.cap??acct?.cap;
   if(Number.isSafeInteger(capVal))minCap=Math.min(minCap,capVal);
  }
  const computedCap=Number.isFinite(minCap)?minCap:fallbackCap;
  return {
   wallet:w.wallet,
   authorIds:[...w.authorIds],
   creditedAll:w.creditedAll,
   credited14d:w.credited14d,
   decided14d:w.decided14d,
   creditShare14d:Number(share14d.toFixed(3)),
   cap:computedCap,
   openPrs:w.openPrs,
   eligible:w.untouched,
   untouched:w.untouched,
   held:w.held,
   wouldClose:w.wouldClose,
  };
 });
}

export function analyzeTrackBacklog({repo,prs,truncated=false,indexEntries=[],deployment=null,config,now=Date.now()}){
 const submissionPrs=prs.filter(pr=>pr.isSubmission===true);
 const incompleteFilePrs=prs.filter(pr=>pr.isSubmission===null);
 const nonSubmissionPrs=prs.filter(pr=>pr.isSubmission!==true&&pr.isSubmission!==null);

 const registeredPrNumbers=new Set();
 const creditedAuthorIds=new Set();
 const scope=trackScopeAddresses(deployment);
 for(const entry of indexEntries){
  if(scope.size>0&&entry.contract&&!scope.has(entry.contract.toLowerCase()))continue;
  if(positiveId(entry.pr)&&isRegisteredInIndex(entry))registeredPrNumbers.add(entry.pr);
  if(entry.status==='credited'&&positiveId(entry.githubAuthorId))creditedAuthorIds.add(entry.githubAuthorId);
 }

 const classification=classifyOpenPrsForCap({
  prs:submissionPrs,
  indexEntries,
  deployment,
  config,
  now,
 });

 const untouched=[];
 const held=[];
 const wouldClose=[];
 const prOutcomes=new Map();
 const accountsOverCap=new Set();
 const uncreditedAccounts=new Set();
 let uncreditedPrCount=0;
 const uncreditedByTier={tier1:0,tier2:0,tier3:0};

 for(const pr of submissionPrs){
  const decision=decisionForPr(classification?.byPrNumber,pr.number);
  const isTier1=registeredPrNumbers.has(pr.number)||decision?.tier===1;
  const isTier2=!isTier1&&(pr.hasSignedClaim||decision?.tier===2);
  const isUncredited=pr.authorId===null||!creditedAuthorIds.has(pr.authorId);
  if(isUncredited){
   uncreditedPrCount++;
   if(pr.authorId!==null)uncreditedAccounts.add(pr.authorId);
   if(isTier1)uncreditedByTier.tier1++;
   else if(isTier2)uncreditedByTier.tier2++;
   else uncreditedByTier.tier3++;
  }

  const closeReasons=(Array.isArray(decision?.openCloseReasons)?decision.openCloseReasons:(decision?.openCloseReason?[decision.openCloseReason]:[]))
   .filter(r=>r&&r!=='uncredited-pool');
  const overCapForClose=Boolean(decision?.overCapAtOpen&&closeReasons.length>0);
  const heldForSelection=Boolean(isTier2&&(decision?.holdReason||decision?.eligibleForSelection===false));
  const overCap=isTier2?(overCapForClose||heldForSelection):overCapForClose;
  if(overCap&&pr.authorId!==null)accountsOverCap.add(pr.authorId);

  if(isTier1||!overCap){
   untouched.push({pr,tier:isTier1?1:isTier2?2:3,decision});
   prOutcomes.set(pr.number,'untouched');
  }else if(isTier2){
   // Tier 2 (signed claim, not registered): ALWAYS held, NEVER closed.
   held.push({pr,tier:2,decision});
   prOutcomes.set(pr.number,'held');
  }else{
   // Tier 3 (unclaimed) and over account cap / lockout (never uncredited-pool): eligible for close.
   wouldClose.push({pr,tier:3,decision});
   prOutcomes.set(pr.number,'would-close');
  }
 }

 const heldIdleAge={le3d:0,gt3d:0,gt7d:0,gt14d:0};
 for(const {pr} of held){
  const ts=Date.parse(pr.lastActivityAt||pr.updatedAt||pr.createdAt||'');
  const ageDays=Number.isFinite(ts)?(now-ts)/DAY_MS:0;
  if(ageDays>14)heldIdleAge.gt14d++;
  if(ageDays>7)heldIdleAge.gt7d++;
  if(ageDays>3)heldIdleAge.gt3d++;
  else heldIdleAge.le3d++;
 }

 // Recent 24h arrivals impact estimate (purely from observed queue, no time estimates).
 const recent24h=submissionPrs.filter(pr=>{
  const ts=Date.parse(pr.createdAt||'');
  return Number.isFinite(ts)&&now-ts<=DAY_MS;
 });
 const uncreditedAccounts24h=new Set();
 for(const pr of recent24h){
  if(pr.authorId!==null&&!creditedAuthorIds.has(pr.authorId))uncreditedAccounts24h.add(pr.authorId);
 }
 const distinctUncreditedAccounts24h=uncreditedAccounts24h.size;
 const recentImpacted=recent24h.filter(pr=>prOutcomes.get(pr.number)!=='untouched').length;
 const recentClosed=recent24h.filter(pr=>prOutcomes.get(pr.number)==='would-close').length;
 const recentHeld=recent24h.filter(pr=>prOutcomes.get(pr.number)==='held').length;

 const top20CreditedWallets=computeTopCreditedWallets({
  indexEntries,
  deployment,
  submissionPrs,
  prOutcomes,
  byAccount:classification?.byAccount,
  now,
 });
 const top20AnyClosed=top20CreditedWallets.some(w=>w.wouldClose>0);
 const eligibleTier2Count=untouched.filter(x=>x.tier===2).length;
 const heldNonLockedCount=held.filter(x=>!x.decision?.lockedOut).length;

 return {
  repo,
  truncated,
  totals:{
   openPrs:prs.length,
   submissionPrs:submissionPrs.length,
   incompleteFilePrsSkipped:incompleteFilePrs.length,
   nonSubmissionPrsSkipped:nonSubmissionPrs.length,
   accountsOverCap:accountsOverCap.size,
   untouched:untouched.length,
   untouchedTier1:untouched.filter(x=>x.tier===1).length,
   held:held.length,
   wouldClose:wouldClose.length,
  },
  workConserving:{
   threshold:WORK_CONSERVING_MIN_ELIGIBLE,
   eligibleTier2Count,
   heldNonLockedCount,
   wouldFireWorkConserving:eligibleTier2Count<WORK_CONSERVING_MIN_ELIGIBLE,
  },
  uncredited:{
   distinctAccounts:uncreditedAccounts.size,
   distinctAccounts24h:distinctUncreditedAccounts24h,
   openPrs:uncreditedPrCount,
   byTier:uncreditedByTier,
   configuredPool:config.uncreditedPool,
  },
  distinctUncreditedAccounts24h,
  heldIdleAge,
  arrivalsImpact24h:{
   observedSubmissions24h:recent24h.length,
   wouldBeUntouched:recent24h.length-recentImpacted,
   wouldBeHeld:recentHeld,
   wouldBeClosed:recentClosed,
   reductionShare:recent24h.length>0?Number((recentImpacted/recent24h.length).toFixed(3)):0,
  },
  top20CreditedWallets,
  top20ZeroClosedConfirmed:!top20AnyClosed,
  plan:{
   untouched,
   held,
   wouldClose,
  },
 };
}

function formatTextReport(report,closedResults=null){
 const lines=[];
 lines.push(`=== ${report.repo} ===`);
 if(report.truncated)lines.push('  WARNING: Open PR listing reached --max-prs limit; counts are a lower bound.');
 lines.push(`  Open PRs: ${report.totals.openPrs} (${report.totals.submissionPrs} research submissions, ${report.totals.nonSubmissionPrsSkipped} non-submission/maintenance skipped${report.totals.incompleteFilePrsSkipped?`, ${report.totals.incompleteFilePrsSkipped} incomplete-file skipped`:''})`);
 lines.push(`  Accounts over cap: ${report.totals.accountsOverCap}`);
 lines.push(`  Submissions: ${report.totals.untouched} untouched (${report.totals.untouchedTier1} Tier 1 registered), ${report.totals.held} held (Tier 2 claimed, never closed), ${report.totals.wouldClose} would close (Tier 3 unclaimed)`);
 lines.push(`  Work-conserving release (threshold=${report.workConserving.threshold}): eligibleTier2=${report.workConserving.eligibleTier2Count}, heldNonLocked=${report.workConserving.heldNonLockedCount}, wouldFire=${report.workConserving.wouldFireWorkConserving}`);
 lines.push(`  Uncredited pool (configured=${report.uncredited.configuredPool}): ${report.uncredited.distinctAccounts} distinct uncredited accounts holding ${report.uncredited.openPrs} open PRs (T1=${report.uncredited.byTier.tier1}, T2=${report.uncredited.byTier.tier2}, T3=${report.uncredited.byTier.tier3}; ${report.distinctUncreditedAccounts24h} distinct opened in last 24h)`);
 lines.push(`  Held PR idle age: <=3d: ${report.heldIdleAge.le3d}, >3d: ${report.heldIdleAge.gt3d}, >7d: ${report.heldIdleAge.gt7d}, >14d: ${report.heldIdleAge.gt14d}`);
 lines.push(`  Observed 24h arrivals impact: ${report.arrivalsImpact24h.observedSubmissions24h} submissions -> ${report.arrivalsImpact24h.wouldBeUntouched} untouched, ${report.arrivalsImpact24h.wouldBeHeld} held, ${report.arrivalsImpact24h.wouldBeClosed} closed (${Math.round(report.arrivalsImpact24h.reductionShare*100)}% capped)`);
 lines.push(`  Top 20 credited wallets (0 closed confirmed: ${report.top20ZeroClosedConfirmed}):`);
 for(const w of report.top20CreditedWallets){
  lines.push(`    ${w.wallet}  authors=[${w.authorIds.join(',')}]  credited=${w.creditedAll} (14d: ${w.credited14d}/${w.decided14d}, share=${w.creditShare14d})  cap=${w.cap}  open=${w.openPrs} (eligible=${w.eligible}, held=${w.held}, close=${w.wouldClose})`);
 }
 if(closedResults){
  lines.push(`  Executed closes: ${closedResults.closed.length} closed, ${closedResults.errors.length} errors, ${closedResults.skippedByLimit} skipped by --max-close`);
 }
 return lines.join('\n');
}

export async function executeBacklogCloses({github,repo,wouldClose,config,maxClose=Infinity,branch='research'}){
 const closed=[];
 const errors=[];
 let skippedByLimit=0;
 let skippedClaimed=0;
 for(const item of wouldClose){
  // Hard safety invariant: NEVER close Tier 1 or Tier 2 PRs, and never close non-submissions or incomplete-file PRs.
  if(item.tier!==3||item.pr.hasSignedClaim||item.pr.isSubmission!==true)continue;
  const reasons=(Array.isArray(item.decision?.openCloseReasons)?item.decision.openCloseReasons:(item.decision?.openCloseReason?[item.decision.openCloseReason]:[]))
   .filter(reason=>reason&&reason!=='uncredited-pool');
  const enforced=item.decision
   ?hasEnforcedReason(reasons,config)
   :config?.mode==='enforce';
  if(!enforced)continue;
  if(closed.length>=maxClose){skippedByLimit++;continue;}
  try{
   if((await isResearchSubmissionPr(github,item.pr.number))!==true||!await currentResearchHead(github,item.pr,branch))continue;
   if(await hasVerifiedAuthorClaim(github,item.pr,{repository:repo})){skippedClaimed++;continue;}
   const enforcedReason=reasons.find(reason=>isReasonEnforced(reason,config))??reasons[0]??null;
   const commentDecision=item.decision?{...item.decision,openCloseReason:enforcedReason}:item.decision;
   const body=formatCapCloseComment({decision:commentDecision,config,repo});
   await github.request(`/issues/${item.pr.number}/comments`,{method:'POST',body:{body}});
   if(!await currentResearchHead(github,item.pr,branch))continue;
   if(await hasVerifiedAuthorClaim(github,item.pr,{repository:repo})){skippedClaimed++;continue;}
   await github.request(`/pulls/${item.pr.number}`,{method:'PATCH',body:{state:'closed'}});
   closed.push(item.pr.number);
  }catch(err){
   errors.push({pr:item.pr.number,error:String(err?.message||err)});
  }
 }
 return {closed,errors,skippedByLimit,skippedClaimed};
}

export function resolveLocalEvidenceIndex(repo,{evidenceDir=null,evidenceDirMap=null,allTracks=false,repos=[]}={}){
 const repoName=repo.split('/')[1]||repo;
 if(evidenceDirMap){
  const mapped=evidenceDirMap[repo]??evidenceDirMap[repoName]??null;
  if(mapped){
   const file=mapped.endsWith('.json')?mapped:path.join(mapped,'index.json');
   if(!fs.existsSync(file))throw Error(`Local evidence index not found for ${repo}: ${file}`);
   return {data:JSON.parse(fs.readFileSync(file,'utf8')),source:file};
  }
 }
 if(evidenceDir){
  const candidates=[
   path.join(evidenceDir,repoName,'index.json'),
   path.join(evidenceDir,repo,'index.json'),
   ...(!allTracks&&repos.length<=1?[path.join(evidenceDir,'index.json')]:[]),
  ];
  for(const file of candidates){
   if(fs.existsSync(file))return {data:JSON.parse(fs.readFileSync(file,'utf8')),source:file};
  }
  throw Error(`Local evidence index not found for ${repo} under ${evidenceDir} (tried: ${candidates.join(', ')})`);
 }
 return null;
}

export async function main(argv=process.argv.slice(2),env=process.env){
 const opts=parseArgs(argv);
 const token=resolveGitHubToken(env);
 if(!token)throw Error('GitHub token required (set GITHUB_TOKEN or authenticate with `gh auth login`)');

 const capEnv={
  ...env,
  OPEN_INTAKE_CAP:opts.mode,
  OPEN_INTAKE_FAILURE_LOCKOUT:opts.lockoutMode,
  ...(opts.pool!==null?{OPEN_INTAKE_UNCREDITED_POOL:String(opts.pool)}:{}),
 };
 const config=capConfig(capEnv);

 const reports=[];
 for(const repo of opts.repos){
  const github=new GitHub({repository:repo,token});
  const localIndex=resolveLocalEvidenceIndex(repo,opts);
  const [{prs,truncated},indexFound,deployment]=await Promise.all([
   fetchOpenPrsForBacklog(github,{branch:opts.branch,maxPrs:opts.maxPrs}),
   localIndex?Promise.resolve(localIndex):readEvidenceFile(github,'index.json').catch(()=>null),
   fetchDeploymentFromMain(github),
  ]);
  const indexEntries=Array.isArray(indexFound?.data?.entries)?indexFound.data.entries:[];
  const report=analyzeTrackBacklog({repo,prs,truncated,indexEntries,deployment,config});
  let closeResult=null;
  if(opts.run){
   closeResult=await executeBacklogCloses({
    github,
    repo,
    wouldClose:report.plan.wouldClose,
    config,
    maxClose:opts.maxClose,
    branch:opts.branch||deployment?.branch||'research',
   });
  }
  const summary={...report,plan:{
   untouchedPrs:report.plan.untouched.map(x=>x.pr.number),
   heldPrs:report.plan.held.map(x=>x.pr.number),
   wouldClosePrs:report.plan.wouldClose.map(x=>x.pr.number),
  },...(closeResult?{closeResult}:{})};
  reports.push(summary);
  if(!opts.json)console.log(formatTextReport(report,closeResult));
 }
 if(opts.json){
  console.log(JSON.stringify({mode:opts.run?'run':'dry-run',config,reports},null,2));
 }
 return reports;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main().catch(error=>{
  console.error(error?.message||error);
  process.exitCode=1;
 });
}
