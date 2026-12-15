import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {privateKeyToAccount} from 'viem/accounts';
import {digest,message} from '../src/security.mjs';
import {capConfig} from '../src/intake-cap.mjs';
import {currentResearchHead} from '../github/intake-submission.mjs';
import {
 DEFAULT_SWEEP_MAX_PROBES,
 evaluateOpenPrCap,
 hasNewerClaimOrCommand,
 isPostRolloutSubmission,
 isResearchSubmissionPr,
 loadIntakeCapProblem,
 MAX_D3_CONTRACT_CHECKS_PER_SWEEP,
 MIN_GRAPHQL_RATE_LIMIT_REMAINING,
 MIN_REST_RATE_LIMIT_REMAINING,
 readRestRateLimit,
 runIntakeCapSweep,
 TERMINAL_BACKLOG_MIN_AGE_MS,
} from '../github/open-intake-cap.mjs';
import {backfillCapIndexEntries,extractAuthorIdFromReport,lookupPrAuthorIdsGraphQL,writeBackfilledIndexWithCas} from '../scripts/backfill-cap-index.mjs';
import {analyzeTrackBacklog,BACKLOG_PR_QUERY,executeBacklogCloses,fetchOpenPrsForBacklog,parseArgs,resolveLocalEvidenceIndex,WORK_CONSERVING_MIN_ELIGIBLE} from '../scripts/intake-cap-backlog.mjs';

const REPO='MuncleUscles/pq-evm-blueprints';
const CONTRACT='0x1111111111111111111111111111111111111111';
const NOW=Date.parse('2026-12-14T18:00:00Z');
const problem={
 descriptor:{id:'pq-evm-blueprints',repository:REPO,branch:'research',configBranch:'main'},
 deployment:{contract:CONTRACT,repository:REPO,branch:'research'},
};

function makeLog(){
 const logs=[],warns=[];
 return {
  log:msg=>logs.push(msg),
  warn:msg=>warns.push(msg),
  logs,
  warns,
 };
}

function makeMockGitHub({filesByPr={},commentsByPr={},pullsByPr={}}={}){
 const calls=[];
 return {
  repository:REPO,
  calls,
  async request(url,opts={}){
   calls.push({method:opts.method||'GET',url,body:opts.body});
   const filesMatch=url.match(/^\/pulls\/(\d+)\/files/);
   if(filesMatch){
    const n=Number(filesMatch[1]);
    return filesByPr[n]??[{status:'added',filename:`research/submissions/sub-${n}.json`}];
   }
   const commentsMatch=(!opts.method||opts.method==='GET')&&url.match(/^\/issues\/(\d+)\/comments/);
   if(commentsMatch){
    const n=Number(commentsMatch[1]);
    return commentsByPr[n]??[];
   }
   if(!opts.method&&/^\/pulls\/\d+$/.test(url)){
    const n=Number(url.split('/').at(-1));
    return pullsByPr[n]??makeEventPr({number:n});
   }
   return {ok:true};
  },
 };
}

const TEST_ACCOUNT=privateKeyToAccount(`0x${'11'.repeat(32)}`);

async function makeSignedClaimBody({pr,head='a'.repeat(40),repository=REPO,wallet=TEST_ACCOUNT.address,account=TEST_ACCOUNT,forgedSignature=null}){
 const claim={
  version:4,
  domain:'https://open.example',
  chainId:61999,
  problem:'pq-evm-blueprints',
  repository,
  pr,
  head,
  base:'0'.repeat(40),
  branch:'research',
  contract:CONTRACT,
  policy:'2'.repeat(64),
  submission_path:`research/submissions/sub-${pr}.json`,
  submission_hash:'3'.repeat(64),
  protocol_commit:'4'.repeat(40),
  wallet,
  nonce:'5'.repeat(32),
  expires:NOW+300000,
 };
 const claimDigest=digest(claim);
 const signature=forgedSignature??await account.signMessage({message:message(claim)});
 return `Open-Mathematics-Claim: ${claimDigest}\n\`\`\`json\n${JSON.stringify({claim,signature})}\n\`\`\``;
}

function makeEventPr({number,authorId=1001,authorLogin='alice',createdAt='2026-12-14T17:59:00Z',state='open',baseRef='research',headSha='a'.repeat(40)}){
 return {
  number,
  id:number*100,
  state,
  draft:false,
  created_at:createdAt,
  base:{ref:baseRef},
  head:{sha:headSha},
  user:{id:authorId,login:authorLogin},
 };
}

test('evaluateOpenPrCap does nothing when OPEN_INTAKE_CAP is off',async()=>{
 const github=makeMockGitHub();
 const log=makeLog();
 const res=await evaluateOpenPrCap({
  github,
  problem,
  pr:makeEventPr({number:10}),
  config:capConfig({}),
  listOpenPrs:async()=>{throw Error('should not list PRs when disabled');},
  readIndex:async()=>{throw Error('should not read index when disabled');},
  now:NOW,
  log,
 });
 assert.equal(res.action,'disabled');
 assert.equal(github.calls.length,0);
});

test('evaluateOpenPrCap skips closed PRs and PRs targeting non-research branches',async()=>{
 const github=makeMockGitHub();
 const config=capConfig({OPEN_INTAKE_CAP:'enforce'});
 for(const pr of [
  makeEventPr({number:11,state:'closed'}),
  makeEventPr({number:12,baseRef:'main'}),
 ]){
  const res=await evaluateOpenPrCap({
   github,
   problem,
   pr,
   config,
   listOpenPrs:async()=>{throw Error('should not list PRs');},
   readIndex:async()=>{throw Error('should not read index');},
   now:NOW,
   log:makeLog(),
  });
  assert.equal(res.action,'skip');
 }
 assert.equal(github.calls.length,0);
});

test('evaluateOpenPrCap allows uncredited account on its first PR and appends PR if GraphQL lags',async()=>{
 const github=makeMockGitHub();
 const config=capConfig({OPEN_INTAKE_CAP:'enforce'});
 // GraphQL returns empty list (1s index lag); current PR #20 is appended automatically.
 const res=await evaluateOpenPrCap({
  github,
  problem,
  pr:makeEventPr({number:20,authorId:2001}),
  config,
  listOpenPrs:async()=>({prs:[],truncated:false}),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log:makeLog(),
 });
 assert.equal(res.action,'allow');
 assert.equal(res.decision.cap,1);
 assert.equal(res.decision.accountInFlight,1);
 assert.deepEqual(github.calls.map(c=>c.method),['GET','GET']);
});

test('evaluateOpenPrCap reports without closing in report mode when over cap',async()=>{
 const github=makeMockGitHub();
 const log=makeLog();
 const config=capConfig({OPEN_INTAKE_CAP:'report'});
 const res=await evaluateOpenPrCap({
  github,
  problem,
  pr:makeEventPr({number:22,authorId:2001,createdAt:'2026-12-14T17:59:00Z'}),
  config,
  listOpenPrs:async()=>({
   prs:[
    {number:21,id:2100,createdAt:'2026-12-14T17:00:00Z',headSha:'b'.repeat(40),authorId:2001,authorLogin:'alice',isDraft:false,isSubmission:true},
   ],
   truncated:false,
  }),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log,
 });
 assert.equal(res.action,'report');
 assert.equal(res.reason,'account-cap');
 // Only checked PR files; no comment POST and no PR PATCH.
 assert.equal(github.calls.filter(c=>c.method!=='GET').length,0);
});

test('evaluateOpenPrCap comments and closes in enforce mode when over account cap',async()=>{
 const github=makeMockGitHub();
 const config=capConfig({OPEN_INTAKE_CAP:'enforce'});
 const res=await evaluateOpenPrCap({
  github,
  problem,
  pr:makeEventPr({number:22,authorId:2001,createdAt:'2026-12-14T17:59:00Z'}),
  config,
  listOpenPrs:async()=>({
   prs:[
    {number:21,id:2100,createdAt:'2026-12-14T17:00:00Z',headSha:'b'.repeat(40),authorId:2001,authorLogin:'alice',isDraft:false,isSubmission:true},
   ],
   truncated:false,
  }),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log:makeLog(),
 });
 assert.equal(res.action,'closed');
 assert.equal(res.reason,'account-cap');
 const writes=github.calls.filter(c=>c.method!=='GET');
 assert.equal(writes.length,2);
 assert.equal(writes[0].method,'POST');
 assert.equal(writes[0].url,'/issues/22/comments');
 assert.match(writes[0].body.body,/open-mathematics-cap-close/);
 assert.match(writes[0].body.body,/Closed: this account has \*\*2\*\* open submissions on this track and its limit is \*\*1\*\*\./);
 assert.equal(writes[1].method,'PATCH');
 assert.equal(writes[1].url,'/pulls/22');
 assert.deepEqual(writes[1].body,{state:'closed'});
});

test('Decision D2: 150 newcomers with 1 PR each and pool 100 are NOT closed at the gate or in backlog, and distinctUncreditedAccounts24h is logged',async()=>{
 const github=makeMockGitHub();
 const log=makeLog();
 const config=capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_UNCREDITED_POOL:'100'});
 const existingNewcomers=Array.from({length:149},(_,i)=>({
  number:1000+i,
  id:(1000+i)*100,
  createdAt:'2026-12-14T17:00:00Z',
  updatedAt:'2026-12-14T17:00:00Z',
  lastActivityAt:'2026-12-14T17:00:00Z',
  headSha:String(i+1).padStart(40,'0'),
  authorId:30000+i,
  authorLogin:`newcomer-${i}`,
  isDraft:false,
  isSubmission:true,
  hasSignedClaim:false,
  signedWallet:null,
 }));
 const newcomer150=makeEventPr({number:1149,authorId:30149,authorLogin:'newcomer-149',createdAt:'2026-12-14T17:59:00Z'});
 const res=await evaluateOpenPrCap({
  github,
  problem,
  pr:newcomer150,
  config,
  listOpenPrs:async()=>({prs:existingNewcomers,truncated:false}),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log,
 });
 assert.equal(res.action,'allow');
 assert.equal(res.distinctUncreditedAccounts24h,150);
 assert.equal(github.calls.filter(c=>c.method!=='GET').length,0);
 assert.ok(log.logs.some(line=>JSON.parse(line).distinctUncreditedAccounts24h===150));

 const backlogReport=analyzeTrackBacklog({
  repo:REPO,
  prs:[
   ...existingNewcomers,
   {number:1149,id:114900,createdAt:'2026-12-14T17:59:00Z',updatedAt:'2026-12-14T17:59:00Z',lastActivityAt:'2026-12-14T17:59:00Z',headSha:'a'.repeat(40),authorId:30149,authorLogin:'newcomer-149',isDraft:false,isSubmission:true,hasSignedClaim:false,signedWallet:null},
  ],
  indexEntries:[],
  deployment:problem.deployment,
  config,
  now:NOW,
 });
 assert.equal(backlogReport.totals.wouldClose,0);
 assert.equal(backlogReport.totals.untouched,150);
 assert.equal(backlogReport.distinctUncreditedAccounts24h,150);
 assert.equal(backlogReport.uncredited.distinctAccounts24h,150);
});

test('evaluateOpenPrCap respects separate OPEN_INTAKE_FAILURE_LOCKOUT mode (report vs enforce)',async()=>{
 const failingEntries=[1,2,3].map(i=>({
  id:`pr-${i}-${'a'.repeat(12)}-${'b'.repeat(12)}`,
  pr:i,
  contract:CONTRACT,
  status:'rejected',
  failureKind:'jury-rejection',
  githubAuthorId:4001,
  decidedAt:`2026-12-14T17:0${i}:00Z`,
 }));

 // lockoutMode=report: does NOT close even though OPEN_INTAKE_CAP=enforce.
 const ghReport=makeMockGitHub();
 const reportRes=await evaluateOpenPrCap({
  github:ghReport,
  problem,
  pr:makeEventPr({number:44,authorId:4001}),
  config:capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'report'}),
  listOpenPrs:async()=>({prs:[],truncated:false}),
  readIndex:async()=>({entries:failingEntries}),
  now:NOW,
  log:makeLog(),
 });
 assert.equal(reportRes.action,'report');
 assert.equal(reportRes.reason,'failure-lockout');
 assert.equal(ghReport.calls.filter(c=>c.method!=='GET').length,0);

 // lockoutMode=enforce: posts lockout comment and closes.
 const ghEnforce=makeMockGitHub();
 const enforceRes=await evaluateOpenPrCap({
  github:ghEnforce,
  problem,
  pr:makeEventPr({number:44,authorId:4001}),
  config:capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'}),
  listOpenPrs:async()=>({prs:[],truncated:false}),
  readIndex:async()=>({entries:failingEntries}),
  now:NOW,
  log:makeLog(),
 });
 assert.equal(enforceRes.action,'closed');
 assert.equal(enforceRes.reason,'failure-lockout');
 assert.match(enforceRes.comment,/paused until/);
 assert.equal(ghEnforce.calls.filter(c=>c.method!=='GET').length,2);
});

