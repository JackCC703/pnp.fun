import test from 'node:test';
import assert from 'node:assert/strict';
import {capConfig} from '../src/intake-cap.mjs';
import {addsResearchRecord} from '../github/intake-submission.mjs';
import {evaluateOpenPrCap,isResearchSubmissionPr} from '../github/open-intake-cap.mjs';
import {classifyQueuePrsForCap,listOpenPullRequests} from '../github/open-select.mjs';
import {fetchOpenPrsForBacklog,executeBacklogCloses} from '../scripts/intake-cap-backlog.mjs';

const repository='MuncleUscles/pq-ratchets';
const problem={descriptor:{repository,branch:'research'},deployment:null};
const config=capConfig({OPEN_INTAKE_CAP:'enforce',OPEN_INTAKE_UNCREDITED_POOL:'1'});
const log={log(){},warn(){}};
const record='research/submissions/example.json';
function row(number,path,changeType='ADDED',id=7){
 return {number,databaseId:number,author:{databaseId:id,login:'MuncleUscles'},createdAt:new Date(1e12+1000*number).toISOString(),
  headRefOid:number.toString(16).padStart(40,'0'),state:'OPEN',baseRefName:'research',isDraft:false,
  comments:{nodes:[],pageInfo:{hasNextPage:false}},files:{nodes:[{path,changeType}],pageInfo:{hasNextPage:false}}};
}
const maintenance=row(15,'README.md','MODIFIED');
const first=row(16,record);
const second=row(17,'research/submissions/next.json');
const asEvent=r=>({number:r.number,state:'open',head:{sha:r.headRefOid},base:{ref:r.baseRefName},
 created_at:r.createdAt,user:{id:r.author.databaseId,login:r.author.login}});
