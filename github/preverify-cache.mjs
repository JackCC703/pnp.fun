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
import {acceptedOpenClaimPin} from '../src/open-research.mjs';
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
 if(r.worker_commit!==candidate.claim.protocol_commit||!acceptedOpenClaimPin(problem,candidate.claim,
  {commentId:candidate.commentId,createdAt:candidate.createdAt,authorId}))return null;
 if(!(r.code===null||typeof r.code==='string')||typeof r.error!=='string'||!r.error)return null;
 return {ok:false,code:r.code||undefined,error:r.error};
}

// Only an authenticated isolated proof rejection is independent of queued
// claims. Dependency-audit holds and other diagnostics need normal processing.
export const isolatedProofRejection=result=>result?.ok===false&&!result.code&&
 /^Proof verifier rejected: Isolated verifier rejected:/.test(result.error);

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
export async function listPreverifyArtifacts({github,id,unavailable=[]}){
 try{
  const listed=await github.request(`/actions/artifacts?name=${encodeURIComponent(preverifyArtifactName(id))}&per_page=5`);
  if(!Array.isArray(listed?.artifacts))return unavailable;
  return listed.artifacts.filter(a=>a&&a.name===preverifyArtifactName(id)&&a.expired!==true&&
   Number.isSafeInteger(a.id)&&a.id>0&&Number.isSafeInteger(a.size_in_bytes)&&a.size_in_bytes>0&&a.size_in_bytes<=MAX_PREVERIFY_BYTES)
   .sort((a,b)=>Date.parse(b.created_at||0)-Date.parse(a.created_at||0)||b.id-a.id);
 }catch{return unavailable;}
}

// GitHub timestamps are absolute. Reject calendar rollovers and Date.parse's
// non-ISO shortcuts so an invalid repository variable cannot change admission.
export function intakeSince(problem,env=process.env){
 const value=env.OPEN_INTAKE_SINCE?.trim();
 if(![6,7].includes(problem?.policy?.version)||!value)return null;
 const parts=/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.(\d+))?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(value);
 const time=Date.parse(value);
 if(!parts||!Number.isFinite(time)||new Date(parts[1]).toISOString().slice(0,10)!==parts[1])return null;
 // The listing has millisecond precision at most. Preserve strict ordering
 // when the configured instant falls between two milliseconds.
 return time+Number(/[1-9]/.test(parts[2]?.slice(3)??''));
}
const beforeIntake=(artifact,since)=>since!==null&&!(Date.parse(artifact.created_at)>=since);
export const WAIT_FOR_PREVERIFY=Symbol('wait for pre-verification');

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
export async function listPreverifyArtifactState({github,maxPages=30,now=Date.now(),since=null}){
 const verified=new Set(),attempted=new Set(),prefix=preverifyArtifactName(''),started=preverifyStartedName('');
 const markers=new Map(),listedMarkers=[],older=new Set();
 try{
  for(let page=1;page<=maxPages;page++){
   const listed=await github.request(`/actions/artifacts?per_page=100&page=${page}`);
   if(!Array.isArray(listed?.artifacts))return null;
   for(const a of listed.artifacts){
    if(!a||typeof a.name!=='string'||a.expired===true||!a.name.startsWith(prefix))continue;
    if(!a.name.startsWith(started)){
     (beforeIntake(a,since)?older:verified).add(a.name.slice(prefix.length));
     continue;
    }
    listedMarkers.push(a);
   }
   if(listed.artifacts.length<100)break;
  }
  for(const a of listedMarkers){
   const id=a.name.slice(started.length),created=Date.parse(a.created_at),seen=markers.get(id);
   // The sweep which produced an old pass is not an attempt at its replacement.
   if(older.has(id)&&beforeIntake(a,since))continue;
   attempted.add(id);
   if(!Number.isSafeInteger(a.id)||a.id<=0||!freshSweepMarker(created,now)||
    (seen!==undefined&&(seen?.id!==a.id||seen.created!==created)))markers.set(id,null);
   else markers.set(id,{id:a.id,created});
  }
  const retryable=new Set([...markers].filter(([,marker])=>marker).map(([id])=>id));
  return {verified,attempted,retryable,older};
 }catch{return null;}
}
export const listPreverifiedIds=async options=>(await listPreverifyArtifactState(options))?.verified??null;

