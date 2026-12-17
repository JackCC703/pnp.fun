// Protocol-owned pins and input shapes. Validation here is not proof checking.
import {assertEthlibContributingCompliance,bundleImportsEthlib,lintEthlibSource,policyEthlibLint} from './ethlib-lint.mjs';
import {parseProblemJSON,sha256,stableJSON} from './problem.mjs';
export {bundleImportsEthlib,policyEthlibLint};
export const LEGACY_V7_LIBRARIES = Object.freeze([
 Object.freeze({prefix:'EthLib',repository:'ethereum/EthLib',commit:'212d502f4cdecf59985e427a7c31e5a623be5416'}),
 Object.freeze({prefix:'VCVio',repository:'Verified-zkEVM/VCVio',commit:'de1c84d6a948a3f7f6b379d94dd4358904188b34'}),
 Object.freeze({prefix:'QuantumFoundations',repository:'lean-crypto-foundations/QuantumFoundations',commit:'5ecbeec205ce3e9e4a5b7cb900c181884856ba19'}),
 Object.freeze({prefix:'PolyFun',repository:'Verified-zkEVM/PolyFun',commit:'7f64d8b21a0e52d5f84b1a9477e9e65e44edf429'}),
]);
export const PRIOR_V7_LIBRARIES = Object.freeze([
 Object.freeze({prefix:'EthLib',repository:'ethereum/EthLib',commit:'7e6e4b9152463e04e21d1597bcfcd17cd3ca823c'}),
 Object.freeze({prefix:'VCVio',repository:'Verified-zkEVM/VCVio',commit:'de1c84d6a948a3f7f6b379d94dd4358904188b34'}),
 Object.freeze({prefix:'QuantumFoundations',repository:'lean-crypto-foundations/QuantumFoundations',commit:'5ecbeec205ce3e9e4a5b7cb900c181884856ba19'}),
 Object.freeze({prefix:'PolyFun',repository:'Verified-zkEVM/PolyFun',commit:'7f64d8b21a0e52d5f84b1a9477e9e65e44edf429'}),
 Object.freeze({prefix:'CompPoly',repository:'Verified-zkEVM/CompPoly',commit:'afb9b1363984a70f10e24bd597f6ff40ebc8afbb'}),
 Object.freeze({prefix:'LeanVM',repository:'leanEthereum/leanVM',commit:'b813e6792f81be77b6b6bef8baae539a0426fe48'}),
 Object.freeze({prefix:'OptimalOTS',repository:'leanEthereum/ots.golf-dev',commit:'8b140a99afa5b3e0bc785ab202c7b0a9c1f7fe7c'}),
 Object.freeze({prefix:'RiscvZkvm',repository:'Verified-zkEVM/riscv-zkvm',commit:'b878729f3e58629819283635240d021b5f6c21ac'}),
]);
export const V7_LIBRARIES = Object.freeze([
 Object.freeze({prefix:'EthLib',repository:'ethereum/EthLib',commit:'102cfcdca98a8fd0979a0ca5d354147007f1ec96'}),
 Object.freeze({prefix:'VCVio',repository:'Verified-zkEVM/VCVio',commit:'de1c84d6a948a3f7f6b379d94dd4358904188b34'}),
 Object.freeze({prefix:'QuantumFoundations',repository:'lean-crypto-foundations/QuantumFoundations',commit:'5ecbeec205ce3e9e4a5b7cb900c181884856ba19'}),
 Object.freeze({prefix:'PolyFun',repository:'Verified-zkEVM/PolyFun',commit:'7f64d8b21a0e52d5f84b1a9477e9e65e44edf429'}),
 Object.freeze({prefix:'CompPoly',repository:'Verified-zkEVM/CompPoly',commit:'afb9b1363984a70f10e24bd597f6ff40ebc8afbb'}),
 Object.freeze({prefix:'LeanVM',repository:'leanEthereum/leanVM',commit:'ae8153db6b1d4e1baa47e4921bbf64352d99e7f0'}),
 Object.freeze({prefix:'OptimalOTS',repository:'leanEthereum/ots.golf-dev',commit:'8b140a99afa5b3e0bc785ab202c7b0a9c1f7fe7c'}),
 Object.freeze({prefix:'RiscvZkvm',repository:'Verified-zkEVM/riscv-zkvm',commit:'b878729f3e58629819283635240d021b5f6c21ac'}),
]);
export const PQ_THEORY_V7_LIBRARIES = Object.freeze([
 Object.freeze({prefix:'ArkLib',repository:'Verified-zkEVM/ArkLib',commit:'08dd9464aa25b80202f3877103676d59f24aa013'}),
 Object.freeze({prefix:'VCVio',repository:'Verified-zkEVM/VCVio',commit:'27feb655b193341c6405d05ec4b0028284b44779'}),
 Object.freeze({prefix:'QuantumFoundations',repository:'lean-crypto-foundations/QuantumFoundations',commit:'5ecbeec205ce3e9e4a5b7cb900c181884856ba19'}),
 Object.freeze({prefix:'PolyFun',repository:'Verified-zkEVM/PolyFun',commit:'ecbda703308f84f08f5c3532abe8d136f025a652'}),
 Object.freeze({prefix:'CompPoly',repository:'Verified-zkEVM/CompPoly',commit:'ab99722d732540d50314d07589c202266ed0b845'}),
]);
export const VERIFIED_ETHEREUM_V7_LIBRARIES = Object.freeze([
 Object.freeze({prefix:'Spec',repository:'leanEthereum/leanVM',commit:'1dc254984ed1ec6e8256bced8fe210871df777e2'}),
 Object.freeze({prefix:'Security',repository:'leanEthereum/leanVM',commit:'1dc254984ed1ec6e8256bced8fe210871df777e2'}),
 Object.freeze({prefix:'Bridge',repository:'leanEthereum/leanVM',commit:'1dc254984ed1ec6e8256bced8fe210871df777e2'}),
 Object.freeze({prefix:'Kraken',repository:'kevaundray/kraken',commit:'6930e39c710ac5e5307612e985f97520858023ab'}),
 Object.freeze({prefix:'VCVio',repository:'Verified-zkEVM/VCVio',commit:'de1c84d6a948a3f7f6b379d94dd4358904188b34'}),
 Object.freeze({prefix:'QuantumFoundations',repository:'lean-crypto-foundations/QuantumFoundations',commit:'5ecbeec205ce3e9e4a5b7cb900c181884856ba19'}),
 Object.freeze({prefix:'PolyFun',repository:'Verified-zkEVM/PolyFun',commit:'7f64d8b21a0e52d5f84b1a9477e9e65e44edf429'}),
 Object.freeze({prefix:'CompPoly',repository:'Verified-zkEVM/CompPoly',commit:'afb9b1363984a70f10e24bd597f6ff40ebc8afbb'}),
]);
export const FULL_LEAN = Object.freeze({
 toolchain:'lean4:4.36.0',
 leanCommit:'611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9',
 mathlibCommit:'fc4f59e577feb1a4956671bc04ac18aaaf8cd842',
 ethlibCommit:'102cfcdca98a8fd0979a0ca5d354147007f1ec96',
 priorEthlibCommit:'7e6e4b9152463e04e21d1597bcfcd17cd3ca823c',
 legacyEthlibCommit:'212d502f4cdecf59985e427a7c31e5a623be5416',
 vcvioCommit:'de1c84d6a948a3f7f6b379d94dd4358904188b34',
 quantumFoundationsCommit:'5ecbeec205ce3e9e4a5b7cb900c181884856ba19',
 polyFunCommit:'7f64d8b21a0e52d5f84b1a9477e9e65e44edf429',
 compPolyCommit:'afb9b1363984a70f10e24bd597f6ff40ebc8afbb',
 leanVmCommit:'ae8153db6b1d4e1baa47e4921bbf64352d99e7f0',
 priorLeanVmCommit:'b813e6792f81be77b6b6bef8baae539a0426fe48',
 leanSphincsCommit:'e03316dff00781c6e11a9ddaba15d3f6b63a87d5',
 optimalOtsCommit:'8b140a99afa5b3e0bc785ab202c7b0a9c1f7fe7c',
 riscvZkvmCommit:'b878729f3e58629819283635240d021b5f6c21ac',
 v7Libraries:V7_LIBRARIES,
 priorV7Libraries:PRIOR_V7_LIBRARIES,
 legacyV7Libraries:LEGACY_V7_LIBRARIES,
 arklibCommit:'08dd9464aa25b80202f3877103676d59f24aa013',
 pqTheoryVcvioCommit:'27feb655b193341c6405d05ec4b0028284b44779',
 pqTheoryVcvioPr1547Commit:'60ceac56e0d3e113d52c9f7182ab42102f337bf6',
 pqTheoryPolyFunCommit:'ecbda703308f84f08f5c3532abe8d136f025a652',
 pqTheoryCompPolyCommit:'ab99722d732540d50314d07589c202266ed0b845',
 pqTheoryV7Libraries:PQ_THEORY_V7_LIBRARIES,
 verifiedEthereumLeanVmCommit:'1dc254984ed1ec6e8256bced8fe210871df777e2',
 verifiedEthereumKrakenCommit:'6930e39c710ac5e5307612e985f97520858023ab',
 verifiedEthereumV7Libraries:VERIFIED_ETHEREUM_V7_LIBRARIES,
 checker:'serialized-kernels-v1',
 axioms:Object.freeze(['propext','Classical.choice','Quot.sound']),
});
const V6_LIMITS=Object.freeze({maxImports:8,maxClosureImports:32,maxDirect:4,maxImported:8,maxDepth:4,maxClosure:262144,maxBundle:32768,maxSource:30000,prefixes:Object.freeze(['Mathlib.'])});
const V7_LIMITS=Object.freeze({maxImports:16,maxClosureImports:96,maxDirect:8,maxImported:32,maxDepth:16,maxClosure:2097152,maxBundle:262144,maxSource:250000,prefixes:Object.freeze([
 'Mathlib.','EthLib.','VCVio.','ArkLib.','QuantumFoundations.','PolyFun.',
 'CompPoly.','FastFields.','Statement.','Common.','LeanXmss.','XmssSecurity.',
 'Sphincs.','FORS.','LeanDa.','PqDas.','LeanVM.','OptimalOTS.','RiscvZkvm.',
 'Spec.','Security.','Bridge.','Fast.','Elf.','RustcIngest.','Kraken.',
 'PnpTrunk.',
])});
const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
export function isReviewedV7Libraries(libraries){
 if(!Array.isArray(libraries))return false;
 return [V7_LIBRARIES,PRIOR_V7_LIBRARIES,LEGACY_V7_LIBRARIES,PQ_THEORY_V7_LIBRARIES,VERIFIED_ETHEREUM_V7_LIBRARIES].some(pinned=>
  libraries.length===pinned.length&&libraries.every((entry,i)=>
   exact(entry,['prefix','repository','commit'])&&
   entry.prefix===pinned[i].prefix&&
   entry.repository===pinned[i].repository&&
   entry.commit===pinned[i].commit));
}
const need=(ok,msg)=>{if(!ok)throw Error('Full Lean: '+msg);};
const name=/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/;
export function fullLeanLimits(policyVersion=6){
 // Policy v8 (quantitative ratchets) keeps the reviewed v7 Lean pins and limits.
 if(policyVersion===8)policyVersion=7;
 need(policyVersion===6||policyVersion===7,'unsupported full Lean policy version');
 return policyVersion===7?V7_LIMITS:V6_LIMITS;
}
export function validateFullLeanBundle(bundle,{policyVersion=6,ethlibLint=false}={}){
 if(policyVersion===8)policyVersion=7;
 const limits=fullLeanLimits(policyVersion);
 need(exact(bundle,['version','imports','source','theorem','dependencies'])&&bundle.version===2,'exact version-two source bundle required');
 need(Array.isArray(bundle.imports)&&bundle.imports.length<=limits.maxImports&&new Set(bundle.imports).size===bundle.imports.length&&bundle.imports.every(m=>typeof m==='string'&&m.length<=160&&limits.prefixes.some(p=>m.startsWith(p))&&name.test(m)),
  policyVersion===7?'up to sixteen specific pinned library imports required':'up to eight specific pinned Mathlib imports required');
 need(typeof bundle.source==='string'&&bundle.source.trim().length>0&&Buffer.byteLength(bundle.source)<=limits.maxSource,'bounded Lean source required');
 need(typeof bundle.theorem==='string'&&bundle.theorem.length<=160&&!bundle.theorem.startsWith('B_')&&name.test(bundle.theorem),'explicit relative theorem name required');
 need(Array.isArray(bundle.dependencies)&&bundle.dependencies.length<=limits.maxDirect,
  policyVersion===7?'at most eight direct dependencies':'at most four direct dependencies');
 const ids=new Set(),hashes=new Set();
 for(const d of bundle.dependencies){
  need(exact(d,['id','bundle_hash'])&&typeof d.id==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(d.id)&&typeof d.bundle_hash==='string'&&/^[a-f0-9]{64}$/.test(d.bundle_hash)&&!ids.has(d.id)&&!hashes.has(d.bundle_hash),'unique exact dependency ID and bundle hash required');
  ids.add(d.id);hashes.add(d.bundle_hash);
 }
 if(ethlibLint)assertEthlibContributingCompliance(bundle.source);
 return bundle;
}
export function policyNoSelfDefsInStatement(policy){
 return Boolean(policy&&(policy.noSelfDefsInStatement===true||policy.no_self_defs_in_statement===true));
}
export function policyBaselineOnlyStatement(policy){
 return Boolean(policy&&policy.baselineOnlyStatement===true);
}
export function fullLeanTheorem(bundle,hash){
 return `B_${hash}.${bundle.version===2?bundle.theorem:'result'}`;
}

