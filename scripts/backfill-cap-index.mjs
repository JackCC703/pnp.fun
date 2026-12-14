#!/usr/bin/env node
// Backfill `githubAuthorId` and `failureKind` on `evidence/index.json` entries.
// Dry-run by default; writes updated `index.json` only with `--run`.
//
// Usage:
//   node scripts/backfill-cap-index.mjs --repo MuncleUscles/pq-evm-blueprints [--evidence-dir ./evidence] [--run] [--json]
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {GitHub} from '../src/github.mjs';
import {readEvidenceFile,serializeEvidenceFile} from '../github/evidence-file.mjs';
import {classifyIntakeFailure} from '../src/intake-cap.mjs';

const FAILURE_STATUSES=new Set(['rejected','invalid']);
const positiveId=value=>Number.isSafeInteger(value)&&value>0;
export const MAX_CAS_RETRIES=5;
const isCasConflict=err=>err?.status===409||err?.status===422||/^GitHub (409|422)\b/.test(String(err?.message||''));

export function parseArgs(argv){
 const opts={repo:null,evidenceDir:null,run:false,json:false,lookupPrs:true};
 for(let i=0;i<argv.length;i++){
  const arg=argv[i];
  if(arg==='--repo')opts.repo=argv[++i]??null;
  else if(arg==='--evidence-dir')opts.evidenceDir=argv[++i]??null;
  else if(arg==='--run')opts.run=true;
  else if(arg==='--json')opts.json=true;
  else if(arg==='--no-pr-lookup')opts.lookupPrs=false;
  else if(arg==='--help'||arg==='-h'){
   console.log('Usage: node scripts/backfill-cap-index.mjs --repo <owner/repo> [--evidence-dir <dir>] [--run] [--no-pr-lookup] [--json]');
   process.exit(0);
  }else throw Error(`Unknown argument: ${arg}`);
 }
 if(!opts.repo&&!opts.evidenceDir)throw Error('Provide --repo <owner/repo> or --evidence-dir <dir>');
 if(opts.repo&&!/^[\w.-]+\/[\w.-]+$/.test(opts.repo))throw Error(`Invalid --repo: ${opts.repo}`);
 return opts;
}

