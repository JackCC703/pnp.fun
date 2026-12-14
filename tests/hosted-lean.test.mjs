import test from 'node:test';
import {evaluateExpression,expressionIsTrue} from './github-expression.mjs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {requiresSubmittedClaim,STATIC_PREFLIGHT_TITLE} from '../src/hosted-lean.mjs';
import {finishStaticPreflight,inspectPreflightPR,reportPreflightFailure} from '../github/open-preflight.mjs';

const tracks=['keccak-proving','pq-evm-blueprints','post-quantum-signatures','verified-ethereum','pq-theory'];
const repo=name=>'MuncleUscles/'+name;
const head='a'.repeat(40);
test('a stale preflight fails without reporting against a newer revision',async()=>{
 const pr={number:73,state:'open',head:{sha:head},base:{ref:'research',repo:{full_name:repo('pq-theory')}}};
 const problem={deployment:{repository:repo('pq-theory'),branch:'research'}};
 const other='b'.repeat(40),writes=[];
 const github={async pr(){return pr;},async request(path,options){writes.push([path,options]);}};
 const args={github,prNumber:73,pr,requestedHead:other,problem};
 await assert.rejects(inspectPreflightPR(args),/PR head changed/);
 const error=Error('wrong revision');
 await reportPreflightFailure({...args,error});
 await reportPreflightFailure({...args,error,requestedHead:null,pr:{...pr,head:{sha:other}}});
 await reportPreflightFailure({...args,error,requestedHead:null,pr:null});
 assert.deepEqual(writes,[]);
});
test('an actual preflight failure still reports against the exact inspected revision',async()=>{
 const pr={number:73,head:{sha:head}},requests=[];
 const github={async pr(){return pr;},async request(path,options){
  if(!options)return [];
  requests.push([path,options.body]);
 }};
 await reportPreflightFailure({github,pr,prNumber:73,requestedHead:head.slice(0,12),error:Error('invalid submission')});
 assert.deepEqual(requests.map(([path])=>path),['/issues/73/comments','/check-runs']);
 assert.equal(requests[1][1].head_sha,head);
 assert.equal(requests[1][1].conclusion,'failure');
 assert.match(requests[1][1].output.summary,/invalid submission/);
});
function render(t,repository,version=7){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'submitted-lean-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.mkdirSync(path.join(dir,'.open-math'));
 const descriptor={schemaVersion:5,repository,policy:{path:'.open-math/open-policy.json'},
  protocol:{repository:repo('pnp.fun'),commit:head}};
 fs.writeFileSync(path.join(dir,'.open-math/open.json'),JSON.stringify(descriptor));
 fs.writeFileSync(path.join(dir,descriptor.policy.path),JSON.stringify({version,repository}));
 execFileSync(process.execPath,['scripts/render-open-workflows.mjs',dir,head]);
 return file=>fs.readFileSync(path.join(dir,'.github/workflows',file+'.yml'),'utf8');
}
test('formal preflight gives a neutral static result without any verification claim',async()=>{
 const requests=[];
 const github={async request(path,{body}){requests.push({path,body});return {id:123};}};
 const inspected={submission:{evidence:{kind:'formal'}},pr:{number:73,head:{sha:head}},
  recordPath:'research/submissions/demo.json',existingComments:[],
  diagnostics:{warnings:[{code:'size',message:'Check length.'}]}};
 assert.equal(await finishStaticPreflight({github,repository:repo('pq-theory'),inspected}),true);
 assert.deepEqual(requests.map(r=>r.path),['/issues/73/comments','/check-runs']);
 const check=requests[1].body;
 assert.equal(check.conclusion,'neutral');
 assert.equal(check.head_sha,head);
 assert.equal(check.status,'completed');
 assert.equal(check.output.title,STATIC_PREFLIGHT_TITLE);
 assert.equal(check.output.summary,requests[0].body.body);
 assert.match(check.output.summary,/Lean has not run/);
 assert.match(check.output.summary,/Check length/);
 assert.match(check.output.summary,/pnp submit COMMENT_ID --send/);
 assert.doesNotMatch(check.output.summary,/Preflight Passed|6-checker verification:.*Passed/);
});
test('unsigned diagnostics leave research notes, ratchets and other repositories unchanged',async()=>{
 for(const [repository,kind] of [[repo('pq-theory'),'research-note'],[repo('pq-theory'),'ratchet'],[repo('pq-ratchets'),'ratchet'],[repo('p-vs-np'),'formal'],['other/pq-theory','formal']]){
  assert.equal(await finishStaticPreflight({repository,inspected:{submission:{evidence:{kind}}}}),false);
 }
 assert.equal(requiresSubmittedClaim('muncleuscles/PQ-THEORY'),true);
 assert.equal(requiresSubmittedClaim(undefined),false);
});
test('the five Lean workflows have no unsigned proof step on comments or dispatch, and keep both funded paths',t=>{
 for(const track of tracks){
  const read=render(t,repo(track));
  const unsigned=read('preflight');
  assert.match(unsigned,/workflow_dispatch:/);
  assert.match(unsigned,/issue_comment:/);
  assert.match(unsigned,/node github\/open-preflight.mjs --prepare/);
  assert.doesNotMatch(unsigned,/--verify|build-full-lean|needs_lean|Free runner disk space|SIGNING_KEY/);
  for(const name of ['research','preverify'])assert.match(read(name),/build-full-lean-v7\.sh/);
  assert.match(read('preverify'),/node github\/open-preverify.mjs --verify/);
  assert.match(read('preverify'),/needs_lean == 'true'\n        run: bash github\/hosted-build-full-lean-v7\.sh\n        env:\n          FULL_LEAN_V7_IMAGE:/);
  assert.match(read('research'),/if: steps\.claim\.outputs\.comment_id != '' && steps\.claim\.outputs\.needs_lean != 'false'\n        timeout-minutes: 90\n        run: bash github\/hosted-build-full-lean-v7\.sh\n        env:\n          FULL_LEAN_V7_IMAGE:/);
  for(const name of ['research','preverify']){
   assert.doesNotMatch(read(name),/Free runner disk space|sudo rm/);
   assert.equal((read(name).match(/hosted-build-full-lean-v7/g)||[]).length,1);
  }
  const research=read('research');
  assert.equal((research.match(/OPEN_PRIMARY_REJECTION:/g)||[]).length,1);
  assert.match(research,/CLAIM_COMMENT_ID: [^\n]+\n          OPEN_PRIMARY_REJECTION: \$\{\{ steps\.claim\.outputs\.isolated_rejection \}\}/);
  assert.doesNotMatch(research.slice(research.indexOf('- name: Batch-drain')),/OPEN_PRIMARY_REJECTION|continue-on-error/);
  assert.doesNotMatch(read('preverify'),/OPEN_PRIMARY_REJECTION/);
  assert.match(read('verify-readiness'),/Free runner disk space/);
  assert.doesNotMatch(read('verify-readiness'),/hosted-build-full-lean-v7/);
 }
});
test('a mixed checker can preflight its ratchet, and other Lean tracks keep their prior workflow',t=>{
 const mixed=render(t,repo('pq-theory'),8)('preflight');
 assert.match(mixed,/build-ratchet-v1\.sh/);
 assert.match(mixed,/open-preflight.mjs --verify/);
 assert.doesNotMatch(mixed,/build-full-lean|needs_lean/);
 assert.match(render(t,repo('p-vs-np'))('preflight'),/build-full-lean-v7\.sh/);
 for(const [repository,version] of [[repo('pq-theory'),8],[repo('p-vs-np'),7],['other/verified-ethereum',7]]){
  const read=render(t,repository,version);
  for(const name of ['research','preverify']){
   assert.match(read(name),/Free runner disk space/);
   assert.doesNotMatch(read(name),/hosted-build-full-lean-v7|OPEN_PRIMARY_REJECTION/);
  }
 }
});

