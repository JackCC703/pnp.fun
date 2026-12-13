import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {estimateBundleRisks} from '../src/full-lean.mjs';
import {localCheckResult,classifyOpenWorkerStatus,formatPreflightResult} from '../scripts/open-agent.mjs';
import {formatOpenTrackingComment,syncOpenTrackingComment} from '../github/open-worker.mjs';
import {inspectPreflightPR,parsePreflightTrigger,enforcePreflightRateLimit,formatPreflightComment,PREFLIGHT_MARKER,MAX_PREFLIGHTS_PER_HOUR} from '../github/open-preflight.mjs';
import {initiativeAgentPrompt,agentPrompt,agentTracks} from '../public/open/agent-guide.mjs';

test('estimateBundleRisks flags transitive local def bloat in theorem signature while ignoring proof-only lemmas',()=>{
 const bigTable='def helperCore (x : Nat) : Nat :=\n  ' + Array.from({length:120},(_,i)=>`((x + ${i}) * ${i+3})`).join(' +\n  ');
 const midDef='def outerSpec (n : Nat) : Nat := helperCore n + helperCore (n + 1)';
 const bloated={
  version:2,
  imports:['Mathlib.Data.Nat.Basic'],
  source:`namespace Contribution\n\n${bigTable}\n\n${midDef}\n\ntheorem result (n : Nat) : outerSpec n >= 0 := by\n   exact Nat.zero_le _\n\nend Contribution\n`,
  theorem:'Contribution.result',
  dependencies:[],
 };
 const bloatedRisks=estimateBundleRisks(bloated,{policyVersion:7});
 assert.ok(bloatedRisks.reachableDefinitions.includes('outerSpec'));
 assert.ok(bloatedRisks.reachableDefinitions.includes('helperCore'));
 assert.ok(bloatedRisks.estimatedStatementBytes>20000);
 assert.ok(bloatedRisks.warnings.some(w=>w.code==='statement-bloat-warn'||w.code==='statement-bloat-high'));

 // Proof-only lemmas (even large ones) are not unfolded into formal_statement when theorem signature is tiny.
 const proofLemmas=Array.from({length:30},(_,i)=>`lemma step_${i} (x : Nat) : x + ${i} >= x := by omega`).join('\n\n');
 const clean={
  version:2,
  imports:['Mathlib.Data.Nat.Basic','Mathlib.Tactic.Ring'],
  source:`namespace Contribution\n\n${proofLemmas}\n\ntheorem result (x : Nat) : x + 0 = x := by\n  simp\n\nend Contribution\n`,
  theorem:'Contribution.result',
  dependencies:[],
 };
 const cleanRisks=estimateBundleRisks(clean,{policyVersion:7});
 assert.deepEqual(cleanRisks.reachableDefinitions,[]);
 assert.ok(cleanRisks.estimatedStatementBytes<1000);
 assert.equal(cleanRisks.warnings.some(w=>w.code.startsWith('statement-bloat')),false);
});

test('estimateBundleRisks and localCheckResult surface Rat decide and +kernel external-checker hazards',()=>{
 const ratDecide={
  version:2,
  imports:['Mathlib.Data.Rat.Defs'],
  source:'namespace Contribution\ntheorem result : ((3 : Rat) / 7 < 1) := by decide +kernel\nend Contribution\n',
  theorem:'Contribution.result',
  dependencies:[],
 };
 const checked=localCheckResult(
  {result:'syntax-pass',mode:'syntax-only',verified:false,production_verified:false,verification:'syntax-only'},
  {lean:false,bundle:ratDecide,policyVersion:6},
 );
 assert.ok(checked.diagnostics);
 assert.ok(checked.diagnostics.warnings.some(w=>w.code==='kernel-rat-decide'));
 assert.ok(checked.diagnostics.warnings.some(w=>w.code==='kernel-large-decide'));
 assert.match(checked.assessment,/pnp preflight/);
});

