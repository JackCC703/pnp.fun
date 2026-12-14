// Recovery re-enters the worker at the original signed comment. Transaction
// writes remain behind the exact-call journal, including uncertain broadcasts.
import {setTimeout as delay} from 'node:timers/promises';
import {STUDIO_READ_BUSY,readDelay} from './studio-overload.mjs';
import {rpcRateLimit,isDailyStudioQuotaError} from '../src/rpc-errors.mjs';

export function temporaryStudioHistoryFailure(message) {
 return /^Studio history HTTP (408|429|500|502|503|504)$/.test(message);
}

export function temporaryResearchFailure(error) {
 if (rpcRateLimit(error)) return true;
 for (let depth = 0; error && depth < 6; depth++, error = error.cause) {
  if ([STUDIO_READ_BUSY,'STUDIO_MATCH_UNAVAILABLE','STUDIO_MATCH_UNFINALIZED','RESEARCH_NETWORK','GITHUB_RATE_LIMIT',
       'ECONNRESET','ETIMEDOUT','EAI_AGAIN','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET'].includes(error.code)) return true;
  // An intent already exists; re-entering can only recover its exact receipt.
  if (/^Ambiguous broadcast for journal stage [a-z0-9-]+\. No matching call is visible yet\.$/.test(error.message)) return true;
  if (error.name === 'TimeoutError' || (error instanceof TypeError && error.message === 'fetch failed') ||
      /^GitHub (408|429|500|502|503|504)$/.test(error.message) || temporaryStudioHistoryFailure(error.message)) return true;
 }
 return false;
}

export async function recoverResearchOperation(operation, {wait = delay, warn = console.warn} = {}) {
 const delays = [15000, 45000];
 for (let attempt = 0; ; attempt++) {
  try { return await operation(); }
  catch (error) {
   if (attempt === delays.length || !temporaryResearchFailure(error) || isDailyStudioQuotaError(error)) throw error;
   const seconds = rpcRateLimit(error)?.retryAfterSeconds ?? (Number.isFinite(error?.retryAfterSeconds) ? error.retryAfterSeconds : undefined);
   const backoff = Math.max(readDelay(delays[attempt],error), (seconds ?? 0) * 1000);
   if (backoff > 90000) throw error; // The periodic sweep will pick this up later.
   warn(`Temporary research service failure. Resuming from saved evidence in ${backoff / 1000}s.`);
   await wait(backoff);
  }
 }
}

// Only the executor holding the track lock may wait out a long GitHub reset.
// Retry a complete entry point with a fresh client, live state and the durable
// journal. Never sleep inside a GitHub write, merge check or signed transaction.
export async function recoverExecutorOperation(operation, {
 env=process.env,wait=delay,warn=console.warn,now=Date.now,batch=false,maxWaits,
}={}){
 const started=now(),minutes=Number(env.OPEN_WORKER_BUDGET_MINUTES);
 const run=()=>recoverResearchOperation(operation,{wait,warn});
 const limit=Number.isSafeInteger(maxWaits)&&maxWaits>=0?maxWaits:(batch?6:1);
 for(let waits=0;;waits++){
  try{return await run();}
  catch(error){
   const seconds=error?.retryAfterSeconds;
   if(waits>=limit||error?.code!=='GITHUB_RATE_LIMIT'||!Number.isSafeInteger(seconds)||seconds<=90||seconds>3600||
     ![120,180,240,300].includes(minutes))throw error;
   const jobStart=Number(env.OPEN_WORKER_JOB_START_MS);
   if(!Number.isSafeInteger(jobStart)||jobStart<=0||jobStart>now())throw error;
   const pause=(seconds+2)*1000;
   // Keep 20 minutes for actual work. Selection and primary steps have a
   // 75- or 90-minute timeout. A batch has the full remaining job budget.
   const deadline=Math.min(batch?Infinity:started+75*60_000,jobStart+minutes*60_000);
   if(now()+pause+20*60_000>deadline)throw error;
   warn(`GitHub quota exhausted. Waiting ${pause/1000}s under the executor lock, then resuming from the journal.`);
   await wait(pause);
  }
 }
}