test('warm verification uses one image and four independent claim uploads only on submitted Lean sweeps',t=>{
 for(const version of [7,8]){
  const yaml=render(t,repo('verified-ethereum'),version)('preverify');
  const timeout=yaml.match(/^    timeout-minutes: (.+)$/m)[1];
  assert.equal((yaml.match(/build-full-lean-v7\.sh/g)||[]).length,1);
  assert.equal((yaml.match(/run: node github\/open-preverify.mjs --verify/g)||[]).length,4);
  assert.equal((yaml.match(/secrets\.VERIFIER_SIGNING_KEY/g)||[]).length,4);
  assert.equal((yaml.match(/uses: actions\/upload-artifact@/g)||[]).length,8);
  assert.doesNotMatch(yaml,/actions: write|contents: write|pull-requests: write/);
  const blocks=yaml.split('      - name: Recheck the next funded sweep claim');
  assert.equal(blocks.length,4);
  for(const [index,block] of blocks.entries()){
   const id=index?String(index+1):'';
   const marker=block.indexOf('name: open-preverify-started-${{ steps.prepare'+id+'.outputs.id }}');
   const verify=block.indexOf('node github/open-preverify.mjs --verify');
   const upload=block.indexOf('name: open-preverify-${{ steps.prepare'+id+'.outputs.id }}');
   const cleanup=block.indexOf('rm -f --');
   assert.ok(marker>0&&marker<verify&&verify<upload&&upload<cleanup);
   assert.equal((block.match(/secrets\.VERIFIER_SIGNING_KEY/g)||[]).length,1);
   assert.ok(block.indexOf('secrets.VERIFIER_SIGNING_KEY')>verify);
   if(!index)continue;
   const last=index===1?'':String(index);
   const condition=block.match(/^        if: (.+)$/m)[1];
   const mayRun=(event_name,next,artifact)=>expressionIsTrue(condition,{github:{event_name},steps:{
    ['prepare'+last]:{outputs:{sweep:'true',next}},['upload'+last]:{outputs:{'artifact-id':artifact}}}});
   for(const event_name of ['schedule','workflow_run','issue_comment','workflow_dispatch']){
    const sweep=['schedule','workflow_run'].includes(event_name);
    assert.equal(evaluateExpression(timeout,{github:{event_name}}),sweep?65:55);
    assert.equal(mayRun(event_name,'[1]','123'),sweep);
    assert.equal(mayRun(event_name,'[1]',''),false);
    assert.equal(mayRun(event_name,undefined,'123'),false);
   }
   const dir='/tmp/open-preverify-'+id;
   for(const file of ['started.json','preverify.json','plan.json']){
    assert.ok(block.slice(0,cleanup).includes(dir+'/'+file));
    assert.ok(block.slice(cleanup).includes(dir+'/'+file));
   }
  }
 }
 for(const repository of [repo('p-vs-np'),repo('pq-ratchets'),'other/verified-ethereum'])
  assert.doesNotMatch(render(t,repository)('preverify'),/PREVERIFY_WARM_/);
});
