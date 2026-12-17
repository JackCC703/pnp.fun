// Quantitative ratchets (Policy v8 / ResearchV6). Mirrors the contract's ratchet
// config and frontier rules exactly; the contract remains the authority.
import {createHash} from 'node:crypto';

const need=(ok,msg)=>{if(!ok)throw Error('Ratchet: '+msg);};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,keys)=>object(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');

export const RATCHET_LIMIT=32;
export const METRIC_BOUND=2n**62n;
export const RATCHET_CHECKERS=Object.freeze(['keccak24-circuit-v1','evm-equivalence-v1','evm-staged-keccak-v1']);
export const POLICY_V8_CHECKERS=Object.freeze(['serialized-kernels-v1','equivalence-ratchet-v1','hybrid-lean-and-ratchet-v1']);
export const RATCHET_RESEARCH_KINDS=Object.freeze(['algorithm','construction','infrastructure']);
export const RATCHET_CONFIG_FIELDS=Object.freeze(['id','metric','direction','baseline_value','min_step_delta','hard_bound','checker','reference_hash']);
export const RATCHET_CLAIM_FIELDS=Object.freeze(['id','checker','metric','metric_value','reference_hash']);
// Raw artifacts (a 24-round Keccak netlist is ~3.4 MB) never go on chain. The
// trusted verifier attests sha256(raw) as artifact_hash; the on-chain `proof` is
// a bounded, jury-readable summary that commits to that hash.
export const MAX_RATCHET_ARTIFACT=48*1024*1024;
export const MAX_RATCHET_SUMMARY=32768;
export const RATCHET_SUMMARY_FORMAT='ratchet-summary-v1';
const SUMMARY_REQUIRED=['format','ratchet','checker','metric','metric_value','reference_hash','artifact_sha256','artifact_bytes','artifact_path','statement'];
const SUMMARY_OPTIONAL=['baseline_value','target','bytecode_sha256','report','source_excerpt','source_sha256','tools','boundaries'];
const SLUG=/^[a-z][a-z0-9_-]{0,63}$/;
const CHECKER=/^[a-z0-9][a-z0-9_.-]{0,63}$/;
const METRIC=/^[a-z][a-z0-9_.-]{0,63}$/;
const HASH=/^[a-f0-9]{64}$/;
const ARTIFACT=/^research\/artifacts\/[a-z0-9][a-z0-9-]{0,63}\.json$/;

// Native ints may arrive as numbers, bigints or canonical decimal strings.
export function metricInt(value,{allowString=false}={}){
 let n;
 if(typeof value==='number'&&Number.isSafeInteger(value))n=BigInt(value);
 else if(typeof value==='bigint')n=value;
 else if(allowString&&typeof value==='string'&&/^-?(0|[1-9][0-9]*)$/.test(value))n=BigInt(value);
 else return null;
 return -METRIC_BOUND<=n&&n<=METRIC_BOUND?n:null;
}

export function ratchetWithinBound(cfg,value){
 const v=BigInt(value),bound=BigInt(cfg.hard_bound);
 return cfg.direction==='minimize'?v>=bound:v<=bound;
}

export function ratchetBeats(cfg,value,best){
 const v=BigInt(value),b=BigInt(best),step=BigInt(cfg.min_step_delta);
 return cfg.direction==='minimize'?v<=b-step:v>=b+step;
}

/** Exact mirror of ResearchV6._checked_ratchets for one entry (native ints normalized). */
export function validateRatchetConfig(item,{allowString=false}={}){
 need(exact(item,RATCHET_CONFIG_FIELDS),'exact ratchet fields required');
 need(typeof item.checker==='string'&&CHECKER.test(item.checker)&&typeof item.reference_hash==='string'&&HASH.test(item.reference_hash),'pinned ratchet checker and reference hash required');
 need(typeof item.id==='string'&&SLUG.test(item.id),'ratchet slug required');
 need(typeof item.metric==='string'&&METRIC.test(item.metric),'valid ratchet metric required');
 need(['minimize','maximize'].includes(item.direction),'ratchet direction must be minimize or maximize');
 const baseline=metricInt(item.baseline_value,{allowString}),bound=metricInt(item.hard_bound,{allowString}),step=metricInt(item.min_step_delta,{allowString});
 need(baseline!==null&&bound!==null&&step!==null&&step>=1n,'integer ratchet baseline step and bound required');
 const cfg={...item,baseline_value:Number(baseline),hard_bound:Number(bound),min_step_delta:Number(step)};
 need([cfg.baseline_value,cfg.hard_bound,cfg.min_step_delta].every(Number.isSafeInteger),'ratchet integers must be exact JSON numbers');
 need(ratchetWithinBound(cfg,baseline)&&ratchetBeats(cfg,bound,baseline),'ratchet hard bound must leave at least one step beyond the baseline');
 return cfg;
}

export function validateRatchets(list,options){
 need(Array.isArray(list)&&list.length<=RATCHET_LIMIT,'bounded ratchet list required');
 const seen=new Set();
 return list.map(item=>{
  const cfg=validateRatchetConfig(item,options);
  need(!seen.has(cfg.id),'unique ratchet slug required');seen.add(cfg.id);
  return cfg;
 });
}

/** Lean bundle semantics for a policy: v8 reuses the v7 library and limit pins. */
export function leanPolicyVersion(policy){
 return Number(policy?.version)>=7?7:6;
}

export function policyRatchets(policy){
 return policy?.version===8&&Array.isArray(policy.ratchets)?policy.ratchets:[];
}

export function policyEvidenceKinds(policy){
 const allowNotes=policy?.allowResearchNotes!==false;
 if(policy?.version!==8)return allowNotes?['formal','research-note']:['formal'];
 const kinds=[];
 if(policy.checker!=='equivalence-ratchet-v1')kinds.push('formal');
 if(policyRatchets(policy).length)kinds.push('ratchet');
 if(allowNotes)kinds.push('research-note');
 return kinds;
}

/** Policy v8 checker/ratchet coherence. Called with the full policy object. */
export function validatePolicyV8Ratchets(policy){
 need(POLICY_V8_CHECKERS.includes(policy.checker),'policy v8 checker must be serialized-kernels-v1, equivalence-ratchet-v1 or hybrid-lean-and-ratchet-v1');
 const ratchets=Object.hasOwn(policy,'ratchets')?validateRatchets(policy.ratchets):[];
 if(Object.hasOwn(policy,'ratchets'))need(JSON.stringify(ratchets)===JSON.stringify(policy.ratchets),'policy ratchet integers must be plain JSON integers');
 if(policy.checker==='serialized-kernels-v1')need(ratchets.length===0,'a Lean-only v8 policy cannot enroll ratchets');
 else need(ratchets.length>=1,'ratchet and hybrid v8 policies must enroll at least one ratchet');
 for(const r of ratchets)need(RATCHET_CHECKERS.includes(r.checker),'unknown ratchet checker backend '+r.checker);
 return ratchets;
}

export const MAX_EVM_CODE=24576;
// Epoch 2 (`require_source: true` targets): the artifact's `compiler` block tells the pinned checker how
// solc 0.8.37+commit.f401782d reproduces `bytecode` from `source` (mirrors ratchet/evm_miter.check_compiler).
export const RATCHET_SOLC_PIN='0.8.37+commit.f401782d';
export function validateRatchetCompiler(compiler){
 need(object(compiler)&&exact(compiler,['language','optimize','optimize_runs','via_ir',...(Object.hasOwn(compiler,'contract')?['contract']:[])]),'compiler fields are exactly language, optimize, optimize_runs, via_ir and optional contract');
 need(compiler.language==='Solidity'||compiler.language==='Yul','compiler.language must be Solidity or Yul');
 need(typeof compiler.optimize==='boolean'&&typeof compiler.via_ir==='boolean','compiler.optimize and compiler.via_ir must be booleans');
 need(Number.isSafeInteger(compiler.optimize_runs)&&compiler.optimize_runs>=1&&compiler.optimize_runs<=1000000,'compiler.optimize_runs must be an integer in 1..1000000');
 if(compiler.language==='Yul')need(compiler.via_ir===false&&!Object.hasOwn(compiler,'contract'),'Yul compiler blocks use via_ir false and no contract');
 need(!Object.hasOwn(compiler,'contract')||typeof compiler.contract==='string'&&/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(compiler.contract),'compiler.contract must be an identifier');
 return compiler;
}
/** The solc command line equivalent to the checker's --standard-json compilation (ratchet/evm_miter.solc_cli_flags). */
export function ratchetSolcFlags(compiler){
 const optimize=compiler.optimize?['--optimize','--optimize-runs',String(compiler.optimize_runs)]:[];
 if(compiler.language==='Yul')return ['--strict-assembly','--evm-version','prague',...optimize,'--bin'];
 return ['--evm-version','prague','--metadata-hash','none','--no-cbor-metadata',...optimize,...(compiler.via_ir?['--via-ir']:[]),'--bin-runtime'];
}
/** solc --standard-json input identical to ratchet/evm_miter.solc_input (single file, no imports). */
export function ratchetSolcInput(source,compiler){
 const settings={evmVersion:'prague',optimizer:{enabled:compiler.optimize,runs:compiler.optimize_runs},outputSelection:{'*':{'*':['evm.bytecode.object','evm.deployedBytecode.object']}}};
 if(compiler.language==='Solidity'){settings.viaIR=compiler.via_ir;settings.metadata={bytecodeHash:'none',appendCBOR:false};}
 return {language:compiler.language,sources:{[compiler.language==='Solidity'?'Candidate.sol':'Candidate.yul']:{content:source}},settings};
}
// evm-staged-keccak-v1: the source may also be a pure Python3 generator whose stdout is the bytecode hex
// (mirrors ratchet/evm_staged_keccak.check_compiler); otherwise it is the solc block above.
export const RATCHET_PYTHON3_PIN='3.12';
export function validateStagedCompiler(compiler){
 need(object(compiler)&&['Solidity','Yul','Python3'].includes(compiler.language),'compiler.language must be Solidity, Yul or Python3');
 if(compiler.language==='Python3'){need(exact(compiler,['language']),'a Python3 compiler block is exactly {"language": "Python3"}');return compiler;}
 return validateRatchetCompiler(compiler);
}
/** The summary's tools.compiler entry: the artifact's compiler block plus its toolchain pin. */
export function ratchetCompilerTool(compiler){
 return compiler.language==='Python3'?{language:'Python3',python3:RATCHET_PYTHON3_PIN}:{...compiler,solc:RATCHET_SOLC_PIN};
}
const STAGED_ROUNDS=24,STAGED_MAX_CUTS=25;
/** Static shape of a parsed raw ratchet artifact for one enrolled config. The isolated checker
 * re-parses strictly (duplicate keys, floats, opcodes, gate operands); this only fails fast locally. */
export function validateRatchetArtifact(artifact,config){
 need(object(artifact)&&artifact.format===config.checker,`artifact format must equal the ${config.id} checker ${config.checker}`);
 if(config.checker==='evm-equivalence-v1'){
  need(exact(artifact,['format','target','bytecode',...['source','compiler'].filter(k=>Object.hasOwn(artifact,k))]),'evm-equivalence-v1 artifact fields are exactly format, target, bytecode and optional source and compiler');
  need(artifact.target===config.id,`artifact target must equal the ratchet id ${config.id} (got ${JSON.stringify(artifact.target)})`);
  need(typeof artifact.bytecode==='string'&&/^(?:0x)?(?:[0-9a-f]{2})+$/.test(artifact.bytecode),'bytecode must be lowercase even-length hex runtime code (0x optional)');
  const size=artifact.bytecode.replace(/^0x/,'').length/2;
  need(size<=MAX_EVM_CODE,`runtime bytecode must contain 1..24,576 bytes (EIP-170, got ${size})`);
  need(!Object.hasOwn(artifact,'source')||typeof artifact.source==='string'&&Buffer.byteLength(artifact.source,'utf8')<=65536,'source must be a string of at most 65,536 UTF-8 bytes');
  if(Object.hasOwn(artifact,'compiler'))validateRatchetCompiler(artifact.compiler);
  return {target:artifact.target,bytecode_bytes:size,...(typeof artifact.source==='string'?{source_chars:artifact.source.length}:{}),...(artifact.compiler?{compiler:artifact.compiler.language}:{})};
 }
 if(config.checker==='evm-staged-keccak-v1'){
  need(exact(artifact,['format','target','bytecode','cuts',...['source','compiler'].filter(k=>Object.hasOwn(artifact,k))]),'evm-staged-keccak-v1 artifact fields are exactly format, target, bytecode, cuts and optional source and compiler');
  need(artifact.target===config.id,`artifact target must equal the ratchet id ${config.id} (got ${JSON.stringify(artifact.target)})`);
  need(typeof artifact.bytecode==='string'&&/^(?:0x)?(?:[0-9a-f]{2})+$/.test(artifact.bytecode),'bytecode must be lowercase even-length hex runtime code (0x optional)');
  const size=artifact.bytecode.replace(/^0x/,'').length/2;
  need(size<=MAX_EVM_CODE,`runtime bytecode must contain 1..24,576 bytes (EIP-170, got ${size})`);
  const cuts=artifact.cuts;
  need(Array.isArray(cuts)&&cuts.length>=2&&cuts.length<=STAGED_MAX_CUTS,`cuts must list 2..25 boundary invariants I_0 .. I_S (got ${Array.isArray(cuts)?cuts.length:typeof cuts})`);
  cuts.forEach((c,i)=>{
   const last=i===cuts.length-1;
   need(object(c)&&['pc','msize','stack','mem'].every(k=>Object.hasOwn(c,k))&&Array.isArray(c.stack)&&Array.isArray(c.mem),`cuts[${i}] needs pc, msize, stack[] and mem[]`);
   need(Number.isSafeInteger(c.pc)&&c.pc>=0&&Number.isSafeInteger(c.msize)&&c.msize>=0&&c.msize%32===0&&c.msize<=65536,`cuts[${i}].pc must be an integer and msize a multiple of 32 in 0..65,536`);
   if(last)need(!Object.hasOwn(c,'rounds'),`the last cut (cuts[${i}]) is the exit invariant and carries no rounds`);
   else need(Number.isSafeInteger(c.rounds)&&c.rounds>=1&&c.rounds<=4,`cuts[${i}].rounds must be an integer in 1..4`);
  });
  const rounds=cuts.slice(0,-1).reduce((n,c)=>n+c.rounds,0);
  need(rounds===STAGED_ROUNDS,`stage rounds must sum to 24 (got ${rounds})`);
  need(!Object.hasOwn(artifact,'source')||typeof artifact.source==='string'&&Buffer.byteLength(artifact.source,'utf8')<=65536,'source must be a string of at most 65,536 UTF-8 bytes');
  if(Object.hasOwn(artifact,'compiler'))validateStagedCompiler(artifact.compiler);
  return {target:artifact.target,bytecode_bytes:size,cuts:cuts.length,stages:cuts.length-1,...(typeof artifact.source==='string'?{source_chars:artifact.source.length}:{}),...(artifact.compiler?{compiler:artifact.compiler.language}:{})};
 }
 if(config.checker==='keccak24-circuit-v1'){
  need(exact(artifact,['format','stages',...(Object.hasOwn(artifact,'boundaries')?['boundaries']:[])]),'keccak24-circuit-v1 artifact fields are exactly format, stages and optional boundaries');
  need(Array.isArray(artifact.stages)&&artifact.stages.length===24&&artifact.stages.every(s=>object(s)&&s.rounds===1&&Array.isArray(s.gates)&&Array.isArray(s.outputs)&&s.outputs.length===1600),'keccak24-circuit-v1 needs 24 one-round stages, each {rounds: 1, gates, outputs[1600]}');
  need(!Object.hasOwn(artifact,'boundaries')||Array.isArray(artifact.boundaries)&&artifact.boundaries.length<=23,'boundaries must be a list of at most 23 stage bases');
  const gates=artifact.stages.reduce((n,s)=>n+s.gates.length,0);
  need(gates<=250000,`at most 250,000 gates in total (got ${gates})`);
  return {gates,and_gates:artifact.stages.reduce((n,s)=>n+s.gates.filter(g=>Array.isArray(g)&&g[0]==='AND').length,0)};
 }
 need(false,'unknown ratchet checker backend '+config.checker);
}

export function ratchetConfigOf(live){
 need(object(live),'native ratchet config required');
 const cfg=Object.fromEntries(RATCHET_CONFIG_FIELDS.map(k=>[k,live[k]]));
 return validateRatchetConfig(cfg,{allowString:true});
}

export function ratchetFormalStatement({config,metricValue,artifactHash}){
 return `${config.checker} artifact sha256:${artifactHash} is proven equivalent to the pinned reference `+
  `${config.reference_hash} of ratchet ${config.id}, with ${config.metric} = ${metricValue} (${config.direction}).`;
}

/** Validate scripts/verify_ratchet.py production output against the native config and raw bytes. */
export function validateRatchetResult(result,{config,artifactBytes,image}){
 need(object(result),'verifier result required');
 need(result.result==='pass'&&result.mode==='isolated'&&result.verified===true&&result.production_verified===true&&result.verification==='verified','isolated production ratchet verification required');
 need(typeof result.image==='string'&&/^(?:[A-Za-z0-9][A-Za-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$/.test(result.image)&&(!image||result.image===image),'pinned ratchet image required');
 need(result.checker===config.checker,'checker differs from the native ratchet config');
 need(result.artifact_hash===sha256(artifactBytes),'artifact hash differs from the exact submitted bytes');
 const r=result.ratchet;
 need(exact(r,RATCHET_CLAIM_FIELDS)&&r.id===config.id&&r.checker===config.checker&&r.metric===config.metric&&r.reference_hash===config.reference_hash,'ratchet attestation differs from the native config');
 need(metricInt(r.metric_value)!==null,'integer metric required');
 need(ratchetWithinBound(config,r.metric_value),'ratchet metric violates the configured hard bound');
 need(object(result.report??{})&&object(result.tools??{}),'bounded checker report required');
 return result;
}

function compactReport(report){
 if(!object(report))return {};
 const text=JSON.stringify(report);
 if(text.length<=12000)return report;
 return Object.fromEntries(Object.entries(report).filter(([,v])=>v===null||['string','number','boolean'].includes(typeof v)).slice(0,64));
}

/** The bounded on-chain `proof` for a ratchet: canonical JSON, <= 32 KiB, bound to sha256(raw artifact). */
export function ratchetSummary({result,config,artifactBytes,artifactPath}){
 need(typeof artifactPath==='string'&&ARTIFACT.test(artifactPath),'contained ratchet artifact path required');
 const r=result.ratchet,artifactHash=sha256(artifactBytes);
 const summary={format:RATCHET_SUMMARY_FORMAT,ratchet:r.id,checker:r.checker,metric:r.metric,metric_value:r.metric_value,
  reference_hash:r.reference_hash,artifact_sha256:artifactHash,artifact_bytes:artifactBytes.length,artifact_path:artifactPath,
  statement:ratchetFormalStatement({config,metricValue:r.metric_value,artifactHash}),
  ...(Number.isSafeInteger(result.report?.baseline_value)?{baseline_value:result.report.baseline_value}:{baseline_value:config.baseline_value}),
  report:compactReport(result.report),tools:object(result.tools)?result.tools:{}};
 if(config.checker==='evm-equivalence-v1'||config.checker==='evm-staged-keccak-v1'){
  let artifact;try{artifact=JSON.parse(Buffer.from(artifactBytes).toString('utf8'));}catch{}
  if(object(artifact)){
   if(typeof artifact.target==='string')summary.target=artifact.target;
   if(typeof artifact.source==='string'){summary.source_sha256=sha256(Buffer.from(artifact.source));summary.source_excerpt=artifact.source.slice(0,12000);}
   // Never a top-level `compiler` (or `cuts`) key: ResearchV6 only accepts RATCHET_SUMMARY_REQUIRED | OPTIONAL.
   if(object(artifact.compiler)&&typeof artifact.compiler.language==='string')summary.tools={...summary.tools,compiler:ratchetCompilerTool(artifact.compiler)};
  }
 }
 let text=canonicalJSON(summary);
 for(const field of ['source_excerpt','report']){
  if(Buffer.byteLength(text)<=MAX_RATCHET_SUMMARY)break;
  if(field==='report')summary.report={};else delete summary.source_excerpt;
  text=canonicalJSON(summary);
 }
 need(Buffer.byteLength(text)<=MAX_RATCHET_SUMMARY,`ratchet summary must contain at most 32,768 bytes (0..32,768, got ${Buffer.byteLength(text)})`);
 return text;
}

/** Exact mirror of the contract's ratchet summary checks (plus the JS-only canonical form). */
export function validateRatchetSummary(text,evidence){
 need(typeof text==='string'&&Buffer.byteLength(text)>=3&&Buffer.byteLength(text)<=MAX_RATCHET_SUMMARY,'bounded ratchet summary required'+` (3..32,768 bytes, got ${typeof text==='string'?Buffer.byteLength(text):'non-string'})`);
 let s;try{s=JSON.parse(text);}catch{need(false,'ratchet summary must be JSON');}
 const keys=object(s)?Object.keys(s):[];
 need(SUMMARY_REQUIRED.every(k=>keys.includes(k))&&keys.every(k=>SUMMARY_REQUIRED.includes(k)||SUMMARY_OPTIONAL.includes(k))&&s.format===RATCHET_SUMMARY_FORMAT,'exact ratchet summary fields required');
 const r=evidence.ratchet;
 need(exact(r,RATCHET_CLAIM_FIELDS)&&s.ratchet===r.id&&s.checker===r.checker&&s.metric===r.metric&&s.metric_value===r.metric_value&&s.reference_hash===r.reference_hash,'ratchet summary differs from the attested claim');
 need(s.artifact_sha256===evidence.artifact_hash&&s.artifact_path===evidence.artifact_path&&s.statement===evidence.formal_statement,'ratchet summary differs from the attested artifact');
 need(Number.isSafeInteger(s.artifact_bytes)&&s.artifact_bytes>=1&&s.artifact_bytes<=MAX_RATCHET_ARTIFACT,`bounded raw artifact size required (1..${MAX_RATCHET_ARTIFACT}, got ${s.artifact_bytes})`);
 need(sha256(Buffer.from(text))===evidence.bundle_hash,'ratchet summary hash differs from bundle_hash');
 need(text===canonicalJSON(s),'canonical ratchet summary required');
 return s;
}

export function canonicalJSON(value){
 return JSON.stringify(value,(_,v)=>object(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)):v);
}