export const FORMAL_SUMMARY_FORMAT='formal-bundle-summary-v1';
export const MAX_FORMAL_SUMMARY=32768;
const SUMMARY_FIELDS=['format','version','theorem','imports','dependencies','artifact_path','artifact_sha256','artifact_bytes','source_bytes','proof_hash','statement_hash','proposition_hash'];
const hex64=/^[a-f0-9]{64}$/;
const depIdRe=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const artifactPathRe=/^research\/artifacts\/[a-z0-9][a-z0-9-]{0,63}\.json$/;

export function isFormalBundleSummary(text){
 if(typeof text!=='string'||!text.startsWith('{'))return false;
 try{return JSON.parse(text)?.format===FORMAL_SUMMARY_FORMAT;}catch{return false;}
}

/** Bounded on-chain summary for Policy v7 formal bundles whose raw artifact exceeds 32,768 UTF-8 bytes. */
export function formalBundleSummary({artifactText,artifactPath,result}){
 const bundle=parseProblemJSON(Buffer.from(artifactText,'utf8'),'Submission artifact JSON');
 need(bundle.version===2,'formal bundle summary requires a version-two bundle');
 const artifactBytes=Buffer.byteLength(artifactText,'utf8');
 need(artifactBytes>V6_LIMITS.maxBundle&&artifactBytes<=V7_LIMITS.maxBundle,'formal bundle summary requires 32,769..262,144 raw artifact bytes');
 need(typeof artifactPath==='string'&&artifactPathRe.test(artifactPath),'formal bundle summary requires a bounded artifact path');
 need(result&&typeof result.statement_hash==='string'&&hex64.test(result.statement_hash)&&typeof result.proposition_hash==='string'&&hex64.test(result.proposition_hash),'formal bundle summary requires verified statement hashes');
 const summary=stableJSON({
  format:FORMAL_SUMMARY_FORMAT,
  version:2,
  theorem:bundle.theorem,
  imports:bundle.imports,
  dependencies:bundle.dependencies,
  artifact_path:artifactPath,
  artifact_sha256:sha256(artifactText),
  artifact_bytes:artifactBytes,
  source_bytes:Buffer.byteLength(bundle.source,'utf8'),
  proof_hash:typeof result.proof_hash==='string'&&hex64.test(result.proof_hash)?result.proof_hash:sha256(bundle.source),
  statement_hash:result.statement_hash,
  proposition_hash:result.proposition_hash,
 });
 need(Buffer.byteLength(summary,'utf8')<=MAX_FORMAL_SUMMARY,'formal bundle summary exceeds 32,768 UTF-8 bytes');
 return summary;
}

