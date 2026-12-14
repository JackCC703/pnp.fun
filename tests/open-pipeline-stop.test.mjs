import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {drainOpenClaimPipeline,pipelineClaimKeys} from '../github/open-batch-drain.mjs';
import {createPipelineWriter} from '../github/open-pipeline-writer.mjs';
import {journaledTransaction} from '../github/journaled-transaction.mjs';

const sender='0x'+'a'.repeat(40),address='0x'+'9'.repeat(40);

test('a fatal index read stops queued signatures before the drain joins outstanding starts',async()=>{
 const pending=[1,2].map(n=>({id:'c'+n,commentId:n,createdAt:new Date(n*1000).toISOString(),
  claim:{pr:n,wallet:'0x'+String(n).repeat(40),submission_path:'research/submissions/c'+n+'.json'}}));
 const queued=[],signed=[];
 let returned=false;
 await assert.rejects(drainOpenClaimPipeline({
  problem:{deployment:{protocolVersion:6,contract:address,chainId:61999,repository:'Owner/problem'}},
  env:{OPEN_WORKER_CONCURRENCY:'2'},github:{},strictBranch:async()=>false,
  log:{log(){},warn(){}},budgetMs:3600000,jobStartMs:0,now:()=>0,
  readEvidence:async file=>{
   assert.equal(file,'index.json');
   return queued.length===2?{entries:null}:{entries:[]};
  },
  selectClaim:async({excludeCommentIds})=>pending.find(c=>!excludeCommentIds.has(c.commentId)),
  planBuild:async()=>({needs_lean:false}),
  claimKeys:async({selected})=>({...pipelineClaimKeys({...selected,authorId:selected.commentId,
   evidence:{artifact_path:'research/artifacts/'+selected.id+'.json',evidence_kind:'formal',
    statement_hash:String(selected.commentId).repeat(64),bundle_hash:String(selected.commentId+2).repeat(64)}}),
   proof:String(selected.commentId+4).repeat(64)}),
  executeClaim:async({writer,candidate:{id,commentId}})=>{
   queued.push(id);
   await writer.broadcast(sender,async reserve=>{
    reserve(commentId);
    signed.push(id);
    // The first envelope was sent. Its acknowledgement arrives after the
    // foreground has queued the second and encountered the malformed index.
    if(commentId===1){await setImmediate();returned=true;}
   });
   return {id,commentId,windowDeferred:true};
  },
 }),/Malformed evidence index/);
 assert.deepEqual(queued,['c1','c2']);
 assert.equal(returned,true,'wait for an already broadcast transaction');
 assert.deepEqual(signed,['c1'],'a queued second envelope must stay unsigned');
});

test('a stop during the durable intent save prevents the SDK signing that envelope',async()=>{
 const writer=createPipelineWriter(),transactions={};
 let signed=false,sawIntent=false;
 const client={
  account:{address:sender},readOperatorHistory:async()=>[],
  async writeContractWithIntent(call,beforeSign){
   await beforeSign({nonce:7,signedAt:'2026-12-14T12:00:00Z'});
   signed=true;
   throw Error('unexpected signature');
  },
 };
 await assert.rejects(journaledTransaction({
  writer,client,address,sender,method:'register',args:['{}'],stage:'register',transactions,
  save:async()=>{
   if(transactions.register?.intent&&!sawIntent){
    sawIntent=true;
    await setImmediate();
    writer.stop();
   }
  },
 }));
 assert.equal(sawIntent,true);
 assert.equal(signed,false,'the stop occurred before the signer callback returned');
 assert.equal(transactions.register,undefined,'known unsigned work must not block recovery');
});

test('a stopped settlement writer fences periodic reconciliation before the next turn',async()=>{
 const deployment={protocolVersion:6,contract:address,chainId:61999,repository:'test/offline'};
 const report={...deployment,id:'A',commentId:1,status:'provisional',needsResume:true,record:{deadline:1}};
 let time=1000000;
 const trace=[];
 const result=await drainOpenClaimPipeline({
  problem:{deployment},env:{OPEN_WORKER_CONCURRENCY:'2'},github:{},strictBranch:async()=>false,
  readEvidence:async file=>file==='index.json'?{entries:[report]}:report,
  longRun:true,budgetMs:3600_000,now:()=>time,reconcileEveryMs:1000,log:{log(){},warn(){}},
  executeClaim:async({writer})=>{
   time+=2000;
   await writer.broadcast(sender,async reserve=>{
    reserve(7);trace.push('settlement-response-lost');throw Error('broadcast response lost');
   });
  },
  reconcile:async()=>{trace.push('reconcile');},
 });
 assert.deepEqual(trace,['settlement-response-lost']);
 assert.equal(result.stopReason,'concurrent-recovery');
});
