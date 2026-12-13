import test from 'node:test';
import assert from 'node:assert/strict';
import {privateKeyToAccount} from 'viem/accounts';
import {GitHub} from '../src/github.mjs';
import {digest,message} from '../src/security.mjs';
import {gitBlobSha} from '../github/evidence-file.mjs';
import {sendResearchRequest} from '../scripts/research-request.mjs';

const account=privateKeyToAccount('0x'+'29'.repeat(32));
const AUTHOR=17,PR=38,COMMENT=341,CREATED='2026-12-01T00:00:00Z';
const BASE='9'.repeat(40),HEAD='8'.repeat(40),PIN='7'.repeat(40),POLICY='6'.repeat(64);
const LEDGER='0x'+'4'.repeat(40),INTAKE='0x'+'3'.repeat(40),HASH='0x'+'2'.repeat(64),PRIOR='0x'+'1'.repeat(64);
const WAKE=`Open-Mathematics-Process: ${COMMENT}`;

async function fixture(t,{
 track='verified-ethereum',age=80_000,alreadyFinalized=false,duplicate=false,head=HEAD,edit=false,
 actorId=AUTHOR,signerAddress=account.address,receiptWallet=account.address,finalizedIntake=true,
 wakeRejected=false,saved=false,cached=false,
}={}){
 const repository='MuncleUscles/'+track,origin='https://pnp.fun';
 const deployment={protocolVersion:6,problem:track,repository,branch:'research',chainId:61999,contract:LEDGER,origin};
 const problem={deployment,policyHash:POLICY,descriptor:{protocol:{commit:PIN}}};
 const claim={version:4,domain:origin,chainId:61999,problem:track,repository,pr:PR,head:HEAD,base:BASE,
  branch:'research',contract:LEDGER,policy:POLICY,submission_path:'research/submissions/example.json',
  submission_hash:'5'.repeat(64),wallet:account.address,nonce:'4'.repeat(32),expires:Date.parse(CREATED)+300_000,protocol_commit:PIN};
 const envelope={claim,signature:await account.signMessage({message:message(claim)})};
 const claimDigest=digest(claim),id=`pr-${PR}-${HEAD.slice(0,12)}-${claimDigest.slice(0,12)}`;
 const site=`https://api.github.com/repos/${repository}`;
 const comment={id:COMMENT,user:{id:AUTHOR},created_at:CREATED,updated_at:CREATED,issue_url:`${site}/issues/${PR}`,
  body:[`Open-Mathematics-Claim: ${claimDigest}`,'```json',JSON.stringify(envelope),'```'].join('\n')};
 const report={id,commentId:COMMENT,commentCreatedAt:CREATED,contract:LEDGER,chainId:61999,repository,pr:PR,
  head:HEAD,base:BASE,claim:envelope,transactions:{'adjudicate-r0':{hash:PRIOR}}};
 const reportPath=`reports/${id}.json`,reportBytes=Buffer.from(JSON.stringify(report));
 const reportMetadata={path:reportPath,sha:gitBlobSha(reportBytes),type:'file',size:reportBytes.length,
  encoding:'base64',content:reportBytes.toString('base64')};
 const events=[],posts=[];
 let confirmed=alreadyFinalized,completedThisCall=false,retrying=false;
 const github=new GitHub({repository,token:'fixture-token',fetcher:async(url,{method,body}={})=>{
  const route=String(url).replace(site,'');
  const response=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
  if(route===`/issues/comments/${COMMENT}`)
   return response({...comment,...(completedThisCall&&edit?{updated_at:'2026-12-01T00:00:01Z'}:{})});
  if(route===`/pulls/${PR}`)
   return response({number:PR,state:'open',merged:false,user:{id:AUTHOR},head:{sha:completedThisCall?head:HEAD},
    base:{ref:'research',sha:BASE,repo:{full_name:repository}}});
  if(route==='/git/ref/heads/research')return response({object:{type:'commit',sha:BASE}});
  if(route==='https://api.github.com/user'){events.push('actor');return response({id:actorId});}
  if(route===`/contents/${reportPath}?ref=evidence`)
   return saved||retrying?response(reportMetadata):response({},404);
  if(route===`/actions/artifacts?name=open-preverify-${id}&per_page=5`)
   return response({artifacts:cached?[{id:1,name:`open-preverify-${id}`,expired:false,size_in_bytes:100}]:[]});
  if(route===`/issues/${PR}/comments?per_page=100&page=1`)
   return response(duplicate?Array.from({length:100},()=>({body:WAKE,user:{id:98}})):[]);
  if(route===`/issues/${PR}/comments?per_page=100&page=2`)return response([{body:WAKE,user:{id:AUTHOR}}]);
  if(route===`/issues/${PR}/comments`&&method==='POST'){
   events.push('wake');posts.push(JSON.parse(body).body);
   return wakeRejected?response({},403):response({id:501},201);
  }
  assert.fail('Unexpected mocked route '+route);
 }});
 const log=t.mock.method(console,'log',()=>{});
 const errors=t.mock.method(console,'error',()=>{});
 const dependencies={
  makeGitHub:()=>github,
  makeClient:()=>({readContract:async()=>({status:'submitted',round:0,adjudication_started_round:0,adjudication_finished_round:-1})}),
  makeIntake:()=>({contract:INTAKE,has:async()=>confirmed,canRetry:async()=>true}),
  loadSigner:()=>({address:signerAddress}),
  makeSigner:()=>({getChainId:async()=>61999,writeContract:async request=>{
   assert.equal(request.address,INTAKE);
   events.push('broadcast');return HASH;
  }}),
  confirm:async(_client,hash,request)=>{
   assert.equal(hash,HASH);
   assert.deepEqual(request.args,[claimDigest,PR,COMMENT,...(retrying?[PRIOR]:[])]);
   events.push('finalized');completedThisCall=true;confirmed=finalizedIntake;
   return {from_address:receiptWallet};
  },
  now:()=>Date.parse(CREATED)+(completedThisCall?age:0),
 };
 return {events,posts,errors,run:async (flags=['--wake-if-late','--send'],command='submit')=>{
  retrying=command==='retry';
  await sendResearchRequest([command,String(COMMENT),...(retrying?[PRIOR]:[]),...flags],{problem,signerRoots:[]},dependencies);
  return JSON.parse(log.mock.calls.at(-1).arguments[0]);
 }};
}

