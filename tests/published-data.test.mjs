import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadPublishedData,PublishedDataUnavailable,MAX_AGE} from '../scripts/published-data.mjs';
import {fetchLastDeploy,lastPublishStarted,publishedNames,run} from '../github/fetch-last-deploy.mjs';
import {readTrackFeed,readTrackPage,otherTrackContracts} from '../public/open/problem-directory.mjs';
import {initiativeIds} from '../public/open/initiative-activity.mjs';
import deployments from '../public/open/wallet-tracks.json' with {type:'json'};

const trackIds=Object.keys(otherTrackContracts),checkedAt='2026-12-04T17:00:00Z';
const problem={descriptor:{id:'p-vs-np',repository:'MuncleUscles/p-vs-np',protocol:{commit:'a'.repeat(40)}},
 deployment:{contract:deployments['p-vs-np'].ledger,chainId:61999},policyHash:'b'.repeat(64),policy:{version:5}};
const trackProblems=Object.fromEntries(trackIds.map(id=>[id,{descriptor:{id},deployment:{contract:deployments[id].ledger},policy:{version:5},policyHash:deployments[id].policy,federation:true}]));
const feed=id=>({ledger:deployments[id].ledger,count:'1',points:{},earned:'0',upstream:'0',checkedAt,offset:0,rows:[{id:'pr-1',status:'rejected',evidence:{}}]});
const pass={ledger:value=>value,accounts:value=>value,federation:value=>value};

function site(t,change=files=>files){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'published-data-'));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const files=change({
  'problem.json':{descriptor:problem.descriptor,deployment:problem.deployment,policyHash:problem.policyHash,policy:problem.policy,preview:false,
   presentation:{commit:'c'.repeat(40)},trackActivity:Object.fromEntries(trackIds.map(id=>[id,feed(id)])),trackProblems,
   profileLabels:[{id:'1',login:'ape'}],githubAccounts:{contract:'0x'+'4'.repeat(40)},federation:true},
  'ledger-snapshot.json':{records:[],completedAt:checkedAt},
  'github-accounts-snapshot.json':{accounts:[]},
  'federation-snapshot.json':{accounts:{rows:[]}},
  'contribution-archive.json':{version:1,tracks:{'p-vs-np':{...deployments['p-vs-np'],checkedAt,rows:[]}}},
  'ethereum-pq/activity.json':{version:2,checkedAt,tracks:Object.fromEntries(initiativeIds.map(id=>[id,{ledger:deployments[id].ledger,policy:deployments[id].policy,rows:[]}]))},
  'ethereum-pq/progress.json':{complete:true},
  ...Object.fromEntries(trackIds.map(id=>['tracks/'+id+'/federation.json',{accounts:{rows:[]},track:id}])),
 });
 for(const [name,value] of Object.entries(files)){
  if(value===undefined)continue;
  const file=path.join(directory,name);fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,typeof value==='string'?value:JSON.stringify(value,null,1)+'\n');
 }
 return directory;
}
const now=Date.parse(checkedAt)+30*60*1000;
const load=(directory,overrides={})=>loadPublishedData({directory,problem,githubAccounts:{contract:'0x'+'4'.repeat(40)},federation:true,trackIds,trackProblems,validators:pass,now,...overrides});
const without=name=>files=>({...files,[name]:undefined});
const edit=(name,change)=>files=>({...files,[name]:change(structuredClone(files[name]))});

test('the last deploy’s data is carried over byte for byte when it still describes this release',t=>{
 const directory=site(t),data=load(directory);
 assert.deepEqual(Object.keys(data.files).sort(),['contribution-archive.json','federation-snapshot.json','github-accounts-snapshot.json','ledger-snapshot.json',
  ...trackIds.map(id=>'tracks/'+id+'/federation.json')].sort());
 for(const [name,text] of Object.entries(data.files))assert.equal(text,fs.readFileSync(path.join(directory,name),'utf8'));
 assert.deepEqual(Object.keys(data.trackActivity).sort(),[...trackIds].sort());
 assert.deepEqual(data.profileLabels,[{id:'1',login:'ape'}]);
 assert.equal(data.progress.complete,true);
 assert.equal(data.initiativeActivity.version,2);
 assert.deepEqual(Object.keys(data.trackFederations).sort(),[...trackIds].sort());
 // The progress board is rendered again from the feeds, so a site without one is still usable.
 assert.equal(load(site(t,without('ethereum-pq/progress.json'))).progress,undefined);
});

