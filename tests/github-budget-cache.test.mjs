import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {privateKeyToAccount} from 'viem/accounts';
import {GitHub,executeDecision} from '../src/github.mjs';
import {clearCanonicalCaches,isCanonicalAncestor,readCanonicalTree} from '../src/canonical-ancestor.mjs';
import {clearBuildPlanCache,openBuildPlan} from '../github/open-build-plan.mjs';
import {
  WAIT_FOR_PREVERIFY,clearPreverifyCaches,preverifyBeforeStart,preverifyHoldProbe,preverifyPendingReader,
} from '../github/preverify-cache.mjs';
import {message} from '../src/security.mjs';
import {sha256} from '../src/open-research.mjs';

const sha=ch=>ch.repeat(40);
const idSha=n=>n.toString(16).padStart(40,'0');

function mockClient(handler,{repository='owned/research',token='tok'}={}){
  return new GitHub({
    repository,token,
    fetcher:async(url,options)=>{
      if(url==='https://api.github.com/graphql'){
        const data=await handler('graphql',options);
        return Response.json({data});
      }
      const path=url.split('/repos/'+repository)[1];
      const result=await handler(path,options);
      return result instanceof Response?result:Response.json(result);
    },
  });
}

test('GitHub siteCounts classifies all REST route templates without PII and preserves usage/requestCounts',async()=>{
  const h=sha('a'),b=sha('b');
  const github=mockClient(async(path,opts)=>{
    if(path.startsWith('/git/trees/'))return {sha:h,truncated:false,tree:[]};
    if(path.startsWith('/git/blobs/'))return {sha:h,size:0,encoding:'base64',content:''};
    if(path.startsWith('/compare/'))return {status:'behind',behind_by:1,ahead_by:0};
    return {ok:true,method:opts?.method};
  });
  await github.request('/pulls/42');
  await github.request('/pulls?state=open&per_page=100');
  await github.request('/issues/42/comments?per_page=100');
  await github.request('/issues/comments/999');
  await github.request('/contents/index.json?ref=evidence');
  await github.request('/contents/research/submissions/secret-user-slug.json?ref='+h);
  await github.request('/contents/contributions/foo.json',{method:'PUT',body:{}});
  await github.request('/git/ref/heads/research');
  await github.request(`/compare/${b}...${h}`);
  await github.request(`/git/trees/${h}?recursive=1`);
  await github.request(`/git/blobs/${h}`);
  await github.request('/actions/artifacts?name=open-preverify-123&per_page=5');
  await github.request('/actions/artifacts?per_page=100&page=1');
  await github.request('/actions/workflows/preverify.yml/runs?status=in_progress&per_page=100');
  await github.request('/actions/runs/555/artifacts?per_page=100');
  await github.request('/rules/branches/research?per_page=100');
  await github.request('/rulesets/7');
  await github.request(`/commits/${h}/check-runs?check_name=open-mathematics%2Flean&filter=latest&per_page=100`);
  await github.request('/pulls/42/merge',{method:'PUT',body:{}});

  const sites=github.siteCounts();
  assert.deepEqual(Object.keys(sites),[...Object.keys(sites)].sort());
  assert.deepEqual(sites,{
    'actions.artifacts.byName':1,
    'actions.artifacts.page':1,
    'actions.runs':2,
    'checks.get':1,
    'contents.evidence.get':1,
    'contents.submission.get':1,
    'contents.write':1,
    'git.blob':1,
    'git.compare':1,
    'git.ref':1,
    'git.tree':1,
    'issues.comments.get':1,
    'issues.comments.list':1,
    'other':1,
    'pulls.get':1,
    'pulls.list':1,
    'rules':2,
  });
  // Zero contributor PII or dynamic IDs in site keys.
  assert.equal(Object.keys(sites).some(k=>k.includes('secret')||k.includes('42')||k.includes('999')),false);
  // Existing usage() and requestCounts() remain backwards-compatible.
  assert.deepEqual(github.usage(),{requests:19});
  assert.equal(github.requestCounts().pulls,3);
  assert.equal(github.requestCounts().write,2);
  assert.equal(github.requestCounts().evidence,2);
  assert.equal(github.requestCounts().actions,4);
  assert.equal(github.requestCounts().git,4);
  assert.equal(github.requestCounts().other,4);
});

test('GitHub withScope isolates concurrent async scopes via AsyncLocalStorage',async()=>{
  const github=mockClient(async path=>{
    await new Promise(r=>setTimeout(r,5));
    return path==='graphql'?{viewer:{login:'bot'}}:{ok:true};
  });
  await github.request('/pulls/1');
  await Promise.all([
    github.withScope('scan',async()=>{
      await github.request('/pulls?state=open');
      await github.graphql('query { viewer { login } }');
      await github.request('/issues/1/comments');
    }),
    github.withScope('start',async()=>{
      await github.request('/contents/index.json?ref=evidence');
      await github.request('/git/ref/heads/research');
    }),
  ]);
  assert.deepEqual(github.scopeCounts(),{scan:3,start:2});
  assert.deepEqual(github.usage(),{requests:5});
  assert.equal(github.requestCounts().graphql,1);
});

