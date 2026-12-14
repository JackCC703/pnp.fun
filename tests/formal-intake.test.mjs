import test from 'node:test';
import assert from 'node:assert/strict';
import {assessIntake,cooldownUntil,intakeChecks,intakeEnvironment,intakeMode,intakeSummary,staticIntake,validateIntakeConfig} from '../src/formal-intake.mjs';
import {creditedIntakeRow,indexCreditedStatement,readIntakeRows} from '../github/intake-index.mjs';
import {gitBlobSha} from '../github/evidence-file.mjs';
import {finishFormalIntake} from '../github/open-verify.mjs';
import {isolatedProofRejection} from '../github/preverify-cache.mjs';
import {validateFullLeanBundle} from '../src/full-lean.mjs';

const off=Object.fromEntries(intakeChecks.map(k=>['OPEN_INTAKE_'+k.toUpperCase(),'off']));
const env=(key,mode)=>({...off,['OPEN_INTAKE_'+key.toUpperCase()]:mode});
const bundle={version:2,source:'\timport Mathlib.Foo\ntheorem result : True := by trivial',imports:[],dependencies:[],theorem:'result'};
const hash='f'.repeat(64),contract='0x'+'b'.repeat(40),id='pr-2-aaaaaaaaaaaa-bbbbbbbbbbbb';
const earlier={id,statement_hash:hash,declarations:['EthLib.Foo']};
const probe={statement_hash:hash,target:{roots:{EthLib:1,Init:2},declarations:['EthLib.Foo'],truncated:false},
 parts:{total:2,fallen:1,by_tactic:{rfl:1}}};
const assess=(options={})=>assessIntake({statementHash:hash,kind:'lemma',probe,index:[earlier],...options});

test('static intake is root-only and skips comments, strings and longer identifiers',()=>{
 assert.equal(staticIntake(bundle,off),undefined);
 assert.equal(staticIntake(bundle,{}).line,1);
 for(const command of ['import X','module','prelude']){
  const input={...bundle,source:'/-\n  import Example\n-/\n  '+command};
  assert.equal(staticIntake(input,env('static','report')).line,4);
  assert.throws(()=>staticIntake(input,env('static','enforce')),/Line 4/);
 }
 const clean={...bundle,source:'/- module\n prelude\n-/\ndef modules := "import T"\n-- prelude'};
 assert.deepEqual(staticIntake(clean,env('static','enforce')),{status:'pass'});
 assert.equal(staticIntake({version:1},{}),undefined);
 assert.doesNotThrow(()=>validateFullLeanBundle(bundle));
 assert.equal(isolatedProofRejection({ok:false,error:'Proof verifier rejected: Isolated verifier rejected: Line 1'}),true);
});

test('descriptor roots and optional threshold are bounded and strictly typed',()=>{
 for(const config of [undefined,{}, {targetRoots:['EthLib','Statement'],trivialThreshold:0.5}])validateIntakeConfig(config);
 for(const config of [[],{targetRoots:[]},{targetRoots:['EthLib','EthLib']},{targetRoots:['A.B']},
  {trivialThreshold:null},{trivialThreshold:-1},{trivialThreshold:1.01},{threshold:0.5}])assert.throws(()=>validateIntakeConfig(config));
 assert.equal(intakeMode('static',{}),'report');
 assert.deepEqual(intakeEnvironment(off),off);
});

test('all off omits intake and never reads an evidence index',async()=>{
 const result={statement_hash:hash};
 await finishFormalIntake({github:{request:()=>assert.fail('all off')},problem:{deployment:{contract},policy:{},descriptor:{}},
  submission:{kind:'lemma'},env:off,result});
 assert.deepEqual(result,{statement_hash:hash});
});

const libraries=['Init','Lean','Std','Mathlib','Batteries','Aesop','Qq','Plausible',
 'ProofWidgets','ImportGraph','LeanSearchClient','Cli'];
const librariesOnly={roots:Object.fromEntries(libraries.map(r=>[r,1])),declarations:[],truncated:false};