/** A single fresh marker from a trusted sweep that conclusively failed. No artifact body is read. */
export async function failedPreverifySweep({github,id,branch,now=Date.now(),since=null}){
 if(!github?.repository||!branch)return false;
 try{
  const name=preverifyStartedName(id);
  const listed=await github.request(`/actions/artifacts?name=${encodeURIComponent(name)}&per_page=5`);
  if(!Array.isArray(listed?.artifacts)||listed.total_count!==listed.artifacts.length||listed.artifacts.length>=5)return false;
  const markers=new Map();
  for(const marker of listed.artifacts){
   if(marker?.name!==name||typeof marker.expired!=='boolean'||!Number.isSafeInteger(marker.id)||marker.id<=0)return false;
   if(marker.expired||beforeIntake(marker,since))continue;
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
   results.artifacts.length<5&&results.artifacts.every(artifact=>artifact?.name===resultName&&(artifact.expired===true||beforeIntake(artifact,since)));
 }catch{return false;}
}

export async function fetchVerifiedPreverifyArtifact({github,problem,candidate,authorId,token=process.env.GITHUB_TOKEN,fetchImpl=globalThis.fetch,
 since=intakeSince(problem),staleResult=null,unavailableResult=null}){
 try{
  if(!candidate?.id||!candidate.claim||typeof fetchImpl!=='function')return null;
  const listed=await listPreverifyArtifacts({github,id:candidate.id,unavailable:null});
  if(!listed)return unavailableResult;
  for(const art of listed){
   try{
    const zip=await downloadArtifactZip({repository:problem.deployment.repository,artifactId:art.id,token,fetchImpl}).catch(()=>null);
    if(!zip){
     // An unreadable newer result cannot authorize using its predecessor.
     if(since!==null)return unavailableResult;
     continue;
    }
    const result=await verifyPreverifyEnvelope(extractSingleJsonFromZip(zip,PREVERIFY_FILE),{problem,candidate,authorId});
    if(result?.ok&&beforeIntake(art,since)&&result.attestation.evidence.evidence_kind==='formal'&&
       JSON.parse(result.attestation.evidence.proof).version===2)return staleResult;
    if(result)return result;
   }catch{/* try the next artifact, then fail open */}
  }
 }catch{}
 return null;
}

const PREVERIFY_WAIT_MEMO_MAX=512;
const PREVERIFY_WAIT_MAX_TTL_MS=45_000;
let preverifyWaitCaches=new WeakMap();
export function clearPreverifyCaches(){preverifyWaitCaches=new WeakMap();}
function waitCacheFor(github){
 if(!github||typeof github!=='object')return null;
 let map=preverifyWaitCaches.get(github);
 if(!map){map=new Map();preverifyWaitCaches.set(github,map);}
 return map;
}

// Check before creating a worker report. Undefined preserves the ordinary cache
// lookup for an existing report or a track without a cutoff.
export async function preverifyBeforeStart({savedReport,env,github,problem,candidate,authorId,ttlMs=0,now=Date.now}){
 const since=intakeSince(problem,env);
 if(!savedReport&&since!==null){
  const boundedTtl=Number.isFinite(ttlMs)&&ttlMs>0?Math.min(ttlMs,PREVERIFY_WAIT_MAX_TTL_MS):0;
  const cache=boundedTtl>0?waitCacheFor(github):null;
  const key=cache&&`${github.repository??''}:${candidate?.id??''}:${candidate?.claim?.head??''}:${candidate?.commentId??''}:${since}`;
  if(cache&&cache.has(key)){
   if(now()<cache.get(key))return WAIT_FOR_PREVERIFY;
   cache.delete(key);
  }
  const result=await fetchVerifiedPreverifyArtifact({github,problem,candidate,authorId,since,
   staleResult:WAIT_FOR_PREVERIFY,unavailableResult:WAIT_FOR_PREVERIFY});
  if(cache){
   if(result===WAIT_FOR_PREVERIFY){
    if(cache.has(key))cache.delete(key);
    else if(cache.size>=PREVERIFY_WAIT_MEMO_MAX)cache.delete(cache.keys().next().value);
    cache.set(key,now()+boundedTtl);
   }else{
    cache.delete(key);
   }
  }
  return result;
 }
}

export const PREVERIFY_WORKFLOW_FILE='preverify.yml';
// Run names the pre-verification workflow renders: one per pull request for comment
// triggers, one per claim comment for a manual dispatch.
export const preverifyRunName=({pr,commentId})=>pr?`Open research pre-verification PR ${pr}`:`Open research pre-verification comment ${commentId}`;
// A run older than this no longer holds its claim or the claims signed after it.
export const PREVERIFY_RUN_MAX_AGE_MS=40*60_000;
const PREVERIFY_RUN_NAME=/^Open research pre-verification (PR|comment) ([1-9][0-9]{0,15})$/;

/**
 * Filter at GitHub: skipped comments and runs waiting in the slot queue can bury
 * live work beyond the first page. Waiting alone does not demonstrate a runner.
 * Advisory only: this decides whether the worker waits for a result that is
 * on its way, never whether a result is accepted. A comment-triggered run counts for
 * the account that posted the comment, because anyone can comment on a pull request.
 * An old workflow can have a young job after waiting for a concurrency slot.
 * Keep those candidates separately for a targeted job check, never a page of job reads.
 * Never throws; `ok:false` means the list could not be read.
 */
export async function listPreverifyInFlight({github,now=Date.now,maxAgeMs=PREVERIFY_RUN_MAX_AGE_MS}){
 const prs=new Map(),comments=new Set(),sweeps=new Set(),delayed=[];
 try{
  const listed=await github.request(`/actions/workflows/${PREVERIFY_WORKFLOW_FILE}/runs?status=in_progress&per_page=100`);
  if(!Array.isArray(listed?.workflow_runs))return {prs,comments,sweeps,ok:false};
  for(const run of listed.workflow_runs){
   if(run?.status!=='in_progress'||typeof run.display_title!=='string')continue;
   // Only a sweep that is running can have uploaded its marker. A sweep tick may wait a
   // long time behind the previous one, so its age counts from the marker, not from here.
   if(PREVERIFY_SWEEP_EVENTS.includes(run.event)){if(Number.isSafeInteger(run.id)&&run.id>0)sweeps.add(run.id);continue;}
   const created=Date.parse(run.created_at);
   if(!Number.isFinite(created)||created>now())continue;
   const match=run.display_title.match(PREVERIFY_RUN_NAME);
   if(!match)continue;
   const number=Number(match[2]);
   if(!Number.isSafeInteger(number))continue;
   const dispatch=match[1]==='comment';
   if(dispatch?run.event!=='workflow_dispatch':run.event!=='issue_comment'||!Number.isSafeInteger(run.actor?.id)||run.actor.id<=0)continue;
   if(now()-created>maxAgeMs){
    if(Number.isSafeInteger(run.id)&&run.id>0)delayed.push({id:run.id,created,attempt:run.run_attempt,
     ...(dispatch?{commentId:number}:{pr:number,actor:run.actor.id})});
    continue;
   }
   if(dispatch){comments.add(number);continue;}
   if(!prs.has(number))prs.set(number,new Set());
   prs.get(number).add(run.actor.id);
  }
  return {prs,comments,sweeps,delayed,ok:true};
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
    if(Number.isFinite(created)&&created<=now()&&now()-created<=maxAgeMs)ids.add(a.name.slice(started.length));
   }
  }catch{}
 }
 return ids;
}

