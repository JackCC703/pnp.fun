import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {privateKeyToAccount} from 'viem/accounts';
import {GitHub} from '../src/github.mjs';
import {digest,message} from '../src/security.mjs';
import {
 OPEN_PR_QUEUE_CAP_QUERY,
 OPEN_PR_QUEUE_QUERY,
 OPEN_PR_SUMMARY_QUERY,
 activeMilestoneHashes,
 capTrackScope,
 classifyQueuePrsForCap,
 lazyOpenPullRequests,
 listOpenPrSummaries,
 openTrackScope,
 selectAndDiagnoseOpenClaim,
 selectOpenClaim,
 selectOpenClaimOrQueue,
 withLiveMilestones,
} from '../github/open-select.mjs';
import {readOnlyQueueGitHub} from '../github/open-read-ahead.mjs';
import {prepare,resolvePreverifyCandidate,sweepPreverifyCandidate} from '../github/open-preverify.mjs';

const REPO='MuncleUscles/verified-ethereum';
const CONTRACT='0x10092E065eA4cdbc29Be45Fc832E987b12192899';
const PREDECESSOR='0x20092E065eA4cdbc29Be45Fc832E987b12192899';
const PAGED_PREDECESSOR='0x30092E065eA4cdbc29Be45Fc832E987b12192899';
const POLICY='897e6fc105cd4187dc981d79d70cecb2de2982fd238c380297e7de9861286980';
const PROTO='943d19bb677c98d77d6f5166b78dde75475edea5';
const BASE='a'.repeat(40);
const HEAD='b'.repeat(40);
const NOW_ISO='2026-12-14T18:00:00Z';
const NOW_MS=Date.parse(NOW_ISO);
const MILESTONE_HASH='e'.repeat(64);
const RETIRED_HASH='f'.repeat(64);

const WALLETS=[
 privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'),
 privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'),
 privateKeyToAccount('0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6'),
 privateKeyToAccount('0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a'),
 privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba'),
];

function problemFixture({milestones=[],liveMilestones}={}){
 const policy={version:7,problem:'verified-ethereum',repository:REPO,branch:'research',...(milestones.length?{milestones}:{})};
 const deployment={
  protocolVersion:6,problem:'verified-ethereum',chainId:61999,repository:REPO,branch:'research',
  contract:CONTRACT,origin:'https://pnp.fun',policyHash:POLICY,appId:1,verifierAppId:2,
  predecessor:{address:PREDECESSOR},
  pagedPredecessor:{address:PAGED_PREDECESSOR},
 };
 return {
  policyHash:POLICY,
  policy,
  descriptor:{schemaVersion:5,id:'verified-ethereum',repository:REPO,branch:'research',configBranch:'main',
   protocol:{repository:'MuncleUscles/pnp.fun',commit:PROTO}},
  deployment,
  ...(liveMilestones!==undefined?{liveMilestones}:{}),
 };
}

async function signedClaim({pr,commentId,wallet=WALLETS[0],authorId=1001,createdAt=NOW_ISO,head=HEAD,base=BASE,slug=`claim-${pr}`}){
 const claim={
  version:4,domain:'https://pnp.fun',chainId:61999,problem:'verified-ethereum',repository:REPO,
  pr,head,base,branch:'research',contract:CONTRACT,policy:POLICY,
  submission_path:`research/submissions/${slug}.json`,
  submission_hash:'c'.repeat(64),
  wallet:wallet.address,nonce:'1'.repeat(32),
  expires:Date.parse(createdAt)+300_000,
  protocol_commit:PROTO,
 };
 const signature=await wallet.signMessage({message:message(claim)});
 const claimDigest=digest(claim);
 const body=`Open-Mathematics-Claim: ${claimDigest}\n\`\`\`json\n${JSON.stringify({claim,signature},null,2)}\n\`\`\``;
 const id=`pr-${pr}-${head.slice(0,12)}-${claimDigest.slice(0,12)}`;
 const comment={
  id:commentId,body,created_at:createdAt,updated_at:createdAt,
  issue_url:`https://api.github.com/repos/${REPO}/issues/${pr}`,
  user:{id:authorId,type:'User'},
 };
 return {id,commentId,claim,envelope:{claim,signature},body,createdAt,comment};
}

function prItem({number,authorId=1001,authorLogin=`user-${authorId}`,createdAt=NOW_ISO,head=HEAD,base=BASE,draft=false,mergeable=true,comments=[],files}){
 return {
  id:5000+number,number,state:'open',merged:false,draft,mergeable,
  created_at:createdAt,
  user:{id:authorId,type:'User',login:authorLogin},
  base:{ref:'research',sha:base,repo:{full_name:REPO}},
  head:{sha:head},
  _inlineComments:comments,
  ...(files!==undefined?{_files:files}:{}),
 };
}

function mockGitHub({prs,commentsById=new Map(),artifacts=[],restFallback=false}){
 const prMap=new Map(prs.map(p=>[p.number,p]));
 const calls={pr:[],comments:[],commits:[],artifacts:[],posts:[],files:[],queries:[],graphql:0};
 const github={
  repository:REPO,
  token:'ghs_test',
  calls,
  async branchHead(){return BASE;},
  async pr(number){
   calls.pr.push(number);
   const found=prMap.get(number);
   if(!found)throw Error('GitHub 404');
   return found;
  },
  async commit(sha){
   calls.commits.push(sha);
   return {sha,parents:[{sha:BASE}]};
  },
  async request(path,opts={}){
   if(opts.method==='POST'){
    calls.posts.push({path,body:opts.body});
    return {id:99999};
   }
   const cm=path.match(/^\/issues\/comments\/(\d+)$/);
   if(cm){
    const c=commentsById.get(Number(cm[1]));
    if(!c)throw Error('GitHub 404');
    return c;
   }
   const ic=path.match(/^\/issues\/(\d+)\/comments/);
   if(ic){
    calls.comments.push(Number(ic[1]));
    return prMap.get(Number(ic[1]))?._inlineComments??[];
   }
   const pf=path.match(/^\/pulls\/(\d+)\/files/);
   if(pf){
    const num=Number(pf[1]);
    calls.files.push(num);
    const found=prMap.get(num);
    if(found?._files)return found._files.map(f=>({filename:f.path,status:f.changeType.toLowerCase()}));
    return [{filename:`research/submissions/claim-${num}.json`,status:'added'}];
   }
   if(path.startsWith('/actions/artifacts')){
    calls.artifacts.push(path);
    const nameMatch=path.match(/[?&]name=([^&]+)/);
    const filtered=nameMatch?artifacts.filter(a=>a.name===decodeURIComponent(nameMatch[1])):artifacts;
    return {total_count:filtered.length,artifacts:filtered};
   }
   if(path.startsWith('/git/ref/heads/'))return {object:{type:'commit',sha:BASE}};
   if(path.startsWith('/pulls?'))return prs.map(p=>{const copy={...p};delete copy._inlineComments;delete copy._files;return copy;});
   throw Error(`Unexpected GitHub GET: ${path}`);
  },
  async graphql(query,{cursor,size}){
   if(restFallback)throw Error('GraphQL unavailable');
   calls.graphql++;
   calls.queries.push(query);
   const start=cursor?Number(cursor):0;
   const slice=prs.slice(start,start+size);
   const hasNextPage=start+size<prs.length;
   const nodes=slice.map(p=>({
    ...(query===OPEN_PR_SUMMARY_QUERY||query===OPEN_PR_QUEUE_CAP_QUERY?{
     files:{pageInfo:{hasNextPage:false},nodes:p._files??[{path:`research/submissions/claim-${p.number}.json`,changeType:'ADDED'}]},
    }:{}),
    databaseId:p.id,number:p.number,state:'OPEN',isDraft:p.draft,mergeable:p.mergeable===false?'CONFLICTING':'MERGEABLE',
    createdAt:p.created_at,baseRefName:'research',baseRefOid:BASE,headRefOid:p.head.sha,
    author:{__typename:'User',databaseId:p.user.id,...(query===OPEN_PR_QUEUE_QUERY?{}:{login:p.user.login})},
    ...(query===OPEN_PR_SUMMARY_QUERY?{}:{
     comments:{
      pageInfo:{hasNextPage:false},
      nodes:(p._inlineComments||[]).map(c=>({
       databaseId:c.id,body:c.body,createdAt:c.created_at,updatedAt:c.updated_at,
       author:{__typename:'User',databaseId:c.user.id},
      })),
     },
    }),
   }));
   return {repository:{pullRequests:{pageInfo:{hasNextPage,endCursor:hasNextPage?String(start+size):null},nodes}}};
  },
 };
 return github;
}

