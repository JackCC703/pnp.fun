// Signed pre-verification cache. A parallel, credential-scoped job runs the
// pinned verifier ahead of the serialized research executor and uploads one
// small `open-preverify-<id>` artifact. The artifact is a hint only: the worker
// accepts it solely when the enrolled verifier key signed the exact outcome for
// this exact claim, comment and author. Any miss or doubt fails open to the
// normal verifierRun path; this module never throws to its callers.
import zlib from 'node:zlib';
import {recoverMessageAddress} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {canonical,digest} from '../src/security.mjs';
import {acceptedOpenProtocolCommits} from '../src/open-research.mjs';
import {verifyOpenAttestation} from './open-verify.mjs';

export const PREVERIFY_REJECTION_DOMAIN='Open Mathematics open research preverify rejection v1\n';
export const PREVERIFY_FILE='preverify.json';
export const MAX_PREVERIFY_BYTES=524288;
export const preverifyArtifactName=id=>`open-preverify-${id}`;
// The triggers that run the sweep: the schedule, and the end of a worker run (GitHub
// starts scheduled runs on these repositories only a few times a day).
export const PREVERIFY_SWEEP_EVENTS=Object.freeze(['schedule','workflow_run']);
// A sweep names no claim in its run title, so it leaves this marker for the claim it took.
export const preverifyStartedName=id=>`open-preverify-started-${id}`;

const REJECTION_FIELDS=['version','id','claim_digest','worker_commit','repository','contract','pr','head',
 'comment_id','comment_created_at','github_author_id','code','error'];
const sameAddress=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.toLowerCase()===b.toLowerCase();
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

/**
 * Extract one bounded file from a ZIP archive using the central directory, so
 * streaming writers (actions/upload-artifact v4) that set general-purpose bit 3
 * and zero the local-header sizes are read correctly. Methods 0 and 8 only.
 */
export function extractSingleJsonFromZip(buffer,name=PREVERIFY_FILE,{maxBytes=MAX_PREVERIFY_BYTES}={}){
 const buf=Buffer.isBuffer(buffer)?buffer:Buffer.from(buffer);
 if(buf.length<22)throw Error('ZIP archive too short');
 let eocd=-1;
 for(let i=buf.length-22;i>=Math.max(0,buf.length-22-65535);i--){
  if(buf.readUInt32LE(i)===0x06054b50){eocd=i;break;}
 }
 if(eocd<0)throw Error('ZIP end of central directory not found');
 const entries=buf.readUInt16LE(eocd+10),cdSize=buf.readUInt32LE(eocd+12),cdOffset=buf.readUInt32LE(eocd+16);
 if(cdOffset===0xffffffff||entries===0xffff)throw Error('ZIP64 archives are not supported');
 if(cdOffset+cdSize>eocd)throw Error('ZIP central directory out of bounds');
 let p=cdOffset;
 for(let n=0;n<entries;n++){
  if(p+46>eocd||buf.readUInt32LE(p)!==0x02014b50)throw Error('Malformed ZIP central directory');
  const flags=buf.readUInt16LE(p+8),method=buf.readUInt16LE(p+10),crc=buf.readUInt32LE(p+16);
  const compressed=buf.readUInt32LE(p+20),size=buf.readUInt32LE(p+24);
  const nameLength=buf.readUInt16LE(p+28),extraLength=buf.readUInt16LE(p+30),commentLength=buf.readUInt16LE(p+32);
  const local=buf.readUInt32LE(p+42);
  const entryName=buf.subarray(p+46,p+46+nameLength).toString('utf8');
  p+=46+nameLength+extraLength+commentLength;
  if(entryName!==name)continue;
  if(flags&1)throw Error('Encrypted ZIP entries are not supported');
  if(size>maxBytes||compressed>maxBytes)throw Error('ZIP entry exceeds the size limit');
  if(local+30>buf.length||buf.readUInt32LE(local)!==0x04034b50)throw Error('Malformed ZIP local header');
  const start=local+30+buf.readUInt16LE(local+26)+buf.readUInt16LE(local+28);
  if(start+compressed>buf.length)throw Error('ZIP entry data out of bounds');
  const raw=buf.subarray(start,start+compressed);
  let data;
  if(method===0)data=Buffer.from(raw);
  else if(method===8)data=zlib.inflateRawSync(raw,{maxOutputLength:maxBytes});
  else throw Error('Unsupported ZIP compression method '+method);
  if(data.length!==size)throw Error('ZIP entry size mismatch');
  if(typeof zlib.crc32==='function'&&(zlib.crc32(data)>>>0)!==crc)throw Error('ZIP entry CRC mismatch');
  return JSON.parse(data.toString('utf8'));
 }
 throw Error(`ZIP entry ${name} not found`);
}