test('waitForMerge calls protection() at most twice across multiple 2s polls',async()=>{
  const head=sha('a'),base=sha('b'),merge=sha('c');
  const receiptHash='0x'+'d'.repeat(64);
  const finalCheck={id:42,name:'open-mathematics/finalized',head_sha:head,app:{id:123},
    external_id:receiptHash,status:'completed',conclusion:'success'};
  const evidenceCheck={id:41,name:'open-mathematics/evidence',head_sha:head,app:{id:456},
    status:'completed',conclusion:'success'};
  const policy={rulesDigest:'orig',enforce_admins:{enabled:true},required_status_checks:{strict:true,
    checks:[{context:finalCheck.name,app_id:123},{context:evidenceCheck.name,app_id:456}]}};

  let polls=0,protectionCalls=0,merged=0,elapsed=0;
  const github={
    repository:'owned/research',
    pr:async()=>({state:'open',merged:merged>0,head:{sha:head},base:{sha:base,ref:'research'},
      mergeable:true,mergeable_state:polls<5?'blocked':'clean',merge_commit_sha:merged?merge:null}),
    branchHead:async()=>base,
    protection:async()=>{protectionCalls++;return structuredClone(policy);},
    checks:async(_,name)=>{
      if(name===finalCheck.name){polls++;return polls<5?[]:[structuredClone(finalCheck)];}
      return [structuredClone(evidenceCheck)];
    },
    merge:async()=>{merged++;return {merged:true,sha:merge};},
    commit:async s=>s===head?{sha:s,parents:[{sha:base}],tree:{sha:sha('e')}}:{sha:s,parents:[{sha:base},{sha:head}],tree:{sha:sha('e')}},
    canonicalMerge:async()=>true,
  };
  const decision={id:'claim',repository:'owned/research',pr:7,head,base,branch:'research',
    authority:'genlayer-finalized',leaderOnly:false,validatorAgreement:true,mode:'live',executionSucceeded:true,
    status:'approved',openChallenges:0,deadline:0,appId:123,verifierAppId:456,receiptHash};
  const chain={
    finalizedDecision:async()=>decision,
    publishFinalCheck:async()=>structuredClone(finalCheck),
    confirmMerge:async()=>({}),
  };
  const res=await executeDecision({
    id:decision.id,chain,github,evidenceCheck:evidenceCheck.name,
    journal:{record:async()=>{}},
    wait:async ms=>{elapsed+=ms;},now:()=>elapsed,
  });
  assert.equal(res.status,'credited');
  assert.equal(polls,6);
  assert.equal(protectionCalls,2,'only entry + final pre-merge snapshot');
});

test('readCanonicalTree caches up to 16 immutable trees, isolates clones, evicts LRU and skips errors',async()=>{
  clearCanonicalCaches();
  let calls=0,failNext=false;
  const github=mockClient(path=>{
    calls++;
    const treeSha=path.match(/^\/git\/trees\/([a-f0-9]{40})\?recursive=1$/)?.[1];
    if(failNext){failNext=false;return new Response('',{status:502});}
    return {sha:treeSha,truncated:false,tree:[{type:'blob',path:'README.md',sha:sha('1')}]};
  });

  // Error is never cached.
  failNext=true;
  await assert.rejects(readCanonicalTree(github,idSha(1)),/GitHub 502/);
  const t1=await readCanonicalTree(github,idSha(1));
  assert.equal(calls,2);
  // Clone isolation: mutating returned tree does not corrupt cache.
  t1.tree.pop();
  const t1Again=await readCanonicalTree(github,idSha(1));
  assert.equal(t1Again.tree.length,1);
  assert.equal(calls,2);

  // Fill 16 entries (idSha(1)..idSha(16)), touch idSha(1) so idSha(2) becomes LRU.
  for(let i=2;i<=16;i++)await readCanonicalTree(github,idSha(i));
  assert.equal(calls,17);
  await readCanonicalTree(github,idSha(1));
  assert.equal(calls,17);
  // 17th entry evicts idSha(2).
  await readCanonicalTree(github,idSha(17));
  assert.equal(calls,18);
  await readCanonicalTree(github,idSha(1));
  assert.equal(calls,18,'idSha(1) remained in cache');
  // Clear caches forces re-read (note: GitObjectCache in GitHub still caches immutable trees, so use a fresh tree check).
  clearCanonicalCaches();
  const beforeCached=github.requestCounts().cached;
  await readCanonicalTree(github,idSha(1));
  assert.equal(github.requestCounts().cached,beforeCached+1);
});