test('evaluateOpenPrCap never closes maintenance / pin-rotation PRs without research/submissions/*.json',async()=>{
 const github=makeMockGitHub({
  filesByPr:{
   55:[{filename:'.open-math/open.json'},{filename:'.github/workflows/research.yml'}],
  },
 });
 const config=capConfig({OPEN_INTAKE_CAP:'enforce'});
 const res=await evaluateOpenPrCap({
  github,
  problem,
  pr:makeEventPr({number:55,authorId:5001,authorLogin:'MuncleUscles'}),
  config,
  listOpenPrs:async()=>({
   prs:[
    {number:54,id:5400,createdAt:'2026-12-14T17:00:00Z',headSha:'c'.repeat(40),authorId:5001,authorLogin:'MuncleUscles',isDraft:false,isSubmission:true},
   ],
   truncated:false,
  }),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log:makeLog(),
 });
 assert.equal(res.action,'skip-non-submission');
 assert.equal(github.calls.filter(c=>c.method!=='GET').length,0);
 assert.equal(await isResearchSubmissionPr(github,55),false);
});

test('evaluateOpenPrCap fails open on truncated listing when PR is not provably over cap',async()=>{
 const github=makeMockGitHub();
 const config=capConfig({OPEN_INTAKE_CAP:'enforce'});
 const res=await evaluateOpenPrCap({
  github,
  problem,
  pr:makeEventPr({number:60,authorId:6001}),
  config,
  listOpenPrs:async()=>({prs:[],truncated:true}),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log:makeLog(),
 });
 assert.equal(res.action,'allow');
 assert.equal(res.truncated,true);
 assert.deepEqual(github.calls.map(c=>c.method),['GET','GET']);
});

test('loadIntakeCapProblem validates GITHUB_REF for PR-open (main or research) and sweep (main) modes',()=>{
 assert.throws(()=>loadIntakeCapProblem({}),/OPEN_PROBLEM_DIR/);
 const loadProblem=()=>problem;
 assert.throws(()=>loadIntakeCapProblem({OPEN_PROBLEM_DIR:'/tmp/p',GITHUB_REF:'refs/heads/other'},{loadProblem}),/refs\/heads\/main/);
 assert.throws(()=>loadIntakeCapProblem({OPEN_PROBLEM_DIR:'/tmp/p',GITHUB_REF:'refs/heads/research'},{sweep:true,loadProblem}),/refs\/heads\/main/);
 assert.equal(loadIntakeCapProblem({OPEN_PROBLEM_DIR:'/tmp/p',GITHUB_REF:'refs/heads/main'},{loadProblem}).descriptor.branch,'research');
 assert.equal(loadIntakeCapProblem({OPEN_PROBLEM_DIR:'/tmp/p',GITHUB_REF:'refs/heads/research'},{loadProblem}).descriptor.branch,'research');
 assert.equal(loadIntakeCapProblem({OPEN_PROBLEM_DIR:'/tmp/p',GITHUB_REF:'refs/heads/main'},{sweep:true,loadProblem}).descriptor.branch,'research');
});

test('backfillCapIndexEntries populates missing githubAuthorId and failureKind',async()=>{
 const entries=[
  {id:'pr-1-aaaaaaaaaaaa-bbbbbbbbbbbb',pr:1,status:'rejected',wallet:'0xabc'},
  {id:'pr-2-cccccccccccc-dddddddddddd',pr:2,status:'invalid',wallet:'0xdef'},
  {id:'pr-3-eeeeeeeeeeee-ffffffffffff',pr:3,status:'credited',wallet:'0x123',githubAuthorId:999},
 ];
 const reports={
  'reports/pr-1-aaaaaaaaaaaa-bbbbbbbbbbbb.json':{
   status:'rejected',
   githubAuthorId:101,
   record:{status:'rejected'},
  },
  'reports/pr-2-cccccccccccc-dddddddddddd.json':{
   status:'invalid',
   error:'Isolated verifier rejected: Target rule failed — state a property whose root statement uses a declaration from an upstream module.',
  },
 };
 const {entries:updated,stats}=await backfillCapIndexEntries({
  entries,
  readReport:async file=>reports[file]??null,
  lookupPrAuthors:async prNums=>new Map(prNums.map(n=>[n,n===2?202:null])),
 });
 assert.equal(extractAuthorIdFromReport(reports['reports/pr-1-aaaaaaaaaaaa-bbbbbbbbbbbb.json']),101);
 assert.equal(updated[0].githubAuthorId,101);
 assert.equal(updated[0].failureKind,'jury-rejection');
 assert.equal(updated[1].githubAuthorId,202);
 assert.equal(updated[1].failureKind,'intake-target');
 assert.equal(updated[2].githubAuthorId,999);
 assert.equal(updated[2].failureKind,undefined);
 assert.equal(stats.authorIdFromReport,1);
 assert.equal(stats.authorIdFromPrLookup,1);
 assert.equal(stats.failureKindBackfilled,2);
 assert.equal(stats.entriesModified,2);
});

test('analyzeTrackBacklog and executeBacklogCloses protect Tier 1 & Tier 2 and only close Tier 3',async()=>{
 const config=capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_UNCREDITED_POOL:'100',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'});
 const creditedWallet='0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
 const uncreditedWallet='0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
 const indexEntries=[
  // Credited wallet with 2 credited results in last 14d -> cap = 2 + round(2 * 1) = 4
  {id:'pr-1-111111111111-111111111111',pr:1,contract:CONTRACT,status:'credited',wallet:creditedWallet,githubAuthorId:7001,decidedAt:'2026-12-13T00:00:00Z'},
  {id:'pr-2-222222222222-222222222222',pr:2,contract:CONTRACT,status:'credited',wallet:creditedWallet,githubAuthorId:7001,decidedAt:'2026-12-13T01:00:00Z'},
  // Active Tier 1 PR #100 for uncredited account 7002
  {id:'pr-100-333333333333-333333333333',pr:100,head:'h'.repeat(40),contract:CONTRACT,status:'submitted',wallet:uncreditedWallet,githubAuthorId:7002,updatedAt:'2026-12-14T10:00:00Z'},
 ];
 const prs=[
  // Tier 1 registered PR for uncredited account 7002 (uses their 1 slot)
  {number:100,id:1000,createdAt:'2026-12-14T09:00:00Z',updatedAt:'2026-12-14T10:00:00Z',lastActivityAt:'2026-12-14T10:00:00Z',headSha:'h'.repeat(40),authorId:7002,authorLogin:'bob',isDraft:false,isSubmission:true,hasSignedClaim:true,signedWallet:uncreditedWallet},
  // Tier 2 claimed PR for 7002 (over cap -> HELD, never closed!)
  {number:101,id:1010,createdAt:'2026-12-05T09:00:00Z',updatedAt:'2026-12-05T09:00:00Z',lastActivityAt:'2026-12-05T09:00:00Z',headSha:'i'.repeat(40),authorId:7002,authorLogin:'bob',isDraft:false,isSubmission:true,hasSignedClaim:true,signedWallet:uncreditedWallet},
  // Tier 3 unclaimed PR for 7002 (over cap -> WOULD CLOSE)
  {number:102,id:1020,createdAt:'2026-12-14T11:00:00Z',updatedAt:'2026-12-14T11:00:00Z',lastActivityAt:'2026-12-14T11:00:00Z',headSha:'a'.repeat(40),authorId:7002,authorLogin:'bob',isDraft:false,isSubmission:true,hasSignedClaim:false,signedWallet:null},
  // Maintenance PR (non-submission) -> skipped
  {number:103,id:1030,createdAt:'2026-12-14T12:00:00Z',updatedAt:'2026-12-14T12:00:00Z',lastActivityAt:'2026-12-14T12:00:00Z',headSha:'k'.repeat(40),authorId:7002,authorLogin:'bob',isDraft:false,isSubmission:false,hasSignedClaim:false,signedWallet:null},
  // Credited account 7001 PR within cap -> untouched
  {number:104,id:1040,createdAt:'2026-12-14T12:30:00Z',updatedAt:'2026-12-14T12:30:00Z',lastActivityAt:'2026-12-14T12:30:00Z',headSha:'l'.repeat(40),authorId:7001,authorLogin:'alice',isDraft:false,isSubmission:true,hasSignedClaim:true,signedWallet:creditedWallet},
 ];

 const report=analyzeTrackBacklog({
  repo:REPO,
  prs,
  indexEntries,
  deployment:problem.deployment,
  config,
  now:NOW,
 });
 assert.equal(report.totals.nonSubmissionPrsSkipped,1);
 assert.equal(report.totals.untouched,2); // PR #100 (Tier 1) + PR #104 (credited within cap)
 assert.equal(report.totals.untouchedTier1,1);
 assert.equal(report.totals.held,1); // PR #101 (Tier 2 over cap)
 assert.equal(report.totals.wouldClose,1); // PR #102 (Tier 3 over cap)
 assert.equal(report.plan.held[0].pr.number,101);
 assert.equal(report.plan.wouldClose[0].pr.number,102);
 assert.equal(report.heldIdleAge.gt7d,1);
 assert.equal(report.top20ZeroClosedConfirmed,true);
 assert.equal(report.top20CreditedWallets.length,1);
 assert.equal(report.top20CreditedWallets[0].cap,4);

 // executeBacklogCloses only closes Tier 3, and honors maxClose.
 const github=makeMockGitHub();
 const execRes=await executeBacklogCloses({
  github,
  repo:REPO,
  wouldClose:[...report.plan.held,...report.plan.wouldClose],
  config,
  maxClose:1,
 });
 assert.deepEqual(execRes.closed,[102]);
 assert.equal(execRes.errors.length,0);
 assert.equal(github.calls.filter(c=>c.method==='PATCH').length,1);
 assert.equal(github.calls.filter(c=>c.method==='PATCH')[0].url,'/pulls/102');
});

test('evaluateOpenPrCap never closes a reopened/claimed PR with a valid author-signed claim, but closes forged claims',async()=>{
 const headSha='a'.repeat(40);
 const validBody=await makeSignedClaimBody({pr:200,head:headSha});
 const forgedBody=await makeSignedClaimBody({pr:201,head:headSha,forgedSignature:`0x${'ab'.repeat(65)}`});
 const config=capConfig({OPEN_INTAKE_CAP:'enforce'});

 // PR #200 has a cryptographically valid author-signed claim -> skip-claimed, zero writes.
 const ghClaimed=makeMockGitHub({
  commentsByPr:{
   200:[{id:9001,body:validBody,user:{id:2001}}],
  },
 });
 const claimedRes=await evaluateOpenPrCap({
  github:ghClaimed,
  problem,
  pr:makeEventPr({number:200,authorId:2001,headSha}),
  config,
  listOpenPrs:async()=>({
   prs:[
    {number:199,id:1990,createdAt:'2026-12-14T17:00:00Z',headSha:'b'.repeat(40),authorId:2001,authorLogin:'alice',isDraft:false,isSubmission:true},
   ],
   truncated:false,
  }),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log:makeLog(),
 });
 assert.equal(claimedRes.action,'skip-claimed');
 assert.equal(ghClaimed.calls.filter(c=>c.method!=='GET').length,0);

 // PR #201 has a forged signature -> NOT protected, closed normally.
 const ghForged=makeMockGitHub({
  commentsByPr:{
   201:[{id:9002,body:forgedBody,user:{id:2001}}],
  },
 });
 const forgedRes=await evaluateOpenPrCap({
  github:ghForged,
  problem,
  pr:makeEventPr({number:201,authorId:2001,headSha}),
  config,
  listOpenPrs:async()=>({
   prs:[
    {number:199,id:1990,createdAt:'2026-12-14T17:00:00Z',headSha:'b'.repeat(40),authorId:2001,authorLogin:'alice',isDraft:false,isSubmission:true},
   ],
   truncated:false,
  }),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log:makeLog(),
 });
 assert.equal(forgedRes.action,'closed');
 assert.equal(ghForged.calls.filter(c=>c.method==='PATCH').length,1);
});

