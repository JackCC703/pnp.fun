// Contributor UX fixes from pq-evm-blueprints#108: stale-claim visibility, preflight quota,
// field-length errors, paced list reads and unambiguous points.
import test from 'node:test';
import assert from 'node:assert/strict';
import {privateKeyToAccount} from 'viem/accounts';
import {digest,message} from '../src/security.mjs';
import {validateOpenSubmission} from '../src/open-research.mjs';
import {diagnoseSkippedClaimComment} from '../github/open-select.mjs';
import {notifySupersededOpenClaims,recordCompletionPoints} from '../github/open-worker.mjs';
import {enforcePreflightRateLimit,preflightCheckRunHistory,MAX_PREFLIGHTS_PER_HOUR,MAX_PREFLIGHT_TRIGGERS_PER_HOUR,PREFLIGHT_CHECK_NAME} from '../github/open-preflight.mjs';
import {inspectQueuedOpenClaim,withGitHubRetry,paceStudioClient,listOpenContributions} from '../scripts/open-agent.mjs';
import {staleBaseMessage,postFinalityBaseWarning} from '../scripts/research-request.mjs';

const commit=x=>x.repeat(40);
const address=x=>'0x'+commit(x);
const json=value=>JSON.stringify(value,null,2)+'\n';
const contributor=privateKeyToAccount('0x'+'29'.repeat(32));
const AUTHOR=17,CREATED='2025-11-23T00:00:00Z';
const OLD_BASE=commit('9'),NEW_BASE=commit('c'),HEAD=commit('8');

function problemFixture(){
 const policy={version:5,problem:'p-vs-np',repository:'Owner/problem',branch:'research',
  objective:'Explore useful work on either side of the P versus NP research problem.',
  toolchain:'lean4:4.19.0',allowed_axioms:['propext','Quot.sound'],admission:'open',
  notes:'Research notes are reviewed arguments and have no kernel proof status.'};
 const policyHash=digest(json(policy));
 const deployment={protocolVersion:5,problem:policy.problem,repository:policy.repository,branch:policy.branch,chainId:61999,
  contract:address('9'),origin:'https://example.test',verifier:address('3'),executor:address('2'),
  windowSeconds:300,minimumGitHubAccountAgeDays:30,legacyLedgers:[],policyHash};
 return {policy,policyHash,deployment,descriptor:{id:policy.problem,repository:policy.repository,branch:'research',configBranch:'main',protocol:{commit:commit('1')}}};
}
const problem=problemFixture();

async function signedComment({id,pr,head=HEAD,base=OLD_BASE,author=AUTHOR}){
 const claim={version:4,domain:problem.deployment.origin,chainId:61999,problem:'p-vs-np',repository:'Owner/problem',
  pr,head,base,branch:'research',contract:problem.deployment.contract,policy:problem.policyHash,
  submission_path:'research/submissions/fixture.json',submission_hash:'a'.repeat(64),wallet:contributor.address,
  nonce:'7'.repeat(32),expires:Date.parse(CREATED)+300000,protocol_commit:commit('1')};
 const envelope={claim,signature:await contributor.signMessage({message:message(claim)})};
 return {id,user:{id:author},created_at:CREATED,updated_at:CREATED,
  issue_url:`https://api.github.com/repos/Owner/problem/issues/${pr}`,
  body:[`Open-Mathematics-Claim: ${digest(claim)}`,'```json',json(envelope).trimEnd(),'```'].join('\n')};
}