test('isCanonicalAncestor caches true and definitive false, never caches 404 or 5xx, and respects clearCanonicalCaches',async()=>{
  clearCanonicalCaches();
  let calls=0;
  const responses=new Map();
  const github=mockClient(path=>{
    calls++;
    const fn=responses.get(path);
    if(!fn)throw Error('unexpected '+path);
    return fn();
  });

  const base=idSha(100),head=idSha(101),diverged=idSha(102),missing=idSha(103),flaky=idSha(104);
  responses.set(`/compare/${base}...${head}`,()=>({
    status:'ahead',behind_by:0,ahead_by:1,base_commit:{sha:base},merge_base_commit:{sha:base},commits:[{sha:head}],
  }));
  responses.set(`/compare/${diverged}...${head}`,()=>({
    status:'diverged',behind_by:2,ahead_by:1,merge_base_commit:{sha:idSha(99)},
  }));
  responses.set(`/compare/${missing}...${head}`,()=>new Response('',{status:404}));
  let flakyCount=0;
  responses.set(`/compare/${flaky}...${head}`,()=>{
    flakyCount++;
    if(flakyCount===1)return new Response('',{status:503});
    return {status:'behind',behind_by:3,ahead_by:0,merge_base_commit:{sha:head}};
  });

  // True result cached.
  assert.equal(await isCanonicalAncestor(github,base,head),true);
  assert.equal(await isCanonicalAncestor(github,base,head),true);
  assert.equal(calls,1);

  // Definitive false result cached (not even cached by GitObjectCache, so this proves canonical-ancestor cache works).
  assert.equal(await isCanonicalAncestor(github,diverged,head),false);
  assert.equal(await isCanonicalAncestor(github,diverged,head),false);
  assert.equal(calls,2);

  // 404 returns false but is NOT cached.
  assert.equal(await isCanonicalAncestor(github,missing,head),false);
  assert.equal(await isCanonicalAncestor(github,missing,head),false);
  assert.equal(calls,4);

  // 503 throws and is NOT cached; subsequent definitive false IS cached.
  await assert.rejects(isCanonicalAncestor(github,flaky,head),/GitHub 503/);
  assert.equal(await isCanonicalAncestor(github,flaky,head),false);
  assert.equal(await isCanonicalAncestor(github,flaky,head),false);
  assert.equal(calls,6);

  // clearCanonicalCaches drops cached definitive false.
  clearCanonicalCaches();
  assert.equal(await isCanonicalAncestor(github,diverged,head),false);
  assert.equal(calls,7);
});

test('openBuildPlan caches verified immutable plans per client and never caches errors/doubt',async()=>{
  clearBuildPlanCache();
  const account=privateKeyToAccount('0x'+'37'.repeat(32));
  const createdAt='2026-11-23T21:00:00.000Z';
  const record={
    schema_version:3,problem:'p-vs-np',kind:'research-note',title:'A supported limitation in the proposed reduction',
    claim:'This note identifies a specific missing assumption in a proposed reduction and explains its consequences.',
    novelty:'The note isolates a previously unstated premise; it makes no formal verification or discovery claim.',
    prior_art:[],research_direction:'Assumptions and limits of proposed reductions',
    provenance:{mode:'extension',sources:[],discovery_basis:'This is a controlled integration fixture, with no exhaustive literature search or mathematical priority claim.'},
    evidence:{kind:'research-note',artifact_path:'research/notes/example.md',reproduce:'Read the argument and inspect its explicit assumptions and references.'},
    dependencies:[],attribution:{wallet:account.address,contributions:'The test author wrote this bounded, explicitly nonformal argument.'},
    limitations:'This is not a formal theorem or a solution to P versus NP and promises no points.',
  };
  const bytes=Buffer.from(JSON.stringify(record,null,2)+'\n');
  const problem={
    descriptor:{id:'p-vs-np',protocol:{commit:'a'.repeat(40)}},policyHash:'b'.repeat(64),
    deployment:{origin:'https://example.test',chainId:61999,problem:'p-vs-np',repository:'owner/problem',branch:'research',contract:'0x'+'1'.repeat(40)},
  };
  const claim={
    version:4,domain:problem.deployment.origin,chainId:61999,problem:'p-vs-np',repository:'owner/problem',pr:22,
    head:'c'.repeat(40),base:'d'.repeat(40),branch:'research',contract:problem.deployment.contract,policy:problem.policyHash,
    submission_path:'research/submissions/example.json',submission_hash:sha256(bytes),wallet:account.address,
    nonce:'e'.repeat(32),expires:Date.parse(createdAt)+540000,protocol_commit:problem.descriptor.protocol.commit,
  };
  const candidate={commentId:55,claim,createdAt,envelope:{claim,signature:await account.signMessage({message:message(claim)})}};
  const blob={
    type:'file',path:claim.submission_path,sha:createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
    size:bytes.length,encoding:'base64',content:bytes.toString('base64'),
  };

  let calls=0,failOnce=true;
  const github={
    repository:problem.deployment.repository,
    request:async()=>{
      calls++;
      if(failOnce){failOnce=false;throw Error('GitHub 502');}
      return blob;
    },
  };

  // Error returns doubt and is NOT cached.
  assert.deepEqual(await openBuildPlan({github,problem,candidate,authorId:17}),{needs_lean:true});
  assert.equal(calls,1);

  // Verified plan is cached on the same client.
  const first=await openBuildPlan({github,problem,candidate,authorId:17});
  assert.deepEqual(first,{needs_lean:false});
  assert.equal(calls,2);
  first.needs_lean=true; // caller mutation cannot poison cache
  assert.deepEqual(await openBuildPlan({github,problem,candidate,authorId:17}),{needs_lean:false});
  assert.equal(calls,2);

  // clearBuildPlanCache forces a fresh fetch.
  clearBuildPlanCache();
  assert.deepEqual(await openBuildPlan({github,problem,candidate,authorId:17}),{needs_lean:false});
  assert.equal(calls,3);
});

