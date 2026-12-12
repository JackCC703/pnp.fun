// Helpers of the long worker job: the sweep probe, the pin probe and the step limit.
import test from 'node:test';
import assert from 'node:assert/strict';
import {claimPreverifyState,drainEnvironment,federationWaiting,reconcileAccounts,sweepCanTakeClaim,trackConfigChanged,withStepLimit} from '../github/open-batch-drain.mjs';

const selected={id:'pr-7-aaaaaaaaaaaa-bbbbbbbbbbbb'};
const fresh=()=>({verified:new Set(),attempted:new Set()});
const probe=(over={})=>sweepCanTakeClaim({github:{},selected,readEvidence:async()=>({entries:[]}),env:{},state:async()=>fresh(),...over});

test('sweepCanTakeClaim: the sweep variable switches it off in any letter case',async()=>{
 for(const value of ['0','off','false','OFF','Off','schedule','SCHEDULE'])
  assert.equal(await probe({env:{OPEN_PREVERIFY_SWEEP:value}}),false,value);
 for(const value of [undefined,'','on','1','ON'])
  assert.equal(await probe({env:value===undefined?{}:{OPEN_PREVERIFY_SWEEP:value}}),true,String(value));
});

test('sweepCanTakeClaim: false for an index entry, unreadable state, a verified or attempted id, a malformed index',async()=>{
 assert.equal(await probe({readEvidence:async()=>({entries:[{id:'other'},{id:selected.id}]})}),false);
 assert.equal(await probe({readEvidence:async()=>({entries:[{id:'other'},null,{}]})}),true);
 assert.equal(await probe({readEvidence:async()=>null}),true,'no index at all');
 assert.equal(await probe({state:async()=>null}),false);
 assert.equal(await probe({state:async()=>({verified:new Set([selected.id]),attempted:new Set()})}),false);
 assert.equal(await probe({state:async()=>({verified:new Set(),attempted:new Set([selected.id])})}),false);
 assert.equal(await probe({state:async()=>({verified:new Set(['x']),attempted:new Set(['y'])})}),true);
 for(const bad of [{entries:{}},{entries:'x'},{entries:null},{}])
  assert.equal(await probe({readEvidence:async()=>bad}),false,JSON.stringify(bad));
});

test('sweepCanTakeClaim: the index is not read when the sweep is off, and state is not read when the index has the claim',async()=>{
 let reads=0,states=0;
 await probe({env:{OPEN_PREVERIFY_SWEEP:'off'},readEvidence:async()=>{reads++;return null;},state:async()=>{states++;return fresh();}});
 assert.deepEqual([reads,states],[0,0]);
 await probe({readEvidence:async()=>({entries:[{id:selected.id}]}),state:async()=>{states++;return fresh();}});
 assert.equal(states,0);
});

const commit=c=>c.repeat(40);
const pinGithub=body=>{
 const calls=[];
 return {calls,request:async path=>{calls.push(path);return body;}};
};
const file=value=>({content:Buffer.from(typeof value==='string'?value:JSON.stringify(value)).toString('base64')});

test('withStepLimit: a limit of 0 sets no timer and returns the result',async()=>{
 let set=0,cleared=0;
 const opts={expire(){},setTimer:()=>{set++;},clearTimer:()=>{cleared++;}};
 for(const limitMs of [0,undefined,-5,NaN])assert.equal(await withStepLimit(async()=>'ok',{...opts,limitMs}),'ok');
 assert.deepEqual([set,cleared],[0,0]);
});

test('withStepLimit: the timer is set with expire and the limit, and cleared after resolve and after reject',async()=>{
 const log=[],expire=()=>log.push('expired');
 const setTimer=(fn,ms)=>{log.push(['set',fn===expire,ms]);return 'T';};
 const clearTimer=t=>log.push(['clear',t]);
 assert.equal(await withStepLimit(async()=>{log.push('run');return 7;},{limitMs:500,expire,setTimer,clearTimer}),7);
 assert.deepEqual(log,[['set',true,500],'run',['clear','T']]);
 log.length=0;
 await assert.rejects(withStepLimit(async()=>{throw Error('step failed');},{limitMs:500,expire,setTimer,clearTimer}),/step failed/);
 assert.deepEqual(log,[['set',true,500],['clear','T']]);
});

