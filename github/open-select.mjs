import {addsResearchRecord,isResearchSubmissionPr} from './intake-submission.mjs';
import {buildCapIndex,capConfig,classifyOpenPrsForCap,countTier1Reservations,evaluateCandidateForSelection,hasEnforcedReason,isTier1Claim,trackScopeAddresses} from '../src/intake-cap.mjs';
import {cooldownUntil} from '../src/formal-intake.mjs';
import {intakeIndexPath,validateIntakeRows} from './intake-index.mjs';
// Select one eligible signed comment using reviewed problem data. The worker
// and verifier independently enforce the submission, receipt and merge gates.
import fs from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {recoverExecutorOperation,recoverResearchOperation,temporaryStudioHistoryFailure} from './research-recovery.mjs';
import {recoverMessageAddress} from 'viem';
import {GitHub} from '../src/github.mjs';
import {clientFor,read} from './runtime.mjs';
import {withStudioBatchPacing} from './batch-studio-client.mjs';
import {clearEvidence,deploymentCatchup,deploymentSuccessor} from './open-handoff.mjs';
import {readEvidenceFile} from './evidence-file.mjs';
import {walletIntake} from '../src/wallet-intake.mjs';
import {openBuildPlan} from './open-build-plan.mjs';
import {fetchVerifiedPreverifyArtifact,intakeSince,isolatedProofRejection,listPreverifyArtifactState,preverifyBeforeStart,WAIT_FOR_PREVERIFY,preverifyHoldProbe,preverifyPendingReader} from './preverify-cache.mjs';
import {canonical,digest,message} from '../src/security.mjs';
import {loadOpenProblem,policyMilestones,validateOpenClaim,verifyOpenCheckout,withPolicyGrace} from '../src/open-research.mjs';
import {isCanonicalAncestor,openClaimStillMergeable,pathsAbsentFromTree,readCommitTree,requiresUpToDateBranch,submissionSlugCandidatePaths} from '../src/canonical-ancestor.mjs';