function fixture(nodes,live=nodes.at(-1)){
 const writes=[];
 const github={token:true,repository,graphql:async query=>({
  repository:{pullRequests:{nodes:nodes.map(n=>/changeType/.test(query)?n:{...n,files:null}),pageInfo:{hasNextPage:false}}}
 }),async request(path,opts={}){
  if(opts.method&&opts.method!=='GET'){writes.push(opts.method);return {};}
  if(path.includes('/files?'))return live.files.nodes.map(f=>({filename:f.path,status:f.changeType.toLowerCase()}));
  if(path.includes('/comments?'))return [];
  if(path==='/pulls/'+live.number)return asEvent(live);
  throw Error('Unexpected request '+path);
 }};
 return {github,writes};
}
async function evaluate(nodes,event,live=event){
 const {github,writes}=fixture(nodes,live);
 const result=await evaluateOpenPrCap({github,problem,pr:asEvent(event),config,readIndex:async()=>[],log});
 return {result,writes};
}
test('docs and baseline updates on research consume no account or shared pool slot',async()=>{
 for(const id of [7,8]){
  const pr=row(16,record,'ADDED',id);
  const {result,writes}=await evaluate([maintenance,pr],pr);
  assert.deepEqual(writes,[]);
  assert.equal(result.decision.accountInFlight,1);
  assert.equal(result.decision.overCapAtOpen,false);
 }
});
test('worker skips maintenance before classifying signed or unsigned work',async t=>{
 const old=process.env.OPEN_INTAKE_CAP;
 process.env.OPEN_INTAKE_CAP='enforce';
 t.after(()=>{if(old===undefined)delete process.env.OPEN_INTAKE_CAP;else process.env.OPEN_INTAKE_CAP=old;});
 const {github}=fixture([maintenance,first,second]);
 const prs=await listOpenPullRequests(github,'research');
 const {classification}=await classifyQueuePrsForCap({prs,problem,indexEntries:[],config});
 assert.equal(classification.byPrNumber.has(15),false);
 assert.equal(classification.byPrNumber.get(16).overCapAtOpen,false);
 assert.equal(classification.byPrNumber.get(17).overCapAtOpen,true);
});
test('only new records qualify in both GitHub APIs',async()=>{
 for(const status of ['MODIFIED','REMOVED','RENAMED','ADDED']){
  const {github}=fixture([row(16,record,status)]);
  assert.equal(await isResearchSubmissionPr(github,16),status==='ADDED');
  const {prs}=await fetchOpenPrsForBacklog(github);
  assert.equal(prs[0].isSubmission,status==='ADDED');
 }
});
test('a late opening event can never promote a maintenance PR to a submission',async()=>{
 const {result,writes}=await evaluate([first],row(17,record,'MODIFIED'));
 assert.deepEqual(writes,[]);
 assert.equal(result.action,'skip-non-submission');
});
test('changed head, changed target, incomplete file list or missing metadata produces no write',async()=>{
 for(const live of [{...second,headRefOid:'c'.repeat(40)},{...second,baseRefName:'main'}])
  assert.deepEqual((await evaluate([first,second],second,live)).writes,[]);
 for(const files of [null,{...second.files,pageInfo:{hasNextPage:true}}]){
  const event={...second,files};
  assert.deepEqual((await evaluate([first,event],event,second)).writes,[]);
 }
});
test('the same owner still hits the real cap with a second submission',async()=>{
 const {result,writes}=await evaluate([first,second],second);
 assert.equal(result.action,'closed');
 assert.deepEqual(writes,['POST','PATCH']);
});
test('no backlog writes for a PR that now targets main',async()=>{
 const {github,writes}=fixture([second],{...second,baseRefName:'main'});
 const {prs}=await fetchOpenPrsForBacklog(github);
 assert.equal(prs[0].isSubmission,true);
 const outcome=await executeBacklogCloses({github,repo:repository,wouldClose:[{tier:3,pr:prs[0]}],config});
 assert.deepEqual(outcome.errors,[]);
 assert.deepEqual(writes,[]);
});
test('a base change after the comment blocks the close',async()=>{
 const {github,writes}=fixture([first,second]);
 const request=github.request;
 github.request=async(path,opts)=>{
  if(writes.length&&path==='/pulls/17'&&!opts)return asEvent({...second,baseRefName:'main'});
  return request(path,opts);
 };
 const outcome=await evaluateOpenPrCap({github,problem,pr:asEvent(second),config,readIndex:async()=>[],log});
 assert.equal(outcome.action,'skip-stale');
 assert.deepEqual(writes,['POST']);
});
test('MUST-FIX #9: dummy files cannot bypass submission classification up to 20 GraphQL / <100 REST files',async()=>{
 const fiveFiles={
  ...second,
  files:{
   pageInfo:{hasNextPage:false},
   nodes:[
    {path:record,changeType:'ADDED'},
    {path:'dummy1.txt',changeType:'ADDED'},
    {path:'dummy2.txt',changeType:'ADDED'},
    {path:'dummy3.txt',changeType:'ADDED'},
    {path:'dummy4.txt',changeType:'ADDED'},
   ],
  },
 };
 const {github}=fixture([fiveFiles]);
 assert.equal(await isResearchSubmissionPr(github,fiveFiles.number),true);
 const {prs}=await fetchOpenPrsForBacklog(github);
 assert.equal(prs[0].isSubmission,true);

 const complete21={
  ...second,
  files:{
   pageInfo:{hasNextPage:false},
   nodes:[
    {path:record,changeType:'ADDED'},
    ...Array.from({length:20},(_,i)=>({path:`dummy-${i}.txt`,changeType:'ADDED'})),
   ],
  },
 };
 const {github:ghComplete21}=fixture([complete21]);
 const {prs:complete21Prs}=await fetchOpenPrsForBacklog(ghComplete21);
 assert.equal(complete21Prs[0].isSubmission,true,'complete file page with added record returns true');
 assert.equal(await isResearchSubmissionPr(ghComplete21,complete21.number),true,'REST allows up to 99 files');

 // B2 + C11: incomplete file page (hasNextPage: true) returns null (unknown), never false!
 const truncated={
  ...second,
  files:{
   pageInfo:{hasNextPage:true},
   nodes:Array.from({length:20},(_,i)=>({path:`dummy-${i}.txt`,changeType:'ADDED'})),
  },
 };
 assert.equal(addsResearchRecord(truncated.files),null,'incomplete GraphQL page returns null');
 assert.equal(addsResearchRecord(null),null,'missing files object returns null');
 assert.equal(addsResearchRecord({pageInfo:{hasNextPage:false},nodes:[{path:'README.md',changeType:'MODIFIED'}]}),false,'complete non-submission returns false');
 const {github:ghTruncated}=fixture([truncated]);
 const {prs:truncatedPrs}=await fetchOpenPrsForBacklog(ghTruncated);
 assert.equal(truncatedPrs[0].isSubmission,null,'backlog listing preserves null for incomplete file pages');
 // classifyQueuePrsForCap does NOT drop isSubmission === null from cap enforcement.
 const {classification:truncClass}=await classifyQueuePrsForCap({
  prs:[{...asEvent(truncated),isSubmission:null}],
  problem,indexEntries:[],config,
 });
 assert.equal(truncClass.byPrNumber.has(truncated.number),true,'isSubmission === null is NOT skipped from cap classification');
});
