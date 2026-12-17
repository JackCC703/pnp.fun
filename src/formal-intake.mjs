import {stripLeanCommentsAndStrings} from './ethlib-lint.mjs';

export const intakeChecks=['static','target','trivial','duplicate'];
export const intakeSettings=['OPEN_INTAKE_TRIVIAL_THRESHOLD','OPEN_INTAKE_PROBE_SECONDS','OPEN_INTAKE_SINCE'];
const libraryRoots=new Set(['Init','Lean','Std','Mathlib','Batteries','Aesop','Qq','Plausible',
 'ProofWidgets','ImportGraph','LeanSearchClient','Cli']);

export function intakeMode(check,env=process.env){
 const mode=env['OPEN_INTAKE_'+check.toUpperCase()];
 return mode==='off'||mode==='enforce'?mode:'report';
}
export function intakeEnvironment(env=process.env){
 const modes=intakeChecks.map(check=>['OPEN_INTAKE_'+check.toUpperCase(),intakeMode(check,env)]);
 return Object.fromEntries([...modes,...intakeSettings.filter(key=>env[key]!==undefined).map(key=>[key,env[key]])]);
}

const MACRO_SHADOW_CMD_RE=/(?:^|[\s;])(?:(?:macro_rules|macro|syntax|elab_rules|elab|notation|infixl|infixr|infix)(?=[\s:]|$)|(?:prefix|postfix)(?::(?:[0-9]+|max|lead|arg|min)\b|\s+=>))/m;
const MACRO_SHADOW_ATTR_RE=/(?:@|(?<![.\p{L}\p{N}_'])attribute\s*)\[([^\]]*)\]/gu;
const FORBIDDEN_SHADOW_ATTR_TOKEN_RE=/(?<![.\p{L}\p{N}_'])(?:[\p{L}\p{N}_]*macro[\p{L}\p{N}_]*|[\p{L}\p{N}_]*tactic[\p{L}\p{N}_]*)(?![\p{L}\p{N}_'])/iu;

function lineOf(text,index){
 let line=1;
 for(let i=0;i<index;i++)if(text[i]==='\n')line++;
 return line;
}

export function staticIntake(bundle,env){
 if(bundle?.version!==2||intakeMode('static',env)==='off')return;
 const stripped=stripLeanCommentsAndStrings(bundle.source.replace(/\r\n?/g,'\n'));
 const lines=stripped.split('\n');
 const headerIndex=lines.findIndex(line=>/^\s*(?:import\s|(?:module|prelude)(?:\s|$))/.test(line));
 if(headerIndex>=0){
  const message=`Line ${headerIndex+1} contains a module header inside the bundle namespace. Put imports in the bundle imports array and remove the source header.`;
  if(intakeMode('static',env)==='enforce')throw Object.assign(Error('Isolated verifier rejected: '+message),{code:'INTAKE_STATIC'});
  return {status:'finding',line:headerIndex+1,message};
 }
 let shadowLine=null;
 const cmdMatch=MACRO_SHADOW_CMD_RE.exec(stripped);
 if(cmdMatch){
  const kwOffset=cmdMatch.index+(cmdMatch[0].match(/^[\s;]+/)?.[0].length??0);
  shadowLine=lineOf(stripped,kwOffset);
 }
 MACRO_SHADOW_ATTR_RE.lastIndex=0;
 let attrMatch;
 while((attrMatch=MACRO_SHADOW_ATTR_RE.exec(stripped))!==null){
  if(FORBIDDEN_SHADOW_ATTR_TOKEN_RE.test(attrMatch[1])){
   const line=lineOf(stripped,attrMatch.index);
   if(shadowLine===null||line<shadowLine)shadowLine=line;
   break;
  }
 }
 if(shadowLine!==null){
  const message=`Line ${shadowLine} declares Lean syntax, macro, notation, or tactic shadowing inside the bundle namespace, which is forbidden by static intake.`;
  if(intakeMode('static',env)==='enforce')throw Object.assign(Error('Isolated verifier rejected: '+message),{code:'INTAKE_STATIC'});
  return {status:'finding',line:shadowLine,message};
 }
 return {status:'pass'};
}

export function validateIntakeConfig(config){
 if(config===undefined)return;
 if(!config||typeof config!=='object'||Array.isArray(config)||Object.keys(config).some(k=>!['targetRoots','trivialThreshold'].includes(k)))
  throw Error('Invalid formal intake descriptor');
 const {targetRoots,trivialThreshold}=config;
 if(targetRoots!==undefined&&(!Array.isArray(targetRoots)||!targetRoots.length||targetRoots.length>64||
    !targetRoots.every(r=>typeof r==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(r))||new Set(targetRoots).size!==targetRoots.length))
  throw Error('Expected distinct intake target module roots');
 if(trivialThreshold!==undefined&&(!Number.isFinite(trivialThreshold)||trivialThreshold<0||trivialThreshold>1))
  throw Error('Expected intake trivialThreshold in [0,1]');
}

export function probeEnabled(env){
 return ['target','trivial','duplicate'].some(key=>intakeMode(key,env)!=='off');
}

// Credited statements are compared only within the configured track ledger.
export function assessIntake({env,config={},milestones=[],kind,statementHash,probe,index,staticCheck}){
 const result=staticCheck?{static:staticCheck}:{};
 if(!probeEnabled(env))return Object.keys(result).length?result:undefined;
 result.statement_hash=statementHash;
 result.probe=probe?'available':'unavailable';
 const targetMode=intakeMode('target',env);
 const trivialMode=intakeMode('trivial',env);
 if(!probe&&(targetMode==='enforce'||trivialMode==='enforce')){
  throw Object.assign(Error('Isolated verifier rejected: Lean intake probe unavailable while enforcement is enabled.'),{code:'INTAKE_PROBE_UNAVAILABLE'});
 }
 if(probe){
  const failures=[];
  let failureCode;
  if(targetMode!=='off'){
   const reachesTarget=Object.keys(probe.target.roots).some(root=>!libraryRoots.has(root)&&
    (!config.targetRoots||config.targetRoots.includes(root)));
   result.target={...probe.target,status:reachesTarget?'pass':'finding'};
   if(!reachesTarget&&targetMode==='enforce'){
    const target=config.targetRoots?'one of the track’s configured upstream modules':'an upstream module outside the standard libraries';
    failureCode??='INTAKE_TARGET';
    failures.push(`Target rule failed — state a property whose root statement uses a declaration from ${target}.`);
   }
  }
  const validParts=Boolean(probe.parts&&typeof probe.parts==='object'&&
   Number.isSafeInteger(probe.parts.total)&&probe.parts.total>0&&
   Number.isSafeInteger(probe.parts.fallen)&&probe.parts.fallen>=0&&probe.parts.fallen<=probe.parts.total);
  if(trivialMode!=='off'&&validParts){
   const milestone=milestones.find(m=>!m.retired&&m.statement_hash===statementHash);
   const exempt=milestone?.id;
   const setting=(env??process.env).OPEN_INTAKE_TRIVIAL_THRESHOLD?.trim();
   const override=setting?Number(setting):NaN;
   const threshold=Number.isFinite(override)&&override>=0&&override<=1?override:(config.trivialThreshold??0.5);
   const {fallen,total}=probe.parts;
   const finding=fallen/total>=threshold;
   result.parts={...probe.parts,threshold,...(exempt?{exempt}:{}),status:exempt?'exempt':finding?'finding':'pass'};
   if(!exempt&&finding&&trivialMode==='enforce'){
    failureCode??='INTAKE_TRIVIAL';
    failures.push(`Triviality rule failed (${fallen}/${total} parts closed, threshold ${threshold}) — revise the root statement to prove a substantive result beyond the fixed tactics.`);
   }
  }else if(trivialMode!=='off'){
   result.parts={status:'unavailable'};
   if(trivialMode==='enforce'){
    failureCode??='INTAKE_PROBE_UNAVAILABLE';
    failures.push('Triviality probe unavailable while triviality enforcement is enabled.');
   }
  }
  if(failures.length)throw Object.assign(Error('Isolated verifier rejected: '+failures.join(' ')),{code:failureCode});
  if(!result.target){
   result.declarations=probe.target.declarations;
   result.truncated=probe.target.truncated;
  }
  const seen=new Set(index?.flatMap(row=>row.declarations||[]));
  result.coverage=!index||probe.target.truncated?'unknown':
   probe.target.declarations.every(name=>seen.has(name))?'covered':
   index.some(row=>row.probe==='unavailable'||row.truncated)?'unknown':'uncovered-in-index';
 }
 if(intakeMode('duplicate',env)!=='off'){
  const earlier=index?.find(row=>row.statement_hash===statementHash);
  result.duplicate=earlier?{status:'match',id:earlier.id}:{status:index?'no-indexed-match':'unavailable'};
  if(earlier&&intakeMode('duplicate',env)==='enforce')
   throw Object.assign(Error('Isolated verifier rejected: Identical statement already credited as '+earlier.id),{code:'INTAKE_DUPLICATE'});
 }
 return result;
}

export function intakeSummary(i){
 if(!i)return '';
 const lines=[];
 if(i.static?.message)lines.push(i.static.message);
 if(i.probe==='unavailable')lines.push('Lean intake probe unavailable.');
 if(i.target)lines.push(`Target roots (${i.target.status}): ${Object.entries(i.target.roots).map(([k,n])=>k+' '+n).join(', ')||'none'}.`);
 if(i.parts?.status==='unavailable')lines.push('Triviality probe unavailable.');
 else if(i.parts)lines.push(`Automation closed ${i.parts.fallen}/${i.parts.total} parts (${i.parts.exempt||i.parts.status}).`);
 if(i.target?.enforcement||i.parts?.enforcement)lines.push('Candidate-module observations are report-only.');
 if(i.duplicate)lines.push('Duplicate: '+(i.duplicate.id||i.duplicate.status)+'.');
 if(i.coverage)lines.push('Declaration coverage: '+i.coverage+'.');
 return lines.join(' ');
}

export function cooldownUntil(entries,wallet,env,now=Date.now()){
 if(intakeMode('cooldown',env)==='off')return;
 const decided=entries.filter(e=>e.wallet?.toLowerCase()===wallet.toLowerCase()&&
  ['approved','credited','rejected','invalid'].includes(e.status)&&Number.isFinite(Date.parse(e.decidedAt??e.updatedAt)))
  .sort((a,b)=>Date.parse(b.decidedAt??b.updatedAt)-Date.parse(a.decidedAt??a.updatedAt));
 let failures=0;
 for(const entry of decided){if(entry.status==='credited'||entry.status==='approved')break;failures++;}
 if(failures<=5)return;
 const until=Date.parse(decided[0].decidedAt??decided[0].updatedAt)+Math.min(24,failures-5)*30*60000;
 if(until>now)return new Date(until).toISOString();
}
