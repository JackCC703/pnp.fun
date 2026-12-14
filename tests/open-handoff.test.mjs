import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {clearEvidence,deploymentCatchup,deploymentSuccessor} from '../github/open-handoff.mjs';
import {selectReadyClaim} from '../github/open-select.mjs';
import {sha256} from '../src/problem.mjs';
import {gitBlobSha} from '../github/evidence-file.mjs';

const repository='MuncleUscles/verified-ethereum',workflow='.github/workflows/research.yml';
const sha=n=>String(n).repeat(40),createdAt='2026-12-14T12:00:00Z',head=sha(2);
const scope={repository,chainId:61999,contract:'0x'+sha(8)};
const body='Open-Mathematics-Claim: fixture';
const policy=Buffer.from('{"version":7}\n');
const json=value=>JSON.stringify(value,null,2)+'\n';
const fixture=t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'handoff-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 fs.mkdirSync(path.join(root,'.open-math'));
 const descriptor={repository,configBranch:'main',branch:'research',protocol:{repository:'MuncleUscles/pnp.fun',commit:sha(3)},
  policy:{path:'.open-math/open-policy.json',sha256:sha256(policy)}};
 const problem={root,descriptor,deployment:{...scope,protocolVersion:6,branch:'research'},policyHash:descriptor.policy.sha256};
 const next={...descriptor,protocol:{...descriptor.protocol,commit:sha(4),previousCommits:[sha(3),sha(5)]}};
 const event={action:'created',repository:{full_name:repository},sender:{id:45},issue:{number:88,user:{id:45},pull_request:{}},
  comment:{id:99,user:{id:45},body,created_at:createdAt,updated_at:createdAt}};
 const selected={id:'pr-88-111111111111-222222222222',commentId:99,createdAt,claim:{repository,pr:88,branch:'research',
  policy:problem.policyHash,protocol_commit:sha(5),head:sha(7)}};
 const env={GITHUB_JOB:'process',GITHUB_RUN_ID:'10',GITHUB_RUN_ATTEMPT:'1',GITHUB_EVENT_NAME:'issue_comment',
  GITHUB_WORKFLOW_REF:repository+'/'+workflow+'@refs/heads/main',GITHUB_SHA:sha(1)};
 const run={id:20,run_attempt:1,event:'workflow_dispatch',display_title:'Automatic research recovery',status:'pending',
  repository:{full_name:repository},head_repository:{full_name:repository},head_sha:head,head_branch:'main',
  path:workflow,created_at:'2026-12-14T12:30:00Z'};
 const common={run_id:20,run_attempt:1,head_sha:head,head_branch:'main'};
 const gate={...common,id:21,name:'gate',status:'completed',conclusion:'success',steps:[
  {name:'Confirm deployment catch-up',status:'completed',conclusion:'success'}]};
 const process={...common,id:22,name:'process',status:'pending',runner_id:null,runner_name:null,steps:[],conclusion:null};
 const listed={total_count:1,workflow_runs:[run]},jobs={total_count:2,jobs:[gate,process]};
 const comment={databaseId:99,body,createdAt,updatedAt:createdAt,author:{databaseId:45}};
 const pr={number:88,state:'OPEN',isDraft:false,baseRefName:'research',headRefOid:sha(7),mergeable:'MERGEABLE',
  comments:{pageInfo:{hasNextPage:false},nodes:[comment]}};
 const repo={nameWithOwner:repository,pullRequest:pr,pullRequests:{totalCount:1250},
  descriptor:{isTruncated:false,get text(){return JSON.stringify(next,null,2);}}};
 fs.writeFileSync(path.join(root,descriptor.policy.path),policy);
 repo.policy={oid:gitBlobSha(policy)};
 const manifests={
  deployment:{...problem.deployment,policyHash:problem.policyHash,protocolCommit:descriptor.protocol.commit},
  wallet:{clientCommit:descriptor.protocol.commit,config:{ledger:scope.contract,policy:'c'.repeat(64)}},
 };
 fs.writeFileSync(path.join(root,'.open-math/open-deployment.json'),json(manifests.deployment));
 fs.writeFileSync(path.join(root,'.open-math/wallet-intake.json'),json(manifests.wallet));
 repo.deployment={isTruncated:false,text:json({...manifests.deployment,protocolCommit:next.protocol.commit})};
 repo.wallet={isTruncated:false,text:json({...manifests.wallet,clientCommit:next.protocol.commit})};
 const index={entries:[]},files=new Map([['index.json',index]]),calls=[];
 const current={path:'.open-math',type:'tree',sha:sha(6)};
 const github={repository,branchHead:async()=>head,request:async url=>{
  calls.push(url);
  if(url==='/git/trees/main')return {tree:[current]};
  if(url==='/actions/workflows/research.yml/runs?status=pending&event=workflow_dispatch&per_page=10')return listed;
  if(url==='/actions/runs/20/jobs?per_page=5')return jobs;
  throw Error('unrecognized route');
 },graphql:async(query,vars)=>{
  if(vars.pr!==88||vars.descriptor!==head+':.open-math/open.json'||!query.startsWith('query('))throw Error('wrong query');
  return {repository:repo};
 }};
 const args={github,problem,env,event,selected,treeOf:()=>sha(9),now:()=>Date.parse('2026-12-14T12:31:00Z'),
  maxPulls:2000,readEvidence:async file=>files.get(file)};
 return {args,env,event,selected,github,current,run,gate,process,jobs,listed,repo,comment,pr,next,index,files,calls,
  check:()=>deploymentSuccessor(args)};
};

