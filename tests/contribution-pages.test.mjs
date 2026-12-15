import test from 'node:test';
import assert from 'node:assert/strict';
import {archiveRows,contributionPage,withContributionHistory} from '../public/open/contribution-pages.mjs';
import {activityMarkup,collectInitiativeActivity,initiativeIds,initiativeTotals} from '../public/open/initiative-activity.mjs';
import {collectContributionArchive} from '../scripts/contribution-archive.mjs';
import {withStudioBatchPacing} from '../github/batch-studio-client.mjs';
import {readTrackPage} from '../public/open/problem-directory.mjs';
import deployments from '../public/open/wallet-tracks.json' with {type:'json'};

test('contribution pages partition filtered records and clamp either boundary',()=>{
  const rows = Array.from({length:27},(_,i)=>i);
  assert.deepEqual([1,2,3].flatMap(n=>contributionPage(rows,n).items),rows);
  assert.deepEqual(contributionPage(rows.filter(i=>i%2),3).items,[21,23,25]);
  assert.equal(contributionPage(rows,0).number,1);
  assert.equal(contributionPage([],3).pages,0);
});

const id = 'yang-mills', checkedAt = '2026-12-03T08:00:00Z';
const saved = rows => ({version:1,tracks:{[id]:{...deployments[id],checkedAt,rows}}});

test('older results are scoped to their ledger and the live version wins on overlap',()=>{
  const old = [{id:'a',status:'approved'},{id:'b',status:'approved'}];
  const activity = new Map([[id,{count:'2',rows:[{id:'b',status:'credited'}]}]]);
  assert.deepEqual(withContributionHistory(activity,saved(old)).get(id).rows,[old[0],{id:'b',status:'credited'}]);
  const wrong = saved(old);
  wrong.tracks[id].ledger = deployments['p-vs-np'].ledger;
  assert.deepEqual(archiveRows(wrong,id),[]);
  assert.equal(withContributionHistory(activity,saved([...old,{id:'c'}])).get(id),activity.get(id));
});

test('a warm archive checks native page membership and retains dated history on interruption',async()=>{
  const summary={count:'2',offset:1,points:Object.fromEntries(['total_awarded','total_initial_points','total_impact_points','total_note_points','total_returned_points','total_award_budgets','total_reserved_points'].map(key=>[key,'0']))};
  const row={id:'a',evidence:{},status:'rejected'};
  const previous=saved([row]);
  const read=async(method,args)=>{assert.equal(method,'list_contributions');assert.deepEqual(args,[0,1]);return {items:['a'],total:2};};
  const archive=await collectContributionArchive({[id]:summary},{},{[id]:read},previous);
  assert.deepEqual(archiveRows(archive,id),[row]);
  const waits=[],wait=async ms=>{waits.push(ms);};
  let offline=0;
  const fallback=await collectContributionArchive({[id]:summary},{},{[id]:async()=>{offline++;throw Error('offline');}},previous,{wait});
  assert.deepEqual(fallback.tracks[id],previous.tracks[id]);
  // The read was tried three times, further apart each time, before the older history was kept.
  assert.equal(offline,3);
  assert.deepEqual(waits,[3000,6000]);
  // One failed read does not cost the track its fresh history.
  let calls=0;
  const flaky=async(method,args)=>{if(++calls===1)throw Error('An unknown RPC error occurred.');return read(method,args);};
  const recovered=await collectContributionArchive({[id]:summary},{},{[id]:flaky},previous,{wait});
  assert.deepEqual(archiveRows(recovered,id),[row]);
  assert.notEqual(recovered.tracks[id].checkedAt,checkedAt);
  await assert.rejects(readTrackPage(id,async()=>({items:['a'],total:3}),summary,1),/Ledger changed/);
  // The ledger gained a record after the newest page was read: the history below it is unchanged
  // and is still saved, so the published history meets the published newest page.
  const grownRead=async(method,args)=>{assert.equal(method,'list_contributions');assert.deepEqual(args,[0,1]);return {items:['a'],total:3};};
  const grown=await collectContributionArchive({[id]:summary},{},{[id]:grownRead},previous,{wait});
  assert.deepEqual(archiveRows(grown,id),[row]);
  assert.notEqual(grown.tracks[id].checkedAt,checkedAt);
  // A ledger with fewer records than the newest page counted is another ledger.
  const shrunk=await collectContributionArchive({[id]:summary},{},{[id]:async()=>({items:['a'],total:1})},previous,{wait});
  assert.deepEqual(shrunk.tracks[id],previous.tracks[id]);
  await assert.rejects(readTrackPage(id,async()=>({items:['a'],total:1}),summary,1,{grown:true}),/Ledger changed/);
});

