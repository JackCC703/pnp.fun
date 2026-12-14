import test from 'node:test';
import assert from 'node:assert/strict';
import {privateKeyToAccount} from 'viem/accounts';
import {GitHub} from '../src/github.mjs';
import {message,digest} from '../src/security.mjs';
import {createDrainPreverifyCache,drainOpenClaimPipeline,drainClaimExecutor} from '../github/open-batch-drain.mjs';
import {selectOpenClaim,selectedBuildPlan,readOpenClaimComment} from '../github/open-select.mjs';
import {recordIsolatedRejection,recordPrimaryRejection,runOpenWorkerStep,writeOpenReport} from '../github/open-worker.mjs';
import {EvidenceChangedElsewhere} from '../github/evidence-file.mjs';
import {signPreverifyRejection,verifyPreverifyEnvelope} from '../github/preverify-cache.mjs';

const repository='MuncleUscles/verified-ethereum',policy='b'.repeat(64),base='a'.repeat(40);
const verifierKey='0x'+'1'.repeat(64),signer=privateKeyToAccount('0x'+'2'.repeat(64));
const deployment={protocolVersion:6,problem:'verified-ethereum',chainId:61999,repository,branch:'research',
 contract:'0x'+'3'.repeat(40),origin:'https://pnp.fun',verifier:privateKeyToAccount(verifierKey).address};
const problem={deployment,policyHash:policy,descriptor:{protocol:{commit:'d'.repeat(40)}}};
const error='Proof verifier rejected: Isolated verifier rejected: invalid proof';
const rejection={ok:false,error};
const scope={repository,chainId:61999,contract:deployment.contract};

async function queue(){
 const prs=[],nodes=[],comments=[],events=[],calls=[],index={entries:[]},reports=new Map();
 const state={scans:0,clock:0,barrier:0};
 for(let pr=1;pr<=6;pr++){
  const createdAt=new Date(Date.UTC(2026,1,1,0,0,pr)).toISOString();
  const claim={...scope,version:4,domain:deployment.origin,problem:deployment.problem,branch:'research',pr,base,policy,
   head:digest('pr'+pr).slice(0,40),submission_path:'research/submissions/sample-'+pr+'.json',
   submission_hash:digest('input'+pr),wallet:signer.address,nonce:'1'.repeat(32),
   expires:Date.parse(createdAt)+300_000,protocol_commit:problem.descriptor.protocol.commit};
  const envelope={claim,signature:await signer.signMessage({message:message(claim)})};
  const body=['Open-Mathematics-Claim: '+digest(claim),'\x60\x60\x60json',JSON.stringify(envelope),'\x60\x60\x60'].join('\n');
  const author={__typename:'User',databaseId:pr};
  comments.push({id:pr,user:{id:pr},body,created_at:createdAt,updated_at:createdAt,
   issue_url:'https://api.github.com/repos/'+repository+'/issues/'+pr});
  nodes.push({databaseId:pr,number:pr,author,createdAt,state:'OPEN',isDraft:false,baseRefName:'research',
   baseRefOid:base,headRefOid:claim.head,mergeable:'MERGEABLE',comments:{pageInfo:{hasNextPage:false},
    nodes:[{author,databaseId:pr,createdAt,updatedAt:createdAt,body}]}});
  prs.push({number:pr,state:'open',merged:false,draft:false,mergeable:true,user:{id:pr},
   head:{sha:claim.head},base:{ref:'research',sha:base,repo:{full_name:repository}}});
 }
 const github={repository,token:true,branchHead:async()=>base,pr:async n=>prs[n-1],
  bindAuthor:GitHub.prototype.bindAuthor,request:async path=>comments[Number(path.split('/').at(-1))-1],
  graphql:async()=>{
   state.scans++;
   return {repository:{pullRequests:{nodes:structuredClone(nodes),pageInfo:{hasNextPage:false}}}};
  }};
 const intake={contract:'0x'+'5'.repeat(40),has:async()=>true};
 const options={github,problem,intake,maxClaims:4,jobStartMs:0,budgetMs:3600_000,now:()=>state.clock,
  wait:async ms=>{state.clock+=ms;},strictBranch:async()=>false,log:{log(){},warn(){}},
  readEvidence:async file=>file==='index.json'?structuredClone(index):reports.get(file)??null,
  planBuild:args=>selectedBuildPlan({...args,fetchPreverify:async({candidate})=>{
   calls.push(candidate.commentId);
   return candidate.commentId===state.barrier?{ok:true}:rejection;
  }}),
  async executeClaim({candidate,commentId,isolatedRejection,expectPreverifyRejection}){
   if(!candidate){index.entries=[];events.push('due');return;}
   if(isolatedRejection){
    assert.deepEqual(candidate,isolatedRejection);
    assert.equal(expectPreverifyRejection,true);
    events.push('invalid:'+commentId);
    state.clock+=1000;
    return {id:candidate.id,commentId,status:'invalid'};
   }
   events.push('regular:'+commentId);
  }};
 return {state,options,comments,prs,events,calls,nodes,index,reports,
  run:extra=>drainOpenClaimPipeline({...options,...extra})};
}