test('preverifyPendingReader defaults to 45s TTL',async()=>{
  let now=0,lists=0;
  const pending=preverifyPendingReader({
    github:{pr:async()=>({user:{id:17}})},
    now:()=>now,
    list:async()=>{lists++;return {prs:new Map(),comments:new Set(),sweeps:new Set(),ok:true};},
  });
  const item={id:'c1',commentId:10,claim:{pr:12}};
  assert.equal(await pending(item),false);
  assert.equal(lists,1);
  now=44_999;
  assert.equal(await pending(item),false);
  assert.equal(lists,1);
  now=45_000;
  assert.equal(await pending(item),false);
  assert.equal(lists,2);
});

test('preverifyHoldProbe and preverifyBeforeStart support short-TTL memoization without caching stale artifacts as fresh',async()=>{
  clearPreverifyCaches();
  let now=10_000,listCalls=0,running=true;
  const artifacts=[];
  const held=preverifyHoldProbe({
    github:{repository:'owned/research'},
    pending:async()=>running,
    listArtifacts:async()=>{listCalls++;return artifacts;},
    ttlMs:30_000,
    now:()=>now,
  });
  const candidate={id:'claim-1',commentId:7,claim:{pr:12,head:sha('a')}};
  assert.equal(await held(candidate),true);
  assert.equal(listCalls,1);
  now+=29_999;
  assert.equal(await held(candidate),true);
  assert.equal(listCalls,1,'memoized within 30s TTL');
  now+=1;
  artifacts.push({id:1,name:'open-preverify-claim-1'});
  assert.equal(await held(candidate),false,'re-checked after TTL expiry');
  assert.equal(listCalls,2);

  // If pending becomes false during TTL window, releases immediately.
  artifacts.length=0;
  assert.equal(await held(candidate),true);
  assert.equal(listCalls,3);
  running=false;
  assert.equal(await held(candidate),false);
  assert.equal(listCalls,3);

  // preverifyBeforeStart short-TTL memoizes WAIT_FOR_PREVERIFY only, never stale artifacts as fresh.
  let reqs=0;
  const github={
    repository:'owned/research',
    request:async()=>{reqs++;throw Error('GitHub 503');},
  };
  const problem={policy:{version:7},deployment:{repository:'owned/research'}};
  const env={OPEN_INTAKE_SINCE:'2026-12-01T00:00:00Z'};
  const r1=await preverifyBeforeStart({savedReport:null,env,github,problem,candidate,authorId:17,ttlMs:30_000,now:()=>now});
  assert.equal(r1,WAIT_FOR_PREVERIFY);
  assert.equal(reqs,1);
  now+=15_000;
  const r2=await preverifyBeforeStart({savedReport:null,env,github,problem,candidate,authorId:17,ttlMs:30_000,now:()=>now});
  assert.equal(r2,WAIT_FOR_PREVERIFY);
  assert.equal(reqs,1,'WAIT_FOR_PREVERIFY memoized within TTL');
  now+=15_000;
  const r3=await preverifyBeforeStart({savedReport:null,env,github,problem,candidate,authorId:17,ttlMs:30_000,now:()=>now});
  assert.equal(r3,WAIT_FOR_PREVERIFY);
  assert.equal(reqs,2,'re-checked after TTL expiry');
});
