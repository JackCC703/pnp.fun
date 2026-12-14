import test from 'node:test';
import assert from 'node:assert/strict';
import {drainOpenClaimPipeline} from '../github/open-batch-drain.mjs';

for(const capacity of ['1','2'])test('idle pipeline resumes its only unfinished impact with concurrency '+capacity,async()=>{
 const deployment={protocolVersion:6,contract:'0x'+'9'.repeat(40),chainId:61999,repository:'Owner/problem'};
 const selected={id:'a',commentId:11,claim:{pr:2,wallet:'0x'+'1'.repeat(40),submission_path:'research/submissions/a.json'}};
 const entry={...deployment,id:selected.id,commentId:selected.commentId,status:'credited',needsResume:true};
 const report={...entry,claim:{claim:selected.claim},impact:{status:'challenged'},
  attestation:{evidence:{github_author_id:3,evidence_kind:'formal',artifact_path:'research/artifacts/a.json'}}};
 const calls=[];
 await drainOpenClaimPipeline({
  problem:{deployment},env:{OPEN_WORKER_CONCURRENCY:capacity},github:{},strictBranch:async()=>false,
  log:{log(){},warn(){}},budgetMs:3600000,jobStartMs:0,now:()=>0,
  readEvidence:async file=>file==='index.json'?{entries:[entry]}:file==='reports/a.json'?report:null,
  selectClaim:async({excludeCommentIds})=>entry.needsResume&&!excludeCommentIds.has(selected.commentId)?selected:null,
  planBuild:async()=>({needs_lean:false}),
  executeClaim:async({commentId,parallelStart})=>{
   calls.push({commentId,parallelStart});
   entry.needsResume=false;
   return {id:entry.id,commentId,status:'credited'};
  },
 });
 assert.deepEqual(calls,[{commentId:selected.commentId,parallelStart:undefined}]);
});