test('a track that publishes no attribution snapshot is carried over without one',t=>{
 const quiet=trackIds[0],configured={...trackProblems,[quiet]:{...trackProblems[quiet],federation:false}};
 const directory=site(t,files=>({...files,['tracks/'+quiet+'/federation.json']:undefined,
  'problem.json':{...files['problem.json'],trackProblems:configured}}));
 const data=load(directory,{trackProblems:configured});
 assert.deepEqual(Object.keys(data.trackFederations).sort(),trackIds.filter(id=>id!==quiet).sort());
 assert.ok(!Object.hasOwn(data.files,'tracks/'+quiet+'/federation.json'));
 // A track that does publish one is still required to have it.
 assert.throws(()=>load(site(t,without('tracks/'+trackIds[1]+'/federation.json'))),/was not published/);
});

test('data captured for another configuration, or incomplete data, is refused',t=>{
 const refused=(change,pattern,overrides)=>assert.throws(()=>load(site(t,change),overrides),error=>error instanceof PublishedDataUnavailable&&pattern.test(error.message));
 assert.throws(()=>load(path.join(os.tmpdir(),'no-such-last-deploy')),PublishedDataUnavailable);
 for(const name of ['problem.json','ledger-snapshot.json','github-accounts-snapshot.json','federation-snapshot.json','contribution-archive.json',
  'ethereum-pq/activity.json','tracks/'+trackIds[0]+'/federation.json'])refused(without(name),/was not published/);
 refused(files=>({...files,'ledger-snapshot.json':'{"cut short'}),/ledger-snapshot\.json is not JSON/);
 refused(edit('problem.json',data=>({...data,preview:true})),/problem configuration changed/);
 refused(edit('problem.json',data=>{data.descriptor.protocol.commit='d'.repeat(40);return data;}),/problem configuration changed/);
 refused(edit('problem.json',data=>{data.deployment.contract='0x'+'9'.repeat(40);return data;}),/problem configuration changed/);
 refused(edit('problem.json',data=>({...data,githubAccounts:{contract:'0x'+'5'.repeat(40)}})),/account or attribution configuration changed/);
 refused(edit('problem.json',data=>({...data,federation:undefined})),/account or attribution configuration changed/);
 refused(edit('problem.json',data=>{data.trackProblems[trackIds[0]].policyHash='e'.repeat(64);return data;}),/track configuration changed/);
 // A track this release adds has no published activity yet, so its ledger has to be read.
 refused(edit('problem.json',data=>{delete data.trackActivity[trackIds[0]];return data;}),/list of tracks changed/);
 refused(edit('problem.json',data=>{data.trackActivity[trackIds[0]].ledger=deployments['p-vs-np'].ledger;return data;}),/activity for .* is not usable/);
 refused(edit('problem.json',data=>{data.trackActivity[trackIds[0]].count='2';return data;}),/activity for .* is not usable/);
 refused(edit('contribution-archive.json',archive=>{archive.tracks['p-vs-np'].policy='f'.repeat(64);return archive;}),/contribution-archive\.json no longer matches/);
 refused(edit('contribution-archive.json',archive=>({...archive,tracks:{...archive.tracks,'retired-track':archive.tracks['p-vs-np']}})),/contribution-archive\.json no longer matches/);
 refused(edit('ethereum-pq/activity.json',activity=>{delete activity.tracks[initiativeIds[0]];return activity;}),/activity\.json is incomplete/);
 // Each snapshot goes through the same check the capture applies, and the refusal names the file.
 const failing=name=>({validators:{...pass,[name]:()=>{throw Error('deployment or source pin mismatch');}}});
 refused(files=>files,/^ledger-snapshot\.json no longer matches this release: deployment or source pin mismatch$/,failing('ledger'));
 refused(files=>files,/^github-accounts-snapshot\.json no longer matches/,failing('accounts'));
 refused(files=>files,/^federation-snapshot\.json no longer matches/,failing('federation'));
});

