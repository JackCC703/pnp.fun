import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {FULL_LEAN,FORMAL_SUMMARY_FORMAT,LEGACY_V7_LIBRARIES,PQ_THEORY_V7_LIBRARIES,PRIOR_V7_LIBRARIES,V7_LIBRARIES,VERIFIED_ETHEREUM_V7_LIBRARIES,estimateBundleRisks,formalBundleSummary,fullLeanLimits,policyBaselineOnlyStatement,policyNoSelfDefsInStatement,validateFormalBundleSummary,validateFullLeanBundle} from '../src/full-lean.mjs';
import {loadOpenProblem,validateOpenArtifactBytes,sha256,stableJSON} from '../src/open-research.mjs';
import {formalBundleTemplate,formalReuseReference} from '../scripts/open-agent.mjs';
import {resolveOpenDependencies,validateOpenResult,verifyOpenAttestation,writeOpenDependencyManifest} from '../github/open-verify.mjs';
import {canonical,digest} from '../src/security.mjs';

const json=value=>JSON.stringify(value,null,2)+'\n';
const hash=ch=>ch.repeat(64);
const commit=ch=>ch.repeat(40);
const address=ch=>'0x'+ch.repeat(40);

function v7Policy(overrides={}){
 return {
  version:7,
  problem:'post-quantum-signatures',
  repository:'MuncleUscles/post-quantum-signatures',
  branch:'research',
  objective:'Establish machine-checked post-quantum signature security bounds over EthLib.',
  toolchain:FULL_LEAN.toolchain,
  allowed_axioms:FULL_LEAN.axioms,
  admission:'open',
  notes:'Policy v7 pinned EthLib single-workspace baseline with six serialized kernels.',
  mathlib:{repository:'leanprover-community/mathlib4',commit:FULL_LEAN.mathlibCommit},
  libraries:structuredClone(V7_LIBRARIES),
  checker:FULL_LEAN.checker,
  ...overrides,
 };
}

test('v7 bundle validation supports EthLib ecosystem prefixes, PnpTrunk checkpoints, 16 imports and 8 direct dependencies while preserving v6',()=>{
 assert.equal(fullLeanLimits(6).maxDirect,4);
 assert.equal(fullLeanLimits(6).maxBundle,32768);
 assert.equal(fullLeanLimits(6).maxSource,30000);
 assert.equal(fullLeanLimits(6).maxClosure,262144);
 assert.deepEqual(fullLeanLimits(6).prefixes,['Mathlib.']);
 assert.equal(fullLeanLimits(7).maxDirect,8);
 assert.equal(fullLeanLimits(7).maxImported,32);
 assert.equal(fullLeanLimits(7).maxDepth,16);
 assert.equal(fullLeanLimits(7).maxBundle,262144);
 assert.equal(fullLeanLimits(7).maxSource,250000);
 assert.equal(fullLeanLimits(7).maxClosure,2097152);
 assert.equal(fullLeanLimits(7).maxClosureImports,96);
 assert.deepEqual(fullLeanLimits(7).prefixes,[
  'Mathlib.','EthLib.','VCVio.','ArkLib.','QuantumFoundations.','PolyFun.',
  'CompPoly.','FastFields.','Statement.','Common.','LeanXmss.','XmssSecurity.',
  'Sphincs.','FORS.','LeanDa.','PqDas.','LeanVM.','OptimalOTS.','RiscvZkvm.',
  'Spec.','Security.','Bridge.','Fast.','Elf.','RustcIngest.','Kraken.',
  'PnpTrunk.',
 ]);

 const b={
  version:2,
  imports:[
   'Mathlib.Data.Nat.Basic',
   'EthLib.Cryptography.Proofs.Xmss.Unforgeability.MultiKey',
   'VCVio.OracleComp.QueryBound',
   'ArkLib.Data.CodingTheory.Basic',
   'QuantumFoundations.Basic',
   'PolyFun.Basic',
   'CompPoly.Fields.Binary.BF64',
   'Statement.Theorems',
   'LeanXmss.Codec',
   'Sphincs.Security',
   'LeanDa.End',
   'OptimalOTS.OracleAlgorithm',
   'RiscvZkvm.Rv64',
   `PnpTrunk.Epoch_1.B_${hash('a')}`,
  ],
  source:'namespace MultiKeyGoals\ntheorem result : True := trivial\nend MultiKeyGoals\n',
  theorem:'MultiKeyGoals.result',
  dependencies:Array.from({length:8},(_,i)=>({id:`pr-${i+1}-${'a'.repeat(12)}-${'b'.repeat(12)}`,bundle_hash:String(i+1).repeat(64)})),
 };
 assert.throws(()=>validateFullLeanBundle(b),/Mathlib/);
 assert.equal(validateFullLeanBundle(b,{policyVersion:7}),b);
 const bytes=Buffer.from(json(b));
 assert.throws(()=>validateOpenArtifactBytes(bytes,'formal'));
 assert.equal(validateOpenArtifactBytes(bytes,'formal',{policyVersion:7}),json(b));

 const sixteen=Array.from({length:16},(_,i)=>`EthLib.Mod${i}`);
 assert.equal(validateFullLeanBundle({...b,imports:sixteen,dependencies:[]},{policyVersion:7}).imports.length,16);
 assert.equal(validateFullLeanBundle({...b,imports:['Spec.LeanVm','Spec.Schemes.LeanXmss','Security.Theorems','Bridge.SphincsAsm.Statement.X64','Fast.Keccak','Elf.X64','RustcIngest.Generate','Kraken.Basic'],dependencies:[]},{policyVersion:7}).imports.length,8);
 assert.throws(()=>validateFullLeanBundle({...b,imports:[...sixteen,'EthLib.Mod16'],dependencies:[]},{policyVersion:7}),/sixteen/);
 assert.throws(()=>validateFullLeanBundle({...b,dependencies:[...b.dependencies,{id:`pr-9-${'a'.repeat(12)}-${'b'.repeat(12)}`,bundle_hash:hash('9')}]},{policyVersion:7}),/eight direct/);
 for(const bad of ['EthLib','PnpTrunk','Statement','OptimalOTS','Lean.Expr','System.IO','Extern.C','Cslib.Basic','Batteries.Data.List']){
  assert.throws(()=>validateFullLeanBundle({...b,imports:[bad],dependencies:[]},{policyVersion:7}));
 }
});