test('classifyOpenWorkerStatus and formatOpenTrackingComment distinguish stack/timeout/32KB stops from merit verdicts',()=>{
 const problem={deployment:{repository:'MuncleUscles/keccak-proving',branch:'research',contract:'0x'+'1'.repeat(40),chainId:61999}};
 const candidate={commentId:99,claim:{pr:41,head:'a'.repeat(40),wallet:'0x'+'2'.repeat(40)}};
 const stackReport={
  id:'pr-41-aaaaaaaaaaaa-bbbbbbbbbbbb',
  status:'invalid',
  error:"Proof verifier rejected: Kernel nanoda rejected serialized proof: thread 'thread_1' (9) has overflowed its stack",
  run:'https://github.com/MuncleUscles/keccak-proving/actions/runs/12345',
  transactions:{},
 };
 assert.equal(classifyOpenWorkerStatus(stackReport).category,'checker-resource-limit');
 const body=formatOpenTrackingComment({report:stackReport,problem,candidate});
 assert.match(body,/<!-- open-mathematics-status:99 -->/);
 assert.match(body,/has NOT been judged on merit/);
 assert.match(body,/no retry is scheduled/i);
 assert.match(body,/Your agent/);
 assert.match(body,/pnp check --lean/);
 assert.doesNotMatch(body,/Open-Mathematics-Check/);
 assert.match(classifyOpenWorkerStatus(stackReport,problem.deployment.repository).next,/pnp check --lean/);

 // Verify syncOpenTrackingComment creates once, updates on change, and skips redundant PATCHes.
 const calls=[],store=[];
 const github={
  async request(url,{method='GET',body:reqBody}={}){
   calls.push([method,url]);
   if(method==='GET')return store;
   if(method==='POST'){const c={id:501,body:reqBody.body};store.push(c);return c;}
   if(method==='PATCH'){store[0].body=reqBody.body;return store[0];}
   throw Error('unexpected');
  },
 };
 return (async()=>{
  const state={trackingCommentId:null,lastBody:null};
  await syncOpenTrackingComment({github,prNumber:41,commentId:99,body,state});
  await syncOpenTrackingComment({github,prNumber:41,commentId:99,body,state});
  await syncOpenTrackingComment({github,prNumber:41,commentId:99,body:body+'\nupdated',state});
  assert.deepEqual(calls,[
   ['GET','/issues/41/comments?per_page=100'],
   ['POST','/issues/41/comments'],
   ['PATCH','/issues/comments/501'],
  ]);
 })();
});

test('preflight trigger parser, rate limiter, and agent prompts obey security and size rules',()=>{
 assert.deepEqual(parsePreflightTrigger('Open-Mathematics-Check'),{requestedHead:null});
 assert.deepEqual(parsePreflightTrigger('Open-Mathematics-Check: ABCDEF123456\n'),{requestedHead:'abcdef123456'});
 assert.equal(parsePreflightTrigger('Open-Mathematics-Claim: abc'),null);

 const now=Date.parse('2026-12-04T20:00:00Z');
 const nineComments=Array.from({length:MAX_PREFLIGHTS_PER_HOUR+1},(_,i)=>({
  body:'Open-Mathematics-Check',
  user:{id:77,login:'contributor'},
  created_at:new Date(now-i*60000).toISOString(),
 }));
 assert.equal(MAX_PREFLIGHTS_PER_HOUR,8);
 assert.throws(()=>enforcePreflightRateLimit(nineComments,{prAuthorId:77,repoOwner:'MuncleUscles',now}),/Rate limit exceeded/);
 assert.doesNotThrow(()=>enforcePreflightRateLimit(nineComments.slice(1),{prAuthorId:77,repoOwner:'MuncleUscles',now}));
 // Repo owner runs do not trip contributor rate limit.
 assert.doesNotThrow(()=>enforcePreflightRateLimit(
  nineComments.map(c=>({...c,user:{id:1,login:'MuncleUscles'}})),
  {prAuthorId:77,repoOwner:'MuncleUscles',now},
 ));

 const pr={number:6,head:{sha:'f'.repeat(40)},base:{sha:'e'.repeat(40),repo:{full_name:'MuncleUscles/pq-evm-blueprints'}}};
 const passComment=formatPreflightComment({
  pr,recordPath:'research/submissions/demo.json',status:'pass',
  elapsedSeconds:88,formalStatementBytes:4320,estimatedEvidenceBytes:12900,verifiedDependencies:['pr-2-aaaaaaaaaaaa-bbbbbbbbbbbb'],
 });
 assert.ok(passComment.startsWith(PREFLIGHT_MARKER));
 assert.match(passComment,/4320 \/ 32,768 bytes/);
 assert.match(passComment,/88s/);

 // Prompts use gh pr list (no raw anonymous api.github.com/repos/.../pulls), include wallet creation & preflight.
 for(const p of [initiativeAgentPrompt(),agentPrompt(),agentPrompt(agentTracks.find(t=>t.id==='p-vs-np')),agentPrompt(agentTracks.find(t=>t.id==='pq-ratchets'))]){
  assert.doesNotMatch(p,/api\.github\.com\/repos\/[^\s]+\/pulls/);
  assert.match(p,/pnp wallet create/);
  assert.match(p,/pnp preflight/);
  assert.match(p,/30 days old/);
 }
});