test('default off: open-select keeps lazy pagination and open-preverify behaves identically to main',async()=>{
 const problem=problemFixture();
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c2=await signedClaim({pr:2,commentId:9002,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:01:00Z'});
 // 60 PRs: PR #1 and #2 are on page 1 (50 PRs/page), remaining 58 are filler.
 const prs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1001,createdAt:'2026-12-14T10:01:00Z',comments:[c2.comment]}),
  ...Array.from({length:58},(_,i)=>prItem({number:i+3,authorId:1001,createdAt:new Date(Date.parse('2026-12-14T10:02:00Z')+i*1000).toISOString()})),
 ];
 const github=mockGitHub({prs});

 // With OPEN_INTAKE_CAP unset, lazy pagination stops on page 1 (1 GraphQL call) even when PR #1 is excluded and PR #2 is selected.
 const selected=await selectOpenClaim({
  github,problem,eventName:'schedule',env:{},readEvidence:async()=>null,
  intake:{has:async()=>true},excludeCommentIds:[9001],listPulls:lazyOpenPullRequests,
 });
 assert.equal(selected?.commentId,9002);
 assert.equal(github.calls.graphql,1,'lazy pagination stays lazy when cap is off');

 // Preverify sweep also selects PR #2 with cap off.
 const swept=await sweepPreverifyCandidate({
  github,problem,entries:[{id:c1.id,contract:CONTRACT,chainId:61999,repository:REPO,status:'credited'}],
  env:{},readEvidence:async()=>null,intake:{has:async()=>true},
  pending:async()=>false,state:async()=>({verified:new Set(),attempted:new Set(),retryable:new Set(),older:new Set()}),
 });
 assert.equal(swept?.candidate?.commentId,9002);
});