test('loadOpenProblem and CLI helpers accept exact v7 policy pins (including pq-evm-blueprints) and reject tampered libraries',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'policy-v7-problem-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.mkdirSync(path.join(dir,'.open-math'),{recursive:true});
 const policy=v7Policy(),policyBytes=json(policy),policyHash=sha256(policyBytes);
 fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),policyBytes);
 fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({
  schemaVersion:5,id:'post-quantum-signatures',repository:policy.repository,
  branch:'research',configBranch:'main',
  protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('1')},
  policy:{path:'.open-math/open-policy.json',sha256:policyHash},
 }));
 const loaded=loadOpenProblem(dir,{requireDeployment:false});
 assert.equal(loaded.policy.version,7);
 assert.equal(stableJSON(loaded.policy.libraries),stableJSON(V7_LIBRARIES));

 const bpPolicy=v7Policy({problem:'pq-evm-blueprints',repository:'MuncleUscles/pq-evm-blueprints'}),bpBytes=json(bpPolicy);
 fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),bpBytes);
 fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({
  schemaVersion:5,id:'pq-evm-blueprints',repository:bpPolicy.repository,
  branch:'research',configBranch:'main',
  protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('1')},
  policy:{path:'.open-math/open-policy.json',sha256:sha256(bpBytes)},
 }));
 assert.equal(loadOpenProblem(dir,{requireDeployment:false}).descriptor.id,'pq-evm-blueprints');

 const starter=formalBundleTemplate({policyVersion:7});
 assert.equal(starter.version,2);
 assert.ok(starter.imports.includes('EthLib.Cryptography.Xmss.Types'));
 const ethlibBundle={...starter,imports:['EthLib.Cryptography.Proofs.Xmss.Unforgeability.MultiKey']};
 const proof=json(ethlibBundle),bh=sha256(proof);
 assert.equal(formalReuseReference({evidence_kind:'formal',proof,bundle_hash:bh},{policyVersion:7}).theorem,`B_${bh}.Contribution.result`);

 // Existing deployed v7/v8 policies with the reviewed Dec 7 8-library EthLib@7e6e4b91 baseline,
 // the initial 4-library EthLib@212d502f baseline, the pq-theory Wave 2 baseline, and the
 // verified-ethereum Wave 2 baseline stay valid.
 for(const pinnedLibs of [PRIOR_V7_LIBRARIES,LEGACY_V7_LIBRARIES,PQ_THEORY_V7_LIBRARIES,VERIFIED_ETHEREUM_V7_LIBRARIES]){
  const priorPolicy=v7Policy({libraries:structuredClone(pinnedLibs)}),priorBytes=json(priorPolicy);
  fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),priorBytes);
  fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({
   schemaVersion:5,id:'post-quantum-signatures',repository:priorPolicy.repository,
   branch:'research',configBranch:'main',
   protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('1')},
   policy:{path:'.open-math/open-policy.json',sha256:sha256(priorBytes)},
  }));
  assert.equal(stableJSON(loadOpenProblem(dir,{requireDeployment:false}).policy.libraries),stableJSON(pinnedLibs));
 }

 // Optional noSelfDefsInStatement / no_self_defs_in_statement boolean flags validate strictly.
 for(const [flagObj,expected] of [[{noSelfDefsInStatement:true},true],[{no_self_defs_in_statement:true},true],[{noSelfDefsInStatement:false},false]]){
  const pol=v7Policy(flagObj),bytes=json(pol);
  fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),bytes);
  fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({
   schemaVersion:5,id:'post-quantum-signatures',repository:pol.repository,
   branch:'research',configBranch:'main',
   protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('1')},
   policy:{path:'.open-math/open-policy.json',sha256:sha256(bytes)},
  }));
  const pLoaded=loadOpenProblem(dir,{requireDeployment:false});
  assert.equal(policyNoSelfDefsInStatement(pLoaded.policy),expected);
 }
 for(const badFlags of [{noSelfDefsInStatement:'yes'},{noSelfDefsInStatement:true,no_self_defs_in_statement:true},{baselineOnlyStatement:'yes'}]){
  const pol=v7Policy(badFlags),bytes=json(pol);
  fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),bytes);
  fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({
   schemaVersion:5,id:'post-quantum-signatures',repository:pol.repository,
   branch:'research',configBranch:'main',
   protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('1')},
   policy:{path:'.open-math/open-policy.json',sha256:sha256(bytes)},
  }));
  assert.throws(()=>loadOpenProblem(dir,{requireDeployment:false}),/boolean|at most one/);
 }

 // Optional baselineOnlyStatement boolean flag defaults to false and validates strictly.
 assert.equal(policyBaselineOnlyStatement(v7Policy()),false);
 for(const [flagObj,expected] of [[{baselineOnlyStatement:true},true],[{baselineOnlyStatement:false},false]]){
  const pol=v7Policy(flagObj),bytes=json(pol);
  fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),bytes);
  fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({
   schemaVersion:5,id:'post-quantum-signatures',repository:pol.repository,
   branch:'research',configBranch:'main',
   protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('1')},
   policy:{path:'.open-math/open-policy.json',sha256:sha256(bytes)},
  }));
  const pLoaded=loadOpenProblem(dir,{requireDeployment:false});
  assert.equal(policyBaselineOnlyStatement(pLoaded.policy),expected);
 }

 const withStmtDef=estimateBundleRisks({
  version:2,imports:['EthLib.Cryptography.Xmss.Types'],
  source:'namespace Contribution\ndef MyClaim : Prop := True\ntheorem result : MyClaim := trivial\nend Contribution\n',
  theorem:'Contribution.result',dependencies:[],
 },{policyVersion:7,noSelfDefsInStatement:true});
 assert.ok(withStmtDef.warnings.some(w=>w.code==='self-defs-in-statement'));
 const withProofOnlyDef=estimateBundleRisks({
  version:2,imports:['EthLib.Cryptography.Xmss.Types'],
  source:'namespace Contribution\nprivate def helperVal : Nat := 1556\ntheorem result : EthLib.Cryptography.Xmss.XMSS_SIGNATURE_SIZE = 1556 := by\n  have _h : Nat := helperVal\n  decide\nend Contribution\n',
  theorem:'Contribution.result',dependencies:[],
 },{policyVersion:7,noSelfDefsInStatement:true});
 assert.ok(!withProofOnlyDef.warnings.some(w=>w.code==='self-defs-in-statement'));

 const bad=v7Policy({libraries:[{...V7_LIBRARIES[0],commit:commit('0')},...V7_LIBRARIES.slice(1)]});
 const badBytes=json(bad);
 fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),badBytes);
 fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({
  schemaVersion:5,id:'post-quantum-signatures',repository:policy.repository,
  branch:'research',configBranch:'main',
  protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('1')},
  policy:{path:'.open-math/open-policy.json',sha256:sha256(badBytes)},
 }));
 assert.throws(()=>loadOpenProblem(dir,{requireDeployment:false}),/upstream library pins/);
});