/**
 * candidate -> true while a pre-verification run for it is running, false
 * when none is, null when that could not be read. Claim and wake comments must come
 * from the pull request's author, so only that author's runs count. A scheduled sweep
 * counts for the claim whose marker it uploaded. The run list is read at most once per
 * `ttlMs`, and so are the markers of the sweeps that are running; a pull request's
 * author is read once.
 */
export function preverifyPendingReader({github,ttlMs=45_000,now=Date.now,list=listPreverifyInFlight,markers=sweepMarkers,ignoreIssueComments=false}){
 let readAt=-Infinity,inFlight=null,taken=null;
 const authors=new Map(),jobStarts=new Map();
 // Only a matching old workflow needs a job read. The start of a given
 // attempt never changes. Cache it while the filtered list shows the run.
 async function activeJob(run){
  if(!run)return false;
  const key=`${run.id}:${run.attempt}`;
  if(!jobStarts.has(key)){
   const lookup=async()=>{
    try{
     const {jobs}=await github.request(`/actions/runs/${run.id}/jobs?filter=latest&per_page=1`);
     const job=jobs?.[0],started=Date.parse(job?.started_at);
     if(job?.run_id===run.id&&job.status==='in_progress'&&started>=run.created&&started<=now()&&
       (run.attempt===undefined||job.run_attempt===run.attempt))return started;
    }catch{}
    return null;
   };
   jobStarts.set(key,lookup());
  }
  const started=await jobStarts.get(key);
  return started!==null&&now()-started<=PREVERIFY_RUN_MAX_AGE_MS;
 }
 return async function preverifyPending(candidate){
  try{
   const pr=candidate?.claim?.pr;
   if(!Number.isSafeInteger(pr)||pr<=0)return false;
   if(now()-readAt>=ttlMs){
    inFlight=await list({github,now});readAt=now();taken=null;
    const active=new Set(inFlight?.delayed?.map(run=>`${run.id}:${run.attempt}`));
    for(const [key,start] of jobStarts)if(!active.has(key)||await start===null)jobStarts.delete(key);
   }
   if(inFlight?.ok!==true)return null;
   const commentId=Number(candidate.commentId);
   if(inFlight.comments.has(commentId)||await activeJob(inFlight.delayed?.find(run=>run.commentId===commentId)))return true;
   const actors=inFlight.prs.get(pr);
   if(!ignoreIssueComments&&(actors?.size||inFlight.delayed?.some(run=>run.pr===pr))){
    if(!authors.has(pr)){
     const author=(await github.pr(pr))?.user?.id;
     if(!Number.isSafeInteger(author))return null;
     authors.set(pr,author);
    }
    const author=authors.get(pr);
    if(actors?.has(author)||await activeJob(inFlight.delayed?.find(run=>run.pr===pr&&run.actor===author)))return true;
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
 * is still going and no result is uploaded), false when
 * it has to be judged again. One artifact listing at most.
 */
export function preverifyHoldProbe({github,pending,listArtifacts=listPreverifyArtifacts,ttlMs=0,now=Date.now}){
 const boundedTtl=Number.isFinite(ttlMs)&&ttlMs>0?Math.min(ttlMs,PREVERIFY_WAIT_MAX_TTL_MS):0;
 const heldUntil=new Map();
 return async function stillHeld(candidate){
  const running=await pending(candidate);
  // An unreadable run list forces a fresh plan, including signed result verification.
  if(running!==true){
   if(candidate?.id)heldUntil.delete(candidate.id);
   return false;
  }
  if(boundedTtl>0&&candidate?.id){
   const expiry=heldUntil.get(candidate.id);
   if(expiry!==undefined){
    if(now()<expiry)return true;
    heldUntil.delete(candidate.id);
   }
  }
  const listed=await listArtifacts({github,id:candidate.id});
  if(listed.length){
   if(candidate?.id)heldUntil.delete(candidate.id);
   return false;
  }
  if(boundedTtl>0&&candidate?.id){
   if(heldUntil.size>=PREVERIFY_WAIT_MEMO_MAX)heldUntil.delete(heldUntil.keys().next().value);
   heldUntil.set(candidate.id,now()+boundedTtl);
  }
  return true;
 };
}
