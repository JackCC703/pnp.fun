// Acting on Studio's ACCEPTED status: what counts as accepted, what the journal keeps,
// and which steps may follow before the same transactions are FINALIZED.
import assert from 'node:assert/strict';
import test from 'node:test';
import {abi} from 'genlayer-js';
import {acceptedOutcome} from '../src/studio.mjs';
import {settleOpenAcceptedRecord} from '../github/open-worker.mjs';
import {acceptedOrFinalized,FinalizedExecutionError} from '../github/runtime.mjs';
import {journaledTransaction} from '../github/journaled-transaction.mjs';
import {journaledReview} from '../github/review-transaction.mjs';
import {openAcceptedStages,openActOnAcceptedEnabled,recordStageTiming,runOpenV6Decision,WINDOW_DEFER_MIN_MS} from '../github/open-worker.mjs';

const address='0x'+'1'.repeat(40),sender='0x'+'a'.repeat(40);
const hash='0x'+'c'.repeat(64);
const encode=(method,args)=>Buffer.from(abi.calldata.encode({method,args}));
const noWait=async()=>{};

// The shape hosted Studio returned for a live transaction on 12 Dec 2026, first ACCEPTED,
// then FINALIZED with every other field unchanged.
function receipt(status,{method='register',args=['{"id":"x"}'],...changes}={}){
 return {hash,from_address:sender,to_address:address,status,result:1,result_name:'MAJORITY_AGREE',
  txExecutionResult:1,txExecutionResultName:'FINISHED_WITH_RETURN',leader_only:false,appealed:false,appeal_failed:0,
  data:{calldata:{raw:[...encode(method,args)]}},
  consensus_data:{leader_receipt:[{mode:'leader',execution_result:'SUCCESS'},{mode:'validator',vote:'agree',execution_result:'SUCCESS'}],
   validators:[{mode:'validator',vote:'agree',execution_result:'SUCCESS'},{mode:'validator',vote:'idle',execution_result:'ERROR'}]},
  ...changes};
}

test('the switch is off unless the variable says 1, true or on',()=>{
 for(const value of ['1','true','on','TRUE',' 1 '])assert.equal(openActOnAcceptedEnabled({OPEN_WORKER_ACT_ON_ACCEPTED:value}),true,value);
 for(const value of ['','0','false','off','yes',undefined])assert.equal(openActOnAcceptedEnabled({OPEN_WORKER_ACT_ON_ACCEPTED:value}),false,String(value));
});

test('accepted means ACCEPTED by majority with a successful leader and no appeal, nothing less',()=>{
 assert.equal(acceptedOutcome(receipt('ACCEPTED')),true);
 assert.equal(acceptedOutcome(receipt(5)),true,'the SDK may give the status as a number');
 {const missing=receipt('ACCEPTED');delete missing.appealed;assert.equal(acceptedOutcome(missing),false,'a receipt that does not say it is not under appeal is not acted on');}
 assert.equal(acceptedOutcome(receipt('ACCEPTED'),{independent:true}),true);
 const refused={
  finalized:{status:'FINALIZED'},committing:{status:'COMMITTING'},undetermined:{status:'UNDETERMINED'},
  'conflicting status':{statusName:'FINALIZED'},
  appealed:{appealed:true},'leader only':{leader_only:true},
  'no majority':{result_name:'DISAGREE'},'legacy result code':{result:6},
  'failed execution':{txExecutionResult:2,txExecutionResultName:'FINISHED_WITH_ERROR'},
  'leader error':{consensus_data:{leader_receipt:[{execution_result:'ERROR'}],validators:[]}},
  'lifecycle says undetermined':{lifecycle:{state:'accepted',outcome:'undetermined'}},
 };
 for(const [name,change] of Object.entries(refused))assert.equal(acceptedOutcome(receipt('ACCEPTED',change)),false,name);
 for(const bad of [null,undefined,[],'ACCEPTED',{}])assert.equal(acceptedOutcome(bad),false);
 // A review needs an agreeing validator that executed successfully, as at finality.
 const leaderOnlyVotes={consensus_data:{leader_receipt:[{execution_result:'SUCCESS'}],validators:[{mode:'validator',vote:'idle',execution_result:'ERROR'}]}};
 assert.equal(acceptedOutcome(receipt('ACCEPTED',leaderOnlyVotes)),true);
 assert.equal(acceptedOutcome(receipt('ACCEPTED',leaderOnlyVotes),{independent:true}),false);
});

