import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {
 ETHLIB_PQ_UPSTREAM,
 assertEthlibContributingCompliance,
 bundleImportsEthlib,
 lintEthlibSource,
 policyEthlibLint,
 stripLeanCommentsAndStrings,
} from '../src/ethlib-lint.mjs';
import {
 FULL_LEAN,
 LEGACY_V7_LIBRARIES,
 V7_LIBRARIES,
 estimateBundleRisks,
 validateFullLeanBundle,
} from '../src/full-lean.mjs';
import {
 loadOpenProblem,
 sha256,
 validateOpenArtifactBytes,
} from '../src/open-research.mjs';
import {
 exportEthlibBundle,
 formalBundleTemplate,
 localCheckResult,
 submissionTemplate,
 toolRoot,
} from '../scripts/open-agent.mjs';

const json=value=>JSON.stringify(value,null,2)+'\n';
const commit=ch=>ch.repeat(40);
const address=ch=>'0x'+ch.repeat(40);
const hash=ch=>ch.repeat(64);

function v7Policy(overrides={}){
 return {
  version:7,
  problem:'verified-ethereum',
  repository:'MuncleUscles/verified-ethereum',
  branch:'research',
  objective:'Establish machine-checked post-quantum Ethereum protocol theorems over EthLib@pq.',
  toolchain:FULL_LEAN.toolchain,
  allowed_axioms:FULL_LEAN.axioms,
  admission:'open',
  notes:'Policy v7 pinned EthLib@pq workspace baseline with six serialized kernels.',
  mathlib:{repository:'leanprover-community/mathlib4',commit:FULL_LEAN.mathlibCommit},
  libraries:structuredClone(V7_LIBRARIES),
  checker:FULL_LEAN.checker,
  ...overrides,
 };
}

test('lintEthlibSource rejects consensus-specs, execution-specs, and pyspec across comments, docstrings, URLs, strings, and identifiers',()=>{
 const badSource=[
  '/-!',
  '# XMSS envelope theorem',
  ' Derived from https://github.com/ethereum/consensus-specs/blob/dev/specs/phase0/beacon-chain.md',
  '-/',
  'namespace Contribution',
  '-- Step 1: mirrors execution-specs block header check.',
  '/-- Matches CONSENSUS_SPECS and execution_specs helper behavior, plus pyspec vectors. -/',
  'def consensus_specs_tag : String := "github.com/ethereum/execution-specs"',
  'theorem result : True := trivial',
  'end Contribution',
  '',
 ].join('\n');

 const findings=lintEthlibSource(badSource);
 const byLine=findings.map(v=>[v.line,v.rule,v.match.toLowerCase()]);
 assert.deepEqual(byLine,[
  [3,'forbidden-spec-citation','consensus-specs'],
  [6,'forbidden-spec-citation','execution-specs'],
  [7,'forbidden-spec-citation','consensus_specs'],
  [7,'forbidden-spec-citation','execution_specs'],
  [7,'forbidden-spec-citation','pyspec'],
  [8,'forbidden-spec-citation','consensus_specs'],
  [8,'forbidden-spec-citation','execution-specs'],
 ]);
 assert.throws(
  ()=>assertEthlibContributingCompliance(badSource),
  /line 3:\d+ \[forbidden-spec-citation\].*consensus-specs/,
 );
});

