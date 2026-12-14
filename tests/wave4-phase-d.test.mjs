// Wave 4 Phase D: #132 contributor fixes extended to Policy v8 / ResearchV6 —
// ratchet build plan + preflight, v8 workflow rendering, single-RPC pnp list,
// paged (v6) inheritance reads and exact length errors for ratchet fields.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {privateKeyToAccount} from 'viem/accounts';
import {message} from '../src/security.mjs';
import {openMigrationHash,readOpenRecordInheritance,sha256,validateOpenArtifactBytes,validateOpenSubmission} from '../src/open-research.mjs';
import {openStoredRecord} from '../src/open-snapshot.mjs';
import {validateRatchetSummary} from '../src/ratchet.mjs';
import {openBuildPlan} from '../github/open-build-plan.mjs';
import {formatPreflightComment,preflightArtifactLimit,prepareRatchetPreflight,verifyRatchetPreflight} from '../github/open-preflight.mjs';
import {runIsolatedRatchet} from '../github/open-verify.mjs';
import {listOpenContributions} from '../scripts/open-agent.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const hash=ch=>ch.repeat(64);
const commit=ch=>ch.repeat(40);
const address=ch=>'0x'+ch.repeat(40);
const hex=bytes=>createHash('sha256').update(bytes).digest('hex');
const KECCAK={id:'keccak24',metric:'and_gates',direction:'minimize',baseline_value:38400,min_step_delta:64,hard_bound:1600,
 checker:'keccak24-circuit-v1',reference_hash:'7dab346df570d4f95eaab6abca9c1b420c47a9f3a8c39c07bb4cd0a01b0afa8e'};
const IMAGE='open-ratchet@sha256:'+hash('e');

// ------------------------------------------------------------------ build plan

const account=privateKeyToAccount('0x'+'37'.repeat(32));
const createdAt='2026-11-23T21:00:00.000Z';
function ratchetRecord(overrides={}){
 return {schema_version:3,problem:'keccak-proving',kind:'algorithm',title:'Keccak-f[1600] circuit with fewer AND gates',
  claim:'A boolean netlist for Keccak-f[1600] that is miter-equivalent to FIPS-202 with fewer AND gates than the baseline.',
  novelty:'Shares chi-step AND gates across lanes via a basis change that the checker verifies at every round boundary.',
  prior_art:[],research_direction:'Gate-count reduction for Keccak arithmetization',
  provenance:{mode:'discovery',sources:[],discovery_basis:'Independent search over chi-layer basis transformations, verified by the pinned miter; no exhaustive literature search.'},
  evidence:{kind:'ratchet',artifact_path:'research/artifacts/example.json',reproduce:'python3 scripts/verify_ratchet.py --checker keccak24-circuit-v1 ...',ratchet:'keccak24'},
  dependencies:[],attribution:{wallet:account.address,contributions:'Designed the shared chi netlist and ran the pinned checker.'},
  limitations:'Only the AND count is reduced; XOR count and depth are not optimized.',...overrides};
}
const formalEvidence={kind:'formal',artifact_path:'research/artifacts/example.json',reproduce:'Run the trusted full Lean proof verifier with the pinned environment.'};
const noteEvidence={kind:'research-note',artifact_path:'research/notes/example.md',reproduce:'Read the argument and inspect its explicit assumptions and references.'};

async function planFixture({record=ratchetRecord(),version=8}={}){
 const bytes=Buffer.from(JSON.stringify(record,null,2)+'\n');
 const policy={version,checker:'hybrid-lean-and-ratchet-v1',ratchets:[KECCAK]};
 const problem={policy,descriptor:{id:'keccak-proving',protocol:{commit:'a'.repeat(40)}},policyHash:'b'.repeat(64),
  deployment:{origin:'https://example.test',chainId:61999,problem:'keccak-proving',repository:'owner/problem',branch:'research',contract:address('1')}};
 const claim={version:4,domain:problem.deployment.origin,chainId:61999,problem:'keccak-proving',repository:'owner/problem',pr:22,
  head:'c'.repeat(40),base:'d'.repeat(40),branch:'research',contract:problem.deployment.contract,policy:problem.policyHash,
  submission_path:'research/submissions/example.json',submission_hash:sha256(bytes),wallet:account.address,
  nonce:'e'.repeat(32),expires:Date.parse(createdAt)+540000,protocol_commit:problem.descriptor.protocol.commit};
 const candidate={claim,createdAt,envelope:{claim,signature:await account.signMessage({message:message(claim)})}};
 const blob={type:'file',path:claim.submission_path,sha:createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
  size:bytes.length,encoding:'base64',content:bytes.toString('base64')};
 return {problem,candidate,github:{repository:problem.deployment.repository,request:async()=>blob}};
}

