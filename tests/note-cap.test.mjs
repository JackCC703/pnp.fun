import test from 'node:test';
import assert from 'node:assert/strict';
import {abi} from 'genlayer-js';
import {privateKeyToAccount} from 'viem/accounts';
import {selectRelatedContributions as workerSelect} from '../github/open-worker.mjs';
import {CREDITED_INDEX_SCAN_LIMIT,creditedIndexIds,loadCreditedRecords,findCreditedNote,relatedRecordFromNative,selectRelatedContributions,noteAccountLimitMessage,NOTE_LIMIT_WARNING} from '../src/note-cap.mjs';
import {assertPreflightNoteAllowance,formatPreflightComment} from '../github/open-preflight.mjs';
import {createOpenOperatorClients,formatOpenTrackingComment,prepareOpenPriorContext} from '../github/open-worker.mjs';
import {prepareWalletSubmission} from '../public/open/wallet-submission.mjs';
import tracks from '../public/open/wallet-tracks.json' with {type:'json'};
import {canonical,message,digest} from '../src/security.mjs';

const id=n=>`pr-${n}-${'a'.repeat(12)}-${String(n).padStart(12,'0')}`;
const rec=(n,changes={})=>({id:id(n),status:'credited',github_author_id:2,title:'Unrelated title',claim:'Spectral graph sparsifiers',research_direction:'Expander constructions',...changes});

test('the worker exports the shared deterministic related-contribution selector',()=>{
 assert.equal(workerSelect,selectRelatedContributions);
});

test('related contributions put same-author credited work first, then content overlap, within the 16-ID contract ceiling',()=>{
 const records=[
  rec(1,{github_author_id:7}),                                    // same author, newest
  rec(2,{claim:'Circuit formulas'}),                               // 1 overlapping token
  rec(3,{status:'rejected',github_author_id:7}),                   // not credited
  rec(4,{github_author_id:7}),                                     // same author, but a dependency
  rec(5,{claim:'Monotone circuit lower bounds for formula complexity'}), // 6 overlapping tokens
  rec(6),                                                          // no overlap
  rec(7,{id:'current'}),                                           // the submission itself
  rec(8,{github_author_id:7}),                                     // same author, older
  rec(9,{id:'challenge:0',github_author_id:7}),                    // never a contribution ID
  rec(10,{claim:'Monotone circuit lower bounds'}),                 // 4 overlapping tokens
  rec(11,{claim:'Monotone circuit lower bounds'}),                 // same score, older
 ];
 const selected=selectRelatedContributions({currentId:'current',dependencies:[id(4)],authorId:7,
  title:'Monotone circuit lower bound',claim:'A formula lower bounds argument for monotone circuits',researchDirection:'circuit complexity',records});
 assert.deepEqual(selected,[id(1),id(8),id(5),id(10),id(11),id(2)]);
 // Unknown author: only overlap ranking applies.
 assert.deepEqual(selectRelatedContributions({currentId:'current',authorId:undefined,title:'monotone',records}),[id(5),id(10),id(11)]);
 // Never exceed the contract ceiling or 10 same-author slots, even if asked for more.
 const many=Array.from({length:40},(_,i)=>rec(100+i,{github_author_id:i<20?7:3,claim:'monotone circuit '+i}));
 const capped=selectRelatedContributions({currentId:'x',authorId:7,claim:'monotone circuit',records:many,limit:50});
 assert.equal(capped.length,16);
 assert.equal(new Set(capped).size,16);
 assert.deepEqual(capped.slice(0,10),many.slice(0,10).map(r=>r.id));
 assert.equal(capped.slice(10).filter(value=>many.find(r=>r.id===value).github_author_id===7).length,6);
 assert.deepEqual(selectRelatedContributions({currentId:'x',authorId:7,records:many,limit:3}),many.slice(0,3).map(r=>r.id));
 assert.deepEqual(selectRelatedContributions({records:'not-a-list'}),[]);
});