test('a push republishes only recent data, and reads the ledgers once the last read is over four hours old',t=>{
 const directory=site(t),at=Date.parse(checkedAt);
 assert.equal(MAX_AGE,4*60*60*1000);
 assert.ok(load(directory,{now:at+MAX_AGE}));
 for(const overrides of [{now:at+MAX_AGE+1},{now:at+24*MAX_AGE},{now:at+1000,maxAge:999}])
  assert.throws(()=>load(directory,overrides),error=>error instanceof PublishedDataUnavailable&&/last ledger read is more than four hours old/.test(error.message));
 assert.throws(()=>load(site(t,edit('ledger-snapshot.json',snapshot=>({...snapshot,completedAt:'not a date'})))),/more than four hours old/);
});

test('the real snapshot checks run by default',t=>{
 assert.throws(()=>load(site(t),{validators:undefined}),error=>error instanceof PublishedDataUnavailable&&/ledger-snapshot\.json no longer matches this release/.test(error.message));
});

const stamp='Fri, 04 Dec 2026 17:20:27 GMT';
const runs=list=>({workflow_runs:list.map(([id,branch='main'])=>({id,head_branch:branch}))});
const job=(started,conclusion='success')=>({jobs:[{steps:[{name:'Build',conclusion:'success',started_at:'2026-12-04T17:05:16Z'},{name:'Publish pnp.fun',conclusion,started_at:started}]}]});
function github(routes){
 const calls=[];
 return {calls,request:async route=>{calls.push(route);const key=Object.keys(routes).find(key=>route.startsWith(key));if(!key)throw Error('GitHub 404');return structuredClone(routes[key]);}};
}
const response=(body,{status=200,modified=stamp}={})=>({status,ok:status>=200&&status<300,headers:new Headers(modified?{'last-modified':modified}:{}),arrayBuffer:async()=>new TextEncoder().encode(body).buffer});
function lastDeploy(t,{pages={},api}={}){
 const destination=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'last-deploy-')),'site');
 t.after(()=>fs.rmSync(path.dirname(destination),{recursive:true,force:true}));
 const requested=[];
 const request=async(url,options)=>{requested.push(url);assert.equal(options.redirect,'error');const name=url.replace('https://pnp.fun/','');return Object.hasOwn(pages,name)?pages[name]:response('{"name":"'+name+'"}');};
 return {destination,requested,options:{destination,request,runId:'900',github:api??github({'/actions/workflows/pages.yml/runs':runs([[900],[899]]),'/actions/runs/899/jobs':job('2026-12-04T17:20:24Z')})}};
}