// Minimal GitHub double with per-PR comment lists and a POST log.
// `ancestors` lists 'a...b' pairs GitHub reports as ancestor-snapshot ahead; every other
// compare is a 404 (outside the canonical window). `trees` maps commit SHA -> tree entries.
function githubDouble({prs,comments,head=NEW_BASE,runs=null,ancestors=[],trees={},rules=[]}){
 const posted=[];
 const treeSha=sha=>'0'+sha.slice(1);
 return {posted,
  branchHead:async()=>head,
  pr:async n=>prs.find(p=>p.number===n),
  commit:async sha=>({sha,tree:{sha:treeSha(sha)}}),
  request:async(url,opts)=>{
   if(url==='/rules/branches/research?per_page=100')return rules;
   let c=url.match(/^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/);
   if(c){if(!ancestors.includes(c[1]+'...'+c[2]))throw Error('GitHub 404');return {status:'ahead',ahead_by:1,behind_by:0,merge_base_commit:{sha:c[1]}};}
   c=url.match(/^\/git\/trees\/([a-f0-9]{40})\?recursive=1$/);
   if(c){const owner=Object.keys(trees).find(k=>treeSha(k)===c[1]);if(!owner)throw Error('GitHub 404');return {sha:c[1],truncated:false,tree:trees[owner]};}
   if(url.startsWith('/pulls?state=open&base=research'))return prs.filter(p=>p.state==='open');
   let m=url.match(/^\/issues\/(\d+)\/comments\?per_page=100$/);if(m)return comments[m[1]]??[];
   m=url.match(/^\/issues\/(\d+)\/comments$/);
   if(m&&opts?.method==='POST'){const c={id:9000+posted.length,user:{type:'Bot'},body:opts.body.body};(comments[m[1]]??=[]).push(c);posted.push({pr:Number(m[1]),body:opts.body.body});return c;}
   m=url.match(/^\/issues\/comments\/(\d+)$/);
   if(m)return Object.values(comments).flat().find(c=>c.id===Number(m[1]));
   if(url.startsWith('/actions/workflows/research.yml/runs')){if(!runs)throw Error('GitHub 404');return {workflow_runs:runs};}
   throw Error('unexpected '+url);
  }};
}
const openPR=(number,{base=OLD_BASE,head=HEAD,author=AUTHOR,state='open'}={})=>({number,state,merged:state!=='open',user:{id:author},
 head:{sha:head},base:{ref:'research',sha:base,repo:{full_name:'Owner/problem'}}});