test('Policy v8 build plan: ratchet PRs pull only the ratchet image, formal only Lean, notes neither, doubt builds both',async()=>{
 assert.deepEqual(await openBuildPlan(await planFixture()),{needs_lean:false,needs_ratchet:true});
 assert.deepEqual(await openBuildPlan(await planFixture({record:ratchetRecord({kind:'lemma',evidence:formalEvidence})})),{needs_lean:true,needs_ratchet:false});
 assert.deepEqual(await openBuildPlan(await planFixture({record:ratchetRecord({kind:'research-note',evidence:noteEvidence})})),{needs_lean:false,needs_ratchet:false});
 // A ratchet artifact whose name differs from the record slug is not trusted to skip anything.
 const renamed=ratchetRecord({evidence:{...ratchetRecord().evidence,artifact_path:'research/artifacts/other.json'}});
 assert.deepEqual(await openBuildPlan(await planFixture({record:renamed})),{needs_lean:true,needs_ratchet:true});
 const broken=await planFixture();broken.github.request=async()=>null;
 assert.deepEqual(await openBuildPlan(broken),{needs_lean:true,needs_ratchet:true});
 assert.deepEqual(await openBuildPlan({problem:{policy:{version:8}}}),{needs_lean:true,needs_ratchet:true});
 // Policy v5-v7 keep the exact {needs_lean} shape.
 assert.deepEqual(await openBuildPlan(),{needs_lean:true});
 const v7=await planFixture({version:7,record:ratchetRecord({kind:'lemma',evidence:formalEvidence})});
 assert.deepEqual(await openBuildPlan(v7),{needs_lean:true});
});

test('worker labels a ratchet build plan as ratchet (not a research note) and select emits needs_ratchet',()=>{
 const worker=fs.readFileSync(path.join(ROOT,'github/open-worker.mjs'),'utf8');
 assert.match(worker,/if\(plan\.needs_lean===false\)report\.evidenceKind=plan\.needs_ratchet===true\?'ratchet':'research-note';/);
 const select=fs.readFileSync(path.join(ROOT,'github/open-select.mjs'),'utf8');
 assert.match(select,/needs_ratchet=\$\{plan\.needs_ratchet===true\?'true':'false'\}/);
});

// ------------------------------------------------------------------ rendered workflows

function renderFor(version,t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'open-v8-workflows-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.mkdirSync(path.join(dir,'.open-math'));
 fs.writeFileSync(path.join(dir,'.open-math/open.json'),JSON.stringify({schemaVersion:5,policy:{path:'.open-math/open-policy.json'},
  protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('6')}}));
 fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),JSON.stringify({version}));
 const out=JSON.parse(execFileSync(process.execPath,['scripts/render-open-workflows.mjs',dir,commit('6')],{cwd:ROOT,encoding:'utf8'}));
 const read=name=>fs.readFileSync(path.join(dir,'.github/workflows',name),'utf8');
 return {out,read,dir};
}