function rejectionPayload({problem,candidate,authorId,code,error}){
 const d=problem.deployment,claim=candidate.claim;
 return {version:1,id:candidate.id,claim_digest:digest(claim),worker_commit:claim.protocol_commit,
  repository:d.repository,contract:d.contract,pr:claim.pr,head:claim.head,comment_id:candidate.commentId,
  comment_created_at:candidate.createdAt,github_author_id:authorId,code:code||null,error:String(error).slice(0,3000)};
}

/** Sign a deterministic verifier rejection with the enrolled verifier key. */
export async function signPreverifyRejection({verifierKey,problem,candidate,authorId,code,error}){
 const account=privateKeyToAccount(verifierKey);
 if(!sameAddress(account.address,problem.deployment.verifier))throw Error('Wrong enrolled verifier');
 const rejection=rejectionPayload({problem,candidate,authorId,code,error});
 return {rejection,verifier:account.address,
  signature:await account.signMessage({message:PREVERIFY_REJECTION_DOMAIN+canonical(rejection)})};
}

/**
 * Returns {ok:true,attestation}, {ok:false,code,error} or null. A null result
 * (or a throw from the attestation check) means "not usable": run the verifier.
 */
export async function verifyPreverifyEnvelope(envelope,{problem,candidate,authorId}){
 if(!object(envelope)||envelope.version!==1||envelope.id!==candidate.id)return null;
 if(envelope.ok===true){
  await verifyOpenAttestation(envelope.attestation,{problem,claim:candidate.claim,authorId,
   commentId:candidate.commentId,createdAt:candidate.createdAt});
  return {ok:true,attestation:envelope.attestation};
 }
 if(envelope.ok!==false)return null;
 const r=envelope.rejection;
 if(!object(r)||Object.keys(r).length!==REJECTION_FIELDS.length||!REJECTION_FIELDS.every(k=>Object.hasOwn(r,k)))return null;
 if(typeof envelope.signature!=='string'||!/^0x[0-9a-fA-F]{130}$/.test(envelope.signature))return null;
 const signer=await recoverMessageAddress({message:PREVERIFY_REJECTION_DOMAIN+canonical(r),signature:envelope.signature});
 if(!sameAddress(signer,problem.deployment.verifier))return null;
 const expected=rejectionPayload({problem,candidate,authorId,code:r.code,error:r.error});
 if(canonical(r)!==canonical(expected))return null;
 if(!acceptedOpenProtocolCommits(problem).includes(r.worker_commit)||r.worker_commit!==candidate.claim.protocol_commit)return null;
 if(!(r.code===null||typeof r.code==='string')||typeof r.error!=='string'||!r.error)return null;
 return {ok:false,code:r.code||undefined,error:r.error};
}

const REDIRECTS=new Set([301,302,303,307,308]);

async function downloadArtifactZip({repository,artifactId,token,fetchImpl}){
 const url=`https://api.github.com/repos/${repository}/actions/artifacts/${artifactId}/zip`;
 let response=await fetchImpl(url,{redirect:'manual',headers:{Accept:'application/vnd.github+json',
  'X-GitHub-Api-Version':'2022-11-28',...(token?{Authorization:`Bearer ${token}`}:{})},signal:AbortSignal.timeout(30000)});
 if(REDIRECTS.has(response.status)){
  const location=response.headers?.get?.('location');
  if(!location)return null;
  // Signed blob-storage URLs reject (and must never receive) the GitHub token.
  response=await fetchImpl(location,{redirect:'follow',signal:AbortSignal.timeout(30000)});
 }
 if(response.status!==200)return null;
 const declared=Number(response.headers?.get?.('content-length'));
 if(Number.isFinite(declared)&&declared>MAX_PREVERIFY_BYTES)return null;
 const bytes=Buffer.from(await response.arrayBuffer());
 return bytes.length>MAX_PREVERIFY_BYTES?null:bytes;
}