test('native records are normalised and the note lookup only counts credited notes by the exact account',()=>{
 const map=new Map([['status','credited'],['evidence',new Map([['id',id(1)],['github_author_id','5'],['evidence_kind','research-note'],['claim','c'],['research_direction','d'],['context','{"title":"T"}']])]]);
 const normalised=relatedRecordFromNative(id(1),map);
 assert.deepEqual(normalised,{id:id(1),status:'credited',github_author_id:5,evidence_kind:'research-note',title:'T',claim:'c',research_direction:'d'});
 assert.equal(relatedRecordFromNative(id(2),map),null);
 assert.equal(relatedRecordFromNative(id(1),{status:'approved',evidence:{id:id(1)}}),null);
 assert.equal(findCreditedNote([normalised],5).id,id(1));
 assert.equal(findCreditedNote([normalised],'5').id,id(1));
 assert.equal(findCreditedNote([normalised],6),null);
 assert.equal(findCreditedNote([{...normalised,evidence_kind:'formal'}],5),null);
 assert.equal(findCreditedNote([normalised],undefined),null);
 // Index scan: newest credited entries plus every credited note, de-duplicated.
 const entries=[...Array.from({length:45},(_,i)=>({id:id(i+1),status:'credited',evidenceKind:i===44?'research-note':'formal'})),{id:id(99),status:'rejected',evidenceKind:'research-note'}];
 const ids=creditedIndexIds(entries,{limit:40});
 assert.equal(ids.length,41);
 assert.equal(ids.at(-1),id(45));
 assert(!ids.includes(id(99)));
});

test('ResearchV6 compact records read prior_card claim and formal_statement for cross-author overlap',()=>{
 // ResearchV6.get() omits claim/title/research_direction from evidence and puts claim + formal_statement in prior_card.
 const v6ClaimRecord=new Map([
  ['status','credited'],
  ['evidence',new Map([['id',id(21)],['github_author_id','11'],['evidence_kind','formal']])],
  ['prior_card',new Map([
   ['id',id(21)],
   ['claim','Snappy overlong preamble framing mismatch in devp2p codec'],
   ['formal_statement','theorem : (app EthLib.Snappy.decodeFrame x)'],
  ])],
 ]);
 const v6StmtOnlyRecord={
  status:'credited',
  evidence:{id:id(22),github_author_id:12,evidence_kind:'formal'},
  prior_card:{
   id:id(22),
   claim:'Unrelated prose description',
   formal_statement:'theorem : (forall x, EthLib.Consensus.Gossip.validateSyncCommittee x = true)',
  },
 };
 const v6Unrelated={
  status:'credited',
  evidence:{id:id(23),github_author_id:13,evidence_kind:'formal'},
  prior_card:{
   id:id(23),
   claim:'Keccak sponge capacity bound',
   formal_statement:'theorem : (app Keccak.spongeCapacity n)',
  },
 };
 const r1=relatedRecordFromNative(id(21),v6ClaimRecord);
 const r2=relatedRecordFromNative(id(22),v6StmtOnlyRecord);
 const r3=relatedRecordFromNative(id(23),v6Unrelated);
 assert.deepEqual(r1,{
  id:id(21),status:'credited',github_author_id:11,evidence_kind:'formal',title:'',
  claim:'Snappy overlong preamble framing mismatch in devp2p codec',
  research_direction:'',
  formal_statement:'theorem : (app EthLib.Snappy.decodeFrame x)',
 });
 assert.equal(r2.formal_statement,'theorem : (forall x, EthLib.Consensus.Gossip.validateSyncCommittee x = true)');
 // Matches on prior_card.claim tokens
 assert.deepEqual(
  selectRelatedContributions({currentId:'current',authorId:99,title:'Snappy framing bug',claim:'Overlong preamble in devp2p',records:[r1,r2,r3]}),
  [id(21)],
 );
 // Matches on prior_card.formal_statement tokens even when claim prose has zero overlap
 assert.deepEqual(
  selectRelatedContributions({currentId:'current',authorId:99,title:'Sync committee gossip bug',claim:'validateSyncCommittee accepts malformed message',records:[r1,r2,r3]}),
  [id(22)],
 );
});

