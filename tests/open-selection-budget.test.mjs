import test from 'node:test';
import assert from 'node:assert/strict';
import {privateKeyToAccount} from 'viem/accounts';
import {digest,message} from '../src/security.mjs';
import {clearEvidence} from '../github/open-handoff.mjs';
import {signPreverifyRejection,verifyPreverifyEnvelope} from '../github/preverify-cache.mjs';
import {lazyOpenPullRequests,primaryRejectionDigest,automaticPrimary,primaryQueueWindow,verifiedPrimaryPlan,openGateDecision,readOpenClaimComment,selectOpenClaim,selectOpenClaimOrQueue,selectReadyClaim} from '../github/open-select.mjs';

const ordinary='Open-Mathematics-Claim: stale';
async function gate({body=ordinary,waiting=4,limit=4,triggered=null}={}){
 const eventName='issue_comment',event={comment:{id:5,body}},calls=[];
 const selectQueued=fallbackCovered=>selectOpenClaimOrQueue({eventName,event,fallbackCovered,
  select:async()=>{calls.push('select and diagnose');return triggered;},
  scan:async({eventName,pollIntake})=>{
   assert.equal(eventName,'schedule');
   assert.equal(pollIntake,false);
   calls.push('scan');
   return {commentId:9};
  }});
 const result=await openGateDecision({eventName,event,selectQueued,maxWaiting:limit,
  waitingRuns:async()=>{calls.push('count');return waiting;}});
 return {result,calls};
}

test('covered gates still check the trigger and give diagnostics, without scanning other PRs',async()=>{
 for(const body of [ordinary,'Open-Mathematics-Process: 5']){
  const {result,calls}=await gate({body});
  assert.deepEqual(calls,['select and diagnose','count']);
  assert.deepEqual(result,{work:false,reason:'executor queue covered',waiting:4});
 }
 const {result,calls}=await gate({triggered:{commentId:5}});
 assert.deepEqual(calls,['select and diagnose','count']);
 assert.deepEqual(result,{work:false,reason:'executor queue covered',waiting:4,commentId:5});
});

test('retry, disabled, insufficient or unreadable coverage retain FIFO fallback',async()=>{
 for(const options of [{body:'Open-Mathematics-Retry: 5 0x'+'b'.repeat(64)},{limit:0},{waiting:null},{waiting:3}]){
  const {result,calls}=await gate(options);
  assert.deepEqual(result,{work:true,reason:'queued claim',commentId:9});
  assert.equal(calls[0],'select and diagnose');
  assert.equal(calls.filter(step=>step==='scan').length,1);
  if(options.body||options.limit===0)assert.ok(!calls.includes('count'));
 }
});

const repository='MuncleUscles/verified-ethereum',base='a'.repeat(40),head='b'.repeat(40),policy='c'.repeat(64);
const protocol_commit='d'.repeat(40),contract='0x'+'1'.repeat(40),createdAt='2026-12-08T08:00:00Z';
const author={__typename:'User',databaseId:314};
const deployment={protocolVersion:6,problem:'verified-ethereum',chainId:61999,repository,branch:'research',
 contract,origin:'https://pnp.fun',policyHash:policy,appId:1,verifierAppId:2};
const problem={policyHash:policy,policy:{version:7,problem:deployment.problem,repository,branch:'research'},deployment,
 descriptor:{schemaVersion:5,id:deployment.problem,repository,branch:'research',configBranch:'main',
  protocol:{repository:'MuncleUscles/pnp.fun',commit:protocol_commit}}};

