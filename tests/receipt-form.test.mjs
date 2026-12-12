import test from 'node:test';
import assert from 'node:assert/strict';
import capture from '../fixtures/benchmark/captures/federation-2026-11-24/native/A.capture.json' with {type:'json'};
import {shortReceipt,isShortReceipt} from '../github/receipt-form.mjs';

const full=capture.journal.receipt;
test('the short form of a captured Studio receipt keeps only stable audit fields in order',()=>{
 const form=shortReceipt(full);
 assert.deepEqual(Object.keys(form),['form','hash','from_address','to_address','status','statusName','result','result_name',
  'txExecutionResult','txExecutionResultName','execution_result','leader_only','appealed','num_of_rounds','lifecycle',
  'created_at','timestamp_awaiting_finalization','last_vote_timestamp','nonce']);
 assert.equal(form.form,'short-v1');
 assert.equal(isShortReceipt(form),true);
 for(const other of [null,full,{form:'short-v2'}])assert.equal(isShortReceipt(other),false);
 for(const key of Object.keys(form).filter(k=>!['form','execution_result','lifecycle'].includes(k)))assert.equal(form[key],full[key]);
 assert.equal(form.execution_result,'SUCCESS');
 assert.deepEqual(form.lifecycle,{state:'finalized',outcome:'accepted'});
 assert.ok(Buffer.byteLength(JSON.stringify(form))<1024);
 assert.deepEqual(form,shortReceipt({...full,current_timestamp:42,lifecycle:{...full.lifecycle,history:[1]}}));
 assert.deepEqual(form,shortReceipt(form));
});

test('failed, unresolved and rotated receipts retain their own outcome and first leader result',()=>{
 const failed=shortReceipt({...full,txExecutionResult:2,txExecutionResultName:'FINISHED_WITH_ERROR',
  consensus_data:{leader_receipt:{execution_result:'ERROR'}}});
 assert.equal(failed.statusName,'FINALIZED');
 assert.equal(failed.execution_result,'ERROR');
 assert.equal(failed.txExecutionResult,2);
 assert.equal(failed.txExecutionResultName,'FINISHED_WITH_ERROR');
 for(const [status,name] of [[6,'UNDETERMINED'],[8,'CANCELED']]){
  const form=shortReceipt({...full,status,status_name:name,statusName:name,result:2,resultName:'MAJORITY_DISAGREE',
   result_name:'MAJORITY_DISAGREE',lifecycle:{state:'decided',outcome:'undetermined'}});
  assert.equal(form.status,status);
  assert.equal(form.status_name,name);
  assert.equal(form.result,2);
  assert.equal(form.resultName,'MAJORITY_DISAGREE');
  assert.equal(form.lifecycle.outcome,'undetermined');
 }
 const rotated={...full,num_of_rounds:2,consensus_data:{leader_receipt:[{execution_result:'SUCCESS'},{execution_result:'ERROR'}]}};
 assert.equal(shortReceipt(rotated).execution_result,'SUCCESS');
 assert.equal(shortReceipt(rotated).num_of_rounds,2);
});