test('Fix 1 (ancestor-snapshot): notifySupersededOpenClaims posts the slug-collision hint once, only for colliding signed claims',async()=>{
 const stale=await signedComment({id:101,pr:11}),current=await signedComment({id:102,pr:12,base:NEW_BASE}),
  reported=await signedComment({id:103,pr:13}),hinted=await signedComment({id:104,pr:14}),foreign=await signedComment({id:105,pr:15,author:99});
 const prs=[openPR(10),openPR(11),openPR(12,{base:NEW_BASE}),openPR(13),openPR(14),openPR(15),openPR(16)];
 const comments={11:[stale],12:[current],13:[reported],14:[hinted,{id:5,user:{type:'Bot'},body:'<!-- open-mathematics-status:104 -->'}],15:[foreign],16:[{id:6,user:{id:AUTHOR},body:'Open-Mathematics-Claim: broken',created_at:CREATED,updated_at:CREATED}]};
 const github=githubDouble({prs,comments});
 const reportId=`pr-13-${HEAD.slice(0,12)}-`;
 const readEvidence=async file=>file.startsWith('reports/'+reportId)?{id:'x'}:null;
 const mergedPaths=['research/submissions/fixture.json','research/artifacts/fixture.json'];
 const notified=await notifySupersededOpenClaims({github,problem,mergedPrNumber:10,newCanonicalHead:NEW_BASE,readEvidence,mergedPaths});
 assert.deepEqual(notified,[{pr:11,commentId:101,reason:'slug-collision'}]);
 assert.equal(github.posted.length,1);
 const body=github.posted[0].body;
 assert.ok(body.startsWith('<!-- open-mathematics-claim-hint:101 -->\n### Claim Not Queued — Submission Slug Already Exists on research'));
 assert.match(body,/same slug `fixture`/);
 assert.match(body,/git fetch origin research && git rebase origin\/research && git push --force-with-lease/);
 // Identical to the selection-time diagnostic, which then recognises the marker and stays silent.
 const event={action:'created',issue:{number:11,pull_request:{}},comment:stale};
 const mergedTree=[{path:'research',type:'tree',mode:'040000',sha:commit('4')},{path:'research/submissions',type:'tree',mode:'040000',sha:commit('5')},
  {path:mergedPaths[0],type:'blob',mode:'100644',sha:commit('6')},{path:mergedPaths[1],type:'blob',mode:'100644',sha:commit('7')}];
 const fresh=githubDouble({prs,comments:{11:[stale]},ancestors:[`${OLD_BASE}...${NEW_BASE}`],trees:{[NEW_BASE]:mergedTree}});
 const diagnosed=await diagnoseSkippedClaimComment({github:fresh,problem,eventName:'issue_comment',event,readEvidence:async()=>null,intake:null});
 assert.equal(diagnosed,body);
 assert.equal(await diagnoseSkippedClaimComment({github,problem,eventName:'issue_comment',event,readEvidence:async()=>null,intake:null}),null);
 // Idempotent on a second merge notification.
 assert.deepEqual(await notifySupersededOpenClaims({github,problem,mergedPrNumber:10,newCanonicalHead:NEW_BASE,readEvidence,mergedPaths}),[]);
 assert.equal(github.posted.length,1);
 // Red-team S4: a marker pasted by a user cannot suppress the notice.
 const spoofed=githubDouble({prs:[openPR(10),openPR(11)],comments:{11:[stale,{id:7,user:{id:99,type:'User'},body:'<!-- open-mathematics-claim-hint:101 -->'}]}});
 assert.deepEqual(await notifySupersededOpenClaims({github:spoofed,problem,mergedPrNumber:10,newCanonicalHead:NEW_BASE,readEvidence:async()=>null,mergedPaths}),[{pr:11,commentId:101,reason:'slug-collision'}]);
 // A non-colliding sibling whose signed base is still a canonical ancestor is not told to rebase.
 const quiet=githubDouble({prs:[openPR(10),openPR(11)],comments:{11:[stale]},ancestors:[`${OLD_BASE}...${NEW_BASE}`]});
 assert.deepEqual(await notifySupersededOpenClaims({github:quiet,problem,mergedPrNumber:10,newCanonicalHead:NEW_BASE,readEvidence:async()=>null,
  mergedPaths:['research/submissions/other.json','research/notes/other.md']}),[]);
 assert.equal(quiet.posted.length,0);
 // Outside the 250-commit ancestor window, the classic rebase hint is still posted.
 const far=githubDouble({prs:[openPR(10),openPR(11)],comments:{11:[stale]}});
 assert.deepEqual(await notifySupersededOpenClaims({github:far,problem,mergedPrNumber:10,newCanonicalHead:NEW_BASE,readEvidence:async()=>null,
  mergedPaths:['research/submissions/other.json','research/notes/other.md']}),[{pr:11,commentId:101,reason:'outside-ancestor-window'}]);
 assert.ok(far.posted[0].body.includes('### Claim Not Queued — Canonical `research` Branch Advanced'));
});

test('Fix 1: notifySupersededOpenClaims reads the branch head when none is given, caps work at 12 PRs, and isolates per-PR failures',async()=>{
 const prs=Array.from({length:20},(_,i)=>openPR(100+i));
 const comments={};for(const pr of prs)comments[pr.number]=[await signedComment({id:1000+pr.number,pr:pr.number})];
 const github=githubDouble({prs,comments});
 const original=github.request;let fetched=0,active=0,peak=0;
 github.request=async(url,opts)=>{
  if(/^\/issues\/\d+\/comments\?/.test(url)){
   fetched++;peak=Math.max(peak,++active);
   await new Promise(resolve=>setImmediate(resolve));
   if(url.includes('/101/'))await new Promise(resolve=>setImmediate(resolve));
   active--;
   if(url.includes('/100/'))throw Error('GitHub 500');
  }
  return original(url,opts);
 };
 const warn=console.warn;console.warn=()=>{};
 try{
  const notified=await notifySupersededOpenClaims({github,problem,mergedPrNumber:1,readEvidence:async()=>null});
  assert.equal(fetched,12);
  assert.equal(peak,6);
  assert.deepEqual(notified.map(h=>h.pr),prs.slice(1,12).map(pr=>pr.number));
  const expected=[];
  for(const pr of prs.slice(1,12)){
   const single=githubDouble({prs:[pr],comments:{[pr.number]:[comments[pr.number][0]]}});
   await notifySupersededOpenClaims({github:single,problem,mergedPrNumber:1,readEvidence:async()=>null});
   expected.push(...single.posted);
  }
  assert.deepEqual(github.posted,expected);
 }finally{console.warn=warn;}
});