test('evaluateOpenPrCap closes over-cap PRs when OPEN_INTAKE_CAP=enforce and OPEN_INTAKE_FAILURE_LOCKOUT=report',async()=>{
 const failingEntries=[1,2,3].map(i=>({
  id:`pr-${i}-${'a'.repeat(12)}-${'b'.repeat(12)}`,
  pr:i,
  contract:CONTRACT,
  status:'rejected',
  failureKind:'jury-rejection',
  githubAuthorId:4002,
  decidedAt:`2026-12-14T17:0${i}:00Z`,
 }));
 const github=makeMockGitHub();
 const res=await evaluateOpenPrCap({
  github,
  problem,
  pr:makeEventPr({number:46,authorId:4002,createdAt:'2026-12-14T17:59:00Z'}),
  config:capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'report'}),
  listOpenPrs:async()=>({
   prs:[
    {number:45,id:4500,createdAt:'2026-12-14T17:00:00Z',headSha:'c'.repeat(40),authorId:4002,authorLogin:'locked-spammer',isDraft:false,isSubmission:true},
   ],
   truncated:false,
  }),
  readIndex:async()=>({entries:failingEntries}),
  now:NOW,
  log:makeLog(),
 });
 assert.equal(res.action,'closed');
 assert.equal(res.reason,'account-cap');
 assert.equal(github.calls.filter(c=>c.method==='PATCH').length,1);
});

test('evaluateOpenPrCap returns skip-stale when unlisted PR head changed and avoids duplicate file checks',async()=>{
 let fileCheckCount=0;
 const github=makeMockGitHub({
  pullsByPr:{
   70:makeEventPr({number:70,headSha:'f'.repeat(40)}),
  },
 });
 const staleRes=await evaluateOpenPrCap({
  github,
  problem,
  pr:makeEventPr({number:70,authorId:7007,headSha:'a'.repeat(40)}),
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>({prs:[],truncated:false}),
  readIndex:async()=>({entries:[]}),
  checkSubmissionFiles:async()=>{fileCheckCount++;return true;},
  now:NOW,
  log:makeLog(),
 });
 assert.equal(staleRes.action,'skip-stale');
 assert.equal(fileCheckCount,1);
});

test('intake-cap-backlog cryptographically verifies claims, fails closed on >100 comments, and rechecks live comments before closing',async()=>{
 assert.match(BACKLOG_PR_QUERY,/files\(first:20\)/);
 assert.match(BACKLOG_PR_QUERY,/comments\(first:100\)\{\s*pageInfo\{hasNextPage\}/);

 const validBody=await makeSignedClaimBody({pr:301,head:'1'.repeat(40)});
 const forgedBody=await makeSignedClaimBody({pr:302,head:'2'.repeat(40),forgedSignature:`0x${'cd'.repeat(65)}`});
 const wrongHeadBody=await makeSignedClaimBody({pr:303,head:'9'.repeat(40)});

 const mockGh={
  repository:REPO,
  async graphql(){
   return {
    repository:{
     pullRequests:{
      pageInfo:{hasNextPage:false,endCursor:null},
      nodes:[
       {
        databaseId:3010,number:301,isDraft:false,createdAt:'2026-12-14T10:00:00Z',updatedAt:'2026-12-14T10:00:00Z',
        headRefOid:'1'.repeat(40),baseRefName:'research',
        author:{__typename:'User',login:'u1',databaseId:8001},
        files:{pageInfo:{hasNextPage:false},nodes:[{path:'research/submissions/a.json',changeType:'ADDED'}]},
        comments:{pageInfo:{hasNextPage:false},nodes:[{databaseId:1,body:validBody,createdAt:'2026-12-14T10:01:00Z',updatedAt:'2026-12-14T10:01:00Z',author:{__typename:'User',databaseId:8001}}]},
       },
       {
        databaseId:3020,number:302,isDraft:false,createdAt:'2026-12-14T10:02:00Z',updatedAt:'2026-12-14T10:02:00Z',
        headRefOid:'2'.repeat(40),baseRefName:'research',
        author:{__typename:'User',login:'u1',databaseId:8001},
        files:{pageInfo:{hasNextPage:false},nodes:[{path:'research/submissions/b.json',changeType:'ADDED'}]},
        comments:{pageInfo:{hasNextPage:false},nodes:[{databaseId:2,body:forgedBody,createdAt:'2026-12-14T10:03:00Z',updatedAt:'2026-12-14T10:03:00Z',author:{__typename:'User',databaseId:8001}}]},
       },
       {
        databaseId:3030,number:303,isDraft:false,createdAt:'2026-12-14T10:04:00Z',updatedAt:'2026-12-14T10:04:00Z',
        headRefOid:'3'.repeat(40),baseRefName:'research',
        author:{__typename:'User',login:'u1',databaseId:8001},
        files:{pageInfo:{hasNextPage:false},nodes:[{path:'research/submissions/c.json',changeType:'ADDED'}]},
        comments:{pageInfo:{hasNextPage:false},nodes:[{databaseId:3,body:wrongHeadBody,createdAt:'2026-12-14T10:05:00Z',updatedAt:'2026-12-14T10:05:00Z',author:{__typename:'User',databaseId:8001}}]},
       },
       {
        databaseId:3040,number:304,isDraft:false,createdAt:'2026-12-14T10:06:00Z',updatedAt:'2026-12-14T10:06:00Z',
        headRefOid:'4'.repeat(40),baseRefName:'research',
        author:{__typename:'User',login:'u1',databaseId:8001},
        files:{pageInfo:{hasNextPage:false},nodes:[{path:'research/submissions/d.json',changeType:'ADDED'}]},
        comments:{pageInfo:{hasNextPage:true},nodes:[]},
       },
      ],
     },
    },
   };
  },
 };

 const {prs}=await fetchOpenPrsForBacklog(mockGh,{branch:'research'});
 const byNum=new Map(prs.map(p=>[p.number,p]));
 assert.equal(byNum.get(301).hasSignedClaim,true);
 assert.equal(byNum.get(301).signedWallet,TEST_ACCOUNT.address.toLowerCase());
 // Forged signature & wrong-head claim must NOT protect Tier 3 PRs or spoof wallets.
 assert.equal(byNum.get(302).hasSignedClaim,false);
 assert.equal(byNum.get(302).signedWallet,null);
 assert.equal(byNum.get(303).hasSignedClaim,false);
 assert.equal(byNum.get(303).signedWallet,null);
 // >100 comments without REST resolution fails closed as claimed (never closed).
 assert.equal(byNum.get(304).hasSignedClaim,true);

 // Live comment recheck in executeBacklogCloses: PR #302 gets a valid claim posted after listing.
 const lateClaimBody=await makeSignedClaimBody({pr:302,head:'2'.repeat(40)});
 const execGh=makeMockGitHub({
  pullsByPr:{
   302:makeEventPr({number:302,authorId:8001,headSha:'2'.repeat(40)}),
   303:makeEventPr({number:303,authorId:8001,headSha:'3'.repeat(40)}),
  },
  commentsByPr:{
   302:[{id:9901,body:lateClaimBody,user:{id:8001}}],
   303:[],
  },
 });
 const config=capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_UNCREDITED_POOL:'100',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'});
 const report=analyzeTrackBacklog({repo:REPO,prs,indexEntries:[],deployment:problem.deployment,config,now:NOW});
 const execRes=await executeBacklogCloses({
  github:execGh,
  repo:REPO,
  wouldClose:report.plan.wouldClose,
  config,
  branch:'research',
 });
 // PR #302 skipped because of late valid claim; PR #303 closed.
 assert.deepEqual(execRes.closed,[303]);
 assert.equal(execRes.skippedClaimed,1);
});

test('analyzeTrackBacklog and computeTopCreditedWallets include pagedPredecessor via trackScopeAddresses and reject --pool 0',()=>{
 assert.throws(()=>parseArgs(['--repo',REPO,'--pool','0']),/--pool/);
 assert.equal(parseArgs(['--repo',REPO,'--pool','off']).pool,'off');
 assert.equal(parseArgs(['--repo',REPO,'--pool','100']).pool,100);

 const predecessor='0x2222222222222222222222222222222222222222';
 const migratedDeployment={
  contract:CONTRACT,
  repository:REPO,
  branch:'research',
  pagedPredecessor:{address:predecessor},
 };
 const wallet='0xcccccccccccccccccccccccccccccccccccccccc';
 const indexEntries=[
  // Credited on predecessor contract (must count for both analyzeTrackBacklog and top20CreditedWallets).
  {id:'pr-1-111111111111-111111111111',pr:1,contract:predecessor,status:'credited',wallet,githubAuthorId:9001,decidedAt:'2026-12-13T00:00:00Z'},
  {id:'pr-2-222222222222-222222222222',pr:2,contract:predecessor,status:'credited',wallet,githubAuthorId:9001,decidedAt:'2026-12-13T01:00:00Z'},
 ];
 const prs=[
  {number:401,id:4010,createdAt:'2026-12-14T10:00:00Z',updatedAt:'2026-12-14T10:00:00Z',lastActivityAt:'2026-12-14T10:00:00Z',headSha:'a'.repeat(40),authorId:9001,authorLogin:'migrated',isDraft:false,isSubmission:true,hasSignedClaim:false,signedWallet:null},
  {number:402,id:4020,createdAt:'2026-12-14T10:05:00Z',updatedAt:'2026-12-14T10:05:00Z',lastActivityAt:'2026-12-14T10:05:00Z',headSha:'b'.repeat(40),authorId:9001,authorLogin:'migrated',isDraft:false,isSubmission:true,hasSignedClaim:false,signedWallet:null},
 ];
 const config=capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_UNCREDITED_POOL:'100',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'});
 const report=analyzeTrackBacklog({
  repo:REPO,
  prs,
  indexEntries,
  deployment:migratedDeployment,
  config,
  now:NOW,
 });
 assert.equal(report.uncredited.openPrs,0);
 assert.equal(report.top20CreditedWallets.length,1);
 assert.equal(report.top20CreditedWallets[0].creditedAll,2);
 assert.equal(report.top20CreditedWallets[0].cap,4);
 assert.equal(report.totals.wouldClose,0);
});

test('lookupPrAuthorIdsGraphQL handles partial batch errors (deleted PRs) gracefully',async()=>{
 const mockGh={
  repository:REPO,
  token:'test-token',
  async graphql(query){
   // PR #999 is deleted and causes any batch containing it to fail.
   if(query.includes('pr_999:'))throw Error('Could not resolve to a PullRequest with the number of 999');
   const repoNode={};
   for(const m of query.matchAll(/pr_(\d+):/g)){
    const n=Number(m[1]);
    repoNode[`pr_${n}`]={author:{databaseId:n*10}};
   }
   return {repository:repoNode};
  },
  async request(url){
   if(url==='/pulls/999')throw Error('GitHub 404');
   return {user:{id:123}};
  },
 };
 const authors=await lookupPrAuthorIdsGraphQL(mockGh,[10,999,20,30],{batchSize:4});
 assert.equal(authors.get(10),100);
 assert.equal(authors.get(20),200);
 assert.equal(authors.get(30),300);
 assert.equal(authors.has(999),false);
});

test('evaluateOpenPrCap skips without writes when GraphQL rate-limit remaining is below 500 and logs budget otherwise',async()=>{
 const config=capConfig({OPEN_INTAKE_CAP:'enforce'});
 const logLow=makeLog();
 const ghLow=makeMockGitHub();
 ghLow.token='test-token';
 ghLow.graphql=async()=>({rateLimit:{remaining:MIN_GRAPHQL_RATE_LIMIT_REMAINING-1,limit:5000,resetAt:'2026-12-14T19:00:00Z'}});
 const lowRes=await evaluateOpenPrCap({
  github:ghLow,
  problem,
  pr:makeEventPr({number:80,authorId:8001}),
  config,
  listOpenPrs:async()=>{throw Error('should not list PRs when GraphQL budget is already low');},
  readIndex:async()=>{throw Error('should not read index when GraphQL budget is already low');},
  now:NOW,
  log:logLow,
 });
 assert.equal(lowRes.action,'skip-rate-limit');
 assert.equal(lowRes.pr,80);
 assert.equal(lowRes.rateLimit.remaining,499);
 assert.equal(ghLow.calls.length,0);
 assert.ok(logLow.warns.some(w=>w.includes('remaining=499')));

 // Also fail-open if listing returns a low rateLimit after listing.
 const logPost=makeLog();
 const ghPost=makeMockGitHub();
 const postRes=await evaluateOpenPrCap({
  github:ghPost,
  problem,
  pr:makeEventPr({number:81,authorId:8001}),
  config,
  listOpenPrs:async()=>({
   prs:[{number:79,id:7900,createdAt:'2026-12-14T17:00:00Z',headSha:'b'.repeat(40),authorId:8001,authorLogin:'alice',isDraft:false,isSubmission:true}],
   truncated:false,
   rateLimit:{remaining:250,limit:5000,resetAt:'2026-12-14T19:00:00Z'},
  }),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log:logPost,
 });
 assert.equal(postRes.action,'skip-rate-limit');
 assert.equal(ghPost.calls.filter(c=>c.method!=='GET').length,0);

 // When remaining >= 500, rateLimit is logged and normal evaluation proceeds.
 const logOk=makeLog();
 const ghOk=makeMockGitHub();
 ghOk.token='test-token';
 ghOk.graphql=async()=>({rateLimit:{remaining:4200,limit:5000,resetAt:'2026-12-14T19:00:00Z'}});
 const okRes=await evaluateOpenPrCap({
  github:ghOk,
  problem,
  pr:makeEventPr({number:82,authorId:8002}),
  config,
  listOpenPrs:async()=>({prs:[],truncated:false}),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log:logOk,
 });
 assert.equal(okRes.action,'allow');
 assert.equal(okRes.rateLimit.remaining,4200);
 assert.ok(logOk.logs.some(entry=>JSON.parse(entry).rateLimit?.remaining===4200));
});

test('evaluateOpenPrCap leaves tri-state isSubmission === null PRs alone and excludes them from ranking',async()=>{
 const config=capConfig({OPEN_INTAKE_CAP:'enforce'});
 const github=makeMockGitHub();
 const log=makeLog();

 // Triggering PR has incomplete (>20) file evidence -> skip-incomplete-files, zero writes.
 const incompleteRes=await evaluateOpenPrCap({
  github,
  problem,
  pr:makeEventPr({number:90,authorId:9001,headSha:'a'.repeat(40)}),
  config,
  listOpenPrs:async()=>({
   prs:[
    {number:89,id:8900,createdAt:'2026-12-14T17:00:00Z',headSha:'b'.repeat(40),authorId:9001,authorLogin:'alice',isDraft:false,isSubmission:true},
    {number:90,id:9000,createdAt:'2026-12-14T17:59:00Z',headSha:'a'.repeat(40),authorId:9001,authorLogin:'alice',isDraft:false,isSubmission:null},
   ],
   truncated:false,
  }),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log,
 });
 assert.equal(incompleteRes.action,'skip-incomplete-files');
 assert.equal(incompleteRes.pr,90);
 assert.equal(github.calls.filter(c=>c.method!=='GET').length,0);

 // Another PR by the same author with isSubmission === null does not count against the author's cap.
 const ghOther=makeMockGitHub();
 const allowRes=await evaluateOpenPrCap({
  github:ghOther,
  problem,
  pr:makeEventPr({number:92,authorId:9002,headSha:'c'.repeat(40)}),
  config,
  listOpenPrs:async()=>({
   prs:[
    {number:91,id:9100,createdAt:'2026-12-14T17:00:00Z',headSha:'d'.repeat(40),authorId:9002,authorLogin:'bob',isDraft:false,isSubmission:null},
    {number:92,id:9200,createdAt:'2026-12-14T17:59:00Z',headSha:'c'.repeat(40),authorId:9002,authorLogin:'bob',isDraft:false,isSubmission:true},
   ],
   truncated:false,
  }),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log:makeLog(),
 });
 assert.equal(allowRes.action,'allow');
 assert.equal(allowRes.decision.accountInFlight,1);
});

test('writeBackfilledIndexWithCas retries on 409 conflict without clobbering concurrent worker fields',async()=>{
 const putBodies=[];
 let putCalls=0;
 const mockGh={
  async request(url,opts={}){
   if(url==='/contents/index.json'&&opts.method==='PUT'){
    putCalls++;
    putBodies.push(opts.body);
    if(putCalls===1){
     const err=Error('GitHub 409');
     err.status=409;
     throw err;
    }
    return {content:{sha:'sha-v3'}};
   }
   throw Error(`Unexpected request: ${opts.method||'GET'} ${url}`);
  },
 };

 const initialEntries=[
  {id:'e1',pr:1,status:'rejected',githubAuthorId:101,failureKind:'jury-rejection'},
  {id:'e2',pr:2,status:'invalid',githubAuthorId:202,failureKind:'intake-target'},
 ];
 // Between initial read and first PUT, a worker updated e1's failureKind to 'intake-static',
 // left e2 missing githubAuthorId/failureKind, and appended a brand new entry e3.
 const latestFromWorker={
  sha:'sha-v2',
  data:{
   version:1,
   entries:[
    {id:'e1',pr:1,status:'rejected',githubAuthorId:101,failureKind:'intake-static'},
    {id:'e2',pr:2,status:'invalid'},
    {id:'e3',pr:3,status:'submitted',githubAuthorId:303},
   ],
  },
 };

 const res=await writeBackfilledIndexWithCas({
  github:mockGh,
  initialIndex:{version:1,entries:initialEntries},
  initialSha:'sha-v1',
  backfilledEntries:initialEntries,
  entriesModified:2,
  readIndex:async()=>latestFromWorker,
 });

 assert.equal(res.wrote,true);
 assert.equal(res.attempts,2);
 assert.equal(res.entriesModified,1);
 assert.equal(putBodies.length,2);
 assert.equal(putBodies[0].sha,'sha-v1');
 assert.equal(putBodies[1].sha,'sha-v2');
 const written=JSON.parse(Buffer.from(putBodies[1].content,'base64').toString('utf8'));
 assert.equal(written.entries.length,3);
 // Concurrent worker's failureKind on e1 is preserved (not clobbered).
 assert.equal(written.entries[0].failureKind,'intake-static');
 // Missing fields on e2 are backfilled.
 assert.equal(written.entries[1].githubAuthorId,202);
 assert.equal(written.entries[1].failureKind,'intake-target');
 // New worker entry e3 is preserved.
 assert.equal(written.entries[2].id,'e3');
});

test('intake-cap-backlog supports --evidence-dir, reports top20 eligible/held/closed, workConserving, and skips isSubmission === null',t=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'intake-cap-ev-'));
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 fs.mkdirSync(path.join(tmp,'pq-evm-blueprints'),{recursive:true});
 fs.writeFileSync(path.join(tmp,'pq-evm-blueprints','index.json'),JSON.stringify({entries:[{id:'x1'}]}));

 const parsedAll=parseArgs(['--all-tracks','--evidence-dir',tmp]);
 assert.equal(parsedAll.evidenceDir,tmp);
 const resolved=resolveLocalEvidenceIndex(REPO,parsedAll);
 assert.deepEqual(resolved.data,{entries:[{id:'x1'}]});

 const parsedMap=parseArgs(['--repo',REPO,'--evidence-dir-map',JSON.stringify({[REPO]:path.join(tmp,'pq-evm-blueprints')})]);
 const resolvedMap=resolveLocalEvidenceIndex(REPO,parsedMap);
 assert.deepEqual(resolvedMap.data,{entries:[{id:'x1'}]});

 const config=capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_UNCREDITED_POOL:'100',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'});
 const wallet='0xdddddddddddddddddddddddddddddddddddddddd';
 const indexEntries=[
  {id:'c1',pr:1,contract:CONTRACT,status:'credited',wallet,githubAuthorId:7101,decidedAt:'2026-12-13T00:00:00Z'},
 ];
 const prs=[
  // Credited author 7101 (cap = 2 + round(1*1) = 3): 1 eligible Tier 2 PR
  {number:501,id:5010,createdAt:'2026-12-14T10:00:00Z',updatedAt:'2026-12-14T10:00:00Z',lastActivityAt:'2026-12-14T10:00:00Z',headSha:'a'.repeat(40),authorId:7101,authorLogin:'alice',isDraft:false,isSubmission:true,hasSignedClaim:true,signedWallet:wallet},
  // Incomplete files PR (isSubmission === null): must be skipped, not counted or closed
  {number:502,id:5020,createdAt:'2026-12-14T10:05:00Z',updatedAt:'2026-12-14T10:05:00Z',lastActivityAt:'2026-12-14T10:05:00Z',headSha:'b'.repeat(40),authorId:7101,authorLogin:'alice',isDraft:false,isSubmission:null,hasSignedClaim:false,signedWallet:null},
  // Uncredited author 7102 (cap = 1): 1 eligible Tier 2 + 1 held Tier 2
  {number:503,id:5030,createdAt:'2026-12-14T10:10:00Z',updatedAt:'2026-12-14T10:10:00Z',lastActivityAt:'2026-12-14T10:10:00Z',headSha:'c'.repeat(40),authorId:7102,authorLogin:'bob',isDraft:false,isSubmission:true,hasSignedClaim:true,signedWallet:'0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'},
  {number:504,id:5040,createdAt:'2026-12-14T10:15:00Z',updatedAt:'2026-12-14T10:15:00Z',lastActivityAt:'2026-12-14T10:15:00Z',headSha:'d'.repeat(40),authorId:7102,authorLogin:'bob',isDraft:false,isSubmission:true,hasSignedClaim:true,signedWallet:'0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'},
 ];
 const report=analyzeTrackBacklog({repo:REPO,prs,indexEntries,deployment:problem.deployment,config,now:NOW});
 assert.equal(report.totals.incompleteFilePrsSkipped,1);
 assert.equal(report.totals.submissionPrs,3);
 assert.equal(report.top20CreditedWallets.length,1);
 assert.equal(report.top20CreditedWallets[0].eligible,1);
 assert.equal(report.top20CreditedWallets[0].held,0);
 assert.equal(report.top20CreditedWallets[0].wouldClose,0);
 assert.deepEqual(report.top20CreditedWallets[0].authorIds,[7101]);
 assert.equal(report.workConserving.threshold,WORK_CONSERVING_MIN_ELIGIBLE);
 assert.equal(report.workConserving.eligibleTier2Count,2);
 assert.equal(report.workConserving.heldNonLockedCount,1);
 assert.equal(report.workConserving.wouldFireWorkConserving,true);
});

