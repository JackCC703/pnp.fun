import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {preverifyRunName} from '../github/preverify-cache.mjs';
import {PREVERIFY_WAIT_CAP_MS} from '../github/open-select.mjs';

const protocolCommit='6'.repeat(40);
const allFiles=['research.yml','federation.yml','preverify.yml','intake-cap.yml','verify-readiness.yml'];
const ratchetOnly={version:8,checker:'equivalence-ratchet-v1'};
const DISK='sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /opt/hostedtoolcache/CodeQL\n          df -h /';

function renderPolicy(policy,t){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'open-workflow-v7-'));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 fs.mkdirSync(path.join(directory,'.open-math'));
 fs.writeFileSync(path.join(directory,'.open-math/open.json'),JSON.stringify({schemaVersion:5,id:'demo-track',
  policy:{path:'.open-math/open-policy.json'},protocol:{repository:'MuncleUscles/pnp.fun',commit:protocolCommit}}));
 fs.writeFileSync(path.join(directory,'.open-math/open-policy.json'),JSON.stringify(policy));
 const out=JSON.parse(execFileSync(process.execPath,['scripts/render-open-workflows.mjs',directory,protocolCommit],{encoding:'utf8',stdio:'pipe'}));
 return {out,read:name=>fs.readFileSync(path.join(directory,'.github/workflows',name),'utf8')};
}
// A literal timeout, or the default of the worker job's expression (the long job's budgets are tested apart).
// Job timeouts only (four spaces deep): a literal, or the default of the worker job's expression (the long job's budgets are tested apart).
const timeouts=text=>[...text.matchAll(/^    timeout-minutes: (?:(\d+)|\$\{\{ [^\n]* \|\| (\d+) \}\})\n/gm)].map(m=>Number(m[1]??m[2]));
// Step timeouts (eight spaces deep), by step name.
const stepTimeouts=text=>Object.fromEntries([...text.matchAll(/^      - name: ([^\n]+)\n(?:        (?:id|if): [^\n]+\n)*        timeout-minutes: (\d+)\n/gm)].map(m=>[m[1],Number(m[2])]));
const diskSteps=text=>(text.match(/- name: Free runner disk space/g)||[]).length;
const cleanupBeforeBuild=/- name: Free runner disk space\n(?:        if: [^\n]+\n)?        run: \|\n          sudo rm -rf [^\n]+\n          df -h \/\n      - name: [^\n]+\n(?:        working-directory: protocol\n)?(?:        if: [^\n]+\n)?(?:        timeout-minutes: \d+\n)?        run: bash github\/build-full-lean-v7\.sh/;

test('renders preverify and verify-readiness for Policy v6 and v7',t=>{
 for(const version of [6,7]){
  const {out,read}=renderPolicy({version},t);
  // Lean v7 tracks also render the hosted Open-Mathematics-Check preflight.
  assert.deepEqual(out.files,version===7?['research.yml','federation.yml','preflight.yml','preverify.yml','intake-cap.yml','verify-readiness.yml']:allFiles);
  const preverify=read('preverify.yml'),readiness=read('verify-readiness.yml');
  for(const name of ['STATIC','TARGET','TRIVIAL','DUPLICATE','TRIVIAL_THRESHOLD','PROBE_SECONDS','SINCE']){
   const binding="OPEN_INTAKE_"+name+": ${{ vars.OPEN_INTAKE_"+name+" || '' }}";
   for(const file of ['research.yml','preverify.yml',...(version===7?['preflight.yml']:[])])assert.ok(read(file).includes(binding),file);
  }
  for(const file of out.files)assert.ok(!read(file).includes('OPEN_INTAKE_COOLDOWN'),file+' must not bind removed cooldown var');
  const gate=read('research.yml').split('\n  process:')[0];
  const proc=read('research.yml').split('\n  process:')[1];
  assert.ok(gate.includes("OPEN_INTAKE_SINCE: ${{ vars.OPEN_INTAKE_SINCE || '' }}"));
  for(const name of ['OPEN_INTAKE_CAP','OPEN_INTAKE_UNCREDITED_POOL','OPEN_INTAKE_FAILURE_LOCKOUT','OPEN_INTAKE_LOCKOUT_SINCE']){
   const binding=`${name}: \${{ vars.${name} || '' }}`;
   assert.ok(gate.includes(binding),'gate '+name);
   assert.ok(proc.includes(binding),'process '+name);
   assert.ok(preverify.includes(binding),'preverify '+name);
   assert.ok(read('intake-cap.yml').includes(binding),'intake-cap '+name);
  }
  assert.match(preverify,/run: node github\/open-preverify\.mjs --prepare/);
  assert.match(preverify,/run: node github\/open-preverify\.mjs --verify/);
  assert.match(preverify,new RegExp('ref: '+protocolCommit));
  assert.match(preverify,/uses: actions\/upload-artifact@/);
  assert.match(readiness,/check-verifier\.py \.\.\/problem/);
  assert.match(readiness,new RegExp('ref: '+protocolCommit));
  assert.match(readiness,/^name: demo-track Lean v/);
  const script=version===7?'build-full-lean-v7[.]sh':'build-full-lean[.]sh';
  for(const text of [preverify,readiness])assert.match(text,new RegExp('run: bash github/'+script+'\\n'));
 }
});

