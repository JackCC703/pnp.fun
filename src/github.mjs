import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
import {canonical,digest} from './security.mjs';

import {boundedJSON} from './bounded-json.mjs';
import {CanonicalMergeMismatch,addedContributionPaths,ancestorSnapshotCurrent,readCanonicalTree,readCommitTree,requireCompleteTree,verifyCanonicalMergeCommit} from './canonical-ancestor.mjs';

// Keep only successful object reads. In particular, a full SHA in a URL does
// not make checks, branch membership, or the evidence ref immutable.
const objectPath=/^\/git\/(commits|blobs|trees)\/([a-f0-9]{40})(\?recursive=1)?$/;
const comparisonPath=/^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/;
const shaPattern=/^[a-f0-9]{40}$/;
const maxObjects=128,maxObjectBytes=16*1024*1024;
function cacheableObject(path,data){
  const pair=comparisonPath.exec(path);
  if(pair)return data?.status==='ahead'&&data.behind_by===0&&data.merge_base_commit?.sha===pair[1]&&
    Number.isSafeInteger(data.ahead_by)&&data.ahead_by>0&&data.base_commit?.sha===pair[1]&&
    Array.isArray(data.commits)&&data.commits.at(-1)?.sha===pair[2];
  const [,type,sha,recursive]=objectPath.exec(path);
  if(data?.sha!==sha)return false;
  if(type==='trees'){
    requireCompleteTree(data);
    return data.tree.every(entry=>shaPattern.test(entry.sha));
  }
  if(recursive)return false;
  if(type==='commits')return shaPattern.test(data.tree?.sha)&&Array.isArray(data.parents)&&
    data.parents.every(parent=>shaPattern.test(parent?.sha));
  if(data.encoding!=='base64'||typeof data.content!=='string'||data.content.length>maxObjectBytes)return false;
  const bytes=Buffer.from(data.content,'base64');
  return bytes.length===data.size&&bytes.toString('base64')===data.content.replace(/[\r\n]/g,'')&&
    createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')===sha;
}

// Serialized copies keep each result private to the caller. Bound both the
// number of small objects and the bytes retained by large recursive trees.
class GitObjectCache {
  entries=new Map();
  bytes=0;
  get(key){
    const bytes=this.entries.get(key);
    if(!bytes)return;
    this.entries.delete(key);
    this.entries.set(key,bytes);
    return JSON.parse(bytes.toString());
  }
  put(key,path,data){
    if(this.entries.has(key))return;
    try{
      if(!cacheableObject(path,data))return;
      const json=JSON.stringify(data);
      if(Buffer.byteLength(json)>maxObjectBytes)return;
      const bytes=Buffer.from(json);
      while(this.entries.size>=maxObjects||this.bytes+bytes.length>maxObjectBytes){
        const oldest=this.entries.keys().next().value;
        this.bytes-=this.entries.get(oldest).length;
        this.entries.delete(oldest);
      }
      this.entries.set(key,bytes);
      this.bytes+=bytes.length;
    }catch{
      // The normal caller still validates the original response.
    }
  }
}