test('v7 dependency resolver accepts 8 direct deps, depth 12 and 16 closure artifacts while validateOpenResult binds libraries',async t=>{
 const policy=v7Policy(),policyHash=sha256(json(policy));
 const problem={
  policy,policyHash,
  descriptor:{id:policy.problem,repository:policy.repository,branch:'research',protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('c')}},
  deployment:{problem:policy.problem,repository:policy.repository,branch:'research',chainId:61999,contract:address('1'),verifier:address('2'),executor:address('3')},
 };
 // Build a 12-deep chain + 4 extra leaves = 16 total closure artifacts, with 5 direct dependencies on the root!
 const items=[];
 const mkBlobSha=bytes=>{
  const {createHash}=awaitImportCrypto;
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
 };
 const cryptoMod=await import('node:crypto');
 const awaitImportCrypto=cryptoMod;
 for(let i=0;i<16;i++){
  const id=`pr-${i+1}-${String((i%9)+1).repeat(12)}-${'a'.repeat(12)}`;
  const deps=i>0&&i<12?[{id:items[i-1].id,bundle_hash:items[i-1].bundle_hash}]:[];
  const b={version:2,imports:['EthLib.Cryptography.Xmss.Constants'],source:`namespace C${i}\ntheorem result : True := trivial\nend C${i}\n`,theorem:`C${i}.result`,dependencies:deps};
  const text=json(b),bytes=Buffer.from(text),bundle_hash=sha256(text);
  const idx=String(i+1).padStart(2,'0');
  const head=('a0'+idx).repeat(10),base=('b0'+idx).repeat(10),merge=('c0'+idx).repeat(10),tree=('d0'+idx).repeat(10);
  const artifact_path=`research/artifacts/dep-${i}.json`,blobSha=mkBlobSha(bytes);
  const statement_hash=sha256(`stmt-${i}`),export_closure_hash=sha256(`closure-${i}`);
  items.push({
   id,bundle_hash,bytes,head,base,merge,tree,artifact_path,blobSha,statement_hash,export_closure_hash,
   record:{
    status:'credited',merge_commit:merge,
    evidence:{
     id,repository:policy.repository,branch:'research',problem:policy.problem,contract:problem.deployment.contract,
     policy:policyHash,evidence_kind:'formal',verification:'verified',artifact_path,
     head,base,bundle_hash,artifact_hash:bundle_hash,proof:text,formal_statement:'theorem : True',
     statement_hash,dependencies:deps.map(d=>d.id),
    },
   },
  });
 }
 // Sign a saved attestation report on the evidence branch for item[11] so export_closure_hash recovery is exercised!
 const {privateKeyToAccount}=await import('viem/accounts');
 const {canonical}=await import('../src/security.mjs');
 const verifierAccount=privateKeyToAccount('0x'+'22'.repeat(32));
 problem.deployment.verifier=verifierAccount.address;
 const signedEvidence={bundle_hash:items[11].bundle_hash,export_closure_hash:items[11].export_closure_hash};
 const signature=await verifierAccount.signMessage({message:'Open Mathematics open research attestation v5\n'+canonical(signedEvidence)});
 const reportBytes=Buffer.from(JSON.stringify({attestation:{evidence:signedEvidence,signature}})+'\n');
 const reportSha=mkBlobSha(reportBytes);

 // Root depends directly on chain tip (depth 12) + 4 extra leaves = 5 direct dependencies (>4 v6 cap, <=8 v7 cap) and 16 total artifacts!
 const directItems=[items[11],items[12],items[13],items[14],items[15]];
 const rootBundle={
  version:2,
  imports:['EthLib.Cryptography.Proofs.Xmss.Unforgeability.MultiKey'],
  source:'namespace MultiKeyGoals\ntheorem result : True := trivial\nend MultiKeyGoals\n',
  theorem:'MultiKeyGoals.result',
  dependencies:directItems.map(x=>({id:x.id,bundle_hash:x.bundle_hash})),
 };
 const artifactText=json(rootBundle),bundleHash=sha256(artifactText);
 const submission={
  evidence:{kind:'formal',artifact_path:'research/artifacts/root.json'},
  dependencies:directItems.map(x=>({id:x.id,use:'Used directly in proof body to establish bound.',importance:'Essential intermediate step in chain.'})),
 };
 const github={
  commit:async sha=>{
   const hit=items.find(x=>x.head===sha||x.merge===sha);
   if(hit&&hit.head===sha)return {sha,parents:[{sha:hit.base}],tree:{sha:hit.tree}};
   if(hit&&hit.merge===sha)return {sha,parents:[{sha:hit.base},{sha:hit.head}],tree:{sha:hit.tree}};
   throw Error('unexpected commit '+sha);
  },
  canonicalMerge:async()=>true,
  request:async url=>{
   if(url===`/contents/reports/${items[11].id}.json?ref=evidence`){
    return {type:'file',path:`reports/${items[11].id}.json`,sha:reportSha,size:reportBytes.length,encoding:'base64',content:reportBytes.toString('base64')};
   }
   if(url.startsWith('/contents/reports/'))throw Error('GitHub 404');
   const treeHit=items.find(x=>url===`/git/trees/${x.tree}?recursive=1`);
   if(treeHit)return {sha:treeHit.tree,truncated:false,tree:[{path:treeHit.artifact_path,type:'blob',mode:'100644',sha:treeHit.blobSha}]};
   const blobHit=items.find(x=>url===`/git/blobs/${x.blobSha}`);
   if(blobHit)return {sha:blobHit.blobSha,encoding:'base64',size:blobHit.bytes.length,content:blobHit.bytes.toString('base64')};
   throw Error('unexpected request '+url);
  },
 };
 const resolved=await resolveOpenDependencies({
  github,problem,submission,artifactText,
  readRecord:async id=>items.find(x=>x.id===id).record,
 });
 assert.equal(resolved.artifacts.length,16);
 assert.equal(resolved.direct.length,5);
 assert.equal(resolved.direct[0].export_closure_hash,items[11].export_closure_hash);

 const claim={problem:policy.problem,repository:policy.repository,head:commit('a'),base:commit('b'),protocol_commit:commit('c'),policy:policyHash};
 const canonical_semantics={version:1,type:'0'.repeat(64),definitions:[],levelParams:[]};
 const depMap=Object.fromEntries(resolved.artifacts.map(a=>[a.id,a.bundle_hash]));
 const depStmtMap=Object.fromEntries(items.map(a=>[a.id,a.statement_hash]));
 const depClosureMap=Object.fromEntries(items.map(a=>[a.id,a.export_closure_hash]));
 const result={
  result:'pass',mode:'isolated',verified:true,production_verified:true,verification:'verified',sorry:false,
  checker:'open-mathematics-v5',problem:policy.problem,repository:policy.repository,
  head:claim.head,base:claim.base,protocol_commit:claim.protocol_commit,policy:policyHash,
  toolchain:FULL_LEAN.toolchain,image:'ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:'+hash('d'),
  bundle_hash:bundleHash,artifact_hash:bundleHash,assembly_hash:hash('e'),proof_hash:sha256(rootBundle.source),
  theorem:`B_${bundleHash}.MultiKeyGoals.result`,formal_statement:'theorem : True',
  proposition_hash:sha256('theorem : True'),canonical_semantics,statement_hash:sha256(canonical_semantics),
  export_closure_hash:hash('7'),
  axioms:['propext','Classical.choice','Quot.sound'],
  proof_body_uses:directItems.map(x=>x.id),
  verified_dependencies:directItems.map((x,idx)=>({id:x.id,artifact_hash:x.bundle_hash,proof_body_use:true,constant:`B_${x.bundle_hash}.C${11+idx}.result`})),
  dependency_bundle_hashes:depMap,dependency_artifact_hashes:depMap,
  dependency_statement_hashes:depStmtMap,dependency_export_closure_hashes:depClosureMap,
  legacy_adapters:{},
  full_kernel:{
   version:1,lean_commit:FULL_LEAN.leanCommit,mathlib_commit:FULL_LEAN.mathlibCommit,
   libraries:structuredClone(V7_LIBRARIES),
   export_hash:hash('1'),baseline_hash:hash('2'),
   checker_set:['leanchecker','leanchecker-paranoid','lean4lean','nanoda','con-leche','con-ron'],
  },
 };
 assert.equal(validateOpenResult(result,{problem,claim,artifactText,submission,direct:resolved.direct,closure:resolved.artifacts}),result);
 const missingLibs=structuredClone(result);delete missingLibs.full_kernel.libraries;
 assert.throws(()=>validateOpenResult(missingLibs,{problem,claim,artifactText,submission,direct:resolved.direct,closure:resolved.artifacts}),/upstream library baseline/);
 const tamperedStmt=structuredClone(result);tamperedStmt.dependency_statement_hashes[items[11].id]=hash('9');
 assert.throws(()=>validateOpenResult(tamperedStmt,{problem,claim,artifactText,submission,direct:resolved.direct,closure:resolved.artifacts}),/statement commitment differs/);
 const tamperedClosure=structuredClone(result);tamperedClosure.dependency_export_closure_hashes[items[11].id]=hash('8');
 assert.throws(()=>validateOpenResult(tamperedClosure,{problem,claim,artifactText,submission,direct:resolved.direct,closure:resolved.artifacts}),/export closure differs/);

 // Same-policy v1 predecessor inheritance (!sameAddress(e.contract, d.contract)) with a rotated verifier key
 // must NOT fail on reports/<id>.json signed by the old verifier!
 const {openMigrationHash}=await import('../src/open-snapshot.mjs');
 const predAddr=address('9');
 const inheritedItem=structuredClone(items[12]);
 inheritedItem.record.evidence.contract=predAddr;
 const migHash=openMigrationHash(inheritedItem.record);
 const predProblem={
  ...problem,
  deployment:{...problem.deployment,verifier:address('8'),predecessor:{address:predAddr,snapshot_hash:hash('a')}},
 };
 const oldVerifier=privateKeyToAccount('0x'+'33'.repeat(32));
 const oldReportEvidence={bundle_hash:inheritedItem.bundle_hash,export_closure_hash:inheritedItem.export_closure_hash};
 const oldSig=await oldVerifier.signMessage({message:'Open Mathematics open research attestation v5\n'+canonical(oldReportEvidence)});
 const oldReportBytes=Buffer.from(JSON.stringify({attestation:{evidence:oldReportEvidence,signature:oldSig}})+'\n');
 const oldReportSha=mkBlobSha(oldReportBytes);
 const predGithub={
  ...github,
  request:async url=>{
   if(url===`/contents/reports/${inheritedItem.id}.json?ref=evidence`){
    return {type:'file',path:`reports/${inheritedItem.id}.json`,sha:oldReportSha,size:oldReportBytes.length,encoding:'base64',content:oldReportBytes.toString('base64')};
   }
   return github.request(url);
  },
 };
 const singleBundle={...rootBundle,dependencies:[{id:inheritedItem.id,bundle_hash:inheritedItem.bundle_hash}]};
 const singleSub={...submission,dependencies:[submission.dependencies[1]]};
 const predResolved=await resolveOpenDependencies({
  github:predGithub,problem:predProblem,submission:singleSub,artifactText:json(singleBundle),
  readRecord:async()=>inheritedItem.record,
  readInheritance:async()=>({inherited:true,predecessor:predAddr,snapshot_hash:hash('a'),record_hash:migHash,original_record_hash:migHash}),
 });
 assert.equal(predResolved.direct[0].export_closure_hash,undefined);
 assert.equal(predResolved.direct[0].statement_hash,inheritedItem.statement_hash);
 // Inherited (!own) records keep their predecessor-ledger (policy <= 6) disclosure under policy v7;
 // records credited on this ledger never carry the flag.
 assert.equal(predResolved.direct[0].legacy_disclosure,true);
 assert.ok(resolved.artifacts.every(item=>!Object.hasOwn(item,'legacy_disclosure')));
 const manifestDir=fs.mkdtempSync(path.join(os.tmpdir(),'manifest-v7-'));
 t.after(()=>fs.rmSync(manifestDir,{recursive:true,force:true}));
 const written=JSON.parse(fs.readFileSync(writeOpenDependencyManifest(manifestDir,{artifacts:[predResolved.artifacts[0],resolved.artifacts[0]]}),'utf8'));
 assert.equal(written.artifacts[0].legacy_disclosure,true);
 assert.deepEqual(Object.keys(written.artifacts[1]).sort(),['artifact_hash','bundle_hash','id','path']);
});