test('withStepLimit: expire fires when the timer callback is invoked while the step is still running',async()=>{
 let callback,expired=0,release;
 const pending=withStepLimit(()=>new Promise(resolve=>{release=resolve;}),{limitMs:10,expire:()=>{expired++;},setTimer:fn=>{callback=fn;return 1;},clearTimer(){}});
 callback();
 assert.equal(expired,1);
 release('late');
 assert.equal(await pending,'late');
});

test('withStepLimit: a real timer does not fire for a quick step and is cleared',async()=>{
 let expired=0;
 assert.equal(await withStepLimit(async()=>'fast',{limitMs:20,expire:()=>{expired++;}}),'fast');
 await new Promise(resolve=>setTimeout(resolve,50));
 assert.equal(expired,0);
});

test('claimPreverifyState asks for the result and the sweep marker by name and ignores expired artifacts',async()=>{
 const asked=[];
 const github=answers=>({request:async path=>{asked.push(path);return answers(path);}});
 const named=(name,extra={})=>({artifacts:[{name,...extra}]});
 let state=await claimPreverifyState({github:github(path=>path.includes('started')?{artifacts:[]}:named('open-preverify-pr-7-abc')),id:'pr-7-abc'});
 assert.deepEqual([[...state.verified],[...state.attempted]],[['pr-7-abc'],[]]);
 assert.deepEqual(asked,['/actions/artifacts?name=open-preverify-pr-7-abc&per_page=5','/actions/artifacts?name=open-preverify-started-pr-7-abc&per_page=5']);
 state=await claimPreverifyState({github:github(path=>path.includes('started')?named('open-preverify-started-pr-7-abc'):{artifacts:[]}),id:'pr-7-abc'});
 assert.deepEqual([[...state.verified],[...state.attempted]],[[],['pr-7-abc']]);
 // Expired, or another claim's artifact whose name only starts the same.
 state=await claimPreverifyState({github:github(path=>path.includes('started')?named('open-preverify-started-pr-7-abc',{expired:true}):named('open-preverify-pr-7-abcd')),id:'pr-7-abc'});
 assert.deepEqual([[...state.verified],[...state.attempted]],[[],[]]);
 assert.equal(await claimPreverifyState({github:github(()=>({})),id:'pr-7-abc'}),null);
 assert.equal(await claimPreverifyState({github:{request:async()=>{throw Error('down');}},id:'pr-7-abc'}),null);
});

test('a request that throws makes both probes answer no',async()=>{
 const down={request:async()=>{throw Error('404');}};
 assert.equal(await trackConfigChanged({github:down,branch:'main',tree:'a'.repeat(40)}),false);
 assert.equal(await federationWaiting({github:down,since:0}),false);
 assert.equal(await sweepCanTakeClaim({github:down,selected:{id:'pr-1-a'},readEvidence:async()=>{throw Error('down');},env:{}}),false);
 assert.equal(await sweepCanTakeClaim({github:down,selected:{id:'pr-1-a'},readEvidence:async()=>null,env:{},state:async()=>{throw Error('down');}}),false);
 assert.equal(await sweepCanTakeClaim({github:down,selected:{id:'pr-1-a'},readEvidence:async()=>null,env:{}}),false,'the default lookup cannot read either');
});