async function queue(){
 const signer=privateKeyToAccount('0x'+'1'.repeat(64));
 const claim={version:4,domain:deployment.origin,chainId:61999,problem:deployment.problem,repository,
  pr:1,head,base,branch:'research',contract,policy,submission_path:'research/submissions/sample.json',
  submission_hash:'e'.repeat(64),wallet:signer.address,nonce:'1'.repeat(32),expires:Date.parse(createdAt)+300000,protocol_commit};
 const envelope={claim,signature:await signer.signMessage({message:message(claim)})};
 const body=['Open-Mathematics-Claim: '+digest(claim),'```json',JSON.stringify(envelope),'```'].join('\n');
 const comment={author,databaseId:9501,createdAt,updatedAt:createdAt,body};
 const node={databaseId:101,number:1,author,createdAt,state:'OPEN',isDraft:false,baseRefName:'research',baseRefOid:base,
  headRefOid:head,mergeable:'MERGEABLE',comments:{pageInfo:{hasNextPage:false},nodes:[comment]}};
 const pr={number:1,state:'open',merged:false,draft:false,mergeable:true,user:{id:author.databaseId},
  head:{sha:head},base:{ref:'research',sha:base,repo:{full_name:repository}}};
 const pages=[],reads=[];
 const github={repository,token:true,branchHead:async()=>base,pr:async n=>{reads.push(n);return pr;},
  graphql:async(_query,{cursor})=>{
   pages.push(cursor);
   const nodes=cursor?[]:[node,{...node,databaseId:102,number:2,createdAt:'2026-12-08T08:00:01Z',comments:{pageInfo:{hasNextPage:false},nodes:[]}}];
   return {repository:{pullRequests:{nodes,pageInfo:{hasNextPage:!cursor,endCursor:cursor?null:'next'}}}};
  }};
 return {github,problem,pr,node,claim,envelope,signer,pages,reads,readEvidence:async()=>null};
}

test('large primary and fallback scans stop at a complete FIFO prefix and bind the live PR',async()=>{
 for(const eventName of ['schedule','issue_comment','workflow_dispatch']){
  const q=await queue();
  const result=await selectOpenClaimOrQueue({...q,eventName,event:{},...(eventName==='issue_comment'?{select:async()=>null}:{})});
  assert.equal(result.selected?.commentId,9501);
  assert.deepEqual(q.pages,[null]);
  assert.deepEqual(q.reads,[1]);
 }
});

test('selection timing separates repeated rows from new page reads without changing requests',async t=>{
 t.mock.timers.enable({apis:['Date'],now:100_000});
 const run=async enabled=>{
  const q=await queue(),window=primaryQueueWindow(),log=[],calls=[];
  q.node.comments.nodes.unshift({...q.node.comments.nodes[0],databaseId:9500,body:'private title must stay out of logs'});
  const trace=enabled?{phase:'foreground',log:{log:s=>log.push(s)}}:undefined;
  const tick=(name,ms)=>{calls.push(name);t.mock.timers.tick(ms);};
  const github={...q.github,branchHead:async()=>{tick('head',3);return base;},pr:n=>{tick('pr',5);return q.github.pr(n);},
   graphql:(...args)=>{tick('page',7);return q.github.graphql(...args);}};
  const scan=excludeCommentIds=>selectOpenClaim({...window.options,trace,problem,github,eventName:'schedule',excludeCommentIds,
   intake:{has:async()=>{tick('fund',13);return true;}},
   readEvidence:async file=>{tick(file,file==='index.json'?2:11);return null;}});
  const selected=await scan();
  assert.equal(selected.commentId,9501);
  assert.equal(await scan([9501]),null);
  assert.equal(await scan([9501]),null);
  return {log,calls,selected,pages:q.pages};
 };
 const {log,...timed}=await run(true),{log:quiet,...original}=await run(false);
 assert.deepEqual(timed,original);
 assert.deepEqual(timed.pages,[null,'next']);
 assert.deepEqual(quiet,[]);
 assert.equal(log.length,3);
 assert.doesNotMatch(log.join(' '),/private title|0x|github.com|9501|sample.json/);
 const [first,second,third]=log.map(line=>JSON.parse(line.slice('Open selection '.length)));
 assert.deepEqual([first.outcome,first.pageMs,first.prMs,first.headMs,first.evidenceMs,first.fundingMs,first.totalMs],
  ['selected',7,5,6,11,13,44]);
 assert.deepEqual([second,third].map(s=>[s.outcome,s.listingScan,s.rows,s.revisited,s.pageReads,s.pageLoads,s.pageMs,s.excluded,s.skips]),
  [['none',first.scan,2,1,1,1,7,1,1],['none',first.scan,2,2,0,0,0,1,1]]);
});

test('a memoized page counts as a lookup without an additional GitHub load',async()=>{
 const q=await queue(),lines=[];
 const page=await q.github.graphql(null,{cursor:null});
 const result=await selectOpenClaim({...q,eventName:'schedule',trace:{phase:'foreground',log:{log:s=>lines.push(s)}},
  listPulls:(gh,branch,n)=>lazyOpenPullRequests(gh,branch,n,{readPage:async()=>page})});
 assert.equal(result.commentId,9501);
 assert.deepEqual(q.pages,[null]);
 const row=JSON.parse(lines[0].slice('Open selection '.length));
 assert.deepEqual([row.pageReads,row.pageLoads],[1,0]);
});