for(const readAhead of [false,true])test('one listing for four signed failures, no preload, read-ahead '+readAhead,async()=>{
 const q=await queue();
 let indexReads=0;
 const result=await q.run({readAhead,readEvidence:async file=>{
  if(file==='index.json')indexReads++;
  return q.options.readEvidence(file);
 },executeClaim:async request=>{
  assert.equal(indexReads,q.events.length+1,'every step must have one fresh flight and selection index');
  assert.equal(q.calls.length,q.events.length+1);
  return q.options.executeClaim(request);
 }});
 assert.equal(result.stopReason,'batch-limit');
 assert.deepEqual(q.events,['invalid:1','invalid:2','invalid:3','invalid:4']);
 assert.equal(q.state.scans,1);
 assert.equal(indexReads,5,'four starts and the final check');
});

test('a prefix is capped at four and a potential pass requires a fresh FIFO listing',async()=>{
 const a=await queue();
 await a.run({maxClaims:5});
 assert.equal(a.state.scans,2);
 const q=await queue();
 q.state.barrier=2;
 await q.run({maxClaims:2,executeClaim:async request=>{
  if(request.commentId===1){
   // An older request appears before the next admission.
   q.nodes[2].createdAt='2026-01-01T00:00:00.000Z';
  }
  return q.options.executeClaim(request);
 }});
 assert.deepEqual(q.calls,[1,2,3]);
 assert.deepEqual(q.events,['invalid:1','invalid:3']);
 assert.equal(q.state.scans,2);
});

test('a due settlement preempts the reused selection, including time spent scanning',async()=>{
 const q=await queue(),entry={...scope,id:'prior',commentId:50,needsResume:true,status:'provisional'};
 q.index.entries.push(entry);
 q.reports.set('reports/prior.json',{...entry,record:{deadline:1}});
 await q.run({maxClaims:2,planBuild:async args=>{
  if(args.selected.commentId===2)q.state.clock=3000;
  return q.options.planBuild(args);
 }});
 assert.deepEqual(q.events,['invalid:1','due','invalid:2']);
 assert.equal(q.state.scans,2);
});

test('a later admission cannot reuse a rejection listing, even when the pass was not visible before',async()=>{
 const q=await queue();
 q.state.barrier=2;
 await q.run({maxClaims:2});
 assert.deepEqual(q.events,['invalid:1','regular:2']);
 assert.equal(q.state.scans,2);
 const slow=await queue();
 await slow.run({maxClaims:2,executeClaim:async request=>{
  slow.state.clock+=60_000;
  return slow.options.executeClaim(request);
 }});
 assert.equal(slow.state.scans,2);
});