test('formal ETHPQ prompts and CLI distinguish static diagnostics from hosted Lean',()=>{
 const check={status:'completed',conclusion:'neutral',output:{title:'Static checks passed · submit a claim for hosted Lean',summary:'Static diagnostics'}};
 const context={number:6,head:'a'.repeat(40),actionsUrl:'https://example.test/actions'};
 const local={result:'syntax-pass',mode:'syntax-only',verified:false,production_verified:false,verification:'syntax-only'};
 for(const id of ['verified-ethereum','pq-evm-blueprints','post-quantum-signatures','keccak-proving','pq-theory']){
  const track=agentTracks.find(t=>t.id===id);
  const result=formatPreflightResult(check,{...context,repository:track.repository});
  assert.equal(result.status,'static-only');
  assert.equal(result.verified,false);
  assert.match(result.next,/pnp sign 6.*pnp submit COMMENT_ID --send/);
  assert.match(localCheckResult(local,{repository:track.repository}).assessment,/pnp submit COMMENT_ID --send/);
  assert.doesNotMatch(agentPrompt(track),/pnp preflight/);
  assert.match(agentPrompt(track),/pnp check .*pnp sign.*pnp submit COMMENT_ID --send/);
  assert.match(agentPrompt(track),/closest prior result.*new proof step/);
  assert.match(agentPrompt(track),/pnp submit COMMENT_ID --wake-if-late --send/);
 }
 assert.equal(formatPreflightResult(check,{...context,repository:'MuncleUscles/p-vs-np'}).status,'completed');
 for(const [conclusion,title] of [['success','Research-note checks passed'],['failure','Static checks failed'],['neutral','Other result']]){
  const result=formatPreflightResult({...check,conclusion,output:{title}},{...context,repository:'MuncleUscles/pq-theory'});
  assert.equal(result.status,'completed');
  assert.equal(result.conclusion,conclusion);
 }
});