test('runIntakeCapSweep closes unclaimed over-cap PRs in enforce mode, skips claimed PRs, and respects maxClose',async()=>{
 const head2='2'.repeat(40);
 const head3='3'.repeat(40);
 const head4='4'.repeat(40);
 const validClaim=await makeSignedClaimBody({pr:602,head:head2});
 const github=makeMockGitHub({
  pullsByPr:{
   602:makeEventPr({number:602,authorId:6101,headSha:head2}),
   603:makeEventPr({number:603,authorId:6101,headSha:head3}),
   604:makeEventPr({number:604,authorId:6101,headSha:head4}),
  },
  commentsByPr:{
   602:[{id:7001,body:validClaim,user:{id:6101}}],
   603:[],
   604:[],
  },
 });
 const log=makeLog();
 const config=capConfig({OPEN_INTAKE_CAP:'enforce'});
 const openPrs=[
  {number:601,id:6010,createdAt:'2026-12-14T16:00:00Z',headSha:'1'.repeat(40),authorId:6101,authorLogin:'spammer',isDraft:false,isSubmission:true},
  {number:602,id:6020,createdAt:'2026-12-14T16:05:00Z',headSha:head2,authorId:6101,authorLogin:'spammer',isDraft:false,isSubmission:true},
  {number:603,id:6030,createdAt:'2026-12-14T16:10:00Z',headSha:head3,authorId:6101,authorLogin:'spammer',isDraft:false,isSubmission:true},
  {number:604,id:6040,createdAt:'2026-12-14T16:15:00Z',headSha:head4,authorId:6101,authorLogin:'spammer',isDraft:false,isSubmission:true},
 ];
 const res=await runIntakeCapSweep({
  github,
  problem,
  config,
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:[]}),
  maxClose:1,
  now:NOW,
  log,
 });
 assert.equal(res.action,'enforce');
 assert.deepEqual(res.closed,[603]);
 assert.equal(res.skippedClaimed,1);
 assert.equal(res.skippedByLimit,1);
 assert.equal(res.distinctUncreditedAccounts24h,1);
 const posts=github.calls.filter(c=>c.method==='POST');
 assert.equal(posts.length,1);
 assert.equal(posts[0].url,'/issues/603/comments');
 assert.match(posts[0].body.body,/open-mathematics-cap-close/);
 assert.match(posts[0].body.body,/Closed: this account has \*\*4\*\* open submissions on this track and its limit is \*\*1\*\*\./);
 const patches=github.calls.filter(c=>c.method==='PATCH');
 assert.equal(patches.length,1);
 assert.equal(patches[0].url,'/pulls/603');
 assert.ok(log.logs.some(line=>{
  const parsed=JSON.parse(line);
  return parsed.event==='intake-cap-sweep'&&parsed.distinctUncreditedAccounts24h===1&&parsed.closed===1;
 }));
});