test('lintEthlibSource enforces deterministic EthLib proof/command rules without rejecting valid FullLean v2 structure',()=>{
 // Valid single-file bundle with module doc, `#` markdown heading, array/vector literals, primed identifiers, >100-char lines, and `decide`.
 const cleanSource=[
  '/-!',
  '# Clean EthLib proof bundle',
  '',
  'Cites EIP-4844 and FIPS 202 Algorithm 8 directly without naming Python reference repositories.',
  '-- Even mentioning #eval or sorry or native_decide inside a comment is fine.',
  '-/',
  'namespace Contribution',
  '',
  'def sampleVec : Array Nat := #[1, 2, 3]',
  'def labelText : String := "#check sorry native_decide vcgen"',
  "theorem prime_ident_ok (x' y' : Nat) (h : x' = y') : x' = y' ∧ EthLib.Cryptography.Xmss.XMSS_SIGNATURE_SIZE = 1556 := by",
  '  exact ⟨h, by decide⟩',
  '',
  'end Contribution',
  '',
 ].join('\n');
 assert.deepEqual(lintEthlibSource(cleanSource),[]);
 assert.doesNotThrow(()=>assertEthlibContributingCompliance(cleanSource));

 // Deterministic code violations outside comments/strings:
 const dirtySource=[
  'namespace Contribution',
  '#check Nat',
  'set_option maxRecDepth 1000 in #eval 1 + 1',
  'axiom forged : False',
  '@[extern "c_fn"] opaque extFn : Nat → Nat',
  'theorem bad1 : True := by sorry',
  'theorem bad2 : (1 : Nat) = 1 := by native_decide',
  'theorem bad3 : (1 : Nat) = 1 := by decide +native',
  'theorem bad4 : True := by vcgen',
  'end Contribution',
  '',
 ].join('\n');
 const rules=lintEthlibSource(dirtySource).map(v=>[v.line,v.rule,v.match]);
 assert.deepEqual(rules,[
  [2,'lean-build-command','#check'],
  [3,'lean-build-command','#eval'],
  [4,'forbidden-decl-override','axiom'],
  [5,'forbidden-decl-override','extern'],
  [6,'unfinished-proof','sorry'],
  [7,'compiler-trusting-tactic','native_decide'],
  [8,'compiler-trusting-tactic','decide +native'],
  [9,'experimental-vcgen','vcgen'],
 ]);

 // Primed identifier before string/comment does not corrupt stripping.
 const stripped=stripLeanCommentsAndStrings("let a' := \"#eval\"\n#print Nat\n");
 assert.match(stripped,/#print Nat/);
});

test('JS lintEthlibSource and Python full_lean.bundle.lint_ethlib_source produce identical findings',()=>{
 const corpus=[
  '/-! # Heading',
  'See https://github.com/ethereum/consensus-specs and execution_specs.',
  '-/',
  'namespace Contribution',
  "def keepPrime (x' : Nat) : Array Nat := #[x', 2]",
  '#print axioms keepPrime',
  '@[csimp] theorem bad_csimp : keepPrime = keepPrime := by bv_decide',
  'theorem unfinished : True := by admit',
  'theorem exp : True := by mvcgen',
  'end Contribution',
  '',
 ].join('\n');

 const jsFindings=lintEthlibSource(corpus);
 const pyScript='import json, sys; sys.path.insert(0, "lean"); from full_lean.bundle import lint_ethlib_source; print(json.dumps(lint_ethlib_source(sys.stdin.read())))';
 const pyRun=spawnSync('python3',['-B','-c',pyScript],{cwd:toolRoot,input:corpus,encoding:'utf8',timeout:10000});
 assert.equal(pyRun.status,0,pyRun.stderr);
 const pyFindings=JSON.parse(pyRun.stdout);
 assert.deepEqual(jsFindings,pyFindings);
});

test('Policy v7/v8 ethlibLint / ethlib_lint validation and hard-fail gate on formal bundles and research notes',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ethlib-lint-policy-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.mkdirSync(path.join(dir,'.open-math'),{recursive:true});

 const writeProblem=pol=>{
  const bytes=json(pol);
  fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),bytes);
  fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({
   schemaVersion:5,id:pol.problem,repository:pol.repository,
   branch:'research',configBranch:'main',
   protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('1')},
   policy:{path:'.open-math/open-policy.json',sha256:sha256(bytes)},
  }));
 };

 for(const [flagObj,expected] of [
  [{ethlibLint:true},true],
  [{ethlib_lint:true},true],
  [{ethlibLint:false},false],
  [{ethlib_lint:false},false],
  [{noSelfDefsInStatement:true,ethlibLint:true},true],
 ]){
  writeProblem(v7Policy(flagObj));
  const loaded=loadOpenProblem(dir,{requireDeployment:false});
  assert.equal(policyEthlibLint(loaded.policy),expected);
 }

 // Policy v8 also accepts ethlibLint / ethlib_lint alongside ratchets.
 writeProblem({
  ...v7Policy({problem:'pq-ratchets',repository:'MuncleUscles/pq-ratchets',ethlibLint:true}),
  version:8,
  checker:'hybrid-lean-and-ratchet-v1',
  ratchets:[{
   id:'xmss-verify',checker:'evm-equivalence-v1',metric:'evm_gas',direction:'minimize',
   baseline_value:500000,min_step_delta:1000,hard_bound:10000,reference_hash:hash('a'),
  }],
 });
 assert.equal(policyEthlibLint(loadOpenProblem(dir,{requireDeployment:false}).policy),true);

 // Mutually exclusive, non-boolean, or Policy v6 placement rejected.
 for(const bad of [
  v7Policy({ethlibLint:'true'}),
  v7Policy({ethlib_lint:1}),
  v7Policy({ethlibLint:true,ethlib_lint:false}),
  {
   version:6,problem:'p-vs-np',repository:'MuncleUscles/p-vs-np',branch:'research',
   objective:'Investigate useful mathematical components toward resolving P versus NP.',
   toolchain:FULL_LEAN.toolchain,allowed_axioms:FULL_LEAN.axioms,admission:'open',
   notes:'Policy v6 Mathlib-only baseline does not accept v7 library flags.',
   mathlib:{repository:'leanprover-community/mathlib4',commit:FULL_LEAN.mathlibCommit},
   checker:FULL_LEAN.checker,ethlibLint:true,
  },
 ]){
  writeProblem(bad);
  assert.throws(()=>loadOpenProblem(dir,{requireDeployment:false}),/boolean|at most one|exact open policy/);
 }

 const violatingBundle={
  ...formalBundleTemplate({policyVersion:7}),
  source:'namespace Contribution\n-- Follows ethereum/consensus-specs phase0 rule.\ntheorem result : True := trivial\nend Contribution\n',
 };
 const bundleBytes=Buffer.from(json(violatingBundle));
 // Passes structural validation when ethlibLint is false; hard-fails when ethlibLint is true.
 assert.equal(validateFullLeanBundle(violatingBundle,{policyVersion:7,ethlibLint:false}),violatingBundle);
 assert.throws(()=>validateFullLeanBundle(violatingBundle,{policyVersion:7,ethlibLint:true}),/line 2:21 \[forbidden-spec-citation\].*consensus-specs/);
 assert.throws(()=>validateOpenArtifactBytes(bundleBytes,'formal',{policyVersion:7,ethlibLint:true}),/forbidden-spec-citation/);

 // Markdown research notes also enforce spec-citation rules when ethlibLint is true, while allowing `#` headings.
 const cleanNote=Buffer.from('# Formalizing EIP-4844 KZG checks\n\nWe prove soundness directly from EIP-4844 and RFC 9380 §5.3.1.\n');
 const badNote=Buffer.from('# Note\n\nSee https://github.com/ethereum/execution-specs for the reference loop.\n');
 assert.ok(validateOpenArtifactBytes(cleanNote,'research-note',{policyVersion:7,ethlibLint:true}));
 assert.throws(()=>validateOpenArtifactBytes(badNote,'research-note',{policyVersion:7,ethlibLint:true}),/line 3:33 \[forbidden-spec-citation\].*execution-specs/);
});