function studio(sequence){
 let reads=0;
 return {reads:()=>reads,client:{account:{address:sender},readOperatorHistory:async()=>[],
  getTransaction:async query=>{assert.equal(query.hash,hash);return sequence[Math.min(reads++,sequence.length-1)];}}};
}
const expected=(method='register',args=['{"id":"x"}'],independent=false)=>({address,sender,method,args,independent});

test('the wait returns at ACCEPTED for the exact successful call and at FINALIZED otherwise',async()=>{
 const early=studio([receipt('COMMITTING'),receipt('ACCEPTED'),receipt('FINALIZED')]);
 const first=await acceptedOrFinalized(early.client,hash,expected(),{wait:noWait});
 assert.equal(first.final,false);
 assert.equal(first.receipt.status,'ACCEPTED');
 assert.equal(early.reads(),2,'it does not wait for finality');

 const late=studio([receipt('FINALIZED')]);
 assert.equal((await acceptedOrFinalized(late.client,hash,expected(),{wait:noWait})).final,true);

 // Under appeal, or accepted without a successful execution: keep waiting for the final word.
 const appealed=studio([receipt('ACCEPTED',{appealed:true}),receipt('APPEAL_COMMITTING'),receipt('FINALIZED')]);
 assert.equal((await acceptedOrFinalized(appealed.client,hash,expected(),{wait:noWait})).final,true);
 assert.equal(appealed.reads(),3);
});

test('an accepted receipt for another call is refused, and failures are still reported from the FINALIZED receipt',async()=>{
 const wrong=studio([receipt('ACCEPTED',{args:['{"id":"other"}']})]);
 await assert.rejects(acceptedOrFinalized(wrong.client,hash,expected(),{wait:noWait}),/Wrong contract method or contribution/);

 const failedLeader={txExecutionResult:2,txExecutionResultName:'FINISHED_WITH_ERROR',
  consensus_data:{leader_receipt:[{execution_result:'ERROR',result:{status:'contract_error',payload:'x'}}],validators:[{mode:'validator',vote:'agree',execution_result:'ERROR'}]}};
 const failing=studio([receipt('ACCEPTED',failedLeader),receipt('FINALIZED',failedLeader)]);
 await assert.rejects(acceptedOrFinalized(failing.client,hash,expected(),{wait:noWait}),error=>error instanceof FinalizedExecutionError);
 assert.equal(failing.reads(),2);

 const undetermined=studio([receipt('UNDETERMINED')]);
 await assert.rejects(acceptedOrFinalized(undetermined.client,hash,expected(),{wait:noWait}),/Transaction UNDETERMINED/);
});

function journal(sequence,{method='register',args=['{"id":"x"}'],stage='register',independent=false,transactions={}}={}){
 const world=studio(sequence),saved=[],writes=[];
 world.client.writeContract=async call=>{writes.push(call.functionName);return hash;};
 const run=(overrides={})=>(method==='adjudicate'?journaledReview:journaledTransaction)({client:world.client,address,sender,method,args,independent,
  transactions,stage,save:async()=>{saved.push(structuredClone(transactions));},...overrides});
 return {world,transactions,saved,writes,run};
}

test('a stage that returned at ACCEPTED keeps its hash and no receipt, so every later use waits for FINALIZED',async()=>{
 const j=journal([receipt('ACCEPTED'),receipt('ACCEPTED'),receipt('FINALIZED')]);
 const timing={};
 const entry=await j.run({acceptAccepted:true,timing});
 assert.deepEqual(j.writes,['register']);
 assert.equal(entry.hash,hash);
 assert.equal(entry.receipt,undefined);
 assert.match(entry.acceptedAt,/^20\d\d-/);
 assert.ok(timing.acceptedAt&&!timing.finalizedAt);
 assert.deepEqual(Object.keys(j.saved.at(-1).register).sort(),['acceptedAt','hash','intent']);

 // Still accepted: asking again with the option changes nothing and sends nothing.
 const again=await j.run({acceptAccepted:true});
 assert.equal(again.receipt,undefined);
 assert.deepEqual(j.writes,['register']);

 // Without the option the same stage waits for the FINALIZED receipt and stores it.
 const final=await j.run({recoverOnly:true});
 assert.equal(final.receipt.status,'FINALIZED');
 assert.deepEqual(j.writes,['register'],'nothing is sent twice');
});

