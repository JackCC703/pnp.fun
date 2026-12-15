// The rendered workflows' expressions, evaluated with GitHub's comparison rules and with
// repository variables that are not set at all (null), not only empty.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {evaluateExpression,expressionIsTrue,looseEqual} from './github-expression.mjs';

const protocolCommit='6'.repeat(40);
function render(policy,t){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'open-workflow-expr-'));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 fs.mkdirSync(path.join(directory,'.open-math'));
 fs.writeFileSync(path.join(directory,'.open-math/open.json'),JSON.stringify({schemaVersion:5,id:'demo-track',
  policy:{path:'.open-math/open-policy.json'},protocol:{repository:'MuncleUscles/pnp.fun',commit:protocolCommit}}));
 fs.writeFileSync(path.join(directory,'.open-math/open-policy.json'),JSON.stringify(policy));
 const out=JSON.parse(execFileSync(process.execPath,['scripts/render-open-workflows.mjs',directory,protocolCommit],{encoding:'utf8',stdio:'pipe'}));
 return Object.fromEntries(out.files.map(name=>[name,fs.readFileSync(path.join(directory,'.github/workflows',name),'utf8')]));
}
const policies=[{version:6},{version:7},{version:8},{version:8,checker:'equivalence-ratchet-v1'}];

// The `if:` of a job, whether written on one line or folded over several.
function jobCondition(text,job){
 const block=text.match(new RegExp(`\\n  ${job}:\\n(?:    #[^\\n]*\\n)*    if: >-\\n((?:      [^\\n]*\\n)+)`));
 assert.ok(block,`job ${job} has a folded condition`);
 return block[1].split('\n').map(line=>line.trim()).join(' ').trim();
}
// Every expression of a workflow that reads a repository variable: ${{ }} bodies and folded job conditions.
function variableExpressions(text){
 // A `}}` inside a quoted string (the slot table is JSON) does not end the expression.
 const found=[];
 for(let start=text.indexOf('${{');start!==-1;start=text.indexOf('${{',start+3)){
  let end=start+3,quoted=false;
  for(;end<text.length&&(quoted||text.slice(end,end+2)!=='}}');end++)if(text[end]==="'")quoted=!quoted;
  assert.ok(end<text.length,'every expression is closed');
  found.push(text.slice(start+3,end));
 }
 for(const block of text.matchAll(/\n    if: >-\n((?:      [^\n]*\n)+)/g)){
  const body=block[1].split('\n').map(line=>line.trim()).join(' ').trim();
  if(!body.startsWith('${{'))found.push(body);
 }
 return found.filter(expression=>/\bvars\./.test(expression));
}
const variablesOf=expression=>[...new Set([...expression.matchAll(/\bvars\.([A-Z0-9_]+)/g)].map(match=>match[1]))];

test('GitHub compares a value that is not set with a string as numbers, so null equals "0"',()=>{
 assert.equal(looseEqual(null,'0'),true);
 assert.equal(looseEqual(null,''),true);
 assert.equal(looseEqual(null,'off'),false);
 assert.equal(looseEqual('','0'),false,'two strings are compared as strings');
 assert.equal(looseEqual('OFF','off'),true,'and without regard to case');
 // The condition as first shipped: skipped with the variable not set (keccak-proving, 12 Dec 2026).
 const shipped=`!contains(fromJSON('["0","off","false"]'), vars.OPEN_PREVERIFY_SWEEP)`;
 assert.equal(expressionIsTrue(shipped,{vars:{}}),false);
 assert.equal(expressionIsTrue(shipped,{vars:{OPEN_PREVERIFY_SWEEP:''}}),true);
 // A string is compared as a string.
 const fixed=`!contains(fromJSON('["0","off","false"]'), format('{0}', vars.OPEN_PREVERIFY_SWEEP))`;
 assert.equal(expressionIsTrue(fixed,{vars:{}}),true);
 assert.equal(expressionIsTrue(fixed,{vars:{OPEN_PREVERIFY_SWEEP:'0'}}),false);
 assert.throws(()=>evaluateExpression('hashFiles(1)',{}),/Unsupported function/);
 assert.throws(()=>evaluateExpression('unknown.value',{}),/Unknown context/);
});