test('a long budget reaches only the pipeline: the one-claim drain keeps its usual budget',()=>{
 const problem={policy:{version:7}};
 const long={OPEN_WORKER_BUDGET_MINUTES:'300',OTHER:'x'};
 assert.equal(drainEnvironment({env:long,pipeline:true,problem}),long);
 assert.deepEqual(drainEnvironment({env:long,pipeline:false,problem}),{OPEN_WORKER_BUDGET_MINUTES:'',OTHER:'x'});
 const short={OPEN_WORKER_BUDGET_MINUTES:'50'};
 assert.equal(drainEnvironment({env:short,pipeline:false,problem}),short,'a short budget is left as it was');
 assert.equal(drainEnvironment({env:{},pipeline:false,problem}).OPEN_WORKER_BUDGET_MINUTES,undefined);
});

const TREE='a'.repeat(40),OTHER='b'.repeat(40);
const rootTree=entries=>({request:async path=>{rootTree.asked.push(path);return {tree:entries};}});
rootTree.asked=[];

test('trackConfigChanged: true only when the branch holds another .open-math tree',async()=>{
 rootTree.asked.length=0;
 assert.equal(await trackConfigChanged({github:rootTree([{path:'README.md',type:'blob',sha:OTHER},{path:'.open-math',type:'tree',sha:OTHER}]),branch:'main',tree:TREE}),true);
 assert.deepEqual(rootTree.asked,['/git/trees/main']);
 assert.equal(await trackConfigChanged({github:rootTree([{path:'.open-math',type:'tree',sha:TREE},{path:'Proofs',type:'tree',sha:OTHER}]),branch:'main',tree:TREE}),false,'other folders may change');
 // Unreadable or malformed: no.
 assert.equal(await trackConfigChanged({github:rootTree([]),branch:'main',tree:TREE}),false);
 assert.equal(await trackConfigChanged({github:rootTree([{path:'.open-math',type:'blob',sha:OTHER}]),branch:'main',tree:TREE}),false);
 assert.equal(await trackConfigChanged({github:rootTree([{path:'.open-math',type:'tree',sha:'nothex'}]),branch:'main',tree:TREE}),false);
 assert.equal(await trackConfigChanged({github:{request:async()=>({})},branch:'main',tree:TREE}),false);
});

test('trackConfigChanged: without the job\'s own tree or a branch it asks nothing and answers no',async()=>{
 rootTree.asked.length=0;
 const github=rootTree([{path:'.open-math',type:'tree',sha:OTHER}]);
 for(const args of [{branch:'main'},{branch:'main',tree:'short'},{tree:TREE},{branch:'',tree:TREE}])assert.equal(await trackConfigChanged({github,...args}),false);
 assert.deepEqual(rootTree.asked,[]);
});

test('federationWaiting: only an unfinished federation run created after the job began counts',async()=>{
 const since=Date.parse('2026-12-12T10:00:00Z');
 const runs=list=>({request:async path=>{assert.equal(path,'/actions/workflows/federation.yml/runs?per_page=20');return {workflow_runs:list};}});
 const run=(status,created)=>({status,created_at:created});
 assert.equal(await federationWaiting({github:runs([run('pending','2026-12-12T10:05:00Z')]),since}),true);
 assert.equal(await federationWaiting({github:runs([run('queued','2026-12-12T10:05:00Z')]),since}),true);
 assert.equal(await federationWaiting({github:runs([run('completed','2026-12-12T10:05:00Z')]),since}),false);
 assert.equal(await federationWaiting({github:runs([run('pending','2026-12-12T09:55:00Z')]),since}),false,'a run from before this job is not waiting for it alone');
 assert.equal(await federationWaiting({github:runs([run('pending','garbage'),null,{}]),since}),false);
 assert.equal(await federationWaiting({github:runs([]),since}),false);
 assert.equal(await federationWaiting({github:{request:async()=>({})},since}),false);
});