test('a later pass with the option on stores the FINALIZED receipt as soon as there is one',async()=>{
 const first=journal([receipt('ACCEPTED')]);
 await first.run({acceptAccepted:true});
 const later=journal([receipt('FINALIZED')],{transactions:structuredClone(first.transactions)});
 const entry=await later.run({acceptAccepted:true});
 assert.equal(entry.receipt.status,'FINALIZED');
 assert.deepEqual(later.writes,[]);
});

test('an accepted stage that an appeal turned into a failure is recorded as failed when it is finalized',async()=>{
 const first=journal([receipt('ACCEPTED')]);
 await first.run({acceptAccepted:true});
 const failedLeader={txExecutionResult:2,txExecutionResultName:'FINISHED_WITH_ERROR',
  consensus_data:{leader_receipt:[{execution_result:'ERROR',result:{status:'contract_error',payload:'x'}}],validators:[{mode:'validator',vote:'agree',execution_result:'ERROR'}]}};
 const later=journal([receipt('FINALIZED',failedLeader)],{transactions:structuredClone(first.transactions)});
 await assert.rejects(later.run({recoverOnly:true}),error=>error instanceof FinalizedExecutionError&&error.stage==='register');
 assert.equal(later.transactions.register.receipt,undefined);
 assert.equal(later.transactions.register.failedReceipt.hash,hash);
});

test('a review may return at ACCEPTED only with an agreeing validator, like the finalized review',async()=>{
 const args=['pr-7',0,'{"id":"x"}'],stage='adjudicate-r0';
 const ok=journal([receipt('ACCEPTED',{method:'adjudicate',args})],{method:'adjudicate',args,stage,independent:true});
 assert.equal((await ok.run({acceptAccepted:true})).receipt,undefined);
 const noValidator={consensus_data:{leader_receipt:[{execution_result:'SUCCESS'}],validators:[{mode:'validator',vote:'idle',execution_result:'ERROR'}]}};
 const waits=journal([receipt('ACCEPTED',{method:'adjudicate',args,...noValidator}),receipt('FINALIZED',{method:'adjudicate',args})],
  {method:'adjudicate',args,stage,independent:true});
 const entry=await waits.run({acceptAccepted:true,wait:noWait});
 assert.equal(entry.receipt.status,'FINALIZED');
});

test('accepted stages: early returns for register and the review only, settled once, then never early again',async()=>{
 const finalizedStages=[];
 const stages=openAcceptedStages({enabled:true,finalize:async(stage,call)=>{finalizedStages.push([stage,call.method]);}});
 assert.equal(stages.early('register'),true);
 assert.equal(stages.early('adjudicate'),true);
 for(const method of ['confirm_merge','finalize','review_impact','release_unmerged','begin_adjudication'])assert.equal(stages.early(method),false,method);
 assert.equal(stages.pending(),false);
 stages.note('register',{method:'register'},{hash,receipt:{status:'FINALIZED'}});
 assert.equal(stages.pending(),false,'a stage that came back finalized needs nothing');
 stages.note('register',{method:'register'},{hash});
 stages.note('adjudicate-r0',{method:'adjudicate'},{hash});
 assert.equal(stages.pending(),true);
 assert.equal(await stages.settle(),true);
 assert.deepEqual(finalizedStages,[['register','register'],['adjudicate-r0','adjudicate']]);
 assert.equal(stages.pending(),false);
 assert.equal(stages.early('register'),false,'after settling, the pass waits for FINALIZED everywhere');
 assert.equal(await stages.settle(),false);

 const off=openAcceptedStages({enabled:false,finalize:async()=>assert.fail('nothing to finalize')});
 assert.equal(off.early('register'),false);
 assert.equal(await off.settle(),false);

 // A stage that does not finalize as accepted stops the settle. Nothing stays pending, so the
 // failed pass reads finalized state and never waits for the same stage a second time.
 let waits=0;
 const failing=openAcceptedStages({enabled:true,finalize:async()=>{waits++;throw Error('Finalized execution failed');}});
 failing.note('register',{method:'register'},{hash});
 failing.note('adjudicate-r0',{method:'adjudicate'},{hash});
 await assert.rejects(failing.settle(),/Finalized execution failed/);
 assert.equal(failing.pending(),false);
 assert.equal(await failing.settle(),false);
 assert.equal(waits,1);
 assert.equal(failing.early('adjudicate'),false);
 failing.abandon();
 assert.equal(failing.pending(),false);
});

