// Build-cost optimization only. This never authorizes evidence, registration,
// merge or points; the worker independently verifies the entire signed PR.
import {createHash} from 'node:crypto';
import {recoverMessageAddress} from 'viem';
import {canonical,message} from '../src/security.mjs';
import {validateOpenClaim,decodeOpenSubmission,sha256,shouldRequireSubmissionLicense} from '../src/open-research.mjs';

const RECORD_LIMIT=16000;
const RESPONSE_LIMIT=32768;
const ENCODED_LIMIT=Math.ceil(RECORD_LIMIT/3)*4;
const BUILD_PLAN_CACHE_MAX=256;

let buildPlanCaches=new WeakMap();
export function clearBuildPlanCache(){buildPlanCaches=new WeakMap();}
function buildPlanCacheFor(github){
 if(!github||typeof github!=='object'||typeof github.repository!=='string')return null;
 let map=buildPlanCaches.get(github);
 if(!map){map=new Map();buildPlanCaches.set(github,map);}
 return map;
}

/**
 * Uncertain input always retains the existing Lean-image build path. Policy v8
 * tracks also report needs_ratchet (and build both images on any doubt); v5-v7
 * keep the exact {needs_lean} shape so their rendered workflows are unchanged.
 */
export async function openBuildPlan({github,problem,candidate,authorId}={}){
 const v8=problem?.policy?.version===8;
 const doubt=v8?{needs_lean:true,needs_ratchet:true}:{needs_lean:true};
 const plan=(lean,ratchet=false)=>v8?{needs_lean:lean,needs_ratchet:ratchet}:{needs_lean:lean};
 try{
  const claim=candidate?.claim,envelope=candidate?.envelope;
  if(!claim||!envelope||canonical(envelope.claim)!==canonical(claim)||
   typeof envelope.signature!=='string'||!/^0x[0-9a-fA-F]{130}$/.test(envelope.signature)||
   github?.repository!==problem?.deployment?.repository)return doubt;
  const created=Date.parse(candidate.createdAt);
  if(!Number.isFinite(created))return doubt;
  validateOpenClaim(claim,problem,{now:created,commentId:candidate.commentId,createdAt:candidate.createdAt,authorId});
  if((await recoverMessageAddress({message:message(claim),signature:envelope.signature})).toLowerCase()!==claim.wallet.toLowerCase())
   return doubt;
  const cache=buildPlanCacheFor(github);
  const cacheKey=cache&&`${github.repository}:${claim.head}:${claim.submission_path}:${claim.submission_hash}:${claim.wallet.toLowerCase()}:${claim.protocol_commit??''}:${authorId??''}:${problem.policyHash??''}:${problem.policy?.version??''}:${candidate.commentId??''}:${candidate.createdAt??''}`;
  if(cache&&cache.has(cacheKey)){
   const hit=cache.get(cacheKey);
   cache.delete(cacheKey);
   cache.set(cacheKey,hit);
   github.noteCacheHit?.();
   return {...hit};
  }
  const blob=await github.request(`/contents/${claim.submission_path}?ref=${claim.head}`,{maxResponseBytes:RESPONSE_LIMIT});
  if(blob?.type!=='file'||blob.path!==claim.submission_path||Object.hasOwn(blob,'target')||Object.hasOwn(blob,'submodule_git_url')||
   typeof blob.sha!=='string'||!/^[a-f0-9]{40}$/.test(blob.sha)||
   !Number.isSafeInteger(blob.size)||blob.size<1||blob.size>RECORD_LIMIT||blob.encoding!=='base64'||
   typeof blob.content!=='string'||blob.content.length>ENCODED_LIMIT+Math.ceil(ENCODED_LIMIT/30)+4)
   return doubt;
  const encoded=blob.content.replace(/[\r\n]/g,'');
  if(encoded.length!==Math.ceil(blob.size/3)*4||!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded))return doubt;
  const bytes=Buffer.from(encoded,'base64');
  if(bytes.length!==blob.size||bytes.toString('base64')!==encoded||
   createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')!==blob.sha||
   sha256(bytes)!==claim.submission_hash)return doubt;
  const record=decodeOpenSubmission(bytes,{wallet:claim.wallet,problem,requireLicense:shouldRequireSubmissionLicense(problem,claim.protocol_commit)});
  const slug=claim.submission_path.slice('research/submissions/'.length,-'.json'.length);
  const kind=record.evidence.kind,path=record.evidence.artifact_path;
  let result;
  if(kind==='research-note'){
   if(path!==`research/notes/${slug}.md`)return doubt;
   result=plan(false);
  }else if(kind==='ratchet'){
   // Ratchet artifacts are checked by the pinned ratchet image, never by Lean.
   if(!v8||path!==`research/artifacts/${slug}.json`)return doubt;
   result=plan(false,true);
  }else{
   result=plan(true);
  }
  if(cache){
   if(cache.has(cacheKey))cache.delete(cacheKey);
   else if(cache.size>=BUILD_PLAN_CACHE_MAX)cache.delete(cache.keys().next().value);
   cache.set(cacheKey,{...result});
  }
  return result;
 }catch{return doubt;}
}