test('runIntakeCapSweep logs only in report mode and skips on low GraphQL rate limit',async()=>{
 const openPrs=[
  {number:701,id:7010,createdAt:'2026-12-14T16:00:00Z',headSha:'1'.repeat(40),authorId:7101,authorLogin:'u1',isDraft:false,isSubmission:true},
  {number:702,id:7020,createdAt:'2026-12-14T16:05:00Z',headSha:'2'.repeat(40),authorId:7101,authorLogin:'u1',isDraft:false,isSubmission:true},
 ];

 // Report mode: no comments, no closes.
 const ghReport=makeMockGitHub();
 const logReport=makeLog();
 const reportRes=await runIntakeCapSweep({
  github:ghReport,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'report'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log:logReport,
 });
 assert.equal(reportRes.action,'report');
 assert.deepEqual(reportRes.closed,[]);
 assert.equal(reportRes.reported.length,1);
 assert.equal(reportRes.reported[0].pr,702);
 assert.equal(reportRes.distinctUncreditedAccounts24h,1);
 assert.equal(ghReport.calls.length,0);

 // Low GraphQL rate limit: fail open immediately before listing PRs.
 const ghLow=makeMockGitHub();
 ghLow.token='test-token';
 ghLow.graphql=async()=>({rateLimit:{remaining:MIN_GRAPHQL_RATE_LIMIT_REMAINING-1,limit:5000,resetAt:'2026-12-14T19:00:00Z'}});
 const logLow=makeLog();
 const lowRes=await runIntakeCapSweep({
  github:ghLow,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>{throw Error('should not list PRs when GraphQL budget is low');},
  readIndex:async()=>{throw Error('should not read index when GraphQL budget is low');},
  now:NOW,
  log:logLow,
 });
 assert.equal(lowRes.action,'skip-rate-limit');
 assert.equal(lowRes.rateLimit.remaining,499);
 assert.equal(ghLow.calls.length,0);
 assert.ok(logLow.warns.some(w=>w.includes('remaining=499')));
});

test('hasNewerClaimOrCommand detects newer claim/retry/process comments and fails closed on truncation or malformed pages',async()=>{
 const gh=makeMockGitHub({
  commentsByPr:{
   801:[
    {id:100,body:'Open-Mathematics-Claim: old'},
    {id:105,body:'Just a regular discussion comment'},
   ],
   802:[
    {id:100,body:'Open-Mathematics-Claim: old'},
    {id:101,body:'Open-Mathematics-Claim: new'},
   ],
   803:[
    {id:100,body:'Open-Mathematics-Claim: old'},
    {id:102,body:'Open-Mathematics-Retry: retry-payload'},
   ],
   804:[
    {id:100,body:'Open-Mathematics-Claim: old'},
    {id:103,body:'Open-Mathematics-Process: force'},
   ],
  },
 });
 assert.equal(await hasNewerClaimOrCommand(gh,{number:801},{afterCommentId:100}),false);
 assert.equal(await hasNewerClaimOrCommand(gh,{number:802},{afterCommentId:100}),true);
 assert.equal(await hasNewerClaimOrCommand(gh,{number:803},{afterCommentId:100}),true);
 assert.equal(await hasNewerClaimOrCommand(gh,{number:804},{afterCommentId:100}),true);

 // Truncated pagination (full 100-item pages up to maxPages) fails closed -> true.
 const fullPage=Array.from({length:100},(_,i)=>({id:i+1,body:'plain comment'}));
 const ghTruncated={
  async request(){return fullPage;},
 };
 assert.equal(await hasNewerClaimOrCommand(ghTruncated,{number:805},{afterCommentId:50,maxPages:2}),true);

 // Malformed response fails closed -> true.
 const ghMalformed={
  async request(){return {not:'an-array'};},
 };
 assert.equal(await hasNewerClaimOrCommand(ghMalformed,{number:806},{afterCommentId:50}),true);
});

test('runIntakeCapSweep terminal backlog flush closes >=1h qualifying failures, skips <1h / checker-limit / state, and logs only in report mode',async()=>{
 const oldTime=new Date(NOW-TERMINAL_BACKLOG_MIN_AGE_MS-60_000).toISOString();
 const recentTime=new Date(NOW-TERMINAL_BACKLOG_MIN_AGE_MS+60_000).toISOString();
 const h1='1'.repeat(40),h2='2'.repeat(40),h3='3'.repeat(40),h4='4'.repeat(40),h5='5'.repeat(40),h6='6'.repeat(40);
 const openPrs=[
  {number:901,id:9010,createdAt:'2026-12-14T10:00:00Z',headSha:h1,authorId:9101,authorLogin:'u1',isDraft:false,isSubmission:true},
  {number:902,id:9020,createdAt:'2026-12-14T10:01:00Z',headSha:h2,authorId:9102,authorLogin:'u2',isDraft:false,isSubmission:true},
  {number:903,id:9030,createdAt:'2026-12-14T10:02:00Z',headSha:h3,authorId:9103,authorLogin:'u3',isDraft:false,isSubmission:true},
  {number:904,id:9040,createdAt:'2026-12-14T10:03:00Z',headSha:h4,authorId:9104,authorLogin:'u4',isDraft:false,isSubmission:true},
  {number:905,id:9050,createdAt:'2026-12-14T10:04:00Z',headSha:h5,authorId:9105,authorLogin:'u5',isDraft:false,isSubmission:true},
  {number:906,id:9060,createdAt:'2026-12-14T10:05:00Z',headSha:h6,authorId:9106,authorLogin:'u6',isDraft:false,isSubmission:true},
 ];
 const indexEntries=[
  {id:'pr-901-111111111111-aaaaaaaaaaaa',pr:901,head:h1,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:1001,decidedAt:oldTime},
  {id:'pr-902-222222222222-bbbbbbbbbbbb',pr:902,head:h2,contract:CONTRACT,status:'rejected',failureKind:'jury-rejection',commentId:1002,decidedAt:oldTime},
  {id:'pr-903-333333333333-cccccccccccc',pr:903,head:h3,contract:CONTRACT,status:'invalid',failureKind:'intake-target',commentId:1003,decidedAt:oldTime},
  {id:'pr-904-444444444444-dddddddddddd',pr:904,head:h4,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:1004,decidedAt:recentTime},
  {id:'pr-905-555555555555-eeeeeeeeeeee',pr:905,head:h5,contract:CONTRACT,status:'invalid',failureKind:'checker-limit',commentId:1005,decidedAt:oldTime},
  {id:'pr-906-666666666666-ffffffffffff',pr:906,head:h6,contract:CONTRACT,status:'rejected',failureKind:'state',commentId:1006,decidedAt:oldTime},
 ];

 // Report mode: logs structured JSON, zero writes.
 const ghReport=makeMockGitHub();
 const logReport=makeLog();
 const repRes=await runIntakeCapSweep({
  github:ghReport,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'report'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:indexEntries}),
  now:NOW,
  log:logReport,
 });
 assert.deepEqual(repRes.terminalClosed,[]);
 assert.deepEqual(repRes.terminalReported.map(r=>r.pr),[901,902,903]);
 assert.equal(ghReport.calls.length,0);
 assert.ok(logReport.logs.some(line=>JSON.parse(line).event==='intake-cap-sweep-terminal'&&JSON.parse(line).pr===901));

 // Enforce mode: closes #901, #902, #903; skips #904 (<1h), #905 (checker-limit), #906 (state).
 const ghEnforce=makeMockGitHub({
  pullsByPr:{
   901:makeEventPr({number:901,headSha:h1}),
   902:makeEventPr({number:902,headSha:h2}),
   903:makeEventPr({number:903,headSha:h3}),
  },
  commentsByPr:{
   901:[{id:1001,body:'Open-Mathematics-Claim: orig'}],
   902:[{id:1002,body:'Open-Mathematics-Claim: orig'}],
   903:[{id:1003,body:'Open-Mathematics-Claim: orig'}],
  },
 });
 const enfRes=await runIntakeCapSweep({
  github:ghEnforce,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:indexEntries}),
  now:NOW,
  log:makeLog(),
 });
 assert.deepEqual(enfRes.terminalClosed,[901,902,903]);
 assert.deepEqual(enfRes.closed,[901,902,903]);
 const posts=ghEnforce.calls.filter(c=>c.method==='POST');
 assert.equal(posts.length,3);
 for(const post of posts){
  assert.match(post.body.body,/open-mathematics-terminal-close/);
  assert.match(post.body.body,/To submit a revised version, open a new pull request\./);
 }
 assert.deepEqual(ghEnforce.calls.filter(c=>c.method==='PATCH').map(c=>c.url),['/pulls/901','/pulls/902','/pulls/903']);
});

test('runIntakeCapSweep historical terminal row without failureKind reads report once, skips checker-limit (#950) & unreadable reports, closes proof-invalid',async()=>{
 const oldTime=new Date(NOW-TERMINAL_BACKLOG_MIN_AGE_MS-120_000).toISOString();
 const h950='a'.repeat(40),h951='b'.repeat(40),h952='c'.repeat(40);
 const openPrs=[
  {number:950,id:9500,createdAt:'2026-12-14T08:00:00Z',headSha:h950,authorId:9501,authorLogin:'alice',isDraft:false,isSubmission:true},
  {number:951,id:9510,createdAt:'2026-12-14T08:01:00Z',headSha:h951,authorId:9502,authorLogin:'bob',isDraft:false,isSubmission:true},
  {number:952,id:9520,createdAt:'2026-12-14T08:02:00Z',headSha:h952,authorId:9503,authorLogin:'carol',isDraft:false,isSubmission:true},
 ];
 const indexEntries=[
  {id:'pr-950-aaaaaaaaaaaa-111111111111',pr:950,head:h950,contract:CONTRACT,status:'invalid',commentId:2001,decidedAt:oldTime},
  {id:'pr-951-bbbbbbbbbbbb-222222222222',pr:951,head:h951,contract:CONTRACT,status:'invalid',commentId:2002,decidedAt:oldTime},
  {id:'pr-952-cccccccccccc-333333333333',pr:952,head:h952,contract:CONTRACT,status:'invalid',commentId:2003,decidedAt:oldTime},
 ];
 const reportReads=[];
 const reports={
  'reports/pr-950-aaaaaaaaaaaa-111111111111.json':{status:'invalid',error:'Full verifier timed out after 1800s'},
  'reports/pr-951-bbbbbbbbbbbb-222222222222.json':{status:'invalid',error:'Lean kernel type mismatch at theorem foo'},
 };
 const github=makeMockGitHub({
  pullsByPr:{
   950:makeEventPr({number:950,headSha:h950}),
   951:makeEventPr({number:951,headSha:h951}),
   952:makeEventPr({number:952,headSha:h952}),
  },
  commentsByPr:{
   951:[{id:2002,body:'Open-Mathematics-Claim: orig'}],
  },
 });
 const res=await runIntakeCapSweep({
  github,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:indexEntries}),
  readReport:async file=>{
   reportReads.push(file);
   if(file.includes('pr-952'))throw Error('GitHub 404');
   return reports[file]??null;
  },
  now:NOW,
  log:makeLog(),
 });
 assert.deepEqual(res.terminalClosed,[951]);
 assert.deepEqual(reportReads,[
  'reports/pr-950-aaaaaaaaaaaa-111111111111.json',
  'reports/pr-951-bbbbbbbbbbbb-222222222222.json',
  'reports/pr-952-cccccccccccc-333333333333.json',
 ]);
 assert.deepEqual(github.calls.filter(c=>c.method==='PATCH').map(c=>c.url),['/pulls/951']);
});