// The decision driver with a pass that holds accepted results: `settle` must come before
// every step except the review transaction and the end of the pass at the open window.
function decision({status='submitted',afterReview='provisional',settledStatus,windowMs=300_000}={}){
 const clock=1_000_000_000,events=[];
 const state={record:{status,round:0,evidence:{}}};
 let pending=true;
 const tx=async(stage,method,args,recoverOnly=false)=>{
  events.push(method+(recoverOnly?':verify':''));
  if(method==='adjudicate'&&!recoverOnly)Object.assign(state.record,{status:afterReview,verdict:{accept:true},deadline:Math.floor((clock+windowMs)/1000)});
  if(method==='finalize')state.record.status='rejected';
  return hash;
 };
 const run=(overrides={})=>runOpenV6Decision({id:'pr-7',report:{evidenceJSON:'{"id":"x"}',transactions:{}},claim:{pr:7,head:'a'.repeat(40)},tx,now:()=>clock,
  native:async()=>assert.fail('no ratchet read expected'),
  recordState:async()=>{events.push('read');return structuredClone(state.record);},
  waitWindow:async()=>{events.push('wait');},
  github:{pr:async()=>({merged:false,head:{sha:'a'.repeat(40)}})},expireIfStale:async()=>false,
  mergeAccepted:async()=>{events.push('merge');state.record.status='credited';return {status:'credited'};},
  reconcileImpact:async()=>({deferred:false}),deferWindow:true,
  settle:async()=>{events.push('settle');if(!pending)return false;pending=false;if(settledStatus)state.record.status=settledStatus;return true;},
  ...overrides});
 return {events,state,run};
}

test('a fresh pass sends the review on the accepted registration and ends at the open window without settling',async()=>{
 const d=decision();
 const outcome=await d.run();
 assert.equal(outcome.windowDeferred,true);
 assert.deepEqual(d.events,['read','adjudicate','read','adjudicate:verify']);
});

test('when the window cannot be deferred, everything is finalized and read again before the wait and the merge',async()=>{
 const d=decision({windowMs:WINDOW_DEFER_MIN_MS-5000});
 const outcome=await d.run();
 assert.equal(outcome.record.status,'credited');
 assert.deepEqual(d.events,['read','adjudicate','read','adjudicate:verify','settle','read','wait','read','merge','read']);
 assert.ok(d.events.indexOf('settle')<d.events.indexOf('merge'));
});

test('any record that is not an open review is settled and read again before it is acted on',async()=>{
 // The accepted read says rejected; finalized state says the review is still open.
 const d=decision({afterReview:'rejected',settledStatus:'provisional'});
 const outcome=await d.run();
 assert.deepEqual(d.events.slice(0,5),['read','adjudicate','read','settle','read']);
 assert.equal(outcome.windowDeferred,true,'the finalized record decides, not the accepted one');
 assert.equal(d.events.includes('merge'),false);

 // An approved record is merged only after settling.
 const approved=decision({status:'approved'});
 await approved.run();
 assert.deepEqual(approved.events.filter(event=>event!=='settle'),['read','read','merge','read']);
 assert.deepEqual(approved.events.slice(0,3),['read','settle','read']);
});

test('only the first review of a freshly registered claim follows from an accepted result',async()=>{
 // A challenged record read from accepted state: settle, read finalized state, and only then begin the next round.
 const challenged=decision({status:'challenged'});
 challenged.state.record.round=1;
 await challenged.run();
 assert.deepEqual(challenged.events.slice(0,5),['read','settle','read','begin_adjudication','adjudicate']);
 // The accepted read said challenged; finalized state says the review is still open: no new round is begun.
 const mistaken=decision({status:'challenged',settledStatus:'provisional'});
 mistaken.state.record.round=1;
 mistaken.state.record.deadline=Math.floor((1_000_000_000+300_000)/1000);
 const outcome=await mistaken.run();
 assert.equal(outcome.windowDeferred,true);
 assert.equal(mistaken.events.includes('begin_adjudication'),false);
 // A pass woken while the window is still open ends there again, as the first pass did:
 // it checks the review transaction and waits for no finality under the lock.
 const resumed=decision({status:'provisional'});
 resumed.state.record.deadline=Math.floor((1_000_000_000+300_000)/1000);
 assert.equal((await resumed.run()).windowDeferred,true);
 assert.deepEqual(resumed.events,['read','adjudicate:verify']);
 // Once the window is too short to defer, the same pass settles before it does anything.
 const due=decision({status:'provisional'});
 due.state.record.deadline=Math.floor((1_000_000_000+WINDOW_DEFER_MIN_MS-5000)/1000);
 await due.run();
 assert.deepEqual(due.events.slice(0,3),['read','settle','read']);
 // So does a pass that may not defer at all.
 const waiting=decision({status:'provisional'});
 waiting.state.record.deadline=Math.floor((1_000_000_000+300_000)/1000);
 await waiting.run({deferWindow:false});
 assert.deepEqual(waiting.events.slice(0,3),['read','settle','read']);
 // A later round of a submitted record is not the first review either.
 const later=decision();
 later.state.record.round=2;
 await later.run();
 assert.deepEqual(later.events.slice(0,4),['read','settle','read','begin_adjudication']);
});