test('estimateBundleRisks and localCheckResult surface ethlib-contributing-violation automatically whenever EthLib.* is imported',()=>{
 const ethlibWithCitation={
  version:2,
  imports:['EthLib.Cryptography.Xmss.Types'],
  source:'namespace Contribution\n-- Ported from consensus-specs beacon-chain.md\ntheorem result : EthLib.Cryptography.Xmss.XMSS_SIGNATURE_SIZE = 1556 := by decide\nend Contribution\n',
  theorem:'Contribution.result',
  dependencies:[],
 };
 assert.equal(bundleImportsEthlib(ethlibWithCitation),true);

 // Even with ethlibLint: false (unset in open-policy.json), importing EthLib.* surfaces the warning!
 const risks=estimateBundleRisks(ethlibWithCitation,{policyVersion:7,ethlibLint:false});
 const warning=risks.warnings.find(w=>w.code==='ethlib-contributing-violation');
 assert.ok(warning);
 assert.match(warning.message,/line 2:16 \[forbidden-spec-citation\]/);
 assert.equal(warning.violations.length,1);

 const checked=localCheckResult(
  {result:'syntax-pass',mode:'syntax-only',verified:false,production_verified:false,verification:'syntax-only'},
  {lean:false,bundle:ethlibWithCitation,policyVersion:7},
 );
 assert.ok(checked.diagnostics.warnings.some(w=>w.code==='ethlib-contributing-violation'));

 // Clean EthLib.* bundle produces zero EthLib violations.
 const cleanStarter=formalBundleTemplate({policyVersion:7});
 const cleanRisks=estimateBundleRisks(cleanStarter,{policyVersion:7});
 assert.equal(cleanRisks.warnings.some(w=>w.code==='ethlib-contributing-violation'),false);

 // Non-EthLib Mathlib-only bundle without ethlibLint: true does not emit ethlib-contributing-violation.
 const mathlibOnly={
  version:2,
  imports:['Mathlib.Data.Nat.Basic'],
  source:'namespace Contribution\n-- Mentions consensus-specs on a non-EthLib track.\ntheorem result : True := trivial\nend Contribution\n',
  theorem:'Contribution.result',
  dependencies:[],
 };
 assert.equal(bundleImportsEthlib(mathlibOnly),false);
 assert.equal(estimateBundleRisks(mathlibOnly,{policyVersion:6,ethlibLint:false}).warnings.some(w=>w.code==='ethlib-contributing-violation'),false);
 assert.equal(estimateBundleRisks(mathlibOnly,{policyVersion:7,ethlibLint:true}).warnings.some(w=>w.code==='ethlib-contributing-violation'),true);
});