test('an older signed draft made ready between settlements keeps priority over the same author',async()=>{
 for(const mode of ['off','1','continuous']){
  const readAhead=mode!=='off';
  const q=await queue();
  q.nodes.length=2;
  q.nodes[0].isDraft=q.prs[0].draft=true;
  q.nodes[1].author.databaseId=q.comments[1].user.id=q.prs[1].user.id=1;
  q.options.github.request=async path=>{
   if(path==='/git/ref/heads/research')return {object:{type:'commit',sha:base}};
   if(/^\/pulls\/[12]$/.test(path))return structuredClone(q.prs[Number(path.at(-1))-1]);
   throw Error('Unexpected request '+path);
  };
  q.state.clock=60_000;
  for(const commentId of [101,102]){
   const entry={...scope,id:'prior-'+commentId,commentId,needsResume:true,status:'provisional'};
   q.index.entries.push(entry);
   q.reports.set('reports/'+entry.id+'.json',{...entry,record:{deadline:1}});
  }
  const result=await q.run({readAhead,env:{OPEN_WORKER_READ_AHEAD:mode},maxClaims:1,
   planBuild:args=>selectedBuildPlan({...args,fetchPreverify:async()=>({ok:true})}),
   claimKeys:async()=>({known:false}),
   executeClaim:async({candidate,commentId})=>{
    if(candidate)return;
    // Let the speculative scan see the draft before the first merge ends.
    await new Promise(resolve=>setImmediate(resolve));
    q.state.clock+=15_000;
    q.index.entries=q.index.entries.filter(entry=>entry.commentId!==commentId);
    if(commentId===101)q.nodes[0].isDraft=q.prs[0].draft=false;
   }});
  assert.deepEqual(result.outcomes.map(o=>[o.kind,o.commentId]),[['merge',101],['merge',102],['start',1]],'mode='+mode);
  assert.equal(q.state.scans,1,mode);
 }
});

test('preparing at full depth reads only loaded rows, then rediscovers the older ready PR before admission',async()=>{
 const q=await queue(),prepared=[];
 // The last timestamp stays buffered until the next page resolves ties.
 q.nodes.length=4;
 q.nodes[1].isDraft=q.prs[1].draft=true;
 q.nodes[2].author.databaseId=q.comments[2].user.id=q.prs[2].user.id=2;
 q.options.github.request=async path=>{
  if(path==='/git/ref/heads/research')return {object:{type:'commit',sha:base}};
  if(/^\/pulls\/[123]$/.test(path))return structuredClone(q.prs[Number(path.at(-1))-1]);
  throw Error('Unexpected request '+path);
 };
 function window(commentId,deadline){
  const entry={...scope,id:'prior-'+commentId,commentId,needsResume:true,status:'provisional'};
  q.index.entries.push(entry);
  q.reports.set('reports/'+entry.id+'.json',{...entry,record:{deadline},
   claim:{claim:{pr:commentId,submission_path:'research/submissions/prior-'+commentId+'.json'}},
   attestation:{evidence:{github_author_id:commentId,artifact_path:'research/artifacts/prior-'+commentId+'.json'}}});
 }
 window(101,10);window(102,12);
 const result=await q.run({readAhead:true,env:{OPEN_WORKER_READ_AHEAD:'continuous'},maxClaims:2,
  planBuild:async args=>{
   if(args.readVerified)prepared.push(args.selected.commentId);
   return {needs_lean:false};
  },
  claimKeys:async({selected})=>({id:selected.id,author:selected.commentId,known:true,ratchet:null,
   dependencies:[],content:[],paths:[selected.claim.submission_path]}),
  executeClaim:async({candidate,commentId})=>{
   await new Promise(resolve=>setImmediate(resolve));
   q.state.clock+=15_000;
   if(candidate){if(commentId===1)window(1,300);return;}
   q.index.entries=q.index.entries.filter(entry=>entry.commentId!==commentId);
   if(commentId===101)q.nodes[1].isDraft=q.prs[1].draft=false;
  }});
 assert.deepEqual(result.processedIds,[1,2]);
 assert.deepEqual(prepared,[3,2,2]);
 assert.equal(q.state.scans,2,'two admissions, one fresh listing each');
});