/** List live preverify artifacts for one contribution, newest first. Never throws. */
export async function listPreverifyArtifacts({github,id}){
 try{
  const listed=await github.request(`/actions/artifacts?name=${encodeURIComponent(preverifyArtifactName(id))}&per_page=5`);
  if(!Array.isArray(listed?.artifacts))return [];
  return listed.artifacts.filter(a=>a&&a.name===preverifyArtifactName(id)&&a.expired!==true&&
   Number.isSafeInteger(a.id)&&a.id>0&&Number.isSafeInteger(a.size_in_bytes)&&a.size_in_bytes>0&&a.size_in_bytes<=MAX_PREVERIFY_BYTES)
   .sort((a,b)=>Date.parse(b.created_at||0)-Date.parse(a.created_at||0)||b.id-a.id);
 }catch{return [];}
}

const SWEEP_RETRY_COOLDOWN_MS=5*60_000;
// Retry only in the first six hours of a one-day marker. If the first marker later
// expires while the second is still live, the second is too old to permit a third run.
const SWEEP_RETRY_MAX_AGE_MS=6*60*60_000;
const freshSweepMarker=(created,now)=>Number.isFinite(created)&&
 now-created>=SWEEP_RETRY_COOLDOWN_MS&&now-created<=SWEEP_RETRY_MAX_AGE_MS;

/**
 * What the repository's artifact list says about pre-verification: `verified` holds the
 * contribution ids with a live result, `attempted` the ids a sweep already took (its
 * marker lives one day), and `retryable` the ids with one apparently fresh marker.
 * One request per 100 artifacts instead of one per queued claim.
 * Only a first filter for the sweep, which confirms its pick by name. Null when unreadable.
 */
export async function listPreverifyArtifactState({github,maxPages=30,now=Date.now()}){
 const verified=new Set(),attempted=new Set(),prefix=preverifyArtifactName(''),started=preverifyStartedName('');
 const markers=new Map();
 try{
  for(let page=1;page<=maxPages;page++){
   const listed=await github.request(`/actions/artifacts?per_page=100&page=${page}`);
   if(!Array.isArray(listed?.artifacts))return null;
   for(const a of listed.artifacts){
    if(!a||typeof a.name!=='string'||a.expired===true||!a.name.startsWith(prefix))continue;
    if(!a.name.startsWith(started)){
     verified.add(a.name.slice(prefix.length));
     continue;
    }
    const id=a.name.slice(started.length),created=Date.parse(a.created_at),seen=markers.get(id);
    attempted.add(id);
    if(!Number.isSafeInteger(a.id)||a.id<=0||!freshSweepMarker(created,now)||
     (seen!==undefined&&(seen?.id!==a.id||seen.created!==created)))markers.set(id,null);
    else markers.set(id,{id:a.id,created});
   }
   if(listed.artifacts.length<100)break;
  }
  const retryable=new Set([...markers].filter(([,marker])=>marker).map(([id])=>id));
  return {verified,attempted,retryable};
 }catch{return null;}
}
export const listPreverifiedIds=async options=>(await listPreverifyArtifactState(options))?.verified??null;

/** A single fresh marker from a trusted sweep that conclusively failed. No artifact body is read. */
export async function failedPreverifySweep({github,id,branch,now=Date.now()}){
 if(!github?.repository||!branch)return false;
 try{
  const name=preverifyStartedName(id);
  const listed=await github.request(`/actions/artifacts?name=${encodeURIComponent(name)}&per_page=5`);
  if(!Array.isArray(listed?.artifacts)||listed.total_count!==listed.artifacts.length||listed.artifacts.length>=5)return false;
  const markers=new Map();
  for(const marker of listed.artifacts){
   if(marker?.name!==name||typeof marker.expired!=='boolean'||!Number.isSafeInteger(marker.id)||marker.id<=0)return false;
   if(marker.expired)continue;
   const runId=marker.workflow_run?.id,created=Date.parse(marker.created_at);
   if(!Number.isSafeInteger(runId)||runId<=0||!Number.isFinite(created))return false;
   const prior=markers.get(marker.id);
   if(prior&&(prior.runId!==runId||prior.created!==created))return false;
   markers.set(marker.id,{runId,created});
  }
  if(markers.size!==1)return false;
  const [{runId,created}]=markers.values();
  if(!freshSweepMarker(created,now))return false;
  const run=await github.request(`/actions/runs/${runId}`);
  const runCreated=Date.parse(run?.created_at),completed=Date.parse(run?.updated_at);
  if(!(run?.id===runId&&run.repository?.full_name===github.repository&&
   run.head_repository?.full_name===github.repository&&run.head_branch===branch&&
   run.path===`.github/workflows/${PREVERIFY_WORKFLOW_FILE}`&&PREVERIFY_SWEEP_EVENTS.includes(run.event)&&
   run.status==='completed'&&['failure','timed_out'].includes(run.conclusion)&&
   runCreated<=created&&created<=completed&&now-completed>=SWEEP_RETRY_COOLDOWN_MS))return false;
  const resultName=preverifyArtifactName(id);
  const results=await github.request(`/actions/artifacts?name=${encodeURIComponent(resultName)}&per_page=5`);
  return Array.isArray(results?.artifacts)&&results.total_count===results.artifacts.length&&
   results.artifacts.length<5&&results.artifacts.every(artifact=>artifact?.name===resultName&&artifact.expired===true);
 }catch{return false;}
}