test('a deployment marker requires the exact dispatch inputs',()=>{
 assert.equal(deploymentCatchup({inputs:{recover_run:'deployment',comment_id:''}}),true);
 assert.equal(deploymentCatchup({inputs:{recover_run:'deployment'}}),true);
 for(const inputs of [undefined,{}, {recover_run:'20'}, {recover_run:'DEPLOYMENT'},
  {recover_run:'deployment',comment_id:'99'},{recover_run:'deployment',unknown:''}])
  assert.equal(deploymentCatchup({inputs}),false);
});

test('a fresh covered auto claim yields only to a successful deployment gate with a still pending process',async t=>{
 const f=fixture(t);
 assert.equal(await f.check(),20);
 assert.equal(f.calls.at(-1),'/actions/runs/20/jobs?per_page=5');
});

test('a rotation may change only the two descriptor-bound manifest pins, preserving both policy hashes',async t=>{
 for(const [name,file,key] of [['deployment','open-deployment.json','protocolCommit'],['wallet','wallet-intake.json','clientCommit']]){
  for(const side of ['old','new']){
   const f=fixture(t),local=path.join(f.args.problem.root,'.open-math',file);
   const other=side==='old'?f.next.protocol.commit:f.args.problem.descriptor.protocol.commit;
   const source=side==='old'?fs.readFileSync(local,'utf8'):f.repo[name].text;
   for(const pin of [other,undefined,sha(7)]){
    const text=json({...JSON.parse(source),[key]:pin});
    if(side==='old')fs.writeFileSync(local,text);else f.repo[name].text=text;
    assert.equal(await f.check(),undefined,name+' '+side+' '+pin);
   }
  }
  const f=fixture(t),blob=f.repo[name],value=JSON.parse(blob.text);
  assert.equal(await f.check(),20);
  blob.text=JSON.stringify(value);
  assert.equal(await f.check(),undefined,'unnormalized JSON');
  blob.text=json({...value,extra:true});
  assert.equal(await f.check(),undefined,'unexpected field');
  if(name==='deployment')value.policyHash='a'.repeat(64);else value.config.policy='a'.repeat(64);
  blob.text=json(value);
  assert.equal(await f.check(),undefined,'changed policy');
 }
});

test('manual runs, retries, process comments, recovery, unrelated and changed targets keep the lock',async t=>{
 for(const change of [
  f=>f.env.GITHUB_JOB='gate',f=>f.env.GITHUB_RUN_ATTEMPT='2',f=>f.env.GITHUB_EVENT_NAME='workflow_dispatch',
  f=>f.env.GITHUB_EVENT_NAME='workflow_run',f=>f.env.GITHUB_EVENT_NAME='schedule',f=>f.event.action='edited',f=>f.event.comment.updated_at='edited',
  f=>f.event.comment.body='Open-Mathematics-Process: 99',f=>f.event.comment.body='Open-Mathematics-Retry: 99 0x',
  f=>f.selected.retryHash='0x'+'a'.repeat(64),f=>f.selected.recoveryOnly=true,f=>f.selected.commentId=100,
  f=>f.selected.claim.policy='1'.repeat(64),f=>f.event.sender.id=46,f=>f.args.problem.deployment.protocolVersion=5,
 ]){
  const f=fixture(t);change(f);
  assert.equal(await f.check(),undefined,String(change));
  assert.deepEqual(f.calls,[]);
 }
});

