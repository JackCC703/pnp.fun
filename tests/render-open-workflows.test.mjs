import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {preverifyRunName} from '../github/preverify-cache.mjs';

const protocolCommit='6'.repeat(40);
const files=['research.yml','federation.yml'];
function fixture(implementationCommit){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'open-workflow-pins-'));
 fs.mkdirSync(path.join(directory,'.open-math'));
 fs.writeFileSync(path.join(directory,'.open-math/open.json'),JSON.stringify({schemaVersion:5,
  policy:{path:'.open-math/open-policy.json'},protocol:{repository:'MuncleUscles/open-mathematics',commit:protocolCommit}}));
 fs.writeFileSync(path.join(directory,'.open-math/open-policy.json'),JSON.stringify({version:6}));
 if(implementationCommit!==undefined)fs.writeFileSync(path.join(directory,'.open-math/github-accounts.json'),JSON.stringify({implementationCommit}));
 return directory;
}
const render=directory=>execFileSync(process.execPath,['scripts/render-open-workflows.mjs',directory,protocolCommit],{encoding:'utf8',stdio:'pipe'});

test('stale account implementation pin rejects before creating or replacing workflows',()=>{
 for(const existing of [false,true]){
  const directory=fixture('7'.repeat(40)),workflows=path.join(directory,'.github/workflows');
  try{
   if(existing){
    fs.mkdirSync(workflows,{recursive:true});
    for(const file of files)fs.writeFileSync(path.join(workflows,file),'preserve '+file+'\n');
   }
   assert.throws(()=>render(directory),error=>{
    assert.match(error.stderr.toString(),/GitHub account implementation pin must equal the workflow protocol commit/);
    return true;
   });
   if(existing){
    assert.deepEqual(fs.readdirSync(workflows).sort(),files.slice().sort());
    for(const file of files)assert.equal(fs.readFileSync(path.join(workflows,file),'utf8'),'preserve '+file+'\n');
   }else assert.equal(fs.existsSync(path.join(directory,'.github')),false);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
 }
});

for(const [name,implementationCommit] of [['matching account pin',protocolCommit],['no account deployment',undefined]]){
 test('workflow generation preserves support for '+name,()=>{
  const directory=fixture(implementationCommit);
  try{
   assert.deepEqual(JSON.parse(render(directory)),{protocolCommit,files:[...files,'preverify.yml','intake-cap.yml','verify-readiness.yml']});
   for(const file of [...files,'preverify.yml','intake-cap.yml','verify-readiness.yml']){
    const workflow=fs.readFileSync(path.join(directory,'.github/workflows',file),'utf8');
    const queues=[...workflow.matchAll(/^    concurrency:\n((?:      [^\n]+\n)+)/gm)]
     .map(([,settings])=>settings.trim().split(/\n */))
     .filter(settings=>settings.includes('group: research-executor'));
    assert.equal(queues.length,['research.yml','federation.yml'].includes(file)?1:0, file+' research executor count');
    for(const settings of queues){
     assert.ok(settings.includes('queue: max'), file+' must preserve waiting jobs');
     assert.ok(settings.includes('cancel-in-progress: false'), file+' must finish running jobs');
    }
    assert.match(workflow,new RegExp('repository: MuncleUscles/pnp[.]fun\\n          ref: '+protocolCommit));
   }
   for(const file of ['research.yml','federation.yml'])assert.match(fs.readFileSync(path.join(directory,'.github/workflows',file),'utf8'),/run: node github\/sync-accounts\.mjs \.\.\/problem/);
   const cap=fs.readFileSync(path.join(directory,'.github/workflows/intake-cap.yml'),'utf8');
   assert.match(cap,/pull_request_target:\n    types: \[opened, reopened, edited\]\n    branches: \[research\]\n  schedule:\n    - cron: '\*\/30 \* \* \* \*'\n  workflow_dispatch:/);
   assert.doesNotMatch(cap,/^concurrency:/m);
   assert.match(cap,/    concurrency:\n      group: intake-cap-\$\{\{ github\.repository \}\}-author-\$\{\{ github\.event\.pull_request\.user\.id \}\}\n      cancel-in-progress: false\n/);
   assert.match(cap,/    concurrency:\n      group: intake-cap-sweep-\$\{\{ github\.repository \}\}\n      cancel-in-progress: false\n/);
   assert.match(cap,/run: node protocol\/github\/open-intake-cap\.mjs --sweep\n/);
   assert.match(cap,/OPEN_INTAKE_LOCKOUT_SINCE: \$\{\{ vars\.OPEN_INTAKE_LOCKOUT_SINCE \|\| '' \}\}/);
   assert.match(cap,/OPEN_INTAKE_SWEEP_MAX_CLOSE: \$\{\{ vars\.OPEN_INTAKE_SWEEP_MAX_CLOSE \|\| '' \}\}/);
   assert.match(cap,/ref: main\n          path: problem\n          persist-credentials: false\n          fetch-depth: 1/);
   assert.doesNotMatch(cap,/pull_request\.head|github\.head_ref|SIGNING_KEY|STUDIO_API_KEY|docker|build-full-lean/);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
 });
}

for(const [name,implementationCommit] of [['matching account pin',protocolCommit],['no account deployment',undefined]]){
 test('pre-verification run names and the wait flag are rendered with '+name,()=>{
  const directory=fixture(implementationCommit);
  try{
   render(directory);
   const preverify=fs.readFileSync(path.join(directory,'.github/workflows/preverify.yml'),'utf8');
   const line=preverify.split('\n').find(row=>row.startsWith('run-name:'));
   assert.ok(line);
   const pr=line.match(/github\.event\.issue\.number && format\('([^']*)\{0\}', github\.event\.issue\.number\)/);
   const comment=line.match(/inputs\.comment_id && format\('([^']*)\{0\}', inputs\.comment_id\)/);
   assert.ok(pr&&comment,line);
   assert.equal(pr[1]+'12',preverifyRunName({pr:12}));
   assert.equal(comment[1]+'34',preverifyRunName({commentId:34}));
   const research=fs.readFileSync(path.join(directory,'.github/workflows/research.yml'),'utf8');
   assert.match(research,/^permissions:\n  contents: write\n  pull-requests: write\n  checks: write\n  actions: write\n/m);
   assert.match(research,/      - name: Verify and implement GenLayer's final decision\n        id: primary\n        if: steps\.claim\.outputs\.comment_id != ''\n        timeout-minutes: 75\n        continue-on-error: true\n/);
   assert.match(research,/      - name: Batch-drain pre-verified claims\n        if: \$\{\{ success\(\) && steps\.claim\.outputs\.handoff != 'true' && \(steps\.primary\.outcome == 'success' \|\| steps\.primary\.outcome == 'skipped' \|\| steps\.primary\.outputs\.settled_claim_failure == 'true'\) \}\}\n/);
   assert.match(research,/      - name: Fail if primary step hit an unhandled error\n        if: \$\{\{ !cancelled\(\) && steps\.primary\.outcome == 'failure' && steps\.primary\.outputs\.settled_claim_failure != 'true' \}\}\n        run: exit 1\n/);
   assert.match(research.slice(research.indexOf('\n  process:\n')),/      OPEN_WORKER_PREVERIFY_WAIT: \$\{\{ vars\.OPEN_WORKER_PREVERIFY_WAIT \|\| '' \}\}\n/);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
 });
}