test('runIntakeCapSweep terminal backlog race re-check aborts close on head change or newer claim/retry/process comment',async()=>{
 const oldTime=new Date(NOW-TERMINAL_BACKLOG_MIN_AGE_MS-60_000).toISOString();
 const h1='1'.repeat(40),h2='2'.repeat(40),h3='3'.repeat(40),h4='4'.repeat(40);
 const openPrs=[
  {number:961,id:9610,createdAt:'2026-12-14T09:00:00Z',headSha:h1,authorId:9601,authorLogin:'u1',isDraft:false,isSubmission:true},
  {number:962,id:9620,createdAt:'2026-12-14T09:01:00Z',headSha:h2,authorId:9602,authorLogin:'u2',isDraft:false,isSubmission:true},
  {number:963,id:9630,createdAt:'2026-12-14T09:02:00Z',headSha:h3,authorId:9603,authorLogin:'u3',isDraft:false,isSubmission:true},
  {number:964,id:9640,createdAt:'2026-12-14T09:03:00Z',headSha:h4,authorId:9604,authorLogin:'u4',isDraft:false,isSubmission:true},
 ];
 const indexEntries=[
  {id:'pr-961-111111111111-aaaaaaaaaaaa',pr:961,head:h1,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:3001,decidedAt:oldTime},
  {id:'pr-962-222222222222-bbbbbbbbbbbb',pr:962,head:h2,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:3002,decidedAt:oldTime},
  {id:'pr-963-333333333333-cccccccccccc',pr:963,head:h3,contract:CONTRACT,status:'rejected',failureKind:'jury-rejection',commentId:3003,decidedAt:oldTime},
  {id:'pr-964-444444444444-dddddddddddd',pr:964,head:h4,contract:CONTRACT,status:'invalid',failureKind:'intake-static',commentId:3004,decidedAt:oldTime},
 ];
 const github=makeMockGitHub({
  pullsByPr:{
   // #961 force-pushed a new head commit.
   961:makeEventPr({number:961,headSha:'f'.repeat(40)}),
   962:makeEventPr({number:962,headSha:h2}),
   963:makeEventPr({number:963,headSha:h3}),
   964:makeEventPr({number:964,headSha:h4}),
  },
  commentsByPr:{
   961:[{id:3001,body:'Open-Mathematics-Claim: orig'}],
   962:[{id:3002,body:'Open-Mathematics-Claim: orig'},{id:3012,body:'Open-Mathematics-Claim: newer'}],
   963:[{id:3003,body:'Open-Mathematics-Claim: orig'},{id:3013,body:'Open-Mathematics-Retry: newer'}],
   964:[{id:3004,body:'Open-Mathematics-Claim: orig'},{id:3014,body:'Open-Mathematics-Process: newer'}],
  },
 });
 const res=await runIntakeCapSweep({
  github,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:indexEntries}),
  now:NOW,
  log:makeLog(),
 });
 assert.deepEqual(res.terminalClosed,[]);
 assert.equal(res.skippedStale,1);
 assert.equal(res.terminalSkippedRace,3);
 assert.equal(github.calls.filter(c=>c.method!=='GET').length,0);
});

test('Decision D3 paused-account held-claim close runs only in lockoutMode=enforce, paces checks, fails closed on true/throw, and closes un-registered claims',async()=>{
 const pausedAuthorId=9901;
 const pausedWallet='0x9999999999999999999999999999999999999999';
 const failingEntries=[1,2,3].map(i=>({
  id:`pr-${i}-${'a'.repeat(12)}-${'b'.repeat(12)}`,
  pr:i,
  contract:CONTRACT,
  status:'rejected',
  failureKind:'jury-rejection',
  githubAuthorId:pausedAuthorId,
  wallet:pausedWallet,
  decidedAt:`2026-12-14T17:0${i}:00Z`,
 }));

 // Build 12 Tier 2 held signed PRs for the paused account to verify MAX_D3_CONTRACT_CHECKS_PER_SWEEP (10) pacing.
 const totalPrs=MAX_D3_CONTRACT_CHECKS_PER_SWEEP+2;
 const openPrs=Array.from({length:totalPrs},(_,i)=>({
  number:1200+i,
  id:(1200+i)*10,
  createdAt:`2026-12-14T16:${String(i).padStart(2,'0')}:00Z`,
  headSha:String(i+1).padStart(40,'e'),
  authorId:pausedAuthorId,
  authorLogin:'paused-user',
  isDraft:false,
  isSubmission:true,
  hasSignedClaim:true,
  signedWallet:pausedWallet,
 }));
 const pullsByPr=Object.fromEntries(openPrs.map(p=>[p.number,makeEventPr({number:p.number,authorId:pausedAuthorId,headSha:p.headSha})]));

 // 1) lockoutMode=report: D3 must NOT run or call hasOnChainClaim.
 let reportCalls=0;
 const ghReport=makeMockGitHub({pullsByPr});
 const reportRes=await runIntakeCapSweep({
  github:ghReport,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'report'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:failingEntries}),
  hasOnChainClaim:async()=>{reportCalls++;return false;},
  now:NOW,
  log:makeLog(),
 });
 assert.equal(reportCalls,0);
 assert.deepEqual(reportRes.d3Closed,[]);
 assert.equal(ghReport.calls.filter(c=>c.method!=='GET').length,0);

 // 2) lockoutMode=enforce WITHOUT hasOnChainClaim callback: fail closed, zero writes.
 const ghNoCb=makeMockGitHub({pullsByPr});
 const noCbRes=await runIntakeCapSweep({
  github:ghNoCb,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:failingEntries}),
  now:NOW,
  log:makeLog(),
 });
 assert.deepEqual(noCbRes.d3Closed,[]);
 assert.equal(ghNoCb.calls.filter(c=>c.method!=='GET').length,0);

 // 3) lockoutMode=enforce WITH hasOnChainClaim:
 //    - PR #1200 returns true (on-chain) -> skipped (fail closed)
 //    - PR #1201 throws -> skipped (fail closed)
 //    - PRs #1202..#1209 return false -> closed (8 closed)
 //    - PRs #1210..#1211 -> skipped by MAX_D3_CONTRACT_CHECKS_PER_SWEEP (10)
 const checkedPrs=[];
 const ghEnforce=makeMockGitHub({pullsByPr});
 const enfRes=await runIntakeCapSweep({
  github:ghEnforce,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:failingEntries}),
  hasOnChainClaim:async({pr})=>{
   checkedPrs.push(pr.number);
   if(pr.number===1200)return true;
   if(pr.number===1201)throw Error('Studio RPC 429');
   return false;
  },
  maxClose:50,
  now:NOW,
  log:makeLog(),
 });
 assert.equal(enfRes.d3Checks,MAX_D3_CONTRACT_CHECKS_PER_SWEEP);
 assert.equal(checkedPrs.length,MAX_D3_CONTRACT_CHECKS_PER_SWEEP);
 assert.equal(enfRes.d3SkippedOnChain,2);
 assert.equal(enfRes.d3SkippedByCheckLimit,2);
 assert.deepEqual(enfRes.d3Closed,[1202,1203,1204,1205,1206,1207,1208,1209]);
 assert.deepEqual(enfRes.closed,[1202,1203,1204,1205,1206,1207,1208,1209]);
 const posts=ghEnforce.calls.filter(c=>c.method==='POST');
 assert.equal(posts.length,8);
 assert.match(posts[0].body.body,/open-mathematics-cap-close/);
 assert.match(posts[0].body.body,/a signed claim on a closed pull request cannot be reused/);
 assert.deepEqual(ghEnforce.calls.filter(c=>c.method==='PATCH').map(c=>c.url),enfRes.d3Closed.map(n=>`/pulls/${n}`));
});

test('Decision D3 fails closed on undefined/null hasOnChainClaim and aborts on newer command before check or between POST and PATCH',async()=>{
 const pausedAuthorId=9911;
 const pausedWallet='0x8888888888888888888888888888888888888888';
 const failingEntries=[1,2,3].map(i=>({
  id:`pr-${i}-${'a'.repeat(12)}-${'b'.repeat(12)}`,
  pr:i,
  contract:CONTRACT,
  status:'rejected',
  failureKind:'jury-rejection',
  githubAuthorId:pausedAuthorId,
  wallet:pausedWallet,
  decidedAt:`2026-12-14T17:0${i}:00Z`,
 }));
 const h1='1'.repeat(40),h2='2'.repeat(40),h3='3'.repeat(40),h4='4'.repeat(40);
 const openPrs=[
  {number:1301,id:13010,createdAt:'2026-12-14T16:00:00Z',headSha:h1,authorId:pausedAuthorId,authorLogin:'p',isDraft:false,isSubmission:true,hasSignedClaim:true,signedWallet:pausedWallet,claimCommentId:4001},
  {number:1302,id:13020,createdAt:'2026-12-14T16:01:00Z',headSha:h2,authorId:pausedAuthorId,authorLogin:'p',isDraft:false,isSubmission:true,hasSignedClaim:true,signedWallet:pausedWallet,claimCommentId:4002},
  {number:1303,id:13030,createdAt:'2026-12-14T16:02:00Z',headSha:h3,authorId:pausedAuthorId,authorLogin:'p',isDraft:false,isSubmission:true,hasSignedClaim:true,signedWallet:pausedWallet,claimCommentId:4003},
  {number:1304,id:13040,createdAt:'2026-12-14T16:03:00Z',headSha:h4,authorId:pausedAuthorId,authorLogin:'p',isDraft:false,isSubmission:true,hasSignedClaim:true,signedWallet:pausedWallet,claimCommentId:4004},
 ];
 const commentsByPr={
  1301:[{id:4001,body:'Open-Mathematics-Claim: orig'}],
  1302:[{id:4002,body:'Open-Mathematics-Claim: orig'}],
  // #1303 already has a newer retry command before hasOnChainClaim runs.
  1303:[{id:4003,body:'Open-Mathematics-Claim: orig'},{id:4013,body:'Open-Mathematics-Retry: newer'}],
  // #1304 receives a newer claim command right after POST comment (before PATCH).
  1304:[{id:4004,body:'Open-Mathematics-Claim: orig'}],
 };
 const pullsByPr={
  1301:makeEventPr({number:1301,authorId:pausedAuthorId,headSha:h1}),
  1302:makeEventPr({number:1302,authorId:pausedAuthorId,headSha:h2}),
  1303:makeEventPr({number:1303,authorId:pausedAuthorId,headSha:h3}),
  1304:makeEventPr({number:1304,authorId:pausedAuthorId,headSha:h4}),
 };
 const baseGh=makeMockGitHub({pullsByPr,commentsByPr});
 const github={
  repository:REPO,
  calls:baseGh.calls,
  async request(url,opts={}){
   const res=await baseGh.request(url,opts);
   if(opts.method==='POST'&&url==='/issues/1304/comments'){
    commentsByPr[1304].push({id:4099,body:'Open-Mathematics-Claim: race-after-post'});
   }
   return res;
  },
 };
 const checkedPrs=[];
 const res=await runIntakeCapSweep({
  github,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_FAILURE_LOCKOUT:'enforce'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:failingEntries}),
  hasOnChainClaim:async({pr})=>{
   checkedPrs.push(pr.number);
   if(pr.number===1301)return undefined;
   if(pr.number===1302)return null;
   return false;
  },
  now:NOW,
  log:makeLog(),
 });
 // #1303 skipped BEFORE hasOnChainClaim; #1301 (undefined) & #1302 (null) fail closed; #1304 aborted after POST before PATCH.
 assert.deepEqual(checkedPrs,[1301,1302,1304]);
 assert.deepEqual(res.d3Closed,[]);
 assert.equal(res.d3SkippedOnChain,2);
 assert.equal(res.d3SkippedRace,2);
 assert.equal(github.calls.filter(c=>c.method==='PATCH').length,0);
});

test('runIntakeCapSweep terminal backlog flush skips PATCH when a newer command arrives between POST and PATCH',async()=>{
 const oldTime=new Date(NOW-TERMINAL_BACKLOG_MIN_AGE_MS-60_000).toISOString();
 const h1='a'.repeat(40);
 const openPrs=[
  {number:1401,id:14010,createdAt:'2026-12-14T09:00:00Z',headSha:h1,authorId:1401,authorLogin:'u1',isDraft:false,isSubmission:true},
 ];
 const indexEntries=[
  {id:'pr-1401-aaaaaaaaaaaa-111111111111',pr:1401,head:h1,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:5001,decidedAt:oldTime},
 ];
 const commentsByPr={
  1401:[{id:5001,body:'Open-Mathematics-Claim: orig'}],
 };
 const baseGh=makeMockGitHub({
  pullsByPr:{1401:makeEventPr({number:1401,headSha:h1})},
  commentsByPr,
 });
 const github={
  repository:REPO,
  calls:baseGh.calls,
  async request(url,opts={}){
   const res=await baseGh.request(url,opts);
   if(opts.method==='POST'&&url==='/issues/1401/comments'){
    commentsByPr[1401].push({id:5099,body:'Open-Mathematics-Retry: arrived-mid-close'});
   }
   return res;
  },
 };
 const res=await runIntakeCapSweep({
  github,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:indexEntries}),
  now:NOW,
  log:makeLog(),
 });
 assert.deepEqual(res.terminalClosed,[]);
 assert.equal(res.terminalSkippedRace,1);
 assert.equal(github.calls.filter(c=>c.method==='POST').length,1);
 assert.equal(github.calls.filter(c=>c.method==='PATCH').length,0);
});

test('currentResearchHead rejects merged PRs even if state is reported open',async()=>{
 const h='c'.repeat(40);
 const gh=makeMockGitHub({
  pullsByPr:{
   1501:{...makeEventPr({number:1501,headSha:h}),merged:true},
   1502:{...makeEventPr({number:1502,headSha:h}),merged:false},
  },
 });
 assert.equal(await currentResearchHead(gh,{number:1501,headSha:h},'research'),false);
 assert.equal(await currentResearchHead(gh,{number:1502,headSha:h},'research'),true);
});