test('Policy v8 renders a ratchet image step and a pinned preflight; v7 renders a Lean-only preflight; v5-v6 render no ratchet or preflight workflow',t=>{
 for(const version of [5,6,7]){
  const {out,read}=renderFor(version,t);
  assert.deepEqual(out.files,version===7?['research.yml','federation.yml','preflight.yml','preverify.yml','intake-cap.yml','verify-readiness.yml']:['research.yml','federation.yml','preverify.yml','intake-cap.yml','verify-readiness.yml']);
  assert.doesNotMatch(read('research.yml'),/ratchet/i);
  if(version===7){
   const v7preflight=read('preflight.yml');
   assert.doesNotMatch(v7preflight,/ratchet/i);
   assert.match(v7preflight,/timeout-minutes: 55/);
   assert.match(v7preflight,/name: Free runner disk space\n[^]*?df -h \/\n      - name: Build or pull pinned isolated Lean image\n        if: steps\.prepare\.outputs\.ready == 'true' && steps\.prepare\.outputs\.needs_lean == 'true'\n        run: bash github\/build-full-lean-v7\.sh/);
   assert.match(v7preflight,/name: Run isolated 6-kernel and 32 KB statement preflight\n        if: steps\.prepare\.outputs\.ready == 'true' && steps\.prepare\.outputs\.needs_lean == 'true'\n        run: node github\/open-preflight\.mjs --verify/);
   assert.doesNotMatch(v7preflight,/secrets\./,'preflight never receives signing keys');
  }
 }
 const {out,read}=renderFor(8,t);
 assert.deepEqual(out.files,['research.yml','federation.yml','preflight.yml','preverify.yml','intake-cap.yml','verify-readiness.yml']);
 const research=read('research.yml');
 assert.match(research,/name: Build pinned isolated Lean\n        if: steps\.claim\.outputs\.comment_id != '' && steps\.claim\.outputs\.needs_lean != 'false'\n        timeout-minutes: 90\n        run: bash github\/build-full-lean-v7\.sh/);
 assert.match(research,/name: Build pinned isolated ratchet checker\n        if: steps\.claim\.outputs\.comment_id != '' && steps\.claim\.outputs\.needs_ratchet != 'false'\n        timeout-minutes: 90\n        run: bash github\/build-ratchet-v1\.sh\n        env:\n          RATCHET_V1_IMAGE: \$\{\{ vars\.RATCHET_V1_IMAGE \|\| '' \}\}\n      - name: Verify and implement/);
 const preflight=read('preflight.yml');
 assert.match(preflight,new RegExp('repository: MuncleUscles/pnp[.]fun\\n          ref: '+commit('6')));
 assert.match(preflight,/startsWith\(github\.event\.comment\.body, 'Open-Mathematics-Check'\)/);
 assert.match(preflight,/run: node github\/open-preflight\.mjs --prepare/);
 assert.match(preflight,/if: steps\.prepare\.outputs\.ready == 'true' && steps\.prepare\.outputs\.needs_lean == 'true'\n        run: bash github\/build-full-lean-v7\.sh/);
 assert.match(preflight,/if: steps\.prepare\.outputs\.ready == 'true' && steps\.prepare\.outputs\.needs_ratchet == 'true'\n        run: bash github\/build-ratchet-v1\.sh/);
 assert.match(preflight,/needs_lean == 'true' \|\| steps\.prepare\.outputs\.needs_ratchet == 'true'\)\n        run: node github\/open-preflight\.mjs --verify/);
 assert.match(preflight,/timeout-minutes: 55/);
 assert.doesNotMatch(preflight,/secrets\./,'preflight never receives signing keys');
});

test('ratchet image build script and publish workflow mirror the pinned Lean v7 pair',()=>{
 const script=fs.readFileSync(path.join(ROOT,'github/build-ratchet-v1.sh'),'utf8');
 assert.ok(fs.statSync(path.join(ROOT,'github/build-ratchet-v1.sh')).mode&0o100,'executable');
 assert.match(script,/RATCHET_V1_IMAGE must be a sha256-pinned image reference/);
 assert.match(script,/docker build --platform=linux\/amd64 -f "\$root\/github\/RatchetV1\.Dockerfile" -t open-math-ratchet-v1/);
 assert.match(script,/TRUSTED_RATCHET_IMAGE=%s/);
 assert.doesNotMatch(script,/TRUSTED_LEAN_IMAGE|FULL_LEAN/);
 const lean=fs.readFileSync(path.join(ROOT,'github/build-full-lean-v7.sh'),'utf8');
 const normalize=text=>text.split('\n').filter(line=>!line.startsWith('#')).join('\n')
  .replaceAll('FULL_LEAN_V7_IMAGE','IMG').replaceAll('RATCHET_V1_IMAGE','IMG').replaceAll('TRUSTED_LEAN_IMAGE','OUT').replaceAll('TRUSTED_RATCHET_IMAGE','OUT')
  .replaceAll('FullLeanV7.Dockerfile','D').replaceAll('RatchetV1.Dockerfile','D').replaceAll('open-math-full-lean-v7','T').replaceAll('open-math-ratchet-v1','T');
 assert.equal(normalize(script),normalize(lean),'same pull/digest verification logic as the Lean v7 script');
 const publish=fs.readFileSync(path.join(ROOT,'.github/workflows/publish-ratchet-v1.yml'),'utf8');
 assert.match(publish,/IMAGE_REPO: ghcr\.io\/muncleuscles\/open-math-ratchet-v1/);
 assert.match(publish,/-f github\/RatchetV1\.Dockerfile/);
 assert.match(publish,/\^ghcr\\\.io\/muncleuscles\/open-math-ratchet-v1@sha256:\[a-f0-9\]\{64\}\$/);
});

