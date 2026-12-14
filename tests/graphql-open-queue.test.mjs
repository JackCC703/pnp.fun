import test from 'node:test';
import assert from 'node:assert/strict';
import {privateKeyToAccount} from 'viem/accounts';
import {GitHub} from '../src/github.mjs';
import {digest,message} from '../src/security.mjs';
import {GRAPHQL_PR_PAGE,MAX_OPEN_PR_PAGES,lazyOpenPullRequests,listOpenPullRequests,openQueuePageLimit,selectOpenClaim} from '../github/open-select.mjs';
import {resolvePreverifyCandidate} from '../github/open-preverify.mjs';
import {notifySupersededOpenClaims} from '../github/open-worker.mjs';
import {recoverResearchOperation,temporaryResearchFailure} from '../github/research-recovery.mjs';

const WALLET_KEY='0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const WALLET=privateKeyToAccount(WALLET_KEY);
const REPO='MuncleUscles/verified-ethereum';
const CONTRACT='0x10092E065eA4cdbc29Be45Fc832E987b12192899';
const POLICY='897e6fc105cd4187dc981d79d70cecb2de2982fd238c380297e7de9861286980';
const PROTO='943d19bb677c98d77d6f5166b78dde75475edea5';
const BASE='a'.repeat(40);
const HEAD='b'.repeat(40);
const CREATED='2026-12-08T08:00:00Z';
const AUTHOR_ID=777001;

function problemFixture(){
 const policy={version:7,problem:'verified-ethereum',repository:REPO,branch:'research'};
 const deployment={protocolVersion:6,problem:'verified-ethereum',chainId:61999,repository:REPO,branch:'research',
  contract:CONTRACT,origin:'https://pnp.fun',policyHash:POLICY,appId:1,verifierAppId:2};
 return {
  policyHash:POLICY,
  policy,
  descriptor:{schemaVersion:5,id:'verified-ethereum',repository:REPO,branch:'research',configBranch:'main',
   protocol:{repository:'MuncleUscles/pnp.fun',commit:PROTO}},
  deployment,
 };
}

async function signClaimComment({pr,commentId,head=HEAD,base=BASE,slug=`claim-${pr}`}){
 const claim={
  version:4,domain:'https://pnp.fun',chainId:61999,problem:'verified-ethereum',repository:REPO,
  pr,head,base,branch:'research',contract:CONTRACT,policy:POLICY,
  submission_path:`research/submissions/${slug}.json`,
  submission_hash:'c'.repeat(64),
  wallet:WALLET.address,nonce:'1'.repeat(32),
  expires:Date.parse(CREATED)+300_000,
  protocol_commit:PROTO,
 };
 const signature=await WALLET.signMessage({message:message(claim)});
 const body=`Open-Mathematics-Claim: ${digest(claim)}\n\`\`\`json\n${JSON.stringify({claim,signature},null,2)}\n\`\`\``;
 return {claim,body,createdAt:CREATED};
}

const expandedTracks=['post-quantum-signatures','keccak-proving','pq-theory'];
test('only the five formal ETHPQ queues scan up to 2,000 pull requests',()=>{
 assert.equal(openQueuePageLimit(REPO),20);
 assert.equal(openQueuePageLimit('MuncleUscles/pq-evm-blueprints'),20);
 for(const track of expandedTracks){
  assert.equal(openQueuePageLimit('MuncleUscles/'+track),20);
  assert.equal(openQueuePageLimit('Other/'+track),5);
 }
 assert.equal(openQueuePageLimit('MuncleUscles/pq-ratchets'),5);
 assert.equal(openQueuePageLimit('Other/verified-ethereum'),5);
});

