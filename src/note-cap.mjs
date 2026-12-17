// Dependency-free helpers shared by the protected worker, hosted preflight and
// the browser wallet page: the per-account research-note cap and the bounded
// related-record selection that the GenLayer jury receives as `prior`.
// The contract remains the final authority; these checks only stop doomed work
// before a wallet signature, Studio gas or a jury review is spent.

export const NOTE_ACCOUNT_LIMIT=1;
export const NOTE_POINT_CAP=30;
export const NOTE_ALLOWED_KINDS=['counterexample','failed-approach','research-note'];
export const RELATED_CONTRIBUTION_LIMIT=16; // research_v5.py register() ceiling
export const SAME_AUTHOR_RELATED_LIMIT=10;
export const CREDITED_INDEX_SCAN_LIMIT=12; // research_v5.py already loads credited_order[-50:] on chain
const RELATED_RECORD_CACHE_LIMIT=2*CREDITED_INDEX_SCAN_LIMIT;
export const CREDITED_READ_CONCURRENCY=6; // credited records read at the same time
export const NOTE_LIMIT_WARNING='Research notes are diagnostic only (kind counterexample, failed-approach, or research-note proving an enrolled target or pinned upstream spec impossible, tight, or unsound), capped at 1 credited note per GitHub account per track (30-point cap on ResearchV6). Submit positive lemmas, algorithms, and optimizations as 6-checker Lean proofs or equivalence-checked ratchet artifacts.';
export const noteAccountLimitMessage=priorNoteId=>
 `Each GitHub account is limited to at most 1 credited non-formal research note per track (already credited in ${priorNoteId}); submit a 6-checker-verified formal Lean 4.36 proof instead.`;

const CONTRIBUTION_ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
// Words that appear in nearly every submission and would make overlap meaningless.
const STOPWORDS=new Set(['that','this','with','from','into','which','their','there','these','those','where','when','over','under','than','then','such','each','only','also','some','more','most','have','been','were','does','will','using','used','proof','proofs','prove','proves','proved','theorem','theorems','lemma','lemmas','formal','formally','statement','research','note','notes','result','results','show','shows','every','given','between']);
const field=(data,key)=>data instanceof Map?data.get(key):data?.[key];
const positive=value=>{const n=Number(value);return Number.isSafeInteger(n)&&n>0?n:null;};

export const validContributionId=id=>typeof id==='string'&&CONTRIBUTION_ID.test(id)&&id!=='historical-ledger'&&!id.startsWith('challenge:');

export function contentTokens(text){
 return new Set((String(text||'').toLowerCase().match(/[a-z0-9]{4,}/g)||[]).filter(token=>!STOPWORDS.has(token)));
}

function contextTitle(context){
 try{const title=JSON.parse(context)?.title;return typeof title==='string'?title:'';}catch{return '';}
}

// Normalize one native `get` result (plain object or Map) into the minimal
// related-record shape. Anything that is not a settled credited record is dropped.
export function relatedRecordFromNative(id,record){
 const e=field(record,'evidence');
 if(field(record,'status')!=='credited'||field(e,'id')!==id)return null;
 const card=field(record,'prior_card');
 const claim=String(field(e,'claim')||field(card,'claim')||'');
 const formalStatement=String(field(e,'formal_statement')||field(card,'formal_statement')||'');
 return {id,status:'credited',github_author_id:positive(field(e,'github_author_id')),
  evidence_kind:field(e,'evidence_kind'),title:contextTitle(field(e,'context')),
  claim,research_direction:String(field(e,'research_direction')||''),
  ...(formalStatement?{formal_statement:formalStatement}:{})};
}

// Index entries are newest-first. Scan the most recent credited entries. A
// research-note submission (or an unspecified kind) also scans every credited
// research note so the per-account note cap cannot be bypassed; a formal
// submission needs only the recent window for related context.
export function creditedIndexIds(entries,{inScope=()=>true,limit=CREDITED_INDEX_SCAN_LIMIT,evidenceKind}={}){
 const credited=(Array.isArray(entries)?entries:[]).filter(entry=>entry&&entry.status==='credited'&&validContributionId(entry.id)&&inScope(entry));
 const includeAllNotes=evidenceKind===undefined||evidenceKind==='research-note';
 const ids=[];
 for(const entry of [...credited.slice(0,limit),...(includeAllNotes?credited.filter(entry=>entry.evidenceKind==='research-note'):[])])
  if(!ids.includes(entry.id))ids.push(entry.id);
 return ids;
}