test('an interrupted selection records its stage without masking the original failure',async()=>{
 const q=await queue(),failure=Error('do not publish this'),log=[];
 for(const fail of [false,true]){
  await assert.rejects(selectOpenClaim({...q,eventName:'schedule',trace:{phase:'ahead',log:{log:s=>{
   if(fail)throw Error('log sink failed');
   log.push(s);
  }}},readEvidence:async()=>{throw failure;}}),e=>e===failure);
 }
 assert.equal(log.length,1);
 assert.match(log[0],/"outcome":"interrupted"/);
 assert.match(log[0],/"index":1/);
 assert.doesNotMatch(log[0],/do not publish/);
});

test('a stale listing cannot select a moved head, and an unindexed report still permits recovery',async()=>{
 const q=await queue();
 q.pr.head.sha='f'.repeat(40);
 const select=()=>selectOpenClaimOrQueue({...q,eventName:'schedule',event:{}});
 assert.equal((await select()).selected,null);
 assert.deepEqual(q.pages,[null,'next']);
 const id='pr-1-'+head.slice(0,12)+'-'+digest(q.claim).slice(0,12);
 const saved={id,commentId:9501,commentCreatedAt:createdAt,contract,chainId:61999,repository,pr:1,
  head,base,claim:q.envelope,transactions:{register:{hash:'0x'+'a'.repeat(64)}}};
 q.node.headRefOid=q.pr.head.sha;
 q.readEvidence=async file=>file==='index.json'?{entries:[]}:file==='reports/'+id+'.json'?saved:null;
 assert.equal((await select()).selected?.id,id);
});

test('a later PR with an earlier signed result can precede a cold head only while live and funded',async()=>{
 for(const mode of ['ready','moved','unfunded','wrong-comment','register-intent','active','audit-limit']){
  const q=await queue(),verifierKey='0x'+'2'.repeat(64);
  q.problem={...problem,deployment:{...deployment,verifier:privateKeyToAccount(verifierKey).address}};
  // PR 1 was opened first but signed again after PR 2.
  const primary=q.node.comments.nodes[0],earlier='2026-12-08T08:01:00Z';
  primary.createdAt=primary.updatedAt='2026-12-08T08:02:00Z';
  const claim={...q.claim,pr:2,head:'e'.repeat(40),nonce:'2'.repeat(32)};
  const envelope={claim,signature:await q.signer.signMessage({message:message(claim)})};
  const body=['Open-Mathematics-Claim: '+digest(claim),'```json',JSON.stringify(envelope),'```'].join('\n');
  const comment={author,databaseId:9500,createdAt:earlier,updatedAt:earlier,body};
  const candidate=await readOpenClaimComment({problem:q.problem,commentId:9500,comment:{
   id:9500,created_at:earlier,updated_at:earlier,body,user:{id:author.databaseId},issue_url:'https://api.github.com/repos/'+repository+'/issues/2'}});
  const signed=await signPreverifyRejection({verifierKey,problem:q.problem,authorId:author.databaseId,
   candidate:mode==='wrong-comment'?{...candidate,commentId:9499}:candidate,
   code:mode==='audit-limit'?'DEPENDENCY_AUDIT_LIMIT':null,
   error:'Proof verifier rejected: Isolated verifier rejected: invalid proof'});
  const graphql=q.github.graphql;
  q.github.graphql=async(...args)=>{
   const page=await graphql(...args),second=page.repository.pullRequests.nodes[1];
   if(second){second.headRefOid=claim.head;second.comments.nodes=[comment];}
   return page;
  };
  q.github.pr=async n=>n===1?q.pr:{...q.pr,number:2,head:{sha:mode==='moved'?'f'.repeat(40):claim.head}};
  const intake={has:async item=>item.commentId===9501||(item.commentId===9500&&mode!=='unfunded')};
  const journal={id:'pr-3-111111111111-222222222222',commentId:9502,pr:3,repository,chainId:61999,contract,
   status:mode==='active'?'registration-pending':'verifying',registrationPendingSince:mode==='active'?new Date().toISOString():undefined};
  const prior=['register-intent','active'].includes(mode);
  q.readEvidence=async file=>file==='index.json'?{entries:prior?[journal]:[]}:
   file==='reports/'+journal.id+'.json'?{...journal,transactions:{register:{intent:'sent'}}}:null;
  const window=primaryQueueWindow();
  const scan=(excludeCommentIds,_list,until)=>selectOpenClaim({...q,intake,eventName:'schedule',event:{},excludeCommentIds,
   ...(until===undefined?window.options:window.probe(until))});
  const result=await selectReadyClaim({selectFirst:()=>selectOpenClaimOrQueue({...q,intake,eventName:'schedule',event:{},primaryScan:window.options}),scan,
   plan:async()=>({needs_lean:true}),pending:async()=>false,preferVerified:true,
   fresh:selected=>clearEvidence({...q,selected}),
   verifiedPlan:item=>verifiedPrimaryPlan({...q,candidate:item,fetchPreverify:args=>
    verifyPreverifyEnvelope({version:1,id:candidate.id,ok:false,...signed},args)})});
  assert.equal(result.selected.commentId,mode==='ready'?9500:9501,mode);
  assert.equal(result.plan.needs_lean,mode!=='ready',mode);
  assert.deepEqual(q.pages,prior?[null]:[null,'next'],mode);
 }
});