for(const [total,pr,pages] of [[120,115,3],[623,1,13],[623,623,13],[1651,1007,34]])
test(`selection, sweep and offset find a funded claim on PR #${pr} of ${total} in ${pages} GraphQL pages each`,async()=>{
 const problem=problemFixture();
 const target=await signClaimComment({pr,commentId:90115});
 const restCalls=[],gqlPerScan=[];
 let gqlCalls=0;

 const nodes=Array.from({length:total},(_,idx)=>{
  const n=idx+1;
  const comments=n===pr?[{
   databaseId:90115,body:target.body,createdAt:target.createdAt,updatedAt:target.createdAt,
   author:{__typename:'User',databaseId:AUTHOR_ID},
  }]:[{
   databaseId:80000+n,body:'Open-Mathematics-Check',createdAt:CREATED,updatedAt:CREATED,
   author:{__typename:'User',databaseId:AUTHOR_ID},
  }];
  return {
   databaseId:5000+n,number:n,state:'OPEN',isDraft:n===2,mergeable:'MERGEABLE',
   createdAt:new Date(Date.parse(CREATED)+idx*1000).toISOString(),
   baseRefName:'research',baseRefOid:BASE,headRefOid:HEAD,
   author:{__typename:'User',databaseId:AUTHOR_ID},
   comments:{pageInfo:{hasNextPage:false},nodes:comments},
  };
 });

 const fetcher=async(url,init)=>{
  if(url==='https://api.github.com/graphql'){
   gqlCalls++;
   const {variables}=JSON.parse(init.body);
   if(!gqlPerScan.length||!variables.cursor)gqlPerScan.push(0);
   gqlPerScan[gqlPerScan.length-1]++;
   assert.equal(variables.size,GRAPHQL_PR_PAGE);
   const start=variables.cursor?Number(variables.cursor.slice(4)):0;
   const slice=nodes.slice(start,start+variables.size);
   const hasNextPage=start+variables.size<nodes.length;
   return new Response(JSON.stringify({data:{repository:{pullRequests:{
    pageInfo:{hasNextPage,endCursor:hasNextPage?`cur-${start+variables.size}`:null},
    nodes:slice,
   }}}}),{status:200});
  }
  const rel=url.replace(`https://api.github.com/repos/${REPO}`,'');
  restCalls.push(rel);
  if(rel==='/git/ref/heads/research')return new Response(JSON.stringify({object:{type:'commit',sha:BASE}}),{status:200});
  if(rel==='/pulls/'+pr)return new Response(JSON.stringify({
   number:pr,state:'open',merged:false,draft:false,mergeable:true,
   user:{id:AUTHOR_ID},head:{sha:HEAD},base:{ref:'research',sha:BASE,repo:{full_name:REPO}},
  }),{status:200});
  if(rel.startsWith('/actions/artifacts'))return new Response(JSON.stringify({total_count:0,artifacts:[]}),{status:200});
  throw Error(`Unexpected REST call: ${rel}`);
 };

 const github=new GitHub({repository:REPO,token:'ghs_test_token',fetcher});
 const selected=await selectOpenClaim({
  github,problem,eventName:'schedule',readEvidence:async()=>null,intake:{has:async()=>true},
 });
 assert.equal(selected?.commentId,90115);
 assert.equal(GRAPHQL_PR_PAGE,50);
 assert.equal(gqlCalls,pages);
 assert.equal(restCalls.filter(r=>r.includes('/comments')||r.startsWith('/pulls?')).length,0,'zero REST /pulls list or /comments scans');

 const preverify=await resolvePreverifyCandidate({
  github,problem,env:{PREVERIFY_OFFSET:'0'},eventName:'workflow_dispatch',
  readEvidence:async()=>null,intake:{has:async()=>true},
 });
 assert.equal(preverify?.candidate?.commentId,90115);
 const swept=await resolvePreverifyCandidate({
  github,problem,env:{},eventName:'schedule',readEvidence:async()=>null,intake:{has:async()=>true},
  sweep:{pending:async()=>false,state:async()=>({verified:new Set(),attempted:new Set(),retryable:new Set()})},
 });
 assert.equal(swept?.candidate?.commentId,90115);
 assert.deepEqual(gqlPerScan,[pages,pages,pages]);
 assert.equal(restCalls.filter(r=>r.includes('/comments')||r.startsWith('/pulls?')).length,0);

 const lazy=await selectOpenClaim({
  github,problem,eventName:'schedule',readEvidence:async()=>null,intake:{has:async()=>true},listPulls:lazyOpenPullRequests,
 });
 assert.equal(lazy?.commentId,selected.commentId);
 assert.equal(gqlPerScan.at(-1),Math.ceil(pr/GRAPHQL_PR_PAGE));
});

const queueNode=(number,second=number)=>({databaseId:5000+number,number,state:'OPEN',baseRefName:'research',
 createdAt:new Date(Date.parse(CREATED)+second*1000).toISOString(),comments:{pageInfo:{hasNextPage:false},nodes:[]}});
const queuePage=(nodes,endCursor=null)=>({repository:{pullRequests:{nodes,pageInfo:{hasNextPage:Boolean(endCursor),endCursor}}}});
const queueNumbers=listing=>Array.fromAsync(listing,item=>item.number);