for(const mode of ['off','report','enforce']){
 test('target rule with and without track roots in '+mode,()=>{
  const run=(target,config)=>assess({env:env('target',mode),probe:{...probe,target},config});
  for(const [target,config,hit] of [
   [librariesOnly,{},false],[librariesOnly,{targetRoots:['Mathlib']},false],
   [{roots:{},declarations:[],truncated:false},{},false],
   [probe.target,{},true],[probe.target,{targetRoots:['EthLib']},true],
   [probe.target,{targetRoots:['Statement','Init']},false]
  ]){
   if(mode==='enforce'&&!hit)assert.throws(()=>run(target,config),/Isolated verifier rejected: Target rule failed.*root statement uses a declaration/);
   else assert.equal(run(target,config)?.target?.status,mode==='off'?undefined:hit?'pass':'finding');
  }
 });

 test('triviality threshold and exemptions in '+mode,()=>{
  const vars=env('trivial',mode);
  const check=(options,status)=>{
   const run=()=>assess({env:vars,...options});
   if(mode==='enforce'&&status==='finding')assert.throws(run,/Triviality rule failed \(1\/2 parts closed.*revise the root statement/);
   else assert.equal(run()?.parts?.status,mode==='off'?undefined:status);
  };
  check({},'finding');
  check({config:{trivialThreshold:0.51}},'pass');
  check({env:{...vars,OPEN_INTAKE_TRIVIAL_THRESHOLD:'0.5'},config:{trivialThreshold:1}},'finding');
  check({env:{...vars,OPEN_INTAKE_TRIVIAL_THRESHOLD:'1'},config:{trivialThreshold:0}},'pass');
  for(const value of ['', 'bad', '-1', '1.1'])
   check({env:{...vars,OPEN_INTAKE_TRIVIAL_THRESHOLD:value},config:{trivialThreshold:1}},'pass');
  check({kind:'counterexample'},'exempt');
  const milestone={id:'bound',statement_hash:hash};
  check({milestones:[milestone]},'exempt');
  check({milestones:[{...milestone,retired:true}]},'finding');
  check({milestones:[{...milestone,statement_hash:'0'.repeat(64)}]},'finding');
 });

 test('probe cap preserves only the completed target in '+mode,()=>{
  const vars={...env('target',mode),OPEN_INTAKE_TRIVIAL:mode};
  const run=target=>assess({env:vars,probe:{...probe,target,parts:null}});
  const result=run(probe.target);
  if(mode==='off'){assert.equal(result,undefined);return;}
  assert.equal(result.target.status,'pass');
  assert.deepEqual(result.parts,{status:'unavailable'});
  assert.match(intakeSummary(result),/Triviality probe unavailable/);
  if(mode==='enforce')assert.throws(()=>run(librariesOnly),/Target rule failed/);
  else assert.equal(run(librariesOnly).target.status,'finding');
 });
}

test('target and triviality failures reach the worker when the credit index is unavailable',async t=>{
 const warnings=t.mock.method(console,'warn',()=>{});
 const github={async request(){throw Error('index unavailable');}};
 for(const rule of ['target','trivial']){
  const result={statement_hash:hash,intake_probe:{...probe,target:librariesOnly}};
  await assert.rejects(finishFormalIntake({github,env:env(rule,'enforce'),result,
   problem:{deployment:{contract},descriptor:{},policy:{}},submission:{kind:'lemma'}}),
   error=>isolatedProofRejection({ok:false,error:'Proof verifier rejected: '+error.message}));
 }
 assert.equal(warnings.mock.callCount(),0);
});

test('simultaneous failures explain both changes and exemptions only apply to triviality',()=>{
 const opts={env:{...env('target','enforce'),OPEN_INTAKE_TRIVIAL:'enforce'},probe:{...probe,target:librariesOnly}};
 assert.throws(()=>assess(opts),/Target rule failed.*Triviality rule failed/);
 assert.throws(()=>assess({...opts,kind:'counterexample'}),error=>
  /Target rule failed/.test(error.message)&&!error.message.includes('Triviality rule failed'));
});

test('worker forwards the probe budget and threshold override',()=>{
 const vars={...off,OPEN_INTAKE_PROBE_SECONDS:'5',OPEN_INTAKE_TRIVIAL_THRESHOLD:'0'};
 assert.deepEqual(intakeEnvironment(vars),vars);
 const result=assess({env:{...env('trivial','report'),OPEN_INTAKE_TRIVIAL_THRESHOLD:'0'},
  probe:{...probe,parts:{total:1,fallen:0,by_tactic:{}}}});
 assert.equal(result.parts.status,'finding');
 assert.equal(result.parts.threshold,0);
});

test('duplicate enforcement uses the independent audited hash and names the earlier record',()=>{
 assert.equal(assess({env:off}),undefined);
 assert.equal(assess({env:env('duplicate','report')}).duplicate.id,id);
 assert.throws(()=>assess({env:env('duplicate','enforce')}),new RegExp(id));
 assert.equal(assess({env:env('duplicate','enforce'),statementHash:'0'.repeat(64)}).duplicate.status,'no-indexed-match');
 assert.equal(assess({env:env('duplicate','enforce'),index:null}).duplicate.status,'unavailable');
});

test('coverage reports the union and reports uncertainty for unreadable or truncated inputs',()=>{
 const target={...probe.target,declarations:['EthLib.Foo','EthLib.Bar']};
 const run=(index,targetOverride=target)=>assess({env:{},probe:{...probe,target:targetOverride},index}).coverage;
 assert.equal(run([earlier,{declarations:['EthLib.Bar']}]),'covered');
 assert.equal(run([earlier]),'uncovered-in-index');
 assert.equal(run([{...earlier,truncated:true}]),'unknown');
 assert.equal(run([earlier],{...target,truncated:true}),'unknown');
 assert.equal(run(null),'unknown');
});

test('probe unavailable produces a signed-result field and tracker text in every active mode',()=>{
 for(const mode of ['report','enforce']){
  const result=assess({env:{...env('target',mode),OPEN_INTAKE_TRIVIAL:mode},probe:null});
  assert.equal(result.probe,'unavailable');
  assert.match(intakeSummary(result),/probe unavailable/);
  assert.equal(result.parts,undefined);
 }
});

test('cooldown starts at failure six, caps at twelve hours and never mutates the queue',()=>{
 const now=Date.now(),wallet=contract;
 const rows=Array.from({length:35},(_,i)=>({wallet,status:i%2?'rejected':'invalid',updatedAt:new Date(now-i*1000).toISOString()}));
 const snapshot=structuredClone(rows);
 for(const mode of ['off','report','enforce']){
  const vars=env('cooldown',mode);
  assert.equal(cooldownUntil(rows.slice(0,5),wallet,vars,now),undefined);
  assert.equal(cooldownUntil(rows.slice(0,6),wallet,vars,now),mode==='off'?undefined:new Date(now+1800000).toISOString());
  assert.equal(cooldownUntil(rows,wallet,vars,now),mode==='off'?undefined:new Date(now+43200000).toISOString());
  assert.equal(cooldownUntil(rows,wallet,vars,now+43200000),undefined);
  for(const status of ['credited','approved'])assert.equal(cooldownUntil([{...rows[0],status},...rows],wallet,vars,now),undefined);
 }
 assert.deepEqual(rows,snapshot);
});

test('only a credited formal report is indexed and conflicting evidence writes are retried',async()=>{
 const report={id,status:'credited',record:{status:'credited'},attestation:{evidence:{statement_hash:hash,evidence_kind:'formal',intake:assess({env:{}})}}};
 const row=creditedIntakeRow(report);
 assert.equal(row.id,id);
 assert.equal(creditedIntakeRow({...report,record:{status:'approved'}}),undefined);
 const file='intake/'+contract+'.json';
 let saved=null,puts=0;
 const github={async request(_,options){
  if(options?.method==='PUT'){
   puts++;
   if(puts===1)throw Error('GitHub 409');
   saved=Buffer.from(options.body.content,'base64');
   return {};
  }
  if(!saved)throw Error('GitHub 404');
  return {path:file,type:'file',sha:gitBlobSha(saved),size:saved.length,encoding:'base64',content:saved.toString('base64')};
 }};
 await indexCreditedStatement(github,contract,row);
 await indexCreditedStatement(github,contract,row);
 assert.equal(puts,2);
 assert.deepEqual(await readIntakeRows(github,contract),[row]);
});

test('enforcing an index match requires a finalized formal credit from this ledger',async()=>{
 const raw=Buffer.from(JSON.stringify({version:1,records:[earlier]}));
 const github={request:async()=>({path:'intake/'+contract+'.json',type:'file',sha:gitBlobSha(raw),size:raw.length,
  encoding:'base64',content:raw.toString('base64')})};
 const options={github,env:env('duplicate','enforce'),problem:{deployment:{contract,repository:'Org/Track'},policy:{},descriptor:{}},
  submission:{kind:'lemma'}};
 const evidence={contract,repository:'Org/Track',evidence_kind:'formal',id,statement_hash:hash};
 const call=record=>finishFormalIntake({...options,result:{statement_hash:hash},readCredited:async()=>record});
 await assert.rejects(call({status:'credited',evidence}),new RegExp(id));
 for(const record of [{status:'approved',evidence},{status:'credited',evidence:{...evidence,statement_hash:'0'.repeat(64)}}])
  assert.equal((await call(record)).intake.duplicate.status,'unavailable');
});