test('the live files are kept when all of them come from the latest deploy, including realistic per-file Last-Modified skew',async t=>{
 const f=lastDeploy(t,{pages:{'ethereum-pq/progress.json':response('',{status:404})}});
 assert.deepEqual(await fetchLastDeploy(f.options),{kept:true,files:publishedNames().length-1,deployedAt:'2026-12-04T17:20:27.000Z'});
 assert.deepEqual(f.requested,publishedNames().map(name=>'https://pnp.fun/'+name));
 assert.equal(fs.readFileSync(path.join(f.destination,'tracks',trackIds[0],'federation.json'),'utf8'),'{"name":"tracks/'+trackIds[0]+'/federation.json"}');
 assert.equal(fs.existsSync(path.join(f.destination,'ethereum-pq/progress.json')),false);
 assert.deepEqual(f.options.github.calls,['/actions/workflows/pages.yml/runs?branch=main&status=completed&per_page=10','/actions/runs/899/jobs?per_page=30']);
 // GitHub Pages writes files over a few seconds within one deploy; realistic skew inside the deploy window is kept.
 const skewedSha='a'.repeat(40);
 const skewed=lastDeploy(t,{
  pages:{
   'problem.json':response(JSON.stringify({presentation:{commit:skewedSha}}),{modified:'Fri, 04 Dec 2026 17:20:26 GMT'}),
   'ledger-snapshot.json':response('{}',{modified:'Fri, 04 Dec 2026 17:20:29 GMT'}),
   'ethereum-pq/progress.json':response('',{status:404}),
  },
  api:github({'/actions/workflows/pages.yml/runs':{workflow_runs:[{id:900,head_branch:'main'},{id:899,head_branch:'main',head_sha:skewedSha}]},
   '/actions/runs/899/jobs':job('2026-12-04T17:20:24Z')}),
 });
 assert.deepEqual(await fetchLastDeploy(skewed.options),{kept:true,files:publishedNames().length-1,deployedAt:'2026-12-04T17:20:29.000Z'});
});

test('the publish time comes from the newest successful publish step of another run on main',async()=>{
 const api=github({'/actions/workflows/pages.yml/runs':runs([[900],[899],[898,'other'],[897],[896]]),
  '/actions/runs/899/jobs':job('2026-12-04T17:40:00Z','failure'),'/actions/runs/897/jobs':job('2026-12-04T16:57:52Z'),'/actions/runs/896/jobs':job('2026-12-04T16:17:00Z')});
 assert.equal(await lastPublishStarted({github:api,runId:'900'}),Date.parse('2026-12-04T16:57:52Z'));
 assert.equal(api.calls.some(route=>route.includes('/900/')||route.includes('/898/')),false);
 assert.equal(await lastPublishStarted({github:github({'/actions/workflows/pages.yml/runs':runs([[900]])}),runId:'900'}),null);
});

const completedRuns='/actions/workflows/pages.yml/runs?branch=main&status=completed&per_page=10';
const tenRuns=first=>Array.from({length:10},(_,i)=>[first-i]);
function pagedRuns(pages,successes={}){
 const calls=[];
 return {calls,async request(route){
  calls.push(route);
  const index=pages.findIndex((_,i)=>route===completedRuns+(i?'&page='+(i+1):''));
  if(index!==-1)return runs(pages[index]);
  const match=route.match(/^\/actions\/runs\/(\d+)\/jobs\?per_page=30$/);
  assert.ok(match,'Unexpected request '+route);
  return successes[match[1]]??job('2026-12-04T17:20:00Z','failure');
 }};
}

test('a full failed page falls back to the newest successful publish on page two and checks each run once',async t=>{
 const api=pagedRuns([tenRuns(899),tenRuns(890)],{
  889:job('2026-12-04T17:18:00Z'),888:job('2026-12-04T17:20:24Z'),
 });
 const f=lastDeploy(t,{api});
 assert.equal((await fetchLastDeploy(f.options)).kept,true);
 assert.deepEqual(api.calls.filter(route=>route.startsWith(completedRuns)),[completedRuns,completedRuns+'&page=2']);
 assert.equal(api.calls.filter(route=>route==='/actions/runs/890/jobs?per_page=30').length,1);
 // A stale file relative to the newer of those two steps still forces a fresh snapshot.
 const stale=lastDeploy(t,{api,pages:{'problem.json':response('{}',{modified:'Fri, 04 Dec 2026 17:19:00 GMT'})}});
 assert.equal((await fetchLastDeploy(stale.options)).kept,false);
 assert.equal(fs.existsSync(stale.destination),false);
});