test('the sweep runs unless its variable turns it off, and an unset variable means on',t=>{
 for(const policy of policies){
  const condition=jobCondition(render(policy,t)['preverify.yml'],'preverify');
  const runs=(event,vars,extra={})=>expressionIsTrue(condition,{vars,github:{ref:'refs/heads/main',event_name:event,
   event:event==='workflow_run'?{action:'completed',workflow_run:{conclusion:'success'}}:{},...extra}});
  // Not set at all, and set to nothing: both sweep triggers run.
  for(const vars of [{},{OPEN_PREVERIFY_SWEEP:''},{OPEN_PREVERIFY_SWEEP:'on'},{OPEN_PREVERIFY_SWEEP:'1'}]){
   assert.equal(runs('schedule',vars),true,'schedule '+JSON.stringify(vars));
   assert.equal(runs('workflow_run',vars),true,'workflow_run '+JSON.stringify(vars));
  }
  // The off values stop both, in any letter case.
  for(const value of ['0','off','false','OFF','False']){
   assert.equal(runs('schedule',{OPEN_PREVERIFY_SWEEP:value}),false,value);
   assert.equal(runs('workflow_run',{OPEN_PREVERIFY_SWEEP:value}),false,value);
  }
  // `schedule` keeps the schedule and stops the sweep after a worker run.
  assert.equal(runs('schedule',{OPEN_PREVERIFY_SWEEP:'schedule'}),true);
  assert.equal(runs('workflow_run',{OPEN_PREVERIFY_SWEEP:'schedule'}),false);
  // A worker run that was skipped whole starts no sweep; any other conclusion does.
  for(const [conclusion,expected] of [['skipped',false],['failure',true],['cancelled',true]])
   assert.equal(runs('workflow_run',{},{event:{action:'completed',workflow_run:{conclusion}}}),expected,conclusion);
  // The variable touches no other trigger, and nothing runs off main.
  for(const vars of [{},{OPEN_PREVERIFY_SWEEP:'off'}]){
   assert.equal(runs('workflow_dispatch',vars),true);
   assert.equal(runs('issue_comment',vars,{event:{action:'created',issue:{pull_request:{}},comment:{body:'Open-Mathematics-Claim: {}'}}}),true);
   assert.equal(runs('issue_comment',vars,{event:{action:'created',issue:{pull_request:{}},comment:{body:'hello'}}}),false);
   assert.equal(runs('schedule',vars,{ref:'refs/heads/other'}),false);
  }
 }
});

test('the sweep has one slot unless its variable lists more',t=>{
 const text=render({version:7},t)['preverify.yml'];
 const slots=text.match(/\n        slot: (\$\{\{[^\n]*\}\})\n/)?.[1];
 assert.ok(slots);
 const of=(event,vars)=>evaluateExpression(slots,{vars,github:{event_name:event}});
 for(const event of ['schedule','workflow_run']){
  assert.deepEqual(of(event,{}),[0]);
  assert.deepEqual(of(event,{OPEN_PREVERIFY_SWEEP_SLOTS:''}),[0]);
  assert.deepEqual(of(event,{OPEN_PREVERIFY_SWEEP_SLOTS:'[0,1,2]'}),[0,1,2]);
 }
 assert.deepEqual(of('workflow_dispatch',{OPEN_PREVERIFY_SWEEP_SLOTS:'[0,1,2]'}),[0]);
 assert.deepEqual(of('issue_comment',{}),[0]);
});