async function fillLastWindow({mode='failures',readAhead=true}={}){
 const q=await queue(),times=[],logs=[];
 q.options.github.request=async path=>{
  if(path==='/git/ref/heads/research')return {object:{type:'commit',sha:base}};
  if(/^\/pulls\/[1-6]$/.test(path))return structuredClone(q.prs[Number(path.at(-1))-1]);
  throw Error('Unexpected request '+path);
 };
 function window(commentId,deadline){
  const entry={...scope,id:'prior-'+commentId,commentId,needsResume:true,status:'provisional'};
  q.index.entries.push(entry);
  q.reports.set('reports/'+entry.id+'.json',{...entry,record:{deadline},
   claim:{claim:{pr:commentId,submission_path:'research/submissions/prior-'+commentId+'.json'}},
   attestation:{evidence:{github_author_id:commentId,artifact_path:'research/artifacts/prior-'+commentId+'.json'}}});
 }
 window(101,100);window(102,110);
 let active=false;
 const result=await q.run({readAhead,longRun:true,maxClaims:3,idleMs:0,
  log:{log:l=>logs.push(l),warn:l=>{
   if(mode!=='changed'||!l.includes('Unconfirmed isolated rejection'))assert.fail(l);
  }},
  planBuild:async args=>{
   const id=args.selected.commentId;
   if(id===1||mode==='pass'&&id===2)return {needs_lean:false};
   if(mode==='slow'&&id===2&&q.state.clock===0)q.state.clock=80_000;
   return q.options.planBuild(args);
  },
  claimKeys:async({selected})=>({id:selected.id,author:selected.commentId,known:true,ratchet:null,
   dependencies:[],content:[],paths:[selected.claim.submission_path]}),
  executeClaim:async args=>{
   assert.equal(active,false);active=true;
   times.push(q.state.clock);
   const {candidate,commentId}=args;
   try{
    await new Promise(resolve=>setImmediate(resolve));
    if(!candidate){
     q.index.entries=q.index.entries.filter(entry=>entry.commentId!==commentId);
     q.events.push('settle:'+commentId);
     return;
    }
    if(commentId===1){
     window(1,300);
     q.events.push('start:1');
     return {windowDeferred:true};
    }
    if(q.index.entries.length===3)assert.ok(args.isolatedRejection);
    if(mode==='changed'&&commentId===2)return {status:'deferred'};
    return await q.options.executeClaim(args);
   }finally{active=false;}
  }});
 return {...q,times,result,logs};
}

test('a full long worker publishes isolated failures from one loaded page without opening a fourth window',async()=>{
 const fast=await fillLastWindow();
 const ordinary=await fillLastWindow({readAhead:false});
 assert.deepEqual(fast.events,['start:1','invalid:2','invalid:3','settle:101','settle:102','settle:1']);
 assert.deepEqual(fast.times.slice(0,4),[0,0,1000,101500]);
 assert.equal(fast.state.scans,1);
 assert.deepEqual(ordinary.events.slice(0,3),['start:1','settle:101','invalid:2']);
 assert.equal(ordinary.times[2],101500);
});

test('while full, a possible pass or a slow proof lookup yields to settlement and fresh discovery',async()=>{
 for(const mode of ['pass','slow']){
  const q=await fillLastWindow({mode});
  assert.deepEqual(q.events.slice(0,3),['start:1','settle:101',mode==='pass'?'regular:2':'invalid:2']);
  assert.equal(q.times[1],101500);
  assert.ok(q.state.scans>=2);
 }
});

test('a changed failure at capacity stops starts but still settles the flight',async()=>{
 const q=await fillLastWindow({mode:'changed'});
 assert.equal(q.result.stopReason,'rejection-changed');
 assert.deepEqual(q.events,['start:1','settle:101','settle:102','settle:1']);
});

test('a low GitHub budget during a prefix discards the selection until the reset',async()=>{
 const q=await queue();
 let limited=false;
 q.options.github.coreQuota=()=>limited&&q.state.clock<5000?
  {resource:'core',remaining:1,limit:1000,reset:5}:null;
 await q.run({maxClaims:2,longRun:true,planBuild:async args=>{
  if(args.selected.commentId===2)limited=true;
  return q.options.planBuild(args);
 }});
 assert.deepEqual(q.events,['invalid:1','invalid:2']);
 assert.equal(q.state.scans,2);
 assert.ok(q.state.clock>=7000);
});

test('changed rejections stop intake, and budget lost during selection prevents another start',async()=>{
 const q=await queue();
 const result=await q.run({executeClaim:args=>args.commentId===2?{status:'deferred'}:q.options.executeClaim(args)});
 assert.equal(result.stopReason,'rejection-changed');
 assert.deepEqual(q.events,['invalid:1']);
 const b=await queue();
 const spent=await b.run({planBuild:async args=>{
  if(args.selected.commentId===2)b.state.clock=3500_000;
  return b.options.planBuild(args);
 }});
 assert.equal(spent.stopReason,'time-budget');
 assert.deepEqual(b.events,['invalid:1']);
});

