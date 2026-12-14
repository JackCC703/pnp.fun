import {createHash} from 'node:crypto';

export class EvidenceChangedElsewhere extends Error {
  constructor(){super('Evidence changed by another writer');}
}
export const gitBlobSha=bytes=>createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

export const MAX_EVIDENCE_BYTES=8*1024*1024;
// Older workers indented each element of Studio's receipt byte arrays.
const MAX_LEGACY_REPORT_BYTES=16*1024*1024;
const SHA=/^[a-f0-9]{40}$/;
const FILE=/^(?:index\.json|intake\/0x[a-f0-9]{40}\.json|reports\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}\.json)$/;
const CLAIM_REPORT=/^reports\/pr-[1-9][0-9]*-[a-f0-9]{12}-[a-f0-9]{12}\.json$/;
const requireEvidence=(ok,message)=>{if(!ok)throw Error('Malformed evidence file: '+message);};

function responseLimit(bytes){
  const encoded=Math.ceil(bytes/3)*4;
  return encoded+Math.ceil(encoded/10)+65536;
}

export function serializeEvidenceFile(file,data){
  requireEvidence(typeof file==='string'&&FILE.test(file),'invalid evidence path');
  requireEvidence(data!==null&&typeof data==='object'&&!Array.isArray(data),'JSON object required');
  const json=JSON.stringify(data);
  requireEvidence(!/glk_[A-Za-z0-9._~-]{8,200}/.test(json),'Studio API key must not appear in evidence');
  const compact=Buffer.from(json+'\n');
  requireEvidence(compact.length<=MAX_EVIDENCE_BYTES,'compact JSON exceeds 8 MiB');
  if(file==='index.json'){
    const formatted=Buffer.from(JSON.stringify(data,null,2)+'\n');
    if(formatted.length<=MAX_EVIDENCE_BYTES)return formatted;
  }
  return compact;
}

export async function readEvidenceFile(github,file,{shaOnly=false}={}){
  requireEvidence(typeof file==='string'&&FILE.test(file),'invalid evidence path');
  let metadata;
  try{metadata=await github.request(`/contents/${file}?ref=evidence`,{maxResponseBytes:responseLimit(MAX_EVIDENCE_BYTES)});}
  catch(error){if(error.message==='GitHub 404')return null;throw error;}
  requireEvidence(metadata?.path===file&&SHA.test(metadata.sha||''),'expected evidence path and blob sha');
  // A conflict needs only the current blob, even if its contents no longer parse.
  if(shaOnly)return {sha:metadata.sha};
  const maxBytes=CLAIM_REPORT.test(file)?MAX_LEGACY_REPORT_BYTES:MAX_EVIDENCE_BYTES;
  requireEvidence(metadata.type==='file'&&
    Number.isSafeInteger(metadata.size)&&metadata.size>0&&metadata.size<=maxBytes,
    'regular file with exact path, SHA and bounded size required');
  let blob=metadata;
  // Contents intentionally omits files over 1 MiB. Fetch the immutable object
  // from the same repository, never a supplied download_url or a moving ref.
  if(metadata.encoding==='none'&&metadata.content===''){
    blob=await github.request(`/git/blobs/${metadata.sha}`,{maxResponseBytes:responseLimit(metadata.size)});
  }
  const encodedLimit=Math.ceil(metadata.size/3)*4;
  requireEvidence(blob?.sha===metadata.sha&&blob.size===metadata.size&&blob.encoding==='base64'&&
    typeof blob.content==='string'&&blob.content.length<=encodedLimit+Math.ceil(encodedLimit/30)+4,
    'bounded base64 blob matching Contents metadata required');
  const encoded=blob.content.replace(/[\r\n]/g,'');
  requireEvidence(encoded.length===Math.ceil(metadata.size/3)*4&&/^[A-Za-z0-9+/]*={0,2}$/.test(encoded),
    'invalid base64 encoding');
  const bytes=Buffer.from(encoded,'base64');
  requireEvidence(bytes.length===metadata.size&&bytes.toString('base64')===encoded,'decoded size or base64 mismatch');
  requireEvidence(gitBlobSha(bytes)===metadata.sha,
    'Git blob hash mismatch');
  let data;
  try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));}
  catch{throw Error('Malformed evidence file: valid UTF-8 JSON required');}
  requireEvidence(data!==null&&typeof data==='object'&&!Array.isArray(data),'JSON object required');
  // Only the former writer's exact representation gets the larger transport
  // allowance. It must still fit the normal limit when saved again.
  if(bytes.length>MAX_EVIDENCE_BYTES){
    serializeEvidenceFile(file,data);
    requireEvidence(bytes.equals(Buffer.from(JSON.stringify(data,null,2)+'\n')),'expected an indented legacy report');
  }
  return {sha:metadata.sha,data};
}