test('the preflight group, evaluated as GitHub does, gives two slots with nothing set and the listed count otherwise',t=>{
 const text=render({version:7},t)['preflight.yml'];
 const group=text.match(/\n      group: >-\n((?:        [^\n]*\n)+)/)?.[1].split('\n').map(line=>line.trim()).join(' ').trim();
 assert.ok(group,'the job group is a folded expression');
 const of=(runId,vars)=>evaluateExpression(group,{vars,github:{run_id:runId}});
 for(let id=48980456820;id<48980456840;id++){
  for(const vars of [{},{OPEN_PREFLIGHT_SLOTS:''},{OPEN_PREFLIGHT_SLOTS:'0'},{OPEN_PREFLIGHT_SLOTS:'11'},{OPEN_PREFLIGHT_UNCAPPED:'0'}])
   assert.equal(of(id,vars),`preflight-slot-${id%2}`,JSON.stringify(vars));
  for(let count=1;count<=10;count++)
   assert.equal(of(id,{OPEN_PREFLIGHT_SLOTS:String(count)}),`preflight-slot-${(id%10)%count}`);
  assert.equal(of(id,{OPEN_PREFLIGHT_UNCAPPED:'1',OPEN_PREFLIGHT_SLOTS:'4'}),`preflight-run-${id}`);
 }
});

test('every rendered expression that reads a variable gives the same result for a variable that is not set as for an empty one',t=>{
 const events=['schedule','workflow_run','workflow_dispatch','issue_comment'];
 let checked=0;
 for(const policy of policies){
  for(const [name,text] of Object.entries(render(policy,t))){
   for(const expression of variableExpressions(text)){
    const names=variablesOf(expression);
    for(const event of events){
     const context=vars=>({vars,github:{ref:'refs/heads/main',event_name:event,run_id:48980456823,
      event:{action:event==='workflow_run'?'completed':'created',workflow_run:{conclusion:'success'},issue:{pull_request:{}},comment:{body:'Open-Mathematics-Claim: {}'}}},
      inputs:{},matrix:{slot:0},steps:{prepare:{outputs:{ready:'true',needs_lean:'true'}}},needs:{}});
     const unset=evaluateExpression(expression,context({}));
     const empty=evaluateExpression(expression,context(Object.fromEntries(names.map(variable=>[variable,'']))));
     // An env line gives '' for both; a condition or a group must not change either.
     assert.deepEqual(unset??'',empty??'',`${name} (${JSON.stringify(policy)}), ${event}: ${expression}`);
     checked++;
    }
   }
  }
 }
 assert.ok(checked>=40,'the workflows read variables in expressions this test evaluated');
});