async function worker(){
 const q=await queue(),candidate=await readOpenClaimComment({comment:q.comments[0],problem,commentId:1});
 const {id,commentId,createdAt,claim,envelope}=candidate,pr=q.prs[0],writes=[];
 const report={...scope,id,commentId,commentCreatedAt:createdAt,pr:1,head:claim.head,base,claim:envelope,
  transactions:{},status:'verifying'};
 const signed=await signPreverifyRejection({verifierKey,problem,candidate,authorId:pr.user.id,error});
 const options={problem,github:q.options.github,candidate,selected:structuredClone(candidate),report,pr,
  verifyLedger:async()=>{},intake:q.options.intake,readIndex:async()=>q.index,
  fetchPreverify:args=>verifyPreverifyEnvelope({id,version:1,ok:false,...signed},args),
  save:async()=>writes.push('report'),check:async(name,conclusion)=>writes.push([name,conclusion])};
 return {q,options,writes,signed,run:()=>recordIsolatedRejection(options)};
}

async function primary(){
 const {q,options,writes,signed}=await worker(),{candidate}=options;
 // The primary gets only the selector's digest. The worker re-read the signed comment.
 delete options.selected;
 options.problem={...problem,policy:{version:7},descriptor:{...problem.descriptor,configBranch:'main'},
  deployment:{...deployment,appId:41,verifierAppId:42}};
 options.env={OPEN_WORKER_PIPELINE:'1',GITHUB_JOB:'process',GITHUB_REF:'refs/heads/main',
  GITHUB_REPOSITORY:repository,CLAIM_COMMENT_ID:String(candidate.commentId)};
 options.selectionDigest=digest(candidate);
 const published={id:123,app:{id:42},head_sha:candidate.claim.head,name:'open-mathematics/evidence',
  external_id:candidate.id,status:'completed',conclusion:'failure'};
 options.save=async()=>writes.push(structuredClone(options.report));
 options.check=async(name,conclusion,title,summary,externalId)=>{
  writes.push({name,conclusion,externalId});
  return published;
 };
 return {q,options,writes,signed,published,run:()=>recordPrimaryRejection(options)};
}

test('a signed primary rejection allows the drain only after saving invalid and publishing the failure check',async()=>{
 const {options,writes,run}=await primary();
 assert.equal(await runOpenWorkerStep(run),0);
 assert.equal(writes.length,2);
 const [saved,check]=writes;
 assert.equal(saved.id,options.candidate.id);
 assert.equal(saved.status,'invalid');
 assert.equal(saved.invalidBeforeRegistration,true);
 assert.ok(Number.isFinite(Date.parse(saved.completedAt)));
 assert.equal(saved.walletIntake.submitted,true);
 assert.equal(saved.error,error);
 assert.deepEqual(saved.transactions,{});
 assert.deepEqual(check,{name:'open-mathematics/evidence',conclusion:'failure',externalId:saved.id});
 assert.deepEqual(options.report.transactions,{});
});

test('primary rejection requires the exact fresh signature, selector digest, worker and funded claim',async()=>{
 for(const change of [
  f=>{f.options.selectionDigest=digest({...f.options.candidate,commentId:2});},
  f=>{f.options.selectionDigest='';},
  f=>{f.signed.signature=f.options.candidate.envelope.signature;},
  f=>{f.q.comments[0].updated_at='edited';},
  f=>{f.options.env.OPEN_WORKER_PIPELINE='0';},
  f=>{f.options.env.GITHUB_JOB='gate';},
  f=>{f.options.env.GITHUB_REF='refs/heads/research';},
  f=>{f.options.problem.policy.version=8;},
  f=>{f.options.problem.deployment.repository='other/verified-ethereum';},
  f=>{f.options.requestedRetry='0x'+'b'.repeat(64);},
  f=>{f.options.intake.has=async()=>false;},
  f=>{f.options.savedReport={transactions:{register:{}}};},
  f=>{f.options.fetchPreverify=async()=>({ok:true});},
 ]){
  const f=await primary();
  change(f);
  await assert.rejects(f.run(),String(change));
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.options.report.transactions,{});
 }
});