test('without settle the driver behaves exactly as before',async()=>{
 const d=decision({windowMs:WINDOW_DEFER_MIN_MS-5000});
 await d.run({settle:undefined});
 assert.deepEqual(d.events,['read','adjudicate','read','adjudicate:verify','wait','read','merge','read']);
});

test('the stage timing records how long acceptance took when the pass did not wait for finality',()=>{
 const report={};
 recordStageTiming(report,'register',{scanStartedAt:1000,scanEndedAt:1400,sentAt:2000,acceptedAt:11_000},1000,11_500);
 assert.deepEqual(report.timings.register,{at:new Date(1000).toISOString(),totalMs:10_500,scanMs:400,sendMs:600,acceptedMs:9000});
});

test('at the end of a failed pass an accepted-only record is confirmed, dropped or left marked',async()=>{
 const base=()=>({status:'provisional',record:{status:'provisional'},recordAcceptedOnly:true,transactions:{register:{hash}}});
 const never=async()=>assert.fail('not expected');
 // No marker: nothing to do, whatever the stages say.
 assert.equal(await settleOpenAcceptedRecord({report:{record:{status:'submitted'},transactions:{register:{hash,failedReceipt:{hash}}}},readFinal:never,save:never}),null);
 // The registration is not final yet: the marked record stays for the next pass.
 const pending=base();
 assert.equal(await settleOpenAcceptedRecord({report:pending,readFinal:never,save:never}),'pending');
 assert.equal(pending.recordAcceptedOnly,true);
 // The registration finalized as accepted: read finalized state.
 const confirmed=base();confirmed.transactions.register.receipt={hash};
 let reads=0;
 assert.equal(await settleOpenAcceptedRecord({report:confirmed,readFinal:async()=>{reads++;},save:never}),'confirmed');
 assert.equal(reads,1);
 // The registration finalized as failed: the record described a state that no longer exists.
 const dropped=base();dropped.transactions.register={hash,failedReceipt:{hash}};
 let saves=0;
 assert.equal(await settleOpenAcceptedRecord({report:dropped,readFinal:never,save:async()=>{saves++;}}),'dropped');
 assert.deepEqual([dropped.record,dropped.recordAcceptedOnly,dropped.status,saves],[undefined,undefined,'registration-pending',1]);
 // Studio ended the registration without executing it: the record is dropped as well.
 for(const status of ['UNDETERMINED','CANCELED','LEADER_TIMEOUT','VALIDATORS_TIMEOUT']){
  const unexecuted=base();
  let asked;
  assert.equal(await settleOpenAcceptedRecord({report:unexecuted,readFinal:never,save:async()=>{},registerStatus:async h=>{asked=h;return status;}}),'dropped',status);
  assert.equal(asked,hash);
  assert.deepEqual([unexecuted.record,unexecuted.recordAcceptedOnly,unexecuted.status],[undefined,undefined,'registration-pending']);
 }
 // Still on its way to finality, or unreadable: the marked record stays.
 for(const status of ['ACCEPTED','PENDING','COMMITTING',undefined]){
  const waiting=base();
  assert.equal(await settleOpenAcceptedRecord({report:waiting,readFinal:never,save:never,registerStatus:async()=>status}),'pending');
  assert.equal(waiting.recordAcceptedOnly,true);
 }
 // A finalized receipt is not asked about again.
 const settled=base();settled.transactions.register.receipt={hash};
 assert.equal(await settleOpenAcceptedRecord({report:settled,readFinal:async()=>{},save:never,registerStatus:never}),'confirmed');
});