for(const track of expandedTracks)
test(track+' reaches PR 501 lazily and keeps REST fallback at five pages',async()=>{
 const repository='MuncleUscles/'+track,limit=openQueuePageLimit(repository);
 let pages=0,rest=0;
 const github={repository,token:'t',graphql:async(_query,{name,cursor,size})=>{
  assert.equal(name,track);
  pages++;
  const start=Number(cursor),end=Math.min(start+size,501);
  return queuePage(Array.from({length:end-start},(_,i)=>queueNode(start+i+1)),end<501?String(end):null);
 }};
 const listing=lazyOpenPullRequests(github,'research',limit);
 for await(const pr of listing){assert.equal(pr.number,1);break;}
 assert.equal(pages,1);
 assert.deepEqual(await queueNumbers(listing),Array.from({length:501},(_,i)=>i+1));
 assert.equal(pages,11);
 const fallback={repository,request:async()=>{
  const start=100*rest++;
  return Array.from({length:100},(_,i)=>({number:start+i+1,created_at:CREATED}));
 }};
 const warnings=[];
 const oldest=await queueNumbers(lazyOpenPullRequests(fallback,'research',limit,{log:{warn:s=>warnings.push(s)}}));
 assert.equal(oldest.length,500);
 assert.equal(rest,5);
 assert.match(warnings[0],/REST fallback limited to the oldest 500/);
});

test('lazy scans replay an early exit, carry tied creation times over multiple pages and share a single continuation',async()=>{
 const cursors=[],messages=[];
 const github={token:'t',repository:REPO,graphql:async(_query,{cursor})=>{
  cursors.push(cursor);
  if(cursor===null)return queuePage([null,queueNode(1),queueNode(7,2)],'a');
  if(cursor==='a')return queuePage([queueNode(6,2)],'b');
  return queuePage([queueNode(2,2),queueNode(3,3)]);
 }};
 const listing=lazyOpenPullRequests(github,'research',10,{log:{log:line=>messages.push(line)}});
 assert.deepEqual(cursors,[]);
 for await(const item of listing){assert.equal(item.number,1);break;}
 assert.deepEqual(cursors,[null]);
 assert.match(messages[0],/waited \d+ ms for 1 page read this scan/);
 const results=await Promise.all([queueNumbers(listing),queueNumbers(listing)]);
 assert.deepEqual(results,[[1,2,6,7,3],[1,2,6,7,3]]);
 assert.deepEqual(await queueNumbers(listing),results[0]);
 assert.deepEqual(cursors,[null,'a','b']);
});

test('lazy pages use separate read-ahead keys for smaller retries and cursors, and validate data before reuse',async()=>{
 const keys=[],asked=[],cache=new Map();
 const github={token:'t',repository:REPO,graphql:async(_query,{cursor,size})=>{
  asked.push([cursor,size]);
  if(size>25)throw Error('GitHub 504');
  return cursor?queuePage([queueNode(3)]):queuePage([queueNode(1),queueNode(2)],'next');
 }};
 const readPage=async(key,load,valid)=>{
  keys.push(key);
  if(cache.has(key))return cache.get(key);
  const data=await load();
  assert.equal(valid(data),true);
  assert.equal(valid(queuePage(null)),false);
  cache.set(key,data);
  return data;
 };
 const scan=()=>queueNumbers(lazyOpenPullRequests(github,'research',10,{readPage,log:{warn(){}}}));
 assert.deepEqual(await scan(),[1,2,3]);
 assert.equal(new Set(keys).size,3);
 assert.deepEqual(await scan(),[1,2,3]);
 assert.deepEqual(asked,[[null,50],[null,25],['next',25],[null,50]]);
});

test('lazy scans discard the pending boundary and skip already visited PRs on a late REST fallback',async()=>{
 const warnings=[];
 const github={token:'t',repository:REPO,graphql:async(_query,{cursor})=>{
  if(cursor)throw Error('GitHub 403');
  return queuePage([queueNode(1),queueNode(2)],'next');
 },request:async()=>[3,1,4].map(number=>({number,id:number,created_at:CREATED}))};
 const listing=lazyOpenPullRequests(github,'research',10,{log:{warn:line=>warnings.push(line)}});
 assert.deepEqual(await queueNumbers(listing),[1,3,4]);
 assert.match(warnings[0],/GraphQL listing failed/);
 assert.match(warnings[1],/REST fallback limited to the oldest 500/);
});

test('lazy scans fail closed on malformed pages and propagate rate limits without falling back',async()=>{
 const github={token:'t',repository:REPO,graphql:async()=>queuePage(null),request:async()=>assert.fail('unexpected REST')};
 const scan=client=>queueNumbers(lazyOpenPullRequests(client,'research',1,{log:{warn(){}}}));
 await assert.rejects(scan(github),/Malformed PR queue/);
 await assert.rejects(scan({request:async()=>null}),/Malformed PR queue/);
 const limited=Object.assign(Error('GitHub 429'),{code:'GITHUB_RATE_LIMIT'});
 await assert.rejects(scan({...github,graphql:async()=>{throw limited;}}),err=>err===limited);
});

