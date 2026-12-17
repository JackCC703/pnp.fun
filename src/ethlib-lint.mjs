// Deterministic static compliance check for ethereum/EthLib@pq CONTRIBUTING.md rules.
// Mirrors lean/full_lean/bundle.py so preflight, pnp check, pnp export-ethlib, and
// the isolated Python verifier agree line-for-line.

export const ETHLIB_PQ_UPSTREAM = Object.freeze({
 repository:'ethereum/EthLib',
 branch:'pq',
 commit:'102cfcdca98a8fd0979a0ca5d354147007f1ec96',
 pin:'EthLib@102cfcdca98a8fd0979a0ca5d354147007f1ec96',
});

// Packages resolved directly in ethereum/EthLib@102cfcdca98a8fd0979a0ca5d354147007f1ec96 lake-manifest.json.
export const ETHLIB_PQ_NATIVE_PREFIXES = Object.freeze([
 'EthLib.','Mathlib.','VCVio.','QuantumFoundations.','PolyFun.',
 'CompPoly.','FastFields.','Statement.','Common.','LeanXmss.',
 'XmssSecurity.','Sphincs.','FORS.',
]);

const IDENT_CONT = /[\p{L}\p{N}_'!?]/u;
const RAW_OPEN = /^r(#*)"/;
const CHAR_LIT = /^'(?:\\[^'\n]*|[^\\'\n])'/;

// CONTRIBUTING.md §Sources of truth + scripts/check_comment_code.py Rule C12:
// Lean text and module docs never name or link execution-specs, consensus-specs, or pyspec.
const FORBIDDEN_SPEC_RE = /(?:consensus|execution)(?:[-_ ]|%2[dD]|%5[fF]|%20)specs|(?<![A-Za-z0-9_])pyspecs?(?![A-Za-z0-9_])/gi;

// CONTRIBUTING.md §Proofs + scripts/check_lean_commands.py:
// No build-time `#` commands (`#check`, `#eval`, `#print`, `#guard_msgs`, ...).
// `#v[...]` and `#[...]` put `[` immediately after and are vector/array literals, not commands.
const LEAN_COMMAND_RE = /(?:^[ \t]*|(?<![\p{L}\p{N}_'])in[ \t]+)(#[A-Za-z_][A-Za-z0-9_]*!?)(?![A-Za-z0-9_!\[])/gu;

// CONTRIBUTING.md §Proofs + scripts/CheckDecls.lean:
const UNFINISHED_PROOF_RE = /(?<![.\p{L}\p{N}_'])(sorry|admit)(?![\p{L}\p{N}_'])/gu;
const COMPILER_TACTIC_RE = /(?<![.\p{L}\p{N}_'])(?:native_decide|bv_decide)(?![\p{L}\p{N}_'])|(?<![.\p{L}\p{N}_'])decide[ \t]*\+[ \t]*native(?![\p{L}\p{N}_'])/gu;
const EXPERIMENTAL_VCGEN_RE = /(?<![.\p{L}\p{N}_'])(vcgen|mvcgen)(?![\p{L}\p{N}_'])/gu;
const DECL_ESCAPE_RE = /^[ \t]*(?:@\[[^\]]*\][ \t]*)*(?:(?:private|protected|noncomputable|scoped|partial)[ \t]+)*(axiom|unsafe)(?![\p{L}\p{N}_'])/u;
const ATTR_LIST_RE = /(?:@|(?<![.\p{L}\p{N}_'])attribute[ \t]*)\[([^\]]*)\]/gu;
const FORBIDDEN_ATTR_RE = /(?<![.\p{L}\p{N}_'])(extern|implemented_by|csimp)(?![\p{L}\p{N}_'])/u;

export function policyEthlibLint(policy){
 return Boolean(policy&&(policy.ethlibLint===true||policy.ethlib_lint===true));
}

export function bundleImportsEthlib(bundle){
 return Boolean(bundle&&Array.isArray(bundle.imports)&&bundle.imports.some(m=>typeof m==='string'&&m.startsWith('EthLib.')));
}

function blankSpan(slice){
 return slice.replace(/[^\n]/g,' ');
}

function isIdentCont(ch){
 return Boolean(ch)&&IDENT_CONT.test(ch);
}

/**
 * Blank Lean comments (`-- ...`, nested `/- ... -/`), string literals (`"..."`, `r#"..."#`),
 * and character literals (`'c'`) while preserving all newlines and column positions.
 * Mirrors `strip_lean` in `ethereum/EthLib` `scripts/soundness_facts.py`.
 */
export function stripLeanCommentsAndStrings(text){
 const n=text.length;
 let out='',i=0;
 while(i<n){
  if(text.startsWith('/-',i)){
   let j=i+2,depth=1;
   while(j<n&&depth>0){
    if(text.startsWith('/-',j)){depth++;j+=2;}
    else if(text.startsWith('-/',j)){depth--;j+=2;}
    else j++;
   }
   out+=blankSpan(text.slice(i,j));
   i=j;
   continue;
  }
  if(text.startsWith('--',i)){
   const nl=text.indexOf('\n',i);
   const j=nl<0?n:nl;
   out+=blankSpan(text.slice(i,j));
   i=j;
   continue;
  }
  const prevIdent=i>0&&isIdentCont(text[i-1]);
  if(!prevIdent&&text[i]==='r'){
   const raw=RAW_OPEN.exec(text.slice(i));
   if(raw){
    const close='"'+raw[1];
    const endIdx=text.indexOf(close,i+raw[0].length);
    const j=endIdx<0?n:endIdx+close.length;
    out+=blankSpan(text.slice(i,j));
    i=j;
    continue;
   }
  }
  if(text[i]==='"'){
   let j=i+1;
   while(j<n&&text[j]!=='"'){
    j+=text[j]==='\\'?2:1;
   }
   j=Math.min(j+1,n);
   out+=blankSpan(text.slice(i,j));
   i=j;
   continue;
  }
  if(!prevIdent&&text[i]==="'"){
   const chLit=CHAR_LIT.exec(text.slice(i));
   if(chLit){
    const j=i+chLit[0].length;
    out+=blankSpan(text.slice(i,j));
    i=j;
    continue;
   }
  }
  out+=text[i];
  i++;
 }
 return out;
}

function snippetOf(rawLine){
 const trimmed=String(rawLine??'').trim();
 return trimmed.length>140?trimmed.slice(0,137)+'...':trimmed;
}

/**
 * Deterministically lint a Lean 4 `source` string (or markdown note when `kind === 'markdown'`)
 * against `ethereum/EthLib@pq`'s `CONTRIBUTING.md` static rules.
 */
export function lintEthlibSource(source,{kind='lean'}={}){
 if(typeof source!=='string')throw Error('EthLib lint requires string source');
 if(kind!=='lean'&&kind!=='markdown')throw Error('Unsupported EthLib lint kind: '+kind);
 const normalized=source.replace(/\r\n?/g,'\n');
 const rawLines=normalized.split('\n');
 const violations=[];

 for(let idx=0;idx<rawLines.length;idx++){
  const rawLine=rawLines[idx];
  FORBIDDEN_SPEC_RE.lastIndex=0;
  let m;
  while((m=FORBIDDEN_SPEC_RE.exec(rawLine))!==null){
   violations.push({
    rule:'forbidden-spec-citation',
    line:idx+1,
    column:m.index+1,
    match:m[0],
    snippet:snippetOf(rawLine),
    advice:"EthLib CONTRIBUTING.md (§Sources of truth / C12) forbids naming or linking consensus-specs, execution-specs, or pyspec; cite the primary EIP/RFC/FIPS/paper or state the rule formally in EthLib's own words",
   });
  }
 }

 if(kind==='lean'){
  const stripped=stripLeanCommentsAndStrings(normalized);
  const codeLines=stripped.split('\n');
  for(let idx=0;idx<codeLines.length;idx++){
   const codeLine=codeLines[idx],rawLine=rawLines[idx],line=idx+1;
   let m;

   LEAN_COMMAND_RE.lastIndex=0;
   while((m=LEAN_COMMAND_RE.exec(codeLine))!==null){
    const cmd=m[1];
    const col=m.index+m[0].lastIndexOf(cmd)+1;
    violations.push({
     rule:'lean-build-command',
     line,
     column:col,
     match:cmd,
     snippet:snippetOf(rawLine),
     advice:"EthLib CONTRIBUTING.md (§Proofs / check_lean_commands.py) forbids leaving build-time '#' commands such as #check, #eval, or #print in Lean modules",
    });
   }

   UNFINISHED_PROOF_RE.lastIndex=0;
   while((m=UNFINISHED_PROOF_RE.exec(codeLine))!==null){
    violations.push({
     rule:'unfinished-proof',
     line,
     column:m.index+1,
     match:m[1],
     snippet:snippetOf(rawLine),
     advice:'EthLib CONTRIBUTING.md (§Proofs) forbids unfinished proofs (sorry, admit)',
    });
   }

   COMPILER_TACTIC_RE.lastIndex=0;
   while((m=COMPILER_TACTIC_RE.exec(codeLine))!==null){
    violations.push({
     rule:'compiler-trusting-tactic',
     line,
     column:m.index+1,
     match:m[0],
     snippet:snippetOf(rawLine),
     advice:'EthLib CONTRIBUTING.md (§Proofs / check-decls) forbids compiler-trusting tactics (native_decide, bv_decide, decide +native); use kernel-checked proofs',
    });
   }

   EXPERIMENTAL_VCGEN_RE.lastIndex=0;
   while((m=EXPERIMENTAL_VCGEN_RE.exec(codeLine))!==null){
    violations.push({
     rule:'experimental-vcgen',
     line,
     column:m.index+1,
     match:m[1],
     snippet:snippetOf(rawLine),
     advice:'EthLib CONTRIBUTING.md (§Proofs) forbids experimental vcgen and mvcgen tactics in library proofs',
    });
   }

   const declMatch=DECL_ESCAPE_RE.exec(codeLine);
   if(declMatch){
    const kw=declMatch[1];
    const col=codeLine.indexOf(kw)+1;
    violations.push({
     rule:'forbidden-decl-override',
     line,
     column:col,
     match:kw,
     snippet:snippetOf(rawLine),
     advice:'EthLib CONTRIBUTING.md (§Checks / check-decls) forbids axiom declarations, unsafe constants, and @[extern]/@[implemented_by]/@[csimp] overrides',
    });
   }
  }

  // Multi-line or single-line attribute lists `@[...]` / `attribute [...]`
  const lineStarts=[0];
  for(let i=0;i<stripped.length;i++)if(stripped[i]==='\n')lineStarts.push(i+1);
  const offsetToLineCol=offset=>{
   let lo=0,hi=lineStarts.length-1;
   while(lo<=hi){
    const mid=(lo+hi)>>1;
    if(lineStarts[mid]<=offset)lo=mid+1;
    else hi=mid-1;
   }
   const lineIdx=Math.max(0,hi);
   return {line:lineIdx+1,column:offset-lineStarts[lineIdx]+1};
  };
  ATTR_LIST_RE.lastIndex=0;
  let am;
  while((am=ATTR_LIST_RE.exec(stripped))!==null){
   const innerOffset=am.index+am[0].indexOf('[')+1;
   const inner=am[1];
   const attrRe=new RegExp(FORBIDDEN_ATTR_RE.source,'gu');
   let fm;
   while((fm=attrRe.exec(inner))!==null){
    const pos=offsetToLineCol(innerOffset+fm.index);
    violations.push({
     rule:'forbidden-decl-override',
     line:pos.line,
     column:pos.column,
     match:fm[1],
     snippet:snippetOf(rawLines[pos.line-1]),
     advice:'EthLib CONTRIBUTING.md (§Checks / check-decls) forbids axiom declarations, unsafe constants, and @[extern]/@[implemented_by]/@[csimp] overrides',
    });
   }
  }
 }

 violations.sort((a,b)=>a.line-b.line||a.column-b.column||a.rule.localeCompare(b.rule));
 return violations;
}

export function formatEthlibViolations(violations){
 if(!Array.isArray(violations)||violations.length===0)return '';
 const count=violations.length;
 const details=violations.slice(0,5).map(v=>
  `line ${v.line}:${v.column} [${v.rule}] ${JSON.stringify(v.snippet)} (${v.advice})`
 ).join('; ');
 const more=count>5?`; +${count-5} more`:'';
 return `EthLib CONTRIBUTING.md preflight failed (${count} violation${count===1?'':'s'}): ${details}${more}`;
}

export function assertEthlibContributingCompliance(source,{kind='lean',prefix='Full Lean: '}={}){
 const violations=lintEthlibSource(source,{kind});
 if(violations.length>0)throw Error(prefix+formatEthlibViolations(violations));
 return violations;
}