test('formal submissions scan only the recent credited window; research notes still scan every older note',()=>{
 assert.equal(CREDITED_INDEX_SCAN_LIMIT,12);
 // Newest-first: 30 credited records, every fifth one an older research note.
 const entries=Array.from({length:30},(_,i)=>({id:id(i+1),status:'credited',evidenceKind:i%5===4?'research-note':'formal'}));
 const recent=entries.slice(0,12).map(e=>e.id);
 const olderNotes=entries.slice(12).filter(e=>e.evidenceKind==='research-note').map(e=>e.id);
 assert.deepEqual(olderNotes,[id(15),id(20),id(25),id(30)]);
 const formal=creditedIndexIds(entries,{evidenceKind:'formal'});
 assert.deepEqual(formal,recent);
 assert(formal.length<=CREDITED_INDEX_SCAN_LIMIT);
 for(const note of olderNotes)assert(!formal.includes(note));
 const note=creditedIndexIds(entries,{evidenceKind:'research-note'});
 assert.deepEqual(note,[...recent,...olderNotes]);
 // An unspecified kind keeps the conservative behaviour (all notes scanned).
 assert.deepEqual(creditedIndexIds(entries),note);
 assert.deepEqual(creditedIndexIds(entries,{evidenceKind:'research-note',limit:0}),entries.filter(e=>e.evidenceKind==='research-note').map(e=>e.id));
});

const deployment={repository:'Owner/problem',chainId:61999,contract:'0x'+'9'.repeat(40),predecessor:{address:'0x'+'8'.repeat(40)}};
const entry=(n,changes={})=>({id:id(n),status:'credited',evidenceKind:'research-note',repository:deployment.repository,chainId:deployment.chainId,contract:deployment.contract,...changes});
const unknown=()=>Object.assign(Error('unknown contribution'),{data:{receipt:{execution_result:'ERROR',result:'AXVua25vd24gY29udHJpYnV0aW9u'}}});

test('hosted preflight fails a second research note before any signature or Studio gas',async()=>{
 const problem={deployment};
 const native={[id(1)]:{status:'credited',evidence:{id:id(1),github_author_id:12,evidence_kind:'research-note'}},
  [id(2)]:{status:'credited',evidence:{id:id(2),github_author_id:34,evidence_kind:'research-note'}}};
 const readRecord=async key=>{if(!native[key])throw unknown();return native[key];};
 const readIndex=async()=>({data:{entries:[entry(1),entry(2,{contract:deployment.predecessor.address}),entry(3),entry(4,{contract:'0x'+'1'.repeat(40)})]}});
 await assert.rejects(assertPreflightNoteAllowance({problem,authorId:12,readRecord,readIndex}),new RegExp(`already credited in ${id(1)}`));
 // Inherited predecessor notes are confirmed through the current contract and count too.
 await assert.rejects(assertPreflightNoteAllowance({problem,authorId:34,readRecord,readIndex}),new RegExp(id(2)));
 await assertPreflightNoteAllowance({problem,authorId:56,readRecord,readIndex});
 await assertPreflightNoteAllowance({problem,authorId:12,readRecord,readIndex:async()=>null});
 // Non-absence read failures are not silently ignored.
 await assert.rejects(assertPreflightNoteAllowance({problem,authorId:56,readIndex,readRecord:async()=>{throw Error('rpc down');}}),/rpc down/);
 const pr={number:4,head:{sha:'a'.repeat(40)},base:{repo:{full_name:deployment.repository}}};
 assert(formatPreflightComment({pr,recordPath:'research/submissions/x.json',status:'note-pass'}).includes(NOTE_LIMIT_WARNING));
 assert(!formatPreflightComment({pr,recordPath:'research/submissions/x.json',status:'pass',elapsedSeconds:1,formalStatementBytes:1,estimatedEvidenceBytes:1}).includes(NOTE_LIMIT_WARNING));
});

test('the tracker explains the research-note limit instead of reporting a proof failure',()=>{
 const problem={deployment:{repository:'Owner/problem',branch:'research'}};
 const candidate={claim:{pr:4,head:'a'.repeat(40),wallet:'0x'+'1'.repeat(40)},commentId:9};
 const body=formatOpenTrackingComment({problem,candidate,report:{id:'x',status:'invalid',invalidBeforeRegistration:true,transactions:{},error:noteAccountLimitMessage(id(1))}});
 assert.match(body,/Research-note limit reached/);
 assert.match(body,/Stopped \(research-note limit\)/);
 assert.doesNotMatch(body,/proof or bundle check failed/);
});