const PROTOCOL_ROOT=process.env.OPEN_MATH_VERIFIER_DIR||fileURLToPath(new URL('../',import.meta.url));
const TERMINAL=new Set(['invalid','expired']);
const terminalEntry=entry=>TERMINAL.has(entry.status)||(entry.status==='rejected'&&entry.needsResume!==true);
const PREFIX=/^Open-Mathematics-Claim: ([a-f0-9]{64})\n```json\n([\s\S]+)\n```\s*$/;
const RELAXED_PREFIX=/^Open-Mathematics-Claim: ([a-f0-9]{64})\r?\n```json\r?\n([\s\S]+)\r?\n```\s*$/;
const CONTRIBUTION_ID=/^pr-[1-9][0-9]*-[a-f0-9]{12}-[a-f0-9]{12}$/;
export const positiveId=value=>Number.isSafeInteger(value)&&value>0;
// Status, hint and preflight markers count only on bot-authored comments: anyone can paste
// a marker into a PR comment, and the worker cannot (and must not) edit a user's comment.
export const botComment=c=>typeof c?.body==='string'&&c?.user?.type==='Bot';
const oldest=(a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||a.id-b.id;
export const MAX_OPEN_PR_PAGES=5,MAX_COMMENT_PAGES=3;
// Scan up to 2,000 PRs over GraphQL on the five formal ETHPQ tracks.
// REST, other tracks and the separate notification pass stay at 500.
const largeQueues=new Set([
 'muncleuscles/verified-ethereum','muncleuscles/pq-evm-blueprints',
 'muncleuscles/post-quantum-signatures','muncleuscles/keccak-proving','muncleuscles/pq-theory',
]);
export const openQueuePageLimit=repository=>largeQueues.has(repository?.toLowerCase())?20:MAX_OPEN_PR_PAGES;
const PAGE_SIZE=100;
// Bounded REST pagination: keeps fetching while GitHub returns full pages.
// Returns null when any page is malformed so callers keep their own fail-closed policy.
export async function requestPages(github,url,maxPages){
 const items=[];
 for(let page=1;page<=maxPages;page++){
  const batch=await github.request(`${url}${url.includes('?')?'&':'?'}per_page=${PAGE_SIZE}&page=${page}`);
  if(!Array.isArray(batch))return null;
  items.push(...batch);
  if(batch.length<PAGE_SIZE)break;
 }
 return items;
}

export const OPEN_PR_QUEUE_QUERY=`query($owner:String!,$name:String!,$branch:String!,$cursor:String,$size:Int!){
  repository(owner:$owner,name:$name){
    pullRequests(states:OPEN,baseRefName:$branch,first:$size,after:$cursor,orderBy:{field:CREATED_AT,direction:ASC}){
      pageInfo{hasNextPage endCursor}
      nodes{
        databaseId number state isDraft mergeable createdAt baseRefName baseRefOid headRefOid
        author{__typename ...on User{databaseId} ...on Bot{databaseId} ...on Organization{databaseId} ...on Mannequin{databaseId}}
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

export const OPEN_PR_QUEUE_CAP_QUERY=`query($owner:String!,$name:String!,$branch:String!,$cursor:String,$size:Int!){
  repository(owner:$owner,name:$name){
    pullRequests(states:OPEN,baseRefName:$branch,first:$size,after:$cursor,orderBy:{field:CREATED_AT,direction:ASC}){
      pageInfo{hasNextPage endCursor}
      nodes{
        databaseId number state isDraft mergeable createdAt baseRefName baseRefOid headRefOid
        files(first:20){pageInfo{hasNextPage} nodes{path changeType}}
        author{__typename ...on User{databaseId login} ...on Bot{databaseId} ...on Organization{databaseId} ...on Mannequin{databaseId}}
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

export const OPEN_PR_SUMMARY_QUERY=`query($owner:String!,$name:String!,$branch:String!,$cursor:String,$size:Int!){
  repository(owner:$owner,name:$name){
    pullRequests(states:OPEN,baseRefName:$branch,first:$size,after:$cursor,orderBy:{field:CREATED_AT,direction:ASC}){
      pageInfo{hasNextPage endCursor}
      nodes{
        databaseId number isDraft createdAt baseRefName headRefOid
        files(first:20){pageInfo{hasNextPage} nodes{path changeType}}
        author{__typename ...on User{databaseId login} ...on Bot{databaseId} ...on Organization{databaseId} ...on Mannequin{databaseId}}
      }
    }
  }
}`;

const mapActor=actor=>positiveId(actor?.databaseId)?{id:actor.databaseId,type:actor.__typename==='Bot'?'Bot':'User'}:null;

// Pull requests per GraphQL page. GitHub cuts a query off at about 10 s: a page of 100
// with every comment body took 9 to 12 s on the largest track (2.3 MB), a page of 50
// about 5 s. A page that still fails is asked for again at half the size.
export const GRAPHQL_PR_PAGE=50;
const GRAPHQL_PR_PAGE_MIN=10;
// One line of an error for a log or a workflow annotation.
const oneLine=err=>String(err?.message||err).replace(/[\r\n%]+/g,' ').slice(0,200);
// Failures a smaller page can cure: a gateway error or a timeout, not a refused query.
const pageTooHeavy=err=>/^GitHub 50[234]$/.test(err?.message||'')||['TimeoutError','AbortError'].includes(err?.name)||
 (err?.code==='GITHUB_GRAPHQL_ERROR'&&/time(d)? ?out/i.test(err.message||''));
const directPage=(_key,load)=>load();
const validPullPage=data=>Array.isArray(data?.repository?.pullRequests?.nodes);

// Fetch up to maxPages x 100 open PRs targeting `branch`, bundling the first 100
// comments per non-draft PR in a few GraphQL queries instead of one REST request
// per pull request, with a logged REST fallback when GraphQL is unavailable.
// Every selection under the executor lock pays for this listing, so the query must
// stay valid against GitHub's schema: `EnterpriseUserAccount` has no `databaseId`.
async function* openPullPages(github,branch,maxPages,log,readPage,capFiles){
 if(typeof github?.graphql==='function'&&github.token&&typeof github.repository==='string'){
  const [owner,name]=github.repository.split('/');
  if(owner&&name){
   try{
    const limit=maxPages*PAGE_SIZE;let cursor=null,size=GRAPHQL_PR_PAGE,fetched=0;
    while(fetched<limit){
     let data;
     for(;;){
      const variables={owner,name,branch,cursor,size:Math.min(size,limit-fetched)};
      const query=capFiles?OPEN_PR_QUEUE_CAP_QUERY:OPEN_PR_QUEUE_QUERY;
      try{
       data=await readPage(`pull-page:${capFiles?'cap:':''}${JSON.stringify(variables)}`,()=>github.graphql(query,variables),validPullPage);
       break;
      }
      catch(err){
       if(!pageTooHeavy(err)||size<=GRAPHQL_PR_PAGE_MIN)throw err;
       size=Math.max(GRAPHQL_PR_PAGE_MIN,Math.ceil(size/2));
       log.warn(`Open PR queue: a GraphQL page failed (${oneLine(err)}); asking again for ${size} pull requests.`);
      }
     }
     if(!validPullPage(data)){yield {items:null};return;}
     const conn=data.repository.pullRequests,items=[];
     fetched+=Math.max(1,conn.nodes.length);
     for(const node of conn.nodes){
      if(!node||!positiveId(node.number))continue;
      // A comment without a usable id cannot be selected: read that pull request over REST instead.
      const inline=!node.isDraft&&node.comments&&node.comments.pageInfo?.hasNextPage===false&&Array.isArray(node.comments.nodes)&&
       node.comments.nodes.every(c=>!c||positiveId(c.databaseId))
       ?node.comments.nodes.filter(Boolean).map(c=>({
        id:c.databaseId,body:c.body,created_at:c.createdAt,updated_at:c.updatedAt,
        issue_url:`https://api.github.com/repos/${github.repository}/issues/${node.number}`,
        user:mapActor(c.author),
       })):null;
      items.push({
       id:node.databaseId,number:node.number,
       state:node.state==='OPEN'?'open':String(node.state||'').toLowerCase(),
       draft:Boolean(node.isDraft),
       mergeable:node.mergeable==='MERGEABLE'?true:node.mergeable==='CONFLICTING'?false:null,
       created_at:node.createdAt,
       user:mapActor(node.author),
       base:{ref:node.baseRefName,sha:node.baseRefOid},
       head:{sha:node.headRefOid},
       _inlineComments:inline,
       ...(capFiles&&typeof node.author?.login==='string'?{authorLogin:node.author.login}:{}),
       ...(capFiles?{isSubmission:node.baseRefName!==branch?false:addsResearchRecord(node.files)}:{}),
      });
     }
     if(conn.pageInfo?.hasNextPage&&fetched>=limit&&maxPages>MAX_OPEN_PR_PAGES)
      log.warn(`::warning::Open PR queue: GraphQL scan reached the ${limit} pull request limit; newer pull requests remain unscanned.`);
     yield {items};
     if(!conn.pageInfo?.hasNextPage||!conn.pageInfo.endCursor)break;
     cursor=conn.pageInfo.endCursor;
    }
    return;
   }catch(err){
    // A rate limit is retried by the caller. Anything else (a rejected query, a timeout,
    // a 5xx on a large page) falls back to REST, and says so: the fallback costs one
    // request per pull request on every scan.
    if(err?.code==='GITHUB_RATE_LIMIT')throw err;
    log.warn(`::warning::Open PR queue: GraphQL listing failed (${oneLine(err)}); falling back to one REST request per pull request.`);
   }
  }
 }
 // REST needs a separate comment request per PR. Never double that cost during a GraphQL outage.
 const restPages=Math.min(maxPages,MAX_OPEN_PR_PAGES);
 if(restPages<maxPages)log.warn(`::warning::Open PR queue: REST fallback limited to the oldest ${restPages*PAGE_SIZE} pull requests.`);
 const url=`/pulls?state=open&base=${encodeURIComponent(branch)}&sort=created&direction=asc`;
 const request=path=>readPage(`pull-rest:${github.repository}:${path}`,()=>github.request(path),Array.isArray);
 const items=await requestPages({request},url,restPages);
 yield {items,rest:true};
}

export async function listOpenPullRequests(github,branch,maxPages=MAX_OPEN_PR_PAGES,{log=console,capFiles=capConfig().enabled}={}){
 const result=[];
 for await(const {items,rest} of openPullPages(github,branch,maxPages,log,directPage,capFiles)){
  if(rest||!items)return items;
  result.push(...items);
 }
 return result;
}

/**
 * Lightweight GraphQL listing of open PRs without comments (100 PRs per page,
 * ~15-20 GraphQL points for 1,500-2,000 PRs), with a bounded REST fallback.
 */
export async function listOpenPrSummaries(github,{owner,repo,baseRefName,maxPrs=2000,log=console}={}){
 const [defaultOwner,defaultRepo]=typeof github?.repository==='string'?github.repository.split('/'):[];
 const targetOwner=owner||defaultOwner,targetRepo=repo||defaultRepo;
 if(typeof github?.graphql==='function'&&github.token&&targetOwner&&targetRepo){
  try{
   const prs=[];
   let cursor=null,size=PAGE_SIZE,fetched=0,truncated=false;
   while(fetched<maxPrs){
    let data;
    for(;;){
     const variables={owner:targetOwner,name:targetRepo,branch:baseRefName,cursor,size:Math.min(size,maxPrs-fetched)};
     try{
      data=await github.graphql(OPEN_PR_SUMMARY_QUERY,variables);
      break;
     }catch(err){
      if(!pageTooHeavy(err)||size<=GRAPHQL_PR_PAGE_MIN)throw err;
      size=Math.max(GRAPHQL_PR_PAGE_MIN,Math.ceil(size/2));
      log.warn(`Open PR summaries: a GraphQL page failed (${oneLine(err)}); asking again for ${size} pull requests.`);
     }
    }
    if(!validPullPage(data))throw Error('Malformed PR summary page');
    const conn=data.repository.pullRequests;
    fetched+=Math.max(1,conn.nodes.length);
    for(const node of conn.nodes){
     if(!node||!positiveId(node.number))continue;
     prs.push({
      number:node.number,
      isSubmission:node.baseRefName!==baseRefName?false:addsResearchRecord(node.files),
      id:node.databaseId??null,
      createdAt:node.createdAt??null,
      headSha:node.headRefOid??null,
      authorId:positiveId(node.author?.databaseId)?node.author.databaseId:null,
      authorLogin:typeof node.author?.login==='string'?node.author.login:null,
      isDraft:Boolean(node.isDraft),
     });
    }
    if(conn.pageInfo?.hasNextPage&&fetched>=maxPrs){truncated=true;break;}
    if(!conn.pageInfo?.hasNextPage||!conn.pageInfo.endCursor)break;
    cursor=conn.pageInfo.endCursor;
   }
   return {prs,truncated};
  }catch(err){
   if(err?.code==='GITHUB_RATE_LIMIT')throw err;
   log.warn(`::warning::Open PR summaries: GraphQL listing failed (${oneLine(err)}); falling back to REST.`);
  }
 }
 const restPages=Math.min(Math.max(1,Math.ceil(maxPrs/PAGE_SIZE)),MAX_OPEN_PR_PAGES);
 const url=`/pulls?state=open&base=${encodeURIComponent(baseRefName)}&sort=created&direction=asc`;
 const items=await requestPages(github,url,restPages);
 if(!items)throw Error('Malformed PR queue');
 const prs=items.slice(0,maxPrs).filter(pr=>pr&&positiveId(pr.number)).map(pr=>({
  number:pr.number,
  id:pr.id??null,
  createdAt:pr.created_at??null,
  headSha:pr.head?.sha??null,
  authorId:positiveId(pr.user?.id)?pr.user.id:null,
  authorLogin:typeof pr.user?.login==='string'?pr.user.login:null,
  isDraft:Boolean(pr.draft),
 }));
 return {prs,truncated:items.length>=restPages*PAGE_SIZE};
}

// GitHub orders by creation time only. Keep the entire trailing timestamp until
// the next distinct time, even when a tie spans several pages, then order by id.
async function* oldestPullBatches(pages){
 const seen=new Set();
 let pending=[];
 for await(const {items,rest} of pages){
  if(!items)throw Error('Malformed PR queue');
  if(rest){
   // A later GraphQL failure replaces the unvisited suffix, including any tie.
   yield items.filter(item=>!seen.has(item.number)).sort(oldest);
   return;
  }
  pending.push(...items);
  if(!pending.length||pending.some(item=>!Number.isFinite(Date.parse(item.created_at))))continue;
  pending.sort(oldest);
  const last=Date.parse(pending.at(-1).created_at);
  const cut=pending.findIndex(item=>Date.parse(item.created_at)===last);
  if(cut>0){
   const ready=pending.splice(0,cut);
   for(const item of ready)seen.add(item.number);
   yield ready;
  }
 }
 if(pending.length)yield pending.sort(oldest);
}

// A scan may select repeatedly with different exclusions. Each reader starts
// at the oldest PR and can extend the same listing after another reader stops.
export function lazyOpenPullRequests(github,branch,maxPages=MAX_OPEN_PR_PAGES,{log=console,readPage=directPage,capFiles=capConfig().enabled}={}){
 let reads=0,loads=0,elapsed=0;
 async function timedRead(key,load,...options){
  const start=Date.now();
  try{return await readPage(key,()=>{loads++;return load();},...options);}
  finally{reads++;elapsed+=Date.now()-start;}
 }
 const source=oldestPullBatches(openPullPages(github,branch,maxPages,log,timedRead,capFiles)),batches=[];
 // A speculative reader can use the completed prefix without owning a live
 // cursor. Capture the length now, even if another scan later reads farther.
 return {pageUsage:()=>({reads,loads,elapsed}),
  loadedPrefix:async()=> (await Promise.all(batches.slice())).flatMap(batch=>batch.done?[]:batch.value),
  async *[Symbol.asyncIterator](){
  const before=reads;
  try{
   for(let i=0;;i++){
    const {value,done}=await (batches[i]??=source.next());
    if(done)return;
    yield* value;
   }
  }finally{
   if(reads>before)log.log?.(`Open PR queue: waited ${elapsed} ms for ${reads} page read${reads===1?'':'s'} this scan.`);
  }
 }};
}

export async function pullRequestComments(github,item,maxPages=MAX_COMMENT_PAGES){
 if(Array.isArray(item?._inlineComments))return item._inlineComments;
 return requestPages(github,`/issues/${item.number}/comments`,maxPages);
}

export function openIndexScope(entry,deployment){
 return entry?.repository===deployment.repository&&entry.chainId===deployment.chainId&&
  typeof entry.contract==='string'&&entry.contract.toLowerCase()===deployment.contract.toLowerCase();
}

// Inherited predecessor records keep their IDs, so predecessor index entries are
// candidates too; callers must still confirm each record on the current contract.
export const openTrackScope=deployment=>entry=>openIndexScope(entry,deployment)||
 (typeof deployment.predecessor?.address==='string'&&openIndexScope(entry,{...deployment,contract:deployment.predecessor.address}));

// Cap accounting and milestone exemption include the full track contract lineage
// (including pagedPredecessor) without changing worker or jury scope.
export const capTrackScope=deployment=>{
 const addresses=trackScopeAddresses(deployment);
 return entry=>openIndexScope(entry,deployment)||(entry?.repository===deployment.repository&&entry.chainId===deployment.chainId&&
  typeof entry.contract==='string'&&addresses.has(entry.contract.toLowerCase()));
};

/** Load live milestones from the contract for cap milestone exemption; fail closed on any error. */
export async function withLiveMilestones(problem,reader,{env=process.env,readContract=read,log=console}={}){
 if(!capConfig(env).enabled||policyMilestones(problem.policy).length===0)return problem;
 try{
  const liveMilestones=await readContract(reader,problem.deployment.contract,'get_milestones',[]);
  if(Array.isArray(liveMilestones))return {...problem,liveMilestones};
  log.warn?.('Intake cap: live get_milestones returned non-array; milestone exemption disabled (fail-closed).');
  return {...problem,liveMilestones:null};
 }catch(error){
  log.warn?.(`Intake cap: live get_milestones unavailable (${oneLine(error)}); milestone exemption disabled (fail-closed).`);
  return {...problem,liveMilestones:null};
 }
}

/** Active unretired, unclaimed milestone statement hashes from the track policy. */
export function activeMilestoneHashes(policy,{claimedHashes,liveMilestones}={}){
 const policyList=policyMilestones(policy);
 if(!policyList.length)return new Set();
 // Fail closed: require confirmed live milestones from the contract.
 if(!Array.isArray(liveMilestones))return new Set();
 const inactiveIds=new Set(),inactiveHashes=new Set();
 for(const m of liveMilestones){
  if(!m||typeof m!=='object')continue;
  if(m.retired||m.claimed===true||(m.claimed_by!==undefined&&m.claimed_by!==null)){
   if(typeof m.id==='string')inactiveIds.add(m.id);
   if(typeof m.statement_hash==='string')inactiveHashes.add(m.statement_hash.toLowerCase());
  }
 }
 const hashes=new Set();
 for(const m of policyList){
  if(!m||typeof m.statement_hash!=='string')continue;
  if(m.retired||m.claimed===true||(m.claimed_by!==undefined&&m.claimed_by!==null))continue;
  if(typeof m.id==='string'&&inactiveIds.has(m.id))continue;
  const h=m.statement_hash.toLowerCase();
  if(inactiveHashes.has(h)||claimedHashes?.has(h))continue;
  hashes.add(h);
 }
 return hashes;
}

/** Create dynamic selection cap state seeded directly from index.json Tier 1 reservations. */
export function createSelectionCapState({indexEntries,deployment,config,now=Date.now()}){
 const scopedEntries=Array.isArray(indexEntries)?indexEntries:[];
 const lockoutSinceMs=config?.lockoutSinceMs??null;
 const capIndex=buildCapIndex(scopedEntries,{deployment,now,lockoutSinceMs});
 const tier1Reservations=countTier1Reservations(scopedEntries,deployment,{capIndex,now,lockoutSinceMs});
 return {
  capIndex,
  scopedEntries,
  tier1Reservations,
  accountTier1Counts:new Map(tier1Reservations.byAccount),
  walletTier1Counts:new Map(tier1Reservations.byWallet),
  uncreditedTier1Count:tier1Reservations.uncreditedTier1Count,
  accountInFlightCounts:new Map(),
  walletInFlightCounts:new Map(),
 };
}

/** Reserve an active non-Tier-1 slot in selection cap state (e.g. pipeline-excluded or already-verified claim). */
export function reserveActiveSlot(capState,{authorId,wallet,prNumber,reservedPrs,config,now=Date.now()}){
 if(reservedPrs&&positiveId(prNumber)){
  if(reservedPrs.has(prNumber))return;
  reservedPrs.add(prNumber);
 }
 const aKey=positiveId(Number(authorId))?String(Number(authorId)):null;
 const wKey=typeof wallet==='string'&&wallet.trim()?wallet.trim().toLowerCase():null;
 if(aKey)capState.accountTier1Counts.set(aKey,(capState.accountTier1Counts.get(aKey)||0)+1);
 if(wKey)capState.walletTier1Counts.set(wKey,(capState.walletTier1Counts.get(wKey)||0)+1);
 const stats=capState.capIndex.combinedStats({authorId:aKey,wallet:wKey,lockoutMode:config?.lockoutMode??'off',now});
 if(stats.inUncreditedPool)capState.uncreditedTier1Count++;
}

/**
 * Extract locally signature-verified signed claims from already-fetched inline
 * GraphQL comments (zero network calls; never reads contributor submission.json).
 */
async function extractInlineSignedClaims(item,problem){
 if(!Array.isArray(item?._inlineComments)||!positiveId(item?.user?.id))return {signedWallet:null,hasCurrentHeadClaim:false,claims:[]};
 const claims=[];
 let headWallet=null,fallbackWallet=null;
 for(const comment of [...item._inlineComments].sort(oldest)){
  if(typeof comment?.body!=='string'||!comment.body.startsWith('Open-Mathematics-Claim: '))continue;
  if(comment.user?.id!==item.user.id)continue;
  let parsed;
  try{parsed=await readOpenClaimComment({comment,problem,commentId:comment.id});}catch{continue;}
  if(parsed.claim.pr!==item.number)continue;
  claims.push({comment,parsed});
  if(typeof item.head?.sha==='string'&&parsed.claim.head===item.head.sha)headWallet=parsed.claim.wallet;
  fallbackWallet=parsed.claim.wallet;
 }
 return {signedWallet:headWallet??fallbackWallet,hasCurrentHeadClaim:Boolean(headWallet),claims};
}

/** Single-pass cap classification over a queue PR listing using inline verified wallets only. */
export async function classifyQueuePrsForCap({prs,problem,indexEntries,config,now=Date.now()}){
 const inlineClaimsByPr=new Map();
 const capPrs=[];
 for(const item of prs){
  if(!item||!positiveId(item.number)||item.isSubmission===false)continue;
  const extracted=await extractInlineSignedClaims(item,problem);
  if(extracted.claims.length)inlineClaimsByPr.set(item.number,extracted.claims);
  const explicitWallet=typeof item.signedWallet==='string'&&item.signedWallet?item.signedWallet:null;
  const signedWallet=explicitWallet??extracted.signedWallet;
  const isDraft=Boolean(item.draft??item.isDraft);
  const hasCurrentHeadClaim=Boolean(explicitWallet)||extracted.hasCurrentHeadClaim;
  const selectable=item.selectable!==undefined?Boolean(item.selectable):(!isDraft&&item.mergeable!==false&&hasCurrentHeadClaim);
  capPrs.push({
   number:item.number,
   id:item.id??null,
   createdAt:item.created_at??item.createdAt??null,
   headSha:item.head?.sha??item.headSha??null,
   authorId:positiveId(item.user?.id)?item.user.id:(positiveId(item.authorId)?item.authorId:null),
   authorLogin:typeof item.user?.login==='string'?item.user.login:(typeof item.authorLogin==='string'?item.authorLogin:null),
   isDraft,
   selectable,
   ...(signedWallet?{signedWallet}:{}),
  });
 }
 const classification=classifyOpenPrsForCap({
  prs:capPrs,
  indexEntries,
  deployment:problem.deployment,
  config,
  now,
 });
 return {classification,inlineClaimsByPr};
}

export function shouldHoldForCap(decision,config){
 if(!decision||decision.tier===1)return false;
 if(Array.isArray(decision.holdReasons)&&decision.holdReasons.length>0){
  return hasEnforcedReason(decision.holdReasons,config);
 }
 if(decision.tier===3&&decision.overCapAtOpen){
  if(Array.isArray(decision.openCloseReasons))return hasEnforcedReason(decision.openCloseReasons,config);
  if(decision.openCloseReason==='failure-lockout')return config.lockoutMode==='enforce';
  return config.mode==='enforce';
 }
 if(decision.eligibleForSelection)return false;
 if(decision.holdReason==='failure-lockout')return config.lockoutMode==='enforce';
 if(decision.holdReason==='account-cap'||decision.holdReason==='uncredited-pool')return config.mode==='enforce';
 return false;
}

export function wouldHoldInReport(decision,config){
 if(!decision||decision.tier===1||shouldHoldForCap(decision,config))return false;
 const reasons=Array.isArray(decision.holdReasons)&&decision.holdReasons.length
  ?decision.holdReasons
  :(decision.tier===3&&Array.isArray(decision.openCloseReasons)?decision.openCloseReasons:[]);
 if(reasons.some(r=>(r==='failure-lockout'&&config.lockoutMode==='report')||((r==='account-cap'||r==='uncredited-pool')&&config.mode==='report')))return true;
 if(!decision.eligibleForSelection&&decision.tier===2&&decision.holdReason)return config.mode==='report'||config.lockoutMode==='report';
 if(decision.lockedOut&&config.lockoutMode==='report')return true;
 return false;
}

export function wouldHoldEvalInReport(evalResult,config){
 if(!evalResult||evalResult.tier===1||evalResult.enforcedHold)return false;
 const reasons=Array.isArray(evalResult.holdReasons)?evalResult.holdReasons:[];
 return reasons.some(r=>(r==='failure-lockout'&&config.lockoutMode==='report')||
  ((r==='account-cap'||r==='uncredited-pool')&&config.mode==='report'));
}

export function loadWorkflowOpenProblem(environment){
 if(!environment.OPEN_MATH_PROBLEM_DIR)throw Error('Reviewed problem directory required');
 const problem=loadOpenProblem(environment.OPEN_MATH_PROBLEM_DIR);
 if(environment.GITHUB_REF!==`refs/heads/${problem.descriptor.configBranch}`||
  environment.GITHUB_REPOSITORY!==problem.deployment.repository)
  throw Error('Reviewed problem configuration branch and repository required');
 return problem;
}

// Marks the previous policy as acceptable for new claims only while the chain's grace window is open.
export const withChainPolicyGrace=(problem,client)=>withPolicyGrace(problem,(method,args)=>read(client,problem.deployment.contract,method,args));

export async function readOpenClaimComment({comment,problem,commentId,allowPriorPolicies=false}){
 if(!positiveId(commentId)||comment?.id!==commentId||
    typeof comment.created_at!=='string'||comment.created_at!==comment.updated_at||
    !Number.isFinite(Date.parse(comment.created_at))||typeof comment.body!=='string'||comment.body.length>20000)
  throw Error('Fresh unedited signed comment required');
 const match=comment.body.match(PREFIX);
 if(!match)throw Error('Use the exact signed claim comment format');
 const envelope=JSON.parse(match[2]);
 if(!envelope||Object.keys(envelope).length!==2||!Object.hasOwn(envelope,'claim')||
  !Object.hasOwn(envelope,'signature'))throw Error('Exact signed claim envelope required');
 const {claim,signature}=envelope,d=problem.deployment;
 validateOpenClaim(claim,problem,{now:Date.parse(comment.created_at),allowPriorPolicies,
  commentId,createdAt:comment.created_at,authorId:comment.user?.id});
 const claimDigest=digest(claim);
 if(claimDigest!==match[1]||!/^0x[0-9a-fA-F]{130}$/.test(signature)||
    comment.issue_url!==`https://api.github.com/repos/${d.repository}/issues/${claim.pr}`||!positiveId(comment.user?.id))
  throw Error('Claim digest, signature or comment identity mismatch');
 const signer=await recoverMessageAddress({message:message(claim),signature});
 if(signer.toLowerCase()!==claim.wallet.toLowerCase())throw Error('Invalid wallet claim');
 return {id:`pr-${claim.pr}-${claim.head.slice(0,12)}-${claimDigest.slice(0,12)}`,
  commentId,createdAt:comment.created_at,claim,envelope};
}

export function requireClaimAuthor(candidate,comment,pr,deployment){
 if(!positiveId(pr?.user?.id)||pr.number!==candidate.claim.pr||pr.user.id!==comment.user.id||
   pr.base?.repo?.full_name!==deployment.repository)throw Error('PR author and repository binding required');
}

export function exactOpenReport(candidate,report,deployment){
 return report?.id===candidate.id&&report.commentId===candidate.commentId&&
  report.commentCreatedAt===candidate.createdAt&&report.contract===deployment.contract&&
  report.chainId===deployment.chainId&&report.repository===deployment.repository&&
  report.pr===candidate.claim.pr&&report.head===candidate.claim.head&&report.base===candidate.claim.base&&
  canonical(report.claim)===canonical(candidate.envelope);
}

// A saved wallet signature supplies an immutable claim, not fresh GitHub or
// native authority. The worker must verify the exact successful registration
// and its native record before this candidate can release anything.
// A claim with a saved registration may carry a prior policy of this ledger and a
// worker pin the track no longer lists: releasing its slot must not depend on either.
export async function readOpenRecoveryClaim({report,problem,commentId}){
 if(!positiveId(commentId)||report?.commentId!==commentId||
  typeof report.commentCreatedAt!=='string'||!Number.isFinite(Date.parse(report.commentCreatedAt))||
  !report.attestation||typeof report.evidenceJSON!=='string'||
  !report.transactions||typeof report.transactions!=='object'||Array.isArray(report.transactions))throw Error('Saved signed evidence required for cleanup');
 const envelope=report.claim;
 if(!envelope||typeof envelope!=='object'||Object.keys(envelope).length!==2||
  !Object.hasOwn(envelope,'claim')||!Object.hasOwn(envelope,'signature'))throw Error('Saved exact signed envelope required');
 const {claim,signature}=envelope;
 const registered=Boolean(report?.transactions?.register);
 validateOpenClaim(claim,problem,{now:Date.parse(report.commentCreatedAt),allowPriorPolicies:registered,allowRetiredPins:registered,
  commentId,createdAt:report.commentCreatedAt,authorId:report.attestation.evidence?.github_author_id});
 if(typeof signature!=='string'||!/^0x[0-9a-fA-F]{130}$/.test(signature)||
  (await recoverMessageAddress({message:message(claim),signature})).toLowerCase()!==claim.wallet.toLowerCase())
  throw Error('Invalid saved wallet claim');
 const candidate={id:`pr-${claim.pr}-${claim.head.slice(0,12)}-${digest(claim).slice(0,12)}`,
  commentId,createdAt:report.commentCreatedAt,claim,envelope,recoveryOnly:true,
  abandonOnly:!Object.hasOwn(report.transactions,'register')};
 if(!exactOpenReport(candidate,report,problem.deployment))throw Error('Saved recovery report binding mismatch');
 return candidate;
}

export async function staleOpenRecoveryPR({github,candidate,pr,authorId,deployment}){
 if(!positiveId(authorId)||pr?.user?.id!==authorId||pr.number!==candidate.claim.pr||
  pr.base?.repo?.full_name!==deployment.repository||pr.merged!==false||
  !['open','closed'].includes(pr.state)||typeof pr.head?.sha!=='string'||
  !/^[a-f0-9]{40}$/.test(pr.head.sha)||typeof pr.base?.ref!=='string')return false;
 if(pr.state==='closed'||pr.head.sha!==candidate.claim.head||pr.base.ref!==candidate.claim.branch)return true;
 return !(await openClaimLive({github,claim:candidate.claim,pr}));
}

// Ancestor-snapshot liveness of an open, unmerged PR on its signed head and branch.
// Transient GitHub errors propagate. A slug collision is re-read against the PR so
// the claim's own just-completed merge is never mistaken for a conflict.
export async function openClaimLive({github,claim,pr}){
 const result=await openClaimStillMergeable({github,claim,pr});
 if(result.ok)return true;
 if(result.reason==='path-collision'){
  const again=await github.pr(claim.pr);
  if(again?.merged===true)return true;
 }
 return false;
}

// A release that failed for a reason other than the network is retried by the
// scheduled sweep only after this pause, so one stuck slot cannot take a place in every run.
export const RELEASE_RETRY_MS=6*3600_000;
const releaseFailedRecently=(report,now=Date.now())=>{
 const failedAt=Date.parse(report?.releaseFailedAt);
 // A stamp from the future is not a recent failure; it must not hold a release back for good.
 return Number.isFinite(failedAt)&&failedAt<=now&&now-failedAt<RELEASE_RETRY_MS;
};

// A release was started for this claim and has no successful receipt yet.
export const releaseUnfinished=report=>Boolean((report?.transactions?.expire&&report.transactions.expire.receipt==null)||
 (Array.isArray(report?.releaseAttempts)&&report.releaseAttempts.length&&!report.completedAt));

// `automatic` marks a selection nobody asked for by comment ID (the sweep, a comment event).
export async function selectOpenRecoveryClaim({github,problem,commentId,readEvidence,entries,automatic=false}){
 const d=problem.deployment;
 if(!entries){
  const index=await readEvidence('index.json');
  if(!index||!Array.isArray(index.entries))return null;
  entries=index.entries;
 }
 const matches=entries.filter(e=>openIndexScope(e,d)&&e.commentId===commentId&&
  typeof e.id==='string'&&CONTRIBUTION_ID.test(e.id));
 // Never choose between contradictory archive entries for one original comment.
 if(matches.length!==1)return null;
 const report=await readEvidence(`reports/${matches[0].id}.json`);
 if(!report||report.completedAt||['credited','rejected','invalid','expired'].includes(report.status))return null;
 if(automatic&&(report.operatorStop||releaseFailedRecently(report)))return null;
 let candidate;
 try{candidate=await readOpenRecoveryClaim({report,problem,commentId});}catch{return null;}
 if(candidate.id!==matches[0].id)return null;
 const pr=await github.pr(candidate.claim.pr),authorId=report.attestation?.evidence?.github_author_id;
 if(candidate.abandonOnly)return positiveId(authorId)&&pr?.user?.id===authorId&&
  pr.number===candidate.claim.pr&&pr.base?.repo?.full_name===d.repository?candidate:null;
 return await staleOpenRecoveryPR({github,candidate,pr,authorId,deployment:d})?candidate:null;
}

// A previous worker fenced the history reader's exact non-final registration message.
export function legacyRegistrationFence(report){
 const stage=report?.transactions?.register;
 return report?.blockedConsensus===true&&report.status==='registration-pending'&&!report.record&&!report.completedAt&&!report.operatorStop&&
  Object.keys(report.transactions??{}).length===1&&
  /^0x[a-f0-9]{64}$/.test(stage?.hash)&&!stage.receipt&&!stage.failedReceipt&&
  ['UNDETERMINED','LEADER_TIMEOUT','VALIDATORS_TIMEOUT'].some(status=>
   report.error===`Matching Studio transaction ${stage.hash} has not finalized (${status})`);
}

export const REGISTRATION_WAIT_MS=150*60_000;
export const MERGE_RETRY_BACKOFF_MS=15*60_000;

export function eligibleOpenClaim({candidate,pr,deployment,canonicalHead,report,entries=[],explicit=false,baseEligible}){
 if(entries.some(e=>e.id===candidate.id&&(terminalEntry(e)||(!explicit&&e.status==='credited'&&e.needsResume!==true))))return false;
 if(report){
  if(!exactOpenReport(candidate,report,deployment)||TERMINAL.has(report.status)||(report.status==='rejected'&&report.completedAt)||
   (!explicit&&(report.completedAt||(report.blockedConsensus&&!legacyRegistrationFence(report))||report.status==='dependency-audit-pending')))return false;
  // A saved claim may need exact-receipt recovery after merge, or release after
  // its PR was closed/retargeted. Eligibility grants no write authority.
  return pr.merged!==true||(pr.head?.sha===candidate.claim.head&&pr.base.ref===deployment.branch);
 }
 // Draft PRs cannot merge; fence fresh claims only. Saved reports above keep
 // their recovery/expiration path even if the PR was converted to draft.
 // baseEligible carries the async ancestor-snapshot check from selectOpenClaim;
 // direct callers keep the exact-base rule.
 const base=baseEligible===undefined?pr.base?.sha===candidate.claim.base&&canonicalHead===candidate.claim.base:baseEligible===true;
 return pr.state==='open'&&pr.merged===false&&pr.draft!==true&&pr.mergeable!==false&&pr.base?.ref===deployment.branch&&
  pr.head?.sha===candidate.claim.head&&base;
}

// A runner can disconnect while saving its first verifier result. The wallet
// checkpoint contains no registration intent or decision. Selection below
// rebinds the signed comment and checks the finalized native request again.
function awaitingFirstVerification(report){
 const wallet=report.walletIntake;
 return report.status==='verifying' && report.error===undefined && !report.record && !report.attestation &&
  report.evidenceJSON===undefined && report.transactions && typeof report.transactions==='object' &&
  !Array.isArray(report.transactions) && Object.keys(report.transactions).length===0 &&
  wallet?.submitted===true && wallet.commentId===report.commentId && wallet.pr===report.pr &&
  wallet.wallet===report.claim?.claim?.wallet;
}

// Measure foreground and speculative work separately. These are elapsed
// selector waits, including cache hits, not additional GitHub requests.
const observedListings=new WeakMap();
let sequence=0;
export async function selectOpenClaim(args){
 const {trace}=args;
 if(!['primary','foreground','ahead'].includes(trace?.phase))return scanOpenClaim(args);
 const since=Date.now(),s={scan:++sequence,phase:trace.phase,fifo:args.eventName==='schedule',
  rows:0,comments:0,skips:0,resumeSkips:0,excluded:0,terminal:0,invalid:0,unfunded:0};
 let pages,prior,seen,outcome='interrupted';
 const time=async(key,read)=>{
  const start=Date.now();
  try{return await read();}
  finally{s[key]=(s[key]??0)+1;s[key+'Ms']=(s[key+'Ms']??0)+Date.now()-start;}
 };
 try{
  const selected=await scanOpenClaim({...args,
   readEvidence:(file,...rest)=>time(file==='index.json'?'index':'evidence',()=>args.readEvidence(file,...rest)),
   listPulls:async(...a)=>{
    const listing=await time('listing',()=>(args.listPulls??listOpenPullRequests)(...a));
    if(listing?.pageUsage){
     pages=listing.pageUsage;
     prior=pages();
     seen=observedListings.get(listing)??{first:s.scan,rows:0};
     observedListings.set(listing,seen);
    }
    return listing;
   },
   listComments:(gh,item,n)=>Array.isArray(item?._inlineComments)?
    (args.listComments??pullRequestComments)(gh,item,n):
    time('commentLists',()=>(args.listComments??pullRequestComments)(gh,item,n)),
  },s,time);
  outcome=selected?'selected':'none';
  return selected;
 }finally{
  try{
   if(pages){
    const usage=pages();
    Object.assign(s,{listingScan:seen.first,revisited:Math.min(s.rows,seen.rows),
     pageReads:usage.reads-prior.reads,pageLoads:usage.loads-prior.loads,pageMs:usage.elapsed-prior.elapsed});
    seen.rows=Math.max(seen.rows,s.rows);
   }
   (trace.log??console).log('Open selection '+JSON.stringify({...s,outcome,totalMs:Date.now()-since}));
  }catch{/* Observations must never affect worker decisions. */}
 }
}

// Memoize absent reports/<id>.json across repeated scans in the same selection session.
const sessionMissingReportIds=new WeakMap();
const BRANCH_HEAD_TTL_MS=20_000;
const PR_CACHE_TTL_MS=20_000;
const MISSING_REPORT_TTL_MS=45_000;
const REPORT_CACHE_TTL_MS=30_000;
const UP_TO_DATE_TTL_MS=300_000;
const VERIFIED_NULL_REUSE_MS=10_000;
const UNFUNDED_BACKOFF_MS=[5*60_000,15*60_000,60*60_000];
const PR_STATE_SKIP_MS=60*60_000;
function defineHidden(obj,key,value){
 if(obj&&typeof obj==='object'&&Object.isExtensible(obj))
  Object.defineProperty(obj,key,{value,enumerable:false,configurable:true,writable:true});
}

// pollIntake:false never waits for a wallet submission (the gate job already waited
// outside the executor lock). skipResumableIds remembers saved claims this pass
// found unselectable, so a repeated scan does not re-read them.
async function scanOpenClaim({github,problem,event={},eventName,readEvidence,intake,wait=delay,excludeCommentIds,skipCommentIds,
 permanentSkips,mutableSkips,turnExcludedCommentIds,drainCache,pollIntake=true,skipResumableIds,missingReportIds,
 listPulls=listOpenPullRequests,listComments=pullRequestComments,checkBudget,selectedAuthors,capHoldState,
 env=process.env,now=Date.now,log=console,listArtifactState=listPreverifyArtifactState,fetchPreverify=fetchVerifiedPreverifyArtifact},stats,time=(_key,read)=>read()){
 const excluded=excludeCommentIds?new Set(Array.from(excludeCommentIds,Number).filter(positiveId)):null;
 let absentReports=missingReportIds;
 if(!absentReports){
  const sessionKey=skipResumableIds||skipCommentIds;
  if(sessionKey&&typeof sessionKey==='object'){
   absentReports=sessionMissingReportIds.get(sessionKey);
   if(!absentReports){absentReports=new Set();sessionMissingReportIds.set(sessionKey,absentReports);}
  }else absentReports=new Set();
 }
 const loggedStreakAccounts=new Set();
 const {deployment:d}=problem;
 if(![5,6].includes(d.protocolVersion)||github.repository!==d.repository)throw Error('Reviewed open research deployment required');
 const index=await readEvidence('index.json');
 if(index&&(!Array.isArray(index.entries)||index.entries.some(e=>!e||typeof e.id!=='string')))throw Error('Malformed evidence index');
 const entries=(index?.entries||[]).filter(entry=>openIndexScope(entry,d));
 const cap=capConfig(env);
 const trackEntries=cap.enabled?(index?.entries||[]).filter(capTrackScope(d)):null;
 const capState=cap.enabled?createSelectionCapState({indexEntries:trackEntries,deployment:d,config:cap,now:now()}):null;
 const logReportModeStreak=authorId=>{
  if(cap.lockoutMode!=='report'||!capState||!positiveId(authorId)||loggedStreakAccounts.has(authorId))return;
  loggedStreakAccounts.add(authorId);
  const acctStats=capState.capIndex.accountStats(authorId,now());
  if(acctStats.penaltyStreak>0){
   const feed=(acctStats.penaltyFailures||[]).map(f=>`${f.pr!=null?`#${f.pr}`:'?'}:${f.failureKind}`).join(', ');
   log.log(`Intake lockout (report only): authorId=${authorId} streak=${acctStats.penaltyStreak}/${acctStats.lockoutThreshold}${acctStats.zeroUntilMs>now()?' (would pause)':''} failures=[${feed}].`);
  }
 };
 const milestoneHashes=cap.enabled?activeMilestoneHashes(problem.policy,{liveMilestones:problem.liveMilestones}):new Set();
 const since=intakeSince(problem,env);
 let artifactStatePromise,byCommentCapPromise,claimedStatementsPromise;
 const loadArtifactState=()=>{
  artifactStatePromise??=Promise.resolve(listArtifactState({github,now:now(),since})).catch(()=>null);
  return artifactStatePromise;
 };
 const loadClaimedStatementHashes=()=>{
  claimedStatementsPromise??=(async()=>{
   const hashes=new Set();
   for(const addr of trackScopeAddresses(d)){
    try{
     const data=await readEvidence(intakeIndexPath(addr));
     if(data){
      for(const row of validateIntakeRows(data))hashes.add(row.statement_hash.toLowerCase());
     }
    }catch(error){
     log.warn?.(`Intake cap: claimed-statement index ${intakeIndexPath(addr)} unavailable (${oneLine(error)}); milestone exemption disabled (fail-closed).`);
     return null;
    }
   }
   return hashes;
  })();
  return claimedStatementsPromise;
 };
 async function isMilestoneExempt({candidate:parsed,authorId}){
  if(!milestoneHashes.size||!positiveId(authorId))return false;
  const artState=await loadArtifactState();
  if(!artState?.verified?.has(parsed.id))return false;
  const cached=await fetchPreverify({github,problem,candidate:parsed,authorId,since,staleResult:null,unavailableResult:null});
  const stmtHash=cached?.ok===true&&typeof cached.attestation?.evidence?.statement_hash==='string'
   ?cached.attestation.evidence.statement_hash.toLowerCase():null;
  if(!stmtHash||!milestoneHashes.has(stmtHash))return false;
  const claimedStatements=await loadClaimedStatementHashes();
  if(!claimedStatements)return false;
  return !claimedStatements.has(stmtHash);
 }
 async function classifyForByComment(pr,wallet,parsed){
  if(isTier1Claim(trackEntries,{prNumber:pr.number,headSha:pr.head?.sha,claimId:parsed?.id,commentId:parsed?.commentId})){
   return {tier:1,eligibleForSelection:true,enforcedHold:false,holdReason:null,holdReasons:[]};
  }
  byCommentCapPromise??=(async()=>{
   const listed=await listPulls(github,d.branch,openQueuePageLimit(d.repository),{capFiles:cap.enabled});
   if(!listed)throw Error('Malformed PR queue');
   return Array.isArray(listed)?[...listed].sort(oldest):await Array.fromAsync(listed);
  })();
  const allPrs=await byCommentCapPromise;
  const listedEntry=allPrs.find(item=>item?.number===pr.number);
  if(listedEntry?.isSubmission===false)return null;
  let workingPrs=allPrs;
  if(!listedEntry||listedEntry.isSubmission==null){
   if(!await isResearchSubmissionPr(github,pr.number))return null;
   workingPrs=listedEntry
    ?allPrs.map(item=>item?.number===pr.number?{...item,isSubmission:true,signedWallet:wallet}:item)
    :[...allPrs,{...pr,isSubmission:true,signedWallet:wallet}];
  }
  const {classification}=await classifyQueuePrsForCap({
   prs:workingPrs,problem,indexEntries:trackEntries,config:cap,now:now(),
  });
  const existing=classification.byPrNumber.get(pr.number);
  // C7: another claim's Tier-1 or terminal row on this PR/head never exempts a different claimId.
  if(!existing||existing.tier===1){
   return evaluateCandidateForSelection({
    authorId:pr.user?.id,wallet,prNumber:pr.number,headSha:pr.head?.sha??parsed?.claim?.head,
    claimId:parsed?.id,commentId:parsed?.commentId,capState,config:cap,now:now(),
   });
  }
  if(existing.wallet?.toLowerCase()===wallet?.toLowerCase())return existing;
  // Triggering comment may not be in the listing's inline comments yet or may carry a newer wallet; re-classify with its verified wallet.
  const withWallet=workingPrs.map(item=>item?.number===pr.number?{...item,signedWallet:wallet}:item);
  const {classification:updated}=await classifyQueuePrsForCap({
   prs:withWallet,problem,indexEntries:trackEntries,config:cap,now:now(),
  });
  return updated.byPrNumber.get(pr.number)??null;
 }

 async function readBranchHead(forceFresh=false){
  if(!forceFresh&&drainCache?.branchHead){
   const entry=drainCache.branchHead instanceof Map?drainCache.branchHead.get(d.branch):drainCache.branchHead;
   if(typeof entry==='string')return entry;
   if(entry&&typeof entry.sha==='string'&&Number.isFinite(entry.at)&&now()-entry.at<BRANCH_HEAD_TTL_MS)return entry.sha;
  }
  const sha=await time('head',()=>github.branchHead(d.branch));
  if(drainCache){
   if(drainCache.branchHead instanceof Map)drainCache.branchHead.set(d.branch,{sha,at:now()});
   else drainCache.branchHead={sha,at:now()};
  }
  return sha;
 }
 function cachedPrMatchesItem(cachedPr,item){
  if(!item||typeof item!=='object')return true;
  if(item.state&&cachedPr.state&&cachedPr.state!==item.state)return false;
  if(typeof item.draft==='boolean'&&Boolean(cachedPr.draft)!==item.draft)return false;
  if(item.head?.sha&&cachedPr.head?.sha!==item.head.sha)return false;
  if(item.base?.ref&&cachedPr.base?.ref!==item.base.ref)return false;
  if(item.base?.sha&&cachedPr.base?.sha!==item.base.sha)return false;
  if(item.mergeable!=null&&cachedPr.mergeable!==item.mergeable)return false;
  return true;
 }
 async function readPr(prNumber,forceFresh=false,item=null){
  if(!forceFresh&&drainCache?.prMap instanceof Map){
   const cached=drainCache.prMap.get(prNumber);
   if(cached&&Object.hasOwn(cached,'pr')){
    if(cached.pr&&Number.isFinite(cached.at)&&now()-cached.at<PR_CACHE_TTL_MS&&cachedPrMatchesItem(cached.pr,item))
     return {pr:cached.pr,fromCache:true};
   }else if(cached&&typeof cached==='object'&&positiveId(cached.number)){
    if((!Number.isFinite(cached._cachedAt)||now()-cached._cachedAt<PR_CACHE_TTL_MS)&&cachedPrMatchesItem(cached,item))
     return {pr:cached,fromCache:true};
   }
  }
  const pr=await time('pr',()=>github.pr(prNumber));
  if(drainCache?.prMap instanceof Map&&pr)drainCache.prMap.set(prNumber,{pr,at:now(),user:pr.user});
  return {pr,fromCache:false};
 }
 async function readReport(id){
  if(drainCache?.reports instanceof Map&&drainCache.reports.has(id)){
   const cached=drainCache.reports.get(id);
   if(cached&&Object.hasOwn(cached,'data')&&Number.isFinite(cached.at)){
    if(now()-cached.at<REPORT_CACHE_TTL_MS)return cached.data;
    drainCache.reports.delete(id);
   }else if(cached!==undefined){
    if(!Number.isFinite(cached?._cachedAt)||now()-cached._cachedAt<REPORT_CACHE_TTL_MS)return cached;
    drainCache.reports.delete(id);
   }
  }
  if(drainCache?.missingReports instanceof Map&&drainCache.missingReports.has(id)){
   const at=drainCache.missingReports.get(id);
   if(Number.isFinite(at)&&now()-at<MISSING_REPORT_TTL_MS)return null;
   drainCache.missingReports.delete(id);
  }else if(drainCache?.missingReports instanceof Set&&drainCache.missingReports.has(id)){
   return null;
  }
  const data=await readEvidence(`reports/${id}.json`);
  if(data==null){
   if(drainCache?.missingReports instanceof Map)drainCache.missingReports.set(id,now());
   else if(drainCache?.missingReports instanceof Set)drainCache.missingReports.add(id);
  }else{
   drainCache?.missingReports?.delete?.(id);
   if(drainCache?.reports instanceof Map){
    if(drainCache.missingReports instanceof Set)drainCache.reports.set(id,data);
    else drainCache.reports.set(id,{data,at:now()});
   }
  }
  return data;
 }

 let canonicalHead=await readBranchHead(false);
 // One selection pass memoizes ancestry per SHA and reads the live tree lazily,
 // only when a candidate was signed on an older canonical commit.
 const ancestry=new Map();let canonicalTree,strictBranch;
 const isAncestor=(a,b)=>{const key=a+'...'+b;if(!ancestry.has(key))ancestry.set(key,isCanonicalAncestor(github,a,b));return ancestry.get(key);};
 const loadTree=()=>canonicalTree??=readCommitTree(github,canonicalHead);
 const upToDateRequired=()=>{
  if(strictBranch!==undefined)return strictBranch;
  if(drainCache?.upToDate){
   const entry=drainCache.upToDate instanceof Map?drainCache.upToDate.get(d.branch):drainCache.upToDate;
   if(typeof entry==='boolean'){strictBranch=Promise.resolve(entry);return strictBranch;}
   if(entry&&typeof entry.value==='boolean'&&Number.isFinite(entry.at)&&now()-entry.at<UP_TO_DATE_TTL_MS){
    strictBranch=Promise.resolve(entry.value);
    return strictBranch;
   }
  }
  strictBranch=Promise.resolve(requiresUpToDateBranch(github,d.branch)).then(value=>{
   if(drainCache&&typeof value==='boolean'){
    if(drainCache.upToDate instanceof Map)drainCache.upToDate.set(d.branch,{value,at:now()});
    else drainCache.upToDate={value,at:now()};
   }
   return value;
  });
  return strictBranch;
 };
 async function baseCurrent(claim,pr){
  if(pr.mergeable===false||pr.base?.ref!==d.branch)return false;
  if(claim.base===canonicalHead&&pr.base.sha===canonicalHead)return true;
  return (await time('ancestry',()=>openClaimStillMergeable({github,claim,pr,canonicalHead,isAncestor,upToDateRequired,loadTree}))).ok;
 }

 async function finalizedRequest(item,hash,poll){
  checkBudget?.();
  let ready=await time('funding',()=>intake.has(item,hash));
  // The contributor may broadcast immediately after posting the signed comment.
  // Limit polling to the exact foreground event so background scans stay fast.
  for(let attempt=0;poll && pollIntake && !ready && attempt<4;attempt++){
   await wait(20000);
   ready=await time('funding',()=>intake.has(item,hash));
  }
  if(stats&&!ready)stats.unfunded++;
  return ready;
 }

 let waitingForIntake,lastCandidateRejectReason;
 async function candidate(comment,pr,{commentId=comment?.id,requireSaved=false,explicit=false,capChecked=false,preloadedReport,prFromCache=false,onLivePr}={}){
  lastCandidateRejectReason=undefined;
  if(excluded?.has(commentId)||turnExcludedCommentIds?.has(commentId))return null;
  checkBudget?.();
  let item,report=preloadedReport;
  try{
   item=await readOpenClaimComment({comment,problem,commentId});
   requireClaimAuthor(item,comment,pr,d);
  }catch{
   try{
    const prior=await readOpenClaimComment({comment,problem,commentId,allowPriorPolicies:true});
    requireClaimAuthor(prior,comment,pr,d);
    const saved=await readReport(prior.id);
    if(!saved?.transactions?.register){lastCandidateRejectReason='parse-failed';return null;}
    item=prior;report=saved;
   }catch{
    lastCandidateRejectReason=positiveId(pr?.user?.id)&&positiveId(comment?.user?.id)&&pr.user.id!==comment.user.id?'author-mismatch':'parse-failed';
    return null;
   }
  }
  if(report===undefined)report=await readReport(item.id);
  if(requireSaved&&!report)return null;
  if(!explicit&&report?.operatorStop)return null;
  const open=pr.state==='open'&&pr.merged===false&&pr.head?.sha===item.claim.head&&pr.base?.ref===d.branch;
  const baseEligible=open&&await baseCurrent(item.claim,pr);
  const current=open&&baseEligible;
  // The finalized request is the trigger. GitHub events and timers only wake the worker.
  if(intake&&current&&report&&!report.completedAt&&exactOpenReport(item,report,d)&&
     ['submitted','challenged'].includes(report.record?.status)){
   const round=Number(report.record.round),hash=report.transactions?.[`adjudicate-r${round}`]?.hash;
   const poll=retryRequest && retryRequest.hash===hash && retryRequest.pr===pr.number && retryRequest.author===pr.user.id;
   if(/^0x[a-f0-9]{64}$/.test(hash)&&await finalizedRequest(item,hash,poll)&&await intake.canRetry(item,hash,round)){
    item.retryHash=hash;
    explicit=true;
   }
  }
  // A fenced registered claim is never resumed here. Once its PR can no longer use it
  // (closed, retargeted, on another head, or unable to merge) only its slot is released.
  // An open PR on its signed head stays fenced; a merged PR is never released.
  if(!explicit&&!legacyRegistrationFence(report)&&report?.blockedConsensus===true&&report.transactions?.register&&!current){
   const release=await selectOpenRecoveryClaim({github,problem,commentId,readEvidence,entries,automatic:true});
   return release&&release.abandonOnly!==true&&release.id===item.id?release:null;
  }
  // A release under way on the ordinary path waits out a failure like any other release.
  if(!explicit&&releaseUnfinished(report)&&releaseFailedRecently(report))return null;
  if(!eligibleOpenClaim({candidate:item,pr,deployment:d,canonicalHead,report,entries,explicit,baseEligible})){
   if(!report&&pr.head?.sha!==item.claim.head)lastCandidateRejectReason='head-mismatch';
   else if(!report&&pr.draft===true)lastCandidateRejectReason='draft';
   else if(!report&&pr.mergeable===false)lastCandidateRejectReason='conflict';
   else if(entries.some(e=>e.id===item.id&&(terminalEntry(e)||(!explicit&&e.status==='credited'&&e.needsResume!==true)))||
     (report&&(TERMINAL.has(report.status)||(report.status==='rejected'&&report.completedAt)||(!explicit&&report.completedAt))))
    lastCandidateRejectReason='terminal';
   else lastCandidateRejectReason='ineligible';
   return null;
  }
  if(cap.enabled&&!capChecked&&!report&&!item.retryHash&&!item.recoveryOnly){
   logReportModeStreak(pr.user?.id);
   const decision=await classifyForByComment(pr,item.claim.wallet,item);
   if(shouldHoldForCap(decision,cap)){
    if(await isMilestoneExempt({candidate:item,authorId:pr.user.id})){
     log.log(`Intake cap: exempting PR #${pr.number} (${item.id}) — audited statement_hash matches active milestone.`);
    }else{
     log.log(`Intake cap: holding PR #${pr.number} (${item.id}, ${decision.holdReason||decision.openCloseReason||'account-cap'}).`);
     if(capHoldState)capHoldState.held=true;
     return null;
    }
   }else if(wouldHoldInReport(decision,cap)){
    log.log(`Intake cap (report only): would hold PR #${pr.number} (${item.id}, ${decision.holdReason||'failure-lockout'}).`);
   }
  }
  if(intake&&!report?.transactions?.register){
   const poll=current && eventName==='issue_comment' && event.issue?.number===item.claim.pr &&
    (event.comment?.id===item.commentId || (wakePR===item.claim.pr && requested===item.commentId));
   if(!await finalizedRequest(item,undefined,poll)){
    lastCandidateRejectReason='unfunded';
    return null;
   }
  }
  let hasVerifiedResult=false,verifiedResult;
  // Only the checked PR supplies this identity. The map belongs to the
  // current selection and is never part of a candidate or executor call.
  if(!report&&[6,7].includes(problem.policy?.version)){
   const preverify=await preverifyBeforeStart({github,problem,candidate:item,authorId:pr.user.id,env});
   if(preverify===WAIT_FOR_PREVERIFY){
    waitingForIntake=commentId;
    turnExcludedCommentIds?.add(commentId);
    return null;
   }
   if(preverify!==undefined){
    hasVerifiedResult=true;
    verifiedResult=preverify;
   }
   if(!cap.enabled){
    const until=cooldownUntil(entries,item.claim.wallet,env,now());
    if(until)log.log(`Intake cooldown (report only): would delay ${item.id} until ${until}.`);
   }
  }
  let verifiedPr=pr;
  if(prFromCache){
   const live=await readPr(item.claim.pr,true);
   verifiedPr=live.pr;
   onLivePr?.(verifiedPr);
   if(!verifiedPr){lastCandidateRejectReason='ineligible';return null;}
   try{requireClaimAuthor(item,comment,verifiedPr,d);}
   catch{lastCandidateRejectReason='author-mismatch';return null;}
   const liveOpen=verifiedPr.state==='open'&&verifiedPr.merged===false&&
    verifiedPr.head?.sha===item.claim.head&&verifiedPr.base?.ref===d.branch;
   const liveBaseEligible=liveOpen&&await baseCurrent(item.claim,verifiedPr);
   if(!eligibleOpenClaim({candidate:item,pr:verifiedPr,deployment:d,canonicalHead,report,entries,explicit,baseEligible:liveBaseEligible})){
    lastCandidateRejectReason=!report&&verifiedPr.head?.sha!==item.claim.head?'head-mismatch'
     :!report&&verifiedPr.draft===true?'draft'
     :!report&&verifiedPr.mergeable===false?'conflict'
     :'ineligible';
    return null;
   }
  }
  if(!report){
   // The branch may advance during selection; a fresh claim stays eligible only if
   // it is still an ancestor snapshot of the new head with no path collision.
   const latest=await readBranchHead(true);
   if(latest!==canonicalHead){
    canonicalHead=latest;canonicalTree=undefined;
    if(!await baseCurrent(item.claim,verifiedPr)){
     lastCandidateRejectReason='ineligible';
     return null;
    }
   }
  }
  if(positiveId(verifiedPr.user?.id)){
   selectedAuthors?.set(item,verifiedPr.user.id);
   defineHidden(item,'_authorId',verifiedPr.user.id);
  }
  defineHidden(item,'_report',report??null);
  if(hasVerifiedResult){
   defineHidden(item,'_verified',verifiedResult);
   if(verifiedResult===null)defineHidden(item,'_verifiedAt',now());
  }
  return item;
 }

 let requested,retryRequest,wakePR;
 if(eventName==='issue_comment'){
  if(event.action!=='created'||!event.issue?.pull_request||!positiveId(event.comment?.id))return null;
  const retry=event.comment.body?.match(/^Open-Mathematics-Retry: ([1-9][0-9]*) (0x[a-f0-9]{64})\s*$/);
  const wake=event.comment.body?.match(/^Open-Mathematics-Process: ([1-9][0-9]*)\s*$/);
  if(wake){
   requested=Number(wake[1]);wakePR=event.issue.number;
   if(!positiveId(requested)||!positiveId(wakePR))return null;
  }else if(retry){
   requested=Number(retry[1]);
   if(!positiveId(requested)||!positiveId(event.comment.user?.id)||!positiveId(event.issue.number))return null;
   retryRequest={hash:retry[2],pr:event.issue.number,author:event.comment.user.id};
  }else requested=event.comment.id;
 }else if(eventName==='workflow_dispatch'){
  const raw=event.inputs?.comment_id;
  if(raw!==undefined&&raw!==''){
   if(typeof raw!=='string'||!/^[1-9][0-9]*$/.test(raw)||!positiveId(Number(raw)))return null;
   requested=Number(raw);
  }
 }else if(!['schedule','workflow_run','push'].includes(eventName))return null;

 async function byCommentId(commentId,options={}){
  if(excluded?.has(commentId)||turnExcludedCommentIds?.has(commentId))return null;
  let comment;
  try{comment=await github.request(`/issues/comments/${commentId}`);}
  catch(error){if(error.message!=='GitHub 404')throw error;}
  const recover=()=>selectOpenRecoveryClaim({github,problem,commentId,readEvidence,entries,automatic:options.explicit!==true});
  if(!comment)return recover();
  const prefix=`https://api.github.com/repos/${d.repository}/issues/`;
  if(comment?.id!==commentId||typeof comment.issue_url!=='string'||!comment.issue_url.startsWith(prefix))return null;
  const suffix=comment.issue_url.slice(prefix.length);
  if(!/^[1-9][0-9]*$/.test(suffix)||!positiveId(Number(suffix)))return null;
  const pr=await time('pr',()=>github.pr(Number(suffix)));
  try{requireClaimAuthor(await readOpenClaimComment({comment,problem,commentId}),comment,pr,d);}
  catch{
   try{
    const prior=await readOpenClaimComment({comment,problem,commentId,allowPriorPolicies:true});
    requireClaimAuthor(prior,comment,pr,d);
    const saved=await readEvidence(`reports/${prior.id}.json`);
    if(!saved?.transactions?.register)return recover();
   }catch{return recover();}
  }
  return candidate(comment,pr,{commentId,...options});
 }

 // The recovery workflow receives only a default-branch completion event or
 // its own deployment push. Rebind the saved comment through normal selection.
 if(eventName==='workflow_run'||eventName==='push'){
  if(event.repository?.full_name!==d.repository)return null;
  let failedRun;
  if(eventName==='workflow_run'){
   const run=event.workflow_run;
   if(event.action!=='completed'||!positiveId(run?.id)||run.head_repository?.full_name!==d.repository||
      run.path!=='.github/workflows/research.yml'||run.head_branch!==problem.descriptor.configBranch||
      !['failure','timed_out'].includes(run.conclusion))return null;
   failedRun=`https://github.com/${d.repository}/actions/runs/${run.id}`;
  }else if(event.ref!=='refs/heads/'+problem.descriptor.configBranch)return null;
  const unfinished=entries.filter(entry=>entry.needsResume===true&&!terminalEntry(entry)&&
   CONTRIBUTION_ID.test(entry.id)&&positiveId(entry.commentId)&&(!failedRun||entry.run===failedRun));
  for(const entry of unfinished.slice(0,100)){
   const report=await readEvidence(`reports/${entry.id}.json`);
   if(!report||report.completedAt||report.blockedConsensus||report.commentId!==entry.commentId||
      (failedRun&&report.run!==failedRun))continue;
   // Older workers recorded only the error text. Match their known transport
   // failures exactly; contract execution and disputed judgments stay fenced.
   const interrupted=report.temporaryFailure ?? (Boolean(intake)&&awaitingFirstVerification(report) ||
    /^(fetch failed|GitHub (408|429|500|502|503|504))$/.test(report.error));
   // Older reports explicitly marked Studio history HTTP outages as permanent.
   if(interrupted!==true&&!temporaryStudioHistoryFailure(report.error)&&event.workflow_run?.conclusion!=='timed_out')continue;
   const item=await byCommentId(entry.commentId,{requireSaved:true});
   if(item?.id===entry.id&&!item.recoveryOnly)return item;
  }
  return null;
 }

 if(retryRequest){
  const original=await byCommentId(requested,{explicit:true,requireSaved:true});
  if(!original||original.recoveryOnly||original.claim.pr!==retryRequest.pr)return null;
  const pr=await github.pr(original.claim.pr);
  if(pr.user?.id!==retryRequest.author||pr.state!=='open'||pr.merged!==false||
     pr.head?.sha!==original.claim.head||!await baseCurrent(original.claim,pr))return null;
  const report=await readEvidence(`reports/${original.id}.json`);
  const stage=report?.transactions?.[`adjudicate-r${report.record?.round}`];
  if(!stage||stage.hash!==retryRequest.hash||(intake&&original.retryHash!==retryRequest.hash))return null;
  return {...original,retryHash:retryRequest.hash};
 }
 if(wakePR){
  const item=await byCommentId(requested);
  return item?.claim.pr===wakePR&&!item.recoveryOnly?item:null;
 }
 if(requested)return byCommentId(requested,{explicit:eventName==='workflow_dispatch'});
 // Failed consensus still needs stale-slot cleanup if its original comment
 // disappears. Normal selection remains blocked by the saved failure journal.
 const resumable=entries.filter(e=>(e.needsResume===true||['submitted','provisional','challenged','approved','registration-pending'].includes(e.status))&&!terminalEntry(e)&&positiveId(e.commentId))
  .sort((a,b)=>Date.parse(a.updatedAt)-Date.parse(b.updatedAt)||a.commentId-b.commentId).slice(0,100);
 async function firstResumable(entries){
  for(const entry of entries){
   checkBudget?.();
   if(excluded?.has(entry.commentId)||skipResumableIds?.has(entry.id)){if(stats)stats.resumeSkips++;continue;}
   const item=await byCommentId(entry.commentId,{requireSaved:true});
   if(item&&item.id===entry.id)return item;
   skipResumableIds?.add(entry.id);
  }
  return null;
 }
 // Finality, deferred impact, and recent post-finalization merge failures yield
 // to new contributor requests so one stuck merge cannot head-of-line block a track.
 const waitsForFinality=entry=>entry.creditFinalityDeferred===true||
  (entry.registrationPendingSince&&Date.now()-Date.parse(entry.registrationPendingSince)<REGISTRATION_WAIT_MS)||
  (typeof entry.mergeFailedAt==='string'&&Date.now()-Date.parse(entry.mergeFailedAt)<MERGE_RETRY_BACKOFF_MS);
 const waiting=new Set(entries.filter(waitsForFinality).map(entry=>entry.commentId));
 const active=await firstResumable(resumable.filter(entry=>entry.status!=='credited'&&!waiting.has(entry.commentId)));
 if(active)return active;
 checkBudget?.();
 const prs=await listPulls(github,d.branch,openQueuePageLimit(d.repository),{capFiles:cap.enabled});
 if(!prs)throw Error('Malformed PR queue');
 const hasSplitSkips=Boolean(permanentSkips||mutableSkips);
 const addPermanentSkip=id=>{
  if(!positiveId(id))return;
  permanentSkips?.add(id);
  if(!hasSplitSkips)skipCommentIds?.add(id);
 };
 const addMutableSkip=(id,prInfo,reason,priorEntry)=>{
  if(!positiveId(id))return;
  if(mutableSkips){
   const t=now();
   const attempts=reason==='unfunded'&&priorEntry?.reason==='unfunded'
    ?Math.min(UNFUNDED_BACKOFF_MS.length,(priorEntry.attempts??1)+1):1;
   const retryAt=reason==='unfunded'?t+UNFUNDED_BACKOFF_MS[attempts-1]:t+PR_STATE_SKIP_MS;
   mutableSkips.set(id,{
    prHeadSha:prInfo?.head?.sha??null,
    isDraft:Boolean(prInfo?.draft),
    reason,
    retryAt,
    attempts,
   });
  }
  if(!hasSplitSkips)skipCommentIds?.add(id);
 };
 if(cap.enabled){
  // Dynamic candidate-level slot evaluation: Tier-1 reservations come from index.json
  // (independent of listing horizon); unfunded/stale/unrunnable Tier-2 claims never consume slots.
  const allPrs=Array.isArray(prs)?[...prs].sort(oldest):await Array.fromAsync(prs);
  const reservedPrs=new Set();
  const workConservingHeld=[];
  for(const item of allPrs){
   checkBudget?.();
   if(stats)stats.rows++;
   if(item.state!=='open'||item.draft===true||item.base?.ref!==d.branch)continue;
   // B2/C11: only skip explicit non-submissions (isSubmission === false); incomplete file pages (null) stay under cap.
   const skipCapForNonSubmission=item.isSubmission===false;
   const comments=await listComments(github,item,MAX_COMMENT_PAGES);
   if(!comments)throw Error('Malformed comment queue');
   let pr=null,prFromCache=false;
   for(const comment of comments.sort(oldest)){
    checkBudget?.();
    if(stats)stats.comments++;
    if(permanentSkips?.has(comment?.id)){if(stats)stats.skips++;continue;}
    if(skipCommentIds?.has(comment?.id)){if(stats)stats.skips++;continue;}
    const isActiveExcluded=Boolean(excluded?.has(comment?.id)||waiting.has(comment?.id));
    if(!isActiveExcluded&&turnExcludedCommentIds?.has(comment?.id)){if(stats)stats.excluded++;continue;}
    let priorMutable;
    if(!isActiveExcluded&&mutableSkips?.has(comment?.id)){
     const entry=mutableSkips.get(comment.id);
     const headChanged=typeof item.head?.sha==='string'&&entry.prHeadSha&&item.head.sha!==entry.prHeadSha;
     const draftCleared=entry.isDraft===true&&item.draft===false;
     if(headChanged||draftCleared){
      mutableSkips.delete(comment.id);
     }else if(!Number.isFinite(entry.retryAt)||now()<entry.retryAt){
      if(stats)stats.skips++;
      continue;
     }else{
      priorMutable=entry;
     }
    }
    if(typeof comment?.body!=='string'||!comment.body.startsWith('Open-Mathematics-Claim: ')){addPermanentSkip(comment?.id);continue;}
    let parsed;
    try{parsed=await readOpenClaimComment({comment,problem,commentId:comment.id});}catch{if(stats)stats.invalid++;addPermanentSkip(comment?.id);continue;}
    if(parsed.claim.pr!==item.number||(positiveId(item.user?.id)&&comment.user?.id!==item.user.id)){permanentSkips?.add(comment.id);continue;}
    if(entries.some(e=>e.id===parsed.id&&(terminalEntry(e)||(e.status==='credited'&&e.needsResume!==true)))){if(stats)stats.terminal++;addPermanentSkip(comment.id);continue;}
    if(isActiveExcluded){
     if(stats)stats.excluded++;
     if(!skipCapForNonSubmission&&item.mergeable!==false&&(typeof item.head?.sha!=='string'||parsed.claim.head===item.head.sha)&&
        !isTier1Claim(capState.scopedEntries,{prNumber:item.number,headSha:item.head?.sha,claimId:parsed.id,commentId:comment.id})){
      reserveActiveSlot(capState,{authorId:item.user?.id,wallet:parsed.claim.wallet,prNumber:item.number,reservedPrs,config:cap,now:now()});
     }
     continue;
    }
    let preloadedReport;
    if(!skipCapForNonSubmission){
     logReportModeStreak(item.user?.id);
     const evalResult=evaluateCandidateForSelection({
      authorId:item.user?.id,
      wallet:parsed.claim.wallet,
      prNumber:item.number,
      headSha:item.head?.sha??parsed.claim.head,
      claimId:parsed.id,
      commentId:comment.id,
      capState,
      config:cap,
      now:now(),
     });
     if(evalResult.enforcedHold){
      // C6: an exact saved worker journal is never held even if its index write failed.
      let saved=null;
      if(!absentReports.has(parsed.id)){
       saved=await readReport(parsed.id);
       if(!saved)absentReports.add(parsed.id);
      }
      const hasSavedJournal=Boolean(saved&&exactOpenReport(parsed,saved,d));
      if(hasSavedJournal){
       preloadedReport=saved;
      }else{
       const canCheckExempt=evalResult.tier===2&&milestoneHashes.size>0&&item.mergeable!==false&&
        (typeof item.head?.sha!=='string'||parsed.claim.head===item.head.sha);
       if(canCheckExempt&&await isMilestoneExempt({candidate:parsed,authorId:item.user?.id})){
        log.log(`Intake cap: exempting PR #${item.number} (${parsed.id}) — audited statement_hash matches active milestone.`);
       }else{
        log.log(`Intake cap: holding PR #${item.number} (${parsed.id}, ${evalResult.holdReason||'account-cap'}).`);
        // Brief Addition #9: work-conserving release applies ONLY to account-cap / uncredited-pool holds, NEVER failure-lockout.
        const onlyCapOrPool=evalResult.holdReasons.length>0&&
         !evalResult.holdReasons.includes('failure-lockout')&&
         evalResult.holdReasons.every(r=>r==='account-cap'||r==='uncredited-pool');
        if(onlyCapOrPool&&item.mergeable!==false&&(typeof item.head?.sha!=='string'||parsed.claim.head===item.head.sha)){
         workConservingHeld.push({
          item,comment,parsed,priorMutable,
          cap:evalResult.cap,
          credited14d:evalResult.credited14d,
          createdAtMs:Date.parse(item.created_at??'')||0,
          commentId:comment.id,
         });
        }
        continue;
       }
      }
     }else if(wouldHoldEvalInReport(evalResult,cap)){
      log.log(`Intake cap (report only): would hold PR #${item.number} (${parsed.id}, ${evalResult.holdReason||'failure-lockout'}).`);
     }
    }
    if(item.mergeable===false){addMutableSkip(comment.id,item,'conflict',priorMutable);break;}
    if(preloadedReport===undefined&&typeof item.head?.sha==='string'&&item.head.sha!==parsed.claim.head){
     preloadedReport=await readReport(parsed.id);
     if(!preloadedReport){addMutableSkip(comment.id,item,'head-mismatch',priorMutable);continue;}
    }
    if(!pr){
     const loaded=await readPr(item.number,false,item);
     pr=loaded.pr;
     prFromCache=loaded.fromCache;
    }
    if(pr.state!=='open'||pr.draft===true||pr.mergeable===false||pr.base?.ref!==d.branch){
     const reason=pr.draft===true?'draft':pr.mergeable===false?'conflict':'pr-state';
     addMutableSkip(comment.id,{head:pr.head??item.head,draft:pr.draft===true},reason,priorMutable);
     break;
    }
    const selected=await candidate(comment,pr,{capChecked:true,preloadedReport,prFromCache,onLivePr:livePr=>{if(livePr)pr=livePr;prFromCache=false;}});
    if(selected){
     mutableSkips?.delete(comment.id);
     return selected;
    }
    if(waitingForIntake!==comment.id){
     if(lastCandidateRejectReason==='author-mismatch'||lastCandidateRejectReason==='parse-failed'||lastCandidateRejectReason==='terminal'){
      addPermanentSkip(comment.id);
     }else{
      const prInfo={head:pr.head??item.head,draft:pr.draft===true||lastCandidateRejectReason==='draft'};
      addMutableSkip(comment.id,prInfo,lastCandidateRejectReason||'ineligible',priorMutable);
     }
    }
   }
  }
  // Brief Addition #9: if the primary pass found no runnable claim, release held
  // cap/pool candidates best record first (cap DESC, credited14d DESC, createdAt ASC).
  if(workConservingHeld.length){
   workConservingHeld.sort((a,b)=>
    b.cap-a.cap||
    b.credited14d-a.credited14d||
    a.createdAtMs-b.createdAtMs||
    a.item.number-b.item.number||
    a.commentId-b.commentId
   );
   const prCache=new Map();
   for(const held of workConservingHeld){
    checkBudget?.();
    let entry=prCache.get(held.item.number);
    if(!entry){
     entry=await readPr(held.item.number,false,held.item);
     prCache.set(held.item.number,entry);
    }
    let pr=entry.pr,heldFromCache=entry.fromCache;
    if(pr.state!=='open'||pr.draft===true||pr.mergeable===false||pr.base?.ref!==d.branch){
     const reason=pr.draft===true?'draft':pr.mergeable===false?'conflict':'pr-state';
     addMutableSkip(held.comment.id,{head:pr.head??held.item.head,draft:pr.draft===true},reason,held.priorMutable);
     continue;
    }
    const selected=await candidate(held.comment,pr,{capChecked:true,prFromCache:heldFromCache,onLivePr:livePr=>{if(livePr){entry.pr=livePr;pr=livePr;}entry.fromCache=false;heldFromCache=false;}});
    if(selected){
     mutableSkips?.delete(held.comment.id);
     log.log(`Intake cap: work-conserving release selected PR #${held.item.number} (${held.parsed.id}, cap=${held.cap}, credited14d=${held.credited14d}).`);
     return selected;
    }
    if(waitingForIntake!==held.comment.id){
     if(lastCandidateRejectReason==='author-mismatch'||lastCandidateRejectReason==='parse-failed'||lastCandidateRejectReason==='terminal'){
      addPermanentSkip(held.comment.id);
     }else{
      const prInfo={head:pr.head??held.item.head,draft:pr.draft===true||lastCandidateRejectReason==='draft'};
      addMutableSkip(held.comment.id,prInfo,lastCandidateRejectReason||'ineligible',held.priorMutable);
     }
    }
   }
  }
  return firstResumable(resumable.filter(entry=>waiting.has(entry.commentId)||entry.status==='credited'));
 }
 for await(const item of Array.isArray(prs)?prs.sort(oldest):prs){
   checkBudget?.();
   if(stats)stats.rows++;
   // The list summary carries state/draft/base; only mergeable needs the full PR read,
   // which is deferred until a comment could actually be selected.
   if(item.state!=='open'||item.draft===true||item.base?.ref!==d.branch)continue;
   const comments=await listComments(github,item,MAX_COMMENT_PAGES);
   if(!comments)throw Error('Malformed comment queue');
   let pr=null,prFromCache=false;
   for(const comment of comments.sort(oldest)){
    checkBudget?.();
    if(stats)stats.comments++;
    if(excluded?.has(comment?.id)||turnExcludedCommentIds?.has(comment?.id)||waiting.has(comment?.id)){if(stats)stats.excluded++;continue;}
    if(permanentSkips?.has(comment?.id)){if(stats)stats.skips++;continue;}
    let priorMutable;
    if(mutableSkips?.has(comment?.id)){
     const entry=mutableSkips.get(comment.id);
     const headChanged=typeof item.head?.sha==='string'&&entry.prHeadSha&&item.head.sha!==entry.prHeadSha;
     const draftCleared=entry.isDraft===true&&item.draft===false;
     if(headChanged||draftCleared){
      mutableSkips.delete(comment.id);
     }else if(!Number.isFinite(entry.retryAt)||now()<entry.retryAt){
      if(stats)stats.skips++;
      continue;
     }else{
      priorMutable=entry;
     }
    }
    if(skipCommentIds?.has(comment?.id)){if(stats)stats.skips++;continue;}
    // Exact pre-filters of candidate(): unparseable claims and terminal/credited index
    // entries can never be selected.
    if(typeof comment?.body!=='string'||!comment.body.startsWith('Open-Mathematics-Claim: ')){addPermanentSkip(comment?.id);continue;}
    let parsed;
    try{parsed=await readOpenClaimComment({comment,problem,commentId:comment.id});}catch{if(stats)stats.invalid++;addPermanentSkip(comment?.id);continue;}
    if(entries.some(e=>e.id===parsed.id&&(terminalEntry(e)||(e.status==='credited'&&e.needsResume!==true)))){if(stats)stats.terminal++;addPermanentSkip(comment.id);continue;}
    if(positiveId(item.user?.id)&&positiveId(comment.user?.id)&&item.user.id!==comment.user.id){addPermanentSkip(comment.id);continue;}
    if(item.mergeable===false){addMutableSkip(comment.id,item,'conflict',priorMutable);break;}
    let preloadedReport;
    if(typeof item.head?.sha==='string'&&item.head.sha!==parsed.claim.head){
     preloadedReport=await readReport(parsed.id);
     if(!preloadedReport){addMutableSkip(comment.id,item,'head-mismatch',priorMutable);continue;}
    }
    if(!pr){
     const loaded=await readPr(item.number,false,item);
     pr=loaded.pr;
     prFromCache=loaded.fromCache;
    }
    // PRs signed on an ancestor of the live branch are scanned too (FIFO); candidate() checks ancestry and paths.
    if(pr.state!=='open'||pr.draft===true||pr.mergeable===false||pr.base?.ref!==d.branch){
     const reason=pr.draft===true?'draft':pr.mergeable===false?'conflict':'pr-state';
     addMutableSkip(comment.id,{head:pr.head??item.head,draft:pr.draft===true},reason,priorMutable);
     break;
    }
    const selected=await candidate(comment,pr,{preloadedReport,prFromCache,onLivePr:livePr=>{if(livePr)pr=livePr;prFromCache=false;}});
    if(selected){
     mutableSkips?.delete(comment.id);
     return selected;
    }
    // A replacement may arrive during this same batch.
    if(waitingForIntake!==comment.id){
     if(lastCandidateRejectReason==='author-mismatch'||lastCandidateRejectReason==='parse-failed'||lastCandidateRejectReason==='terminal'){
      addPermanentSkip(comment.id);
     }else{
      const prInfo={head:pr.head??item.head,draft:pr.draft===true||lastCandidateRejectReason==='draft'};
      addMutableSkip(comment.id,prInfo,lastCandidateRejectReason||'ineligible',priorMutable);
     }
    }
   }
  }
 return firstResumable(resumable.filter(entry=>waiting.has(entry.commentId)||entry.status==='credited'));
}

// The credential-free notifier passes only a run ID. The protected worker
// retrieves the original run from its own repository before selecting a claim.
export async function recoverySelectionEvent(github,eventName,event){
 const target=eventName==='workflow_dispatch' && event.inputs?.recover_run;
 if(!target)return {eventName,event};
 if(event.inputs.comment_id)throw Error('Recovery run and explicit claim are mutually exclusive');
 const repository={full_name:github.repository};
 if(target==='deployment')return {eventName:'push',event:{repository,ref:'refs/heads/main'}};
 if(typeof target!=='string'||!/^[1-9][0-9]*$/.test(target)||!positiveId(Number(target)))
  throw Error('Invalid originating workflow run');
 const run=await github.request('/actions/runs/'+target);
 if(run?.id!==Number(target)||run.event==='workflow_dispatch'&&run.display_title==='Automatic research recovery')
  throw Error('Invalid originating workflow run');
 return {eventName:'workflow_run',event:{repository,action:'completed',workflow_run:run}};
}

// Shared with notifySupersededOpenClaims so the worker and selector post one identical hint.
export function advancedBranchHint({marker,branch,commentId,prNumber,claim,canonicalHead}){
 return `${marker}
### Claim Not Queued — Canonical \`${branch}\` Branch Advanced

This claim (\`${commentId}\`) was signed against \`${String(claim.base).slice(0,12)}\`, but the current \`${branch}\` head is \`${canonicalHead.slice(0,12)}\`, and this claim cannot merge from its signed base: either the base is more than 250 commits behind or not on canonical history, or this track's \`${branch}\` ruleset still requires branches to be up to date (ancestor-snapshot merging is off).

- **Next step:** Rebase onto \`origin/${branch}\`, push, and sign + submit a fresh claim:
  \`\`\`bash
  git fetch origin ${branch} && git rebase origin/${branch} && git push --force-with-lease
  pnp sign ${prNumber} ${claim.submission_path} > /tmp/claim.md
  gh pr comment ${prNumber} --body-file /tmp/claim.md
  # then: pnp submit <NEW_COMMENT_ID> --send
  \`\`\``;
}

export function slugCollisionHint({marker,branch,commentId,prNumber,claim,canonicalHead,conflict=false}){
 const slug=String(claim.submission_path).replace(/^research\/submissions\//,'').replace(/\.json$/,'');
 return `${marker}
### Claim Not Queued — Submission Slug Already Exists on ${branch}

${conflict?`GitHub reports that PR #${prNumber} conflicts with \`${branch}\``:`Another contribution merged into \`${branch}\` (head \`${canonicalHead.slice(0,12)}\`) using the same slug \`${slug}\``}, so claim \`${commentId}\` (\`${claim.submission_path}\` and its matching artifact or note) can no longer merge. PRs whose files do not collide never need to rebase when \`${branch}\` advances; this one does.

- **Next step:** Rename your record and artifact to a new unique slug (or resolve the conflict), rebase onto \`origin/${branch}\`, push, and sign + submit a fresh claim:
  \`\`\`bash
  git fetch origin ${branch} && git rebase origin/${branch} && git push --force-with-lease
  pnp sign ${prNumber} research/submissions/NEW_SLUG.json > /tmp/claim.md
  gh pr comment ${prNumber} --body-file /tmp/claim.md
  # then: pnp submit <NEW_COMMENT_ID> --send
  \`\`\``;
}

export async function diagnoseSkippedClaimComment({github,problem,eventName,event,readEvidence,intake}){
 if(eventName!=='issue_comment'||event?.action!=='created'||!event.issue?.pull_request)return null;
 const commentId=event.comment?.id,prNumber=event.issue?.number,rawBody=event.comment?.body;
 if(!positiveId(commentId)||!positiveId(prNumber)||typeof rawBody!=='string'||!rawBody.startsWith('Open-Mathematics-Claim: '))return null;
 const d=problem.deployment;
 const [pr,comment,canonicalHead]=await Promise.all([
  github.pr(prNumber),github.request(`/issues/comments/${commentId}`),github.branchHead(d.branch),
 ]);
 if(!pr||pr.state!=='open'||pr.merged!==false||pr.base?.ref!==d.branch)return null;
 if(!comment||comment.id!==commentId||!positiveId(pr.user?.id)||comment.user?.id!==pr.user.id)return null;
 const marker=`<!-- open-mathematics-claim-hint:${commentId} -->`;
 const trackerMarker=`<!-- open-mathematics-status:${commentId} -->`;
 const existing=await github.request(`/issues/${prNumber}/comments?per_page=100`);
 if(Array.isArray(existing)&&existing.some(c=>botComment(c)&&(c.body.includes(marker)||c.body.includes(trackerMarker))))return null;

 const hasCRLF=rawBody.includes('\r')||(typeof comment.body==='string'&&comment.body.includes('\r'));
 const match=typeof comment.body==='string'&&comment.body.match(RELAXED_PREFIX);
 let parsedClaim=null,validSignature=false;
 if(match){
  try{
   const envelope=JSON.parse(match[2]);
   if(envelope&&Object.keys(envelope).length===2&&Object.hasOwn(envelope,'claim')&&Object.hasOwn(envelope,'signature')){
    validateOpenClaim(envelope.claim,problem,{now:Date.parse(comment.created_at),
     commentId,createdAt:comment.created_at,authorId:comment.user.id});
    if(digest(envelope.claim)===match[1]&&/^0x[0-9a-fA-F]{130}$/.test(envelope.signature)){
     const signer=await recoverMessageAddress({message:message(envelope.claim),signature:envelope.signature});
     if(signer.toLowerCase()===envelope.claim.wallet.toLowerCase()){
      parsedClaim=envelope.claim;
      validSignature=true;
     }
    }
   }
  }catch{}
 }

 let body=null;
 if(hasCRLF){
  const subPath=parsedClaim?.submission_path||'research/submissions/SLUG.json';
  const staleNote=parsedClaim&&parsedClaim.base!==canonicalHead&&!await isCanonicalAncestor(github,parsedClaim.base,canonicalHead).catch(()=>false)
   ?`\n- Note: \`${d.branch}\` also advanced to \`${canonicalHead.slice(0,12)}\`, so rebase onto \`origin/${d.branch}\` before re-signing.`:'';
  body=`${marker}
### Claim Not Queued — CRLF (\`\\r\\n\`) Line Endings Detected

Your signed claim comment (\`${commentId}\`) contains \`\\r\\n\` line endings (typically introduced when pasting through a browser textarea or Windows editor). The pinned verifier requires exact Unix \`\\n\` (\`LF\`) line endings.

- **How to fix:** Post the unedited \`pnp sign\` output directly from a file via \`gh\`:${staleNote}
  \`\`\`bash
  pnp sign ${prNumber} ${subPath} > /tmp/claim.md
  gh pr comment ${prNumber} --body-file /tmp/claim.md
  \`\`\`
  Then submit the **new** comment ID from your funded Studio wallet with \`pnp submit <NEW_COMMENT_ID> --send\`.`;
 }else if(validSignature&&parsedClaim){
  const id=`pr-${parsedClaim.pr}-${parsedClaim.head.slice(0,12)}-${digest(parsedClaim).slice(0,12)}`;
  const report=await readEvidence(`reports/${id}.json`);
  if(report)return null;
  if(parsedClaim.head!==pr.head?.sha){
   body=`${marker}
### Claim Not Queued — PR Head Changed After Signing

Comment \`${commentId}\` was signed for commit \`${String(parsedClaim.head).slice(0,12)}\`, while PR #${prNumber} is now at \`${String(pr.head?.sha||'').slice(0,12)}\`.

- **Next step:** Sign and submit the current PR head:
  \`\`\`bash
  pnp sign ${prNumber} ${parsedClaim.submission_path} > /tmp/claim.md
  gh pr comment ${prNumber} --body-file /tmp/claim.md
  # then: pnp submit <NEW_COMMENT_ID> --send
  \`\`\``;
  }else if((parsedClaim.base!==canonicalHead||pr.base?.sha!==canonicalHead)&&
    !(await isCanonicalAncestor(github,parsedClaim.base,canonicalHead)&&
      (pr.base?.sha===parsedClaim.base||pr.base?.sha===canonicalHead||await isCanonicalAncestor(github,pr.base.sha,canonicalHead))&&
      (parsedClaim.base===canonicalHead||!await requiresUpToDateBranch(github,d.branch)))){
   body=advancedBranchHint({marker,branch:d.branch,commentId,prNumber,claim:parsedClaim,canonicalHead});
  }else if(pr.mergeable===false||(parsedClaim.base!==canonicalHead&&
    !pathsAbsentFromTree(await readCommitTree(github,canonicalHead),submissionSlugCandidatePaths(parsedClaim.submission_path)))){
   body=slugCollisionHint({marker,branch:d.branch,commentId,prNumber,claim:parsedClaim,canonicalHead,conflict:pr.mergeable===false});
  }else if(pr.draft===true){
   body=`${marker}
### Claim Not Queued — PR Is Marked as Draft

Signed claim comment \`${commentId}\` matches PR #${prNumber} (\`${parsedClaim.head.slice(0,12)}\` on \`${d.branch}\` \`${canonicalHead.slice(0,12)}\`), but PR #${prNumber} is currently a **Draft** pull request. GitHub blocks merging draft PRs, so the worker skips draft PRs before running isolated Lean verification or GenLayer consensus.

- **Next step:** Mark the PR ready for review (this preserves your commit SHA, so you do **not** need to re-sign; non-colliding claims survive \`${d.branch}\` advancing), ensure your Studio intake transaction is finalized, and wake the worker:
  \`\`\`bash
  gh pr ready ${prNumber}
  pnp submit ${commentId} --send
  gh pr comment ${prNumber} --body "Open-Mathematics-Process: ${commentId}"
  \`\`\``;
  }else if(intake){
   const item={id,commentId,createdAt:comment.created_at,claim:parsedClaim};
   const submitted=await intake.has(item);
   if(!submitted){
    body=`${marker}
### Claim Comment Verified — Awaiting Studio Wallet Submission

Signed claim comment \`${commentId}\` matches PR #${prNumber} (\`${parsedClaim.head.slice(0,12)}\` on \`${d.branch}\` \`${canonicalHead.slice(0,12)}\`), but no finalized GenLayer Studionet submission from wallet \`${parsedClaim.wallet}\` is visible yet.

- **Next step:** Broadcast the Studio intake transaction from the same wallet:
  \`\`\`bash
  pnp submit ${commentId} --send
  \`\`\`
  If you broadcast after this check finished, wake the worker immediately with \`gh pr comment ${prNumber} --body "Open-Mathematics-Process: ${commentId}"\`.`;
   }
  }
 }
 if(!body)return null;
 await github.request(`/issues/${prNumber}/comments`,{method:'POST',body:{body}});
 return body;
}

const NO_BUILD={needs_lean:false,needs_ratchet:false};

/**
 * Build-cost optimization only. A saved attestation, a cleanup-only claim or a
 * signed pre-verification result means the worker never runs the verifier, so
 * no Docker image is needed. The worker re-verifies everything it relies on and
 * retries (rather than rejecting) if the cache disappears before it runs.
 */
export async function selectedBuildPlan({github,problem,selected,readEvidence,isolatedRejections=false,selectedAuthors,drainCache,now=Date.now,
 buildPlan=openBuildPlan,fetchPreverify=fetchVerifiedPreverifyArtifact}){
 if(!selected)return {needs_lean:true};
 let authorId;
 try{
  const saved=Object.hasOwn(selected,'_report')?selected._report:await readEvidence(`reports/${selected.id}.json`);
  if(saved?.attestation||selected.recoveryOnly===true)return NO_BUILD;
  const cachedPr=drainCache?.prMap instanceof Map?drainCache.prMap.get(selected.claim.pr):undefined;
  const prAuthor=cachedPr&&Object.hasOwn(cachedPr,'pr')
   ?(cachedPr.pr&&Number.isFinite(cachedPr.at)&&now()-cachedPr.at<PR_CACHE_TTL_MS?cachedPr.pr.user?.id:undefined)
   :cachedPr?.user?.id;
  authorId=selectedAuthors?.get(selected)??(positiveId(selected._authorId)?selected._authorId:undefined)??prAuthor??(await github.pr(selected.claim.pr))?.user?.id;
  const hasReusableVerified=Object.hasOwn(selected,'_verified')&&(
   selected._verified!==null||
   (Number.isFinite(selected._verifiedAt)&&now()-selected._verifiedAt<VERIFIED_NULL_REUSE_MS)
  );
  const cached=hasReusableVerified?selected._verified
   :await fetchPreverify({github,problem,candidate:selected,authorId,...(saved?{since:null}:{})});
  // A claim using the preceding policy still needs the ordinary grace checks.
  if(isolatedRejections&&!saved&&!selected.retryHash&&selected.claim.policy===problem.policyHash&&
     isolatedProofRejection(cached))
   return {...NO_BUILD,isolatedRejection:true};
  if(cached)return NO_BUILD;
 }catch{}
 return buildPlan({github,problem,candidate:selected,authorId});
}

// Primary selection, like the batch drain, can stop once it reaches a claim.
// Larger queues opt in. Sweeps still need the complete listing.
const primaryListing=(github,branch,pages,opts)=>pages>MAX_OPEN_PR_PAGES?
 lazyOpenPullRequests(github,branch,pages,opts):listOpenPullRequests(github,branch,pages,opts);

export async function selectAndDiagnoseOpenClaim({github,problem,eventName,event,readEvidence,intake,wait=delay,pollIntake=true,primaryScan}){
 const unfunded=new Set();
 const trackedIntake=intake?{
  ...intake,
  async has(candidate,prior=''){
   const ok=await intake.has(candidate,prior);
   if(positiveId(candidate?.commentId)){
    const key=`${candidate.commentId}:${prior||''}`;
    if(ok)unfunded.delete(key);else unfunded.add(key);
   }
   return ok;
  },
 }:intake;
 const capHoldState={held:false};
 const selected=await selectOpenClaim({github,problem,eventName,event,readEvidence,intake:trackedIntake,wait,pollIntake,listPulls:primaryListing,...primaryScan,capHoldState});
 if(!selected&&!capHoldState.held){
  const diagnosticIntake=intake?{
   ...intake,
   has:(candidate,prior='')=>{
    const key=positiveId(candidate?.commentId)?`${candidate.commentId}:${prior||''}`:null;
    if(key&&unfunded.has(key))return Promise.resolve(false);
    return intake.has(candidate,prior);
   },
  }:intake;
  try{await diagnoseSkippedClaimComment({github,problem,eventName,event,readEvidence,intake:diagnosticIntake});}
  catch(hintError){console.warn('Could not post skipped-claim diagnostic hint:',String(hintError.message));}
 }
 return selected;
}

const pinnedTrigger=(eventName,event)=>['issue_comment','workflow_run','push'].includes(eventName)||
 (eventName==='workflow_dispatch'&&Boolean(event?.inputs?.comment_id));

/**
 * A run that reaches the executor lock always looks for work. When the claim its
 * trigger names is gone, already processed or not ready, fall back to the same
 * FIFO scan the schedule uses, which also resumes interrupted claims.
 */
export async function selectOpenClaimOrQueue({github,problem,eventName,event,readEvidence,intake,pollIntake=true,preferOlder=false,fallbackCovered,
 select=selectAndDiagnoseOpenClaim,scan=selectOpenClaim,primaryScan}){
 // Only the primary step can build Docker. With a full executor queue, comment
 // wakeups can otherwise take their own claim and all stop at the same gap.
 // Keep targeted retries, recovery and work with a saved report pinned.
 const ordinary=preferOlder&&eventName==='issue_comment'&&!retryComment(event);
 const saved=new Set();
 const read=ordinary?async file=>{
  const data=await readEvidence(file);
  if(data)saved.add(file);
  return data;
 }:readEvidence;
 let sharedListing;
 const sharePulls=capConfig(primaryScan?.env??process.env).enabled&&pinnedTrigger(eventName,event);
 const baseListPulls=primaryScan?.listPulls??primaryListing;
 const missingReportIds=primaryScan?.missingReportIds??new Set();
 const sharedScan=sharePulls
  ?{...primaryScan,missingReportIds,listPulls:(...args)=>sharedListing??=baseListPulls(...args)}
  :{...primaryScan,missingReportIds};
 const selected=await select({github,problem,eventName,event,readEvidence:read,intake,pollIntake,primaryScan:sharedScan});
 const queue=()=>scan({github,problem,eventName:'schedule',event:{},readEvidence,intake,pollIntake:false,listPulls:primaryListing,...sharedScan});
 if(!selected&&pinnedTrigger(eventName,event)){
  // Only a comment gate supplies this check. Always diagnose its own trigger
  // first. The executor under lock still scans even if other jobs are waiting.
  const waiting=await fallbackCovered?.();
  if(waiting)return {selected:null,fallback:false,waiting};
  return {selected:await queue(),fallback:true};
 }
 if(ordinary&&selected&&!selected.retryHash&&!selected.recoveryOnly&&!saved.has(`reports/${selected.id}.json`)){
  // This scan is advisory. Keep the validated trigger if queue reads fail.
  let head;
  try{head=await queue();}
  catch{console.warn('Could not check the queue head. Keeping the validated triggering claim.');}
  if(head&&head.commentId!==selected.commentId&&signedBefore(head,selected)){
   return {selected:head,fallback:true,preceded:selected.commentId};
  }
 }
 return {selected,fallback:false};
}

// The research job's timeout is rendered with this wait on top, so a claim that the
// wait gives up on can still be verified under the lock within the job.
export const PREVERIFY_WAIT_CAP_MS=20*60_000;
export const PREVERIFY_POLL_MS=30_000;
const MAX_PREVERIFY_HOLDS=8;
// A held claim is checked for a moved head on every fourth poll.
const STALE_CHECK_EVERY=4;
const MAX_STALE_RESTARTS=2;
export const needsDockerPlan=plan=>plan?.needs_lean!==false||plan?.needs_ratchet===true;
/** A release-only claim is one action that frees a slot: it competes for nothing. */
export const releaseOnlyClaim=item=>item?.recoveryOnly===true&&item.abandonOnly!==true;
/** True only when both claim comments carry a time and `a` was posted before `b`. */
export function signedBefore(a,b){
 const x=Date.parse(a?.createdAt),y=Date.parse(b?.createdAt);
 return Number.isFinite(x)&&Number.isFinite(y)&&(x<y||(x===y&&Number(a?.commentId)<Number(b?.commentId)));
}
export const preverifyWaitEnabled=(env=process.env)=>!/^(0|false|off)$/i.test(String(env?.OPEN_WORKER_PREVERIFY_WAIT??'').trim());

// A recently re-signed old PR can come first by PR age and need a cold
// image. Only the normal automatic intake may prefer an older signature.
export function automaticPrimary(eventName,event){
 if(eventName==='schedule')return true;
 if(eventName==='issue_comment')return event?.action==='created'&&
  typeof event.comment?.body==='string'&&event.comment.body.startsWith('Open-Mathematics-Claim: ');
 return eventName==='workflow_dispatch'&&(deploymentCatchup(event)||
  Object.entries(event?.inputs??{}).every(([k,v])=>['comment_id','recover_run'].includes(k)&&v===''));
}

// One listing for initial discovery and the optional cold look-behind.
// Don't continue into an expensive REST scan or start more pages after
// two extra reads. Never detach a pending read or overlap the executor.
export function primaryQueueWindow(now=Date.now){
 let listing,deadline,remaining=2;
 function check(){
  if(deadline!==undefined&&now()>=deadline)throw Error('Primary look-behind time limit');
 }
 const listPulls=(gh,branch,pages,opts)=>listing??=lazyOpenPullRequests(gh,branch,pages,{...opts,readPage:(key,load)=>{
  if(deadline!==undefined){
   check();
   if(!key.startsWith('pull-page:')||remaining--<=0)throw Error('Primary look-behind page limit');
  }
  return load();
 }});
 const previous=new WeakMap();
 const options={listPulls,skipCommentIds:new Set(),skipResumableIds:new Set(),missingReportIds:new Set(),
  listComments:async(gh,pr)=>{
   const comments=await pullRequestComments(gh,pr);
   if(Array.isArray(comments))previous.set(pr,comments);
   return comments;
  }};
 return {options,probe(until){
  deadline=until;
  return {...options,checkBudget:check,listComments:async(_gh,pr)=>{
   check();
   if(previous.has(pr))return previous.get(pr);
   if(!Array.isArray(pr._inlineComments))throw Error('Primary look-behind needs a complete comment listing');
   return pr._inlineComments;
  }};
 }};
}

export async function verifiedPrimaryPlan({github,problem,candidate,fetchPreverify=fetchVerifiedPreverifyArtifact}){
 if(candidate.claim.policy!==problem.policyHash)return null;
 const pr=await github.pr(candidate.claim.pr);
 if(pr.state!=='open'||pr.draft||pr.merged!==false||pr.mergeable===false||
    pr.head?.sha!==candidate.claim.head||pr.base?.ref!==problem.deployment.branch||!positiveId(pr.user?.id))return null;
 const cached=await fetchPreverify({github,problem,candidate,authorId:pr.user.id});
 if(isolatedProofRejection(cached))return {...NO_BUILD,isolatedRejection:true};
 return cached?.ok===true?NO_BUILD:null;
}

export function primaryRejectionDigest({preferVerified,selected,plan}){
 return preferVerified===true&&plan?.isolatedRejection===true&&!needsDockerPlan(plan)&&selected&&
  !selected.retryHash&&!selected.recoveryOnly&&!selected.abandonOnly?digest(selected):'';
}

async function earlierVerified({selected,scan,verifiedPlan,fresh,now}){
 const until=now()+30_000;
 const eligible=c=>positiveId(c?.commentId)&&Number.isFinite(Date.parse(c.createdAt))&&
  !c.retryHash&&!c.recoveryOnly&&!c.abandonOnly;
 if(!eligible(selected)||!await fresh(selected,until))return null;
 const skipped=[selected];
 for(let i=0;i<4&&now()<until;i++){
  const exclude=new Set(skipped.map(item=>item.commentId));
  const next=await scan(exclude,undefined,until);
  if(now()>=until||!eligible(next)||exclude.has(next.commentId)||!await fresh(next,until))break;
  // PR age and signature time are different orders. Even an earlier
  // uncached signature is an ordering barrier for the rest of this scan.
  if(skipped.every(item=>signedBefore(next,item))&&now()<until){
   const plan=await verifiedPlan(next);
   if(plan&&!needsDockerPlan(plan)&&now()<until)return {selected:next,plan,fallback:true};
  }
  skipped.push(next);
 }
 return null;
}

/**
 * Selection under the executor lock that does not rebuild Lean for a claim whose
 * pre-verification run is still going. Such a claim is held. A queued claim signed
 * before every held claim may go first, and so may a release-only claim; later
 * claims wait behind it, so a faster runner never reorders two claims that may
 * compete. When nothing else can start the job waits for a held claim to resolve,
 * and after `capMs` it builds under the lock as before. An automatic cold start
 * may also consider a strictly earlier signed, verified claim before building.
 *
 * `pending(claim)` is true, false or null (unreadable). `awaiting(claim)` is the cheap
 * poll: true while the claim should stay held. `stale(claim)` is true once the claim
 * can no longer be processed (its pull request moved or closed).
 */
export async function selectReadyClaim({selectFirst,scan,plan,pending,handoff,preferVerified=false,verifiedPlan,fresh,awaiting=async()=>false,stale=async()=>false,
 wait=delay,now=Date.now,capMs=PREVERIFY_WAIT_CAP_MS,pollMs=PREVERIFY_POLL_MS,log=console}){
 const started=now();
 // The run list is read before the plan: a run that ends in between has already
 // uploaded its result, so "not running" followed by "no result" is never a race.
 const state=async item=>{
  const running=await pending(item),itemPlan=await plan(item),docker=needsDockerPlan(itemPlan);
  return {plan:itemPlan,cold:running===false&&docker,held:running===true&&docker,unknown:running===null&&docker};
 };
 const done=(item,extra={})=>({...item,waitedMs:now()-started,...extra});
 const dropped=new Set();
 let round=await selectFirst();
 // Check only the freshly selected trigger, before waiting for a verifier
 // or building under the lock. A fallback may be a recovery and always runs.
 if(handoff&&round.selected&&!round.fallback){
  const successor=await handoff(round.selected);
  if(successor)return done({successor,commentId:round.selected.commentId});
 }
 for(let restart=0;;restart++){
  const {selected,fallback}=round;
  if(!selected)return done({selected,fallback,plan:await plan(selected)});
  const first=await state(selected);
  let firstPlan=first.plan;
  if(preferVerified&&first.cold&&restart===0&&firstPlan?.needs_lean===true&&!firstPlan.needs_ratchet){
   try{
    const earlier=await earlierVerified({selected,scan,verifiedPlan,fresh,now});
    if(earlier){
     log.log(`Taking verified claim comment ${earlier.selected.commentId} before cold claim comment ${selected.commentId} by signature time.`);
     return done(earlier,{passed:selected.commentId});
    }
   }catch{log.warn('Earlier verified claim check unavailable. Keeping the original selection.');}
  }
  if(!first.held||restart>MAX_STALE_RESTARTS)return done({...round,plan:firstPlan});
  log.log(`Claim comment ${selected.commentId} (${selected.id}): pre-verification is still running; not rebuilding it under the lock.`);
  // One scan of the queue behind the held claim. Only earlier-signed claims can pass it,
  // and new comments are later by definition, so the wait below needs no rescan.
  const held=[selected],watch=[];
  // Share only this pass's listing. The per-claim checks stay live, and a
  // restart after a stale head gets a fresh listing, even if the wait was short.
  let listing;
  const listPulls=(...args)=>listing??=primaryListing(...args);
  for(let attempt=0;attempt<MAX_PREVERIFY_HOLDS;attempt++){
   const next=await scan(new Set([...dropped,...held.map(item=>item.commentId)]),listPulls);
   if(!next||!positiveId(next.commentId)||held.some(item=>item.commentId===next.commentId))break;
   if(releaseOnlyClaim(next)){
    log.log(`Selected release-only claim comment ${next.commentId} (${next.id}) meanwhile.`);
    return done({selected:next,fallback:true,plan:await plan(next)},{passed:selected.commentId});
   }
   if(held.every(item=>signedBefore(next,item))){
    const nextState=await state(next);
    if(!nextState.held){
     log.log(`Selected earlier-signed claim comment ${next.commentId} (${next.id}) instead.`);
     return done({selected:next,fallback:true,plan:nextState.plan},{passed:selected.commentId});
    }
    watch.push(next);
   }
   held.push(next);
  }
  watch.sort((a,b)=>signedBefore(a,b)?-1:1).push(selected);
  let moved=false;
  for(let poll=1;!moved;poll++){
   if(now()-started>=capMs){
    log.log(`Pre-verification of claim comment ${selected.commentId} did not finish in ${Math.round(capMs/60_000)} minutes; verifying under the lock.`);
    return done({selected,fallback,plan:firstPlan},{capped:true});
   }
   await wait(pollMs);
   if(poll%STALE_CHECK_EVERY===0&&await stale(selected)){moved=true;break;}
   for(const item of watch){
    if(await awaiting(item))continue;
    const itemState=await state(item);
    if(item===selected)firstPlan=itemState.plan;
    // Still held, or the run list could not be read: keep waiting.
    if(itemState.held||itemState.unknown)continue;
    log.log(needsDockerPlan(itemState.plan)
     ?`Pre-verification of claim comment ${item.commentId} ended without a result; verifying under the lock.`
     :`Pre-verification of claim comment ${item.commentId} finished; selected without a Lean build.`);
    return item===selected?done({selected,fallback,plan:itemState.plan})
     :done({selected:item,fallback:true,plan:itemState.plan},{passed:selected.commentId});
   }
  }
  // The held claim can no longer be processed: start again from the queue without it.
  log.log(`Claim comment ${selected.commentId} changed while its pre-verification ran; continuing with the queue.`);
  dropped.add(selected.commentId);
  round={selected:await scan(new Set(dropped)),fallback:true};
 }
}

// Gate admission by executor queue depth. Every worker run scans the whole queue once it
// holds the lock, so a run that only wakes the worker adds nothing when enough runs already
// wait there, and GitHub fails a run outright once about 100 wait in one concurrency group.
export const GATE_MAX_WAITING=4;
export const GATE_SCHEDULE_MAX_WAITING=8;
const RESEARCH_WORKFLOW_FILE='research.yml';

/** A limit from a repository variable: empty or unreadable gives the default; 0, off or false turns the rule off. */
export function gateWaitingLimit(raw,fallback){
 const text=String(raw??'').trim();
 if(/^(0|off|false)$/i.test(text))return 0;
 return /^[1-9][0-9]{0,2}$/.test(text)?Number(text):fallback;
}

/**
 * Worker runs whose `process` job waits for the executor lock: GitHub reports waiting
 * runs as `pending`, `waiting`, or `queued`. Queries `pending` first (1 request when
 * already at or above `limit`) and only checks `waiting` / `queued` if still below `limit`.
 * Excludes `currentRunId` so a run never counts itself. Never throws; null when unreadable.
 */
// A run that has waited longer than this is not counted: the cap exists because runs
// ahead will take the claim, and a run stuck this long is no evidence that one will.
export const GATE_WAITING_MAX_AGE_MS=12*60*60_000;
export const STALE_WAITING_RUN_MS=GATE_WAITING_MAX_AGE_MS;
const WAITING_RUN_STATUSES=['pending','waiting','queued'];
/**
 * How many worker runs wait for the executor lock, for a caller that asks whether at
 * least `limit` do. Queries `pending` first (one request when `pending` alone meets
 * `limit`), then `waiting` and `queued` only while below `limit`. When all newest `limit`
 * runs of a status are recent the answer adds that status's total; otherwise only the
 * recent ones count. Excludes `currentRunId` if given. Null when unreadable.
 */
export async function countWaitingWorkerRuns(github,{limit=1,now=Date.now,maxAgeMs=GATE_WAITING_MAX_AGE_MS,currentRunId}={}){
 try{
  const size=Math.min(100,Math.max(1,limit));
  const parsedSelf=Number(currentRunId);
  const selfId=positiveId(parsedSelf)?parsedSelf:null;
  const perPage=selfId!==null?Math.min(100,size+1):size;
  const seen=new Set();
  const nowMs=typeof now==='function'?now():now;
  let total=0;
  for(const status of WAITING_RUN_STATUSES){
   const listed=await github.request(`/actions/workflows/${RESEARCH_WORKFLOW_FILE}/runs?status=${status}&per_page=${perPage}`);
   if(!Number.isSafeInteger(listed?.total_count)||listed.total_count<0||!Array.isArray(listed.workflow_runs))return null;
   let selfInPage=false;
   let recent=0;
   for(const run of listed.workflow_runs){
    if(selfId!==null&&run?.id===selfId){selfInPage=true;continue;}
    if(positiveId(run?.id)){
     if(seen.has(run.id))continue;
     seen.add(run.id);
    }
    let created=Date.parse(run?.created_at);
    if(!Number.isFinite(created))created=Date.parse(run?.updated_at);
    if(!Number.isFinite(created)||nowMs-created<=maxAgeMs)recent++;
   }
   const adjustedTotal=selfInPage?Math.max(0,listed.total_count-1):listed.total_count;
   total+=recent>=size?Math.max(adjustedTotal,recent):recent;
   if(total>=limit)return total;
  }
  return total;
 }catch{return null;}
}
const retryComment=event=>/^Open-Mathematics-Retry: /.test(String(event?.comment?.body??''));

/**
 * Gate decision for a run that has not queued for the executor lock yet. Dispatch and
 * recovery runs always proceed. A comment-triggered run stops when it finds no work. A
 * claim or wake comment also stops when `maxWaiting` worker runs already wait for the
 * lock, and a scheduled run when `scheduleMaxWaiting` do: the claim stays in the queue
 * and the waiting runs take it. A retry comment is never stopped by the count, and an
 * unreadable count stops nothing. The gate grants nothing: selection runs again under the lock.
 */
export async function openGateDecision({eventName,event={},selectQueued,waitingRuns=async()=>null,maxWaiting=0,scheduleMaxWaiting=0}){
 const covered=async limit=>{
  if(!(limit>0))return null;
  const waiting=await waitingRuns(limit);
  return Number.isSafeInteger(waiting)&&waiting>=limit?waiting:null;
 };
 if(eventName==='schedule'){
  const waiting=await covered(scheduleMaxWaiting);
  return waiting===null?{work:true,reason:'non-comment trigger'}:{work:false,reason:'executor queue covered',waiting};
 }
 if(eventName!=='issue_comment')return {work:true,reason:'non-comment trigger'};
 const capped=maxWaiting>0&&!retryComment(event);
 const {selected,fallback,waiting:coveredBy}=await selectQueued(capped?()=>covered(maxWaiting):undefined);
 if(coveredBy)return {work:false,reason:'executor queue covered',waiting:coveredBy};
 if(!selected)return {work:false,reason:'no eligible claim'};
 const waiting=capped?await covered(maxWaiting):null;
 if(waiting!==null)return {work:false,reason:'executor queue covered',commentId:selected.commentId,waiting};
 return {work:true,reason:fallback?'queued claim':'triggering claim',commentId:selected.commentId};
}

// Covered ordinary claim wakes always skip selection once enough worker runs wait.
// Keep Process, Retry and CRLF diagnostics on the usual selection path.
// A missed or unreadable count never replaces the later gate checks.
async function coveredClaimWake(env){
 const limit=gateWaitingLimit(env.OPEN_GATE_MAX_WAITING,GATE_MAX_WAITING);
 if(!limit||env.GITHUB_REF!=='refs/heads/main'||!env.GITHUB_REPOSITORY||!env.GITHUB_TOKEN)return null;
 const event=JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH,'utf8'));
 const body=event?.comment?.body;
 if(event?.repository?.full_name!==env.GITHUB_REPOSITORY||event.action!=='created'||event.inputs||event.workflow_run||
    !event.issue?.pull_request||!positiveId(event.issue.number)||!positiveId(event.comment?.id)||
    typeof body!=='string'||body.length>20000||body.includes('\r')||!PREFIX.test(body))return null;
 const github=new GitHub({repository:env.GITHUB_REPOSITORY,token:env.GITHUB_TOKEN});
 const waiting=await countWaitingWorkerRuns(github,{limit,currentRunId:env.GITHUB_RUN_ID});
 if(waiting===null||waiting<limit)return null;
 return waiting;
}

async function main(){
 const gate=process.argv.includes('--gate');
 if(!process.env.GITHUB_OUTPUT)throw Error('GitHub output file required');
 if(gate&&process.env.GITHUB_EVENT_NAME==='schedule'){
  // Needs only the repository name and the job token, so it works without a problem checkout.
  const limit=gateWaitingLimit(process.env.OPEN_GATE_SCHEDULE_MAX_WAITING,GATE_SCHEDULE_MAX_WAITING);
  let decision={work:true};
  if(limit>0&&process.env.GITHUB_REPOSITORY&&process.env.GITHUB_TOKEN){
   const github=new GitHub({repository:process.env.GITHUB_REPOSITORY,token:process.env.GITHUB_TOKEN});
   decision=await openGateDecision({eventName:'schedule',waitingRuns:limit=>countWaitingWorkerRuns(github,{limit,currentRunId:process.env.GITHUB_RUN_ID}),scheduleMaxWaiting:limit});
  }
  fs.appendFileSync(process.env.GITHUB_OUTPUT,`work=${decision.work?'true':'false'}\n`);
  console.log(decision.work?'Gate: this scheduled run queues for the executor.':
   `Gate: ${decision.waiting} worker runs already wait for the executor (limit ${limit}) and each scans the whole queue; this scheduled run does not join them.`);
  return;
 }
 if(gate&&process.env.GITHUB_EVENT_NAME!=='issue_comment'){
  if(process.env.GITHUB_EVENT_NAME==='workflow_dispatch'){
   try{
    if(deploymentCatchup(JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH,'utf8')))){
     verifyOpenCheckout(loadWorkflowOpenProblem(process.env),PROTOCOL_ROOT);
     fs.appendFileSync(process.env.GITHUB_OUTPUT,'deployment_catchup=true\n');
    }
   }catch{/* An unconfirmed dispatch still queues normally. */}
  }
  fs.appendFileSync(process.env.GITHUB_OUTPUT,'work=true\n');
  console.log('Gate: this trigger always queues for the executor.');
  return;
 }
 if(gate){
  const waiting=await coveredClaimWake(process.env);
  if(waiting!==null){
   fs.appendFileSync(process.env.GITHUB_OUTPUT,'work=false\n');
   console.log(`Gate: ${waiting} worker runs already wait for the executor. Conserving GitHub quota by skipping ordinary claim selection.`);
   return;
  }
 }
 if(!gate&&!process.env.OPEN_WORKER_JOB_START_MS){
  const started=String(Date.now());
  process.env.OPEN_WORKER_JOB_START_MS=started;
  if(process.env.GITHUB_ENV)fs.appendFileSync(process.env.GITHUB_ENV,`OPEN_WORKER_JOB_START_MS=${started}\n`);
 }
 const loaded=loadWorkflowOpenProblem(process.env);
 verifyOpenCheckout(loaded,PROTOCOL_ROOT);
 const github=new GitHub({repository:loaded.deployment.repository,token:process.env.GITHUB_TOKEN});
 const event=JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));
 async function readEvidence(file){return (await readEvidenceFile(github,file))?.data??null;}
 const reader=withStudioBatchPacing(clientFor());
 const problem=await withLiveMilestones(await withChainPolicyGrace(loaded,reader),reader);
 const intake=walletIntake(problem,reader);
 const trigger=await recoverySelectionEvent(github,process.env.GITHUB_EVENT_NAME,event);
 const preferOlder=!gate&&problem.deployment.protocolVersion===6&&process.env.OPEN_SELECT_INTAKE_POLL==='0'&&
  /^(1|true|on)$/i.test(String(process.env.OPEN_WORKER_PIPELINE??'').trim())&&Number(process.env.OPEN_WORKER_BUDGET_MINUTES)>=120;
 const preferVerified=preferOlder&&problem.policy.version===7&&largeQueues.has(github.repository.toLowerCase())&&
  preverifyWaitEnabled(process.env)&&automaticPrimary(process.env.GITHUB_EVENT_NAME,event);
 const window=preferVerified?primaryQueueWindow():null;
 const trace=gate?undefined:{phase:'primary'};
 const selectQueued=fallbackCovered=>selectOpenClaimOrQueue({github,problem,...trigger,readEvidence,intake,preferOlder,fallbackCovered,primaryScan:{...window?.options,trace},
  pollIntake:gate||process.env.OPEN_SELECT_INTAKE_POLL!=='0'});
 if(gate){
  const maxWaiting=gateWaitingLimit(process.env.OPEN_GATE_MAX_WAITING,GATE_MAX_WAITING);
  const decision=await openGateDecision({eventName:trigger.eventName,event:trigger.event,selectQueued,
   waitingRuns:limit=>countWaitingWorkerRuns(github,{limit,currentRunId:process.env.GITHUB_RUN_ID}),maxWaiting});
  fs.appendFileSync(process.env.GITHUB_OUTPUT,`work=${decision.work?'true':'false'}\n`);
  console.log(decision.work?`Gate: work found (${decision.reason}); queueing for the executor.`:
   decision.reason==='executor queue covered'&&!decision.commentId?
    `Gate: ${decision.waiting} worker runs already wait for the executor (limit ${maxWaiting}); skipping the fallback queue scan.`:
   decision.reason==='executor queue covered'?
    `Gate: claim comment ${decision.commentId} is eligible and stays in the queue. ${decision.waiting} worker runs already wait for the executor (limit ${maxWaiting}) and the first to reach the claim takes it; this run does not join them.`:
    'Gate: no eligible signed claim; not queueing for the executor.');
  return;
 }
 const pending=preverifyWaitEnabled(process.env)?preverifyPendingReader({github}):async()=>false;
 // Scans behind a held claim share what earlier scans ruled out.
 const skipCommentIds=new Set(),skipResumableIds=new Set(),missingReportIds=new Set();
 const {selected,fallback,plan,passed,preceded,successor,commentId}=await selectReadyClaim({
  selectFirst:selectQueued,preferVerified,
  // Require the same absence of unresolved registration or settlement
  // work that a deployment handoff requires, including partial saves.
  fresh:(item,until)=>item.claim.policy===problem.policyHash&&clearEvidence({problem,selected:item,allowAuditHold:true,
   readEvidence:file=>{
    if(Date.now()>=until)throw Error('Primary look-behind time limit');
    return readEvidence(file);
   }}),
  verifiedPlan:candidate=>verifiedPrimaryPlan({github,problem,candidate}),
  handoff:selected=>deploymentSuccessor({github,problem,event,selected,env:process.env,readEvidence,
   maxPulls:openQueuePageLimit(github.repository)*PAGE_SIZE}),
  scan:(excludeCommentIds,listPulls=primaryListing,until)=>selectOpenClaim({github,problem,eventName:'schedule',event:{},readEvidence,intake,pollIntake:false,
   excludeCommentIds,trace,...(until===undefined?{listPulls,skipCommentIds,skipResumableIds,missingReportIds}:window.probe(until))}),
  plan:candidate=>selectedBuildPlan({github,problem,selected:candidate,readEvidence,isolatedRejections:preferVerified}),
  pending,
  awaiting:preverifyHoldProbe({github,pending}),
  stale:async candidate=>{
   try{const pr=await github.pr(candidate.claim.pr);return pr?.state!=='open'||pr.head?.sha!==candidate.claim.head;}
   catch{return false;}
  },
 });
 if(successor){
  fs.appendFileSync(process.env.GITHUB_OUTPUT,'handoff=true\ncomment_id=\nneeds_lean=false\nneeds_ratchet=false\n');
  console.log(`Configuration changed. Leaving fresh claim comment ${commentId} in the queue for pending deployment catch-up ${successor}.`);
  return;
 }
 if(preceded)console.log(`Taking the earlier-signed queue head before claim comment ${preceded}.`);
 else if(fallback&&selected&&!passed)console.log('Continuing with the queue after checking the triggering claim.');
 // Bind the primary-only hint to this exact signed envelope, comment and time.
 // The next step independently revalidates the artifact, wallet, head and index.
 const rejection=primaryRejectionDigest({preferVerified,selected,plan});
 fs.appendFileSync(process.env.GITHUB_OUTPUT,`isolated_rejection=${rejection}\ncomment_id=${selected?.commentId||''}\nretry_hash=${selected?.retryHash||''}\nneeds_lean=${plan.needs_lean===false?'false':'true'}\nneeds_ratchet=${plan.needs_ratchet===true?'true':'false'}\n`);
 console.log(selected?`Selected public claim comment ${selected.commentId}.`:'No eligible signed claims in the bounded queue.');
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const recover=process.argv.includes('--gate')?recoverResearchOperation:recoverExecutorOperation;
 recover(main).catch(()=>{
  console.error('Claim selection failed. Verification and execution did not start.');
  process.exitCode=1;
 });
}