test('an unconfirmed or mismatched primary failure check keeps the worker step failed',async()=>{
 for(const fields of [{id:0},{app:{id:41}},{head_sha:'9'.repeat(40)},{name:'open-mathematics/finalized'},
  {external_id:'another-claim'},{status:'in_progress'},{conclusion:'success'}]){
  const f=await primary();
  Object.assign(f.published,fields);
  await assert.rejects(f.run(),JSON.stringify(fields));
  assert.equal(f.writes.length,2);
  assert.deepEqual(f.options.report.transactions,{});
 }
});

test('a conflicting primary report save never counts as a published rejection or opens the drain',async t=>{
 const f=await primary();
 t.mock.method(console,'error',()=>{});
 let attempts=0;
 f.options.save=async()=>{attempts++;throw new EvidenceChangedElsewhere();};
 assert.equal(await runOpenWorkerStep(f.run),1);
 assert.equal(attempts,1);
 assert.deepEqual(f.writes,[]);
 assert.deepEqual(f.options.report.transactions,{});
});

test('the executor forwards the isolated request and publishes only the freshly bound signed failure',async()=>{
 const {options,writes,run}=await worker();
 await drainClaimExecutor({problem,pipeline:true},async args=>assert.deepEqual(args.isolatedRejection,options.candidate))
  ({commentId:1,isolatedRejection:options.selected,expectPreverifyRejection:true});
 assert.deepEqual(await run(),{id:options.candidate.id,commentId:1,status:'invalid'});
 assert.deepEqual(writes,['report',['open-mathematics/evidence','failure']]);
 assert.equal(options.report.walletIntake.submitted,true);
 assert.deepEqual(options.report.transactions,{});
});

test('a transient index failure retries publication without re-entering the now-terminal claim',async()=>{
 const {options,run,writes}=await worker(),{candidate,report}=options;
 const {id,claim,commentId}=candidate,files=new Map(),delays=[];
 let attempts=0,verified=0;
 const verify=options.fetchPreverify;
 options.fetchPreverify=args=>{verified++;return verify(args);};
 options.wait=async ms=>delays.push(ms);
 options.save=()=>writeOpenReport({report,problem,claim,id,commentId,
  getFile:async path=>files.get(path),
  putFile:async(path,data)=>{
   if(path==='index.json'&&++attempts===1){
    assert.equal(files.get('reports/'+id+'.json').data.status,'invalid');
    throw Error('GitHub 503');
   }
   files.set(path,{data:structuredClone(data)});
  }});
 assert.equal((await run()).status,'invalid');
 assert.equal(verified,1);
 assert.equal(attempts,2);
 assert.deepEqual(delays,[15000]);
 const {entries}=files.get('index.json').data;
 assert.equal(entries.length,1);
 assert.equal(entries[0].id,id);
 assert.equal(entries[0].status,'invalid');
 assert.deepEqual(writes,[['open-mathematics/evidence','failure']]);
});

test('only the exact selection shares the checked PR author with its plan',async()=>{
 const q=await queue(),selectedAuthors=new WeakMap(),authors=[];
 const args={...q.options,selectedAuthors,eventName:'schedule'};
 const selected=await selectOpenClaim(args);
 assert.equal(selectedAuthors.get(selected),1);
 const plan=item=>selectedBuildPlan({...args,selected:item,fetchPreverify:async({authorId})=>{
  authors.push(authorId);return rejection;
 }});
 q.prs[0].user.id=42;
 await plan(selected);
 await plan({...selected,authorId:1});
 assert.deepEqual(authors,[1,42]);
 const next=await selectOpenClaim({...args,selectedAuthors:new WeakMap()});
 assert.equal(next.commentId,2,'a fresh selection rejects the changed author');
});