test('a fresh opted-in request wakes at 80 seconds after finality, once',async t=>{
 const f=await fixture(t);
 const result=await f.run();
 assert.deepEqual(f.events,['broadcast','finalized','actor','wake']);
 assert.deepEqual(f.posts,[WAKE]);
 assert.equal(result.status,'finalized');
 assert.equal(result.wakeCommentId,501);
 assert.equal(result.optionalWakeComment,WAKE);
 assert.equal((await f.run()).status,'already finalized');
 assert.deepEqual(f.events,['broadcast','finalized','actor','wake']);
});

for(const [name,settings,flags,command] of [
 ['under 80 seconds',{age:79_999}],
 ['already finalized',{alreadyFinalized:true}],
 ['unrelated track',{track:'p-vs-np'}],
 ['default send',{},['--send']],
 ['dry run',{},['--wake-if-late']],
 ['retry',{},['--send'],'retry'],
 ['duplicate author wake on a second page',{duplicate:true}],
 ['different GitHub account',{actorId:98}],
 ['changed PR head',{head:'d'.repeat(40)}],
 ['edited signed comment',{edit:true}],
 ['saved evidence',{saved:true}],
 ['cached verification',{cached:true}],
])test(`does not wake for ${name}`,async t=>{
 const f=await fixture(t,settings);
 await f.run(flags,command);
 assert.deepEqual(f.posts,[]);
 assert.equal(f.events.includes('wake'),false);
 if(['dry run','already finalized'].includes(name))assert.deepEqual(f.events,[]);
 if(['under 80 seconds','unrelated track','default send','retry'].includes(name))
  assert.deepEqual(f.events,['broadcast','finalized']);
});

test('a mismatched local wallet, receipt wallet, or finalized request cannot wake',async t=>{
 for(const [settings,error] of [
  [{signerAddress:LEDGER},/transaction sender must be the wallet/],
  [{receiptWallet:LEDGER},/Finalized sender or intake state mismatch/],
  [{finalizedIntake:false},/Finalized sender or intake state mismatch/],
 ])await t.test(error.source,async t=>{
  const f=await fixture(t,settings);
  await assert.rejects(f.run(),error);
  assert.ok(!f.events.includes('actor'));
  assert.deepEqual(f.posts,[]);
 });
});

test('a rejected wake still reports finalized and never retries the transaction or comment',async t=>{
 const f=await fixture(t,{wakeRejected:true});
 const result=await f.run();
 assert.equal(result.status,'finalized');
 assert.equal(result.optionalWakeComment,WAKE);
 assert.equal(result.wakeCommentId,undefined);
 assert.match(f.errors.mock.calls.at(-1).arguments[0],/Studio request is finalized/);
 assert.equal((await f.run()).status,'already finalized');
 assert.deepEqual(f.events,['broadcast','finalized','actor','wake']);
});