test('missing, ambiguous or stale coverage leaves the selected work untouched',async t=>{
 for(const change of [
  f=>f.current.sha=sha(9),f=>f.github.branchHead=async()=>sha(1),
  f=>{let i=0;f.github.branchHead=async()=>++i===1?head:sha(8);},
  f=>f.github.request=async()=>{throw Error('GitHub 503');},f=>f.github.graphql=async()=>null,
  f=>f.run.id=9,f=>f.run.head_sha=sha(9),f=>f.run.head_repository.full_name='other/fork',
  f=>f.run.run_attempt=2,f=>f.run.event='issue_comment',f=>f.run.created_at='2026-12-14T11:53:00Z',
  f=>f.run.status='queued',f=>f.run.path='.github/workflows/federation.yml',
  f=>{f.listed.workflow_runs.push({...f.run,id:44});f.listed.total_count=2;},
  f=>f.gate.steps=[],f=>f.gate.steps[0].conclusion='skipped',f=>f.gate.conclusion='failure',
  f=>f.process.status='in_progress',f=>f.process.runner_id=4,f=>f.process.steps=[{}],
  f=>f.process.head_sha=sha(9),f=>f.process.run_attempt=2,f=>f.process.run_id=55,
  f=>f.repo.pullRequests.totalCount=2001,f=>f.pr.comments.pageInfo.hasNextPage=true,
  f=>f.pr.headRefOid=sha(8),f=>f.pr.isDraft=true,f=>f.comment.updatedAt='edited',f=>f.comment.body='changed',
  f=>f.next.protocol.previousCommits=[sha(3)],f=>f.next.protocol.previousCommits=[sha(5)],
  f=>f.next.protocol.repository='other/repo',f=>f.repo.policy.oid=sha(7),f=>f.repo.wallet.isTruncated=true,
  f=>f.repo.deployment.isTruncated=true,f=>f.repo.descriptor.isTruncated=true,
 ]){
  const f=fixture(t);change(f);assert.equal(await f.check(),undefined,String(change));
 }
});

test('missing index, saved claim, open window or registration evidence prevents handoff',async t=>{
 const entry={...scope,id:'pr-70-111111111111-222222222222',pr:70,commentId:10,status:'verifying',needsResume:true};
 for(const change of [
  f=>f.files.clear(),f=>f.files.set('reports/'+f.selected.id+'.json',{transactions:{register:{}}}),
  f=>f.index.entries.push({...entry,id:f.selected.id}),f=>f.index.entries.push({...entry,commentId:99}),
  f=>f.index.entries.push({...entry,status:'provisional'}),f=>f.index.entries.push({...entry,status:'registration-pending'}),
  f=>f.index.entries.push({...entry,status:'credited',creditDueAt:1}),f=>f.index.entries.push(entry),
  f=>{f.index.entries.push(entry);f.files.set('reports/'+entry.id+'.json',{...entry,transactions:{register:{}}});},
 ]){
  const f=fixture(t);change(f);assert.equal(await f.check(),undefined,String(change));
 }
 const f=fixture(t);
 f.index.entries.push(entry);
 f.files.set('reports/'+entry.id+'.json',{...entry,transactions:{}});
 assert.equal(await f.check(),20);
});

test('handoff precedes the first verifier wait and never takes a fallback or pins a missing decision',async t=>{
 const f=fixture(t);
 const base={selectFirst:async()=>({selected:f.selected,fallback:false}),handoff:f.check,
  plan:assert.fail,pending:assert.fail,scan:assert.fail};
 const result=await selectReadyClaim(base);
 assert.equal(result.successor,20);
 assert.equal(result.commentId,99);
 assert.equal(result.selected,undefined);
 const normal={...base,pending:async()=>false,plan:async()=>({needs_lean:true})};
 const fallback=await selectReadyClaim({...normal,handoff:assert.fail,selectFirst:async()=>({selected:f.selected,fallback:true})});
 assert.equal(fallback.selected,f.selected);
 f.gate.steps=[];
 assert.deepEqual((await selectReadyClaim(normal)).plan,{needs_lean:true});
});

test('only the cold selector can pass a separate dependency audit with a confirmed empty journal',async t=>{
 const f=fixture(t);
 const entry={...scope,id:'pr-70-111111111111-222222222222',pr:70,commentId:10,status:'dependency-audit-pending',needsResume:false};
 f.index.entries.push(entry);
 const path='reports/'+entry.id+'.json';
 const allow=()=>clearEvidence({...f.args,allowAuditHold:true});
 assert.equal(await allow(),false);
 const report={...entry,transactions:{}};
 f.files.set(path,report);
 assert.equal(await allow(),true);
 assert.equal(await f.check(),undefined);
 for(const patch of [{transactions:{register:{intent:'sent'}}},{record:{}},{attestation:{}},{operatorStop:true},
  {temporaryFailure:true},{blockedConsensus:true},{status:'verifying'},{pr:88},{evidenceJSON:'{}'},{registrationPendingSince:createdAt}]){
  f.files.set(path,{...report,...patch});
  assert.equal(await allow(),false,JSON.stringify(patch));
 }
 f.files.set(path,report);
 entry.needsResume=true;
 assert.equal(await allow(),false);
});