function classifySite(path,method){
  if(method!=='GET')return typeof path==='string'&&path.startsWith('/contents/')?'contents.write':'other';
  if(typeof path!=='string')return 'other';
  if(/^\/pulls\/\d+(?:$|\?)/.test(path))return 'pulls.get';
  if(/^\/pulls(?:$|\?)/.test(path))return 'pulls.list';
  if(/^\/issues\/comments\/\d+(?:$|\?)/.test(path))return 'issues.comments.get';
  if(/^\/issues(?:\/\d+)?\/comments(?:$|\?)/.test(path))return 'issues.comments.list';
  if(path.startsWith('/contents/research/submissions/'))return 'contents.submission.get';
  if(path.startsWith('/contents/'))return 'contents.evidence.get';
  if(path.startsWith('/git/ref/'))return 'git.ref';
  if(path.startsWith('/compare/'))return 'git.compare';
  if(path.startsWith('/git/trees/'))return 'git.tree';
  if(path.startsWith('/git/blobs/'))return 'git.blob';
  if(/^\/actions\/artifacts(?:$|\?)/.test(path))return /[?&]name=/.test(path)?'actions.artifacts.byName':'actions.artifacts.page';
  if(/^\/actions\/(?:workflows\/[^/]+\/runs|runs(?:\/|$|\?))/.test(path))return 'actions.runs';
  if(/^\/rules(?:ets)?\//.test(path))return 'rules';
  if(/^\/commits\/[a-f0-9]{40}\/check-runs(?:$|\?)/.test(path))return 'checks.get';
  return 'other';
}

function parseRetryAfter(raw){
  if(typeof raw!=='string')return null;
  const trimmed=raw.trim();
  if(!trimmed)return null;
  if(/^\d+(?:\.\d+)?$/.test(trimmed)){
    const seconds=Number(trimmed);
    if(Number.isFinite(seconds))return Math.max(1,Math.ceil(seconds));
  }
  const at=Date.parse(trimmed);
  if(Number.isFinite(at))return Math.max(1,Math.ceil((at-Date.now())/1000));
  return null;
}

async function classifyGitHubError(r){
  const err=Error(`GitHub ${r.status}`);
  if(r.status!==403&&r.status!==429){
    if(r.status===405||r.status===422){
      const detail=typeof r.text==='function'?(await r.text().catch(()=>'')).replace(/\s+/g,' ').slice(0,300):'';
      if(detail)console.error(`GitHub ${r.status} detail:`,detail);
    }
    return {err,secondary:false};
  }
  const retryAfterHeader=r.headers?.get?.('retry-after');
  const remainingHeader=r.headers?.get?.('x-ratelimit-remaining');
  const hasRetryAfter=typeof retryAfterHeader==='string'&&retryAfterHeader.trim()!=='';
  const bodyText=typeof r.text==='function'?(await r.text().catch(()=>'')).slice(0,512):'';
  const isRateLimit=r.status===429||remainingHeader==='0'||hasRetryAfter||/rate limit|abuse detection/i.test(bodyText);
  if(!isRateLimit){
    const detail=bodyText.replace(/\s+/g,' ').slice(0,300);
    if(detail)console.error(`GitHub ${r.status} detail:`,detail);
    return {err,secondary:false};
  }
  err.code='GITHUB_RATE_LIMIT';
  const retryAfter=parseRetryAfter(retryAfterHeader);
  if(retryAfter!==null){
    err.retryAfterSeconds=retryAfter;
  }else if(remainingHeader==='0'){
    const reset=Number(r.headers?.get?.('x-ratelimit-reset'));
    if(Number.isFinite(reset)&&reset>0)err.retryAfterSeconds=Math.max(1,Math.ceil(reset-Date.now()/1000));
  }else{
    err.retryAfterSeconds=60;
  }
  return {err,secondary:remainingHeader!=='0'};
}

export class GitHub {
  #objects=new GitObjectCache();
  #core=null;
  #totals={cached:0,graphql:0,write:0,evidence:0,actions:0,git:0,pulls:0,other:0};
  #bySite=new Map();
  #scope=new AsyncLocalStorage();
  #byScope=new Map();
  requestCounts(){return {...this.#totals};}
  noteCacheHit(){this.#totals.cached++;}
  withScope(scope,fn){const label=typeof scope==='string'&&scope?scope:'unscoped';return this.#scope.run(label,fn);}
  siteCounts(){return Object.fromEntries([...this.#bySite.entries()].sort(([a],[b])=>a.localeCompare(b)));}
  scopeCounts(){return Object.fromEntries([...this.#byScope.entries()].sort(([a],[b])=>a.localeCompare(b)));}
  constructor({repository,token,readToken,fetcher=fetch,retryWait,maxRateLimitRetries=2,maxRateLimitWaitMs=90_000}){
    if(!/^[\w.-]+\/[\w.-]+$/.test(repository))throw Error('Repository enrollment required');
    this.repository=repository;this.token=token;this.fetcher=fetcher;
    const envReadToken=token&&typeof process!=='undefined'&&typeof process.env?.GITHUB_READ_TOKEN==='string'?process.env.GITHUB_READ_TOKEN.trim():'';
    this.readToken=readToken===undefined?envReadToken:(typeof readToken==='string'?readToken.trim():'');
    this.wait=typeof retryWait==='function'?retryWait:(ms=>new Promise(resolve=>setTimeout(resolve,ms)));
    this.maxRateLimitRetries=Number.isSafeInteger(maxRateLimitRetries)&&maxRateLimitRetries>=0?maxRateLimitRetries:2;
    this.maxRateLimitWaitMs=Number.isFinite(maxRateLimitWaitMs)&&maxRateLimitWaitMs>=0?maxRateLimitWaitMs:90_000;
    this.requests=0;this.rate=null;
  }
  // Keep the latest response for logging. For admission use the core budget
  // separately: other resources may have a different allowance and reset time.
  noteResponse(r){
    this.requests++;
    const header=name=>{const raw=r?.headers?.get?.(name);return raw!=null&&/^\d+$/.test(raw)?Number(raw):null;};
    const remaining=r?.headers?.get?.('x-ratelimit-remaining')==null?null:header('x-ratelimit-remaining');
    if(remaining!==null)this.rate={remaining,limit:header('x-ratelimit-limit'),reset:header('x-ratelimit-reset'),resource:r.headers.get('x-ratelimit-resource')||null};
    if(remaining!==null&&this.rate.resource==='core'&&this.rate.reset>0&&this.rate.limit>0){
      // Responses to overlapping reads may finish out of order.
      if(!this.#core||this.rate.reset>this.#core.reset||
        (this.rate.reset===this.#core.reset&&remaining<this.#core.remaining))this.#core=this.rate;
    }
  }
  coreQuota(){return this.#core&&{...this.#core};}
  usage(){return {requests:this.requests,...(this.rate||{})};}
  async request(path,{method='GET',body,maxResponseBytes}={}){
    if(maxResponseBytes!==undefined&&(!Number.isSafeInteger(maxResponseBytes)||maxResponseBytes<1))throw Error('Positive GitHub response byte limit required');
    const immutable=method==='GET'&&body===undefined&&typeof path==='string'&&(objectPath.test(path)||comparisonPath.test(path));
    // A hit must have passed the same transport limit, including redirect policy.
    const key=immutable&&`${this.repository}:${maxResponseBytes??''}:${path}`;
    if(key){
      const cached=this.#objects.get(key);
      if(cached!==undefined){this.#totals.cached++;return cached;}
    }
    const category=method!=='GET'?'write':path.startsWith('/contents/')?'evidence':
      path.startsWith('/actions/')?'actions':/^\/(?:git|compare)\//.test(path)?'git':
      /^\/(?:pulls|issues)\//.test(path)?'pulls':'other';
    const site=classifySite(path,method);
    const scope=this.#scope.getStore();
    const authToken=method==='GET'?(this.readToken||this.token):this.token;
    for(let attempt=0;;attempt++){
      const r=await this.fetcher(`https://api.github.com/repos/${this.repository}${path}`,{method,headers:{Accept:'application/vnd.github+json',...(authToken?{Authorization:`Bearer ${authToken}`}:{ }),'X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000),...(maxResponseBytes===undefined?{}:{redirect:'error'})});
      this.noteResponse(r);
      // Fixed labels only. URLs and payloads may contain contributor data.
      this.#totals[category]++;
      this.#bySite.set(site,(this.#bySite.get(site)||0)+1);
      if(scope)this.#byScope.set(scope,(this.#byScope.get(scope)||0)+1);
      if(!r.ok){
        const {err,secondary}=await classifyGitHubError(r);
        if(method==='GET'&&err.code==='GITHUB_RATE_LIMIT'&&secondary&&attempt<this.maxRateLimitRetries&&
           Number.isFinite(err.retryAfterSeconds)&&err.retryAfterSeconds*1000<=this.maxRateLimitWaitMs){
          await this.wait(Math.min(err.retryAfterSeconds*1000,this.maxRateLimitWaitMs));
          continue;
        }
        throw err;
      }
      const data=r.status===204?null:await (maxResponseBytes===undefined?r.json():boundedJSON(r,maxResponseBytes));
      if(key&&r.status===200&&!r.redirected)this.#objects.put(key,path,data);
      return data;
    }
  }
  async graphql(query,variables={}){
    const authToken=this.readToken||this.token;
    if(!authToken)throw Error('GitHub token required for GraphQL');
    const scope=this.#scope.getStore();
    for(let attempt=0;;attempt++){
      this.#totals.graphql++;
      if(scope)this.#byScope.set(scope,(this.#byScope.get(scope)||0)+1);
      const r=await this.fetcher('https://api.github.com/graphql',{method:'POST',headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${authToken}`,'X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'},body:JSON.stringify({query,variables}),signal:AbortSignal.timeout(20000)});
      if(!r.ok){
        const {err,secondary}=await classifyGitHubError(r);
        if(err.code==='GITHUB_RATE_LIMIT'&&secondary&&attempt<this.maxRateLimitRetries&&
           Number.isFinite(err.retryAfterSeconds)&&err.retryAfterSeconds*1000<=this.maxRateLimitWaitMs){
          await this.wait(Math.min(err.retryAfterSeconds*1000,this.maxRateLimitWaitMs));
          continue;
        }
        throw err;
      }
      const payload=await r.json();
      if(Array.isArray(payload?.errors)&&payload.errors.length){
        if(payload.errors.some(e=>e?.type==='RATE_LIMITED')){
          const err=Error('GitHub 429');err.code='GITHUB_RATE_LIMIT';
          const remainingHeader=r.headers?.get?.('x-ratelimit-remaining');
          const retryAfter=parseRetryAfter(r.headers?.get?.('retry-after'));
          if(retryAfter!==null){
            err.retryAfterSeconds=retryAfter;
          }else if(remainingHeader==='0'){
            const reset=Number(r.headers?.get?.('x-ratelimit-reset'));
            if(Number.isFinite(reset)&&reset>0)err.retryAfterSeconds=Math.max(1,Math.ceil(reset-Date.now()/1000));
          }else{
            err.retryAfterSeconds=60;
          }
          if(remainingHeader!=='0'&&attempt<this.maxRateLimitRetries&&
             Number.isFinite(err.retryAfterSeconds)&&err.retryAfterSeconds*1000<=this.maxRateLimitWaitMs){
            await this.wait(Math.min(err.retryAfterSeconds*1000,this.maxRateLimitWaitMs));
            continue;
          }
          throw err;
        }
        const err=Error(`GitHub GraphQL: ${payload.errors[0]?.message||'query failed'}`);
        err.code='GITHUB_GRAPHQL_ERROR';
        throw err;
      }
      if(!payload||typeof payload.data!=='object'||payload.data===null)throw Error('Malformed GitHub GraphQL response');
      return payload.data;
    }
  }
  pr(n){if(!Number.isSafeInteger(n)||n<1)throw Error('Invalid PR');return this.request(`/pulls/${n}`);}
  async bindAuthor({claim,signature},{commentId,createdAt}={}){
    if(!Number.isSafeInteger(commentId)||commentId<1||typeof createdAt!=='string'||!Number.isFinite(Date.parse(createdAt)))
      throw Error('Selected claim comment ID and original creation time required');
    if(claim.repository!==this.repository)throw Error('Claim repository mismatch');
    const [pr,comment]=await Promise.all([this.pr(claim.pr),this.request(`/issues/comments/${commentId}`)]);
    if(pr?.number!==claim.pr||pr.base?.repo?.full_name!==this.repository||pr.head?.sha!==claim.head)throw Error('Stale claim');
    if(comment?.id!==commentId||comment.issue_url!==`https://api.github.com/repos/${this.repository}/issues/${claim.pr}`||
       !Number.isSafeInteger(pr.user?.id)||pr.user.id<1||comment.user?.id!==pr.user.id)
      throw Error('Selected comment does not belong to this PR author');
    if(comment.created_at!==createdAt||comment.updated_at!==createdAt||typeof comment.body!=='string'||comment.body.length>20000)
      throw Error('Selected claim comment was edited or its original creation time does not match');
    const match=comment.body.match(/^Open-Mathematics-Claim: ([a-f0-9]{64})\n```json\n([\s\S]+)\n```\s*$/);
    if(!match||match[1]!==digest(claim))throw Error('Selected comment must contain the original signed claim');
    let envelope;
    try{envelope=JSON.parse(match[2]);}catch{throw Error('Selected comment has malformed signed claim JSON');}
    if(!envelope||Object.keys(envelope).length!==2||!Object.hasOwn(envelope,'claim')||!Object.hasOwn(envelope,'signature')||
       typeof signature!=='string'||envelope.signature!==signature||canonical(envelope.claim)!==canonical(claim))
      throw Error('Selected comment signed claim has changed');
    return pr;
  }
  async protection(branch){
    // Ruleset reads need only metadata permission; no administration token in CI.
    const rules=await this.request(`/rules/branches/${encodeURIComponent(branch)}?per_page=100`);
    if(rules.length===100)throw Error('Too many branch rules to audit');
    const sets=await Promise.all([...new Set(rules.map(r=>r.ruleset_id))].map(id=>this.request(`/rulesets/${id}`)));
    if(sets.some(s=>s.enforcement!=='active'||s.bypass_actors?.length))throw Error('Active rules without bypass required');
    if(!rules.some(r=>r.type==='deletion')||!rules.some(r=>r.type==='non_fast_forward')||!rules.some(r=>r.type==='pull_request'))throw Error('PR-only protected branch required');
    const checks=rules.filter(r=>r.type==='required_status_checks');
    return {rulesDigest:digest({rules,sets}),enforce_admins:{enabled:sets.length>0},required_status_checks:{strict:checks.some(r=>r.parameters.strict_required_status_checks_policy),checks:checks.flatMap(r=>r.parameters.required_status_checks.map(c=>({context:c.context,app_id:c.integration_id})))}};
  }
  async checks(head,name){
    if(!/^[a-f0-9]{40}$/.test(head))throw Error('Invalid check head');
    const result=await this.request(`/commits/${head}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest&per_page=100`);
    if(!Number.isSafeInteger(result.total_count)||result.total_count<0||result.total_count>100||
       !Array.isArray(result.check_runs)||result.check_runs.length!==result.total_count)throw Error('Complete check-run snapshot required');
    return result.check_runs;
  }
  async branchHead(branch){const ref=await this.request(`/git/ref/heads/${encodeURIComponent(branch)}`);if(ref.object?.type!=='commit'||!/^[a-f0-9]{40}$/.test(ref.object.sha))throw Error('Canonical commit ref required');return ref.object.sha;}
  commit(sha){if(!/^[a-f0-9]{40}$/.test(sha))throw Error('Invalid merge commit');return this.request(`/git/commits/${sha}`);}
  async canonicalMerge(branch,merge){const c=await this.request(`/compare/${merge}...${encodeURIComponent(branch)}`);return ['ahead','identical'].includes(c.status)&&c.merge_base_commit?.sha===merge;}
  merge(n,head){return this.request(`/pulls/${n}/merge`,{method:'PUT',body:{sha:head,merge_method:'merge'}});}
}

function requireMergePolicy(policy,d,evidenceCheck){
  // Both strict (exact-base) and non-strict (ancestor-snapshot) rulesets are accepted;
  // strictness only selects which base-currency rule the executor enforces.
  if(policy.enforce_admins?.enabled!==true||!policy.required_status_checks||!policy.required_status_checks.checks?.some(c=>c.context==='open-mathematics/finalized'&&c.app_id===d.appId)||!policy.required_status_checks.checks?.some(c=>c.context===evidenceCheck&&c.app_id===d.verifierAppId))throw Error('Protected branch and app-bound checks required');
}

function cacheBySha(read){
 const objects=new Map();
 return sha=>{
  if(!objects.has(sha))objects.set(sha,read(sha));
  return objects.get(sha);
 };
}

// Non-strict ruleset: the live branch may have advanced past the signed base, but
// only along bounded canonical history and without touching the contribution's paths.
async function requireAncestorSnapshot({github,d,prBase,liveHead,message,objects}){
  const [head,base]=await Promise.all([objects.readCommit(d.head),objects.readCommit(d.base)]);
  if(head?.sha!==d.head||head.parents?.length!==1||head.parents[0]?.sha!==d.base||base?.sha!==d.base)throw Error(message);
  const [headTree,baseTree]=await Promise.all([objects.readTree(head.tree?.sha),objects.readTree(base.tree?.sha)]);
  const added=addedContributionPaths(baseTree,headTree);
  if(!added)throw Error(message);
  const current=await ancestorSnapshotCurrent({github,branch:d.branch,signedBase:d.base,prBase,canonicalHead:liveHead,paths:added,
    loadTree:()=>readCommitTree(github,liveHead,objects),upToDateRequired:async()=>false});
  if(!current.ok)throw Error(`${message} (${current.reason})`);
}

function successfulCheck(check,{head,name,appId}){
  return check?.head_sha===head&&check.name===name&&check.app?.id===appId&&check.status==='completed'&&check.conclusion==='success';
}

export function latestCheck(checks,{head,name,appId}){
  const matching=checks.filter(check=>check.head_sha===head&&check.name===name&&check.app?.id===appId);
  if(matching.some(check=>!Number.isSafeInteger(check.id)||check.id<1))throw Error('Invalid check-run identity');
  return matching.reduce((latest,check)=>!latest||check.id>latest.id?check:latest,null);
}

async function waitForMerge({d,github,journal,policy,finalCheck,evidenceCheck,wait,now,verifySnapshot,timeoutMs=120000}){
  const pollMs=2000,deadline=now()+timeoutMs;
  // Without strict status checks GitHub reports an ancestor-based PR as `behind`;
  // the tree-conservation proof after merge replaces the up-to-date requirement.
  // Non-required/optional check failures can also leave GitHub reporting `unstable`
  // even when all required checks pass; PUT /pulls/{pr}/merge still enforces rulesets.
  const stateReady=state=>state==='clean'||state==='unstable'||(!policy.required_status_checks?.strict&&state==='behind');
  const timeout=()=>{throw Error('GitHub merge readiness timed out; finalized approval remains valid for this exact head');};
  const strict=Boolean(policy.required_status_checks?.strict);
  async function snapshot(initialPolicy){
    const current=await github.pr(d.pr);
    if(current.head.sha!==d.head||current.base.ref!==d.branch||(!current.merged&&strict&&current.base.sha!==d.base))throw Error('PR changed before merge');
    if(!current.merged){
      const liveHead=await github.branchHead(d.branch);
      if(liveHead===d.base){
        if(current.base.sha!==d.base)throw Error('PR changed before merge');
      }else{
        if(strict)throw Error('Canonical branch advanced before merge');
        await verifySnapshot(current.base.sha,liveHead,'Canonical branch diverged from signed base before merge');
      }
    }
    // An already merged PR goes straight to credit recovery without another snapshot.
    const currentPolicy=(!current.merged&&initialPolicy)||await github.protection(d.branch);
    requireMergePolicy(currentPolicy,d,evidenceCheck);
    if(canonical(currentPolicy)!==canonical(policy))throw Error('Branch protection changed before merge');
    if(!current.merged&&(current.state!=='open'||current.draft===true||current.mergeable===false))throw Error('PR not mechanically mergeable');
    return current;
  }
  // GitHub's check store and rules engine can lag the successful POST.
  let intentSaved=false;
  for(let attempt=0;attempt<=timeoutMs/pollMs;attempt++){
    if(attempt)await wait(Math.min(pollMs,Math.max(0,deadline-now())));
    if(now()>=deadline)timeout();
    const current=await snapshot(policy);
    if(current.merged)return current;
    const [finalChecks,evidenceChecks]=await Promise.all([
      github.checks(d.head,'open-mathematics/finalized'),github.checks(d.head,evidenceCheck),
    ]);
    const finalBinding={head:d.head,name:'open-mathematics/finalized',appId:d.appId};
    const evidenceBinding={head:d.head,name:evidenceCheck,appId:d.verifierAppId};
    const observed=latestCheck(finalChecks,finalBinding);
    const visible=observed?.id===finalCheck.id&&observed.external_id===d.receiptHash&&successfulCheck(observed,finalBinding);
    const verified=successfulCheck(latestCheck(evidenceChecks,evidenceBinding),evidenceBinding);
    if(now()>=deadline)timeout();
    if(visible&&verified&&current.mergeable===true&&stateReady(current.mergeable_state)){
      // Saving the intent can take several network round trips. GitHub only
      // binds the head on merge, so recheck the target and rules after saving.
      if(!intentSaved){
        await journal.beforeMerge?.(d);
        intentSaved=true;
      }
      const ready=await snapshot();
      if(now()>=deadline)timeout();
      if(ready.merged||(ready.mergeable===true&&stateReady(ready.mergeable_state)))return ready;
    }
  }
  const finalPolicy=await github.protection(d.branch);
  requireMergePolicy(finalPolicy,d,evidenceCheck);
  if(canonical(finalPolicy)!==canonical(policy))throw Error('Branch protection changed before merge');
  timeout();
}
// The caller supplies a chain adapter, never a user-provided verdict. The chain
// adapter must verify successful FINALIZED execution and the exact transaction.
export async function executeDecision({id,chain,github,journal,evidenceCheck='open-mathematics/lean',wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=Date.now,timeoutMs=120000}){
  const d=await chain.finalizedDecision(id);
  if(d.authority!=='genlayer-finalized'||d.leaderOnly!==false||!d.validatorAgreement||d.mode!=='live'||!d.executionSucceeded)throw Error('Finalized independent GenLayer judgment required');
  if(d.repository!==github.repository||d.id!==id)throw Error('Decision identity mismatch');
  if(d.status==='rejected')return {status:'rejected',reason:d.reason};
  if(d.status!=='approved'||d.openChallenges!==0||Date.now()<d.deadline)throw Error('Decision is not executable');
  const pr=await github.pr(d.pr);
  if(pr.head.sha!==d.head||pr.base.ref!==d.branch)throw Error('Stale head or base: reverify and readjudicate');
  const objects={readCommit:cacheBySha(sha=>github.commit(sha)),readTree:cacheBySha(sha=>readCanonicalTree(github,sha))};
  const verifiedSnapshots=new Set();
  async function verifySnapshot(prBase,liveHead,message){
   // The signed base and PR head are fixed for this decision. GitHub can move either base ref.
   const key=JSON.stringify({base:d.base,head:d.head,liveHead,prBase});
   if(verifiedSnapshots.has(key))return;
   await requireAncestorSnapshot({github,d,prBase,liveHead,message,objects});
   verifiedSnapshots.add(key);
  }
  let policy;
  if(!pr.merged){
    const liveHead=await github.branchHead(d.branch);
    if(liveHead===d.base){
      if(pr.base.sha!==d.base)throw Error('Stale head or base: reverify and readjudicate');
    }else{
      policy=await github.protection(d.branch);
      requireMergePolicy(policy,d,evidenceCheck);
      if(policy.required_status_checks.strict)throw Error('Canonical branch advanced: rebase, reverify and sign again');
      await verifySnapshot(pr.base.sha,liveHead,'Canonical branch diverged from signed base: rebase, reverify and sign again');
    }
  }
  policy??=await github.protection(d.branch);
  requireMergePolicy(policy,d,evidenceCheck);
  // checkPublisher owns only this contract's check and must bind its external_id
  // to the receipt hash. It cannot publish the independent verifier's check.
  const finalCheck=await chain.publishFinalCheck(d);
  if(!Number.isSafeInteger(finalCheck?.id)||finalCheck.id<1||typeof d.receiptHash!=='string'||!d.receiptHash||
     finalCheck.external_id!==d.receiptHash||!successfulCheck(finalCheck,{head:d.head,name:'open-mathematics/finalized',appId:d.appId}))
    throw Error('Finalized check does not bind the approved head and receipt');
  await journal.finalizedCheck?.({id:finalCheck.id,head:d.head,receiptHash:d.receiptHash});
  const current=await waitForMerge({d,github,journal,policy,finalCheck,evidenceCheck,wait,now,verifySnapshot,timeoutMs});
  let merged;
  if(current.merged){
    if(journal.ownsMerge&&!journal.ownsMerge(d,current))throw new CanonicalMergeMismatch('PR merged before this claim was approved');
    merged={merged:true,sha:current.merge_commit_sha};
  }else{
    if(current.state!=='open'||current.mergeable!==true)throw Error('PR not mechanically mergeable');
    merged=await github.merge(d.pr,d.head);
  }
  if(!merged.merged||!merged.sha)throw Error('Merge not confirmed');
  // Exact-base merges need [base, head] and an identical tree; non-strict rulesets
  // may also produce [P, head] for a canonical descendant P of the signed base,
  // accepted only with exact tree conservation (P plus the two approved files).
  try{
    await verifyCanonicalMergeCommit({github,...objects,branch:d.branch,headSha:d.head,baseSha:d.base,mergeSha:merged.sha,
      checkCanonicalBranch:false,allowAncestor:!policy.required_status_checks.strict});
  }catch(error){
    if(error instanceof CanonicalMergeMismatch)throw new CanonicalMergeMismatch('Merge commit does not bind approved base and head: '+error.message);
    throw error;
  }
  // GitHub can lag right after the merge this pass made. That stays an ordinary failure: the
  // saved merge intent lets the next pass verify the same merge again. A merge found already
  // made and still not on the branch is a mismatch for an operator.
  const confirmed=await github.pr(d.pr);
  if(!confirmed.merged||confirmed.base.ref!==d.branch||confirmed.head.sha!==d.head||confirmed.merge_commit_sha!==merged.sha||await github.canonicalMerge(d.branch,merged.sha)!==true){
    const message='Merge is not confirmed on the canonical branch';
    throw current.merged?new CanonicalMergeMismatch(message):Error(message);
  }
  await journal.record(id,merged.sha);
  // Persisted journal + on-contract idempotency recover a crash after merge.
  const confirmation=await chain.confirmMerge(id,d.head,merged.sha);
  return {status:confirmation?.creditPending===true?'credit-pending':'credited',mergeCommit:merged.sha};
}