test('workflow renderer binds policy v7 image digest and packages permission while keeping v6/v5 unchanged',t=>{
 const pinnedImage='ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:'+hash('f');
 for(const [version,expected,image] of [[8,'github/build-full-lean-v7.sh',pinnedImage],[7,'github/build-full-lean-v7.sh',pinnedImage],[6,'github/build-full-lean.sh',undefined],[5,'github/build-verifier.sh',undefined]]){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'workflow-v7-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'.open-math'));
  fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({
   schemaVersion:5,policy:{path:'.open-math/open-policy.json'},
   protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('6')},
  }));
  fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),json({version,...(image?{image}:{})}));
  execFileSync(process.execPath,['scripts/render-open-workflows.mjs',dir,commit('6')],{encoding:'utf8'});
  const research=fs.readFileSync(path.join(dir,'.github/workflows/research.yml'),'utf8');
  assert.ok(research.includes(`run: bash ${expected}`),`expected ${expected} for v${version}`);
  assert.match(research,/^permissions:\n  contents: write\n  pull-requests: write\n  checks: write\n  actions: write\n/m);
  if(version>=7){
   assert.ok(research.includes('packages: read'));
   assert.ok(research.includes(`FULL_LEAN_V7_IMAGE: ${pinnedImage}`));
  }else{
   assert.ok(!research.includes('packages: read'));
   assert.ok(!research.includes('FULL_LEAN_V7_IMAGE'));
  }
 }
});