test('a successful full page or a short page stops promptly, and three misses exhaust the lookup',async()=>{
 const started='2026-12-04T17:20:24Z';
 const first=pagedRuns([tenRuns(899)],{899:job(started)});
 assert.equal(await lastPublishStarted({github:first,runId:'900'}),Date.parse(started));
 const short=pagedRuns([tenRuns(899),[[889],[888,'other'],[900]]]);
 assert.equal(await lastPublishStarted({github:short,runId:'900'}),null);
 assert.equal(short.calls.length,13);
 const limited=pagedRuns([tenRuns(899),tenRuns(889),tenRuns(879),tenRuns(869)],{869:job(started)});
 assert.equal(await lastPublishStarted({github:limited,runId:'900'}),null);
 assert.deepEqual(limited.calls.filter(route=>route.startsWith(completedRuns)),
  [completedRuns,completedRuns+'&page=2',completedRuns+'&page=3']);
 assert.equal(limited.calls.length,33);
});

test('nothing is kept when the files cannot be shown to come from the latest deploy',async t=>{
 const refused=async(setup,pattern)=>{
  const f=lastDeploy(t,setup),result=await fetchLastDeploy(f.options);
  assert.equal(result.kept,false);assert.match(result.reason,pattern);assert.equal(fs.existsSync(f.destination),false);
 };
 // The CDN caches each file on its own, so one of them can lag a deploy behind the others.
 await refused({pages:{'contribution-archive.json':response('{}',{modified:'Fri, 04 Dec 2026 16:57:54 GMT'})}},/two different deploys/);
 // Every file is consistent, but all of them predate the publish step of the last deploy.
 await refused({api:github({'/actions/workflows/pages.yml/runs':runs([[899]]),'/actions/runs/899/jobs':job('2026-12-04T17:20:28Z')})},/deploy before the last one/);
 // Even within a few minutes of skew, any single file predating the publish step is refused.
 await refused({pages:{'contribution-archive.json':response('{}',{modified:'Fri, 04 Dec 2026 17:19:00 GMT'})}},/deploy before the last one/);
 // problem.json from another commit or malformed JSON is refused.
 await refused({
  pages:{'problem.json':response(JSON.stringify({presentation:{commit:'b'.repeat(40)}}))},
  api:github({'/actions/workflows/pages.yml/runs':{workflow_runs:[{id:899,head_branch:'main',head_sha:'a'.repeat(40)}]},'/actions/runs/899/jobs':job('2026-12-04T17:20:24Z')}),
 },/different commit/);
 await refused({pages:{'problem.json':response('{"cut')}},/not JSON/);
 await refused({pages:{'ledger-snapshot.json':response('',{status:503})}},/ledger-snapshot\.json returned HTTP 503/);
 await refused({pages:{'problem.json':response('{}',{modified:null})}},/no modification time/);
 await refused({pages:Object.fromEntries(publishedNames().map(name=>[name,response('',{status:404})]))},/publishes no data files/);
 await refused({api:github({'/actions/workflows/pages.yml/runs':runs([[900]])})},/no earlier deploy is on record/);
});

test('a failed lookup never fails the deploy, and an existing directory is never mixed into',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'last-deploy-run-'));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 await assert.rejects(run({GITHUB_REPOSITORY:'MuncleUscles/pnp.fun'},[directory]),/must not exist yet/);
 await assert.rejects(run({GITHUB_REPOSITORY:'MuncleUscles/pnp.fun'},[]),/Usage/);
 const log=t.mock.method(console,'log',()=>{});
 const result=await run({GITHUB_REPOSITORY:'not a repository',GITHUB_TOKEN:'secret-token',GITHUB_ACTIONS:'true'},[path.join(directory,'site')]);
 assert.equal(result.kept,false);
 assert.match(log.mock.calls[0].arguments[0],/^::notice::The last deploy’s data was not fetched: /);
 assert.equal(log.mock.calls.some(call=>String(call.arguments[0]).includes('secret-token')),false);
 assert.equal(fs.existsSync(path.join(directory,'site')),false);
});