function resolveGitHubToken(env=process.env){
 if(env.GITHUB_TOKEN?.trim())return env.GITHUB_TOKEN.trim();
 if(env.GH_TOKEN?.trim())return env.GH_TOKEN.trim();
 try{
  const token=execFileSync('gh',['auth','token'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
  return token||null;
 }catch{
  return null;
 }
}

export function extractAuthorIdFromReport(report){
 if(!report||typeof report!=='object')return null;
 const candidates=[
  report.githubAuthorId,
  report.github_author_id,
  report.claim?.githubAuthorId,
  report.claim?.github_author_id,
  report.author?.id,
  report.prAuthorId,
  report.attestation?.evidence?.github_author_id,
  report.attestation?.evidence?.githubAuthorId,
  report.record?.github_author_id,
  report.record?.githubAuthorId,
 ];
 for(const value of candidates){
  if(positiveId(value))return value;
  if(typeof value==='string'&&/^[1-9]\d*$/.test(value)){
   const parsed=Number(value);
   if(positiveId(parsed))return parsed;
  }
 }
 return null;
}

export async function lookupPrAuthorIdsGraphQL(github,prNumbers,{batchSize=50}={}){
 const result=new Map();
 if(!github||typeof github.graphql!=='function'||!github.token)return result;
 const [owner,name]=github.repository.split('/');
 const unique=[...new Set(prNumbers.filter(positiveId))];

 async function lookupBatch(batch){
  if(!batch.length)return;
  const fields=batch.map(n=>`pr_${n}: pullRequest(number: ${n}) { author { ... on User { databaseId } ... on Bot { databaseId } ... on Organization { databaseId } ... on Mannequin { databaseId } } }`).join('\n    ');
  const query=`query($owner:String!,$name:String!){\n  repository(owner:$owner,name:$name){\n    ${fields}\n  }\n}`;
  try{
   const data=await github.graphql(query,{owner,name});
   const repoNode=data?.repository||{};
   for(const n of batch){
    const id=repoNode[`pr_${n}`]?.author?.databaseId;
    if(positiveId(id))result.set(n,id);
   }
  }catch(err){
   if(err?.code==='GITHUB_RATE_LIMIT')throw err;
   if(batch.length>1){
    const mid=Math.ceil(batch.length/2);
    await lookupBatch(batch.slice(0,mid));
    await lookupBatch(batch.slice(mid));
    return;
   }
   const n=batch[0];
   if(typeof github.request==='function'){
    try{
     const pr=await github.request(`/pulls/${n}`);
     const id=pr?.user?.id;
     if(positiveId(id))result.set(n,id);
    }catch(restErr){
     if(restErr?.code==='GITHUB_RATE_LIMIT')throw restErr;
     // Deleted / 404 PR — skip gracefully without aborting backfill.
    }
   }
  }
 }

 for(let i=0;i<unique.length;i+=batchSize){
  await lookupBatch(unique.slice(i,i+batchSize));
 }
 return result;
}

export async function backfillCapIndexEntries({entries,readReport,lookupPrAuthors}){
 const updated=entries.map(entry=>({...entry}));
 const stats={
  totalEntries:updated.length,
  missingAuthorIdInitial:0,
  authorIdFromReport:0,
  authorIdFromPrLookup:0,
  authorIdStillMissing:0,
  missingFailureKindInitial:0,
  failureKindBackfilled:0,
  failureKindByKind:{},
  failureKindStillMissing:0,
  reportsRead:0,
  reportsMissing:0,
  entriesModified:0,
 };

 const reportCache=new Map();
 async function loadReport(entry){
  const reportFile=entry.report||`reports/${entry.id}.json`;
  if(reportCache.has(reportFile))return reportCache.get(reportFile);
  let report=null;
  try{
   report=await readReport(reportFile);
  }catch{
   report=null;
  }
  if(report)stats.reportsRead++;
  else stats.reportsMissing++;
  reportCache.set(reportFile,report);
  return report;
 }

 const needsPrLookup=[];
 const modifiedIndices=new Set();

 for(let i=0;i<updated.length;i++){
  const entry=updated[i];
  const needsAuthor=!positiveId(entry.githubAuthorId);
  const needsFailureKind=FAILURE_STATUSES.has(entry.status)&&!entry.failureKind;
  if(needsAuthor)stats.missingAuthorIdInitial++;
  if(needsFailureKind)stats.missingFailureKindInitial++;
  if(!needsAuthor&&!needsFailureKind)continue;

  const report=await loadReport(entry);
  if(needsAuthor){
   const fromReport=extractAuthorIdFromReport(report);
   if(positiveId(fromReport)){
    entry.githubAuthorId=fromReport;
    stats.authorIdFromReport++;
    modifiedIndices.add(i);
   }else if(positiveId(entry.pr)){
    needsPrLookup.push({index:i,pr:entry.pr});
   }else{
    stats.authorIdStillMissing++;
   }
  }
  if(needsFailureKind){
   const kind=report?classifyIntakeFailure(report):null;
   if(kind){
    entry.failureKind=kind;
    stats.failureKindBackfilled++;
    stats.failureKindByKind[kind]=(stats.failureKindByKind[kind]||0)+1;
    modifiedIndices.add(i);
   }else{
    stats.failureKindStillMissing++;
   }
  }
 }

 if(needsPrLookup.length&&typeof lookupPrAuthors==='function'){
  const prMap=await lookupPrAuthors(needsPrLookup.map(item=>item.pr));
  for(const {index,pr} of needsPrLookup){
   const authorId=prMap?.get?.(pr)??null;
   if(positiveId(authorId)){
    updated[index].githubAuthorId=authorId;
    stats.authorIdFromPrLookup++;
    modifiedIndices.add(index);
   }else{
    stats.authorIdStillMissing++;
   }
  }
 }else{
  stats.authorIdStillMissing+=needsPrLookup.length;
 }

 stats.entriesModified=modifiedIndices.size;
 return {entries:updated,stats};
}

function writeAtomic(target,bytes){
 const dir=path.dirname(target);
 const tmp=path.join(dir,`.${path.basename(target)}.${randomBytes(6).toString('hex')}.tmp`);
 fs.writeFileSync(tmp,bytes);
 fs.renameSync(tmp,target);
}

export function mergeBackfillIntoLatest(latestEntries,backfilledEntries){
 const byId=new Map();
 for(const entry of backfilledEntries){
  if(entry?.id)byId.set(entry.id,entry);
 }
 let modified=0;
 const entries=latestEntries.map(entry=>{
  const patch=entry?.id?byId.get(entry.id):null;
  if(!patch)return entry;
  let next=entry;
  if(!positiveId(entry.githubAuthorId)&&positiveId(patch.githubAuthorId)){
   next={...next,githubAuthorId:patch.githubAuthorId};
  }
  if(FAILURE_STATUSES.has(entry.status)&&!entry.failureKind&&patch.failureKind){
   next={...next,failureKind:patch.failureKind};
  }
  if(next!==entry)modified++;
  return next;
 });
 return {entries,modified};
}

export async function writeBackfilledIndexWithCas({
 github,
 initialIndex,
 initialSha,
 backfilledEntries,
 entriesModified,
 readIndex=()=>readEvidenceFile(github,'index.json'),
 maxRetries=MAX_CAS_RETRIES,
}){
 let currentIndex=initialIndex;
 let currentSha=initialSha;
 let currentModified=entriesModified;
 for(let attempt=0;attempt<=maxRetries;attempt++){
  if(currentModified<=0)return {wrote:false,attempts:attempt+1,entriesModified:0};
  const bytes=serializeEvidenceFile('index.json',currentIndex);
  try{
   await github.request('/contents/index.json',{
    method:'PUT',
    body:{
     branch:'evidence',
     message:`Backfill intake-cap index fields (${currentModified} entries)`,
     content:bytes.toString('base64'),
     ...(currentSha?{sha:currentSha}:{}),
    },
   });
   return {wrote:true,attempts:attempt+1,entriesModified:currentModified};
  }catch(err){
   if(!isCasConflict(err)||attempt>=maxRetries)throw err;
   const latest=await readIndex();
   if(!latest||!Array.isArray(latest.data?.entries)){
    throw Error('Malformed evidence/index.json on CAS retry: missing entries array');
   }
   const merged=mergeBackfillIntoLatest(latest.data.entries,backfilledEntries);
   currentIndex={...latest.data,entries:merged.entries};
   currentSha=latest.sha??null;
   currentModified=merged.modified;
  }
 }
 return {wrote:false,attempts:maxRetries+1,entriesModified:0};
}

export async function main(argv=process.argv.slice(2),env=process.env){
 const opts=parseArgs(argv);
 const token=resolveGitHubToken(env);
 const github=opts.repo?new GitHub({repository:opts.repo,token:token||undefined}):null;

 let indexData,indexSha=null;
 let readReport;
 if(opts.evidenceDir){
  const indexPath=path.join(opts.evidenceDir,'index.json');
  indexData=JSON.parse(fs.readFileSync(indexPath,'utf8'));
  readReport=async file=>{
   const full=path.join(opts.evidenceDir,file);
   if(!fs.existsSync(full))return null;
   return JSON.parse(fs.readFileSync(full,'utf8'));
  };
 }else{
  const found=await readEvidenceFile(github,'index.json');
  if(!found)throw Error(`No evidence/index.json found on ${opts.repo}`);
  indexData=found.data;
  indexSha=found.sha;
  readReport=async file=>(await readEvidenceFile(github,file))?.data??null;
 }

 if(!Array.isArray(indexData?.entries))throw Error('Malformed evidence/index.json: missing entries array');

 const lookupPrAuthors=opts.lookupPrs&&github?.token
  ?prNumbers=>lookupPrAuthorIdsGraphQL(github,prNumbers)
  :null;

 const {entries,stats}=await backfillCapIndexEntries({
  entries:indexData.entries,
  readReport,
  lookupPrAuthors,
 });

 const updatedIndex={...indexData,entries};
 let wrote=false;
 if(opts.run&&stats.entriesModified>0){
  if(opts.evidenceDir){
   const bytes=serializeEvidenceFile('index.json',updatedIndex);
   writeAtomic(path.join(opts.evidenceDir,'index.json'),bytes);
   wrote=true;
  }else{
   const casResult=await writeBackfilledIndexWithCas({
    github,
    initialIndex:updatedIndex,
    initialSha:indexSha,
    backfilledEntries:entries,
    entriesModified:stats.entriesModified,
   });
   wrote=casResult.wrote;
  }
 }

 const output={
  mode:opts.run?'run':'dry-run',
  repo:opts.repo,
  evidenceDir:opts.evidenceDir,
  wrote,
  stats,
 };
 if(opts.json){
  console.log(JSON.stringify(output,null,2));
 }else{
  console.log(`Backfill cap index (${output.mode}) — ${opts.repo||opts.evidenceDir}`);
  console.log(`  Total entries: ${stats.totalEntries}`);
  console.log(`  Missing githubAuthorId: ${stats.missingAuthorIdInitial} (from reports: ${stats.authorIdFromReport}, from PR GraphQL: ${stats.authorIdFromPrLookup}, still missing: ${stats.authorIdStillMissing})`);
  console.log(`  Missing failureKind: ${stats.missingFailureKindInitial} (backfilled: ${stats.failureKindBackfilled}, still missing: ${stats.failureKindStillMissing})`);
  if(Object.keys(stats.failureKindByKind).length){
   console.log(`  failureKind breakdown: ${JSON.stringify(stats.failureKindByKind)}`);
  }
  console.log(`  Entries modified: ${stats.entriesModified}${wrote?' (written)':' (dry-run, not written)'}`);
 }
 return output;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main().catch(error=>{
  console.error(error?.message||error);
  process.exitCode=1;
 });
}