test('a signed rejection is cached only for its exact comment and timestamp',async()=>{
 const {options}=await worker(),{candidate,github}=options;
 let reads=0;
 const fetchPreverify=createDrainPreverifyCache(args=>{reads++;return options.fetchPreverify(args);});
 const plan=selected=>selectedBuildPlan({github,problem,selected,isolatedRejections:true,fetchPreverify,
  readEvidence:async()=>null,buildPlan:async()=>({needs_lean:true})});
 assert.equal((await plan(candidate)).isolatedRejection,true);
 assert.equal((await plan(structuredClone(candidate))).isolatedRejection,true);
 assert.equal(reads,1);
 const repost={...candidate,commentId:candidate.commentId+10};
 assert.deepEqual(await plan(repost),{needs_lean:true});
 assert.deepEqual(await plan({...candidate,createdAt:'2026-02-01T00:00:02.000Z'}),{needs_lean:true});
 assert.deepEqual(await plan(repost),{needs_lean:true});
 assert.equal(reads,4);
});

test('changed signature, head, funding, registration, audit holds and passes never write a rejection',async()=>{
 for(const change of [
  f=>{f.q.comments[0].updated_at='edited';},
  f=>{f.options.pr.head.sha='9'.repeat(40);},
  f=>{f.options.intake.has=async()=>false;},
  f=>{f.options.savedReport={transactions:{register:{}}};},
  f=>{f.q.index.entries.push({...scope,id:f.options.candidate.id,commentId:1,status:'submitted'});},
  f=>{f.options.report.transactions.register={intent:{}};},
  f=>{f.options.selected.commentId=2;},
  ...[null,{ok:true},{...rejection,code:'DEPENDENCY_AUDIT_LIMIT'},{ok:false,error:'Other rejection'}]
   .map(value=>f=>{f.options.fetchPreverify=async()=>value;}),
 ]){
  const f=await worker();
  change(f);
  await assert.rejects(f.run());
  assert.deepEqual(f.writes,[]);
 }
});

test('a signed failure from a preceding policy stays on the ordinary path',async()=>{
 const {options}=await worker();
 const result=await selectedBuildPlan({github:options.github,selected:options.candidate,
  problem:{...problem,gracePolicy:policy,policyHash:'7'.repeat(64)},isolatedRejections:true,
  readEvidence:async()=>null,fetchPreverify:async()=>rejection});
 assert.deepEqual(result,{needs_lean:false,needs_ratchet:false});
});

test('a signed failure between independent proofs does not wait for the first review receipt',async()=>{
 const q=await queue(),events=[];
 let firstInFlight=false;
 q.options.github.pr=async n=>q.prs[n-1];
 const plan=q.options.planBuild;
 const result=await q.run({env:{OPEN_WORKER_CONCURRENCY:'8'},maxClaims:3,
  planBuild:args=>args.selected.commentId===2?plan(args):{needs_lean:false},
  claimKeys:async({selected})=>({id:selected.id,pr:selected.claim.pr,known:true,author:selected.commentId,
   wallet:'0x'+String(selected.commentId).repeat(40),proof:digest(selected.id),paths:[selected.claim.submission_path],
   dependencies:[],ratchet:null,content:[]}),
  executeClaim:async args=>{
   const {candidate,commentId,parallelStart}=args;
   if(!candidate){
    q.index.entries=q.index.entries.filter(e=>e.commentId!==commentId);
    events.push('settle '+commentId);
    return;
   }
   if(args.isolatedRejection){
    assert.equal(parallelStart,undefined);
    events.push(firstInFlight?'early failure':'late failure');
    return q.options.executeClaim(args);
   }
   assert.ok(parallelStart);
   events.push('start '+commentId);
   if(commentId===1){
    firstInFlight=true;
    await new Promise(resolve=>setImmediate(resolve));
    firstInFlight=false;
    events.push('first receipt');
   }
   const entry={...scope,id:candidate.id,commentId,needsResume:true,status:'provisional'};
   q.index.entries.push(entry);
   q.reports.set('reports/'+entry.id+'.json',{...entry,record:{deadline:300},
    claim:{claim:candidate.claim},attestation:{evidence:{github_author_id:commentId}}});
   return {id:entry.id,commentId,windowDeferred:true};
  }});
 assert.deepEqual(result.processedIds,[1,2,3]);
 assert.deepEqual(events.slice(0,4),['start 1','early failure','start 3','first receipt']);
 assert.deepEqual(q.events,['invalid:2']);
});