// Confirm each candidate on chain. `skipError` decides which read failures are
// safe to ignore (for example an unknown id); everything else propagates.
// Only related selection with a finalized reader may supply `relatedCache`.
export async function loadCreditedRecords({ids,readRecord,skipError=()=>false,relatedCache}){
 // Stop assigning ids on the first fatal error. Let earlier reads finish so
 // that the caller still gets the earliest failing id in input order.
 const records=new Array(ids.length);
 let next=0,failure;
 await Promise.all(Array.from({length:Math.min(CREDITED_READ_CONCURRENCY,ids.length)},async()=>{
  while(!failure&&next<ids.length){
   const index=next++;
   const id=ids[index],cached=relatedCache?.get(id);
   if(cached){records[index]=cached;continue;}
   let value;
   try{value=await readRecord(id);}
   catch(error){
    if(!skipError(error)&&(!failure||index<failure.index))failure={index,error};
    continue;
   }
   const record=relatedRecordFromNative(id,value);
   records[index]=record;
   if(relatedCache&&record?.github_author_id&&['formal','ratchet','research-note'].includes(record.evidence_kind)){
    if(relatedCache.size>=RELATED_RECORD_CACHE_LIMIT)relatedCache.delete(relatedCache.keys().next().value);
    relatedCache.set(id,Object.freeze(record));
   }
  }
 }));
 if(failure)throw failure.error;
 return records.filter(Boolean);
}

export function findCreditedNote(records,authorId){
 const author=positive(authorId);
 if(!author)return null;
 return (Array.isArray(records)?records:[]).find(r=>r?.status==='credited'&&r.evidence_kind==='research-note'&&positive(r.github_author_id)===author)||null;
}

export function assertNoteAllowance({evidenceKind,authorId,records}){
 if(evidenceKind!=='research-note')return;
 const prior=findCreditedNote(records,authorId);
 if(prior)throw Object.assign(Error(noteAccountLimitMessage(prior.id)),{code:'NOTE_ACCOUNT_LIMIT',priorNoteId:prior.id});
}

// Deterministic `related_contributions` selection. `records` must be newest-first.
// 1. Up to 10 credited records by the same GitHub account, so split installments
//    are always visible to the jury even without declared dependencies.
// 2. Remaining slots: credited records ranked by content-token overlap with the
//    submission (ties broken by recency). Zero-overlap records are not added; the
//    contract already supplies the 50 most recent credited records itself.
export function selectRelatedContributions({currentId,dependencies=[],authorId,title='',claim='',researchDirection='',formalStatement='',records=[],limit=RELATED_CONTRIBUTION_LIMIT}){
 const max=Math.max(0,Math.min(Number.isSafeInteger(limit)?limit:RELATED_CONTRIBUTION_LIMIT,RELATED_CONTRIBUTION_LIMIT));
 const excluded=new Set([currentId,...(Array.isArray(dependencies)?dependencies:[])]);
 const candidates=[],seen=new Set();
 (Array.isArray(records)?records:[]).forEach((record,position)=>{
  if(record?.status!=='credited'||!validContributionId(record.id)||excluded.has(record.id)||seen.has(record.id))return;
  seen.add(record.id);candidates.push({record,position});
 });
 const author=positive(authorId);
 const selected=author?candidates.filter(({record})=>positive(record.github_author_id)===author)
  .slice(0,Math.min(SAME_AUTHOR_RELATED_LIMIT,max)).map(({record})=>record.id):[];
 const wanted=contentTokens(`${title} ${claim} ${researchDirection} ${formalStatement}`);
 const ranked=candidates.filter(({record})=>!selected.includes(record.id)).map(({record,position})=>{
  let overlap=0;
  for(const token of contentTokens(`${record.title||''} ${record.claim||''} ${record.research_direction||''} ${record.formal_statement||''}`))if(wanted.has(token))overlap++;
  return {id:record.id,overlap,position};
 }).filter(item=>item.overlap>0).sort((a,b)=>b.overlap-a.overlap||a.position-b.position);
 for(const {id} of ranked){if(selected.length>=max)break;selected.push(id);}
 return selected;
}
