import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {abi,createAccount} from 'genlayer-js';
import {studionet} from 'genlayer-js/chains';
import {createStudioClient} from '../src/studio-client.mjs';
import {rpcRateLimit,STUDIO_RATE_LIMIT_CODE} from '../src/rpc-errors.mjs';
import {studioRead,readDelay} from './studio-overload.mjs';
import {digest} from '../src/security.mjs';
import {acceptedOutcome,normalize,verifyReceipt,verifyReceiptCall,verifyFinalizedOutcome} from '../src/studio.mjs';
export const clean=x=>JSON.parse(JSON.stringify(normalize(x)),(k,v)=>['node_config','contract_state','execution_stats'].includes(k)?undefined:v);
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// A Studio API key lifts a job out of the anonymous rate limits. Studio reads it from the last
// segment of the RPC address, the form it accepts from clients that cannot set a header. Only Node
// jobs call this: the key must never reach code or files that are published.
export function studioEndpoint(env=process.env){
 const key=env.STUDIO_API_KEY?.trim();
 if(!key)return undefined;
 if(!/^glk_[A-Za-z0-9._~-]{8,200}$/.test(key))throw Error('STUDIO_API_KEY is set but is not a Studio API key');
 return studionet.rpcUrls.default.http[0]+'/'+key;
}
const STUDIONET_CHAIN_ID=61999;
const FALLBACK_FETCH={};
const chainIdByFetch=new WeakMap();
const chainIdInFlightByFetch=new WeakMap();
export const STUDIO_CLIENT_ENDPOINT=Symbol('studioClientEndpoint');
export const FINALIZED_POLL_BUDGET_MS=240*2500;
export const REVIEW_POLL_BUDGET_MS=120*2500;

function fetchStore(store,fetchFn){
 let map=store.get(fetchFn);
 if(!map){map=new Map();store.set(fetchFn,map);}
 return map;
}

// Fast at first, then every 5 s at most: a longer step only delays noticing that a
// transaction finished. Callers bound the wait by time (budgetMs), not poll count.
export function adaptivePollDelay(poll){
 if(poll<3)return 2500;
 return 5000;
}

export async function pollWithAdaptiveBackoff({budgetMs,wait=sleep,now=Date.now,step,shouldContinue}){
 const startedAt=now();
 let waitedMs=0;
 for(let poll=0;;poll++){
  const result=await step(poll);
  if(!shouldContinue(result))return {done:true,value:result};
  const elapsedMs=Math.max(0,now()-startedAt,waitedMs);
  const remainingMs=budgetMs-elapsedMs;
  if(remainingMs<=0)return {done:false,value:result};
  const stepMs=Math.min(adaptivePollDelay(poll),remainingMs);
  waitedMs+=stepMs;
  await wait(stepMs);
 }
}