test('Fix 1: pnp submit names the stale base and the recovery command, and warns when research moves during finality',()=>{
 const claim={pr:42,base:OLD_BASE,submission_path:'research/submissions/x.json'};
 const text=staleBaseMessage({claim,branch:'research',canonicalHead:NEW_BASE,prBase:OLD_BASE});
 assert.match(text,/^The signed PR is no longer current/);
 assert.match(text,/999999999999.*research head is cccccccccccc/);
 assert.match(text,/git fetch origin research && git rebase origin\/research && git push --force-with-lease/);
 assert.match(text,/pnp sign 42 research\/submissions\/x\.json/);
 assert.deepEqual(postFinalityBaseWarning({claim,branch:'research',postHead:OLD_BASE}),{});
 assert.deepEqual(postFinalityBaseWarning({claim,branch:'research',postHead:null}),{});
 const warned=postFinalityBaseWarning({claim,branch:'research',postHead:NEW_BASE});
 assert.equal(warned.staleBaseAfterFinality,true);
 assert.equal(warned.currentCanonicalBase,NEW_BASE);
 assert.equal(warned.warning,'Canonical research advanced to cccccccccccc while your submit transaction was finalizing; rebase onto origin/research and sign + submit a fresh claim now (no need to wait for the queue).');
});

test('Fix 1: inspectQueuedOpenClaim explains every pre-index queue state',async()=>{
 const has=value=>({has:async()=>value});
 const run=async({pr,comments,head=OLD_BASE,intake=has(true),runs=null,indexedEntry=null})=>
  inspectQueuedOpenClaim({github:githubDouble({prs:[pr],comments:{[pr.number]:comments},head,runs}),problem,number:pr.number,indexedEntry,intake});
 const claim=await signedComment({id:201,pr:21});
 // Indexed entry already covers the current head: nothing to add.
 assert.equal(await run({pr:openPR(21),comments:[claim],indexedEntry:{head:HEAD}}),null);
 assert.equal((await run({pr:openPR(21,{state:'closed'}),comments:[claim]})).queueState,'pr-closed-or-merged');
 assert.equal((await run({pr:openPR(21),comments:[]})).queueState,'no-signed-claim');
 const moved=await run({pr:openPR(21,{head:commit('7')}),comments:[claim],indexedEntry:{head:commit('6'),status:'invalid'}});
 assert.equal(moved.queueState,'pr-head-changed');assert.equal(moved.indexedHead,commit('6'));
 const superseded=await run({pr:openPR(21),comments:[claim],head:NEW_BASE});
 assert.equal(superseded.queueState,'superseded-by-research-merge');
 assert.match(superseded.next,/git rebase origin\/research/);assert.match(superseded.next,/pnp sign 21/);
 const waiting=await run({pr:openPR(21),comments:[claim],intake:has(false)});
 assert.equal(waiting.queueState,'awaiting-wallet-submit');assert.match(waiting.next,/pnp submit 201 --send/);
 const queued=await run({pr:openPR(21),comments:[claim],runs:[{status:'in_progress'},{status:'queued'},{status:'waiting'},{status:'completed'}]});
 assert.equal(queued.queueState,'queued-for-worker');
 assert.deepEqual(queued.workerQueue,{inProgress:1,queued:2});
 assert.equal(queued.claim.commentId,201);
 assert.match(queued.next,/current on research 999999999999/);
 assert.match(queued.next,/do NOT post duplicate Open-Mathematics-Process/);
 // Actions listing unavailable: still a queue answer, without worker counts.
 assert.equal((await run({pr:openPR(21),comments:[claim]})).workerQueue,null);
 // The newest valid claim wins over an older one; invalid/edited comments are skipped.
 const older=await signedComment({id:199,pr:21,head:commit('5')});
 const edited={...await signedComment({id:202,pr:21}),updated_at:'2026-01-01T00:00:00Z',created_at:'2025-11-23T00:00:01Z'};
 const newest=await run({pr:openPR(21),comments:[older,claim,edited]});
 assert.equal(newest.claim.commentId,201);
});