test('STUDIO_API_KEY reaches select, worker, batch-drain and preverify steps on every policy',t=>{
 for(const policy of [{version:6},{version:7},{version:8},ratchetOnly]){
  const {read}=renderPolicy(policy,t);
  for(const script of ['open-select','open-worker','open-batch-drain']){
   const step=read('research.yml').match(new RegExp('run: node github/'+script+'[.]mjs\\n        env:\\n((?:          [^\\n]+\\n)+)'));
   assert.ok(step,script+' step');
   assert.match(step[1],/STUDIO_API_KEY: \$\{\{ secrets\.STUDIO_API_KEY \}\}/);
  }
  assert.equal((read('preverify.yml').match(/STUDIO_API_KEY: \$\{\{ secrets\.STUDIO_API_KEY \}\}/g)||[]).length,2);
 }
});

test('the gate job filters runs outside the executor queue and the process job drains and syncs accounts',t=>{
 for(const policy of [{version:6},{version:7},{version:8},ratchetOnly]){
  const research=renderPolicy(policy,t).read('research.yml');
  const jobs=[...research.matchAll(/^  ([a-z]+):\n/gm)].map(m=>m[1]);
  assert.deepEqual(jobs.filter(name=>['gate','process','accounts'].includes(name)),['gate','process']);
  const gate=research.slice(research.indexOf('\n  gate:\n'),research.indexOf('\n  process:\n'));
  const process=research.slice(research.indexOf('\n  process:\n'));
  // The gate never joins the queue, never signs, and only reports whether there is work.
  assert.doesNotMatch(gate,/concurrency:|research-executor|SIGNING_KEY/);
  assert.match(gate,/    outputs:\n      work: \$\{\{ steps\.gate\.outputs\.work \}\}\n/);
  assert.match(gate,/        id: gate\n        run: node github\/open-select\.mjs --gate\n/);
  assert.match(gate,/github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'/);
  // Both gate limits come from repository variables, so either rule can be changed or turned off without a release.
  assert.match(gate,/          OPEN_GATE_MAX_WAITING: \$\{\{ vars\.OPEN_GATE_MAX_WAITING \|\| '' \}\}\n          OPEN_GATE_SCHEDULE_MAX_WAITING: \$\{\{ vars\.OPEN_GATE_SCHEDULE_MAX_WAITING \|\| '' \}\}\n/);
  assert.doesNotMatch(process,/OPEN_GATE_/);
  // A failed gate lets the run through; only a successful "no work" answer skips the queue.
  assert.match(process,/^\n  process:\n    needs: gate\n(?:    #[^\n]*\n)?    if: >-\n      \$\{\{ !cancelled\(\) && needs\.gate\.result != 'skipped' &&\n      \(needs\.gate\.result != 'success' \|\| needs\.gate\.outputs\.work != 'false'\) \}\}\n/);
  assert.equal((research.match(/group: research-executor/g)||[]).length,1);
  // Selection under the lock does not wait for a wallet submission; the gate already did.
  assert.match(process,/run: node github\/open-select\.mjs\n        env:\n(?:          [^\n]+\n)*          OPEN_SELECT_INTAKE_POLL: \$\{\{ needs\.gate\.result == 'success' && '0' \|\| '1' \}\}\n/);
  assert.doesNotMatch(gate,/OPEN_SELECT_INTAKE_POLL/);
  assert.match(process,/      OPEN_WORKER_PIPELINE: \$\{\{ vars\.OPEN_WORKER_PIPELINE \|\| '' \}\}\n/);
  assert.match(process,/      OPEN_WORKER_READ_AHEAD: \$\{\{ vars\.OPEN_WORKER_READ_AHEAD \|\| '' \}\}\n/);
  assert.match(process,/      OPEN_WORKER_ACT_ON_ACCEPTED: \$\{\{ vars\.OPEN_WORKER_ACT_ON_ACCEPTED \|\| '' \}\}\n/);
  assert.match(process,/      OPEN_WORKER_CREDIT_AFTER_FINALITY: \$\{\{ vars\.OPEN_WORKER_CREDIT_AFTER_FINALITY \|\| '' \}\}\n/);
  assert.match(process,/      OPEN_WORKER_SHORT_RECEIPTS: \$\{\{ vars\.OPEN_WORKER_SHORT_RECEIPTS \|\| '' \}\}\n/);
  const steps=[...process.matchAll(/      - name: ([^\n]+)\n((?:        [^\n]+\n)+)/g)].map(([,name,body])=>({name,body}));
  const names=steps.map(step=>step.name);
  assert.deepEqual(names.slice(-4),["Verify and implement GenLayer's final decision",'Batch-drain pre-verified claims','Fail if primary step hit an unhandled error','Reconcile native GitHub identity and points']);
  // A settled contributor claim failure keeps the warm runner draining; an unhandled primary error skips the drain and fails the job.
  assert.match(gate,/- name: Confirm deployment catch-up\n        if: steps\.gate\.outputs\.deployment_catchup == 'true'\n/);
  assert.match(steps.at(-4).body,/^        id: primary\n        if: steps\.claim\.outputs\.comment_id != ''\n        timeout-minutes: (?:75|90)\n        continue-on-error: true\n        run: node github\/open-worker\.mjs\n/);
  assert.match(steps.at(-3).body,/^        if: \$\{\{ success\(\) && steps\.claim\.outputs\.handoff != 'true' && \(steps\.primary\.outcome == 'success' \|\| steps\.primary\.outcome == 'skipped' \|\| steps\.primary\.outputs\.settled_claim_failure == 'true'\) \}\}\n        run: node github\/open-batch-drain\.mjs\n/);
  assert.match(steps.at(-2).body,/^        if: \$\{\{ !cancelled\(\) && steps\.primary\.outcome == 'failure' && steps\.primary\.outputs\.settled_claim_failure != 'true' \}\}\n        run: exit 1\n$/);
  assert.match(steps.at(-1).body,/^        if: \$\{\{ !cancelled\(\) && steps\.claim\.outputs\.handoff != 'true' \}\}\n/);
  assert.match(steps.at(-1).body,/run: node github\/sync-accounts\.mjs \.\.\/problem\n        env:\n          GITHUB_TOKEN: \$\{\{ github\.token \}\}\n          GITHUB_READ_TOKEN: \$\{\{ secrets\.EXECUTOR_GITHUB_TOKEN \|\| '' \}\}\n          EXECUTOR_SIGNING_KEY: \$\{\{ secrets\.EXECUTOR_SIGNING_KEY \}\}\n$/);
 }
});

test('Policy v7 timeouts are widened; Policy v6 timeouts are unchanged',t=>{
 const v6=renderPolicy({version:6},t).read,v7=renderPolicy({version:7},t).read,v8=renderPolicy({version:8},t).read;
 // Gate job, then the process job (which now also runs the account sync).
 assert.deepEqual(timeouts(v6('research.yml')),[10,75]);
 assert.deepEqual(timeouts(v6('preverify.yml')),[40]);
 assert.deepEqual(timeouts(v6('verify-readiness.yml')),[45]);
 assert.deepEqual(timeouts(v6('federation.yml')),[30]);
 assert.deepEqual(timeouts(v7('research.yml')),[10,90]);
 // The select step may wait up to PREVERIFY_WAIT_CAP_MS for a running pre-verification
 // before it builds Lean, so the process job gets exactly that much more than its old
 // 55 (v6) or 70 (v7) minutes.
 const waitCapMinutes=PREVERIFY_WAIT_CAP_MS/60_000;
 assert.equal(timeouts(v6('research.yml'))[1]-55,waitCapMinutes);
 assert.equal(timeouts(v7('research.yml'))[1]-70,waitCapMinutes);
 assert.equal(timeouts(v8('research.yml'))[1]-70,waitCapMinutes);
 assert.deepEqual(timeouts(v7('preverify.yml')),[55]);
 assert.deepEqual(timeouts(v7('verify-readiness.yml')),[60]);
 assert.deepEqual(timeouts(v8('preflight.yml')),[55]);
 assert.deepEqual(timeouts(v7('federation.yml')),[30]);
});

test('the worker job\'s steps before the drain keep the old job timeout as their own, so a long job\'s timeout does not cover a hang there',t=>{
 const steps={'Select a valid signed claim':90,'Build pinned isolated Lean':90,"Verify and implement GenLayer's final decision":90};
 assert.deepEqual(stepTimeouts(renderPolicy({version:7},t).read('research.yml')),steps);
 assert.deepEqual(stepTimeouts(renderPolicy({version:8},t).read('research.yml')),{...steps,'Build pinned isolated ratchet checker':90});
 assert.deepEqual(stepTimeouts(renderPolicy({version:6},t).read('research.yml')),Object.fromEntries(Object.keys(steps).map(name=>[name,75])));
 // The drain and the reconciliation have none: the pipeline limits its own calls.
 for(const version of [6,7,8]){
  const text=renderPolicy({version},t).read('research.yml');
  assert.doesNotMatch(text,/name: Batch-drain pre-verified claims\n        timeout-minutes/);
  for(const file of ['preverify.yml','federation.yml'])assert.deepEqual(stepTimeouts(renderPolicy({version},t).read(file)),{},file);
 }
});

test('free-disk step precedes every Lean v7 build and is absent on v6 and ratchet-only tracks',t=>{
 for(const version of [7,8]){
  const {read}=renderPolicy({version},t);
  for(const file of ['research.yml','preverify.yml','verify-readiness.yml',...(version===8?['preflight.yml']:[])]){
   const text=read(file);
   assert.equal(diskSteps(text),1,file);
   assert.equal((text.match(/run: bash github\/build-full-lean-v7\.sh/g)||[]).length,1,file);
   assert.match(text,cleanupBeforeBuild,file+' cleanup must immediately precede the build step');
   assert.ok(text.includes(DISK),file+' exact cleanup commands');
   assert.doesNotMatch(text,/docker system prune/);
  }
 }
 for(const policy of [{version:6},ratchetOnly]){
  const {read,out}=renderPolicy(policy,t);
  for(const file of out.files)assert.equal(diskSteps(read(file)),0,JSON.stringify(policy)+' '+file);
 }
 const {out,read}=renderPolicy(ratchetOnly,t);
 assert.ok(!out.files.includes('verify-readiness.yml'));
 assert.doesNotMatch(read('preverify.yml'),/build-full-lean/);
 assert.match(read('preverify.yml'),/build-ratchet-v1\.sh/);
});

test('preverify.yml names its runs and the process job passes the pre-verification wait flag on every policy',t=>{
 for(const policy of [{version:6},{version:7},{version:8},ratchetOnly]){
  const {read}=renderPolicy(policy,t);
  const preverify=read('preverify.yml');
  const line=preverify.split('\n').find(row=>row.startsWith('run-name:'));
  assert.ok(line,JSON.stringify(policy)+' run-name line');
  assert.ok(preverify.indexOf(line)<preverify.indexOf('\non:'),'run-name precedes the triggers');
  const expression=line.slice('run-name: '.length);
  const pr=expression.match(/github\.event\.issue\.number && format\('([^']*)\{0\}', github\.event\.issue\.number\)/);
  const comment=expression.match(/inputs\.comment_id && format\('([^']*)\{0\}', inputs\.comment_id\)/);
  assert.ok(pr&&comment,expression);
  assert.equal(pr[1]+'12',preverifyRunName({pr:12}));
  assert.equal(comment[1]+'34',preverifyRunName({commentId:34}));
  const process=read('research.yml').slice(read('research.yml').indexOf('\n  process:\n'));
  assert.match(process,/      OPEN_WORKER_PREVERIFY_WAIT: \$\{\{ vars\.OPEN_WORKER_PREVERIFY_WAIT \|\| '' \}\}\n/);
  assert.equal((read('research.yml').match(/^      OPEN_WORKER_PREVERIFY_WAIT:/gm)||[]).length,1);
 }
});

// GitHub's expression language has no arithmetic, so the slot is chosen by the last digit of the run id
// through a table. These tests evaluate the rendered expression instead of trusting its shape.
const preflightGroups=text=>{
 const workflow=text.match(/^concurrency:\n  group: >-\n((?:    [^\n]+\n)+)  cancel-in-progress: (true|false)\n/m);
 const job=text.match(/^    concurrency:\n      group: >-\n((?:        [^\n]+\n)+)((?:      [^\n]+\n)+)/m);
 const fold=block=>block.trim().split(/\n\s*/).join(' ');
 return {workflow:workflow&&{group:fold(workflow[1]),cancel:workflow[2]},job:job&&{group:fold(job[1]),settings:job[2].trim().split(/\n\s*/)}};
};

// The slot the rendered group gives a run id, for a value of the OPEN_PREFLIGHT_SLOTS variable.
function preflightSlot(group,runId,variable){
 const capped=group.match(/^\$\{\{ vars\.OPEN_PREFLIGHT_UNCAPPED == '1' && format\('preflight-run-\{0\}', github\.run_id\) \|\| format\('preflight-slot-\{0\}', fromJSON\('(\{.*\})'\)\[\(contains\(fromJSON\('(\[[^\]]*\])'\), vars\.OPEN_PREFLIGHT_SLOTS\) && vars\.OPEN_PREFLIGHT_SLOTS \|\| '(\d+)'\)\]\[\((.*) \|\| '(d\d)'\)\]\) \}\}$/);
 assert.ok(capped,'the group is the uncapped switch, else a slot from the table');
 const [,table,allowed,fallback,chain,lastKey]=capped;
 const count=JSON.parse(allowed).includes(variable)?variable:fallback;
 // The chain is `endsWith(id, 'N') && 'dN' || ...`; the first match wins, as in the expression.
 const links=chain.split(' || ').map(link=>link.match(/^endsWith\(format\('\{0\}', github\.run_id\), '(\d)'\) && '(d\d)'$/));
 assert.ok(links.every(Boolean),'every link tests one last digit');
 const key=links.find(([,digit])=>String(runId).endsWith(digit))?.[2]??lastKey;
 return 'preflight-slot-'+JSON.parse(table)[count][key];
}

test('preflight runs at most two at once per track by default and waiting checks queue',t=>{
 for(const policy of [{version:7},{version:8}]){
  const {job}=preflightGroups(renderPolicy(policy,t).read('preflight.yml'));
  assert.ok(job,'preflight job has a concurrency group');
  // With the variable unset, empty or not a count from 1 to 10: two slots, by the parity of the run id,
  // under the names older pins use, so runs of both pins share the same two slots during a rotation.
  for(const variable of ['','0','11','two','2.5',' 4']){
   for(let id=48980456820;id<48980456840;id++)
    assert.equal(preflightSlot(job.group,id,variable),id%2===0?'preflight-slot-0':'preflight-slot-1',`${variable} ${id}`);
  }
  // A waiting check is kept, and a running one is never cancelled by another pull request's check.
  assert.deepEqual(job.settings,['cancel-in-progress: false','queue: max']);
  // The cap can be lifted per track without a new pin.
  assert.match(job.group,/^\$\{\{ vars\.OPEN_PREFLIGHT_UNCAPPED == '1' && format\('preflight-run-\{0\}', github\.run_id\) \|\| /);
 }
});

test('OPEN_PREFLIGHT_SLOTS sets one to ten preflight slots per track without a new pin',t=>{
 const {job}=preflightGroups(renderPolicy({version:7},t).read('preflight.yml'));
 for(let count=1;count<=10;count++){
  const used=new Map();
  for(let id=48980456800;id<48980456900;id++){
   const slot=preflightSlot(job.group,id,String(count));
   assert.equal(slot,`preflight-slot-${(id%10)%count}`);
   used.set(slot,(used.get(slot)||0)+1);
  }
  // Exactly `count` groups exist, so at most `count` preflight jobs run at once, and every slot is used.
  assert.equal(used.size,count);
  assert.ok(Math.max(...used.values())<=2*Math.min(...used.values()),'no slot takes more than twice another');
 }
});

test('a newer preflight replaces the older one for the same pull request and other comments cancel nothing',t=>{
 const text=renderPolicy({version:7},t).read('preflight.yml');
 const {workflow}=preflightGroups(text);
 assert.ok(workflow,'preflight workflow has a concurrency group');
 assert.equal(workflow.cancel,'true');
 assert.equal(workflow.group,"${{ (github.event_name == 'workflow_dispatch' || (github.event.issue.pull_request && startsWith(github.event.comment.body, 'Open-Mathematics-Check'))) && format('preflight-pr-{0}', github.event.issue.number || inputs.pr_number) || format('preflight-run-{0}', github.run_id) }}");
 // The group's condition is the job's own trigger condition, so only a run that will preflight can cancel one.
 assert.ok(text.includes("(github.event.action == 'created' && github.event.issue.pull_request && startsWith(github.event.comment.body, 'Open-Mathematics-Check'))"));
 // The old per-pull-request job group is gone: a job has one group, and it is the slot.
 assert.ok(!/^      group: preflight-pr-/m.test(text));
});

test('the preflight cap touches no other workflow',t=>{
 for(const policy of [{version:6},{version:7},{version:8},ratchetOnly]){
  const {out,read}=renderPolicy(policy,t);
  for(const file of out.files.filter(name=>name!=='preflight.yml')){
   const text=read(file);
   assert.ok(!text.includes('preflight-slot-'),file);
   assert.ok(!text.includes('OPEN_PREFLIGHT_UNCAPPED'),file);
   // Pre-verification has its own workflow group; nothing else has one (intake-cap uses job-level groups).
   assert.equal(/^concurrency:/m.test(text),file==='preverify.yml',file+' workflow-level group');
  }
 }
});

test('preverify.yml sweeps on a schedule, one serialized job per slot, with a marker for the claim it took',t=>{
 for(const policy of [{version:6},{version:7},{version:8},ratchetOnly]){
  const {read}=renderPolicy(policy,t),preverify=read('preverify.yml');
  // The schedule, and the end of every worker run: GitHub starts few scheduled runs on these repositories.
  assert.match(preverify,/\n  schedule:\n    - cron: '4-59\/15 \* \* \* \*'\n(?:  #[^\n]*\n)*  workflow_run:\n    workflows: \['Open research adjudication'\]\n    types: \[completed\]\npermissions:\n  actions: read\n  contents: read/);
  assert.match(read('research.yml'),/^name: Open research adjudication\n/,'the trigger names the worker workflow exactly');
  // Of the run that ended only the conclusion is read: in the job condition, and in the workflow
  // group, which a tick that starts no job must stay out of.
  assert.deepEqual(preverify.match(/github\.event\.workflow_run[.\w]*/g),Array(2).fill('github.event.workflow_run.conclusion'));
  // The sweep can be turned off with a repository variable; other triggers do not read it.
  assert.match(preverify,/      \(github\.event_name == 'workflow_dispatch' \|\|\n      \(github\.event_name == 'schedule' && !contains\(fromJSON\('\["0","off","false"\]'\), format\('\{0\}', vars\.OPEN_PREVERIFY_SWEEP\)\)\) \|\|\n      \(github\.event_name == 'workflow_run' && github\.event\.workflow_run\.conclusion != 'skipped' && !contains\(fromJSON\('\["0","off","false","schedule"\]'\), format\('\{0\}', vars\.OPEN_PREVERIFY_SWEEP\)\)\) \|\|\n      \(github\.event\.action == 'created'/);
  // One job unless the sweep variable lists more slots.
  assert.match(preverify,/    strategy:\n      fail-fast: false\n      matrix:\n        slot: \$\{\{ fromJSON\(\(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_run'\) && vars\.OPEN_PREVERIFY_SWEEP_SLOTS \|\| '\[0\]'\) \}\}\n/);
  // Comment and dispatch groups are unchanged; a sweep slot has one fixed group, so ticks never overlap.
  // A sweep slot has one fixed group; a manual run is grouped by its comment, or alone. Waiting jobs queue.
  assert.ok(preverify.includes("        format('open-preverify-{0}', inputs.comment_id || (github.event_name == 'schedule' || github.event_name == 'workflow_run') && format('sweep-{0}', matrix.slot) || format('batch-{0}-{1}', inputs.preverify_offset, github.run_id)) }}\n      cancel-in-progress: false\n      queue: max\n"));
  assert.match(preverify,/          PREVERIFY_SWEEP_SLOT: \$\{\{ strategy\.job-index \}\}\n          PREVERIFY_SWEEP_SLOTS: \$\{\{ strategy\.job-total \}\}\n/);
  // The marker is uploaded right after selection, before any build, and only by a sweep.
  const marker=preverify.indexOf('      - name: Mark the claim this sweep took\n        if: steps.prepare.outputs.ready == \'true\' && steps.prepare.outputs.sweep == \'true\'\n');
  assert.ok(marker>preverify.indexOf('open-preverify.mjs --prepare')&&marker<preverify.indexOf('open-preverify.mjs --verify'));
  assert.match(preverify,/          name: open-preverify-started-\$\{\{ steps\.prepare\.outputs\.id \}\}\n          path: \/tmp\/open-preverify-started\/started\.json\n          retention-days: 1\n/);
  // No new permission, no signing key outside the verify step, and no other workflow changes.
  assert.doesNotMatch(preverify,/actions: write|contents: write/);
  assert.equal((preverify.match(/secrets\.VERIFIER_SIGNING_KEY/g)||[]).length,1);
  assert.equal((preverify.match(/^  [a-z]+:\n    if: >-/gm)||[]).length,1,'still one job');
 }
 const research=renderPolicy({version:7},t).read('research.yml');
 // The worker only reads the sweep's switch (a long job waits at a claim the sweep can take); it has no sweep of its own.
 assert.doesNotMatch(research,/OPEN_PREVERIFY_SWEEP_SLOTS|4-59\/15|sweep-/);
 assert.equal((research.match(/OPEN_PREVERIFY_SWEEP/g)||[]).length,2,'one env line');
});

test('intake-cap.yml enforces pull_request_target security invariants, per-author concurrency, and scheduled sweep on every policy',t=>{
 for(const policy of [{version:6},{version:7},{version:8},ratchetOnly]){
  const {out,read}=renderPolicy(policy,t);
  assert.ok(out.files.includes('intake-cap.yml'),JSON.stringify(policy));
  const cap=read('intake-cap.yml');
  assert.match(cap,/^name: Intake Cap\n/);
  assert.match(cap,/on:\n  pull_request_target:\n    types: \[opened, reopened, edited\]\n    branches: \[research\]\n  schedule:\n    - cron: '\*\/30 \* \* \* \*'\n  workflow_dispatch:\n/);
  assert.match(cap,/permissions:\n  contents: read\n  pull-requests: write\n/);
  // No top-level repo-wide concurrency (which drops burst opens).
  assert.doesNotMatch(cap,/^concurrency:/m);
  const checkJob=cap.slice(cap.indexOf('\n  check:\n'),cap.indexOf('\n  sweep:\n')+1);
  const sweepJob=cap.slice(cap.indexOf('\n  sweep:\n'));
  assert.match(checkJob,/    if: >-\n      github\.event_name == 'pull_request_target' &&\n      github\.event\.pull_request\.base\.ref == 'research' &&\n      \(github\.event\.action != 'edited' \|\| github\.event\.changes\.base != null\) &&\n      \(vars\.OPEN_INTAKE_CAP == 'report' \|\| vars\.OPEN_INTAKE_CAP == 'enforce'\)\n/);
  assert.match(checkJob,/    concurrency:\n      group: intake-cap-\$\{\{ github\.repository \}\}-author-\$\{\{ github\.event\.pull_request\.user\.id \}\}\n      cancel-in-progress: false\n/);
  assert.match(checkJob,/        run: node protocol\/github\/open-intake-cap\.mjs\n/);
  assert.match(sweepJob,/    if: >-\n      \(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\) &&\n      \(vars\.OPEN_INTAKE_CAP == 'report' \|\| vars\.OPEN_INTAKE_CAP == 'enforce'\)\n/);
  assert.match(sweepJob,/    concurrency:\n      group: intake-cap-sweep-\$\{\{ github\.repository \}\}\n      cancel-in-progress: false\n/);
  assert.match(sweepJob,/        run: node protocol\/github\/open-intake-cap\.mjs --sweep\n/);
  assert.match(sweepJob,/          OPEN_INTAKE_SWEEP_MAX_CLOSE: \$\{\{ vars\.OPEN_INTAKE_SWEEP_MAX_CLOSE \|\| '' \}\}\n/);
  for(const jobText of [checkJob,sweepJob]){
   assert.match(jobText,/          ref: main\n          path: problem\n          persist-credentials: false\n          fetch-depth: 1\n/);
   assert.match(jobText,new RegExp('          repository: MuncleUscles/pnp[.]fun\\n          ref: '+protocolCommit+'\\n          path: protocol\\n          persist-credentials: false\\n          fetch-depth: 1\\n'));
   assert.match(jobText,/          GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}\n/);
   assert.match(jobText,/          OPEN_PROBLEM_DIR: problem\n/);
   assert.match(jobText,/          OPEN_INTAKE_LOCKOUT_SINCE: \$\{\{ vars\.OPEN_INTAKE_LOCKOUT_SINCE \|\| '' \}\}\n/);
  }
  assert.match(read('preverify.yml'),/      OPEN_INTAKE_LOCKOUT_SINCE: \$\{\{ vars\.OPEN_INTAKE_LOCKOUT_SINCE \|\| '' \}\}\n/);
  assert.equal((read('research.yml').match(/OPEN_INTAKE_LOCKOUT_SINCE: \$\{\{ vars\.OPEN_INTAKE_LOCKOUT_SINCE \|\| '' \}\}/g)||[]).length,2,'research.yml passes OPEN_INTAKE_LOCKOUT_SINCE to both gate and process');
  // Never checks out contributor head, never passes service secrets, never builds Docker/Lean.
  assert.doesNotMatch(cap,/pull_request\.head|github\.head_ref|VERIFIER_SIGNING_KEY|EXECUTOR_SIGNING_KEY|STUDIO_API_KEY|docker|build-full-lean|build-ratchet/);
 }
});

test('GITHUB_READ_TOKEN isolates only research.yml process steps while GITHUB_TOKEN stays on default github.token everywhere',t=>{
 for(const policy of [{version:6},{version:7},{version:8},ratchetOnly]){
  const {out,read}=renderPolicy(policy,t);
  const research=read('research.yml');
  const gate=research.slice(research.indexOf('\n  gate:\n'),research.indexOf('\n  process:\n'));
  const proc=research.slice(research.indexOf('\n  process:\n'));
  assert.doesNotMatch(gate,/EXECUTOR_GITHUB_TOKEN|GITHUB_READ_TOKEN/);
  assert.deepEqual(gate.match(/GITHUB_TOKEN: [^\n]+/g),['GITHUB_TOKEN: ${{ github.token }}']);
  assert.deepEqual(proc.match(/GITHUB_TOKEN: [^\n]+/g),Array(4).fill('GITHUB_TOKEN: ${{ github.token }}'));
  assert.deepEqual(proc.match(/GITHUB_READ_TOKEN: [^\n]+/g),Array(4).fill("GITHUB_READ_TOKEN: ${{ secrets.EXECUTOR_GITHUB_TOKEN || '' }}"));
  for(const file of out.files.filter(name=>name!=='research.yml')){
   const text=read(file);
   assert.doesNotMatch(text,/EXECUTOR_GITHUB_TOKEN|GITHUB_READ_TOKEN/,file+' must not use EXECUTOR_GITHUB_TOKEN or GITHUB_READ_TOKEN');
   for(const line of text.match(/GITHUB_TOKEN: [^\n]+/g)||[])
    assert.ok(['GITHUB_TOKEN: ${{ github.token }}','GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}'].includes(line),`${file}: ${line}`);
  }
 }
});