test('OPEN_INTAKE_CAP=enforce: Tier 1 registered claims are never held',async()=>{
 const problem=problemFixture();
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c2=await signedClaim({pr:2,commentId:9002,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:01:00Z'});
 const prs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1001,createdAt:'2026-12-14T10:01:00Z',comments:[c2.comment]}),
 ];
 const github=mockGitHub({prs,commentsById:new Map([[9001,c1.comment],[9002,c2.comment]])});

 // PR #1 is Tier 1 (registered/submitted); author also has 3 recent penalty failures (locked out).
 const indexEntries=[
  {id:c1.id,contract:CONTRACT,chainId:61999,repository:REPO,pr:1,head:HEAD,wallet:WALLETS[0].address,githubAuthorId:1001,
   status:'submitted',needsResume:true,commentId:9001,updatedAt:'2026-12-14T17:00:00Z'},
  {id:'pr-90-aaaaaaaaaaaa-111111111111',contract:CONTRACT,chainId:61999,repository:REPO,githubAuthorId:1001,wallet:WALLETS[0].address,
   status:'rejected',failureKind:'jury-rejection',decidedAt:'2026-12-14T17:10:00Z'},
  {id:'pr-91-aaaaaaaaaaaa-222222222222',contract:CONTRACT,chainId:61999,repository:REPO,githubAuthorId:1001,wallet:WALLETS[0].address,
   status:'rejected',failureKind:'jury-rejection',decidedAt:'2026-12-14T17:20:00Z'},
  {id:'pr-92-aaaaaaaaaaaa-333333333333',contract:CONTRACT,chainId:61999,repository:REPO,githubAuthorId:1001,wallet:WALLETS[0].address,
   status:'rejected',failureKind:'jury-rejection',decidedAt:'2026-12-14T17:30:00Z'},
 ];
 const savedReport={
  id:c1.id,commentId:9001,commentCreatedAt:c1.createdAt,contract:CONTRACT,chainId:61999,repository:REPO,
  pr:1,head:HEAD,base:BASE,claim:c1.envelope,status:'submitted',
  transactions:{register:{hash:'0x'+'1'.repeat(64)}},
 };
 const readEvidence=async file=>{
  if(file==='index.json')return {entries:indexEntries};
  if(file===`reports/${c1.id}.json`)return savedReport;
  return null;
 };

 const selected=await selectOpenClaim({
  github,problem,eventName:'schedule',
  env:{OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'},
  now:()=>NOW_MS,readEvidence,intake:{has:async()=>true},
 });
 assert.equal(selected?.commentId,9001,'Tier 1 registered claim is resumed even under cap + failure lockout');

 // Meanwhile PR #2 (Tier 2) of the same author is held even on explicit issue_comment.
 const intakeChecks=[];
 const held=await selectOpenClaim({
  github,problem,eventName:'issue_comment',
  event:{action:'created',issue:{number:2,pull_request:{}},comment:c2.comment},
  env:{OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'},
  now:()=>NOW_MS,readEvidence,intake:{has:async item=>{intakeChecks.push(item.commentId);return true;}},
  log:{log(){},warn(){}},
 });
 assert.equal(held,null,'Tier 2 claim is held when author has Tier 1 filling cap / locked out');
 assert.deepEqual(intakeChecks,[],'held issue_comment claim never calls intake.has');
});

test('OPEN_INTAKE_CAP=enforce: Tier 2 served oldest-first up to cap without deadlock, and held PRs incur zero REST/Studio calls',async()=>{
 const problem=problemFixture();
 // Author 1001 (0 credits -> cap 1) has 3 open signed PRs: #10, #11, #12.
 // Author 1002 (0 credits -> cap 1) has 1 open signed PR: #13.
 const c10=await signedClaim({pr:10,commentId:9010,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c11=await signedClaim({pr:11,commentId:9011,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:01:00Z'});
 const c12=await signedClaim({pr:12,commentId:9012,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:02:00Z'});
 const c13=await signedClaim({pr:13,commentId:9013,wallet:WALLETS[1],authorId:1002,createdAt:'2026-12-14T10:03:00Z'});
 const prs=[
  prItem({number:10,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c10.comment]}),
  prItem({number:11,authorId:1001,createdAt:'2026-12-14T10:01:00Z',comments:[c11.comment]}),
  prItem({number:12,authorId:1001,createdAt:'2026-12-14T10:02:00Z',comments:[c12.comment]}),
  prItem({number:13,authorId:1002,createdAt:'2026-12-14T10:03:00Z',comments:[c13.comment]}),
 ];
 const env={OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_UNCREDITED_POOL:'100'};

 // 1. First scan picks oldest eligible PR #10 (no over-cap deadlock).
 const gh1=mockGitHub({prs});
 const first=await selectOpenClaim({
  github:gh1,problem,eventName:'schedule',env,now:()=>NOW_MS,
  readEvidence:async()=>null,intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.equal(first?.commentId,9010);

 // 2. With PR #10 excluded (e.g. already started in pipeline), PR #11 and #12 are held (zero /pulls/N or intake.has) and PR #13 is selected!
 const gh2=mockGitHub({prs});
 const intakeSeen=[];
 const second=await selectOpenClaim({
  github:gh2,problem,eventName:'schedule',env,now:()=>NOW_MS,
  excludeCommentIds:[9010],
  readEvidence:async()=>null,
  intake:{has:async item=>{intakeSeen.push(item.claim.pr);return true;}},
  log:{log(){},warn(){}},
 });
 assert.equal(second?.commentId,9013);
 assert.deepEqual(gh2.calls.pr,[13],'held PRs #11 and #12 never fetched via REST /pulls/N');
 assert.deepEqual(gh2.calls.comments,[],'zero REST /comments calls');
 assert.deepEqual(intakeSeen,[13],'held PRs #11 and #12 never called intake.has');

 // 3. In open-preverify sweep: if PR #10 is already verified, PR #11 and #12 are held BEFORE sweepWindow & intake.has, so PR #13 is taken directly.
 const gh3=mockGitHub({prs});
 const sweepIntake=[];
 const swept=await sweepPreverifyCandidate({
  github:gh3,problem,entries:[],env,now:()=>NOW_MS,
  readEvidence:async()=>null,
  intake:{has:async item=>{sweepIntake.push(item.claim.pr);return true;}},
  pending:async()=>false,
  state:async()=>({verified:new Set([c10.id]),attempted:new Set(),retryable:new Set(),older:new Set()}),
  log:{log(){},warn(){}},
 });
 assert.equal(swept?.candidate?.commentId,9013);
 assert.deepEqual(sweepIntake,[13],'held PRs #11 and #12 never reached intake.has in preverify sweep');
 assert.deepEqual(gh3.calls.pr,[13],'held PRs #11 and #12 never fetched via REST /pulls/N in preverify sweep');
 assert.deepEqual(gh3.calls.commits,[HEAD],'only selected PR #13 checked parent commit');
});

test('OPEN_INTAKE_CAP=enforce: uncredited pool drains oldest N slots without deadlocking, and pagedPredecessor credit exits pool',async()=>{
 const problem=problemFixture();
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c2=await signedClaim({pr:2,commentId:9002,wallet:WALLETS[1],authorId:1002,createdAt:'2026-12-14T10:01:00Z'});
 const c3=await signedClaim({pr:3,commentId:9003,wallet:WALLETS[2],authorId:1003,createdAt:'2026-12-14T10:02:00Z'});
 const c4=await signedClaim({pr:4,commentId:9004,wallet:WALLETS[3],authorId:1004,createdAt:'2026-12-14T10:03:00Z'});
 const c5=await signedClaim({pr:5,commentId:9005,wallet:WALLETS[4],authorId:1005,createdAt:'2026-12-14T10:04:00Z'});
 const prs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1002,createdAt:'2026-12-14T10:01:00Z',comments:[c2.comment]}),
  prItem({number:3,authorId:1003,createdAt:'2026-12-14T10:02:00Z',comments:[c3.comment]}),
  prItem({number:4,authorId:1004,createdAt:'2026-12-14T10:03:00Z',comments:[c4.comment]}),
  prItem({number:5,authorId:1005,createdAt:'2026-12-14T10:04:00Z',comments:[c5.comment]}),
 ];
 // Author 1005 / WALLETS[4] has 1 credited result on pagedPredecessor -> NOT in uncredited pool!
 const pagedCredited={
  id:'pr-77-aaaaaaaaaaaa-999999999999',contract:PAGED_PREDECESSOR,chainId:61999,repository:REPO,
  githubAuthorId:1005,wallet:WALLETS[4].address,status:'credited',decidedAt:'2026-12-10T00:00:00Z',
 };
 assert.equal(openTrackScope(problem.deployment)(pagedCredited),false,'A2/C1: openTrackScope stays identical to main (excludes pagedPredecessor)');
 assert.equal(capTrackScope(problem.deployment)(pagedCredited),true,'A2/C1: capTrackScope includes pagedPredecessor for cap accounting');

 const env={OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_UNCREDITED_POOL:'2'};
 const readEvidence=async file=>file==='index.json'?{entries:[pagedCredited]}:null;

 // Pool limit is 2, 4 uncredited PRs are open (#1..#4): #1 and #2 are eligible (no deadlock!).
 const gh1=mockGitHub({prs});
 const pick1=await selectOpenClaim({github:gh1,problem,eventName:'schedule',env,now:()=>NOW_MS,readEvidence,intake:{has:async()=>true},log:{log(){},warn(){}}});
 assert.equal(pick1?.commentId,9001);

 // Exclude #1 -> #2 is still in the oldest 2 pool slots.
 const gh2=mockGitHub({prs});
 const pick2=await selectOpenClaim({github:gh2,problem,eventName:'schedule',env,now:()=>NOW_MS,excludeCommentIds:[9001],readEvidence,intake:{has:async()=>true},log:{log(){},warn(){}}});
 assert.equal(pick2?.commentId,9002);

 // Exclude #1 and #2 -> #3 and #4 are held by uncredited-pool, so credited author 1005's PR #5 is selected!
 const gh3=mockGitHub({prs});
 const intakeSeen=[];
 const pick3=await selectOpenClaim({
  github:gh3,problem,eventName:'schedule',env,now:()=>NOW_MS,
  excludeCommentIds:[9001,9002],readEvidence,
  intake:{has:async item=>{intakeSeen.push(item.claim.pr);return true;}},
  log:{log(){},warn(){}},
 });
 assert.equal(pick3?.commentId,9005);
 assert.deepEqual(intakeSeen,[5],'pool-held PRs #3 and #4 never called intake.has');
});

test('post-verification active-milestone exemption works ONLY in open-select (respecting OPEN_INTAKE_SINCE) and NEVER in open-preverify',async()=>{
 const problem=problemFixture({
  milestones:[
   {id:'active-ms',title:'Active milestone theorem',statement_hash:MILESTONE_HASH,bonus_points:1000,reserve_bps:2000},
   {id:'retired-ms',title:'Retired milestone theorem',statement_hash:RETIRED_HASH,bonus_points:1000,reserve_bps:2000,
    retired:{reason:'Superseded by corrected theorem statement in policy v7'}},
  ],
  liveMilestones:[
   {id:'active-ms',statement_hash:MILESTONE_HASH,retired:false,claimed:false},
   {id:'retired-ms',statement_hash:RETIRED_HASH,retired:true,claimed:false},
  ],
 });
 // Author 1001 (cap 1) has PR #1 (oldest, takes the 1 slot), PR #2 (active milestone), PR #3 (retired milestone).
 // Author 1002 (cap 1) has eligible PR #4 so work-conserving release does not mask non-exempt holds.
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c2=await signedClaim({pr:2,commentId:9002,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:01:00Z'});
 const c3=await signedClaim({pr:3,commentId:9003,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:02:00Z'});
 const c4=await signedClaim({pr:4,commentId:9004,wallet:WALLETS[1],authorId:1002,createdAt:'2026-12-14T10:03:00Z'});
 const prs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1001,createdAt:'2026-12-14T10:01:00Z',comments:[c2.comment]}),
  prItem({number:3,authorId:1001,createdAt:'2026-12-14T10:02:00Z',comments:[c3.comment]}),
  prItem({number:4,authorId:1002,createdAt:'2026-12-14T10:03:00Z',comments:[c4.comment]}),
 ];
 const env={OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_SINCE:'2026-12-14T15:00:00Z'};

 // Case A: PR #2 has a POST-since verified preverify artifact matching active MILESTONE_HASH -> EXEMPT in open-select (beats PR #4)!
 const ghA=mockGitHub({prs});
 const selectedA=await selectOpenClaim({
  github:ghA,problem,eventName:'schedule',env,now:()=>NOW_MS,
  excludeCommentIds:[9001],readEvidence:async()=>null,intake:{has:async()=>true},
  listArtifactState:async()=>({verified:new Set([c2.id,c3.id]),attempted:new Set(),retryable:new Set(),older:new Set()}),
  fetchPreverify:async({candidate})=>{
   if(candidate.id===c2.id)return {ok:true,attestation:{evidence:{statement_hash:MILESTONE_HASH}}};
   if(candidate.id===c3.id)return {ok:true,attestation:{evidence:{statement_hash:RETIRED_HASH}}};
   return null;
  },
  log:{log(){},warn(){}},
 });
 assert.equal(selectedA?.commentId,9002,'active milestone post-since pass is exempt in open-select');

 // Case B: PR #2's pass is in `older` (pre-OPEN_INTAKE_SINCE) and PR #3 matches only a RETIRED milestone -> neither exempt, so eligible PR #4 is chosen!
 const ghB=mockGitHub({prs});
 const selectedB=await selectOpenClaim({
  github:ghB,problem,eventName:'schedule',env,now:()=>NOW_MS,
  excludeCommentIds:[9001],readEvidence:async()=>null,intake:{has:async()=>true},
  listArtifactState:async()=>({verified:new Set([c3.id]),attempted:new Set(),retryable:new Set(),older:new Set([c2.id])}),
  fetchPreverify:async({candidate})=>{
   if(candidate.id===c3.id)return {ok:true,attestation:{evidence:{statement_hash:RETIRED_HASH}}};
   return null;
  },
  log:{log(){},warn(){}},
 });
 assert.equal(selectedB?.commentId,9004,'older (pre-OPEN_INTAKE_SINCE) pass and retired milestone are NOT exempt');

 // Case C: open-preverify NEVER exempts held PR #2 even when active milestones exist!
 const preverifyPrs=prs.slice(0,3);
 const ghC=mockGitHub({prs:preverifyPrs,commentsById:new Map([[9002,c2.comment]])});
 const sweepIntake=[];
 const swept=await sweepPreverifyCandidate({
  github:ghC,problem,entries:[],env,now:()=>NOW_MS,
  readEvidence:async()=>null,
  intake:{has:async item=>{sweepIntake.push(item.claim.pr);return true;}},
  pending:async()=>false,
  state:async()=>({verified:new Set([c1.id]),attempted:new Set(),retryable:new Set(),older:new Set()}),
  log:{log(){},warn(){}},
 });
 assert.equal(swept,null,'open-preverify sweep has ZERO milestone exemptions');
 assert.deepEqual(sweepIntake,[],'held PRs never called intake.has in open-preverify');

 const directPreverify=await resolvePreverifyCandidate({
  github:ghC,problem,env,eventName:'issue_comment',
  event:{action:'created',issue:{number:2,pull_request:{}},comment:c2.comment},
  readEvidence:async()=>null,
  intake:{has:async item=>{sweepIntake.push(item.claim.pr);return true;}},
 });
 assert.equal(directPreverify,null,'open-preverify issue_comment holds PR #2 with zero exemptions');
 assert.deepEqual(sweepIntake,[],'held issue_comment in open-preverify never called intake.has');
});

test('OPEN_INTAKE_CAP=report logs without holding in both open-select and open-preverify',async()=>{
 const problem=problemFixture();
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c2=await signedClaim({pr:2,commentId:9002,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:01:00Z'});
 const prs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1001,createdAt:'2026-12-14T10:01:00Z',comments:[c2.comment]}),
 ];
 const env={OPEN_INTAKE_CAP:'report'};

 const selectLogs=[];
 const gh1=mockGitHub({prs});
 const selected=await selectOpenClaim({
  github:gh1,problem,eventName:'schedule',env,now:()=>NOW_MS,
  excludeCommentIds:[9001],readEvidence:async()=>null,intake:{has:async()=>true},
  log:{log:line=>selectLogs.push(line),warn(){}},
 });
 assert.equal(selected?.commentId,9002,'report mode does not hold PR #2');
 assert.ok(selectLogs.some(l=>/report only.*PR #2/i.test(l)),'report mode logs held PR #2');

 const sweepLogs=[];
 const gh2=mockGitHub({prs});
 const swept=await sweepPreverifyCandidate({
  github:gh2,problem,entries:[],env,now:()=>NOW_MS,
  readEvidence:async()=>null,intake:{has:async()=>true},
  pending:async()=>false,
  state:async()=>({verified:new Set([c1.id]),attempted:new Set(),retryable:new Set(),older:new Set()}),
  log:{log:line=>sweepLogs.push(line),warn(){}},
 });
 assert.equal(swept?.candidate?.commentId,9002,'report mode does not hold PR #2 in preverify sweep');
 assert.ok(sweepLogs.some(l=>/report only.*PR #2/i.test(l)),'report mode logs held PR #2 in preverify sweep');
});

test('listOpenPrSummaries uses OPEN_PR_SUMMARY_QUERY and readOnlyQueueGitHub allows it',async()=>{
 const prs=[
  prItem({number:1,authorId:1001,authorLogin:'alice',createdAt:'2026-12-14T10:00:00Z'}),
  prItem({number:2,authorId:1002,authorLogin:'bob',createdAt:'2026-12-14T10:01:00Z',draft:true}),
 ];
 const gh=mockGitHub({prs});
 const ro=readOnlyQueueGitHub(gh);
 const {prs:summaries,truncated}=await listOpenPrSummaries(ro,{
  owner:'MuncleUscles',repo:'verified-ethereum',baseRefName:'research',maxPrs:10,
 });
 assert.equal(truncated,false);
 assert.equal(gh.calls.graphql,1);
 assert.deepEqual(summaries,[
  {number:1,id:5001,isSubmission:true,createdAt:'2026-12-14T10:00:00Z',headSha:HEAD,authorId:1001,authorLogin:'alice',isDraft:false},
  {number:2,id:5002,isSubmission:true,createdAt:'2026-12-14T10:01:00Z',headSha:HEAD,authorId:1002,authorLogin:'bob',isDraft:true},
 ]);
 assert.doesNotMatch(OPEN_PR_SUMMARY_QUERY,/\bcomments\b/,'summary query omits comments');
});

test('MUST-FIX #8: OPEN_PR_QUEUE_CAP_QUERY is used only when capFiles is true and allowlisted in readOnlyQueueGitHub',async()=>{
 const prs=[prItem({number:1,authorId:1001,authorLogin:'alice',createdAt:'2026-12-14T10:00:00Z'})];
 const ghOff=mockGitHub({prs});
 const roOff=readOnlyQueueGitHub(ghOff);
 await selectOpenClaim({
  github:roOff,problem:problemFixture(),eventName:'schedule',env:{},readEvidence:async()=>null,
  intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.deepEqual(ghOff.calls.queries,[OPEN_PR_QUEUE_QUERY]);

 const ghOn=mockGitHub({prs});
 const roOn=readOnlyQueueGitHub(ghOn);
 await selectOpenClaim({
  github:roOn,problem:problemFixture(),eventName:'schedule',env:{OPEN_INTAKE_CAP:'enforce'},readEvidence:async()=>null,
  intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.deepEqual(ghOn.calls.queries,[OPEN_PR_QUEUE_CAP_QUERY]);
});

test('MUST-FIX #1 & #2: explicit wallet overrides older inline wallet, missing PR checks isResearchSubmissionPr, and REST fallback still enforces cap',async()=>{
 const problem=problemFixture();
 // Author 1001 has 10 credits with WALLETS[0], while WALLETS[1] has 0 credits and 3 penalty failures (locked out).
 const c1Old=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c1New=await signedClaim({pr:1,commentId:9002,wallet:WALLETS[1],authorId:1001,createdAt:'2026-12-14T10:05:00Z'});
 const prs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1Old.comment]}),
 ];
 const indexEntries=[
  {id:'pr-80-aaaaaaaaaaaa-000000000001',contract:CONTRACT,chainId:61999,repository:REPO,githubAuthorId:1001,wallet:WALLETS[0].address,status:'credited',decidedAt:'2026-12-10T00:00:00Z'},
  {id:'pr-81-aaaaaaaaaaaa-000000000002',contract:CONTRACT,chainId:61999,repository:REPO,githubAuthorId:2002,wallet:WALLETS[1].address,status:'rejected',failureKind:'jury-rejection',decidedAt:'2026-12-14T17:10:00Z'},
  {id:'pr-82-aaaaaaaaaaaa-000000000003',contract:CONTRACT,chainId:61999,repository:REPO,githubAuthorId:2002,wallet:WALLETS[1].address,status:'rejected',failureKind:'jury-rejection',decidedAt:'2026-12-14T17:20:00Z'},
  {id:'pr-83-aaaaaaaaaaaa-000000000004',contract:CONTRACT,chainId:61999,repository:REPO,githubAuthorId:2002,wallet:WALLETS[1].address,status:'rejected',failureKind:'jury-rejection',decidedAt:'2026-12-14T17:30:00Z'},
 ];
 const readEvidence=async file=>file==='index.json'?{entries:indexEntries}:null;
 const env={OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'};

 // MUST-FIX #2: Triggering comment 9002 uses locked-out WALLETS[1], even though inline comment 9001 used credited WALLETS[0].
 const gh=mockGitHub({prs,commentsById:new Map([[9002,c1New.comment]])});
 const held=await selectOpenClaim({
  github:gh,problem,eventName:'issue_comment',
  event:{action:'created',issue:{number:1,pull_request:{}},comment:c1New.comment},
  env,now:()=>NOW_MS,readEvidence,intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.equal(held,null,'triggering comment with locked-out wallet is NOT masked by older inline wallet');

 const heldPreverify=await resolvePreverifyCandidate({
  github:gh,problem,env,eventName:'issue_comment',
  event:{action:'created',issue:{number:1,pull_request:{}},comment:c1New.comment},
  readEvidence,intake:{has:async()=>true},sweep:{now:()=>NOW_MS},
 });
 assert.equal(heldPreverify,null,'resolvePreverifyCandidate re-classifies when triggering wallet differs from inline wallet');

 // MUST-FIX #1: REST fallback (isSubmission === undefined) does NOT silently disable cap holding on schedule scan
 const c2=await signedClaim({pr:2,commentId:9010,wallet:WALLETS[2],authorId:3003,createdAt:'2026-12-14T10:00:00Z'});
 const c3=await signedClaim({pr:3,commentId:9011,wallet:WALLETS[2],authorId:3003,createdAt:'2026-12-14T10:01:00Z'});
 const c4=await signedClaim({pr:4,commentId:9012,wallet:WALLETS[3],authorId:4004,createdAt:'2026-12-14T10:02:00Z'});
 const restPrs=[
  prItem({number:2,authorId:3003,createdAt:'2026-12-14T10:00:00Z',comments:[c2.comment]}),
  prItem({number:3,authorId:3003,createdAt:'2026-12-14T10:01:00Z',comments:[c3.comment]}),
  prItem({number:4,authorId:4004,createdAt:'2026-12-14T10:02:00Z',comments:[c4.comment]}),
 ];
 const ghRest=mockGitHub({prs:restPrs,commentsById:new Map([[9011,c3.comment]]),restFallback:true});
 const selectedRest=await selectOpenClaim({
  github:ghRest,problem,eventName:'schedule',excludeCommentIds:[9010],
  env:{OPEN_INTAKE_CAP:'enforce'},now:()=>NOW_MS,readEvidence:async()=>null,
  intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.equal(selectedRest?.commentId,9012,'REST fallback still holds over-cap PR #3 and selects eligible PR #4');

 // MUST-FIX #1: missing PR from listing checks isResearchSubmissionPr (holds submission, skips maintenance)
 const ghMissing=mockGitHub({prs:[restPrs[0]],commentsById:new Map([[9011,c3.comment]])});
 ghMissing.pr=async n=>n===3?restPrs[1]:restPrs[0];
 const heldMissing=await selectOpenClaim({
  github:ghMissing,problem,eventName:'issue_comment',
  event:{action:'created',issue:{number:3,pull_request:{}},comment:c3.comment},
  env:{OPEN_INTAKE_CAP:'enforce'},now:()=>NOW_MS,readEvidence:async()=>null,
  intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.equal(heldMissing,null,'missing submission PR #3 is checked via isResearchSubmissionPr and held');
 assert.ok(ghMissing.calls.files.includes(3),'isResearchSubmissionPr called for missing PR #3');
});

test('MUST-FIX #4 & NTH #1: already-claimed milestone (intake index or liveMilestones) and unmergeable/stale-head PRs are NOT exempt',async()=>{
 const problem=problemFixture({
  milestones:[
   {id:'ms-1',title:'Milestone one theorem',statement_hash:MILESTONE_HASH,bonus_points:1000,reserve_bps:2000},
  ],
  liveMilestones:[
   {id:'ms-1',statement_hash:MILESTONE_HASH,retired:false,claimed:false},
  ],
 });
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c2=await signedClaim({pr:2,commentId:9002,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:01:00Z'});
 const c3=await signedClaim({pr:3,commentId:9003,wallet:WALLETS[1],authorId:1002,createdAt:'2026-12-14T10:02:00Z'});
 const prs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1001,createdAt:'2026-12-14T10:01:00Z',comments:[c2.comment]}),
  prItem({number:3,authorId:1002,createdAt:'2026-12-14T10:02:00Z',comments:[c3.comment]}),
 ];
 const env={OPEN_INTAKE_CAP:'enforce'};
 const intakeFile=`intake/${CONTRACT.toLowerCase()}.json`;

 // Case 1: MILESTONE_HASH is already credited in intake/<contract>.json -> NOT exempt (eligible PR #3 selected)!
 const selectedClaimed=await selectOpenClaim({
  github:mockGitHub({prs}),problem,eventName:'schedule',env,now:()=>NOW_MS,
  excludeCommentIds:[9001],
  readEvidence:async file=>file===intakeFile?{version:1,records:[{id:'pr-99-aaaaaaaaaaaa-bbbbbbbbbbbb',statement_hash:MILESTONE_HASH,declarations:[]}]}:null,
  intake:{has:async()=>true},
  listArtifactState:async()=>({verified:new Set([c2.id]),attempted:new Set(),retryable:new Set(),older:new Set()}),
  fetchPreverify:async()=>({ok:true,attestation:{evidence:{statement_hash:MILESTONE_HASH}}}),
  log:{log(){},warn(){}},
 });
 assert.equal(selectedClaimed?.commentId,9003,'milestone already credited in intake/<contract>.json is NOT exempt');

 // Case 2: MILESTONE_HASH is marked claimed in problem.liveMilestones -> NOT exempt (eligible PR #3 selected)!
 const selectedLiveClaimed=await selectOpenClaim({
  github:mockGitHub({prs}),
  problem:{...problem,liveMilestones:[{id:'ms-1',statement_hash:MILESTONE_HASH,claimed:true,claimed_by:'pr-99-aaaaaaaaaaaa-bbbbbbbbbbbb'}]},
  eventName:'schedule',env,now:()=>NOW_MS,
  excludeCommentIds:[9001],readEvidence:async()=>null,intake:{has:async()=>true},
  listArtifactState:async()=>({verified:new Set([c2.id]),attempted:new Set(),retryable:new Set(),older:new Set()}),
  fetchPreverify:async()=>({ok:true,attestation:{evidence:{statement_hash:MILESTONE_HASH}}}),
  log:{log(){},warn(){}},
 });
 assert.equal(selectedLiveClaimed?.commentId,9003,'milestone marked claimed in liveMilestones is NOT exempt');

 // Case 3 (NTH #1): conflicting PR (mergeable: false) or stale head does NOT call fetchPreverify
 let fetchCalls=0;
 const conflictingPrs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1001,createdAt:'2026-12-14T10:01:00Z',mergeable:false,comments:[c2.comment]}),
 ];
 await selectOpenClaim({
  github:mockGitHub({prs:conflictingPrs}),problem,eventName:'schedule',env,now:()=>NOW_MS,
  excludeCommentIds:[9001],readEvidence:async()=>null,intake:{has:async()=>true},
  listArtifactState:async()=>({verified:new Set([c2.id]),attempted:new Set(),retryable:new Set(),older:new Set()}),
  fetchPreverify:async()=>{fetchCalls++;return {ok:true,attestation:{evidence:{statement_hash:MILESTONE_HASH}}};},
  log:{log(){},warn(){}},
 });
 assert.equal(fetchCalls,0,'conflicting PR skips isMilestoneExempt / fetchPreverify');
});

test('MUST-FIX #7: selectAndDiagnoseOpenClaim suppresses diagnostic comment when held by cap, and selectOpenClaimOrQueue shares PR listing',async()=>{
 const problem=problemFixture();
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c2=await signedClaim({pr:2,commentId:9002,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:01:00Z'});
 const prs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1001,createdAt:'2026-12-14T10:01:00Z',comments:[c2.comment]}),
 ];
 const env={OPEN_INTAKE_CAP:'enforce'};
 const gh1=mockGitHub({prs,commentsById:new Map([[9002,c2.comment]])});
 const intakeCalls=[];
 const sel=await selectAndDiagnoseOpenClaim({
  github:gh1,problem,eventName:'issue_comment',
  event:{action:'created',issue:{number:2,pull_request:{}},comment:c2.comment},
  readEvidence:async()=>null,
  intake:{has:async item=>{intakeCalls.push(item.commentId);return false;}},
  primaryScan:{env,now:()=>NOW_MS,log:{log(){},warn(){}}},
 });
 assert.equal(sel,null);
 assert.deepEqual(intakeCalls,[],'cap-held issue_comment never calls intake.has even during diagnosis');
 assert.deepEqual(gh1.calls.posts,[],'cap-held issue_comment posts NO misleading diagnostic hint');

 // selectOpenClaimOrQueue shares the PR listing between classifyForByComment and fallback queue()
 const gh2=mockGitHub({prs,commentsById:new Map([[9002,c2.comment]])});
 const queued=await selectOpenClaimOrQueue({
  github:gh2,problem,eventName:'issue_comment',
  event:{action:'created',issue:{number:2,pull_request:{}},comment:c2.comment},
  readEvidence:async()=>null,
  intake:{has:async()=>true},
  primaryScan:{env,now:()=>NOW_MS,log:{log(){},warn(){}}},
 });
 assert.equal(queued.fallback,true);
 assert.equal(queued.selected?.commentId,9001,'fallback selects eligible PR #1');
 assert.equal(gh2.calls.graphql,1,'GraphQL listing is fetched ONCE and shared between classifyForByComment and fallback queue()');
});

test('A1 + C2: unfunded Tier-2 PR never consumes a slot or stalls selection with pool=1',async()=>{
 const problem=problemFixture();
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c2=await signedClaim({pr:2,commentId:9002,wallet:WALLETS[1],authorId:1002,createdAt:'2026-12-14T10:01:00Z'});
 const prs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1002,createdAt:'2026-12-14T10:01:00Z',comments:[c2.comment]}),
 ];
 const env={OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_UNCREDITED_POOL:'1'};
 // PR #1 is unfunded (intake.has returns false); PR #2 is funded -> PR #2 MUST be selected!
 const selected=await selectOpenClaim({
  github:mockGitHub({prs}),problem,eventName:'schedule',env,now:()=>NOW_MS,
  readEvidence:async()=>null,
  intake:{has:async item=>item.claim.pr===2},
  log:{log(){},warn(){}},
 });
 assert.equal(selected?.commentId,9002,'funded PR #2 is selected when older PR #1 is unfunded under pool=1');
});

test('Brief Addition #9: work-conserving release selects cap/pool-held claims best-record-first, and NEVER releases failure-lockout',async()=>{
 const problem=problemFixture();
 // Author 1001: 0 credits (cap 1), 1 Tier-1 active -> PR #1 held by account-cap.
 // Author 1002: 5 credits in 14d (cap 7), 7 Tier-1 active -> PR #2 held by account-cap (higher cap & credited14d!).
 // Author 1003: 0 credits + 3 recent penalty failures -> PR #3 held by failure-lockout (NEVER work-conserving!).
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c2=await signedClaim({pr:2,commentId:9002,wallet:WALLETS[1],authorId:1002,createdAt:'2026-12-14T10:05:00Z'});
 const c3=await signedClaim({pr:3,commentId:9003,wallet:WALLETS[2],authorId:1003,createdAt:'2026-12-14T09:00:00Z'});
 const indexEntries=[
  // Author 1001 fills cap 1 with an off-listing Tier-1 entry
  {id:'pr-50-aaaaaaaaaaaa-111111111111',contract:CONTRACT,chainId:61999,repository:REPO,pr:50,head:'c'.repeat(40),
   githubAuthorId:1001,wallet:WALLETS[0].address,status:'submitted',updatedAt:'2026-12-14T17:00:00Z'},
  // Author 1002 has 5 recent credits (cap 7) and 7 off-listing Tier-1 entries
  ...Array.from({length:5},(_,i)=>({
   id:`pr-6${i}-aaaaaaaaaaaa-22222222222${i}`,contract:CONTRACT,chainId:61999,repository:REPO,
   githubAuthorId:1002,wallet:WALLETS[1].address,status:'credited',decidedAt:`2026-12-12T10:0${i}:00Z`,
  })),
  ...Array.from({length:7},(_,i)=>({
   id:`pr-7${i}-aaaaaaaaaaaa-33333333333${i}`,contract:CONTRACT,chainId:61999,repository:REPO,pr:70+i,head:'d'.repeat(40),
   githubAuthorId:1002,wallet:WALLETS[1].address,status:'submitted',updatedAt:'2026-12-14T17:00:00Z',
  })),
  // Author 1003 has 3 recent penalty failures -> locked out!
  ...Array.from({length:3},(_,i)=>({
   id:`pr-8${i}-aaaaaaaaaaaa-44444444444${i}`,contract:CONTRACT,chainId:61999,repository:REPO,
   githubAuthorId:1003,wallet:WALLETS[2].address,status:'rejected',failureKind:'jury-rejection',decidedAt:`2026-12-14T17:1${i}:00Z`,
  })),
 ];
 const env={OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'};
 const readEvidence=async file=>file==='index.json'?{entries:indexEntries}:null;

 // 1. With PR #1 (cap 1, older), PR #2 (cap 7, newer), and PR #3 (locked out):
 // Work-conserving release MUST pick PR #2 (best record: cap 7 > cap 1) and skip PR #3!
 const prs=[
  prItem({number:3,authorId:1003,createdAt:'2026-12-14T09:00:00Z',comments:[c3.comment]}),
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1002,createdAt:'2026-12-14T10:05:00Z',comments:[c2.comment]}),
 ];
 const selected=await selectOpenClaim({
  github:mockGitHub({prs}),problem,eventName:'schedule',env,now:()=>NOW_MS,
  readEvidence,intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.equal(selected?.commentId,9002,'work-conserving release prefers higher cap / credited14d PR #2 over older cap-1 PR #1');

 // 2. With ONLY locked-out PR #3 open: work-conserving release NEVER releases failure-lockout!
 const lockedOnly=await selectOpenClaim({
  github:mockGitHub({prs:[prs[0]]}),problem,eventName:'schedule',env,now:()=>NOW_MS,
  readEvidence,intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.equal(lockedOnly,null,'work-conserving release NEVER releases failure-lockout');
});

test('C3 + C5 + C6 + C7 + C8: exact candidate binding, wallet reservations in REST, saved worker journal, claimId-bound Tier 1, and off-listing Tier 1',async()=>{
 const problem=problemFixture();
 // C3: One PR with two current-head comments: older comment 9001 uses eligible WALLETS[0], newer comment 9002 uses locked-out WALLETS[1].
 const c1Eligible=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c1Locked=await signedClaim({pr:1,commentId:9002,wallet:WALLETS[1],authorId:1001,createdAt:'2026-12-14T10:05:00Z'});
 const lockedWalletEntries=Array.from({length:3},(_,i)=>({
  id:`pr-9${i}-aaaaaaaaaaaa-55555555555${i}`,contract:CONTRACT,chainId:61999,repository:REPO,
  githubAuthorId:2002,wallet:WALLETS[1].address,status:'rejected',failureKind:'jury-rejection',decidedAt:`2026-12-14T17:1${i}:00Z`,
 }));
 const env={OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'};
 const c3Prs=[prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1Eligible.comment,c1Locked.comment]})];
 const selectedC3=await selectOpenClaim({
  github:mockGitHub({prs:c3Prs}),problem,eventName:'schedule',env,now:()=>NOW_MS,
  readEvidence:async file=>file==='index.json'?{entries:lockedWalletEntries}:null,
  intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.equal(selectedC3?.commentId,9001,'C3: eligible older comment 9001 is NOT held by newer locked-out wallet comment 9002 on same PR');

 const sweptC3=await sweepPreverifyCandidate({
  github:mockGitHub({prs:c3Prs}),problem,entries:[],trackEntries:lockedWalletEntries,env,now:()=>NOW_MS,
  readEvidence:async()=>null,intake:{has:async()=>true},pending:async()=>false,
  state:async()=>({verified:new Set(),attempted:new Set(),retryable:new Set(),older:new Set()}),
  log:{log(){},warn(){}},
 });
 assert.equal(sweptC3?.candidate?.commentId,9001,'C3: preverify sweep selects eligible comment 9001 without cross-contamination from comment 9002');

 // C5 + C8: Off-listing Tier-1 reservation for WALLETS[2] (author 3001) blocks different author 3002 sharing WALLETS[2] (cap 1) even under REST fallback!
 const cShared=await signedClaim({pr:2,commentId:9010,wallet:WALLETS[2],authorId:3002,createdAt:'2026-12-14T10:00:00Z'});
 const cOther=await signedClaim({pr:3,commentId:9011,wallet:WALLETS[3],authorId:3003,createdAt:'2026-12-14T10:01:00Z'});
 const offListingTier1=[{
  id:'pr-999-aaaaaaaaaaaa-666666666666',contract:CONTRACT,chainId:61999,repository:REPO,pr:999,head:'e'.repeat(40),
  githubAuthorId:3001,wallet:WALLETS[2].address,status:'submitted',updatedAt:'2026-12-14T17:00:00Z',
 }];
 const c5Prs=[
  prItem({number:2,authorId:3002,createdAt:'2026-12-14T10:00:00Z',comments:[cShared.comment]}),
  prItem({number:3,authorId:3003,createdAt:'2026-12-14T10:01:00Z',comments:[cOther.comment]}),
 ];
 const selectedC5=await selectOpenClaim({
  github:mockGitHub({prs:c5Prs,restFallback:true}),problem,eventName:'schedule',env,now:()=>NOW_MS,
  readEvidence:async file=>file==='index.json'?{entries:offListingTier1}:null,
  intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.equal(selectedC5?.commentId,9011,'C5/C8: off-listing Tier-1 wallet reservation holds shared-wallet author 3002 in REST fallback and selects PR #3');

 // C6: Exact saved worker journal (reports/<id>.json) whose index write failed is NEVER held even when author is locked out!
 const c6=await signedClaim({pr:4,commentId:9020,wallet:WALLETS[1],authorId:2002,createdAt:'2026-12-14T10:00:00Z'});
 const savedJournal={
  id:c6.id,commentId:9020,commentCreatedAt:c6.createdAt,contract:CONTRACT,chainId:61999,repository:REPO,
  pr:4,head:HEAD,base:BASE,claim:c6.envelope,status:'verifying',transactions:{register:{hash:'0x'+'2'.repeat(64)}},
 };
 const selectedC6=await selectOpenClaim({
  github:mockGitHub({prs:[prItem({number:4,authorId:2002,createdAt:'2026-12-14T10:00:00Z',comments:[c6.comment]})]}),
  problem,eventName:'schedule',env,now:()=>NOW_MS,
  readEvidence:async file=>{
   if(file==='index.json')return {entries:lockedWalletEntries};
   if(file===`reports/${c6.id}.json`)return savedJournal;
   return null;
  },
  intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.equal(selectedC6?.commentId,9020,'C6: exact saved worker journal bypasses cap/lockout hold even when missing from index.json');

 // C7: Active Tier-1 entry for claim A on PR #5 does NOT grant Tier-1 exemption to different locked-out claim B on PR #5.
 const c7A=await signedClaim({pr:5,commentId:9030,wallet:WALLETS[0],authorId:2002,createdAt:'2026-12-14T10:00:00Z'});
 const c7B=await signedClaim({pr:5,commentId:9031,wallet:WALLETS[1],authorId:2002,createdAt:'2026-12-14T10:01:00Z'});
 const c7Index=[
  ...lockedWalletEntries,
  {id:c7A.id,commentId:9030,contract:CONTRACT,chainId:61999,repository:REPO,pr:5,head:HEAD,
   githubAuthorId:2002,wallet:WALLETS[0].address,status:'submitted',updatedAt:'2026-12-14T17:00:00Z'},
 ];
 const c7Prs=[prItem({number:5,authorId:2002,createdAt:'2026-12-14T10:00:00Z',comments:[c7A.comment,c7B.comment]})];
 const heldC7=await selectOpenClaim({
  github:mockGitHub({prs:c7Prs,commentsById:new Map([[9031,c7B.comment]])}),
  problem,eventName:'issue_comment',
  event:{action:'created',issue:{number:5,pull_request:{}},comment:c7B.comment},
  env,now:()=>NOW_MS,
  readEvidence:async file=>file==='index.json'?{entries:c7Index}:null,
  intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.equal(heldC7,null,'C7: Tier-1 entry for claim A does NOT exempt distinct claim B on same PR/head');
});

test('C10: withLiveMilestones and intake/<contract>.json fail closed on error',async()=>{
 const baseProblem=problemFixture({
  milestones:[{id:'ms-1',title:'Active milestone',statement_hash:MILESTONE_HASH,bonus_points:1000,reserve_bps:2000}],
 });
 const warnings=[];
 const failProblem=await withLiveMilestones(baseProblem,{},{
  env:{OPEN_INTAKE_CAP:'enforce'},
  readContract:async()=>{throw Error('RPC down');},
  log:{warn:m=>warnings.push(m)},
 });
 assert.equal(failProblem.liveMilestones,null,'withLiveMilestones sets liveMilestones=null on RPC error');
 assert.equal(activeMilestoneHashes(failProblem.policy,{liveMilestones:failProblem.liveMilestones}).size,0,'activeMilestoneHashes fails closed when liveMilestones is null');
 assert.ok(warnings.some(w=>/fail-closed/i.test(w)));

 // Also fail closed when intake/<contract>.json read throws!
 const liveProblem={...baseProblem,liveMilestones:[{id:'ms-1',statement_hash:MILESTONE_HASH,retired:false,claimed:false}]};
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c2=await signedClaim({pr:2,commentId:9002,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:01:00Z'});
 const c3=await signedClaim({pr:3,commentId:9003,wallet:WALLETS[1],authorId:1002,createdAt:'2026-12-14T10:02:00Z'});
 const prs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1001,createdAt:'2026-12-14T10:01:00Z',comments:[c2.comment]}),
  prItem({number:3,authorId:1002,createdAt:'2026-12-14T10:02:00Z',comments:[c3.comment]}),
 ];
 const intakeWarnings=[];
 const selected=await selectOpenClaim({
  github:mockGitHub({prs}),problem:liveProblem,eventName:'schedule',
  env:{OPEN_INTAKE_CAP:'enforce'},now:()=>NOW_MS,excludeCommentIds:[9001],
  readEvidence:async file=>{if(file.startsWith('intake/'))throw Error('GitHub 500');return null;},
  intake:{has:async()=>true},
  listArtifactState:async()=>({verified:new Set([c2.id]),attempted:new Set(),retryable:new Set(),older:new Set()}),
  fetchPreverify:async()=>({ok:true,attestation:{evidence:{statement_hash:MILESTONE_HASH}}}),
  log:{log(){},warn:m=>intakeWarnings.push(m)},
 });
 assert.equal(selected?.commentId,9003,'C10: failed intake/<contract>.json read disables milestone exemption (fail-closed) and selects PR #3');
 assert.ok(intakeWarnings.some(w=>/fail-closed/i.test(w)));
});

test('C11: incomplete file page (isSubmission === null) is NOT skipped from cap enforcement in open-select and open-preverify',async()=>{
 const problem=problemFixture();
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const prWithUnknownFiles={...prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),isSubmission:null};
 const lockedEntries=Array.from({length:3},(_,i)=>({
  id:`pr-9${i}-aaaaaaaaaaaa-77777777777${i}`,contract:CONTRACT,chainId:61999,repository:REPO,
  githubAuthorId:1001,wallet:WALLETS[0].address,status:'rejected',failureKind:'jury-rejection',decidedAt:`2026-12-14T17:1${i}:00Z`,
 }));
 const env={OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'};
 const sel=await selectOpenClaim({
  github:mockGitHub({prs:[prWithUnknownFiles]}),problem,eventName:'schedule',env,now:()=>NOW_MS,
  listPulls:async()=>[prWithUnknownFiles],
  readEvidence:async file=>file==='index.json'?{entries:lockedEntries}:null,
  intake:{has:async()=>true},log:{log(){},warn(){}},
 });
 assert.equal(sel,null,'C11: open-select enforces cap/lockout when isSubmission === null');

 // Also in open-preverify sweep (mock GraphQL returning hasNextPage: true for files)
 const ghTrunc=mockGitHub({prs:[prWithUnknownFiles]});
 const origGraphql=ghTrunc.graphql;
 ghTrunc.graphql=async(q,v)=>{
  const res=await origGraphql(q,v);
  for(const n of res.repository.pullRequests.nodes){if(n.files)n.files.pageInfo.hasNextPage=true;}
  return res;
 };
 const swept=await sweepPreverifyCandidate({
  github:ghTrunc,problem,entries:[],trackEntries:lockedEntries,env,now:()=>NOW_MS,
  readEvidence:async()=>null,intake:{has:async()=>true},pending:async()=>false,
  state:async()=>({verified:new Set(),attempted:new Set(),retryable:new Set(),older:new Set()}),
  log:{log(){},warn(){}},
 });
 assert.equal(swept,null,'C11: open-preverify enforces cap/lockout when files.pageInfo.hasNextPage === true (isSubmission === null)');
});

test('C13: warmSweep re-checks hinted claim against current cap/lockout state before starting warm round',async()=>{
 const problem=problemFixture();
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const prs=[prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]})];
 const gh=mockGitHub({prs,commentsById:new Map([[9001,c1.comment]])});
 const lockedEntries=Array.from({length:3},(_,i)=>({
  id:`pr-9${i}-aaaaaaaaaaaa-88888888888${i}`,contract:CONTRACT,chainId:61999,repository:REPO,
  githubAuthorId:1001,wallet:WALLETS[0].address,status:'rejected',failureKind:'jury-rejection',decidedAt:`2026-12-14T17:1${i}:00Z`,
 }));
 const tmpOut=path.join(os.tmpdir(),`preverify-c13-${Date.now()}.out`);
 const intakeCalls=[];
 const res=await prepare({
  github:gh,problem,
  env:{
   GITHUB_EVENT_NAME:'schedule',
   GITHUB_REF:'refs/heads/main',
   GITHUB_REPOSITORY:REPO,
   GITHUB_SHA:BASE,
   GITHUB_OUTPUT:tmpOut,
   TRUSTED_LEAN_IMAGE:`sha256:${'a'.repeat(64)}`,
   PREVERIFY_WARM_ROUND:'2',
   PREVERIFY_WARM_NEXT:JSON.stringify([{id:c1.id,commentId:9001}]),
   PREVERIFY_SWEEP_STARTED_AT:String(Math.floor(NOW_MS/1000)),
   PREVERIFY_SWEEP_SLOT:'0',
   PREVERIFY_SWEEP_SLOTS:'1',
   OPEN_INTAKE_CAP:'enforce',
   OPEN_INTAKE_FAILURE_LOCKOUT:'enforce',
  },
  readEvidence:async file=>file==='index.json'?{entries:lockedEntries}:null,
  intake:{has:async item=>{intakeCalls.push(item.id);return true;}},
  sweep:{pending:async()=>false,mergeable:async()=>({ok:true})},
  now:()=>NOW_MS+1000,
 });
 try{fs.unlinkSync(tmpOut);}catch{}
 assert.equal(res,null,'C13: warmSweep skips hinted claim when contributor is now locked out');
 assert.deepEqual(intakeCalls,[],'C13: locked-out warm hint never calls intake.has');
});

test('C14: with all cap vars unset and 6 recent failures, open-select emits exact legacy cooldownUntil diagnostic',async()=>{
 const problem=problemFixture();
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const prs=[prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]})];
 const sixFailures=Array.from({length:6},(_,i)=>({
  id:`pr-4${i}-aaaaaaaaaaaa-99999999999${i}`,contract:CONTRACT,chainId:61999,repository:REPO,
  wallet:WALLETS[0].address,status:'rejected',decidedAt:new Date(NOW_MS-(6-i)*60_000).toISOString(),
 }));
 const expectedUntil=new Date(NOW_MS-60_000+30*60_000).toISOString();

 // Cap off: emits exact legacy cooldown diagnostic.
 const logsOff=[];
 const selOff=await selectOpenClaim({
  github:mockGitHub({prs}),problem,eventName:'schedule',env:{},now:()=>NOW_MS,
  readEvidence:async file=>file==='index.json'?{entries:sixFailures}:null,
  intake:{has:async()=>true},
  log:{log:line=>logsOff.push(line),warn(){}},
 });
 assert.equal(selOff?.commentId,9001);
 assert.ok(logsOff.includes(`Intake cooldown (report only): would delay ${c1.id} until ${expectedUntil}.`),
  `expected legacy cooldown diagnostic, got: ${JSON.stringify(logsOff)}`);

 // Cap enabled (report): suppresses legacy cooldown diagnostic.
 const logsCap=[];
 await selectOpenClaim({
  github:mockGitHub({prs}),problem,eventName:'schedule',env:{OPEN_INTAKE_CAP:'report'},now:()=>NOW_MS,
  readEvidence:async file=>file==='index.json'?{entries:sixFailures}:null,
  intake:{has:async()=>true},
  log:{log:line=>logsCap.push(line),warn(){}},
 });
 assert.equal(logsCap.some(l=>l.includes('Intake cooldown (report only):')),false,'legacy cooldown diagnostic is suppressed when cap is enabled');
});

test('R2 Item 5 & 6: missing reports/<id>.json is memoized across repeated scans and report-mode logs streak once per account per scan',async()=>{
 const problem=problemFixture();
 // Author 1001 (cap 1) has Tier 1 active PR #50 and 2 held signed PRs (#1, #2) + 2 recent penalty failures.
 // Author 1002 has eligible PR #3.
 const c1=await signedClaim({pr:1,commentId:9001,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:00:00Z'});
 const c2=await signedClaim({pr:2,commentId:9002,wallet:WALLETS[0],authorId:1001,createdAt:'2026-12-14T10:01:00Z'});
 const c3=await signedClaim({pr:3,commentId:9003,wallet:WALLETS[1],authorId:1002,createdAt:'2026-12-14T10:02:00Z'});
 const prs=[
  prItem({number:1,authorId:1001,createdAt:'2026-12-14T10:00:00Z',comments:[c1.comment]}),
  prItem({number:2,authorId:1001,createdAt:'2026-12-14T10:01:00Z',comments:[c2.comment]}),
  prItem({number:3,authorId:1002,createdAt:'2026-12-14T10:02:00Z',comments:[c3.comment]}),
 ];
 const indexEntries=[
  {id:'pr-50-aaaaaaaaaaaa-111111111111',contract:CONTRACT,chainId:61999,repository:REPO,pr:50,head:'c'.repeat(40),
   githubAuthorId:1001,wallet:WALLETS[0].address,status:'submitted',updatedAt:'2026-12-14T17:00:00Z'},
  {id:'pr-41-aaaaaaaaaaaa-222222222222',contract:CONTRACT,chainId:61999,repository:REPO,pr:41,
   githubAuthorId:1001,wallet:WALLETS[0].address,status:'invalid',failureKind:'intake-target',
   prCreatedAt:'2026-12-14T16:00:00Z',decidedAt:'2026-12-14T17:10:00Z'},
  {id:'pr-42-aaaaaaaaaaaa-333333333333',contract:CONTRACT,chainId:61999,repository:REPO,pr:42,
   githubAuthorId:1001,wallet:WALLETS[0].address,status:'rejected',failureKind:'jury-rejection',
   prCreatedAt:'2026-12-14T16:30:00Z',decidedAt:'2026-12-14T17:20:00Z'},
 ];
 const env={OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'report'};
 const reportReads=[];
 const readEvidence=async file=>{
  if(file==='index.json')return {entries:indexEntries};
  if(file.startsWith('reports/'))reportReads.push(file);
  return null;
 };

 // Run 3 repeated scans sharing missingReportIds (and verify logs on scan 1)
 const missingReportIds=new Set();
 const scan1Logs=[];
 for(let scan=0;scan<3;scan++){
  const logs=scan===0?scan1Logs:[];
  const sel=await selectOpenClaim({
   github:mockGitHub({prs}),problem,eventName:'schedule',env,now:()=>NOW_MS,
   missingReportIds,readEvidence,intake:{has:async()=>true},
   log:{log:line=>logs.push(line),warn(){}},
  });
  assert.equal(sel?.commentId,9003);
 }
 assert.deepEqual(
  reportReads.filter(f=>f===`reports/${c1.id}.json`).length,1,
  'held claim #1 missing report is read once across 3 scans'
 );
 assert.deepEqual(
  reportReads.filter(f=>f===`reports/${c2.id}.json`).length,1,
  'held claim #2 missing report is read once across 3 scans'
 );

 // Item 5: report-mode streak diagnostic logged ONCE per account per scan with authorId, streak, threshold, and failures
 const streakLogs=scan1Logs.filter(l=>l.includes('Intake lockout (report only):'));
 assert.equal(streakLogs.length,1,'streak diagnostic logged once per account per scan');
 assert.match(streakLogs[0],/authorId=1001/);
 assert.match(streakLogs[0],/streak=2\/3/);
 assert.match(streakLogs[0],/#42:jury-rejection/);
 assert.match(streakLogs[0],/#41:intake-target/);

 // Also verify session memoization via shared skipResumableIds when missingReportIds is omitted
 const reportReads2=[];
 const skipResumableIds=new Set();
 for(let scan=0;scan<3;scan++){
  await selectOpenClaim({
   github:mockGitHub({prs}),problem,eventName:'schedule',env,now:()=>NOW_MS,
   skipResumableIds,
   readEvidence:async file=>{
    if(file==='index.json')return {entries:indexEntries};
    if(file.startsWith('reports/'))reportReads2.push(file);
    return null;
   },
   intake:{has:async()=>true},log:{log(){},warn(){}},
  });
 }
 assert.equal(reportReads2.filter(f=>f===`reports/${c1.id}.json`).length,1,'shared skipResumableIds memoizes missing reports across scans');
});