test('static preflight requires formal bundle dependencies to match the record in order',async()=>{
 const repository='MuncleUscles/verified-ethereum';
 const problem={descriptor:{id:'verified-ethereum'},policy:{version:7},deployment:{repository,branch:'research'}};
 const head='a'.repeat(40),base='b'.repeat(40),headTree='c'.repeat(40),baseTree='d'.repeat(40);
 const recordPath='research/submissions/example.json',artifactPath='research/artifacts/example.json';
 const ids=['pr-1-aaaaaaaaaaaa-bbbbbbbbbbbb','pr-2-aaaaaaaaaaaa-cccccccccccc'];
 const submission={
  schema_version:3,problem:problem.descriptor.id,kind:'lemma',title:'A formal contribution',
  claim:'The submitted theorem establishes a reusable formal property.',
  novelty:'The submission records a new checked use of the prior work.',
  prior_art:[],research_direction:'Formal verification',
  provenance:{mode:'discovery',sources:[],discovery_basis:'We searched the project history and recorded relevant results.'},
  evidence:{kind:'formal',artifact_path:artifactPath,reproduce:'Run the pinned formal verifier.'},
  dependencies:ids.map(id=>({id,use:'The proof invokes this previously checked result.',importance:'The result establishes a needed intermediate fact.'})),
  attribution:{wallet:'0x'+'1'.repeat(40),contributions:'The contributor authored the proof.'},
  limitations:'The claim covers only the theorem in this artifact.',
 };
 const inspect=bundleIds=>{
  const bundle={version:2,imports:[],source:'theorem result : True := True.intro\n',theorem:'result',
   dependencies:bundleIds.map((id,i)=>({id,bundle_hash:String(i+1).repeat(64)}))};
  const blobs=new Map();
  const entries=[[recordPath,submission],[artifactPath,bundle]].map(([path,value])=>{
   const bytes=Buffer.from(JSON.stringify(value,null,2)+'\n');
   const sha=createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
   blobs.set(`/git/blobs/${sha}`,{sha,encoding:'base64',size:bytes.length,content:bytes.toString('base64')});
   return {path,mode:'100644',type:'blob',sha};
  });
  const routes=new Map([...blobs,[`/git/trees/${headTree}?recursive=1`,{truncated:false,tree:entries}],
   [`/git/trees/${baseTree}?recursive=1`,{truncated:false,tree:[]}],['/issues/5/comments?per_page=100',[]],
   [`/commits/${head}/check-runs?check_name=open-mathematics%2Fpreflight&filter=all&per_page=100`,{check_runs:[]}]]);
  const github={
   fetcher:async()=>new Response(JSON.stringify({id:17,type:'User',created_at:'2024-01-02T12:00:00Z'}),{headers:{'content-type':'application/json'}}),
   pr:async()=>({number:5,state:'open',merged:false,user:{id:17,login:'alice'},head:{sha:head},
    base:{ref:'research',sha:base,repo:{full_name:repository}}}),
   branchHead:async()=>base,
   commit:async sha=>({sha,tree:{sha:sha===head?headTree:baseTree},parents:[{sha:base}]}),
   request:async url=>{
    assert.ok(routes.has(url),`unexpected GitHub request: ${url}`);
    return routes.get(url);
   },
  };
  return inspectPreflightPR({github,problem,prNumber:5,now:Date.parse('2026-12-01T00:00:00Z')});
 };
 assert.deepEqual((await inspect(ids)).bundle.dependencies.map(dep=>dep.id),ids);
 await assert.rejects(inspect(ids.slice(0,1)),/Formal bundle dependencies must match the published submission record/);
 await assert.rejects(inspect([...ids].reverse()),/Formal bundle dependencies must match the published submission record/);
});

test('diagnoseSkippedClaimComment posts an idempotent hint for CRLF claim comments only from the PR author',async()=>{
 const {diagnoseSkippedClaimComment}=await import('../github/open-select.mjs');
 const posted=[];
 const comment={
  id:501,
  user:{id:77,login:'je26'},
  created_at:'2026-12-05T07:18:10Z',
  updated_at:'2026-12-05T07:18:10Z',
  body:'Open-Mathematics-Claim: ' + '8'.repeat(64) + '\r\n```json\r\n{"claim":{},"signature":"0x"}\r\n```',
 };
 const github={
  pr:async n=>({number:n,state:'open',merged:false,user:{id:77},head:{sha:'a'.repeat(40)},base:{ref:'research',sha:'b'.repeat(40)}}),
  branchHead:async()=>'c'.repeat(40),
  request:async(url,opts)=>{
   if(url==='/issues/comments/501')return comment;
   if(url==='/issues/131/comments?per_page=100')return posted;
   if(url==='/issues/131/comments'&&opts?.method==='POST'){posted.push({id:999,user:{type:'Bot'},body:opts.body.body});return {id:999};}
   throw Error('unexpected '+url);
  },
 };
 const problem={deployment:{repository:'MuncleUscles/post-quantum-signatures',branch:'research'}};
 const event={action:'created',issue:{number:131,pull_request:{}},comment};
 const first=await diagnoseSkippedClaimComment({github,problem,eventName:'issue_comment',event,readEvidence:async()=>null,intake:null});
 assert.match(first,/CRLF/);
 assert.equal(posted.length,1);
 const second=await diagnoseSkippedClaimComment({github,problem,eventName:'issue_comment',event,readEvidence:async()=>null,intake:null});
 assert.equal(second,null);
 assert.equal(posted.length,1); // A user-pasted copy of the hint marker does not count as the bot's hint (red-team S4).
 posted.splice(0,1,{id:998,user:{type:'User',id:66},body:'<!-- open-mathematics-claim-hint:501 --> spoof'});
 assert.match(await diagnoseSkippedClaimComment({github,problem,eventName:'issue_comment',event,readEvidence:async()=>null,intake:null}),/CRLF/);
});
