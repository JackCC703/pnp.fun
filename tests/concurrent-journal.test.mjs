import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {abi} from 'genlayer-js';
import {createPipelineWriter} from '../github/open-pipeline-writer.mjs';
import {journaledReview} from '../github/review-transaction.mjs';
import {journaledTransaction} from '../github/journaled-transaction.mjs';

const sender='0x'+'1'.repeat(40),address='0x'+'2'.repeat(40);
const gate=()=>Promise.withResolvers();
function journal({n,writer,log,nonce=n,wait,failHash=false,failWrite=false}){
 const method='adjudicate',args=['claim-'+n,0,'proof-'+n],stage='adjudicate-r0',transactions={};
 const hash='0x'+String(n).padStart(64,'0');
 const receipt={hash,from_address:sender,to_address:address,statusName:'FINALIZED',result:6,result_name:'MAJORITY_AGREE',leader_only:false,
  data:{calldata:{raw:[...abi.calldata.encode({method,args})]}},
  consensus_data:{leader_receipt:[{execution_result:'SUCCESS'}],validators:[{mode:'validator',vote:'agree',execution_result:'SUCCESS'}]}};
 const client={account:{address:sender},readOperatorHistory:async()=>[],
  async writeContractWithIntent(call,before){
   log.push('nonce '+n);
   await before({nonce});
   log.push('sent '+n);
   if(failWrite)throw Error('broadcast response lost');
   return hash;
  },
  async getTransaction({hash:requested}){
   assert.equal(requested,hash);
   log.push('poll '+n);
   if(wait)await wait();
   return receipt;
  }};
 const save=()=>writer.evidence(async()=>{
  await tick();
  const entry=transactions[stage];
  if(failHash&&entry.hash)throw Error('journal unavailable after broadcast');
  log.push((entry.receipt?'final':entry.hash?'hash':'intent')+' '+n);
 });
 const options={client,address,sender,method,args,independent:true,transactions,stage,save,writer};
 return {transactions,options,run:()=>journaledReview(options)};
}
test('eight independent real journals send in nonce order, overlap polling and complete in reverse order',async()=>{
 const log=[],writer=createPipelineWriter(),pending=Array.from({length:8},gate);
 const jobs=pending.map((p,i)=>journal({n:i+1,writer,log,wait:()=>p.promise}).run());
 for(let i=0;i<200&&!log.includes('poll 8');i++)await tick();
 assert.deepEqual(log.filter(x=>!x.startsWith('poll')),pending.flatMap((_,i)=>['nonce','intent','sent','hash'].map(k=>k+' '+(i+1))));
 assert.equal(log.filter(x=>x.startsWith('poll')).length,8);
 for(let i=7;i>=0;i--){
  pending[i].resolve();
  const output=await jobs[i];
  assert.equal(output.receipt.statusName,'FINALIZED');
 }
 assert.deepEqual(log.slice(-8),[8,7,6,5,4,3,2,1].map(n=>'final '+n));
});
for(const fail of ['failHash','failWrite'])test('a lost broadcast or hash save fences pending signatures: '+fail,async()=>{
 const log=[],writer=createPipelineWriter();
 const a=journal({n:1,writer,log,[fail]:true}),b=journal({n:2,writer,log});
 const done=await Promise.allSettled([a.run(),b.run()]);
 assert.deepEqual(done.map(r=>r.status),['rejected','rejected']);
 assert.equal(writer.stopped,true);
 assert.deepEqual(log.filter(l=>l.startsWith('sent')),['sent 1']);
 assert.equal(b.transactions['adjudicate-r0'],undefined);
 assert.ok(a.transactions['adjudicate-r0'].intent);
});
test('a stale SDK nonce never signs, including after an earlier receipt completes',async()=>{
 const log=[],writer=createPipelineWriter();
 await journal({n:1,nonce:17,writer,log}).run();
 await assert.rejects(journal({n:2,nonce:17,writer,log}).run(),/fresh signer nonce/);
 assert.equal(log.includes('sent 2'),false);assert.equal(writer.stopped,true);
});
test('a staged hash resumes by read even when the new writer has stopped',async()=>{
 const log=[],writer=createPipelineWriter(),a=journal({n:1,writer,log});
 await a.run();writer.stop();
 const stage=a.transactions['adjudicate-r0'];
 delete stage.receipt;
 const resumed=await journaledTransaction(a.options);
 assert.equal(resumed.receipt.statusName,'FINALIZED');
 assert.equal(log.filter(l=>l==='sent 1').length,1);
});
test('report and index publication remain a single operation across eight writers',async()=>{
 const writer=createPipelineWriter(),log=[];
 await Promise.all(Array.from({length:8},(_,i)=>writer.evidence(async()=>{
  log.push('report '+i);await tick();log.push('index '+i);
 })));
 assert.deepEqual(log,Array.from({length:8},(_,i)=>['report '+i,'index '+i]).flat());
});