const wallet=privateKeyToAccount('0x'+'31'.repeat(32));
test('the wallet page blocks a second research note before wallet signing',async()=>{
 const track='p-vs-np',binding=tracks[track],repository='MuncleUscles/'+track,commentId=232,when=new Date().toISOString(),pr=17;
 const claim={version:4,chainId:61999,repository,problem:track,contract:binding.ledger,policy:binding.policy,domain:binding.origin ?? 'https://muncleuscles.github.io',
  submission_path:'research/submissions/note.json',submission_hash:'a'.repeat(64),nonce:'1'.repeat(32),pr,branch:'research',head:'a'.repeat(40),base:'b'.repeat(40),wallet:wallet.address,expires:Date.parse(when)+60000,protocol_commit:'1'.repeat(40)};
 const signature=await wallet.signMessage({message:message(claim)});
 const comment={id:commentId,user:{id:9},created_at:when,updated_at:when,issue_url:'https://api.github.com/repos/'+repository+'/issues/17',
  body:'Open-Mathematics-Claim: '+digest(claim)+'\n```json\n'+canonical({claim,signature})+'\n```'};
 const pull={user:{id:9},head:{sha:claim.head},base:{ref:'research',sha:claim.base,repo:{full_name:repository}},state:'open',merged:false};
 let kind='research-note',noteAuthor=9;
 const reads=[];
 const readGitHub=async path=>{
  reads.push(path);
  if(path.includes('issues'))return comment;
  if(path.includes('pulls'))return pull;
  if(path.includes(claim.submission_path))return {evidence:{kind,artifact_path:kind==='research-note'?'research/notes/x.md':'research/artifacts/x.json'}};
  if(path.includes('index.json?ref=evidence'))return {entries:[{id:id(1),status:'credited',evidenceKind:'research-note',contract:binding.ledger},{id:id(2),status:'credited',evidenceKind:'formal',contract:binding.ledger}]};
  return {repository,protocol:{commit:claim.protocol_commit}};
 };
 const client={readContract:async({address,functionName,args})=>{
  if(address===binding.ledger){assert.equal(functionName,'get');assert.deepEqual(args,[id(1)]);
   return {status:'credited',evidence:{id:id(1),github_author_id:noteAuthor,evidence_kind:'research-note'}};}
  if(functionName==='get_config')return {version:'wallet-intake-v1',ledger:binding.ledger,policy:binding.policy,repository,problem:track};
  return false;
 }};
 const url='https://github.com/'+repository+'/pull/17#issuecomment-232';
 await assert.rejects(prepareWalletSubmission(url,'',{readGitHub,client}),new RegExp(`at most 1 credited non-formal research note per track \\(already credited in ${id(1)}\\)`));
 assert(reads.some(path=>path===track+'/contents/'+claim.submission_path+'?ref='+claim.head));
 noteAuthor=10;
 assert.equal((await prepareWalletSubmission(url,'',{readGitHub,client})).method,'submit');
 noteAuthor=9;kind='lemma';
 assert.equal((await prepareWalletSubmission(url,'',{readGitHub,client})).method,'submit');
});

const delay=(ms,value)=>new Promise(resolve=>setTimeout(()=>resolve(value),ms));
const native=(n,status='credited')=>({status,evidence:{id:id(n),github_author_id:2,claim:'C',research_direction:'D'}});

test('credited records are read together but returned in id order, skipping ignorable errors',async()=>{
 const ids=[id(1),id(2),id(3),id(4)];
 const started=[];
 let resolvedFirst=false;
 const unknown=Object.assign(Error('unknown'),{unknown:true});
 const records=await loadCreditedRecords({ids,skipError:e=>e.unknown,readRecord:async got=>{
  started.push(got);
  if(got===ids[0]){await delay(30);resolvedFirst=true;return native(1);}
  if(got===ids[1]){assert.equal(resolvedFirst,false,'second read starts before the first finishes');throw unknown;}
  return got===ids[2]?native(3):native(4,'submitted');
 }});
 assert.deepEqual(started,ids);
 assert.deepEqual(records.map(r=>r.id),[id(1),id(3)]); // id 4 is not credited: filtered as before
});

test('credited records keep id order when later reads finish first',async()=>{
 const ids=[id(1),id(2),id(3)];
 const records=await loadCreditedRecords({ids,readRecord:got=>delay((4-ids.indexOf(got)-1)*15,native(ids.indexOf(got)+1))});
 assert.deepEqual(records.map(r=>r.id),ids);
});