test('Fix 2: preflight quota counts completed check runs, not trigger comments that died before publishing',()=>{
 const now=Date.parse('2026-12-04T20:00:00Z'),at=minutes=>new Date(now-minutes*60000).toISOString();
 const comments=Array.from({length:20},(_,i)=>({body:'Open-Mathematics-Check',user:{id:77,login:'c'},created_at:at(i)}));
 const options={prAuthorId:77,repoOwner:'Owner',now};
 // Legacy comment counting would reject 20 triggers; only two published runs consume quota.
 assert.throws(()=>enforcePreflightRateLimit(comments,options),/Rate limit exceeded/);
 const completed=n=>Array.from({length:n},(_,i)=>({status:'completed',conclusion:i%2?'failure':'success',started_at:at(i)}));
 assert.doesNotThrow(()=>enforcePreflightRateLimit(comments,{...options,checkRuns:completed(2)}));
 assert.doesNotThrow(()=>enforcePreflightRateLimit(comments,{...options,checkRuns:[]}));
 // Cancelled, still-running (separately published in_progress) and old runs do not count.
 const ignored=[...completed(MAX_PREFLIGHTS_PER_HOUR-1),{status:'completed',conclusion:'cancelled',started_at:at(1)},
  {status:'in_progress',conclusion:null,started_at:at(1)},{status:'completed',conclusion:'success',started_at:at(90)}];
 assert.doesNotThrow(()=>enforcePreflightRateLimit(comments,{...options,checkRuns:ignored}));
 assert.throws(()=>enforcePreflightRateLimit(comments,{...options,checkRuns:completed(MAX_PREFLIGHTS_PER_HOUR)}),/at most 8 Open-Mathematics-Check preflight runs/);
 // Raw trigger anti-spam cap still applies.
 const spam=Array.from({length:MAX_PREFLIGHT_TRIGGERS_PER_HOUR+1},(_,i)=>({...comments[0],created_at:at(i*2)}));
 assert.throws(()=>enforcePreflightRateLimit(spam,{...options,checkRuns:[]}),/at most 25 Open-Mathematics-Check trigger comments/);
});

test('Fix 2: preflightCheckRunHistory reads all runs on the head and keeps only the preflight check',async()=>{
 let seen;
 const github={request:async url=>{seen=url;return {total_count:2,check_runs:[{name:PREFLIGHT_CHECK_NAME,id:1},{name:'other',id:2}]};}};
 assert.deepEqual(await preflightCheckRunHistory(github,HEAD),[{name:PREFLIGHT_CHECK_NAME,id:1}]);
 assert.match(seen,/filter=all/);
 await assert.rejects(preflightCheckRunHistory(github,'nope'),/Invalid check head/);
});

test('Fix 2: withGitHubRetry retries transient GitHub/network errors with backoff only',async()=>{
 const waits=[],wait=async ms=>{waits.push(ms);};
 let calls=0;
 assert.equal(await withGitHubRetry(async()=>{if(++calls<3)throw Error(calls===1?'GitHub 502':'fetch failed');return 'ok';},{wait}),'ok');
 assert.deepEqual(waits,[1500,3000]);
 calls=0;waits.length=0;
 await assert.rejects(withGitHubRetry(async()=>{calls++;throw Error('GitHub 500');},{wait}),/GitHub 500/);
 assert.equal(calls,3);
 calls=0;
 await assert.rejects(withGitHubRetry(async()=>{calls++;throw Error('GitHub 404');},{wait}),/GitHub 404/);
 assert.equal(calls,1);
});