test('Policy v7 supports up to 250,000 B source / 262,144 B bundles via formal-bundle-summary-v1 while keeping v6 at 30,000 / 32,768 B',async()=>{
 const {privateKeyToAccount}=await import('viem/accounts');
 const cryptoMod=await import('node:crypto');
 const mkBlobSha=bytes=>cryptoMod.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

 const bigSource=`namespace BigClosure\n-- ${'a'.repeat(59950)}\ntheorem result : True := trivial\nend BigClosure\n`;
 const bigBundle={version:2,imports:['EthLib.Execution.Proofs.Transactions.ProofFrame'],source:bigSource,theorem:'BigClosure.result',dependencies:[]};
 const bigText=json(bigBundle),bigBytes=Buffer.from(bigText),bigHash=sha256(bigText);
 assert.ok(bigBytes.length>60000&&bigBytes.length<70000);

 // Policy v6 stays capped at 30,000 B source / 32,768 B bundle.
 const v6BigBundle={...bigBundle,imports:['Mathlib.Data.Nat.Basic']};
 assert.throws(()=>validateFullLeanBundle(v6BigBundle,{policyVersion:6}),/bounded Lean source/);
 assert.throws(()=>validateOpenArtifactBytes(Buffer.from(json(v6BigBundle)),'formal',{policyVersion:6}),/32,768/);
 const v6OverSource={...bigBundle,imports:['Mathlib.Data.Nat.Basic'],source:`namespace BigClosure\n-- ${'a'.repeat(30010)}\ntheorem result : True := trivial\nend BigClosure\n`};
 assert.throws(()=>validateFullLeanBundle(v6OverSource,{policyVersion:6}),/bounded Lean source/);

 // Policy v7 accepts up to 250,000 B source and 262,144 B bundle JSON, and rejects beyond either limit.
 assert.equal(validateOpenArtifactBytes(bigBytes,'formal',{policyVersion:7}),bigText);
 const maxSourceBundle={...bigBundle,source:`namespace MaxClosure\n-- ${'a'.repeat(249900)}\ntheorem result : True := trivial\nend MaxClosure\n`};
 assert.ok(Buffer.byteLength(maxSourceBundle.source)<=250000&&Buffer.byteLength(json(maxSourceBundle))<=262144);
 assert.equal(validateFullLeanBundle(maxSourceBundle,{policyVersion:7}),maxSourceBundle);
 const overSourceBundle={...bigBundle,source:`namespace OverSource\n-- ${'a'.repeat(250001)}\ntheorem result : True := trivial\nend OverSource\n`};
 assert.throws(()=>validateFullLeanBundle(overSourceBundle,{policyVersion:7}),/bounded Lean source/);
 const tooLargeJson=Buffer.from(json({version:2,imports:[],source:'namespace Big\n'+'\n'.repeat(15000)+'-- '+'x'.repeat(234000)+'\ntheorem result : True := trivial\nend Big\n',theorem:'Big.result',dependencies:[]}));
 assert.ok(tooLargeJson.length>262144);
 assert.throws(()=>validateOpenArtifactBytes(tooLargeJson,'formal',{policyVersion:7}),/262,144/);

 // estimateBundleRisks accounts for on-chain summary (~1,500 B) and avoids false evidence-budget-warn on ~60 KB v7 bundles.
 const risks=estimateBundleRisks(bigBundle,{policyVersion:7,noSelfDefsInStatement:true});
 assert.ok(!risks.warnings.some(w=>w.code==='evidence-budget-warn'));

 // formalBundleSummary roundtrip & tamper rejection.
 const canonical_semantics={version:1,type:'0'.repeat(64),definitions:[],levelParams:[]};
 const baseResult={
  bundle_hash:bigHash,artifact_hash:bigHash,proof_hash:sha256(bigSource),
  formal_statement:'theorem : True',proposition_hash:sha256('theorem : True'),
  statement_hash:sha256(canonical_semantics),canonical_semantics,
 };
 const summaryText=formalBundleSummary({artifactText:bigText,artifactPath:'research/artifacts/big-closure.json',result:baseResult});
 const summary=validateFormalBundleSummary(summaryText,{...baseResult,artifact_path:'research/artifacts/big-closure.json'});
 assert.equal(summary.format,FORMAL_SUMMARY_FORMAT);
 assert.equal(summary.artifact_sha256,bigHash);
 assert.equal(summary.artifact_bytes,bigBytes.length);
 assert.equal(summary.source_bytes,Buffer.byteLength(bigSource));

 // Tamper checks on validateFormalBundleSummary.
 for(const patch of [
  {format:'formal-bundle-summary-v2'},
  {artifact_sha256:hash('9')},
  {artifact_bytes:32768},
  {artifact_bytes:262145},
  {source_bytes:250001},
  {statement_hash:hash('8')},
  {proof_hash:hash('7')},
 ]){
  const tampered=stableJSON({...summary,...patch});
  assert.throws(()=>validateFormalBundleSummary(tampered,{...baseResult,artifact_path:'research/artifacts/big-closure.json'}));
 }

 // formalReuseReference works seamlessly on summarized >32 KB v7 records.
 const reuse=formalReuseReference({evidence_kind:'formal',proof:summaryText,bundle_hash:bigHash,artifact_hash:bigHash,artifact_path:'research/artifacts/big-closure.json',statement_hash:baseResult.statement_hash,proposition_hash:baseResult.proposition_hash},{policyVersion:7});
 assert.equal(reuse.theorem,`B_${bigHash}.BigClosure.result`);

 // verifyOpenAttestation + resolveOpenDependencies both handle summarized >32 KB v7 artifacts end-to-end.
 const policy=v7Policy(),policyHash=sha256(json(policy));
 const verifierAccount=privateKeyToAccount('0x'+'44'.repeat(32));
 const contributor=privateKeyToAccount('0x'+'55'.repeat(32));
 const problem={
  policy,policyHash,
  descriptor:{id:policy.problem,repository:policy.repository,branch:'research',protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('c')}},
  deployment:{problem:policy.problem,repository:policy.repository,branch:'research',chainId:61999,contract:address('1'),verifier:verifierAccount.address,executor:address('3'),minimumGitHubAccountAgeDays:30},
 };
 const submission={
  schema_version:3,problem:policy.problem,kind:'lemma',
  title:'Big closure M5-v2 packaging proof milestone candidate',
  claim:'Establishes end-to-end M5-v2 invariant inside a single Policy v7 formal Lean bundle above 32 KB.',
  novelty:'Eliminates multi-PR boilerplate splitting by carrying the full proof in one verified bundle.',
  prior_art:[],research_direction:'Verify single-PR large EVM closure equivalence over EthLib.',
  provenance:{mode:'discovery',sources:[],discovery_basis:'Checked pq-evm-blueprints credited bundles and EthLib proof modules.'},
  evidence:{kind:'formal',artifact_path:'research/artifacts/big-closure.json',reproduce:'Run pnp check research/submissions/big-closure.json --lean to verify all 6 kernels.'},
  dependencies:[],
  attribution:{wallet:contributor.address,contributions:'Authored the complete Lean formal proof in BigClosure.'},
  limitations:'Limited to the specified M5-v2 semantics over pinned EthLib modules.',
 };
 const submissionText=json(submission);
 const claim={
  version:4,domain:'https://pnp.fun',chainId:61999,problem:policy.problem,repository:policy.repository,
  pr:42,head:commit('a'),base:commit('b'),branch:'research',contract:problem.deployment.contract,
  policy:policyHash,submission_path:'research/submissions/big-closure.json',submission_hash:sha256(submissionText),
  wallet:contributor.address,nonce:'0'.repeat(32),expires:Date.parse('2026-12-08T18:00:00Z')+300000,protocol_commit:commit('c'),
 };
 const evidence={
  ...baseResult,
  claim_digest:digest(claim),problem:policy.problem,repository:policy.repository,branch:'research',
  head:claim.head,base:claim.base,protocol_commit:claim.protocol_commit,worker_commit:claim.protocol_commit,
  policy:policyHash,checker:'open-mathematics-v5',toolchain:FULL_LEAN.toolchain,mode:'isolated',
  result:'pass',verified:true,production_verified:true,verification:'verified',sorry:false,
  image:'ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:'+hash('d'),
  theorem:`B_${bigHash}.BigClosure.result`,assembly_hash:hash('e'),axioms:['propext','Classical.choice','Quot.sound'],
  proof_body_uses:[],verified_dependencies:[],dependency_bundle_hashes:{},dependency_artifact_hashes:{},
  dependency_statement_hashes:{},dependency_export_closure_hashes:{},legacy_adapters:{},
  export_closure_hash:hash('7'),
  full_kernel:{version:1,lean_commit:FULL_LEAN.leanCommit,mathlib_commit:FULL_LEAN.mathlibCommit,libraries:structuredClone(V7_LIBRARIES),export_hash:hash('1'),baseline_hash:hash('2'),checker_set:['leanchecker','leanchecker-paranoid','lean4lean','nanoda','con-leche','con-ron']},
  wallet:claim.wallet,pr:42,chainId:61999,contract:problem.deployment.contract,
  submission_path:claim.submission_path,submission_hash:claim.submission_hash,submission_text:submissionText,
  github_author_id:1001,github_account_created_at:Math.floor(Date.parse('2025-01-01T00:00:00Z')/1000),github_account_type:'User',
  comment_id:777,comment_created_at:'2026-12-08T17:00:00Z',submission,
  proof:summaryText,evidence_kind:'formal',artifact_path:'research/artifacts/big-closure.json',
 };
 const attestation={
  evidence,claimDigest:digest(claim),verifier:verifierAccount.address,
  signature:await verifierAccount.signMessage({message:'Open Mathematics open research attestation v5\n'+canonical(evidence)}),
 };
 const attested=await verifyOpenAttestation(attestation,{problem,claim,authorId:1001,commentId:777,createdAt:'2026-12-08T17:00:00Z'});
 assert.equal(attested.evidence.bundle_hash,bigHash);
 const badAtt={...attestation,evidence:{...evidence,proof:stableJSON({...summary,artifact_sha256:hash('f')})}};
 badAtt.signature=await verifierAccount.signMessage({message:'Open Mathematics open research attestation v5\n'+canonical(badAtt.evidence)});
 await assert.rejects(verifyOpenAttestation(badAtt,{problem,claim,authorId:1001,commentId:777,createdAt:'2026-12-08T17:00:00Z'}),/artifact_sha256 differs/);

 // Credited dependency >32 KB whose stored native e.proof is a summary still resolves to the full raw bytes from git.
 const depId=`pr-42-${'a'.repeat(12)}-${'b'.repeat(12)}`;
 const depBlobSha=mkBlobSha(bigBytes);
 const depHead=commit('1'),depBase=commit('2'),depMerge=commit('3'),depTree=commit('4');
 const childBundle={version:2,imports:['EthLib.Execution.Proofs.Transactions.ProofFrame'],source:'namespace Child\ntheorem result : True := trivial\nend Child\n',theorem:'Child.result',dependencies:[{id:depId,bundle_hash:bigHash}]};
 const childSub={...submission,evidence:{kind:'formal',artifact_path:'research/artifacts/child.json'},dependencies:[{id:depId,use:'Imports the >32 KB summarized BigClosure lemma.',importance:'Provides the base M5-v2 theorem cleanly.'}]};
 const depGithub={
  commit:async sha=>{
   if(sha===depHead)return {sha,parents:[{sha:depBase}],tree:{sha:depTree}};
   if(sha===depMerge)return {sha,parents:[{sha:depBase},{sha:depHead}],tree:{sha:depTree}};
   throw Error('unexpected '+sha);
  },
  canonicalMerge:async()=>true,
  request:async url=>{
   if(url.startsWith('/contents/reports/'))throw Error('GitHub 404');
   if(url===`/git/trees/${depTree}?recursive=1`)return {sha:depTree,truncated:false,tree:[{path:'research/artifacts/big-closure.json',type:'blob',mode:'100644',sha:depBlobSha}]};
   if(url===`/git/blobs/${depBlobSha}`)return {sha:depBlobSha,encoding:'base64',size:bigBytes.length,content:bigBytes.toString('base64')};
   throw Error('unexpected '+url);
  },
 };
 const resolvedDep=await resolveOpenDependencies({
  github:depGithub,problem,submission:childSub,artifactText:json(childBundle),
  readRecord:async id=>({
   status:'credited',merge_commit:depMerge,
   evidence:{
    id,repository:policy.repository,branch:'research',problem:policy.problem,contract:problem.deployment.contract,
    policy:policyHash,evidence_kind:'formal',verification:'verified',artifact_path:'research/artifacts/big-closure.json',
    head:depHead,base:depBase,bundle_hash:bigHash,artifact_hash:bigHash,proof:summaryText,
    formal_statement:'theorem : True',statement_hash:baseResult.statement_hash,proposition_hash:baseResult.proposition_hash,dependencies:[],
   },
  }),
 });
 assert.equal(resolvedDep.artifacts.length,1);
 assert.equal(resolvedDep.artifacts[0].bundle_hash,bigHash);
 assert.equal(resolvedDep.artifacts[0].bytes.length,bigBytes.length);
 assert.equal(resolvedDep.artifacts[0].theorem,`B_${bigHash}.BigClosure.result`);
});