test('credited records throw the earliest failing id error and leave no unhandled rejection',async()=>{
 const unhandled=[];
 const onUnhandled=reason=>unhandled.push(reason);
 process.on('unhandledRejection',onUnhandled);
 try{
  const ids=[id(1),id(2),id(3),id(4)];
  const early=Error('early'),late=Error('late'),skipped=Object.assign(Error('skip'),{skip:true});
  await assert.rejects(loadCreditedRecords({ids,skipError:e=>e.skip,readRecord:async got=>{
   if(got===ids[0])return native(1);
   if(got===ids[1]){await delay(40);throw early;}
   if(got===ids[2]){await delay(5);throw late;}
   throw skipped;
  }}),e=>e===early);
  await delay(80);await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(unhandled,[]);
 }finally{process.off('unhandledRejection',onUnhandled);}
});

test('credited records: a synchronous throw from the reader counts as that id failing, in id order',async()=>{
 await assert.rejects(loadCreditedRecords({ids:[id(1),id(2)],readRecord:got=>{if(got===id(2))throw Error('sync');return Promise.reject(Error('first'));}}),e=>e.message==='first');
});

test('loadCreditedRecords keeps at most six reads in flight', async()=>{
 const {CREDITED_READ_CONCURRENCY}=await import('../src/note-cap.mjs');
 assert.equal(CREDITED_READ_CONCURRENCY,6);
 let inFlight=0,peak=0;
 const ids=Array.from({length:40},(_,i)=>`id-${i}`);
 const seen=[];
 await loadCreditedRecords({ids,readRecord:async id=>{
  inFlight++;peak=Math.max(peak,inFlight);seen.push(id);
  await new Promise(resolve=>setTimeout(resolve,1));
  inFlight--;
  throw Object.assign(Error('unknown'),{skip:true});
 },skipError:error=>error.skip===true});
 assert.equal(peak,6);
 assert.equal(seen.length,40);
});

test('a fatal third read stops the pool before any more ids are issued',async()=>{
 const ids=Array.from({length:30},(_,i)=>id(i+1));
 const issued=[],gates=[];
 const fatal=Error('third id failed'),earlier=Error('second id failed later');
 const result=loadCreditedRecords({ids,readRecord:got=>{
  issued.push(got);
  const gate=Promise.withResolvers();gates.push(gate);return gate.promise;
 }});
 assert.deepEqual(issued,ids.slice(0,6));
 gates[2].reject(fatal);
 await Promise.resolve();
 // Any unexpected reads must also settle, so the assertion detects an overrun.
 gates[1].reject(earlier);
 for(let i=0;i<ids.length;i++){
  gates[i]?.resolve(null);
  await Promise.resolve();
 }
 await assert.rejects(result,error=>error===earlier);
 assert.deepEqual(issued,ids.slice(0,6));
});

test('six concurrent prior-record reads share two slots and the anonymous Studio pacer',async t=>{
 const key='0x'+'12'.repeat(32),signer=privateKeyToAccount(key).address;
 const deployment={contract:'0x'+'a'.repeat(40),verifier:signer,executor:signer,chainId:61999,repository:'test/problem'};
 const {native}=createOpenOperatorClients(deployment,{VERIFIER_SIGNING_KEY:key,EXECUTOR_SIGNING_KEY:key});
 t.mock.timers.enable({apis:['Date','setTimeout'],now:0});
 const starts=[],requests=[];
 t.mock.method(globalThis,'fetch',async(_url,{body})=>{
  const req=JSON.parse(body);
  assert.equal(req.method,'gen_call');
  starts.push(Date.now());
  const gate=Promise.withResolvers();requests.push(gate);
  await gate.promise;
  return new Response(JSON.stringify({jsonrpc:'2.0',id:req.id,result:'0x'+Buffer.from(abi.calldata.encode({status:'submitted'})).toString('hex')}));
 });
 const entries=Array.from({length:6},(_,i)=>({...deployment,id:id(i+1),status:'credited'}));
 const result=prepareOpenPriorContext({attestation:{evidence:{evidence_kind:'formal'}},candidate:{id:'next'},
  deployment,entries,native});
 for(let i=0;i<6;i++){
  if(i)t.mock.timers.tick(3000);
  await new Promise(resolve=>setImmediate(resolve));
  if(i>=2){
   assert.equal(starts.length,i);
   requests[i-2].resolve();
   await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(starts.length,i+1);
 }
 assert.deepEqual(starts,[0,3000,6000,9000,12000,15000]);
 for(const gate of requests)gate.resolve();
 assert.deepEqual(await result,[]);
});