// ------------------------------------------------------------------ ratchet preflight

test('preflight reads ratchet artifacts up to 48 MiB, v7 formal up to 256 KiB, and keeps v6/note limits',()=>{
 assert.equal(preflightArtifactLimit('ratchet'),48*1024*1024);
 assert.equal(preflightArtifactLimit('formal'),32768);
 assert.equal(preflightArtifactLimit('formal',7),262144);
 assert.equal(preflightArtifactLimit('research-note'),12000);
 const src=fs.readFileSync(path.join(ROOT,'github/open-preflight.mjs'),'utf8');
 assert.match(src,/readImmutableBlob\(github,files\.artifactSha,preflightArtifactLimit\(submission\.evidence\.kind,problem\.policy\.version\)\)/);
});

function preflightGitHub(){
 const comments=[],checks=[];
 return {comments,checks,request:async(url,opts)=>{
  if(url.endsWith('/comments?per_page=100'))return [];
  if(url==='/check-runs'){checks.push(opts.body);return {};}
  if(/\/issues\/\d+\/comments$/.test(url)){comments.push(opts.body.body);return {id:1};}
  throw Error('unexpected '+url);
 }};
}

async function ratchetPlan(t,{best=38400,live=KECCAK}={}){
 const tempRoot=fs.mkdtempSync(path.join(os.tmpdir(),'open-ratchet-preflight-'));
 t.after(()=>fs.rmSync(tempRoot,{recursive:true,force:true}));
 const artifactBytes=Buffer.from(JSON.stringify({format:'keccak24-circuit-v1',stages:[]}));
 const problem={policy:{version:8,checker:'hybrid-lean-and-ratchet-v1',ratchets:[KECCAK]}};
 const inspected={pr:{number:5,head:{sha:commit('a')},base:{sha:commit('b')}},recordPath:'research/submissions/x.json',artifactBytes,
  submission:{evidence:{kind:'ratchet',ratchet:'keccak24'}}};
 const plan=await prepareRatchetPreflight({problem,inspected,prNumber:5,tempRoot,repository:'o/r',
  readNative:async(method,args)=>{assert.deepEqual([method,args],['get_ratchet',['keccak24']]);return {...live,best_metric:best,best_record:null,improvements_count:0};}});
 return {plan,artifactBytes};
}

const verifierOutput=(artifactBytes,metric)=>({verifierResult:{result:'pass',mode:'isolated',checker:KECCAK.checker,verified:true,production_verified:true,
 verification:'verified',image:IMAGE,artifact_hash:hex(artifactBytes),ratchet:{id:'keccak24',checker:KECCAK.checker,metric:'and_gates',metric_value:metric,
 reference_hash:KECCAK.reference_hash},report:{},tools:{}},image:IMAGE});