export function validateFormalBundleSummary(summaryText,evidence={}){
 need(typeof summaryText==='string'&&Buffer.byteLength(summaryText,'utf8')>=3&&Buffer.byteLength(summaryText,'utf8')<=MAX_FORMAL_SUMMARY,'bounded formal bundle summary required');
 let s;
 try{s=JSON.parse(summaryText);}catch{need(false,'formal bundle summary must be JSON');}
 need(exact(s,SUMMARY_FIELDS)&&s.format===FORMAL_SUMMARY_FORMAT&&s.version===2,'exact formal bundle summary required');
 need(typeof s.theorem==='string'&&s.theorem.length>=1&&s.theorem.length<=160&&!s.theorem.startsWith('B_')&&name.test(s.theorem),'valid theorem name required in formal summary');
 need(Array.isArray(s.imports)&&s.imports.length<=V7_LIMITS.maxImports&&new Set(s.imports).size===s.imports.length&&s.imports.every(m=>typeof m==='string'&&m.length<=160&&V7_LIMITS.prefixes.some(p=>m.startsWith(p))&&name.test(m)),'valid Policy v7 imports required in formal summary');
 need(Array.isArray(s.dependencies)&&s.dependencies.length<=V7_LIMITS.maxDirect,'bounded dependencies required in formal summary');
 const ids=new Set(),hashes=new Set();
 for(const d of s.dependencies){
  need(exact(d,['id','bundle_hash'])&&typeof d.id==='string'&&depIdRe.test(d.id)&&typeof d.bundle_hash==='string'&&hex64.test(d.bundle_hash)&&!ids.has(d.id)&&!hashes.has(d.bundle_hash),'unique exact dependency references required in formal summary');
  ids.add(d.id);hashes.add(d.bundle_hash);
 }
 need(typeof s.artifact_path==='string'&&artifactPathRe.test(s.artifact_path),'valid artifact_path required in formal summary');
 need(typeof s.artifact_sha256==='string'&&hex64.test(s.artifact_sha256),'valid artifact_sha256 required in formal summary');
 need(Number.isSafeInteger(s.artifact_bytes)&&s.artifact_bytes>V6_LIMITS.maxBundle&&s.artifact_bytes<=V7_LIMITS.maxBundle,'bounded oversized formal artifact_bytes required in formal summary');
 need(Number.isSafeInteger(s.source_bytes)&&s.source_bytes>=1&&s.source_bytes<=V7_LIMITS.maxSource,'bounded formal source_bytes required in formal summary');
 need(typeof s.proof_hash==='string'&&hex64.test(s.proof_hash)&&typeof s.statement_hash==='string'&&hex64.test(s.statement_hash)&&typeof s.proposition_hash==='string'&&hex64.test(s.proposition_hash),'valid formal summary hashes required');
 if(evidence){
  if(evidence.artifact_path!==undefined)need(s.artifact_path===evidence.artifact_path,'formal summary artifact_path differs from evidence');
  if(evidence.artifact_hash!==undefined)need(s.artifact_sha256===evidence.artifact_hash,'formal summary artifact_sha256 differs from evidence artifact_hash');
  if(evidence.bundle_hash!==undefined)need(s.artifact_sha256===evidence.bundle_hash,'formal summary artifact_sha256 differs from evidence bundle_hash');
  if(evidence.statement_hash!==undefined)need(s.statement_hash===evidence.statement_hash,'formal summary statement_hash differs from evidence');
  if(evidence.proposition_hash!==undefined)need(s.proposition_hash===evidence.proposition_hash,'formal summary proposition_hash differs from evidence');
  if(evidence.proof_hash!==undefined)need(s.proof_hash===evidence.proof_hash,'formal summary proof_hash differs from evidence');
 }
 return s;
}