test('runIntakeCapSweep terminal backlog map overrides older proof-invalid with newer expired or superseded entry on same (pr, head)',async()=>{
 const olderTime=new Date(NOW-TERMINAL_BACKLOG_MIN_AGE_MS-180_000).toISOString();
 const newerTime=new Date(NOW-TERMINAL_BACKLOG_MIN_AGE_MS-60_000).toISOString();
 const h1='1'.repeat(40),h2='2'.repeat(40),h3='3'.repeat(40);
 const openPrs=[
  {number:1601,id:16010,createdAt:'2026-12-14T08:00:00Z',headSha:h1,authorId:1601,authorLogin:'u1',isDraft:false,isSubmission:true},
  {number:1602,id:16020,createdAt:'2026-12-14T08:01:00Z',headSha:h2,authorId:1602,authorLogin:'u2',isDraft:false,isSubmission:true},
  {number:1603,id:16030,createdAt:'2026-12-14T08:02:00Z',headSha:h3,authorId:1603,authorLogin:'u3',isDraft:false,isSubmission:true},
 ];
 const indexEntries=[
  // #1601: older proof-invalid overridden by newer expired entry -> must NOT close
  {id:'pr-1601-111111111111-aaaaaaaaaaaa',pr:1601,head:h1,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:6001,decidedAt:olderTime},
  {id:'pr-1601-111111111111-bbbbbbbbbbbb',pr:1601,head:h1,contract:CONTRACT,status:'expired',commentId:6011,decidedAt:newerTime},
  // #1602: older proof-invalid overridden by newer superseded entry -> must NOT close
  {id:'pr-1602-222222222222-aaaaaaaaaaaa',pr:1602,head:h2,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:6002,decidedAt:olderTime},
  {id:'pr-1602-222222222222-bbbbbbbbbbbb',pr:1602,head:h2,contract:CONTRACT,status:'rejected',superseded:true,commentId:6012,decidedAt:newerTime},
  // #1603: older proof-invalid overridden by newer checker-limit entry -> must NOT close
  {id:'pr-1603-333333333333-aaaaaaaaaaaa',pr:1603,head:h3,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:6003,decidedAt:olderTime},
  {id:'pr-1603-333333333333-bbbbbbbbbbbb',pr:1603,head:h3,contract:CONTRACT,status:'invalid',failureKind:'checker-limit',commentId:6013,decidedAt:newerTime},
 ];
 const github=makeMockGitHub({
  pullsByPr:{
   1601:makeEventPr({number:1601,headSha:h1}),
   1602:makeEventPr({number:1602,headSha:h2}),
   1603:makeEventPr({number:1603,headSha:h3}),
  },
 });
 const res=await runIntakeCapSweep({
  github,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:indexEntries}),
  now:NOW,
  log:makeLog(),
 });
 assert.deepEqual(res.terminalClosed,[]);
 assert.equal(github.calls.filter(c=>c.method!=='GET').length,0);
});

test('Part D: isPostRolloutSubmission grandfathers unset cutoff, missing timestamps, and strictly pre-rollout PR+claim',()=>{
 const cutoff=Date.parse('2026-12-14T23:28:30Z');
 assert.equal(isPostRolloutSubmission({pr:{createdAt:'2026-12-15T00:00:00Z'},claimInfo:{commentCreatedAt:'2026-12-15T00:00:30Z'},cutoffMs:null}),false);
 assert.equal(isPostRolloutSubmission({pr:{},claimInfo:{},cutoffMs:cutoff}),false);
 assert.equal(isPostRolloutSubmission({pr:{createdAt:'2026-12-14T23:28:29Z'},claimInfo:{commentCreatedAt:'2026-12-14T23:28:29Z'},cutoffMs:cutoff}),false);
 assert.equal(isPostRolloutSubmission({pr:{createdAt:'2026-12-14T23:28:30Z'},claimInfo:{commentCreatedAt:'2026-12-14T23:20:00Z'},cutoffMs:cutoff}),true);
 assert.equal(isPostRolloutSubmission({pr:{createdAt:'2026-12-14T20:00:00Z'},claimInfo:{commentCreatedAt:'2026-12-14T23:28:30Z'},cutoffMs:cutoff}),true);
});

test('Part D: evaluateOpenPrCap closes post-rollout over-cap PR even after 25s signed claim, while grandfathering pre-rollout and unset cutoff',async()=>{
 const cutoffIso='2026-12-14T23:28:30Z';
 const postNow=Date.parse('2026-12-15T00:10:00Z');
 const headSha='a'.repeat(40);
 const validBody2050=await makeSignedClaimBody({pr:2050,head:headSha});
 const validBody2051=await makeSignedClaimBody({pr:2051,head:headSha});

 // 1) Post-rollout PR (#2050) posts signed claim 25s after opening -> IS CLOSED!
 const ghPost=makeMockGitHub({
  pullsByPr:{2050:makeEventPr({number:2050,authorId:20501,headSha,createdAt:'2026-12-15T00:00:00Z'})},
  commentsByPr:{2050:[{id:91001,body:validBody2050,created_at:'2026-12-15T00:00:25Z',user:{id:20501}}]},
 });
 const postRes=await evaluateOpenPrCap({
  github:ghPost,
  problem,
  pr:makeEventPr({number:2050,authorId:20501,headSha,createdAt:'2026-12-15T00:00:00Z'}),
  config:capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_LOCKOUT_SINCE:cutoffIso}),
  listOpenPrs:async()=>({
   prs:[{number:2049,id:20490,createdAt:'2026-12-14T20:00:00Z',headSha:'b'.repeat(40),authorId:20501,authorLogin:'bot',isDraft:false,isSubmission:true}],
   truncated:false,
  }),
  readIndex:async()=>({entries:[]}),
  readReport:async()=>null,
  now:postNow,
  log:makeLog(),
 });
 assert.equal(postRes.action,'closed');
 assert.equal(postRes.claimed,true);
 assert.doesNotMatch(postRes.comment,/reopen/i);
 assert.match(postRes.comment,/open a new pull request \(a signed claim on a closed pull request cannot be reused\)/);
 assert.equal(ghPost.calls.filter(c=>c.method==='PATCH').length,1);

 // 2) Pre-rollout PR (#2051) with pre-rollout signed claim -> grandfathered, NOT closed.
 const ghPre=makeMockGitHub({
  pullsByPr:{2051:makeEventPr({number:2051,authorId:20501,headSha,createdAt:'2026-12-14T22:00:00Z'})},
  commentsByPr:{2051:[{id:91002,body:validBody2051,created_at:'2026-12-14T22:01:00Z',user:{id:20501}}]},
 });
 const preRes=await evaluateOpenPrCap({
  github:ghPre,
  problem,
  pr:makeEventPr({number:2051,authorId:20501,headSha,createdAt:'2026-12-14T22:00:00Z'}),
  config:capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_LOCKOUT_SINCE:cutoffIso}),
  listOpenPrs:async()=>({
   prs:[{number:2049,id:20490,createdAt:'2026-12-14T20:00:00Z',headSha:'b'.repeat(40),authorId:20501,authorLogin:'bot',isDraft:false,isSubmission:true}],
   truncated:false,
  }),
  readIndex:async()=>({entries:[]}),
  readReport:async()=>null,
  now:postNow,
  log:makeLog(),
 });
 assert.equal(preRes.action,'skip-claimed');
 assert.equal(preRes.skipReason,'pre-rollout-grandfathered');
 assert.equal(ghPre.calls.filter(c=>c.method!=='GET').length,0);

 // 3) OPEN_INTAKE_LOCKOUT_SINCE unset -> backward-compatible: signed claim NOT closed.
 const ghUnset=makeMockGitHub({
  pullsByPr:{2050:makeEventPr({number:2050,authorId:20501,headSha,createdAt:'2026-12-15T00:00:00Z'})},
  commentsByPr:{2050:[{id:91001,body:validBody2050,created_at:'2026-12-15T00:00:25Z',user:{id:20501}}]},
 });
 const unsetRes=await evaluateOpenPrCap({
  github:ghUnset,
  problem,
  pr:makeEventPr({number:2050,authorId:20501,headSha,createdAt:'2026-12-15T00:00:00Z'}),
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>({
   prs:[{number:2049,id:20490,createdAt:'2026-12-14T20:00:00Z',headSha:'b'.repeat(40),authorId:20501,authorLogin:'bot',isDraft:false,isSubmission:true}],
   truncated:false,
  }),
  readIndex:async()=>({entries:[]}),
  readReport:async()=>null,
  now:postNow,
  log:makeLog(),
 });
 assert.equal(unsetRes.action,'skip-claimed');
 assert.equal(ghUnset.calls.filter(c=>c.method!=='GET').length,0);
});

test('Part D: runIntakeCapSweep closes pre-rollout PR with post-rollout signed claim and fails closed on Tier-1 index, saved journal, on-chain check, or 300+ truncated comments',async()=>{
 const cutoffIso='2026-12-14T23:28:30Z';
 const postNow=Date.parse('2026-12-15T00:20:00Z');
 const h1='1'.repeat(40),h2='2'.repeat(40),h3='3'.repeat(40),h4='4'.repeat(40),h5='5'.repeat(40),h6='6'.repeat(40),h7='7'.repeat(40);
 const claim2=await makeSignedClaimBody({pr:2102,head:h2});
 const claim3=await makeSignedClaimBody({pr:2103,head:h3});
 const claim4=await makeSignedClaimBody({pr:2104,head:h4});
 const claim5=await makeSignedClaimBody({pr:2105,head:h5});
 const claim6=await makeSignedClaimBody({pr:2106,head:h6});
 const claimDigest5=claim5.match(/^Open-Mathematics-Claim: ([a-f0-9]{64})/)[1];

 const openPrs=[
  // #2101 uses the account's 1 slot
  {number:2101,id:21010,createdAt:'2026-12-14T18:00:00Z',headSha:h1,authorId:21001,authorLogin:'bot',isDraft:false,isSubmission:true},
  // #2102: pre-rollout PR with pre-rollout claim -> grandfathered, NOT closed
  {number:2102,id:21020,createdAt:'2026-12-14T19:00:00Z',headSha:h2,authorId:21001,authorLogin:'bot',isDraft:false,isSubmission:true},
  // #2103: pre-rollout PR that got a NEW post-rollout signed claim -> CLOSED!
  {number:2103,id:21030,createdAt:'2026-12-14T19:30:00Z',headSha:h3,authorId:21001,authorLogin:'bot',isDraft:false,isSubmission:true},
  // #2104: post-rollout PR with Tier-1 index entry -> PROTECTED, NOT closed
  {number:2104,id:21040,createdAt:'2026-12-15T00:01:00Z',headSha:h4,authorId:21001,authorLogin:'bot',isDraft:false,isSubmission:true},
  // #2105: post-rollout PR with saved reports/<claimDigest>.json journal -> PROTECTED, NOT closed
  {number:2105,id:21050,createdAt:'2026-12-15T00:02:00Z',headSha:h5,authorId:21001,authorLogin:'bot',isDraft:false,isSubmission:true},
  // #2106: post-rollout PR where hasOnChainClaim returns true -> PROTECTED, NOT closed
  {number:2106,id:21060,createdAt:'2026-12-15T00:03:00Z',headSha:h6,authorId:21001,authorLogin:'bot',isDraft:false,isSubmission:true},
  // #2107: post-rollout PR with 300+ truncated comments -> PROTECTED (fail closed), NOT closed
  {number:2107,id:21070,createdAt:'2026-12-15T00:04:00Z',headSha:h7,authorId:21001,authorLogin:'bot',isDraft:false,isSubmission:true},
 ];
 const fullCommentPage=Array.from({length:100},(_,i)=>({id:70000+i,body:'plain comment',user:{id:21001}}));
 const baseGh=makeMockGitHub({
  pullsByPr:Object.fromEntries(openPrs.map(p=>[p.number,makeEventPr({number:p.number,authorId:21001,headSha:p.headSha,createdAt:p.createdAt})])),
  commentsByPr:{
   2102:[{id:80002,body:claim2,created_at:'2026-12-14T20:00:00Z',user:{id:21001}}],
   2103:[{id:80003,body:claim3,created_at:'2026-12-15T00:05:00Z',user:{id:21001}}],
   2104:[{id:80004,body:claim4,created_at:'2026-12-15T00:06:00Z',user:{id:21001}}],
   2105:[{id:80005,body:claim5,created_at:'2026-12-15T00:07:00Z',user:{id:21001}}],
   2106:[{id:80006,body:claim6,created_at:'2026-12-15T00:08:00Z',user:{id:21001}}],
  },
 });
 const github={
  repository:REPO,
  calls:baseGh.calls,
  async request(url,opts={}){
   if((!opts.method||opts.method==='GET')&&url.startsWith('/issues/2107/comments'))return fullCommentPage;
   return baseGh.request(url,opts);
  },
 };
 const res=await runIntakeCapSweep({
  github,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_LOCKOUT_SINCE:cutoffIso}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({
   entries:[
    {id:`pr-2104-${h4.slice(0,12)}-aaaaaaaaaaaa`,pr:2104,head:h4,contract:CONTRACT,status:'submitted',githubAuthorId:21001,updatedAt:'2026-12-15T00:07:00Z'},
   ],
  }),
  readReport:async file=>{
   if(file===`reports/${claimDigest5}.json`)return {status:'verifying',pr:2105};
   return null;
  },
  hasOnChainClaim:async({pr})=>pr.number===2106?true:false,
  now:postNow,
  log:makeLog(),
 });
 assert.deepEqual(res.closed,[2103]);
 assert.equal(res.closedPostRolloutClaimed,1);
 assert.equal(res.skippedClaimed,4); // #2102 grandfathered, #2105 saved journal, #2106 on-chain, #2107 truncated comments (#2104 is Tier 1 so skipped before loop)
 const posts=github.calls.filter(c=>c.method==='POST');
 assert.equal(posts.length,1);
 assert.equal(posts[0].url,'/issues/2103/comments');
 assert.doesNotMatch(posts[0].body.body,/reopen/i);
 assert.match(posts[0].body.body,/a signed claim on a closed pull request cannot be reused/);
 assert.deepEqual(github.calls.filter(c=>c.method==='PATCH').map(c=>c.url),['/pulls/2103']);
});