test('ratchet preflight runs the pinned checker on the exact bytes and reports the metric against the live best',async t=>{
 const {plan,artifactBytes}=await ratchetPlan(t);
 assert.equal(plan.kind,'ratchet');assert.equal(plan.artifactSha256,hex(artifactBytes));assert.deepEqual(plan.config,KECCAK);
 const github=preflightGitHub();let seen;
 const result=await verifyRatchetPreflight({github,plan,run:({artifactBytes:bytes,config})=>{seen={bytes,config};return verifierOutput(bytes,38000);}});
 assert.deepEqual(result,{status:'pass',metric_value:38000});
 assert.deepEqual(seen.bytes,artifactBytes);assert.deepEqual(seen.config,KECCAK);
 assert.equal(github.checks.at(-1).conclusion,'success');
 assert.match(github.checks.at(-1).output.title,/Ratchet preflight passed \(and_gates = 38000/);
 assert.match(github.comments.at(-1),/Metric:\*\* \*\*and_gates = 38000\*\* \(minimize; live best \*\*38400\*\*, required step \*\*64\*\*\)/);
 assert.match(github.comments.at(-1),/pnp sign 5 research\/submissions\/x\.json/);
});

test('ratchet preflight fails closed: insufficient step, changed prepared bytes, checker rejection, config drift',async t=>{
 {const {plan}=await ratchetPlan(t);const github=preflightGitHub();
  await assert.rejects(verifyRatchetPreflight({github,plan,run:({artifactBytes})=>verifierOutput(artifactBytes,38350)}),/does not beat the live best 38400 by 64/);
  assert.equal(github.checks.at(-1).conclusion,'failure');assert.match(github.comments.at(-1),/1,560s limit/);}
 {const {plan}=await ratchetPlan(t);fs.appendFileSync(plan.artifactPath,' ');
  await assert.rejects(verifyRatchetPreflight({github:preflightGitHub(),plan,run:()=>assert.fail('must not run')}),/Prepared ratchet artifact changed/);}
 {const {plan}=await ratchetPlan(t);
  await assert.rejects(verifyRatchetPreflight({github:preflightGitHub(),plan,run:()=>{throw Error('Isolated ratchet verifier rejected: miter sat');}}),/miter sat/);}
 await assert.rejects(ratchetPlan(t,{live:{...KECCAK,min_step_delta:1}}),/differs from the reviewed policy/);
});

test('runIsolatedRatchet requires a pinned image and validates the checker output against the exact bytes',()=>{
 const artifactBytes=Buffer.from('{"format":"keccak24-circuit-v1"}');
 assert.throws(()=>runIsolatedRatchet({artifactBytes,config:KECCAK,env:{}}),/Pinned TRUSTED_RATCHET_IMAGE required/);
 const env={PATH:'/usr/bin',TRUSTED_RATCHET_IMAGE:IMAGE};
 const spawn=(_,args,opts)=>{
  assert.deepEqual(args.slice(0,3),['scripts/verify_ratchet.py','--checker',KECCAK.checker]);
  assert.deepEqual(Object.keys(opts.env).sort(),['PATH','TRUSTED_RATCHET_IMAGE'],'no secrets reach the checker');
  return {status:0,stdout:JSON.stringify(verifierOutput(artifactBytes,38000).verifierResult)};
 };
 assert.equal(runIsolatedRatchet({artifactBytes,config:KECCAK,spawn,env}).verifierResult.ratchet.metric_value,38000);
 const tampered=(_,__,___)=>({status:0,stdout:JSON.stringify({...verifierOutput(artifactBytes,38000).verifierResult,artifact_hash:hash('0')})});
 assert.throws(()=>runIsolatedRatchet({artifactBytes,config:KECCAK,spawn:tampered,env}),/artifact hash differs/);
 assert.throws(()=>runIsolatedRatchet({artifactBytes,config:KECCAK,spawn:()=>({status:0,stdout:'not json'}),env}),/no JSON result/);
 assert.throws(()=>runIsolatedRatchet({artifactBytes,config:KECCAK,spawn:()=>({status:1,stdout:'',stderr:'boom'}),env}),/rejected: boom/);
});

test('ratchet running/pass comments describe the ratchet checker, not Lean kernels',()=>{
 const pr={number:5,head:{sha:commit('a')},base:{repo:{full_name:'o/r'}}};
 const ratchet={id:'keccak24',checker:KECCAK.checker,metric:'and_gates',direction:'minimize',reference_hash:KECCAK.reference_hash,min_step_delta:64,best:'38400'};
 const running=formatPreflightComment({pr,recordPath:'r.json',status:'running',ratchet});
 assert.match(running,/pinned isolated `keccak24-circuit-v1` ratchet checker/);assert.doesNotMatch(running,/Lean/);
 const pass=formatPreflightComment({pr,recordPath:'r.json',status:'ratchet-pass',elapsedSeconds:7,ratchet:{...ratchet,metric_value:38000}});
 assert.doesNotMatch(pass,/6-checker|leanchecker/);
});

// ------------------------------------------------------------------ exact length errors (#132 fix 3, ratchet)

test('ratchet length errors report the exact range and actual length',()=>{
 assert.throws(()=>validateOpenArtifactBytes(Buffer.from('{}'),'ratchet'),/ratchet artifact must contain 3\.\.50,331,648 bytes \(got 2\)/);
 assert.throws(()=>validateOpenArtifactBytes(Buffer.from('{}'),'formal'),/artifact must contain 3\.\.32,768 UTF-8 bytes \(got 2\)/);
 assert.throws(()=>validateOpenArtifactBytes(Buffer.alloc(12001,'a'),'research-note'),/3\.\.12,000 UTF-8 bytes \(got 12,001\)/);
 const problem={descriptor:{id:'keccak-proving'},policy:{version:8,checker:'hybrid-lean-and-ratchet-v1',ratchets:[KECCAK]}};
 const long=ratchetRecord({evidence:{...ratchetRecord().evidence,ratchet:'x'.repeat(65)}});
 assert.throws(()=>validateOpenSubmission(long,{wallet:account.address,problem}),/ratchet id 1\.\.64 chars \[a-z\]\[a-z0-9_-\]\*, got 65\)/);
 const short=ratchetRecord({evidence:{...ratchetRecord().evidence,reproduce:'short'}});
 assert.throws(()=>validateOpenSubmission(short,{wallet:account.address,problem}),/kind formal\|research-note\|ratchet; reproduce 20\.\.1000 chars, got 5\)/);
 assert.throws(()=>validateRatchetSummary('x'.repeat(32769),{}),/bounded ratchet summary required \(3\.\.32,768 bytes, got 32769\)/);
 assert.throws(()=>validateRatchetSummary('{}',{}),/\(3\.\.32,768 bytes, got 2\)/);
});