test('Fix 3: submission errors keep their prefixes and name the character range and actual length',()=>{
 const wallet=contributor.address;
 const base=()=>({schema_version:3,problem:'p-vs-np',kind:'failed-approach',title:'A concrete limitation of this research direction',
  claim:'This note identifies a precise missing premise in the proposed constructive reduction.',
  novelty:'It isolates an assumption not established by the existing repository results.',prior_art:[],research_direction:'A new direction proposed by the contributor',
  provenance:{mode:'extension',sources:[],discovery_basis:'This pilot checks repository context only; no claim of a globally novel mathematical discovery is made.'},
  evidence:{kind:'research-note',artifact_path:'research/notes/new-direction.md',reproduce:'Read the exact note and follow each stated assumption and implication.'},
  dependencies:[],attribution:{wallet,contributions:'I supplied the argument and documented its limitations.'},
  limitations:'This is a reviewed argument, not a formal Lean proof or a solution to P versus NP.'});
 const fails=(change,pattern)=>{const s=base();change(s);assert.throws(()=>validateOpenSubmission(s,{wallet,problem}),pattern);};
 assert.doesNotThrow(()=>validateOpenSubmission(base(),{wallet,problem}));
 fails(s=>{s.title='x'.repeat(161);},/bounded substantive title required \(8\.\.160 chars, got 161\)/);
 fails(s=>{s.claim='  short  ';},/bounded substantive claim required \(40\.\.3000 chars, got 5\)/);
 fails(s=>{s.novelty=7;},/bounded substantive novelty required \(40\.\.2000 chars, got non-string\)/);
 fails(s=>{s.prior_art=[{reference:'ref',relationship:'A relationship long enough.'}];},/describe actual relationship to prior art \(reference 5\.\.500 chars, got 3; relationship 20\.\.1000 chars, got 27\)/);
 fails(s=>{s.evidence.reproduce='too short';},/explicit evidence kind and reproduction required \(.*reproduce 20\.\.1000 chars, got 9\)/);
 fails(s=>{s.dependencies=[{id:'pr-1',use:'brief',importance:'x'.repeat(40)}];},/unique dependency with substantive use required \(id 1\.\.100 chars, got 4; use 30\.\.1500 chars, got 5; importance 30\.\.1500 chars, got 40\)/);
 fails(s=>{s.attribution.contributions='me';},/attribution must match signing wallet \(and contributions 20\.\.1500 chars, got 2\)/);
});

test('Fix 4: list defaults to 10 items and native reads use the paced Studio client when it is complete',async()=>{
 const ids=Array.from({length:12},(_,i)=>`pr-${i+1}`);let limit;
 const native=async(method,args)=>{if(method==='list_contributions'){limit=args[1];return {items:ids.slice(0,args[1]),total:ids.length,next_offset:args[1]};}throw Error('stop');};
 await assert.rejects(listOpenContributions({native,problem}),/stop/);
 assert.equal(limit,10);
 await assert.rejects(listOpenContributions({native,problem,limit:51}),/defaults: 0 10/);
 const minimal={getChainId:async()=>61999,readContract:async()=>1};
 assert.equal(paceStudioClient(minimal),minimal);
 const full={...minimal,getTransaction:async()=>1,request:async()=>1,writeContract:async()=>1};
 const waits=[];let clock=0;
 const paced=paceStudioClient(full,{intervalMs:3000,now:()=>clock,wait:async ms=>{waits.push(ms);clock+=ms;}});
 assert.notEqual(paced,full);
 await paced.readContract({});await paced.readContract({});
 assert.deepEqual(waits,[3000]);
});

test('Fix 5: completion reports separate the wallet balance from the PR award',()=>{
 const report=recordCompletionPoints({record:{credited_points:'40',award_budget:'60'}},'215');
 assert.equal(report.points,'215');
 assert.equal(report.walletTotalPoints,'215');
 assert.equal(report.prCreditedPoints,'40');
 assert.equal(report.prAwardBudget,'60');
 const rejected=recordCompletionPoints({record:{}},'215');
 assert.equal(rejected.prCreditedPoints,'0');assert.equal(rejected.prAwardBudget,'0');
});