test('listOpenPullRequests falls back to REST comments only for PRs with >100 comments, and notifySupersededOpenClaims lists over REST',async()=>{
 const problem=problemFixture();
 const NEW_HEAD='d'.repeat(40);
 const colliding=await signClaimComment({pr:5,commentId:9005,slug:'shared-slug'});
 const restCalls=[];
 let gql=0;

 const fetcher=async(url,init)=>{
  if(url==='https://api.github.com/graphql'){
   gql++;
   return new Response(JSON.stringify({data:{repository:{pullRequests:{
    pageInfo:{hasNextPage:false,endCursor:null},
    nodes:[
     {
      databaseId:501,number:1,state:'OPEN',isDraft:false,mergeable:'MERGEABLE',
      createdAt:CREATED,baseRefName:'research',baseRefOid:BASE,headRefOid:HEAD,
      author:{__typename:'User',databaseId:AUTHOR_ID},
      comments:{pageInfo:{hasNextPage:true},nodes:[]},
     },
     {
      databaseId:505,number:5,state:'OPEN',isDraft:false,mergeable:'MERGEABLE',
      createdAt:'2026-12-08T08:05:00Z',baseRefName:'research',baseRefOid:BASE,headRefOid:HEAD,
      author:{__typename:'User',databaseId:AUTHOR_ID},
      comments:{pageInfo:{hasNextPage:false},nodes:[
       {databaseId:9005,body:colliding.body,createdAt:colliding.createdAt,updatedAt:colliding.createdAt,
        author:{__typename:'User',databaseId:AUTHOR_ID}},
      ]},
     },
    ],
   }}}}),{status:200});
  }
  const rel=url.replace(`https://api.github.com/repos/${REPO}`,'');
  restCalls.push(`${init?.method||'GET'} ${rel}`);
  if(rel==='/git/ref/heads/research')return new Response(JSON.stringify({object:{type:'commit',sha:BASE}}),{status:200});
  if(rel.startsWith('/issues/1/comments?'))return new Response(JSON.stringify([]),{status:200});
  // The post-merge notifier reads the newest pull requests and their comments over REST.
  if(rel.startsWith('/pulls?state=open&base=research&'))return new Response(JSON.stringify([
   {number:5,state:'open',created_at:'2026-12-08T08:05:00Z',user:{id:AUTHOR_ID},base:{ref:'research',sha:BASE},head:{sha:HEAD}},
   {number:1,state:'open',created_at:CREATED,user:{id:AUTHOR_ID},base:{ref:'research',sha:BASE},head:{sha:HEAD}},
  ]),{status:200});
  if(rel==='/issues/5/comments?per_page=100'&&(init?.method||'GET')==='GET')return new Response(JSON.stringify([
   {id:9005,body:colliding.body,created_at:colliding.createdAt,updated_at:colliding.createdAt,user:{id:AUTHOR_ID,type:'User'},
    issue_url:`https://api.github.com/repos/${REPO}/issues/5`}]),{status:200});
  if(rel==='/pulls/5')return new Response(JSON.stringify({
   number:5,state:'open',merged:false,draft:false,mergeable:true,
   user:{id:AUTHOR_ID},head:{sha:HEAD},base:{ref:'research',sha:BASE,repo:{full_name:REPO}},
  }),{status:200});
  if(rel==='/issues/5/comments'&&init?.method==='POST')return new Response(JSON.stringify({id:99999}),{status:201});
  throw Error(`Unexpected REST call: ${init?.method||'GET'} ${rel}`);
 };

 const github=new GitHub({repository:REPO,token:'ghs_test_token',fetcher});
 const selected=await selectOpenClaim({
  github,problem,eventName:'schedule',readEvidence:async()=>null,intake:{has:async()=>true},
 });
 assert.equal(selected?.commentId,9005);
 assert.deepEqual(restCalls.filter(c=>c.includes('/comments?')),['GET /issues/1/comments?per_page=100&page=1'],
  'only PR #1 (hasNextPage=true) used REST comment pagination; PR #5 used inline GraphQL comments');
 const gqlAfterSelect=gql;

 const notified=await notifySupersededOpenClaims({
  github,problem,mergedPrNumber:99,newCanonicalHead:NEW_HEAD,
  readEvidence:async()=>null,mergedPaths:['research/submissions/shared-slug.json'],
 });
 assert.deepEqual(notified,[{pr:5,commentId:9005,reason:'slug-collision'}]);
 assert.equal(gqlAfterSelect,gql,'the notifier makes no GraphQL query');
 assert.deepEqual(restCalls.filter(c=>c.startsWith('GET /pulls?')),['GET /pulls?state=open&base=research&per_page=100&page=1']);
});