test('claimPreverifyState: a sweep marker whose run has not finished, and no result, is a run that is going',async()=>{
 const now=()=>Date.parse('2026-12-12T12:00:00Z');
 const marker=(created,run=77)=>({name:'open-preverify-started-pr-7-abc',created_at:created,workflow_run:{id:run}});
 const github=({result=false,markers=[],status='in_progress'})=>({request:async path=>{
  github.asked.push(path);
  if(path.startsWith('/actions/runs/'))return {status};
  return {artifacts:path.includes('started')?markers:result?[{name:'open-preverify-pr-7-abc'}]:[]};
 }});
 github.asked=[];
 const running=async args=>[...(await claimPreverifyState({github:github(args),id:'pr-7-abc',now})).running];
 assert.deepEqual(await running({markers:[marker('2026-12-12T11:50:00Z')]}),['pr-7-abc']);
 assert.equal(github.asked.at(-1),'/actions/runs/77');
 assert.deepEqual(await running({markers:[marker('2026-12-12T11:50:00Z')],status:'queued'}),['pr-7-abc']);
 assert.deepEqual(await running({markers:[marker('2026-12-12T11:50:00Z')],status:'completed'}),[]);
 // A marker older than a run may be is not asked about; neither is a claim that has its result.
 github.asked.length=0;
 assert.deepEqual(await running({markers:[marker('2026-12-12T11:00:00Z')]}),[]);
 assert.deepEqual(await running({markers:[marker('2026-12-12T11:50:00Z')],result:true}),[]);
 assert.deepEqual(await running({markers:[]}),[]);
 assert.ok(github.asked.every(path=>!path.startsWith('/actions/runs/')));
 // The newest marker decides.
 assert.deepEqual(await running({markers:[marker('2026-12-12T11:00:00Z',5),marker('2026-12-12T11:55:00Z',9)]}),['pr-7-abc']);
 assert.equal(github.asked.at(-1),'/actions/runs/9');
});

test('sweepCanTakeClaim answers running for a claim a sweep has taken and is still verifying',async()=>{
 const selected={id:'pr-7-abc'},readEvidence=async()=>null,env={};
 const state=sets=>async()=>({verified:new Set(sets.verified),attempted:new Set(sets.attempted),running:new Set(sets.running)});
 assert.equal(await sweepCanTakeClaim({selected,readEvidence,env,state:state({attempted:['pr-7-abc'],running:['pr-7-abc']})}),'running');
 assert.equal(await sweepCanTakeClaim({selected,readEvidence,env,state:state({attempted:['pr-7-abc']})}),false);
 assert.equal(await sweepCanTakeClaim({selected,readEvidence,env,state:state({verified:['pr-7-abc'],attempted:['pr-7-abc'],running:['pr-7-abc']})}),false);
 assert.equal(await sweepCanTakeClaim({selected,readEvidence,env,state:state({})}),true);
});

test('reconcileAccounts runs the job\'s last step with the executor\'s secrets only',async()=>{
 const started=[];
 const start=(command,args,options)=>{
  started.push({command,args,options});
  const handlers={};
  const child={once:(event,handler)=>{handlers[event]=handler;return child;}};
  queueMicrotask(()=>handlers.exit(started.length===1?0:3));
  return child;
 };
 const env={OPEN_MATH_PROBLEM_DIR:'/work/problem',GITHUB_TOKEN:'t',EXECUTOR_SIGNING_KEY:'e',VERIFIER_SIGNING_KEY:'v',STUDIO_API_KEY:'s',OPEN_WORKER_PIPELINE:'1'};
 await reconcileAccounts({env,start});
 assert.equal(started[0].command,process.execPath);
 assert.match(started[0].args[0],/github\/sync-accounts\.mjs$/);
 assert.equal(started[0].args[1],'/work/problem');
 assert.deepEqual(Object.keys(started[0].options.env).sort(),['EXECUTOR_SIGNING_KEY','GITHUB_TOKEN','OPEN_MATH_PROBLEM_DIR','OPEN_WORKER_PIPELINE']);
 await assert.rejects(reconcileAccounts({env,start}),/exited with 3/);
});