// ------------------------------------------------------------------ single-RPC pnp list + v6 paged inheritance

function v6Problem(overrides={}){
 return {policyHash:hash('p'),policy:{version:8},descriptor:{id:'keccak-proving',protocol:{commit:commit('c')}},
  deployment:{protocolVersion:6,problem:'keccak-proving',repository:'o/keccak',branch:'research',chainId:61999,contract:address('1'),
   pagedPredecessor:{chain_id:61999,address:address('5'),count:17,pages:2,root:hash('1')},...overrides}};
}
function liveRecord(id,{status='credited',contract=address('1'),policy=hash('p')}={}){
 return {status,round:0,credited_points:status==='credited'?'400':'0',award_budget:'400',impact_reserve:'80',reserve_settled:true,digest:hash('d'),evidence_digest:hash('d'),
  evidence:{id,problem:'keccak-proving',repository:'o/keccak',branch:'research',contract,policy,evidence_kind:'formal',verification:'verified',kind:'lemma',
   statement_hash:hash('6'),bundle_hash:hash('9'),artifact_hash:hash('9')},
  ...(status==='credited'?{prior_card:{id,claim:'c'.repeat(600),formal_statement:'s',statement_hash:hash('6'),artifact_hash:hash('9'),evidence_kind:'formal'}}:{})};
}
// Native get_inheritance for a migrated record: record_hash binds the stored record (no view decorations).
const pagedInheritance=(record,changes={})=>({inherited:true,predecessor:address('5'),page:0,original_record_hash:hash('a'),original_impact_hash:hash('b'),
 record_hash:openMigrationHash(openStoredRecord(record,v6Problem())),...changes});

