// The scan needs one GraphQL operation. Matching the whole document also excludes a
// second operation hidden after a query, without needing a GraphQL parser here.
import {GitHub} from '../src/github.mjs';
import {OPEN_PR_QUEUE_CAP_QUERY,OPEN_PR_QUEUE_QUERY,OPEN_PR_SUMMARY_QUERY} from './open-select.mjs';

export const readAheadEnabled=env=>/^(1|true|on|continuous)$/i.test(String(env.OPEN_WORKER_READ_AHEAD??'').trim());

export function readOnlyQueueGitHub(client,check=()=>{}){
 return Object.freeze({
  repository:client.repository,token:Boolean(client.token),
  request(path,{method='GET',maxResponseBytes}={}){
   check();
   if(method!=='GET')throw Error('Read-ahead requires a GitHub GET');
   return client.request(path,{method:'GET',maxResponseBytes});
  },
  graphql(query,variables){
   check();
   if(query!==OPEN_PR_QUEUE_QUERY&&query!==OPEN_PR_QUEUE_CAP_QUERY&&query!==OPEN_PR_SUMMARY_QUERY)throw Error('Read-ahead requires the open PR query');
   return client.graphql(query,variables);
  },
  pr:GitHub.prototype.pr,commit:GitHub.prototype.commit,branchHead:GitHub.prototype.branchHead,
 });
}

const stopped=Symbol('read-ahead stopped');
const keepAll=()=>true;
const maxAgeMs=5*60_000;
// A successor can inherit completed authenticated results only. Pages, pending
// requests, negative lookups and all mutable eligibility stay in the old scan.
const verifiedEntries=new WeakMap();
export function stepReadMemo({since,now,limitMs,onUse,onTimeout,previous}){
 const entries=new Map();
 if(previous?.active)for(const [key,entry] of verifiedEntries.get(previous)??[]){
  if(entry.verified&&entry.at<=since&&since-entry.at<maxAgeMs)entries.set(key,entry);
 }
 let active=true,used=false,wake;
 const cancelled=new Promise(resolve=>{wake=resolve;});
 function drop(){
  active=false;
  entries.clear();
  wake(stopped);
  clearTimeout(timer);
 }
 const timer=setTimeout(()=>{drop();onTimeout?.();},limitMs);
 timer.unref();
 function check(){if(!active)throw stopped;}
 // Only the speculative scan publishes promises. A foreground miss follows the normal
 // read path, including its retry and time limit, even if a shared request failed.
 async function read(key,load,{ahead,keep=keepAll}){
  if(ahead)check();
  const at=now();
  let entry=entries.get(key);
  if(entry&&((entry.at<since&&!entry.verified)||at-entry.at>=maxAgeMs)){entries.delete(key);entry=null;}
  if(!entry){
   if(!ahead)return load();
   const promise=Promise.resolve(load());
   entry={at,promise};
   entries.set(key,entry);
   const forget=()=>{if(entries.get(key)===entry)entries.delete(key);};
   promise.then(value=>{
    if(!keep(value))forget();
    else if(key.startsWith('verified:')&&value&&at>=since)entry.verified=true;
   },forget);
  }
  if(ahead)return entry.promise;
  // A request can still be in flight when its snapshot ages out.
  let expiry;
  const expired=new Promise(resolve=>{expiry=setTimeout(()=>resolve(stopped),maxAgeMs-(at-entry.at));});
  try{
   const value=await Promise.race([entry.promise,cancelled,expired]);
   if(active&&value!==stopped&&keep(value)&&now()-entry.at<maxAgeMs){
    if(!used){used=true;onUse();}
    return value;
   }
  }catch{/* The authoritative scan gets its own attempt. */}
  finally{clearTimeout(expiry);}
  return load();
 }
 const memo={read,check,drop,get active(){return active;},get used(){return used;}};
 verifiedEntries.set(memo,entries);
 return memo;
}
