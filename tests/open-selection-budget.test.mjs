import test from 'node:test';
import assert from 'node:assert/strict';
import {privateKeyToAccount} from 'viem/accounts';
import {digest,message} from '../src/security.mjs';
import {openGateDecision,selectOpenClaimOrQueue} from '../github/open-select.mjs';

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
 return {github,problem,pr,node,claim,envelope,pages,reads,readEvidence:async()=>null};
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