test('GitHub 403 with x-ratelimit-remaining: 0 is classified as GITHUB_RATE_LIMIT temporary failure and retried within budget',async()=>{
 let calls=0;
 const resetEpoch=Math.floor(Date.now()/1000)+5;
 const fetcher=async()=>{
  calls++;
  if(calls===1){
   return new Response(JSON.stringify({message:'API rate limit exceeded for installation'}),{
    status:403,
    headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(resetEpoch)},
   });
  }
  return new Response(JSON.stringify({ok:true}),{status:200});
 };
 const github=new GitHub({repository:REPO,token:'ghs_test_token',fetcher});

 let caught;
 try{await github.request('/pulls/1');}catch(err){caught=err;}
 assert.equal(caught?.message,'GitHub 403');
 assert.equal(caught?.code,'GITHUB_RATE_LIMIT');
 assert.equal(temporaryResearchFailure(caught),true);

 calls=0;
 const waits=[];
 const recovered=await recoverResearchOperation(()=>github.request('/pulls/1'),{
  wait:async ms=>{waits.push(ms);},
  warn:()=>{},
 });
 assert.deepEqual(recovered,{ok:true});
 assert.equal(waits.length,1);

 // Plain 403 (without x-ratelimit-remaining: 0) remains a non-temporary permission error.
 const plain403=new GitHub({
  repository:REPO,token:'ghs_test_token',
  fetcher:async()=>new Response(JSON.stringify({message:'Resource not accessible'}),{status:403}),
 });
 await assert.rejects(plain403.request('/pulls/1'),err=>err.message==='GitHub 403'&&temporaryResearchFailure(err)===false);

 // And listOpenPullRequests falls back to REST when GraphQL returns non-rate-limit 403.
 const fallbackCalls=[];
 const fallbackGh=new GitHub({
  repository:REPO,token:'ghs_test_token',
  fetcher:async url=>{
   fallbackCalls.push(url);
   if(url.endsWith('/graphql'))return new Response(JSON.stringify({message:'Forbidden'}),{status:403});
   return new Response(JSON.stringify([]),{status:200});
  },
 });
 assert.deepEqual(await listOpenPullRequests(fallbackGh,'research',1),[]);
 assert.equal(fallbackCalls.length,2);
});

// GitHub's schema, fetched 12 Dec 2026: of the Actor types only these carry `databaseId`.
// A fragment on any other type makes GitHub reject the whole query, and every scan then
// silently costs one REST request per open pull request.
test('the queue query selects databaseId only on actor types that have it',async()=>{
 let query;
 const github={token:'t',repository:REPO,graphql:async q=>{query=q;return {repository:{pullRequests:{pageInfo:{hasNextPage:false},nodes:[]}}};},
  request:async()=>assert.fail('no REST call expected')};
 assert.deepEqual(await listOpenPullRequests(github,'research'),[]);
 const typed=[...query.matchAll(/\.\.\.on (\w+)\{databaseId\}/g)].map(match=>match[1]);
 assert.deepEqual([...new Set(typed)].sort(),['Bot','Mannequin','Organization','User']);
 assert.doesNotMatch(query,/EnterpriseUserAccount/);
});