test('cold setup preference excludes targeted requests and failed-run recovery',()=>{
 for(const [name,event] of [['issue_comment',{action:'created',comment:{body:ordinary}}],
  ['schedule',{}],['workflow_dispatch',{inputs:{}}],['workflow_dispatch',{inputs:{comment_id:'',recover_run:'deployment'}}]]){
  assert.equal(automaticPrimary(name,event),true);
 }
 for(const [name,event] of [['workflow_dispatch',{inputs:{comment_id:'85'}}],
  ['workflow_dispatch',{inputs:{recover_run:'92310'}}],['workflow_dispatch',{inputs:{recover_run:'deployment',comment_id:'85'}}],
  ['workflow_run',{}],['push',{}],...['Process: 85','Retry: 85','Unknown'].map(body=>
   ['issue_comment',{action:'created',comment:{body:'Open-Mathematics-'+body}}])]){
  assert.equal(automaticPrimary(name,event),false);
 }
});

test('a probe cannot extend to REST or start a third additional page',async()=>{
 const q=await queue(),window=primaryQueueWindow(()=>1),options=window.probe(100);
 let pages=0,rest=0;
 q.github.request=async()=>{rest++;return [];};
 q.github.graphql=async()=>{
  pages++;
  const node={...q.node,number:pages,databaseId:100+pages,createdAt:'2026-12-08T08:00:0'+pages+'Z'};
  return {repository:{pullRequests:{nodes:[node],pageInfo:{hasNextPage:true,endCursor:'p'+pages}}}};
 };
 await assert.rejects(async()=>{for await(const pr of options.listPulls(q.github,'research',20))assert.ok(pr.number);},/page limit/);
 assert.equal(pages,2);
 assert.equal(rest,0);
 await assert.rejects(options.listComments(q.github,{}),/complete comment listing/);
 const expired=primaryQueueWindow(()=>100).probe(100);
 await assert.rejects(expired.listComments(q.github,{_inlineComments:[]}),/time limit/);
});

test('only an exact automatic isolated primary can supply a rejection hint to the executor',async()=>{
 const q=await queue(),selected=(await selectOpenClaimOrQueue({...q,eventName:'schedule',event:{}})).selected;
 const plan={needs_lean:false,needs_ratchet:false,isolatedRejection:true};
 const hint=(item=selected,build=plan,preferVerified=true)=>primaryRejectionDigest({preferVerified,selected:item,plan:build});
 assert.equal(hint(),digest(selected));
 assert.notEqual(hint({...selected,createdAt:'2026-12-10T00:00:00Z'}),hint());
 assert.equal(hint(selected,plan,false),'');
 for(const patch of [{retryHash:'0xab'},{recoveryOnly:true},{abandonOnly:true}])assert.equal(hint({...selected,...patch}),'');
 for(const patch of [{needs_lean:true},{needs_ratchet:true},{isolatedRejection:false}])assert.equal(hint(selected,{...plan,...patch}),'');
});