test('contribution archive does not retry Studio -32029 rate limits and avoids 3x3 retry multiplication',async()=>{
 const summary={count:'2',offset:1,points:Object.fromEntries(['total_awarded','total_initial_points','total_impact_points','total_note_points','total_returned_points','total_award_budgets','total_reserved_points'].map(key=>[key,'0']))};
 const row={id:'a',evidence:{},status:'rejected'},previous=saved([row]);
 const dailyError=Object.assign(Error('Rate limit exceeded: 100000 requests per day'),{code:-32029,data:{window:'day',limit:100000,current:100000}});
 const waits=[],wait=async ms=>{waits.push(ms);};
 let calls=0;
 const daily=await collectContributionArchive({[id]:summary},{},{[id]:async()=>{calls++;throw dailyError;}},previous,{wait});
 assert.equal(calls,1);
 assert.deepEqual(waits,[]);
 assert.deepEqual(daily.tracks[id],previous.tracks[id]);
 // Wrapped -32029 via cause (including minute cooldown inside withStudioBatchPacing) is never multiplied to 9x.
 let rawCalls=0,time=0;
 const client=withStudioBatchPacing({
  readContract:async()=>{rawCalls++;throw Error('RPC failed',{cause:{code:-32029,data:{window:'minute',retry_after_seconds:2}}});},
  getTransaction:async()=>{},getChainId:async()=>{},request:async()=>{},writeContract:async()=>{},
 },{now:()=>time,wait:async ms=>{time+=ms;},intervalMs:100});
 const paced=await collectContributionArchive({[id]:summary},{},{[id]:(fn,args)=>client.readContract({functionName:fn,args})},previous,{wait});
 assert.equal(rawCalls,3);
 assert.deepEqual(waits,[]);
 assert.deepEqual(paced.tracks[id],previous.tracks[id]);
 // A track omitted from feeds (e.g. transient track-feed failure) keeps its cached archive instead of being wiped.
 const preserved=await collectContributionArchive({},{},{},previous,{wait});
 assert.deepEqual(preserved.tracks[id],previous.tracks[id]);
});

function metricsFixture() {
  const calls = new Map();
  const readers = Object.fromEntries(initiativeIds.map((id,i)=>[id,async(method,args)=>{
    const count = [101,1,0,0,0][i] ?? 0;
    if(method==='list_contributions')return {total:count,items:Array.from({length:count},(_,n)=>'key-'+n).slice(args[0],args[0]+args[1])};
    const key=args[0], index=Number(key.slice(4));
    calls.set(id+key,(calls.get(id+key)??0)+1);
    return {status:index===2?'submitted':index===3?'rejected':'credited',evidence:{id:key,repository:'MuncleUscles/'+id,
      problem:id,branch:'research',contract:deployments[id].ledger,policy:deployments[id].policy,
      evidence_kind:index===1?'research-note':'formal',verification:index===1?'not-formal':'verified',github_author_id:String(1+index%4)}};
  }]));
  return {calls,readers};
}

test('initiative counts deduplicate people across ledgers, traverse all pages and recheck unsettled submissions',async()=>{
  const {calls,readers}=metricsFixture();
  const first=await collectInitiativeActivity(readers);
  assert.equal(first.version,2);
  assert.equal(initiativeTotals({...first,version:1}),null);
  assert.deepEqual(initiativeTotals(first),{submissions:102,contributors:4,proofs:99});
  assert.match(activityMarkup(first),/credited Lean proofs/);
  // Counts the page knows apart from the ledgers come first.
  assert.match(activityMarkup(first,[[17,'solved problem']]),/<dl[^>]*><div><dt>solved problems<\/dt><dd>17<\/dd><\/div><div><dt>credited Lean proof/);
  const next=await collectInitiativeActivity(readers,first);
  assert.deepEqual(initiativeTotals(next),initiativeTotals(first));
  assert.equal(calls.get(initiativeIds[0]+'key-2'),2);
  assert.equal(calls.get(initiativeIds[0]+'key-0'),1);
  await assert.rejects(collectInitiativeActivity({...readers,[initiativeIds[0]]:async()=>({total:null,items:[]})},first),/Incomplete/);
  delete first.tracks[initiativeIds[2]];
  assert.equal(activityMarkup(first),'');
});

test('initiative activity reuses final records cached under an earlier listed policy and rejects unknown policies',async()=>{
 const rotated=initiativeIds.find(track=>Array.isArray(deployments[track].priorPolicyHashes)&&deployments[track].priorPolicyHashes.length);
 assert.ok(rotated,'a track with priorPolicyHashes');
 const priorPolicy=deployments[rotated].priorPolicyHashes[0];
 const {calls,readers}=metricsFixture();
 const first=await collectInitiativeActivity(readers);
 const cachedPrior=structuredClone(first);
 cachedPrior.tracks[rotated].policy=priorPolicy;
 assert.ok(initiativeTotals(cachedPrior),'prior policy listed in priorPolicyHashes stays bound');
 const getCalls=new Map();
 const trackedReaders=Object.fromEntries(Object.entries(readers).map(([track,fn])=>[track,async(method,args)=>{
  if(method==='get')getCalls.set(track+args[0],(getCalls.get(track+args[0])??0)+1);
  return fn(method,args);
 }]));
 // On rotation, feed/previous keeps final rows without re-reading every historical record; current policy is written.
 const second=await collectInitiativeActivity(trackedReaders,cachedPrior);
 assert.equal(second.tracks[rotated].policy,deployments[rotated].policy);
 assert.deepEqual(initiativeTotals(second),initiativeTotals(first));
 if(rotated===initiativeIds[0]){
  assert.equal(getCalls.get(rotated+'key-0'),undefined);
  assert.equal(getCalls.get(rotated+'key-2'),1);
 }
 // An unknown policy or mismatched ledger still forces a full rebuild.
 const badPolicy=structuredClone(first);
 badPolicy.tracks[rotated].policy='0'.repeat(64);
 assert.equal(initiativeTotals(badPolicy),null);
 const badLedger=structuredClone(first);
 badLedger.tracks[rotated].ledger='0x'+'9'.repeat(40);
 assert.equal(initiativeTotals(badLedger),null);
 void calls;
});