test('the worker job timeout and budget env follow OPEN_WORKER_BUDGET_MINUTES, and the timeout is always the budget plus 30 minutes',t=>{
 const budgets={'120':150,'180':210,'240':270,'300':330};
 const bad=['60','90','121','360','abc','0',' 300','','300 ','3e2'];
 for(const policy of policies){
  const text=render(policy,t)['research.yml'];
  const mine=variableExpressions(text).filter(expression=>/OPEN_WORKER_BUDGET_MINUTES/.test(expression));
  const timeout=mine.filter(expression=>/\[format\(/.test(expression)),env=mine.filter(expression=>!/\[format\(/.test(expression));
  assert.equal(timeout.length,1,'one timeout expression');
  assert.equal(env.length,1,'one env expression');
  // The timeout line belongs to the worker job; the sweep line sits beside the budget in the same env block.
  assert.match(text,/\n    timeout-minutes: \$\{\{ fromJSON\('\{"120":150,"180":210,"240":270,"300":330\}'\)\[format\('\{0\}', vars\.OPEN_WORKER_BUDGET_MINUTES\)\] \|\| (90|75) \}\}\n/);
  const fallback=policy.version===6?75:90;
  const run=value=>{
   const vars=value===undefined?{}:{OPEN_WORKER_BUDGET_MINUTES:value};
   const minutes=evaluateExpression(timeout[0],{vars});
   assert.equal(typeof minutes,'number',`timeout-minutes must be a number, got ${JSON.stringify(minutes)}`);
   return {timeout:minutes,budget:evaluateExpression(env[0],{vars})??''};
  };
  const label=`${JSON.stringify(policy)}`;
  for(const [value,minutes] of Object.entries(budgets)){
   const got=run(value);
   assert.equal(got.timeout,minutes,`${label} ${value}`);
   assert.equal(got.budget,value,`${label} ${value}`);
   // The job's timeout leaves 30 minutes after the budget it is told.
   assert.equal(got.timeout,Number(got.budget)+30,`${label} ${value}`);
  }
  for(const value of [undefined,...bad]){
   const got=run(value);
   assert.equal(got.timeout,fallback,`${label} ${JSON.stringify(value)}`);
   assert.equal(got.budget,'',`${label} ${JSON.stringify(value)}`);
  }
 }
});

// The two groups of preverify.yml: the workflow's (per pull request) and the job's (slot, sweep or manual).
function preverifyGroups(text){
 const fold=block=>block.split('\n').map(line=>line.trim()).join(' ').trim();
 const workflow=text.match(/\nconcurrency:\n  group: >-\n((?:    [^\n]*\n)+)  cancel-in-progress: false\njobs:/);
 const job=text.match(/\n    concurrency:\n      group: >-\n((?:        [^\n]*\n)+)      cancel-in-progress: false\n      queue: max\n/);
 assert.ok(workflow&&job,'preverify.yml has a workflow group and a job group');
 return {workflow:fold(workflow[1]),job:fold(job[1])};
}
const claimComment=(pr,body='Open-Mathematics-Claim: {}')=>({action:'created',issue:{number:pr,pull_request:{}},comment:{body}});

test('pre-verification jobs started by a comment share two slots per track unless a variable says otherwise',t=>{
 for(const policy of policies){
  const {job}=preverifyGroups(render(policy,t)['preverify.yml']);
  const group=(runId,vars,pr=7)=>evaluateExpression(job,{vars,inputs:{},matrix:{slot:0},github:{event_name:'issue_comment',run_id:runId,event:claimComment(pr)}});
  for(let id=48980456820;id<48980456840;id++){
   // Nothing set, set to nothing, or not a count from 1 to 10: two slots, whatever the pull request.
   for(const vars of [{},{OPEN_PREVERIFY_SLOTS:''},{OPEN_PREVERIFY_SLOTS:'0'},{OPEN_PREVERIFY_SLOTS:'11'},{OPEN_PREVERIFY_UNCAPPED:'0'}]){
    assert.equal(group(id,vars),`open-preverify-slot-${id%2}`,JSON.stringify(vars));
    assert.equal(group(id,vars,912),`open-preverify-slot-${id%2}`);
   }
   for(let count=1;count<=10;count++)assert.equal(group(id,{OPEN_PREVERIFY_SLOTS:String(count)}),`open-preverify-slot-${(id%10)%count}`);
   // The kill switch gives each pull request its own group again, as before the cap.
   assert.equal(group(id,{OPEN_PREVERIFY_UNCAPPED:'1',OPEN_PREVERIFY_SLOTS:'3'},912),'open-preverify-912');
  }
  // The preflight variables do not move it, and it does not move preflight.
  assert.equal(group(48980456821,{OPEN_PREFLIGHT_SLOTS:'7',OPEN_PREFLIGHT_UNCAPPED:'1'}),'open-preverify-slot-1');
 }
});

test('the sweep and manual pre-verification runs stay outside the comment slots',t=>{
 const {job}=preverifyGroups(render({version:7},t)['preverify.yml']);
 const group=(event,{inputs={},slot=0,vars={}}={})=>evaluateExpression(job,{vars,inputs,matrix:{slot},github:{event_name:event,run_id:48980456823,event:{}}});
 for(const vars of [{},{OPEN_PREVERIFY_SLOTS:'1'},{OPEN_PREVERIFY_UNCAPPED:'1'}]){
  for(const event of ['schedule','workflow_run']){
   assert.equal(group(event,{vars}),'open-preverify-sweep-0');
   assert.equal(group(event,{vars,slot:2}),'open-preverify-sweep-2');
  }
  assert.equal(group('workflow_dispatch',{vars,inputs:{comment_id:'7653619802'}}),'open-preverify-7653619802');
  assert.equal(group('workflow_dispatch',{vars,inputs:{preverify_offset:'3'}}),'open-preverify-batch-3-48980456823');
 }
});

test('one pre-verification at a time per pull request, and no other comment or trigger shares that group',t=>{
 for(const policy of policies){
  const {workflow}=preverifyGroups(render(policy,t)['preverify.yml']);
  const group=(event,payload,runId=48980456823)=>evaluateExpression(workflow,{vars:{},github:{event_name:event,run_id:runId,event:payload}});
  assert.equal(group('issue_comment',claimComment(7)),'open-preverify-pr-7');
  assert.equal(group('issue_comment',claimComment(7,'Open-Mathematics-Process: 123')),'open-preverify-pr-7');
  assert.equal(group('issue_comment',claimComment(8)),'open-preverify-pr-8');
  // A comment that is no claim would otherwise cancel a waiting pre-verification of the same pull request.
  assert.equal(group('issue_comment',claimComment(7,'looks good')),'open-preverify-run-48980456823');
  assert.equal(group('issue_comment',claimComment(7,'Open-Mathematics-Check')),'open-preverify-run-48980456823');
  // A comment on an issue that is no pull request, and every other trigger.
  assert.equal(group('issue_comment',{action:'created',issue:{number:7},comment:{body:'Open-Mathematics-Claim: {}'}}),'open-preverify-run-48980456823');
  assert.equal(group('workflow_dispatch',{},5),'open-preverify-run-5');
 }
});

test('sweep ticks share one workflow group, so a newer waiting tick replaces an older one',t=>{
 for(const policy of policies){
  const {workflow,job}=preverifyGroups(render(policy,t)['preverify.yml']);
  const group=(event,payload,runId=48980456823,vars={})=>evaluateExpression(workflow,{vars,github:{event_name:event,run_id:runId,event:payload}});
  assert.equal(group('schedule',{},5),'open-preverify-sweep');
  // A tick that starts no job stays out of the sweep group: it must not replace a waiting tick.
  assert.equal(group('workflow_run',{action:'completed',workflow_run:{conclusion:'skipped'}},11),'open-preverify-run-11');
  for(const off of ['0','off','false']){
   assert.equal(group('schedule',{},12,{OPEN_PREVERIFY_SWEEP:off}),'open-preverify-run-12');
   assert.equal(group('workflow_run',{action:'completed',workflow_run:{conclusion:'success'}},13,{OPEN_PREVERIFY_SWEEP:off}),'open-preverify-run-13');
  }
  assert.equal(group('schedule',{},14,{OPEN_PREVERIFY_SWEEP:'schedule'}),'open-preverify-sweep');
  assert.equal(group('workflow_run',{action:'completed',workflow_run:{conclusion:'success'}},15,{OPEN_PREVERIFY_SWEEP:'schedule'}),'open-preverify-run-15');
  assert.equal(group('workflow_run',{action:'completed',workflow_run:{conclusion:'success'}},6),'open-preverify-sweep');
  assert.equal(group('workflow_dispatch',{},7),'open-preverify-run-7');
  assert.equal(group('issue_comment',claimComment(7,'looks good'),8),'open-preverify-run-8');
  assert.equal(group('issue_comment',claimComment(7),9),'open-preverify-pr-7');
  // The job group of a sweep run is unchanged.
  for(const event of ['schedule','workflow_run'])assert.equal(evaluateExpression(job,{vars:{},inputs:{},matrix:{slot:1},github:{event_name:event,run_id:5,event:{}}}),'open-preverify-sweep-1');
  assert.doesNotMatch(workflow,/queue/);
 }
});

test('the short receipt variable reaches the worker verbatim and defaults to empty',t=>{
 for(const policy of policies){
  const research=render(policy,t)['research.yml'];
  const [expression]=variableExpressions(research).filter(value=>value.includes('OPEN_WORKER_SHORT_RECEIPTS'));
  for(const value of [undefined,'1','true','on','off','0','other'])
   assert.equal(evaluateExpression(expression,{vars:value===undefined?{}:{OPEN_WORKER_SHORT_RECEIPTS:value}}),value??'');
 }
});

test('intake-cap.yml check and sweep jobs gate on event type and OPEN_INTAKE_CAP',t=>{
 for(const policy of policies){
  const capText=render(policy,t)['intake-cap.yml'];
  const checkCondition=jobCondition(capText,'check');
  const sweepCondition=jobCondition(capText,'sweep');
  const runsCheck=(vars,{eventName='pull_request_target',baseRef='research',action='opened',changes=null}={})=>expressionIsTrue(checkCondition,{
   vars,
   github:{event_name:eventName,event:{action,changes,pull_request:{base:{ref:baseRef}}}},
  });
  const runsSweep=(vars,{eventName='schedule'}={})=>expressionIsTrue(sweepCondition,{
   vars,
   github:{event_name:eventName,event:{}},
  });
  for(const vars of [{},{OPEN_INTAKE_CAP:''},{OPEN_INTAKE_CAP:'off'},{OPEN_INTAKE_CAP:'0'},{OPEN_INTAKE_CAP:'false'},{OPEN_INTAKE_CAP:'1'}]){
   assert.equal(runsCheck(vars,{baseRef:'research'}),false,'check '+JSON.stringify(vars));
   assert.equal(runsSweep(vars,{eventName:'schedule'}),false,'sweep schedule '+JSON.stringify(vars));
   assert.equal(runsSweep(vars,{eventName:'workflow_dispatch'}),false,'sweep dispatch '+JSON.stringify(vars));
  }
  assert.equal(runsCheck({OPEN_INTAKE_CAP:'report'}),true);
  assert.equal(runsCheck({OPEN_INTAKE_CAP:'enforce'}),true);
  assert.equal(runsCheck({OPEN_INTAKE_CAP:'REPORT'}),true);
  assert.equal(runsCheck({OPEN_INTAKE_CAP:'enforce'},{action:'reopened'}),true);
  assert.equal(runsCheck({OPEN_INTAKE_CAP:'enforce'},{baseRef:'main'}),false);
  assert.equal(runsCheck({OPEN_INTAKE_CAP:'enforce'},{eventName:'schedule'}),false);
  assert.equal(runsCheck({OPEN_INTAKE_CAP:'enforce'},{eventName:'workflow_dispatch'}),false);
  // Title/body edits do not run; retargeting base branch to research does run.
  assert.equal(runsCheck({OPEN_INTAKE_CAP:'enforce'},{action:'edited',changes:{title:{from:'old'}}}),false);
  assert.equal(runsCheck({OPEN_INTAKE_CAP:'enforce'},{action:'edited',changes:null}),false);
  assert.equal(runsCheck({OPEN_INTAKE_CAP:'enforce'},{action:'edited',changes:{base:{ref:{from:'main'}}}}),true);
  assert.equal(runsCheck({OPEN_INTAKE_CAP:'enforce'},{action:'edited',baseRef:'main',changes:{base:{ref:{from:'research'}}}}),false);
  // Sweep runs only on schedule and workflow_dispatch when OPEN_INTAKE_CAP is report or enforce.
  assert.equal(runsSweep({OPEN_INTAKE_CAP:'report'},{eventName:'schedule'}),true);
  assert.equal(runsSweep({OPEN_INTAKE_CAP:'enforce'},{eventName:'schedule'}),true);
  assert.equal(runsSweep({OPEN_INTAKE_CAP:'report'},{eventName:'workflow_dispatch'}),true);
  assert.equal(runsSweep({OPEN_INTAKE_CAP:'enforce'},{eventName:'workflow_dispatch'}),true);
  assert.equal(runsSweep({OPEN_INTAKE_CAP:'enforce'},{eventName:'pull_request_target'}),false);
 }
});

test('research.yml primary rejection continues batch-drain while unhandled primary errors skip drain and fail the job',t=>{
 for(const policy of policies){
  const research=render(policy,t)['research.yml'];
  const drainIf=research.match(/- name: Batch-drain pre-verified claims\n        if: ([^\n]+)\n/)?.[1];
  const failIf=research.match(/- name: Fail if primary step hit an unhandled error\n        if: ([^\n]+)\n/)?.[1];
  assert.ok(drainIf&&failIf,JSON.stringify(policy));
  const evalSteps=({success=true,cancelled=false,handoff='',outcome='success',settled}={})=>{
   const ctx={
    success:()=>success,
    cancelled:()=>cancelled,
    steps:{
     claim:{outputs:{handoff}},
     primary:{outcome,outputs:settled===undefined?{}:{settled_claim_failure:settled}},
    },
   };
   return {
    drain:expressionIsTrue(drainIf,ctx),
    fail:expressionIsTrue(failIf,ctx),
   };
  };
  // Primary succeeded or skipped (no primary claim): drain runs, fail step skipped.
  assert.deepEqual(evalSteps({outcome:'success'}),{drain:true,fail:false});
  assert.deepEqual(evalSteps({outcome:'skipped'}),{drain:true,fail:false});
  // Settled contributor claim failure: drain STILL runs on the warm runner, fail step skipped.
  assert.deepEqual(evalSteps({outcome:'failure',settled:'true'}),{drain:true,fail:false});
  // Unhandled primary error (settled_claim_failure unset, empty, or false): drain skipped, fail step exits 1.
  for(const settled of [undefined,'','false']){
   assert.deepEqual(evalSteps({outcome:'failure',settled}),{drain:false,fail:true},String(settled));
  }
  // Handoff skips drain without triggering unhandled-error fail step.
  assert.deepEqual(evalSteps({handoff:'true',outcome:'skipped'}),{drain:false,fail:false});
  // Earlier step failed (e.g. npm ci / select / Lean build): drain skipped.
  assert.deepEqual(evalSteps({success:false,outcome:'skipped'}),{drain:false,fail:false});
  // Cancelled job: both drain and fail step skipped.
  assert.deepEqual(evalSteps({success:false,cancelled:true,outcome:'failure'}),{drain:false,fail:false});
 }
});

test('research.yml process GITHUB_READ_TOKEN evaluates to empty when EXECUTOR_GITHUB_TOKEN is unset or empty',t=>{
 for(const policy of policies){
  const research=render(policy,t)['research.yml'];
  const proc=research.slice(research.indexOf('\n  process:\n'));
  const tokens=[...proc.matchAll(/GITHUB_READ_TOKEN: (\$\{\{[^\n]+\}\})/g)].map(m=>m[1]);
  assert.equal(tokens.length,4,JSON.stringify(policy));
  for(const expr of tokens){
   assert.equal(evaluateExpression(expr,{secrets:{}}),'');
   assert.equal(evaluateExpression(expr,{secrets:{EXECUTOR_GITHUB_TOKEN:''}}),'');
   assert.equal(evaluateExpression(expr,{secrets:{EXECUTOR_GITHUB_TOKEN:'ghp_executor'}}),'ghp_executor');
  }
 }
});