export async function fetchVerifiedPreverifyArtifact({github,problem,candidate,authorId,token=process.env.GITHUB_TOKEN,fetchImpl=globalThis.fetch}){
 try{
  if(!candidate?.id||!candidate.claim||typeof fetchImpl!=='function')return null;
  for(const art of await listPreverifyArtifacts({github,id:candidate.id})){
   try{
    const zip=await downloadArtifactZip({repository:problem.deployment.repository,artifactId:art.id,token,fetchImpl});
    if(!zip)continue;
    const result=await verifyPreverifyEnvelope(extractSingleJsonFromZip(zip,PREVERIFY_FILE),{problem,candidate,authorId});
    if(result)return result;
   }catch{/* try the next artifact, then fail open */}
  }
 }catch{}
 return null;
}

export const PREVERIFY_WORKFLOW_FILE='preverify.yml';
// Run names the pre-verification workflow renders: one per pull request for comment
// triggers, one per claim comment for a manual dispatch.
export const preverifyRunName=({pr,commentId})=>pr?`Open research pre-verification PR ${pr}`:`Open research pre-verification comment ${commentId}`;
// A run older than this no longer holds its claim or the claims signed after it.
export const PREVERIFY_RUN_MAX_AGE_MS=40*60_000;
// A run that has waited this long for a runner holds nothing either: when runners are
// scarce the worker goes back to building under the lock instead of waiting on a queue.
// Only `queued` means that. A run behind its pull request's concurrency group is `pending`,
// and becomes `queued` with an old creation time, so the wait counts from its last update.
export const PREVERIFY_QUEUED_MAX_AGE_MS=5*60_000;
const PREVERIFY_RUN_NAME=/^Open research pre-verification (PR|comment) ([1-9][0-9]{0,15})$/;

/**
 * Pre-verification runs that are queued or running, from the newest runs of the
 * workflow. Advisory only: it decides whether the worker waits for a result that is
 * on its way, never whether a result is accepted. A comment-triggered run counts for
 * the account that posted the comment, because anyone can comment on a pull request.
 * A run older than `maxAgeMs` is ignored, so a stuck run stops holding claims, and so
 * is a `queued` run that has waited for a runner longer than `queuedMaxAgeMs`.
 * Never throws; `ok:false` means the list could not be read.
 */