test('pnp list on ResearchV6 is one list_contribution_summaries RPC, including migrated records',async()=>{
 const problem=v6Problem();
 const live=liveRecord('pr-2-aaaaaaaaaaaa-bbbbbbbbbbbb'),pending=liveRecord('pr-3-aaaaaaaaaaaa-cccccccccccc',{status:'submitted'});
 delete pending.prior_card;
 const migrated=liveRecord('pr-1-aaaaaaaaaaaa-dddddddddddd',{contract:address('5'),policy:hash('0')});
 const items=[{id:migrated.evidence.id,record:migrated,inheritance:pagedInheritance(migrated)},
  {id:live.evidence.id,record:live,inheritance:{inherited:false}},{id:pending.evidence.id,record:pending,inheritance:{inherited:false}}];
 const calls=[];
 const native=async(method,args)=>{calls.push([method,args]);
  if(method==='list_contribution_summaries')return {total:5,offset:args[0],limit:args[1],next_offset:3,items};throw Error('unexpected '+method);};
 const out=await listOpenContributions({native,problem,offset:0,limit:3});
 assert.deepEqual(calls,[['list_contribution_summaries',[0,3]]]);
 assert.equal(out.reads,1);assert.equal(out.next,'pnp list 3 3');assert.equal(out.total,5);
 assert.deepEqual(out.items.map(i=>i.id),items.map(i=>i.id));
 assert.equal(out.items[0].inheritance.inherited,true);
 assert.equal(out.items[1].scope.claim,'c'.repeat(600));assert.equal(out.items[1].eligible_dependency,true);
 assert.equal(out.items[2].scope.claim,null);assert.equal(out.items[2].eligible_dependency,false);
 // Default page is still 10, and v5 deployments keep list_contributions + get.
 calls.length=0;
 await listOpenContributions({native:async(m,a)=>{calls.push([m,a]);return {total:0,offset:a[0],limit:a[1],next_offset:null,items:[]};},problem});
 assert.deepEqual(calls,[['list_contribution_summaries',[0,10]]]);
});

test('ResearchV6 summary pages fail closed on malformed shape, foreign records and forged inheritance',async()=>{
 const problem=v6Problem();
 const migrated=liveRecord('pr-1-aaaaaaaaaaaa-dddddddddddd',{contract:address('5'),policy:hash('0')});
 const run=(page)=>listOpenContributions({native:async()=>page,problem,offset:0,limit:1});
 const good={total:1,offset:0,limit:1,next_offset:null,items:[{id:migrated.evidence.id,record:migrated,inheritance:pagedInheritance(migrated)}]};
 assert.equal((await run(good)).items.length,1);
 for(const bad of [{...good,offset:1},{...good,limit:2},{...good,next_offset:1},{...good,items:[]},
  {...good,items:[{...good.items[0],extra:1}]},{...good,items:[{...good.items[0],id:'pr-9-x'}]}])
  await assert.rejects(run(bad),/Malformed bounded native contribution summary page/);
 for(const inheritance of [{inherited:false},pagedInheritance(migrated,{predecessor:address('6')}),pagedInheritance(migrated,{page:2}),
  pagedInheritance(migrated,{record_hash:hash('f')}),{...pagedInheritance(migrated),snapshot_hash:hash('1')},
  // Hashing the get() view (with prior_card/evidence_digest) is not the native commitment.
  pagedInheritance(migrated,{record_hash:openMigrationHash(migrated)})])
  await assert.rejects(run({...good,items:[{...good.items[0],inheritance}]}),/paged inheritance commitment mismatch/);
 await assert.rejects(listOpenContributions({native:async()=>good,problem:v6Problem({pagedPredecessor:undefined}),offset:0,limit:1}),/foreign contract/);
});

test('pnp show / dependency reads accept migrated v6 records through get_inheritance (paged predecessor)',async()=>{
 const problem=v6Problem(),migrated=liveRecord('pr-1-aaaaaaaaaaaa-dddddddddddd',{contract:address('5'),policy:hash('0')});
 const reads=[];
 const result=await readOpenRecordInheritance(migrated,migrated.evidence.id,problem,async id=>{reads.push(id);return pagedInheritance(migrated);});
 assert.deepEqual(reads,[migrated.evidence.id]);assert.equal(result.inherited,true);
 await assert.rejects(readOpenRecordInheritance(migrated,migrated.evidence.id,problem),/authenticated predecessor record required/);
 const own=liveRecord('pr-2-aaaaaaaaaaaa-bbbbbbbbbbbb');
 assert.deepEqual(await readOpenRecordInheritance(own,own.evidence.id,problem,()=>assert.fail('no read for own records')),{inherited:false});
});