test('a failed GraphQL listing falls back to REST and says so; a rate limit is thrown for the caller to retry',async()=>{
 const rest=[{number:1,state:'open',draft:false,base:{ref:'research',sha:BASE},head:{sha:HEAD},created_at:CREATED}];
 const failures=[
  Object.assign(Error("GitHub GraphQL: Field 'databaseId' doesn't exist on type 'EnterpriseUserAccount'"),{code:'GITHUB_GRAPHQL_ERROR'}),
  Error('GitHub 502'),
  Error('GitHub 403'),
  Object.assign(Error('The operation was aborted due to timeout'),{name:'TimeoutError'}),
  Error('Malformed GitHub GraphQL response'),
  // GitHub also reports a timeout inside a 200 response.
  Object.assign(Error('GitHub GraphQL: Something went wrong while executing your query. This may be the result of a timeout'),{code:'GITHUB_GRAPHQL_ERROR'}),
 ];
 for(const failure of failures){
  const warned=[],urls=[];let tries=0;
  const github={token:'t',repository:REPO,graphql:async()=>{tries++;throw failure;},request:async url=>{urls.push(url);return rest;}};
  const listed=await listOpenPullRequests(github,'research',undefined,{log:{warn:line=>warned.push(line)}});
  assert.deepEqual(listed,rest,failure.message);
  // Only a gateway error or a timeout is worth smaller pages (50, 25, 13, 10); a refused query is not.
  assert.equal(tries,/502|timeout/.test(failure.message)?4:1,failure.message);
  assert.doesNotMatch(warned.join('|'),/[\r\n]/);
  assert.equal(urls.length,1,failure.message);
  assert.match(urls[0],/^\/pulls\?state=open&base=research/);
  const fallback=warned.filter(line=>/GraphQL listing failed/.test(line));
  assert.equal(fallback.length,1,failure.message);
  // A workflow annotation, on one line.
  assert.match(fallback[0],/^::warning::Open PR queue: GraphQL listing failed/);
  assert.ok(fallback[0].includes(failure.message.slice(0,40)),failure.message);
  assert.equal(warned.length,tries,failure.message);
 }
 for(const limited of [Object.assign(Error('GitHub 403'),{code:'GITHUB_RATE_LIMIT'}),Object.assign(Error('GitHub 429'),{code:'GITHUB_RATE_LIMIT'})]){
  const warned=[];
  const github={token:'t',repository:REPO,graphql:async()=>{throw limited;},request:async()=>assert.fail('no REST fallback on a rate limit')};
  await assert.rejects(listOpenPullRequests(github,'research',undefined,{log:{warn:line=>warned.push(line)}}),error=>error===limited);
  assert.deepEqual(warned,[]);
 }
});

test('a GraphQL failure on a later page discards the partial list and lists everything over REST',async()=>{
 let calls=0;
 const node=n=>({databaseId:n,number:n,state:'OPEN',isDraft:false,mergeable:'MERGEABLE',createdAt:CREATED,baseRefName:'research',baseRefOid:BASE,headRefOid:HEAD,
  author:{__typename:'User',databaseId:AUTHOR_ID},comments:{pageInfo:{hasNextPage:false},nodes:[]}});
 const rest=[{number:7,state:'open'}];
 const github={token:'t',repository:REPO,request:async()=>rest,
  graphql:async()=>{if(++calls>=2)throw Error('GitHub 502');return {repository:{pullRequests:{pageInfo:{hasNextPage:true,endCursor:'c'},nodes:[node(1)]}}};}};
 assert.deepEqual(await listOpenPullRequests(github,'research',undefined,{log:{warn(){}}}),rest);
 // Page one, then page two at 50, 25, 13 and 10 before giving up on GraphQL.
 assert.equal(calls,5);
});

// verified-ethereum, 12 Dec 2026: the first 100 pull requests with their comments are 2.3 MB
// and the query returned a 504 on one try in two.
test('a page that fails is asked for again at half the size, and the smaller size is kept',async()=>{
 const node=n=>({databaseId:n,number:n,state:'OPEN',isDraft:false,mergeable:'MERGEABLE',createdAt:CREATED,baseRefName:'research',baseRefOid:BASE,headRefOid:HEAD,
  author:{__typename:'User',databaseId:AUTHOR_ID},comments:{pageInfo:{hasNextPage:false},nodes:[]}});
 const total=70,asked=[],warned=[];
 const github={token:'t',repository:REPO,request:async()=>assert.fail('no REST call expected'),
  graphql:async(query,{cursor,size})=>{
   asked.push([cursor,size]);
   if(size>25)throw Error('GitHub 504');
   const start=cursor?Number(cursor):0,end=Math.min(total,start+size);
   return {repository:{pullRequests:{pageInfo:{hasNextPage:end<total,endCursor:end<total?String(end):null},
    nodes:Array.from({length:end-start},(_,index)=>node(start+index+1))}}};
  }};
 const listed=await listOpenPullRequests(github,'research',undefined,{log:{warn:line=>warned.push(line)}});
 assert.deepEqual(listed.map(item=>item.number),Array.from({length:total},(_,index)=>index+1));
 assert.deepEqual(asked,[[null,50],[null,25],['25',25],['50',25]]);
 // The smaller page is logged; the listing did not fall back.
 assert.equal(warned.length,1);
 assert.match(warned[0],/a GraphQL page failed \(GitHub 504\); asking again for 25 pull requests/);
});