export const clientFor=key=>{
 const endpoint=studioEndpoint();
 const endpointKey=endpoint??studionet.rpcUrls.default.http[0];
 const client=createStudioClient({...(key?{account:createAccount(key)}:{}),...(endpoint?{endpoint}:{})});
 const rawGetChainId=client.getChainId.bind(client);
 client[STUDIO_CLIENT_ENDPOINT]=endpointKey;
 client.getChainId=async(...args)=>{
  const fetchKey=typeof globalThis.fetch==='function'?globalThis.fetch:FALLBACK_FETCH;
  const cache=fetchStore(chainIdByFetch,fetchKey);
  if(cache.has(endpointKey))return cache.get(endpointKey);
  const inFlight=fetchStore(chainIdInFlightByFetch,fetchKey);
  let pending=inFlight.get(endpointKey);
  if(!pending){
   pending=(async()=>{
    const id=await rawGetChainId(...args);
    if(id===STUDIONET_CHAIN_ID)cache.set(endpointKey,id);
    return id;
   })().finally(()=>{
    if(inFlight.get(endpointKey)===pending)inFlight.delete(endpointKey);
   });
   inFlight.set(endpointKey,pending);
  }
  return pending;
 };
 return client;
};
export async function retry(fn,{wait=sleep}={}){
 for(let attempt=1;attempt<=5;attempt++){
  try{return await fn();}
  catch(error){
   const limit=rpcRateLimit(error);
   if(limit){
    const {retryAfterSeconds,...data}=limit;
    const guidance=retryAfterSeconds===undefined?'':` Retry after ${retryAfterSeconds} seconds.`;
    if(retryAfterSeconds!==undefined)data.retry_after_seconds=retryAfterSeconds;
    throw Object.assign(Error(`Studio RPC rate limit reached (${STUDIO_RATE_LIMIT_CODE}).${guidance}`),{code:STUDIO_RATE_LIMIT_CODE,data});
   }
   if(attempt===5)throw error;
   await wait(readDelay(1500*attempt,error));
  }
 }
}
export const retryStudioRead=(operation,options)=>retry(()=>studioRead(operation),options);
const knownRegistrationErrors=new Set([
 'statement already reserved or credited',
 'duplicate or invalid contribution id',
 'MVP evidence or registry capacity exceeded',
 'legacy import required before registration',
 'statement or artifact already reserved credited or historical',
 'signed claim already registered',
 'verified normal GitHub account and valid creation time required',
 'GitHub account below minimum age at original signed claim',
 'one active contribution per GitHub account; finish or expire the existing claim',
 'at most one credited research note per GitHub account; submit a formal kernel-checked proof',
 'three registrations per GitHub account in rolling 24 hours', // Historical deployments: retain receipt recovery.
 'content has unresolved adjudication; same-content resubmission is fenced',
 'previously rejected content cannot receive a fresh adjudication',
 'same content already has an active or settled claim',
 // ResearchV6.register (+ _check_ratchet_claim): deterministic, bounded user-facing reasons so a
 // superseded or invalid ratchet rung surfaces its exact cause instead of an opaque failure.
 'paged predecessor migration incomplete; ledger is read-only',
 'ratchet evidence is required exactly for ratchet submissions',
 'verified ratchet artifact evidence required',
 'exact ratchet evidence fields required',
 'unknown ratchet',
 'pinned checker integer metric and reference hash required',
 'ratchet metric mismatch',
 'ratchet checker mismatch',
 'ratchet reference hash mismatch',
 'ratchet metric violates the configured hard bound',
 'ratchet improvement below the minimum step from the current best',
]);
const leaderReceipt=r=>Array.isArray(r?.consensus_data?.leader_receipt)?r.consensus_data.leader_receipt[0]:r?.consensus_data?.leader_receipt;
const transactionStatuses=['UNINITIALIZED','PENDING','PROPOSING','COMMITTING','REVEALING','ACCEPTED',
 'UNDETERMINED','FINALIZED','CANCELED','APPEAL_REVEALING','APPEAL_COMMITTING','VALIDATORS_TIMEOUT','LEADER_TIMEOUT','LEADER_REVEALING'];
export function studioTransactionStatus(receipt){
 const invalid=()=>{throw Object.assign(Error('Missing, conflicting or unknown Studio transaction status'),{code:'STUDIO_FINALIZED_OUTCOME_INVALID'});};
 if(!receipt||typeof receipt!=='object'||Array.isArray(receipt))invalid();
 const values=['status_name','statusName','status'].filter(k=>Object.hasOwn(receipt,k)).map(k=>{
  const value=k==='status'&&Number.isInteger(receipt[k])?transactionStatuses[receipt[k]]:receipt[k];
  return value==='ACTIVATED'?'PENDING':value;
 });
 if(!values.length||!transactionStatuses.includes(values[0])||values.some(v=>v!==values[0]))invalid();
 return values[0];
}

export class FinalizedExecutionError extends Error {
 constructor(receipt,reason){
  super(`Finalized execution failed: ${receipt.hash}${reason?` (${reason})`:''}`);
  this.name='FinalizedExecutionError';
  this.code='STUDIO_FINALIZED_EXECUTION_ERROR';
  this.hash=receipt.hash;
  this.status=receipt.statusName;
  this.receipt=receipt;
  this.reason=reason;
 }
}