const points=Object.fromEntries(['total_awarded','total_initial_points','total_impact_points','total_note_points','total_returned_points','total_award_budgets','total_reserved_points'].map(key=>[key,'0']));
test('a newest page that is settled and saved is republished after reading only its list',async()=>{
 const id='yang-mills',summary={count:'3',points};
 const rows=[{id:'a',evidence:{},status:'rejected'},{id:'b',evidence:{},status:'expired'},{id:'c',evidence:{},status:'credited',reservePoints:'0'}];
 const calls=[];
 const list=async(method,args)=>{calls.push(method);assert.equal(method,'list_contributions');assert.deepEqual(args,[0,3]);return {items:['a','b','c'],total:3};};
 assert.deepEqual(await readTrackPage(id,list,summary,undefined,{unchangedPage:rows}),{offset:0,rows});
 assert.deepEqual(calls,['list_contributions']);
 // One record that is new, or still holds a reserve, or lacks evidence, sends the page to the ledger.
 for(const saved of [rows.slice(0,2),[rows[0],rows[1],{...rows[2],reservePoints:'120'}],[rows[0],rows[1],{...rows[2],status:'approved'}],[rows[0],{id:'b',status:'expired'},rows[2]],undefined]){
  const read=[];
  await assert.rejects(readTrackPage(id,async(method,args)=>{read.push([method,args[0]]);if(method==='list_contributions')return {items:['a','b','c'],total:3};throw Error('record read');},
   summary,undefined,{unchangedPage:saved}),/record read/);
  assert.deepEqual(read,[['list_contributions',0],['get','a']]);
 }
 // When previous is supplied alongside an open record, settled rows (rejected, expired, settled credit) are reused.
 const partialReads=[];
 await assert.rejects(readTrackPage(id,async(method,args)=>{partialReads.push([method,args[0]]);if(method==='list_contributions')return {items:['a','b','c'],total:3};throw Error('open read');},
  summary,undefined,{unchangedPage:[rows[0],rows[1],{...rows[2],status:'submitted'}],previous:new Map([[rows[0].id,rows[0]],[rows[1].id,rows[1]]])}),/open read/);
 assert.deepEqual(partialReads,[['list_contributions',0],['get','c']]);
 // The ledger still decides which records are on the page.
 await assert.rejects(readTrackPage(id,async()=>({items:['a','b','c'],total:4}),summary,undefined,{unchangedPage:rows}),/Ledger changed/);
 const feedReads=[];
 const feed=await readTrackFeed(id,async(method,args)=>{feedReads.push(method);
  if(method==='get_config')return {problem:id,repository:'MuncleUscles/'+id,policy:deployments[id].policy,verifier:'0x'+'1'.repeat(40)};
  if(method==='count_contributions')return '3';
  if(method==='get_points')return {...points,problem:id,transferable:false};
  return list(method,args);},{unchangedPage:rows});
 assert.deepEqual(feed.rows,rows);
 assert.deepEqual(feedReads,['get_config','count_contributions','get_points','list_contributions']);
});

test('only a push skips the ledger reads, and the deploy never takes files from another run',()=>{
 const yaml=fs.readFileSync('.github/workflows/pages.yml','utf8');
 assert.match(yaml,/      - name: Read the data of the last deploy\n        if: github\.event_name == 'push'\n        env:\n          GITHUB_TOKEN: \$\{\{ github\.token \}\}\n        run: node github\/fetch-last-deploy\.mjs \.\.\/last-deploy\n        working-directory: renderer\n/);
 assert(yaml.indexOf('fetch-last-deploy.mjs')<yaml.indexOf('build-open-site.mjs'));
 assert.match(yaml,/SITE_DATA: \$\{\{ github\.event_name == 'push' && '--published \.\.\/last-deploy' \|\| '--snapshot' \}\}/);
 assert.match(yaml,/  schedule:\n    - cron: /);
 assert.doesNotMatch(yaml,/download-artifact|gh run download|actions: write/);
 assert.doesNotMatch(fs.readFileSync('github/fetch-last-deploy.mjs','utf8'),/archive_download_url|\/artifacts/);
});