test('Bug 1 (sweep): terminal backlog flush closes PRs with Open-Mathematics-Process: <C> and pre-verdict Retry, but skips Process: <C+1> or newer Claim',async()=>{
 const decidedIso=new Date(NOW-TERMINAL_BACKLOG_MIN_AGE_MS-60_000).toISOString();
 const preVerdictIso=new Date(NOW-TERMINAL_BACKLOG_MIN_AGE_MS-120_000).toISOString();
 const h1='1'.repeat(40),h2='2'.repeat(40),h3='3'.repeat(40);
 const openPrs=[
  {number:2201,id:22010,createdAt:'2026-12-14T08:00:00Z',headSha:h1,authorId:22001,authorLogin:'u1',isDraft:false,isSubmission:true},
  {number:2202,id:22020,createdAt:'2026-12-14T08:01:00Z',headSha:h2,authorId:22002,authorLogin:'u2',isDraft:false,isSubmission:true},
  {number:2203,id:22030,createdAt:'2026-12-14T08:02:00Z',headSha:h3,authorId:22003,authorLogin:'u3',isDraft:false,isSubmission:true},
 ];
 const indexEntries=[
  {id:'pr-2201-111111111111-aaaaaaaaaaaa',pr:2201,head:h1,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:5000,decidedAt:decidedIso},
  {id:'pr-2202-222222222222-bbbbbbbbbbbb',pr:2202,head:h2,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:5100,decidedAt:decidedIso},
  {id:'pr-2203-333333333333-cccccccccccc',pr:2203,head:h3,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:5200,decidedAt:decidedIso},
 ];
 const github=makeMockGitHub({
  pullsByPr:{
   2201:makeEventPr({number:2201,headSha:h1}),
   2202:makeEventPr({number:2202,headSha:h2}),
   2203:makeEventPr({number:2203,headSha:h3}),
  },
  commentsByPr:{
   // #2201: has Open-Mathematics-Process: 5000 (target <= afterCommentId) and pre-verdict Retry -> SHOULD CLOSE!
   2201:[
    {id:5000,body:'Open-Mathematics-Claim: orig',created_at:preVerdictIso},
    {id:5001,body:'Open-Mathematics-Process: 5000',created_at:preVerdictIso},
    {id:5002,body:'Open-Mathematics-Retry: 5000 0x'+('a'.repeat(64)),created_at:preVerdictIso},
   ],
   // #2202: has Open-Mathematics-Process: 5101 (target > afterCommentId) -> MUST SKIP!
   2202:[
    {id:5100,body:'Open-Mathematics-Claim: orig',created_at:preVerdictIso},
    {id:5105,body:'Open-Mathematics-Process: 5101',created_at:decidedIso},
   ],
   // #2203: has newer Open-Mathematics-Claim -> MUST SKIP!
   2203:[
    {id:5200,body:'Open-Mathematics-Claim: orig',created_at:preVerdictIso},
    {id:5205,body:'Open-Mathematics-Claim: newer',created_at:decidedIso},
   ],
  },
 });
 const res=await runIntakeCapSweep({
  github,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:indexEntries}),
  now:NOW,
  log:makeLog(),
 });
 assert.deepEqual(res.terminalClosed,[2201]);
 assert.equal(res.terminalSkippedRace,2);
 assert.deepEqual(github.calls.filter(c=>c.method==='PATCH').map(c=>c.url),['/pulls/2201']);
});

test('Bug 2 (sweep): breaks immediately on GITHUB_RATE_LIMIT instead of hammering remaining PRs',async()=>{
 const openPrs=Array.from({length:6},(_,i)=>({
  number:2300+i,
  id:(2300+i)*10,
  createdAt:`2026-12-14T16:0${i}:00Z`,
  headSha:String(i+1).padStart(40,'a'),
  authorId:23001,
  authorLogin:'spammer',
  isDraft:false,
  isSubmission:true,
 }));
 let requestCount=0;
 const github={
  repository:REPO,
  async request(url){
   requestCount++;
   if(url.startsWith('/pulls/2301/files')){
    const err=Error('GitHub 403 rate limit');
    err.code='GITHUB_RATE_LIMIT';
    throw err;
   }
   return [];
  },
 };
 const res=await runIntakeCapSweep({
  github,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:[]}),
  now:NOW,
  log:makeLog(),
 });
 assert.equal(res.restBudgetStopped,true);
 assert.equal(res.errors.length,1);
 assert.equal(res.errors[0].pr,2301);
 assert.equal(requestCount,1);
 assert.deepEqual(res.closed,[]);
});

test('Bug 2 (sweep): skips sweep at startup on low REST quota and stops mid-sweep when coreQuota drops below minRestRemaining',async()=>{
 assert.equal(MIN_REST_RATE_LIMIT_REMAINING,800);
 assert.equal(DEFAULT_SWEEP_MAX_PROBES,120);

 // 1) Startup REST rate-limit check via /rate_limit fetcher skips before listing PRs.
 const ghLowStart={
  repository:REPO,
  token:'test-token',
  fetcher:async()=>({
   ok:true,
   async json(){return {resources:{core:{remaining:MIN_REST_RATE_LIMIT_REMAINING-1,limit:5000,reset:1797300000}}};},
  }),
 };
 const rl=await readRestRateLimit(ghLowStart);
 assert.equal(rl.remaining,MIN_REST_RATE_LIMIT_REMAINING-1);
 const startRes=await runIntakeCapSweep({
  github:ghLowStart,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>{throw Error('should not list PRs when REST quota is low');},
  readIndex:async()=>{throw Error('should not read index when REST quota is low');},
  now:NOW,
  log:makeLog(),
 });
 assert.equal(startRes.action,'skip-rate-limit');
 assert.equal(startRes.restRateLimit.remaining,799);

 // 2) Mid-sweep stop when github.coreQuota().remaining drops below minRestRemaining.
 const openPrs=Array.from({length:5},(_,i)=>({
  number:2400+i,
  id:(2400+i)*10,
  createdAt:`2026-12-14T16:0${i}:00Z`,
  headSha:String(i+1).padStart(40,'b'),
  authorId:24001,
  authorLogin:'u',
  isDraft:false,
  isSubmission:true,
 }));
 let remaining=805;
 const baseGh=makeMockGitHub({
  pullsByPr:Object.fromEntries(openPrs.map(p=>[p.number,makeEventPr({number:p.number,authorId:24001,headSha:p.headSha})])),
 });
 const ghMid={
  repository:REPO,
  calls:baseGh.calls,
  coreQuota(){return {remaining,limit:5000,reset:1797300000};},
  async request(url,opts={}){
   remaining-=3; // After closing 1 PR (multiple REST calls), remaining drops below 800.
   return baseGh.request(url,opts);
  },
 };
 const midRes=await runIntakeCapSweep({
  github:ghMid,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce'}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({entries:[]}),
  minRestRemaining:800,
  now:NOW,
  log:makeLog(),
 });
 assert.equal(midRes.restBudgetStopped,true);
 assert.deepEqual(midRes.closed,[2401]);
});

test('Bug 2 (sweep): prioritizes postRolloutInFlight and terminal backlog ahead of preRolloutInFlight and caps pre-rollout probes at maxProbes',async()=>{
 const cutoffIso='2026-12-14T23:28:30Z';
 const postNow=Date.parse('2026-12-15T02:00:00Z');
 const oldTerminalIso=new Date(postNow-TERMINAL_BACKLOG_MIN_AGE_MS-60_000).toISOString();
 const hPost='a'.repeat(40),hTerm='b'.repeat(40);
 const prePrs=Array.from({length:4},(_,i)=>({
  number:2501+i,
  id:(2501+i)*10,
  createdAt:`2026-12-14T19:0${i}:00Z`,
  headSha:String(i+1).padStart(40,'c'),
  authorId:25001,
  authorLogin:'bot',
  isDraft:false,
  isSubmission:true,
 }));
 const postPr={
  number:2510,
  id:25100,
  createdAt:'2026-12-15T00:10:00Z',
  headSha:hPost,
  authorId:25001,
  authorLogin:'bot',
  isDraft:false,
  isSubmission:true,
 };
 const termPr={
  number:2520,
  id:25200,
  createdAt:'2026-12-14T18:00:00Z',
  headSha:hTerm,
  authorId:25002,
  authorLogin:'other',
  isDraft:false,
  isSubmission:true,
 };
 const openPrs=[...prePrs,postPr,termPr];
 const preClaim2502=await makeSignedClaimBody({pr:2502,head:prePrs[1].headSha});
 const preClaim2503=await makeSignedClaimBody({pr:2503,head:prePrs[2].headSha});
 const preClaim2504=await makeSignedClaimBody({pr:2504,head:prePrs[3].headSha});
 const github=makeMockGitHub({
  pullsByPr:Object.fromEntries(openPrs.map(p=>[p.number,makeEventPr({number:p.number,authorId:p.authorId,headSha:p.headSha,createdAt:p.createdAt})])),
  commentsByPr:{
   2502:[{id:9001,body:preClaim2502,created_at:'2026-12-14T19:10:00Z',user:{id:25001}}],
   2503:[{id:9002,body:preClaim2503,created_at:'2026-12-14T19:11:00Z',user:{id:25001}}],
   2504:[{id:9003,body:preClaim2504,created_at:'2026-12-14T19:12:00Z',user:{id:25001}}],
   2510:[],
   2520:[{id:9020,body:'Open-Mathematics-Claim: orig',created_at:oldTerminalIso}],
  },
 });
 const res=await runIntakeCapSweep({
  github,
  problem,
  config:capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_LOCKOUT_SINCE:cutoffIso}),
  listOpenPrs:async()=>({prs:openPrs,truncated:false}),
  readIndex:async()=>({
   entries:[
    {id:`pr-2520-${hTerm.slice(0,12)}-aaaaaaaaaaaa`,pr:2520,head:hTerm,contract:CONTRACT,status:'invalid',failureKind:'proof-invalid',commentId:9020,decidedAt:oldTerminalIso},
   ],
  }),
  maxProbes:1,
  now:postNow,
  log:makeLog(),
 });
 // Stage 1 closes #2510 (post-rollout), Stage 2 closes #2520 (terminal backlog),
 // Stage 3 probes only 1 pre-rollout PR (#2502 -> grandfathered) and skips #2503 & #2504 by maxProbes=1!
 assert.deepEqual(res.closed,[2510,2520]);
 assert.deepEqual(res.terminalClosed,[2520]);
 assert.equal(res.probedCount,1);
 assert.equal(res.skippedByProbeLimit,2);
 assert.equal(res.skippedClaimed,1);
 // Verify #2503 and #2504 incurred ZERO REST calls.
 assert.equal(github.calls.some(c=>c.url.includes('/2503')||c.url.includes('/2504')),false);
});