export function finalizedExecutionFailure(receipt,expected){
 const leader=leaderReceipt(receipt);
 if((receipt?.status_name||receipt?.statusName||receipt?.status)!=='FINALIZED'||receipt.leader_only!==false||leader?.execution_result!=='ERROR'||!Array.isArray(expected?.args))return null;
 verifyFinalizedOutcome(receipt,{execution:'ERROR'});
 verifyReceiptCall(receipt,expected);
 if(expected.sender&&(typeof receipt.from_address!=='string'||receipt.from_address.toLowerCase()!==expected.sender.toLowerCase()))throw Error('Finalized execution receipt has an unexpected sender');
 const result=leader.result;
 const payload=typeof result?.payload==='string'&&result.payload.length<=500?result.payload.trim().replace(/^UserError: /,''):'';
 const reason=expected.method==='register'&&['contract_error','rollback'].includes(result?.status)&&knownRegistrationErrors.has(payload)?payload:undefined;
 // Never publish the raw failure payload or caller-controlled calldata twice.
 const evidence={hash:receipt.hash,from_address:receipt.from_address,to_address:receipt.to_address,statusName:'FINALIZED',leader_only:false,
  ...Object.fromEntries(['result','result_name','resultName','lifecycle','txExecutionResult','txExecutionResultName'].filter(k=>Object.hasOwn(receipt,k)).map(k=>[k,receipt[k]])),
  method:expected.method,argsSha256:digest(abi.calldata.encode(expected.args)),
  consensus_data:{leader_receipt:[{execution_result:'ERROR',...(reason?{result:{status:result.status,payload:reason}}:{})}]}};
 return new FinalizedExecutionError(evidence,reason);
}

// These decided states can still go through an appeal. A canceled transaction
// and a finalized disagreement cannot execute later under that hash.
const appealableDecisions=new Set(['UNDETERMINED','LEADER_TIMEOUT','VALIDATORS_TIMEOUT']);
const nonexecutions={
 2:['MAJORITY_DISAGREE','undetermined'],3:['MAJORITY_TIMEOUT','validators-timeout'],
 4:['DETERMINISTIC_VIOLATION','undetermined'],5:['NO_MAJORITY','undetermined'],
};
const exactRegistration=expected=>expected?.method==='register'&&typeof expected.sender==='string'&&Array.isArray(expected.args);
const exactMerge=expected=>expected?.method==='confirm_merge'&&typeof expected.sender==='string'&&Array.isArray(expected.args);

function pendingFinalityError(r,status,hash,expected,timedOut=false){
 const registration=expected.method==='register';
 try{
  verifyReceiptCall(r,{hash,...expected});
  if(typeof r.from_address!=='string'||r.from_address.toLowerCase()!==expected.sender.toLowerCase())
   throw Error((registration?'Registration':'Merge')+' receipt has an unexpected sender');
 }catch(cause){
  if(registration)throw cause;
  throw Object.assign(Error(`Merge transaction ${hash} failed receipt verification: ${cause.message}`,{cause}),{
   hash,code:'STUDIO_MATCH_INVALID',
  });
 }
 return Object.assign(Error(timedOut?'Finality timeout: '+hash+' ('+status+')':'Transaction '+status+': '+hash),{
  hash,code:registration?'STUDIO_REGISTER_DECIDED':'STUDIO_MERGE_AWAITING_FINALITY',
 });
}