test('red-team S4: tracker and preflight comment lookups ignore user-pasted markers',async()=>{
 const {syncOpenTrackingComment}=await import('../github/open-worker.mjs');
 const {syncPreflightComment,PREFLIGHT_MARKER}=await import('../github/open-preflight.mjs');
 const calls=[];
 const comments=[{id:50,user:{id:9,type:'User'},body:'<!-- open-mathematics-status:42 --> spoof'},{id:51,user:{id:9,type:'User'},body:PREFLIGHT_MARKER+' spoof'}];
 const github={request:async(url,opts)=>{calls.push([url,opts?.method??'GET']);if(url.endsWith('?per_page=100'))return comments;return {id:77};}};
 const state={trackingCommentId:null,lastBody:null};
 assert.equal(await syncOpenTrackingComment({github,prNumber:3,commentId:42,body:'status',state}),77);
 assert.equal(await syncPreflightComment({github,prNumber:3,body:'preflight'}),77);
 assert.deepEqual(calls.filter(([,m])=>m!=='GET'),[['/issues/3/comments','POST'],['/issues/3/comments','POST']],'never PATCHes a user comment');
 // The bot's own marker comment is reused.
 comments.push({id:60,user:{type:'Bot'},body:PREFLIGHT_MARKER});calls.length=0;
 assert.equal(await syncPreflightComment({github,prNumber:3,body:'again'}),60);
 assert.deepEqual(calls.at(-1),['/issues/comments/60','PATCH']);
});

test('red-team F9: hosted preflight inspects a real 3.5 MB ratchet artifact end to end (no 32 KB cap, no Lean)',async()=>{
 const {inspectPreflightPR}=await import('../github/open-preflight.mjs');
 const record=ratchetRecord();
 const recordBytes=Buffer.from(JSON.stringify(record,null,2)+'\n');
 const artifactBytes=Buffer.from(JSON.stringify({format:'keccak24-circuit-v1',stages:[],pad:'x'.repeat(3_500_000)}));
 const gitSha=bytes=>createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
 const blobs={[gitSha(recordBytes)]:recordBytes,[gitSha(artifactBytes)]:artifactBytes};
 const HEAD=commit('a'),BASE=commit('b');
 const headTree=[{path:'research/submissions/example.json',mode:'100644',type:'blob',sha:gitSha(recordBytes)},
  {path:'research/artifacts/example.json',mode:'100644',type:'blob',sha:gitSha(artifactBytes)}];
 const problem={descriptor:{id:'keccak-proving'},policy:{version:8,checker:'hybrid-lean-and-ratchet-v1',ratchets:[KECCAK]},
  deployment:{repository:'owner/problem',branch:'research',minimumGitHubAccountAgeDays:30}};
 const github={token:null,
  fetcher:async()=>new Response(JSON.stringify({id:17,type:'User',created_at:'2024-01-02T12:00:00Z'}),{status:200,headers:{'content-type':'application/json'}}),
  pr:async()=>({number:5,state:'open',merged:false,user:{id:17,login:'alice'},head:{sha:HEAD},base:{ref:'research',sha:BASE,repo:{full_name:'owner/problem'}}}),
  branchHead:async()=>BASE,
  commit:async sha=>({sha,tree:{sha:sha===HEAD?commit('1'):commit('2')},parents:[{sha:BASE}]}),
  request:async url=>{
   if(url.endsWith('/comments?per_page=100'))return [];
   if(url.includes('/check-runs'))return {check_runs:[]};
   if(url.startsWith('/git/trees/'))return {truncated:false,tree:url.includes(commit('1'))?headTree:[]};
   const m=url.match(/^\/git\/blobs\/([a-f0-9]{40})$/);
   if(m){const bytes=blobs[m[1]];return {sha:m[1],encoding:'base64',size:bytes.length,content:bytes.toString('base64')};}
   throw Error('unexpected '+url);
  }};
 const inspected=await inspectPreflightPR({github,problem,prNumber:5,now:Date.parse('2026-12-01T00:00:00Z')});
 assert.equal(inspected.submission.evidence.kind,'ratchet');
 assert.equal(inspected.artifactBytes.length,artifactBytes.length);
 assert.ok(inspected.artifactBytes.length>3_000_000);
 assert.equal(inspected.bundle,null,'no Lean bundle parsing for ratchets');
});