const STATEMENT_LIMIT_BYTES=32768;
const STATEMENT_WARN_BYTES=20000;
const EVIDENCE_WARN_BYTES=42000;
const EVIDENCE_LIMIT_BYTES=65536;
const VERIFIER_TIMEOUT_SECONDS=1100;
const KERNEL_EXPANSION_FACTOR=5;

function stripLeanComments(source){
 let out='',i=0,depth=0;
 while(i<source.length){
  if(depth===0&&source[i]==='-'&&source[i+1]==='-'){
   while(i<source.length&&source[i]!=='\n')i++;
   continue;
  }
  if(source[i]==='/'&&source[i+1]==='-'){depth++;i+=2;out+='  ';continue;}
  if(depth>0&&source[i]==='-'&&source[i+1]==='/'){depth--;i+=2;out+='  ';continue;}
  out+=depth>0?(source[i]==='\n'?'\n':' '):source[i];
  i++;
 }
 return out;
}

function splitTopDeclarations(cleanSource){
 const declRe=/^[ \t]*(?:@(?:[^\n]+)\s+)*(?:private\s+|protected\s+|noncomputable\s+|unsafe\s+|partial\s+)*(def|abbrev|structure|inductive|class|opaque|theorem|lemma)\s+([A-Za-z_][A-Za-z0-9_']*)/gm;
 const matches=[...cleanSource.matchAll(declRe)];
 return matches.map((m,idx)=>{
  const start=m.index,end=idx+1<matches.length?matches[idx+1].index:cleanSource.length;
  const text=cleanSource.slice(start,end).replace(/\n[ \t]*end[ \t]+[A-Za-z0-9_.]+\s*$/,'').trim();
  const byMatch=/:\=\s*by\b|:=\s*/.exec(text);
  const head=byMatch?text.slice(0,byMatch.index):text;
  const body=byMatch?text.slice(byMatch.index):'';
  return {kind:m[1],shortName:m[2],text,head,body};
 });
}

function extractIdentifiers(text){
 return new Set(text.match(/[A-Za-z_][A-Za-z0-9_']*/g)||[]);
}

export function estimateBundleRisks(bundle,{policyVersion=6,noSelfDefsInStatement=false,ethlibLint=false}={}){
 if(!bundle||bundle.version!==2||typeof bundle.source!=='string')return null;
 const sourceBytes=Buffer.byteLength(bundle.source,'utf8');
 const bundleBytes=Buffer.byteLength(JSON.stringify(bundle,null,2)+'\n','utf8');
 const clean=stripLeanComments(bundle.source);
 const decls=splitTopDeclarations(clean);
 const targetShort=String(bundle.theorem||'').split('.').pop();
 const targetDecl=decls.find(d=>(d.kind==='theorem'||d.kind==='lemma')&&d.shortName===targetShort)
  ||decls.filter(d=>d.kind==='theorem'||d.kind==='lemma').at(-1);
 const dataByName=new Map();
 for(const d of decls){
  if(['def','abbrev','structure','inductive','class','opaque'].includes(d.kind)){
   const existing=dataByName.get(d.shortName)||[];
   existing.push(d);
   dataByName.set(d.shortName,existing);
  }
 }
 const reachable=new Set(),queue=[];
 const seedIds=extractIdentifiers(targetDecl?targetDecl.head:clean);
 for(const id of seedIds)if(dataByName.has(id)){reachable.add(id);queue.push(id);}
 while(queue.length){
  const current=queue.shift();
  for(const decl of dataByName.get(current)||[]){
   for(const id of extractIdentifiers(decl.text)){
    if(dataByName.has(id)&&!reachable.has(id)){reachable.add(id);queue.push(id);}
   }
  }
 }
 const reachableDefinitions=[...reachable];
 const specTexts=[targetDecl?targetDecl.head:''];
 let defBytes=0,inductiveOverhead=0;
 for(const name of reachableDefinitions){
  for(const decl of dataByName.get(name)||[]){
   defBytes+=Buffer.byteLength(decl.text,'utf8');
   specTexts.push(decl.text);
   if(decl.kind==='structure'||decl.kind==='inductive'){
    inductiveOverhead+=/\bderiving\b/.test(decl.text)?6000:2500;
   }
  }
 }
 const sigBytes=Buffer.byteLength(targetDecl?targetDecl.head:'','utf8');
 const rawSpecBytes=sigBytes+defBytes;
 const combinedSpec=specTexts.join('\n');
 const typeclassOps=(combinedSpec.match(/(?:\+|\*|-|\/|%|\^|&&&|\|\|\||\^\^\^|<<<|>>>|<=|>=|==)/g)||[]).length;
 // Kernel S-expressions render each curried HAdd/HMul/OfNat application explicitly without DAG sharing (~110 B/op).
 const estimatedStatementBytes=Math.round(rawSpecBytes*5+typeclassOps*110+inductiveOverhead);
 const onChainProofBytes=policyVersion>=7&&bundleBytes>V6_LIMITS.maxBundle?1500:bundleBytes;
 const estimatedEvidenceBytes=onChainProofBytes+estimatedStatementBytes+2500;
 const warnings=[];

 if(ethlibLint||bundleImportsEthlib(bundle)){
  const ethlibViolations=lintEthlibSource(bundle.source);
  if(ethlibViolations.length>0){
   const summary=ethlibViolations.slice(0,5).map(v=>`line ${v.line}:${v.column} [${v.rule}] ${JSON.stringify(v.snippet)} (${v.advice})`).join('; ');
   const more=ethlibViolations.length>5?`; +${ethlibViolations.length-5} more`:'';
   warnings.push({
    code:'ethlib-contributing-violation',
    message:`EthLib CONTRIBUTING.md preflight found ${ethlibViolations.length} violation${ethlibViolations.length===1?'':'s'}${ethlibLint?' (enforced by track policy ethlib_lint)':''}: ${summary}${more}.`,
    violations:ethlibViolations,
   });
  }
 }
 if(noSelfDefsInStatement&&reachableDefinitions.length>0){
  warnings.push({
   code:'self-defs-in-statement',
   message:`Policy forbids candidate-defined declarations in the theorem statement (no_self_defs_in_statement), but theorem head references local declaration(s): ${reachableDefinitions.slice(0,8).join(', ')}. State the theorem strictly over pinned upstream modules or credited dependencies; keep helper defs/lemmas inside the proof only.`,
  });
 }
 if(estimatedStatementBytes>STATEMENT_LIMIT_BYTES){
  warnings.push({
   code:'statement-bloat-high',
   message:`Estimated rendered formal_statement (~${estimatedStatementBytes} B from ${rawSpecBytes} B across theorem signature + ${reachableDefinitions.length} reachable local definition(s): ${reachableDefinitions.slice(0,6).join(', ')}) is likely to exceed the ${STATEMENT_LIMIT_BYTES}-byte kernel audit limit. Keep large helper definitions/tables out of the theorem signature or prove intermediate properties via lemmas.`,
  });
 }else if(estimatedStatementBytes>=STATEMENT_WARN_BYTES){
  warnings.push({
   code:'statement-bloat-warn',
   message:`Estimated rendered formal_statement (~${estimatedStatementBytes} B from ${rawSpecBytes} B of theorem + reachable local definitions) approaches the ${STATEMENT_LIMIT_BYTES}-byte limit (target < ${STATEMENT_WARN_BYTES} B). Run "pnp check --lean" locally before signing a claim.`,
  });
 }
 if(estimatedEvidenceBytes>=EVIDENCE_WARN_BYTES){
  warnings.push({
   code:'evidence-budget-warn',
   message:`Combined bundle (${bundleBytes} B) + estimated rendered statement (~${estimatedStatementBytes} B) + metadata (~${estimatedEvidenceBytes} B) approaches GenVM/contract storage limits (${EVIDENCE_LIMIT_BYTES} B hard cap, < 44,000 B recommended).`,
  });
 }
 const mentionsRat=/\bRat\b|ℚ/.test(clean)||(Array.isArray(bundle.imports)&&bundle.imports.some(m=>/Rat/.test(m)));
 if(mentionsRat&&/\bdecide\b/.test(clean)){
  warnings.push({
   code:'kernel-rat-decide',
   message:'External kernel hazard: using `decide` when `Rat` (`ℚ`) is in scope frequently triggers a stack overflow in `nanoda` on rational division/equality. Prove `Rat` obligations with `Rat.ext`, `norm_num`, or `linarith` instead.',
  });
 }
 if(/\bdecide\s*\+\s*kernel\b/.test(clean)||(/\bdecide\b/.test(clean)&&/\b(?:Fin\s+[3-9][0-9]{2,}|Fin\s+[1-9][0-9]{3,}|List\.range\s+[3-9][0-9]{2,}|2\s*\^\s*(?:1[2-9]|[2-9][0-9]))\b/.test(clean))){
  warnings.push({
   code:'kernel-large-decide',
   message:'External kernel hazard: large `decide` / `decide +kernel` reflection terms may pass C++ `lean` locally yet overflow `nanoda` stack or exhaust `con-leche`/`con-ron` WHNF fuel. Test with `pnp check --lean` locally before signing.',
  });
 }
 const longProof=decls.find(d=>(d.kind==='theorem'||d.kind==='lemma')&&d.body.split('\n').length>140);
 if(/maxHeartbeats/.test(clean)||longProof||(Array.isArray(bundle.dependencies)&&bundle.dependencies.length>=(policyVersion>=7?5:3))){
  warnings.push({
   code:'verifier-timeout-risk',
   message:`Verifier wall-clock budget is ${VERIFIER_TIMEOUT_SECONDS}s (18m 20s, -DmaxHeartbeats=2000000) across all dependency stages and all 6 checkers. Split >140-line tactic blocks into small helper lemmas with explicit types and run "pnp check --lean" locally before signing.`,
  });
 }
 return {
  sourceBytes,
  bundleBytes,
  reachableDefinitions,
  rawSpecBytes,
  estimatedStatementBytes,
  statementLimitBytes:STATEMENT_LIMIT_BYTES,
  estimatedEvidenceBytes,
  evidenceLimitBytes:EVIDENCE_LIMIT_BYTES,
  verifierTimeoutSeconds:VERIFIER_TIMEOUT_SECONDS,
  warnings,
 };
}