test('the GraphQL listing stops at maxPages x 100 pull requests',async()=>{
 const node=n=>({databaseId:n,number:n,state:'OPEN',isDraft:false,mergeable:'MERGEABLE',createdAt:CREATED,baseRefName:'research',baseRefOid:BASE,headRefOid:HEAD,
  author:{__typename:'User',databaseId:AUTHOR_ID},comments:{pageInfo:{hasNextPage:false},nodes:[]}});
 let calls=0;
 const github={token:'t',repository:REPO,request:async()=>assert.fail('no REST call expected'),
  graphql:async(query,{cursor,size})=>{calls++;const start=cursor?Number(cursor):0;
   return {repository:{pullRequests:{pageInfo:{hasNextPage:true,endCursor:String(start+size)},nodes:Array.from({length:size},(_,index)=>node(start+index+1))}}};}};
 assert.equal(MAX_OPEN_PR_PAGES,5);
 assert.equal((await listOpenPullRequests(github,'research')).length,500);
 assert.equal(calls,10);
 calls=0;
 assert.equal((await listOpenPullRequests(github,'research',1)).length,100);
 assert.equal(calls,2);
 calls=0;
 const warned=[],options={log:{warn:line=>warned.push(line)}};
 const limit=openQueuePageLimit(REPO);
 assert.equal((await listOpenPullRequests(github,'research',limit,options)).length,2000);
 assert.equal(calls,40);
 assert.match(warned.at(-1),/GraphQL scan reached the 2000 pull request limit/);
 calls=0;
 assert.equal((await queueNumbers(lazyOpenPullRequests(github,'research',limit,options))).length,2000);
 assert.equal(calls,40);
 let restCalls=0;
 const outage={...github,graphql:async()=>{throw Error('GitHub 403');},
  request:async()=>{restCalls++;return Array.from({length:100},(_,i)=>({number:i+1}));}};
 assert.equal((await listOpenPullRequests(outage,'research',limit,options)).length,500);
 assert.equal(restCalls,5);
 assert.match(warned.at(-1),/REST fallback limited to the oldest 500 pull requests/);
 restCalls=0;
 const keys=[];
 const readPage=(key,load)=>{keys.push(key);return load();};
 assert.equal((await queueNumbers(lazyOpenPullRequests(outage,'research',limit,{...options,readPage}))).length,500);
 assert.equal(restCalls,5);
 assert.equal(new Set(keys).size,6,'one GraphQL attempt and five distinct REST pages');
 // An empty page that still claims a next page cannot loop for ever.
 calls=0;
 const empty={...github,graphql:async()=>{calls++;return {repository:{pullRequests:{pageInfo:{hasNextPage:true,endCursor:'x'},nodes:[]}}};}};
 assert.deepEqual(await listOpenPullRequests(empty,'research',1),[]);
 assert.equal(calls,100);
});

test('an error message cannot break out of the workflow annotation',async()=>{
 const warned=[];
 const github={token:'t',repository:REPO,request:async()=>[],
  graphql:async()=>{throw Object.assign(Error('bad\n::add-mask::x\r%0A::error::y'),{code:'GITHUB_GRAPHQL_ERROR'});}};
 await listOpenPullRequests(github,'research',undefined,{log:{warn:line=>warned.push(line)}});
 assert.equal(warned.length,1);
 assert.doesNotMatch(warned[0],/[\r\n%]/);
});

