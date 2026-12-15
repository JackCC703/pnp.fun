import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {privateKeyToAccount} from 'viem/accounts';
import {digest,message} from '../src/security.mjs';
import {capConfig} from '../src/intake-cap.mjs';
import {evaluateOpenPrCap,isResearchSubmissionPr,loadIntakeCapProblem,MIN_GRAPHQL_RATE_LIMIT_REMAINING,runIntakeCapSweep} from '../github/open-intake-cap.mjs';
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
