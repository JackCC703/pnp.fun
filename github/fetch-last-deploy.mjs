// Before a push is built, read the data files of the site as it was last deployed, so the build
// can republish them and make no ledger read. The CDN in front of the site may serve a copy from
// before the last deploy for up to ten minutes, and it caches each file on its own; meanwhile
// GitHub Pages unpacks a single deploy's files over several seconds, giving them slightly different
// Last-Modified timestamps. The files are therefore kept when every file's modification time is
// at or after the newest deploy's publish step (within a tight per-deploy window) and problem.json
// matches that deploy's commit when known. In any other case nothing is written, and the build
// reads the ledgers as it does on a schedule.
//
// This reads public pages and the run list. It never downloads an artifact of another run.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {GitHub} from '../src/github.mjs';
import {otherTrackContracts} from '../public/open/problem-directory.mjs';

const SITE='https://pnp.fun';
const WORKFLOW='pages.yml';
const PUBLISH_STEP='Publish pnp.fun';
const FILE_LIMIT=8*1024*1024;
const MAX_DEPLOY_SKEW_MS=5*60*1000;
const RUNS_PER_PAGE=10, MAX_RUN_PAGES=3;

export const publishedNames=(trackIds=Object.keys(otherTrackContracts))=>[
 'problem.json','ledger-snapshot.json','github-accounts-snapshot.json','federation-snapshot.json',
 'contribution-archive.json','ethereum-pq/activity.json','ethereum-pq/progress.json',
 ...trackIds.map(id=>'tracks/'+id+'/federation.json'),
];

// When the newest deploy began publishing. Deploys run one at a time, so a file modified at or
// after this moment was put there by that deploy.
async function lastPublish({github,runId}){
 const route=`/actions/workflows/${WORKFLOW}/runs?branch=main&status=completed&per_page=${RUNS_PER_PAGE}`;
 const seen=new Set();
 let latest=null;
 // Failed or cancelled runs can fill the newest page. A workflow can also
 // fail after publishing, so keep checking the step itself on each page.
 for(let number=1;number<=MAX_RUN_PAGES;number++){
  const page=await github.request(route+(number===1?'':'&page='+number),{maxResponseBytes:4*1024*1024});
  const runs=Array.isArray(page?.workflow_runs)?page.workflow_runs:[];
  for(const run of runs.slice(0,RUNS_PER_PAGE)){
   if(!Number.isSafeInteger(run?.id)||String(run.id)===String(runId)||run.head_branch!=='main'||seen.has(run.id))continue;
   seen.add(run.id);
   const jobs=await github.request(`/actions/runs/${run.id}/jobs?per_page=30`,{maxResponseBytes:4*1024*1024});
   for(const job of Array.isArray(jobs?.jobs)?jobs.jobs:[])for(const step of Array.isArray(job.steps)?job.steps:[]){
    const started=Date.parse(step.started_at);
    if(step.name===PUBLISH_STEP&&step.conclusion==='success'&&Number.isFinite(started)&&(latest===null||started>latest.started))
     latest={started,headSha:typeof run.head_sha==='string'&&/^[a-f0-9]{40}$/.test(run.head_sha)?run.head_sha:null};
   }
  }
  if(latest||runs.length<RUNS_PER_PAGE)break;
 }
 return latest;
}

export async function lastPublishStarted({github,runId}){
 return (await lastPublish({github,runId}))?.started??null;
}

export async function fetchLastDeploy({destination,github,runId,request=fetch,names=publishedNames()}){
 const latest=await lastPublish({github,runId});
 if(latest===null)return {kept:false,reason:'no earlier deploy is on record'};
 const files=[];let minModified,maxModified;
 for(const name of names){
  const response=await request(SITE+'/'+name,{redirect:'error',signal:AbortSignal.timeout(20000)});
  if(response.status===404)continue; // The build decides whether it can do without this file.
  if(!response.ok)return {kept:false,reason:name+' returned HTTP '+response.status};
  const stamp=Date.parse(response.headers.get('last-modified')??'');
  if(!Number.isFinite(stamp))return {kept:false,reason:name+' carries no modification time'};
  minModified=minModified===undefined?stamp:Math.min(minModified,stamp);
  maxModified=maxModified===undefined?stamp:Math.max(maxModified,stamp);
  if(maxModified-minModified>MAX_DEPLOY_SKEW_MS)return {kept:false,reason:'the CDN served files from two different deploys'};
  const body=Buffer.from(await response.arrayBuffer());
  if(body.length>FILE_LIMIT)return {kept:false,reason:name+' is larger than expected'};
  if(name==='problem.json'){
   let site;
   try{site=JSON.parse(body.toString('utf8'));}
   catch{return {kept:false,reason:'problem.json is not JSON'};}
   if(latest.headSha&&typeof site?.presentation?.commit==='string'&&site.presentation.commit!==latest.headSha)
    return {kept:false,reason:'the CDN served problem.json from a different commit'};
  }
  files.push([name,body]);
 }
 if(minModified===undefined)return {kept:false,reason:'the site publishes no data files'};
 if(minModified<latest.started)return {kept:false,reason:'the CDN still serves the deploy before the last one'};
 for(const [name,body] of files){
  const file=path.join(destination,name);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,body);
 }
 return {kept:true,files:files.length,deployedAt:new Date(maxModified).toISOString()};
}

export async function run(environment=process.env,[destination]=process.argv.slice(2)){
 if(!destination)throw Error('Usage: fetch-last-deploy.mjs DIRECTORY');
 if(fs.existsSync(destination))throw Error('The directory for the last deploy must not exist yet');
 let result;
 try{
  const github=new GitHub({repository:environment.GITHUB_REPOSITORY,token:environment.GITHUB_TOKEN});
  result=await fetchLastDeploy({destination,github,runId:environment.GITHUB_RUN_ID});
 }catch(error){
  // A failed lookup is never a failed deploy: the build falls back to reading the ledgers.
  const token=environment.GITHUB_TOKEN,message=String(error.message);
  result={kept:false,reason:token?message.split(token).join('[redacted]'):message};
 }
 if(!result.kept)console.log((environment.GITHUB_ACTIONS?'::notice::':'')+'The last deploy’s data was not fetched: '+result.reason+'.');
 console.log(JSON.stringify(result));
 return result;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await run();