export async function listPreverifyInFlight({github,now=Date.now,maxAgeMs=PREVERIFY_RUN_MAX_AGE_MS,queuedMaxAgeMs=PREVERIFY_QUEUED_MAX_AGE_MS}){
 const prs=new Map(),comments=new Set(),sweeps=new Set();
 try{
  const listed=await github.request(`/actions/workflows/${PREVERIFY_WORKFLOW_FILE}/runs?per_page=100`);
  if(!Array.isArray(listed?.workflow_runs))return {prs,comments,sweeps,ok:false};
  for(const run of listed.workflow_runs){
   if(!run||typeof run.status!=='string'||run.status==='completed'||typeof run.display_title!=='string')continue;
   // Only a sweep that is running can have uploaded its marker. A sweep tick may wait a
   // long time behind the previous one, so its age counts from the marker, not from here.
   if(PREVERIFY_SWEEP_EVENTS.includes(run.event)){if(run.status==='in_progress'&&Number.isSafeInteger(run.id)&&run.id>0)sweeps.add(run.id);continue;}
   const created=Date.parse(run.created_at);
   if(!Number.isFinite(created))continue;
   if(now()-created>maxAgeMs)continue;
   if(run.status==='queued'){
    const updated=Date.parse(run.updated_at);
    if(now()-(Number.isFinite(updated)&&updated>created?updated:created)>queuedMaxAgeMs)continue;
   }
   const match=run.display_title.match(PREVERIFY_RUN_NAME);
   if(!match)continue;
   const number=Number(match[2]);
   if(!Number.isSafeInteger(number))continue;
   if(match[1]==='comment'){if(run.event==='workflow_dispatch')comments.add(number);continue;}
   if(run.event!=='issue_comment'||!Number.isSafeInteger(run.actor?.id)||run.actor.id<=0)continue;
   if(!prs.has(number))prs.set(number,new Set());
   prs.get(number).add(run.actor.id);
  }
  return {prs,comments,sweeps,ok:true};
 }catch{return {prs:new Map(),comments:new Set(),sweeps:new Set(),ok:false};}
}

/**
 * The contribution ids the running sweeps in `runs` took: one request per run, read
 * from that run's own artifacts. A marker older than `maxAgeMs` holds nothing, so a
 * stuck sweep stops holding its claim. Never throws; a run that cannot be read adds
 * nothing, so the worker builds as before.
 */
export async function sweepMarkers({github,runs,now=Date.now,maxAgeMs=PREVERIFY_RUN_MAX_AGE_MS}){
 const ids=new Set(),started=preverifyStartedName('');
 for(const run of runs??[]){
  try{
   const listed=await github.request(`/actions/runs/${run}/artifacts?per_page=100`);
   for(const a of Array.isArray(listed?.artifacts)?listed.artifacts:[]){
    if(!a||typeof a.name!=='string'||a.expired===true||!a.name.startsWith(started))continue;
    const created=Date.parse(a.created_at);
    if(Number.isFinite(created)&&now()-created<=maxAgeMs)ids.add(a.name.slice(started.length));
   }
  }catch{}
 }
 return ids;
}

/**
 * candidate -> true while a pre-verification run for it is queued or running, false
 * when none is, null when that could not be read. Claim and wake comments must come
 * from the pull request's author, so only that author's runs count. A scheduled sweep
 * counts for the claim whose marker it uploaded. The run list is read at most once per
 * `ttlMs`, and so are the markers of the sweeps that are running; a pull request's
 * author is read once.
 */
export function preverifyPendingReader({github,ttlMs=25_000,now=Date.now,list=listPreverifyInFlight,markers=sweepMarkers}){
 let readAt=-Infinity,inFlight=null,taken=null;
 const authors=new Map();
 return async function preverifyPending(candidate){
  try{
   const pr=candidate?.claim?.pr;
   if(!Number.isSafeInteger(pr)||pr<=0)return false;
   if(now()-readAt>=ttlMs){inFlight=await list({github});readAt=now();taken=null;}
   if(inFlight?.ok!==true)return null;
   if(inFlight.comments.has(Number(candidate.commentId)))return true;
   const actors=inFlight.prs.get(pr);
   if(actors?.size){
    if(!authors.has(pr)){
     const author=(await github.pr(pr))?.user?.id;
     if(!Number.isSafeInteger(author))return null;
     authors.set(pr,author);
    }
    if(actors.has(authors.get(pr)))return true;
   }
   // A scheduled sweep is read only while one is running, so a quiet track pays nothing.
   if(!inFlight.sweeps?.size)return false;
   taken??=await markers({github,runs:inFlight.sweeps,now});
   return taken.has(candidate.id);
  }catch{return null;}
 };
}

/**
 * Cheap check between polls of a held claim: true while it should stay held (its run
 * is still going and no result is uploaded, or that could not be read), false when
 * it has to be judged again. One artifact listing at most.
 */
export function preverifyHoldProbe({github,pending,listArtifacts=listPreverifyArtifacts}){
 return async function stillHeld(candidate){
  const running=await pending(candidate);
  if(running===null)return true;
  if(running!==true)return false;
  return !(await listArtifacts({github,id:candidate.id})).length;
 };
}