test('pnp export-ethlib exports clean upstream-ready .lean source + Co-Authored-By trailer and fails closed on violations',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ethlib-export-cli-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const protocol=path.join(root,'protocol'),problemWarn=path.join(root,'problem-warn'),problemStrict=path.join(root,'problem-strict'),problemLegacy=path.join(root,'problem-legacy'),work=path.join(root,'work');
 for(const d of [protocol,work,path.join(problemWarn,'.open-math'),path.join(problemStrict,'.open-math'),path.join(problemLegacy,'.open-math')])fs.mkdirSync(d,{recursive:true});
 for(const folder of ['src','scripts','github','lean','contracts'])fs.cpSync(path.join(toolRoot,folder),path.join(protocol,folder),{recursive:true});
 fs.copyFileSync(path.join(toolRoot,'package.json'),path.join(protocol,'package.json'));
 fs.symlinkSync(path.join(toolRoot,'node_modules'),path.join(protocol,'node_modules'));
 fs.writeFileSync(path.join(protocol,'.gitignore'),'node_modules\n');
 const git=(...args)=>execFileSync('git',args,{cwd:protocol,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
 git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-qm','Fixture protocol');
 const headCommit=git('rev-parse','HEAD');
 const codeHash=sha256(fs.readFileSync(path.join(protocol,'contracts/research_v5.py')));

 const setupProblem=(dir,pol)=>{
  const pBytes=json(pol),pHash=sha256(pBytes);
  fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),pBytes);
  fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({
   schemaVersion:5,id:pol.problem,repository:pol.repository,branch:'research',configBranch:'main',
   protocol:{repository:'MuncleUscles/pnp.fun',commit:headCommit},
   policy:{path:'.open-math/open-policy.json',sha256:pHash},
  }));
  fs.writeFileSync(path.join(dir,'.open-math/open-deployment.json'),json({
   protocolVersion:5,problem:pol.problem,repository:pol.repository,branch:'research',chainId:61999,
   contract:address('1'),codeHash,verifier:address('2'),executor:address('3'),
   origin:'https://ethpq.org',windowSeconds:300,minimumGitHubAccountAgeDays:30,appId:1,verifierAppId:2,
   legacyLedgers:[],policyHash:pHash,
  }));
 };
 setupProblem(problemWarn,v7Policy());
 setupProblem(problemStrict,v7Policy({ethlibLint:true}));
 setupProblem(problemLegacy,v7Policy({libraries:structuredClone(LEGACY_V7_LIBRARIES)}));

 const invoke=(probDir,...args)=>spawnSync(
  process.execPath,
  [path.join(protocol,'scripts/open-agent.mjs'),...(probDir?['--problem',probDir]:[]),...args],
  {cwd:work,encoding:'utf8',timeout:15000,env:{...process.env,OPEN_MATH_PROBLEM_DIR:'',GITHUB_TOKEN:'',GH_TOKEN:''}},
 );

 const wallet=address('a');
 const sub=submissionTemplate('xmss-size',wallet,{kind:'formal',problem:'verified-ethereum'});
 Object.assign(sub,{
  title:'XMSS constant sanity bound over EthLib@pq',
  claim:'Establishes a machine-checked property over EthLib.Cryptography.Xmss.XMSS_SIGNATURE_SIZE.',
  novelty:'Provides a standalone formal regression bundle targeting ethereum/EthLib pq.',
  research_direction:'Post-quantum signature formalization over EthLib',
  provenance:{
   mode:'formalization',
   sources:[{
    reference:'https://www.rfc-editor.org/rfc/rfc8391',
    title:'RFC 8391: XMSS: eXtended Merkle Signature Scheme',
    authors:['Andreas Huelsing','Denis Butin','Stefan-Lukas Gazdag','Joost Rijneveld','Aziz Mohaisen'],
    relationship:'Formalizes the XMSS signature byte size relation from RFC 8391 Section 4.1.',
    priority_evidence:'Published as IETF Informational RFC 8391 in May 2018.',
   }],
   discovery_basis:'Formalized directly from RFC 8391 Section 4.1 over EthLib.Cryptography.Xmss.Types.',
  },
  attribution:{wallet,contributions:'Authored by @alice-pq with Lean 4 kernel proofs.'},
  limitations:'Covers only the constant size relation, not multi-instance security.',
 });
 const cleanBundle={
  version:2,
  imports:['EthLib.Cryptography.Xmss.Types','Mathlib.Tactic.NormNum'],
  source:[
   '/-!',
   '# Proofs: XMSS signature byte size',
   '',
   'Matches the parameter layout specified in RFC 8391 §4.1.',
   '-/',
   '',
   'namespace EthLib.Cryptography.Xmss',
   '',
   '/-- The serialized XMSS signature occupies 1556 bytes. -/',
   'theorem xmss_signature_size_eq : XMSS_SIGNATURE_SIZE = 1556 := by',
   '  decide',
   '',
   'end EthLib.Cryptography.Xmss',
   '',
  ].join('\n'),
  theorem:'EthLib.Cryptography.Xmss.xmss_signature_size_eq',
  dependencies:[],
 };
 fs.mkdirSync(path.join(work,'research/submissions'),{recursive:true});
 fs.mkdirSync(path.join(work,'research/artifacts'),{recursive:true});
 fs.writeFileSync(path.join(work,'research/submissions/xmss-size.json'),json(sub));
 fs.writeFileSync(path.join(work,'research/artifacts/xmss-size.json'),json(cleanBundle));

 // 1. Roundtrip export from submission record to OUT_LEAN_FILE (auto-appends .lean, extracts @alice-pq).
 let r=invoke(problemStrict,'export-ethlib','research/submissions/xmss-size.json','export/XmssSize');
 assert.equal(r.status,0,r.stderr);
 const summary=JSON.parse(r.stdout);
 assert.equal(summary.record,'research/submissions/xmss-size.json');
 assert.equal(summary.artifact,'research/artifacts/xmss-size.json');
 assert.equal(summary.written,'export/XmssSize.lean');
 assert.equal(summary.upstream.repository,'ethereum/EthLib');
 assert.equal(summary.upstream.base,'pq');
 assert.equal(summary.upstream.commit,ETHLIB_PQ_UPSTREAM.commit);
 assert.equal(summary.upstream.pin,'EthLib@102cfcdca98a8fd0979a0ca5d354147007f1ec96');
 assert.equal(summary.upstream.pin_verified,true);
 assert.equal(summary.attribution.wallet,wallet);
 assert.equal(summary.attribution.github,'alice-pq');
 assert.equal(summary.co_authored_by,'Co-Authored-By: alice-pq <alice-pq@users.noreply.github.com>');

 const writtenLean=fs.readFileSync(path.join(work,'export/XmssSize.lean'),'utf8');
 assert.ok(writtenLean.startsWith('import EthLib.Cryptography.Xmss.Types\nimport Mathlib.Tactic.NormNum\n\n/-!\n'));
 assert.doesNotMatch(writtenLean,/\bB_[a-f0-9]{64}\b/);
 assert.doesNotMatch(writtenLean,/import Init\b/);
 assert.equal(sha256(Buffer.from(writtenLean,'utf8')),summary.source_sha256);

 // Refuses to overwrite existing file.
 r=invoke(problemStrict,'export-ethlib','research/submissions/xmss-size.json','export/XmssSize.lean');
 assert.notEqual(r.status,0);
 assert.match(r.stderr,/Refusing to overwrite/);

 // 2. Direct bundle export without OUT_LEAN_FILE (and without --problem), with --github and --module-system.
 r=invoke(null,'export-ethlib','research/artifacts/xmss-size.json','--github','tcoratger','--module-system');
 assert.equal(r.status,0,r.stderr);
 const directSummary=JSON.parse(r.stdout);
 assert.equal(directSummary.co_authored_by,'Co-Authored-By: tcoratger <tcoratger@users.noreply.github.com>');
 assert.ok(directSummary.source.startsWith('module\n\npublic import EthLib.Cryptography.Xmss.Types\npublic import Mathlib.Tactic.NormNum\n\n@[expose] public section\n\n'));

 // 3. Legacy policy pin (EthLib@212d502f) is rejected by upstream pin check.
 r=invoke(problemLegacy,'export-ethlib','research/submissions/xmss-size.json');
 assert.notEqual(r.status,0);
 assert.match(r.stderr,/Upstream pin mismatch.*212d502f4cdecf59985e427a7c31e5a623be5416/);

 // 4. Internal B_<hash> or PnpTrunk pollution is rejected before writing anything.
 const pollutedPath=path.join(work,'research/artifacts/polluted.json');
 fs.writeFileSync(pollutedPath,json({
  ...cleanBundle,
  source:`namespace Contribution\ntheorem t : True := _root_.B_${hash('b')}.Contribution.result\nend Contribution\n`,
  theorem:'Contribution.t',
 }));
 assert.throws(
  ()=>exportEthlibBundle({worktree:work,file:'research/artifacts/polluted.json',outFile:'export/NeverWritten.lean'}),
  /B_<hash>/,
 );
 assert.equal(fs.existsSync(path.join(work,'export/NeverWritten.lean')),false);

 // 5. Violating bundle (citing consensus-specs):
 // - On problemWarn (ethlibLint not set): `pnp check` succeeds AND surfaces `ethlib-contributing-violation` in diagnostics!
 // - On problemStrict (ethlibLint: true): `pnp check` hard-fails!
 // - `pnp export-ethlib` ALWAYS hard-fails with exact line number & snippet and writes no file!
 const badBundle={
  ...cleanBundle,
  source:'namespace Contribution\n-- Adapted from https://github.com/ethereum/consensus-specs/tree/pq\ntheorem xmss_signature_size_eq : EthLib.Cryptography.Xmss.XMSS_SIGNATURE_SIZE = 1556 := by decide\nend Contribution\n',
  theorem:'Contribution.xmss_signature_size_eq',
 };
 fs.writeFileSync(path.join(work,'research/artifacts/xmss-size.json'),json(badBundle));

 r=invoke(problemWarn,'check','research/submissions/xmss-size.json');
 assert.equal(r.status,0,r.stderr);
 const checkOut=JSON.parse(r.stdout);
 assert.ok(checkOut.diagnostics.warnings.some(w=>w.code==='ethlib-contributing-violation'));

 r=invoke(problemStrict,'check','research/submissions/xmss-size.json');
 assert.notEqual(r.status,0);
 assert.match(r.stderr,/line 2:\d+ \[forbidden-spec-citation\].*consensus-specs/);

 r=invoke(problemWarn,'export-ethlib','research/submissions/xmss-size.json','export/ShouldNotExist.lean');
 assert.notEqual(r.status,0);
 assert.match(r.stderr,/line 2:\d+ \[forbidden-spec-citation\].*consensus-specs/);
 assert.equal(fs.existsSync(path.join(work,'export/ShouldNotExist.lean')),false);
});