// The worker has only ever run on the REST shape, so every field a consumer reads from the
// listing must come out of the GraphQL mapping the same.
test('the GraphQL listing maps a pull request and its comments to the REST shape',async()=>{
 const edited='2026-12-08T09:30:00Z';
 const node=(number,overrides={})=>({databaseId:5000+number,number,state:'OPEN',isDraft:false,mergeable:'MERGEABLE',
  createdAt:CREATED,baseRefName:'research',baseRefOid:BASE,headRefOid:HEAD,author:{__typename:'User',databaseId:AUTHOR_ID},
  comments:{pageInfo:{hasNextPage:false},nodes:[]},...overrides});
 const comment=(databaseId,overrides={})=>({databaseId,body:'Open-Mathematics-Check',createdAt:CREATED,updatedAt:CREATED,
  author:{__typename:'User',databaseId:AUTHOR_ID},...overrides});
 const nodes=[
  node(1,{comments:{pageInfo:{hasNextPage:false},nodes:[
   comment(7641105821),
   comment(7641105822,{updatedAt:edited}),
   comment(7641105823,{author:{__typename:'Bot',databaseId:41898282}}),
   comment(7641105824,{author:null}),
   comment(7641105825,{author:{__typename:'EnterpriseUserAccount'}}),
   null,
  ]}}),
  node(2,{mergeable:'CONFLICTING'}),
  node(3,{mergeable:'UNKNOWN'}),
  node(4,{isDraft:true,comments:{pageInfo:{hasNextPage:false},nodes:[comment(11)]}}),
  node(5,{author:null}),
  node(6,{comments:{pageInfo:{hasNextPage:false},nodes:[comment(12),comment(null)]}}),
  node(7,{comments:{pageInfo:{hasNextPage:false},nodes:[comment(2**53)]}}),
  node(8,{state:'CLOSED'}),
 ];
 const github={token:'t',repository:REPO,request:async()=>assert.fail('no REST call expected'),
  graphql:async()=>({repository:{pullRequests:{pageInfo:{hasNextPage:false},nodes}}})};
 const listed=await listOpenPullRequests(github,'research');
 const byNumber=Object.fromEntries(listed.map(item=>[item.number,item]));
 const issue=`https://api.github.com/repos/${REPO}/issues/1`;
 assert.deepEqual(byNumber[1],{id:5001,number:1,state:'open',draft:false,mergeable:true,created_at:CREATED,
  user:{id:AUTHOR_ID,type:'User'},base:{ref:'research',sha:BASE},head:{sha:HEAD},_inlineComments:[
   {id:7641105821,body:'Open-Mathematics-Check',created_at:CREATED,updated_at:CREATED,issue_url:issue,user:{id:AUTHOR_ID,type:'User'}},
   // An edited comment keeps its own update time: the claim reader refuses edited claims by it.
   {id:7641105822,body:'Open-Mathematics-Check',created_at:CREATED,updated_at:edited,issue_url:issue,user:{id:AUTHOR_ID,type:'User'}},
   {id:7641105823,body:'Open-Mathematics-Check',created_at:CREATED,updated_at:CREATED,issue_url:issue,user:{id:41898282,type:'Bot'}},
   // A deleted account or an actor type without an id can only make its comment unselectable.
   {id:7641105824,body:'Open-Mathematics-Check',created_at:CREATED,updated_at:CREATED,issue_url:issue,user:null},
   {id:7641105825,body:'Open-Mathematics-Check',created_at:CREATED,updated_at:CREATED,issue_url:issue,user:null},
  ]});
 assert.deepEqual([byNumber[2].mergeable,byNumber[3].mergeable],[false,null]);
 // A draft's comments are never read; its inline list stays unset.
 assert.deepEqual([byNumber[4].draft,byNumber[4]._inlineComments],[true,null]);
 assert.equal(byNumber[5].user,null);
 // A comment id that is missing or not a safe integer sends that pull request to REST.
 assert.deepEqual([byNumber[6]._inlineComments,byNumber[7]._inlineComments],[null,null]);
 assert.equal(byNumber[8].state,'closed');
});

test('a pull request whose inline comments were refused is read over REST by the selector',async()=>{
 const problem=problemFixture();
 const target=await signClaimComment({pr:9,commentId:9009});
 const rest=[];
 const fetcher=async(url,init)=>{
  if(url==='https://api.github.com/graphql')return new Response(JSON.stringify({data:{repository:{pullRequests:{pageInfo:{hasNextPage:false},nodes:[{
   databaseId:509,number:9,state:'OPEN',isDraft:false,mergeable:'MERGEABLE',createdAt:CREATED,baseRefName:'research',baseRefOid:BASE,headRefOid:HEAD,
   author:{__typename:'User',databaseId:AUTHOR_ID},
   comments:{pageInfo:{hasNextPage:false},nodes:[{databaseId:null,body:target.body,createdAt:target.createdAt,updatedAt:target.createdAt,author:{__typename:'User',databaseId:AUTHOR_ID}}]}}]}}}}),{status:200});
  const rel=url.replace(`https://api.github.com/repos/${REPO}`,'');
  rest.push(rel);
  if(rel==='/git/ref/heads/research')return new Response(JSON.stringify({object:{type:'commit',sha:BASE}}),{status:200});
  if(rel.startsWith('/issues/9/comments?'))return new Response(JSON.stringify([{id:9009,body:target.body,created_at:target.createdAt,updated_at:target.createdAt,
   user:{id:AUTHOR_ID,type:'User'},issue_url:`https://api.github.com/repos/${REPO}/issues/9`}]),{status:200});
  if(rel==='/pulls/9')return new Response(JSON.stringify({number:9,state:'open',merged:false,draft:false,mergeable:true,
   user:{id:AUTHOR_ID},head:{sha:HEAD},base:{ref:'research',sha:BASE,repo:{full_name:REPO}}}),{status:200});
  throw Error(`Unexpected REST call: ${rel}`);
 };
 const github=new GitHub({repository:REPO,token:'ghs_test_token',fetcher});
 const selected=await selectOpenClaim({github,problem,eventName:'schedule',readEvidence:async()=>null,intake:{has:async()=>true}});
 assert.equal(selected?.commentId,9009);
 assert.equal(rest.filter(rel=>rel.startsWith('/issues/9/comments?')).length,1);
});