export function finalReceipt(r,status,hash,expected,{trackPendingMerge=false,deferPendingMerge=false,deferPendingRegistration=false}={}){
 const registration=exactRegistration(expected);
 const merge=trackPendingMerge&&exactMerge(expected);
 const decision=Number.isInteger(r.result)&&nonexecutions[r.result];
 const unexecuted=status==='FINALIZED'&&decision&&r.leader_only===false&&
  r.lifecycle?.state==='finalized'&&r.lifecycle.outcome===decision[1]&&
  (r.result_name??r.resultName)===decision[0]&&(r.resultName===undefined||r.resultName===decision[0]);
 if(registration&&(unexecuted||status==='CANCELED'||appealableDecisions.has(status))){
  if(appealableDecisions.has(status))throw pendingFinalityError(r,status,hash,expected);
  verifyReceiptCall(r,{hash,...expected});
  if(r.from_address?.toLowerCase()!==expected.sender.toLowerCase())throw Error('Registration receipt has an unexpected sender');
  const label=unexecuted?r.lifecycle.outcome.toUpperCase():status;
  throw Object.assign(Error('Transaction '+label+': '+hash),{hash,code:'STUDIO_REGISTER_UNEXECUTED'});
 }
 if(status!=='FINALIZED'){
  if(merge&&appealableDecisions.has(status))throw pendingFinalityError(r,status,hash,expected);
  if(status==='CANCELED'||appealableDecisions.has(status))throw Error('Transaction '+status+': '+hash);
  if((registration&&deferPendingRegistration)||(merge&&deferPendingMerge))throw pendingFinalityError(r,status,hash,expected);
  return;
 }
 if(leaderReceipt(r)?.execution_result!=='SUCCESS'||r.leader_only!==false){
  const failure=finalizedExecutionFailure(r,expected&&{...expected,hash});
  throw failure??Error('Finalized execution failed: '+hash);
 }
 verifyFinalizedOutcome(r);
 if(expected)verifyReceipt(r,{hash,...expected});
 return clean(r);
}

async function pollFinality(client,hash,expected,acceptAccepted,{
 wait=sleep,now=Date.now,deferPendingRegistration=false,trackPendingMerge=false,deferPendingMerge=false,
}={}){
 const outcome=await pollWithAdaptiveBackoff({
  budgetMs:FINALIZED_POLL_BUDGET_MS,
  wait,
  now,
  step:async()=>{
   const r=await retryStudioRead(()=>client.getTransaction({hash}),{wait});
   const status=studioTransactionStatus(r);
   const receipt=finalReceipt(r,status,hash,expected,{trackPendingMerge,deferPendingMerge,deferPendingRegistration});
   if(receipt)return {settled:true,receipt,final:true};
   if(acceptAccepted&&status==='ACCEPTED'&&expected&&acceptedOutcome(r,{independent:expected.independent===true})){
    verifyReceiptCall(r,{hash,...expected});
    return {settled:true,receipt:clean(r),final:false};
   }
   return {settled:false,r,status};
  },
  shouldContinue:state=>!state.settled,
 });
 if(outcome.done)return {receipt:outcome.value.receipt,final:outcome.value.final};
 if(exactRegistration(expected)||(trackPendingMerge&&exactMerge(expected)))
  throw pendingFinalityError(outcome.value.r,outcome.value.status,hash,expected,true);
 throw Error('Finality timeout: '+hash);
}

export async function finalized(client,hash,expected,options){
 return (await pollFinality(client,hash,expected,false,options)).receipt;
}
/**
 * Like finalized(), but may also return at ACCEPTED: {receipt,final}. `final:false`
 * is returned only for an exact, successful, majority-agreed call that is not under
 * appeal; every other ACCEPTED outcome keeps waiting, so failures are still reported
 * from the FINALIZED receipt exactly as before.
 */
export async function acceptedOrFinalized(client,hash,expected,options){
 return pollFinality(client,hash,expected,true,options);
}
// Contract state including transactions that are ACCEPTED and not yet FINALIZED. It may
// steer the worker; it never feeds a merge decision or a published number.
export const readAccepted=async(client,address,method,args)=>normalize(await retryStudioRead(()=>client.readContract({address,functionName:method,args,transactionHashVariant:'latest-nonfinal'})));
export const read=async(client,address,method,args)=>normalize(await retryStudioRead(()=>client.readContract({address,functionName:method,args,transactionHashVariant:'latest-final'})));
export function saveJSON(file,value){
 const target=path.resolve(file),temporary=target+'.'+randomBytes(8).toString('hex')+'.tmp';
 let fd;
 try{fd=fs.openSync(temporary,'wx',0o600);fs.writeFileSync(fd,JSON.stringify(clean(value),null,2)+'\n');fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(temporary,target);const directory=fs.openSync(path.dirname(target),'r');try{fs.fsyncSync(directory);}finally{fs.closeSync(directory);}}
 finally{if(fd!==undefined)fs.closeSync(fd);fs.rmSync(temporary,{force:true});}
}
