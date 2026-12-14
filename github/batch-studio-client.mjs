// Batch accounting and snapshot jobs have a larger native read fanout.
// Keep their pacing and safe read cooldowns separate from live worker behavior.
import {studioRead} from './studio-overload.mjs';
import {readOperatorHistory,fetchHistoryPage} from './studio-history.mjs';
import {rpcRateLimit,isDailyStudioQuotaError} from '../src/rpc-errors.mjs';

const INTERVAL_MS=3000;
const KEYED_INTERVAL_MS=100;
// The gap between read starts. Anonymous jobs keep three seconds. A job with a Studio API key
// starts ten reads a second, 600 a minute, well inside the 2,000 a minute of the key this site
// builds with; STUDIO_READ_INTERVAL_MS sets another gap from 100 to 3000 ms for a key with a lower
// limit. A page in a browser has no process and keeps three seconds.
export function studioReadInterval(env=globalThis.process?.env??{}){
 const set=env.STUDIO_READ_INTERVAL_MS;
 if(set!==undefined&&set!==''){
  if(!/^[1-9][0-9]{2,3}$/.test(set)||Number(set)>INTERVAL_MS)throw Error('STUDIO_READ_INTERVAL_MS must be a whole number of milliseconds from 100 to 3000');
  return Number(set);
 }
 return env.STUDIO_API_KEY?.trim()?KEYED_INTERVAL_MS:INTERVAL_MS;
}
const MAX_ATTEMPTS=3;
const MAX_RETRY_MS=150000;
const ADDRESS=/^0x[0-9a-f]{40}$/i;

function cooldown(error){
 if(isDailyStudioQuotaError(error))return null;
 const limit=rpcRateLimit(error),seconds=limit?.retryAfterSeconds;
 if(limit?.window==='hour'||!Number.isSafeInteger(seconds)||seconds<1||seconds>60)return null;
 return seconds*1000;
}

export function withStudioBatchPacing(client,{now=()=>Date.now(),wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),historyPage=fetchHistoryPage,intervalMs=studioReadInterval(),runRequest=operation=>operation(),contractRead=operation=>operation()}={}){
 const originals={};
 for(const method of ['readContract','getTransaction','getChainId','request','writeContract']){
  if(typeof client?.[method]!=='function')throw Error('Studio batch client is missing '+method);
  originals[method]=client[method].bind(client);
 }
 let queue=Promise.resolve(),nextStart=0;
 const usage={requests:0,waitMs:0,rateLimitRetries:0};
 async function paced(operation){
  const queuedAt=now();
  const slot=queue.then(async()=>{
   // Recheck after waiting: another read may have reported a shared cooldown.
   while(now()<nextStart)await wait(nextStart-now());
   const start=now();
   nextStart=start+intervalMs;
   return Math.max(0,start-queuedAt);
  });
  queue=slot.catch(()=>{});
  const waitMs=await slot;
  // Release the start queue before calling the original method. Originals use
  // the unmodified client, so internal request calls cannot enter this queue.
  return operation(waitMs);
 }
 function dispatch(operation,waitMs,retry=false){
  usage.requests++;
  usage.waitMs+=waitMs;
  if(retry)usage.rateLimitRetries++;
  return runRequest(operation);
 }
 async function read(operation){
  const started=now();let lastError;
  for(let attempt=1;attempt<=MAX_ATTEMPTS;attempt++){
   try{return await paced(waitMs=>{
    if(lastError&&now()-started>MAX_RETRY_MS)throw lastError;
    return dispatch(()=>studioRead(operation),waitMs,attempt>1);
   });}
   catch(error){
    const delay=cooldown(error);
    if(delay===null||attempt===MAX_ATTEMPTS||now()-started+delay>MAX_RETRY_MS)throw error;
    lastError=error;nextStart=Math.max(nextStart,now()+delay);
   }
  }
 }
 const wrapped={
  usage:()=>({...usage}),
  readContract:(...args)=>contractRead(()=>read(()=>originals.readContract(...args))),
  getTransaction:(...args)=>read(()=>originals.getTransaction(...args)),
  getChainId:(...args)=>read(()=>originals.getChainId(...args)),
  readOperatorHistory:query=>readOperatorHistory(query,page=>read(()=>historyPage(page))),
  request:request=>{
   // This is the only raw RPC used by receipt recovery. Never infer that an
   // arbitrary method (or a batch) is safe to repeat after a transport failure.
   if(!request||request.method!=='sim_getTransactionsForAddress'||!Array.isArray(request.params)||
      request.params.length!==1||typeof request.params[0]!=='string'||!ADDRESS.test(request.params[0])||
      Object.keys(request).some(key=>!['method','params'].includes(key)))
    throw Error('Studio batch client allows only the bounded transaction-history RPC');
   const exact={method:request.method,params:[request.params[0]]};
   return read(()=>originals.request(exact));
  },
  // A rate limit or uncertain broadcast is returned to the existing journal.
  // This wrapper must never attempt a second write or a fresh judgment.
  writeContract:(...args)=>paced(waitMs=>dispatch(()=>originals.writeContract(...args),waitMs)),
 };
 return new Proxy(client,{get(target,key){
  if(Object.hasOwn(wrapped,key))return wrapped[key];
  const value=Reflect.get(target,key,target);
  return typeof value==='function'?value.bind(target):value;
 }});
}
