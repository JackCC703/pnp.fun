// Ancestor-snapshot semantics (keccak-proving#202): concurrent PRs adding disjoint
// research/submissions/<slug>.json + artifact files no longer invalidate each other when
// another PR merges first, while ancestry, path uniqueness and exact tree conservation
// stay fail-closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {privateKeyToAccount} from 'viem/accounts';
import {digest,message} from '../src/security.mjs';
import {
 MAX_CANONICAL_ANCESTOR_LAG,CanonicalMergeMismatch,isCanonicalAncestor,pathsAbsentFromTree,pathsCollide,
 submissionSlugCandidatePaths,verifyCanonicalMergeCommit,openClaimStillMergeable,addedContributionPaths,
} from '../src/canonical-ancestor.mjs';
import {GitHub,executeDecision} from '../src/github.mjs';
import {acceptedOpenProtocolCommits,loadOpenProblem,sha256,validateOpenClaim} from '../src/open-research.mjs';
import {expireStaleUnmergedClaim} from '../github/claim-recovery.mjs';
import {eligibleOpenClaim,openClaimLive,readOpenClaimComment,selectOpenClaim,staleOpenRecoveryPR,diagnoseSkippedClaimComment} from '../github/open-select.mjs';
import {requireOpenClaimBase,requireOpenPathsAbsent} from '../github/open-verify.mjs';
import {verifierRun} from '../github/open-worker.mjs';

const sha1=text=>createHash('sha1').update(text).digest('hex');
const commit=x=>x.repeat(40);
const json=value=>JSON.stringify(value,null,2)+'\n';

// ---------------------------------------------------------------------------
// A small in-memory Git + GitHub API: commits, recursive trees and /compare.
// ---------------------------------------------------------------------------
function makeTree(files){
 const entries=[],dirs=new Set();
 for(const p of Object.keys(files)){const parts=p.split('/');for(let i=1;i<parts.length;i++)dirs.add(parts.slice(0,i).join('/'));}
 for(const d of [...dirs].sort())entries.push({path:d,type:'tree',mode:'040000',
  sha:sha1('dir:'+d+JSON.stringify(Object.entries(files).filter(([p])=>p.startsWith(d+'/'))))});
 for(const [p,e] of Object.entries(files))entries.push({path:p,type:e.type||'blob',mode:e.mode||'100644',sha:e.sha});
 return {sha:sha1('tree:'+JSON.stringify(entries)),truncated:false,tree:entries};
}
const file=content=>({sha:sha1('blob:'+content)});

function world(){
 const commits=new Map(),trees=new Map(),calls=[];
 const state={head:null,compareFailure:null,compareOverride:null,rules:[]};
 const history=sha=>{const seen=new Set(),stack=[sha];while(stack.length){const s=stack.pop();if(seen.has(s))continue;seen.add(s);for(const p of commits.get(s)?.parents||[])stack.push(p.sha);}return seen;};
 const gh={repository:'Owner/problem',calls,state,files:new Map(),
  add(name,parents,files,treeOverride){
   const tree=treeOverride||makeTree(files);trees.set(tree.sha,tree);
   const sha=sha1('commit:'+name);commits.set(sha,{sha,parents:parents.map(p=>({sha:p})),tree:{sha:tree.sha}});
   gh.files.set(sha,files);return sha;
  },
  async commit(sha){calls.push('commit');const c=commits.get(sha);if(!c)throw Error('GitHub 404');return structuredClone(c);},
  async canonicalMerge(branch,sha){calls.push('canonicalMerge');return history(state.head).has(sha);},
  async branchHead(){calls.push('branchHead');return state.head;},
  async request(url){
   calls.push(url);
   if(url==='/rules/branches/research?per_page=100')return structuredClone(state.rules);
   let m=url.match(/^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/);
   if(m){
    if(state.compareFailure)throw Error(state.compareFailure);
    if(state.compareOverride)return state.compareOverride(m[1],m[2]);
    if(!commits.has(m[1])||!commits.has(m[2]))throw Error('GitHub 404');
    const a=history(m[1]),b=history(m[2]);
    const ahead=[...b].filter(s=>!a.has(s)).length,behind=[...a].filter(s=>!b.has(s)).length;
    return {status:behind?(ahead?'diverged':'behind'):(ahead?'ahead':'identical'),ahead_by:ahead,behind_by:behind,
     merge_base_commit:{sha:b.has(m[1])?m[1]:[...a].find(s=>b.has(s))}};
   }
   m=url.match(/^\/git\/trees\/([a-f0-9]{40})\?recursive=1$/);
   if(m){const t=trees.get(m[1]);if(!t)throw Error('GitHub 404');return structuredClone(t);}
   throw Error('unexpected '+url);
  },
 };
 return gh;
}

// B0 -- M1 (merges H1: one.json) ; H2 (two.json + note) signed on B0 ; M2 = [M1, H2].
function scenario(){
 const gh=world();
 const seed={'README.md':file('readme'),'research/submissions/seed.json':file('seed record'),'research/artifacts/seed.json':file('seed artifact')};
 const B0=gh.add('B0',[],seed);
 const one={'research/submissions/one.json':file('one record'),'research/artifacts/one.json':file('one artifact')};
 const H1=gh.add('H1',[B0],{...seed,...one});
 const M1=gh.add('M1',[B0,H1],{...seed,...one});
 const two={'research/submissions/two.json':file('two record'),'research/notes/two.md':file('two note')};
 const H2=gh.add('H2',[B0],{...seed,...two});
 const M2=gh.add('M2',[M1,H2],{...seed,...one,...two});
 gh.state.head=M1;
 return {gh,seed,one,two,B0,H1,M1,H2,M2};
}

const mismatch=error=>error instanceof CanonicalMergeMismatch;

// ---------------------------------------------------------------------------
test('isCanonicalAncestor: equal SHAs make zero API calls; 404 => false; 5xx throws; bounded lag',async()=>{
 const {gh,B0,M1,M2,H2}=scenario();
 assert.equal(await isCanonicalAncestor(gh,M1,M1),true);
 assert.deepEqual(gh.calls,[]);
 assert.equal(await isCanonicalAncestor(gh,B0,M2),true);
 assert.deepEqual(gh.calls,[`/compare/${B0}...${M2}`]);
 assert.equal(await isCanonicalAncestor(gh,M1,B0),false,'behind is not an ancestor');
 assert.equal(await isCanonicalAncestor(gh,H2,M1),false,'diverged is not an ancestor');
 assert.equal(await isCanonicalAncestor(gh,commit('a'),M1),false,'unknown commit (GitHub 404) is not an ancestor');
 gh.state.compareFailure='GitHub 502';
 await assert.rejects(isCanonicalAncestor(gh,B0,M1),/GitHub 502/);
 gh.state.compareFailure='fetch failed';
 await assert.rejects(isCanonicalAncestor(gh,B0,M1),/fetch failed/);
 gh.state.compareFailure=null;
 const lag=n=>(a)=>({status:'ahead',ahead_by:n,behind_by:0,merge_base_commit:{sha:a}});
 gh.state.compareOverride=lag(MAX_CANONICAL_ANCESTOR_LAG);
 assert.equal(await isCanonicalAncestor(gh,B0,M1),true);
 gh.state.compareOverride=lag(MAX_CANONICAL_ANCESTOR_LAG+1);
 assert.equal(await isCanonicalAncestor(gh,B0,M1),false,'more than 250 commits behind is fenced');
 gh.state.compareOverride=()=>({status:'ahead',ahead_by:1,behind_by:0,merge_base_commit:{sha:commit('e')}});
 assert.equal(await isCanonicalAncestor(gh,B0,M1),false,'merge base must be the ancestor itself');
 gh.state.compareOverride=(a)=>({status:'ahead',ahead_by:'1',behind_by:0,merge_base_commit:{sha:a}});
 assert.equal(await isCanonicalAncestor(gh,B0,M1),false);
 await assert.rejects(isCanonicalAncestor(gh,'B0',M1),/Invalid ancestor commit SHA/);
});

test('path collisions: exact, file/directory prefix, non-directory parents; ordinary parent directories never collide',()=>{
 const tree=makeTree({'research/submissions/seed.json':file('a'),'research/artifacts/foo.json/evil':file('b'),'research/notes':{...file('c')}});
 assert.equal(pathsAbsentFromTree(tree,['research/submissions/new.json','research/artifacts/new.json']),true);
 assert.equal(pathsAbsentFromTree(tree,['research/submissions/seed.json']),false);
 // Adversarial case 2: research/artifacts/foo.json would have to be a directory.
 assert.equal(pathsAbsentFromTree(tree,['research/artifacts/foo.json']),false);
 // A blob at a parent path (research/notes is a file here) blocks a note beneath it.
 assert.equal(pathsAbsentFromTree(tree,['research/notes/x.md']),false);
 // A submodule at a parent path also blocks.
 const sub=makeTree({'research/artifacts':{sha:commit('5'),type:'commit',mode:'160000'}});
 assert.equal(pathsAbsentFromTree(sub,['research/artifacts/x.json']),false);
 assert.equal(pathsCollide('a/b','a/b/c'),true);assert.equal(pathsCollide('a/b','a/bc'),false);
 assert.throws(()=>pathsAbsentFromTree({...tree,truncated:true},['x']),/Complete immutable tree/);
 assert.throws(()=>pathsAbsentFromTree({...tree,tree:[...tree.tree,tree.tree.at(-1)]},['x']),/unique paths/);
 assert.deepEqual(submissionSlugCandidatePaths('research/submissions/my-slug.json'),
  ['research/submissions/my-slug.json','research/artifacts/my-slug.json','research/notes/my-slug.md']);
 assert.throws(()=>submissionSlugCandidatePaths('research/artifacts/x.json'));
 assert.throws(()=>submissionSlugCandidatePaths('research/submissions/../x.json'));
});

test('verifyCanonicalMergeCommit: exact-base fast path makes no tree, compare or base reads',async()=>{
 const gh=world();
 const seed={'README.md':file('r')},added={'research/submissions/a.json':file('a'),'research/artifacts/a.json':file('aa')};
 const B=gh.add('B',[],seed),H=gh.add('H',[B],{...seed,...added});
 const M=gh.add('M',[B,H],{},makeTree({...seed,...added}));
 gh.state.head=M;
 const result=await verifyCanonicalMergeCommit({github:gh,branch:'research',headSha:H,baseSha:B,mergeSha:M});
 assert.equal(result.mode,'exact-base');
 assert.deepEqual(gh.calls.sort(),['canonicalMerge','commit','commit']);
 // A merge whose tree differs from the head tree is refused even on the exact base.
 const bad=gh.add('Mbad',[B,H],{...seed,...added,'evil.txt':file('x')});
 await assert.rejects(verifyCanonicalMergeCommit({github:gh,branch:'research',headSha:H,baseSha:B,mergeSha:bad,checkCanonicalBranch:false}),mismatch);
 // The canonical-branch check is enforced when requested.
 gh.state.head=B;
 await assert.rejects(verifyCanonicalMergeCommit({github:gh,branch:'research',headSha:H,baseSha:B,mergeSha:M}),/not on the canonical branch/);
});

test('verifyCanonicalMergeCommit: ancestor-snapshot merge proves exact tree conservation',async()=>{
 const {gh,B0,H2,M2}=scenario();
 gh.state.head=M2;
 const result=await verifyCanonicalMergeCommit({github:gh,branch:'research',headSha:H2,baseSha:B0,mergeSha:M2});
 assert.equal(result.mode,'ancestor-snapshot');
 assert.deepEqual(result.added,['research/notes/two.md','research/submissions/two.json']);
 // Strict rulesets never accept a non-base first parent.
 await assert.rejects(verifyCanonicalMergeCommit({github:gh,branch:'research',headSha:H2,baseSha:B0,mergeSha:M2,allowAncestor:false}),mismatch);
});

test('adversarial 1: identical-blob add/add replay of already merged files is rejected everywhere',async()=>{
 const {gh,seed,one,B0,M1}=scenario();
 // The attacker re-adds M1's exact blobs on the older base B0; GitHub would report mergeable.
 const H3=gh.add('H3',[B0],{...seed,...one});
 // Git's 3-way merge of identical add/add is silent: the merge tree equals M1's tree.
 const M3=gh.add('M3',[M1,H3],{...seed,...one});
 gh.state.head=M3;
 const paths=Object.keys(one);
 const m1Tree=await gh.request(`/git/trees/${(await gh.commit(M1)).tree.sha}?recursive=1`);
 assert.equal(pathsAbsentFromTree(m1Tree,paths),false);
 await assert.rejects(verifyCanonicalMergeCommit({github:gh,branch:'research',headSha:H3,baseSha:B0,mergeSha:M3}),
  error=>mismatch(error)&&/already exists/.test(error.message));
 // open-verify admission refuses it before any verifier or Studio work.
 const claim={base:B0,submission_path:'research/submissions/one.json'};
 await assert.rejects(requireOpenPathsAbsent({github:gh,claim,canonicalHead:M1,artifactPath:'research/artifacts/one.json'}),/slug already exists/);
 // executeDecision refuses before publishing the finalized check.
 gh.state.head=M1;
 const f=decisionFixture(gh,{head:H3,base:B0,strict:false});
 await assert.rejects(executeDecision(f),/Canonical branch diverged from signed base.*path-collision/);
 assert.equal(f.calls.published,0);assert.equal(f.calls.merged,0);
});

test('adversarial 3: a merge tree with a sneaky extra, modified or deleted file is rejected',async()=>{
 const {gh,seed,one,two,M1,H2,B0}=scenario();
 const variants={
  extra:{...seed,...one,...two,'scripts/evil.sh':file('evil')},
  modified:{...seed,...one,...two,'README.md':file('changed')},
  deleted:(({'README.md':_,...rest})=>({...rest,...one,...two}))(seed),
  changedAdded:{...seed,...one,...two,'research/notes/two.md':file('other note')},
  executable:{...seed,...one,...two,'research/notes/two.md':{...two['research/notes/two.md'],mode:'100755'}},
 };
 for(const [name,files] of Object.entries(variants)){
  const M=gh.add('M-'+name,[M1,H2],files);gh.state.head=M;
  await assert.rejects(verifyCanonicalMergeCommit({github:gh,branch:'research',headSha:H2,baseSha:B0,mergeSha:M}),mismatch,name);
 }
 // A head that adds a third file, edits an existing file, or adds an executable is not a contribution.
 for(const [name,files] of Object.entries({
  third:{...seed,...two,'research/notes/extra.md':file('x')},
  edit:{...seed,...two,'README.md':file('edited')},
  exec:{...seed,'research/submissions/two.json':file('two record'),'research/notes/two.md':{...file('two note'),mode:'100755'}},
  mismatchedSlug:{...seed,'research/submissions/two.json':file('two record'),'research/notes/three.md':file('n')},
 })){
  const H=gh.add('H-'+name,[B0],files);
  const M=gh.add('MH-'+name,[M1,H],{...files,...one});gh.state.head=M;
  await assert.rejects(verifyCanonicalMergeCommit({github:gh,branch:'research',headSha:H,baseSha:B0,mergeSha:M}),mismatch,name);
  const baseTree=makeTree(seed),headTree=makeTree(files);
  assert.equal(addedContributionPaths(baseTree,headTree),null,name);
 }
});

test('adversarial 4: non-ancestor, diverged and >250-lag bases are refused for merge, admission and liveness',async()=>{
 const {gh,seed,two,B0,M1}=scenario();
 // A forked history X that never reached canonical research.
 const X=gh.add('X',[],{...seed,'fork.txt':file('fork')});
 const HX=gh.add('HX',[X],{...seed,'fork.txt':file('fork'),...two});
 const MX=gh.add('MX',[M1,HX],{...seed,...two,'research/submissions/one.json':file('one record'),'research/artifacts/one.json':file('one artifact')});
 gh.state.head=MX;
 await assert.rejects(verifyCanonicalMergeCommit({github:gh,branch:'research',headSha:HX,baseSha:X,mergeSha:MX}),/bounded canonical ancestor/);
 gh.state.head=M1;
 const claim={base:X,branch:'research',submission_path:'research/submissions/two.json'};
 const pr={state:'open',merged:false,mergeable:true,head:{sha:HX},base:{ref:'research',sha:M1}};
 assert.deepEqual(await openClaimStillMergeable({github:gh,claim,pr}),{ok:false,reason:'non-ancestor'});
 await assert.rejects(requireOpenClaimBase({github:gh,claim,pr,branch:'research'}),/diverged from the signed base/);
 gh.state.compareOverride=(a)=>({status:'ahead',ahead_by:251,behind_by:0,merge_base_commit:{sha:a}});
 assert.deepEqual(await openClaimStillMergeable({github:gh,claim:{...claim,base:B0},pr}),{ok:false,reason:'non-ancestor'});
 gh.state.compareOverride=null;
 assert.equal(await requireOpenClaimBase({github:gh,claim:{...claim,base:B0},pr,branch:'research'}),M1);
 for(const change of [{mergeable:false},{draft:true},{state:'closed'},{base:{ref:'main',sha:M1}}])
  await assert.rejects(requireOpenClaimBase({github:gh,claim:{...claim,base:B0},pr:{...pr,...change},branch:'research'}),/open, mergeable/);
});

function expireOptions(gh,{claim,pr,registered=true}){
 const calls=[];let status='approved';
 return {calls,options:{pr,claim,registered,expirationStarted:false,
  branchHead:async()=>gh.state.head,
  isValidOpenClaimOnBranch:({pr:current})=>openClaimLive({github:gh,claim,pr:current}),
  confirmRegistration:async()=>{calls.push('confirm');},
  readRecord:async()=>{calls.push('read');return {status};},
  release:async reason=>{calls.push(['release',reason]);status='expired';}}};
}

test('adversarial 5: a transient GitHub 502 during ancestry never expires a registered claim',async()=>{
 const {gh,B0,H2,M1}=scenario();
 const claim={base:B0,head:H2,branch:'research',pr:2,submission_path:'research/submissions/two.json'};
 const pr={number:2,state:'open',merged:false,mergeable:true,head:{sha:H2},base:{ref:'research',sha:M1}};
 gh.pr=async()=>pr;
 for(const failure of ['GitHub 502','GitHub 500','fetch failed']){
  gh.state.compareFailure=failure;
  const {calls,options}=expireOptions(gh,{claim,pr});
  await assert.rejects(expireStaleUnmergedClaim(options),new RegExp(failure));
  assert.deepEqual(calls,[],'nothing was confirmed or released');
 }
 gh.state.compareFailure=null;
 // The same claim, ancestor-based and non-colliding, is current: not stale.
 const {calls,options}=expireOptions(gh,{claim,pr});
 assert.equal(await expireStaleUnmergedClaim(options),false);
 assert.deepEqual(calls,[]);
 // Without the callback the legacy exact-base rule still applies.
 const legacy=expireOptions(gh,{claim,pr});delete legacy.options.isValidOpenClaimOnBranch;
 assert.equal(await expireStaleUnmergedClaim(legacy.options),true);
});

test('a registered claim whose slug merged elsewhere mid-flight is released cleanly',async()=>{
 const {gh,seed,B0,M1}=scenario();
 // A rival PR merged the same slug "one" into M1 while this claim (also slug "one") was registered.
 const mine={'research/submissions/one.json':file('my record'),'research/artifacts/one.json':file('my artifact')};
 const H=gh.add('H-mine',[B0],{...seed,...mine});
 const claim={base:B0,head:H,branch:'research',pr:5,submission_path:'research/submissions/one.json'};
 const pr={number:5,state:'open',merged:false,mergeable:true,head:{sha:H},base:{ref:'research',sha:B0}};
 gh.pr=async()=>pr;
 const {calls,options}=expireOptions(gh,{claim,pr});
 assert.equal(await expireStaleUnmergedClaim(options),true);
 assert.deepEqual(calls.map(c=>Array.isArray(c)?c[0]:c),['confirm','read','release','read']);
 assert.match(calls[2][1],/submission path already exists/);
 // GitHub-reported conflicts are stale too, with no ancestry reads at all.
 gh.calls.length=0;
 const conflict=expireOptions(gh,{claim:{...claim,submission_path:'research/submissions/free.json'},pr:{...pr,mergeable:false}});
 assert.equal(await expireStaleUnmergedClaim(conflict.options),true);
 assert.equal(gh.calls.filter(c=>c.startsWith('/compare')).length,0);
 // If the collision is this claim's own just-completed merge, it is never released.
 const own=expireOptions(gh,{claim,pr});gh.pr=async()=>({...pr,merged:true});
 assert.equal(await expireStaleUnmergedClaim(own.options),false);
 // staleOpenRecoveryPR applies the same rule to saved cleanup claims.
 gh.pr=async()=>pr;
 const candidate={claim};
 assert.equal(await staleOpenRecoveryPR({github:gh,candidate,pr:{...pr,user:{id:3},base:{...pr.base,repo:{full_name:'Owner/problem'}}},authorId:3,deployment:{repository:'Owner/problem'}}),true);
 const free={claim:{...claim,submission_path:'research/submissions/free.json'}};
 assert.equal(await staleOpenRecoveryPR({github:gh,candidate:free,pr:{...pr,user:{id:3},base:{...pr.base,repo:{full_name:'Owner/problem'}}},authorId:3,deployment:{repository:'Owner/problem'}}),false);
});

// executeDecision fixture over the in-memory world.
function decisionFixture(gh,{head,base,strict,merge,mergeableState='behind'}){
 const receiptHash='0x'+'d'.repeat(64),calls={published:0,merged:0,credited:0};
 const finalCheck={id:42,name:'open-mathematics/finalized',head_sha:head,app:{id:123},external_id:receiptHash,status:'completed',conclusion:'success'};
 const evidence={id:41,name:'open-mathematics/evidence',head_sha:head,app:{id:456},status:'completed',conclusion:'success'};
 const decision={id:'claim',repository:gh.repository,pr:7,head,base,branch:'research',authority:'genlayer-finalized',leaderOnly:false,
  validatorAgreement:true,mode:'live',executionSucceeded:true,status:'approved',openChallenges:0,deadline:0,appId:123,verifierAppId:456,receiptHash};
 const policy={enforce_admins:{enabled:true},required_status_checks:{strict,checks:[{context:finalCheck.name,app_id:123},{context:evidence.name,app_id:456}]}};
 let mergedSha=null;
 const github=Object.assign(gh,{
  pr:async()=>({number:7,state:'open',draft:false,merged:Boolean(mergedSha),head:{sha:head},base:{sha:base,ref:'research'},
   mergeable:true,mergeable_state:mergeableState,merge_commit_sha:mergedSha}),
  protection:async()=>structuredClone(policy),
  checks:async(_,name)=>[structuredClone(name===finalCheck.name?finalCheck:evidence)],
  merge:async(n,sha)=>{assert.equal(sha,head);calls.merged++;mergedSha=merge;gh.state.head=merge;return {merged:true,sha:merge};},
 });
 return {id:'claim',github,evidenceCheck:evidence.name,calls,
  chain:{finalizedDecision:async()=>decision,publishFinalCheck:async()=>{calls.published++;return structuredClone(finalCheck);},confirmMerge:async()=>{calls.credited++;}},
  journal:{finalizedCheck:async()=>{},record:async()=>{}},wait:async()=>{},now:()=>0};
}

test('executeDecision merges an ancestor-snapshot PR (strict:false, behind) and proves tree conservation',async()=>{
 const {gh,B0,H2,M2}=scenario();
 const f=decisionFixture(gh,{head:H2,base:B0,strict:false,merge:M2});
 assert.deepEqual(await executeDecision(f),{status:'credited',mergeCommit:M2});
 assert.deepEqual(f.calls,{published:1,merged:1,credited:1});
});

test('an unchanged ancestor snapshot reads each immutable object once per decision and refreshes the final refs and rules',async()=>{
 const {gh,B0,M1,H2,M2}=scenario();
 gh.state.rules=['deletion','non_fast_forward','pull_request','required_status_checks'].map(type=>({type,ruleset_id:5,
  parameters:{strict_required_status_checks_policy:false,required_status_checks:[
   {context:'open-mathematics/finalized',integration_id:123},{context:'open-mathematics/evidence',integration_id:456}]}}));
 const request=gh.request;
 gh.request=async path=>{
  if(path==='/rulesets/5'){gh.calls.push(path);return {enforcement:'active',bypass_actors:[]};}
  return request(path);
 };
 for(let pass=0;pass<2;pass++){
  gh.state.head=M1;
  gh.calls.length=0;
  const f=decisionFixture(gh,{head:H2,base:B0,strict:false,merge:M2});
  gh.protection=GitHub.prototype.protection;
  for(const name of ['pr','checks','merge']){
   const call=gh[name];
   gh[name]=async(...args)=>{gh.calls.push(name);return call(...args);};
  }
  assert.equal((await executeDecision(f)).status,'credited');
  const count=prefix=>gh.calls.filter(c=>c.startsWith(prefix)).length;
  assert.deepEqual({commit:count('commit'),tree:count('/git/trees/'),compare:count('/compare/'),rules:count('/rules/'),rulesets:count('/rulesets/')},
   {commit:4,tree:4,compare:2,rules:2,rulesets:2});
  const put=gh.calls.indexOf('merge');
  assert.deepEqual(gh.calls.slice(put-5,put),['checks','pr','branchHead','/rules/branches/research?per_page=100','/rulesets/5']);
 }
});

test('a changed live head or PR base invalidates the ancestor result before the merge PUT',async()=>{
 for(const moved of ['live head','PR base']){
  const {gh,B0,M1,H2,M2}=scenario(),f=decisionFixture(gh,{head:H2,base:B0,strict:false,merge:M2});
  const checks=gh.checks,pr=gh.pr;
  let checked=false;
  gh.checks=async(...args)=>{checked=true;return checks(...args);};
  gh.pr=async()=>{
   const current=await pr();
   if(checked&&moved==='PR base')current.base.sha=H2;
   if(checked&&moved==='live head')gh.state.head=H2;
   return current;
  };
  await assert.rejects(executeDecision(f),moved==='live head'?/path-collision/:/pr-base/);
  assert.ok(gh.calls.includes(moved==='live head'?`/compare/${B0}...${H2}`:`/compare/${H2}...${M1}`));
  assert.equal(f.calls.merged,0);
  assert.equal(f.calls.credited,0);
 }
});

test('executeDecision keeps legacy exact-base behavior under a strict ruleset',async()=>{
 const {gh,B0,H2,M2}=scenario();
 const f=decisionFixture(gh,{head:H2,base:B0,strict:true,merge:M2,mergeableState:'clean'});
 await assert.rejects(executeDecision(f),/Canonical branch advanced: rebase, reverify and sign again/);
 assert.equal(f.calls.published,0);
});

test('executeDecision rejects an ancestor-snapshot merge commit that smuggles an extra file',async()=>{
 const {gh,seed,one,two,B0,M1,H2}=scenario();
 const Mevil=gh.add('Mevil',[M1,H2],{...seed,...one,...two,'.github/workflows/x.yml':file('x')});
 const f=decisionFixture(gh,{head:H2,base:B0,strict:false,merge:Mevil});
 await assert.rejects(executeDecision(f),/Merge commit does not bind approved base and head: Merge tree must equal/);
 assert.equal(f.calls.credited,0);
});

// ---------------------------------------------------------------------------
// Selection and protocol pins with signed claims.
// ---------------------------------------------------------------------------
const contributor=privateKeyToAccount('0x'+'29'.repeat(32));
const CREATED='2025-11-23T00:00:00Z',AUTHOR=17;
function problemFixture({previousCommits}={}){
 const policy={version:5,problem:'p-vs-np',repository:'Owner/problem',branch:'research',
  objective:'Explore useful work on either side of the P versus NP research problem.',
  toolchain:'lean4:4.19.0',allowed_axioms:['propext','Quot.sound'],admission:'open',
  notes:'Research notes are reviewed arguments and have no kernel proof status.'};
 const policyHash=digest(json(policy));
 const deployment={protocolVersion:5,problem:policy.problem,repository:policy.repository,branch:policy.branch,chainId:61999,
  contract:'0x'+commit('9'),origin:'https://example.test',verifier:'0x'+commit('3'),executor:'0x'+commit('2'),
  windowSeconds:300,minimumGitHubAccountAgeDays:30,legacyLedgers:[],policyHash};
 return {policy,policyHash,deployment,descriptor:{id:policy.problem,repository:policy.repository,branch:'research',configBranch:'main',
  protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('1'),...(previousCommits?{previousCommits}:{})}}};
}
async function signed(problem,{id,pr,head,base,slug,protocol=commit('1')}){
 const claim={version:4,domain:problem.deployment.origin,chainId:61999,problem:'p-vs-np',repository:'Owner/problem',
  pr,head,base,branch:'research',contract:problem.deployment.contract,policy:problem.policyHash,
  submission_path:`research/submissions/${slug}.json`,submission_hash:'a'.repeat(64),wallet:contributor.address,
  nonce:'7'.repeat(32),expires:Date.parse(CREATED)+300000,protocol_commit:protocol};
 const envelope={claim,signature:await contributor.signMessage({message:message(claim)})};
 return {claim,comment:{id,user:{id:AUTHOR},created_at:CREATED,updated_at:CREATED,
  issue_url:`https://api.github.com/repos/Owner/problem/issues/${pr}`,
  body:[`Open-Mathematics-Claim: ${digest(claim)}`,'```json',json(envelope).trimEnd(),'```'].join('\n')}};
}

test('selectOpenClaim queues an ancestor-based non-colliding PR in FIFO order and skips colliding or conflicted ones',async()=>{
 const {gh,B0,H1,H2,M1}=scenario();
 const problem=problemFixture();
 const colliding=await signed(problem,{id:101,pr:1,head:H1,base:B0,slug:'one'});   // slug merged in M1
 const conflicted=await signed(problem,{id:102,pr:2,head:commit('6'),base:B0,slug:'free'});
 const fresh=await signed(problem,{id:103,pr:3,head:H2,base:B0,slug:'two'});
 const pr=(number,head,extra={})=>({number,state:'open',merged:false,draft:false,mergeable:true,user:{id:AUTHOR},
  created_at:CREATED,head:{sha:head},base:{ref:'research',sha:B0,repo:{full_name:'Owner/problem'}},...extra});
 const prs=[pr(1,H1),pr(2,commit('6'),{mergeable:false}),pr(3,H2)];
 const comments={1:[colliding.comment],2:[conflicted.comment],3:[fresh.comment]};
 const request=gh.request;
 gh.pr=async n=>structuredClone(prs.find(p=>p.number===n));
 gh.request=async(url,opts)=>{
  if(url.startsWith('/pulls?state=open&base=research'))return structuredClone(prs);
  const m=url.match(/^\/issues\/(\d+)\/comments\?/);if(m)return structuredClone(comments[m[1]]||[]);
  return request(url,opts);
 };
 const selected=await selectOpenClaim({github:gh,problem,eventName:'schedule',readEvidence:async()=>null});
 assert.equal(selected.commentId,103);
 assert.equal(selected.claim.base,B0);
 assert.equal(gh.state.head,M1);
 // One live tree read and memoized ancestry for the shared base.
 const treeReads=gh.calls.filter(c=>c.startsWith('/git/trees/'));
 assert.equal(treeReads.length,1);
 assert.equal(gh.calls.filter(c=>c===`/compare/${B0}...${M1}`).length,1);
 // Direct callers keep the legacy exact-base rule; an explicit async verdict overrides it.
 const candidate=await readOpenClaimComment({comment:fresh.comment,problem,commentId:103});
 const input={candidate,pr:pr(3,H2),deployment:problem.deployment,canonicalHead:M1};
 assert.equal(eligibleOpenClaim(input),false);
 assert.equal(eligibleOpenClaim({...input,baseEligible:true}),true);
 assert.equal(eligibleOpenClaim({...input,baseEligible:true,pr:pr(3,H2,{mergeable:false})}),false);
 assert.equal(eligibleOpenClaim({...input,canonicalHead:B0}),true);
 // The skipped-claim diagnostic explains a slug collision instead of demanding a plain rebase.
 const posted=[];
 const diag={...gh,request:async(url,opts)=>{
  if(opts?.method==='POST'){posted.push(opts.body.body);return {id:1};}
  if(url==='/issues/comments/101')return colliding.comment;
  if(url==='/issues/1/comments?per_page=100')return [];
  return gh.request(url,opts);
 }};
 const body=await diagnoseSkippedClaimComment({github:diag,problem,eventName:'issue_comment',
  event:{action:'created',issue:{number:1,pull_request:{}},comment:colliding.comment},readEvidence:async()=>null,intake:null});
 assert.match(body,/Submission Slug Already Exists on research/);
 assert.match(body,/same slug `one`/);
});

// Paged GitHub fake: serves `items` in per_page slices and records each page read.
function pagedList(items,url){
 const page=Number(new URL(url,'https://api.test').searchParams.get('page')||1);
 const size=Number(new URL(url,'https://api.test').searchParams.get('per_page')||30);
 return structuredClone(items.slice((page-1)*size,page*size));
}
function pagedSelectionWorld({prCount,commentsFor,drafts=[]}){
 const {gh,B0,H2}=scenario();
 const at=i=>new Date(Date.parse(CREATED)+i*1000).toISOString();
 const prs=Array.from({length:prCount},(_,i)=>({id:i+1,number:i+1,state:'open',merged:false,draft:false,mergeable:true,user:{id:AUTHOR},
  created_at:at(i),head:{sha:H2},base:{ref:'research',sha:B0,repo:{full_name:'Owner/problem'}}}));
 for(const n of drafts)prs[n-1].draft=true;
 const request=gh.request,reads=[],prReads=[];
 gh.pr=async n=>{prReads.push(n);return structuredClone(prs.find(p=>p.number===n));};
 gh.request=async(url,opts)=>{
  if(url.startsWith('/pulls?state=open&base=research')){reads.push(url);return pagedList(prs,url);}
  const m=url.match(/^\/issues\/(\d+)\/comments\?/);
  if(m){reads.push(url);return pagedList(commentsFor(Number(m[1])),url);}
  return request(url,opts);
 };
 return {gh,B0,H2,reads,prReads};
}

test('selectOpenClaim paginates open PRs: a claim on PR #105 (page 2) is reachable past 100 open PRs',async()=>{
 const problem=problemFixture();
 const {gh,B0,H2,reads}=pagedSelectionWorld({prCount:105,commentsFor:n=>n===105?[fresh.comment]:[]});
 const fresh=await signed(problem,{id:9105,pr:105,head:H2,base:B0,slug:'two'});
 const selected=await selectOpenClaim({github:gh,problem,eventName:'schedule',readEvidence:async()=>null});
 assert.equal(selected?.commentId,9105);
 assert.equal(selected.claim.pr,105);
 assert.deepEqual(reads.filter(u=>u.startsWith('/pulls')),[
  '/pulls?state=open&base=research&sort=created&direction=asc&per_page=100&page=1',
  '/pulls?state=open&base=research&sort=created&direction=asc&per_page=100&page=2']);
});

test('selectOpenClaim stops open-PR pagination at MAX_OPEN_PR_PAGES (5 x 100)',async()=>{
 const problem=problemFixture();
 const {gh,reads}=pagedSelectionWorld({prCount:600,commentsFor:()=>[]});
 assert.equal(await selectOpenClaim({github:gh,problem,eventName:'schedule',readEvidence:async()=>null}),null);
 assert.equal(reads.filter(u=>u.startsWith('/pulls')).length,5);
 assert.equal(reads.filter(u=>u.startsWith('/issues/')).length,500,'PRs beyond page 5 are not scanned');
});

test('selectOpenClaim paginates PR comments: a signed claim after 100 discussion comments (page 2) is found',async()=>{
 const problem=problemFixture();
 const chatter=Array.from({length:100},(_,i)=>({id:1000+i,user:{id:999},created_at:CREATED,updated_at:CREATED,
  issue_url:'https://api.github.com/repos/Owner/problem/issues/1',body:'Open-Mathematics-Check'}));
 const {gh,B0,H2,reads}=pagedSelectionWorld({prCount:1,commentsFor:()=>[...chatter,fresh.comment]});
 const fresh=await signed(problem,{id:5000,pr:1,head:H2,base:B0,slug:'two'});
 fresh.comment.created_at=fresh.comment.updated_at=new Date(Date.parse(CREATED)+60000).toISOString();
 const selected=await selectOpenClaim({github:gh,problem,eventName:'schedule',readEvidence:async()=>null});
 assert.equal(selected?.commentId,5000);
 assert.deepEqual(reads.filter(u=>u.startsWith('/issues/')),['/issues/1/comments?per_page=100&page=1','/issues/1/comments?per_page=100&page=2']);
});

test('selectOpenClaim sweep reads the full PR only for a selectable signed claim (unsigned, draft, rejected skip github.pr)',async()=>{
 const problem=problemFixture(),d=problem.deployment;
 const chatter={id:900,user:{id:999},created_at:CREATED,updated_at:CREATED,
  issue_url:'https://api.github.com/repos/Owner/problem/issues/1',body:'Open-Mathematics-Check'};
 const claims={};
 const {gh,B0,H2,prReads}=pagedSelectionWorld({prCount:4,drafts:[2],commentsFor:n=>n===1?[chatter]:[claims[n].comment]});
 for(const n of [2,3,4])claims[n]=await signed(problem,{id:9000+n,pr:n,head:H2,base:B0,slug:'two'});
 const rejectedId=`pr-3-${H2.slice(0,12)}-${digest(claims[3].claim).slice(0,12)}`;
 const index={entries:[{id:rejectedId,repository:d.repository,chainId:d.chainId,contract:d.contract,status:'rejected',commentId:9003}]};
 const selected=await selectOpenClaim({github:gh,problem,eventName:'schedule',readEvidence:async p=>p==='index.json'?index:null});
 assert.equal(selected?.commentId,9004);
 assert.deepEqual(prReads,[4],'only the PR with a selectable claim is read in full');
});

test('protocol.previousCommits: loadOpenProblem bounds, accepted pins and claim validation',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ancestor-snapshot-problem-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.mkdirSync(path.join(dir,'.open-math'));
 const {policy}=problemFixture(),policyBytes=json(policy);
 fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),policyBytes);
 const write=protocol=>fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({schemaVersion:5,id:'p-vs-np',repository:policy.repository,
  branch:'research',configBranch:'main',protocol,policy:{path:'.open-math/open-policy.json',sha256:sha256(policyBytes)}}));
 const repository='MuncleUscles/pnp.fun';
 write({repository,commit:commit('5')});
 assert.deepEqual(acceptedOpenProtocolCommits(loadOpenProblem(dir,{requireDeployment:false})),[commit('5')]);
 write({repository,commit:commit('5'),previousCommits:[commit('1'),commit('2')]});
 assert.deepEqual(acceptedOpenProtocolCommits(loadOpenProblem(dir,{requireDeployment:false})),[commit('5'),commit('1'),commit('2')]);
 for(const previousCommits of [[],[commit('5')],[commit('1'),commit('1')],['xyz'],Array.from({length:9},(_,i)=>commit(String(i+1))),'abc']){
  write({repository,commit:commit('5'),previousCommits});
  assert.throws(()=>loadOpenProblem(dir,{requireDeployment:false}),/previousCommits|pinned protocol/);
 }
 write({repository,commit:commit('5'),extra:true});
 assert.throws(()=>loadOpenProblem(dir,{requireDeployment:false}),/pinned protocol/);
});

test('protocol.previousCommits: claims signed under a prior pin validate; unlisted pins are rejected',async()=>{
 const upgraded=problemFixture({previousCommits:[commit('1')]});
 upgraded.descriptor.protocol.commit=commit('5');
 const prior=await signed(upgraded,{id:1,pr:1,head:commit('8'),base:commit('9'),slug:'x',protocol:commit('1')});
 const now=Date.parse(CREATED);
 assert.equal(validateOpenClaim(prior.claim,upgraded,{now}),prior.claim);
 const current=await signed(upgraded,{id:2,pr:1,head:commit('8'),base:commit('9'),slug:'x',protocol:commit('5')});
 assert.equal(validateOpenClaim(current.claim,upgraded,{now}),current.claim);
 const unlisted=await signed(upgraded,{id:3,pr:1,head:commit('8'),base:commit('9'),slug:'x',protocol:commit('4')});
 assert.throws(()=>validateOpenClaim(unlisted.claim,upgraded,{now}),/worker pin/);
 // Without previousCommits, only the current pin is accepted (legacy behavior).
 const single=problemFixture();single.descriptor.protocol.commit=commit('5');
 assert.throws(()=>validateOpenClaim(prior.claim,single,{now}),/worker pin/);
});

test('every merge-verification call site uses the shared conservation proof',()=>{
 const root=path.dirname(path.dirname(new URL(import.meta.url).pathname));
 for(const file of ['src/github.mjs','github/open-verify.mjs','github/process-impact.mjs','scripts/reconcile-impact.mjs','scripts/freeze-ledger.mjs']){
  const source=fs.readFileSync(path.join(root,file),'utf8');
  assert.match(source,/verifyCanonicalMergeCommit\(\{/,file);
  assert.doesNotMatch(source,/parents\[0\]\.sha!==(d\.base|record\.evidence\.base)/,file);
 }
});

test('strict (up-to-date) rulesets keep exact-base semantics upstream of the merge, so nothing gets stuck',async()=>{
 const {gh,B0,H2,M1}=scenario();
 gh.state.rules=[{type:'required_status_checks',parameters:{strict_required_status_checks_policy:true,required_status_checks:[]}}];
 const claim={base:B0,head:H2,branch:'research',pr:2,submission_path:'research/submissions/two.json'};
 const pr={number:2,state:'open',merged:false,mergeable:true,head:{sha:H2},base:{ref:'research',sha:B0}};
 gh.pr=async()=>pr;
 assert.deepEqual(await openClaimStillMergeable({github:gh,claim,pr}),{ok:false,reason:'strict-branch'});
 await assert.rejects(requireOpenClaimBase({github:gh,claim,pr,branch:'research'}),/Canonical branch advanced; rebase and sign a new claim/);
 // A registered claim on a strict track is released exactly as before.
 const {calls,options}=expireOptions(gh,{claim,pr});
 assert.equal(await expireStaleUnmergedClaim(options),true);
 assert.equal(calls.filter(c=>Array.isArray(c)&&c[0]==='release').length,1);
 // On the exact base, strictness is irrelevant and no rule read happens.
 gh.calls.length=0;
 gh.state.head=B0;
 assert.deepEqual(await openClaimStillMergeable({github:gh,claim,pr}),{ok:true});
 assert.deepEqual(gh.calls,['branchHead']);
 gh.state.head=M1;
 // Transient rule-read failures propagate rather than expiring.
 const request=gh.request;gh.request=async url=>{if(url.startsWith('/rules/'))throw Error('GitHub 503');return request(url);};
 const failing=expireOptions(gh,{claim,pr});
 await assert.rejects(expireStaleUnmergedClaim(failing.options),/GitHub 503/);
 assert.deepEqual(failing.calls,[]);
});

// ---------------------------------------------------------------------------
// ResearchV5 split checkout: workflows run the review checkout's worker and
// verifier against an older pinned protocol checkout (OPEN_MATH_VERIFIER_DIR).
// ---------------------------------------------------------------------------
const REVIEW_ROOT=fileURLToPath(new URL('../',import.meta.url));
const VERIFIER_KEY='0x'+'31'.repeat(32);
const gitBlob=bytes=>createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

function pinnedProtocolCheckout(dir){
 fs.mkdirSync(path.join(dir,'contracts'),{recursive:true});
 fs.mkdirSync(path.join(dir,'github'));
 fs.writeFileSync(path.join(dir,'contracts/research_v5.py'),'# pinned ResearchV5 contract source\n');
 // A pre-ancestor-snapshot verifier: running it at all is the regression.
 fs.writeFileSync(path.join(dir,'github/open-verify.mjs'),"throw Error('must not run old verifier');\n");
 const git=(...args)=>execFileSync('git',['-c','user.name=t','-c','user.email=t@example.test','-c','commit.gpgsign=false',...args],{cwd:dir,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 git('init','-q');git('add','-A');git('commit','-q','-m','pinned protocol');
 return git('rev-parse','HEAD');
}

function splitCheckoutWorld(t){
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'split-checkout-'));
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 const protocolRoot=path.join(tmp,'protocol'),problemDir=path.join(tmp,'problem'),mocks=path.join(tmp,'mocks');
 fs.mkdirSync(protocolRoot);fs.mkdirSync(path.join(problemDir,'.open-math'),{recursive:true});fs.mkdirSync(mocks);
 const protocolCommit=pinnedProtocolCheckout(protocolRoot);
 const {policy,policyHash}=problemFixture(),policyBytes=json(policy);
 const deployment={protocolVersion:5,problem:policy.problem,repository:policy.repository,branch:policy.branch,chainId:61999,
  contract:'0x'+commit('9'),codeHash:sha256(fs.readFileSync(path.join(protocolRoot,'contracts/research_v5.py'))),
  origin:'https://example.test',verifier:privateKeyToAccount(VERIFIER_KEY).address,executor:'0x'+commit('2'),
  windowSeconds:300,minimumGitHubAccountAgeDays:30,appId:1,verifierAppId:2,legacyLedgers:[],policyHash};
 const writeDescriptor=commitPin=>fs.writeFileSync(path.join(problemDir,'.open-math/open.json'),json({schemaVersion:5,id:policy.problem,
  repository:policy.repository,branch:'research',configBranch:'main',protocol:{repository:'MuncleUscles/pnp.fun',commit:commitPin},
  policy:{path:'.open-math/open-policy.json',sha256:sha256(policyBytes)}}));
 const writeDeployment=d=>fs.writeFileSync(path.join(problemDir,'.open-math/open-deployment.json'),json(d));
 fs.writeFileSync(path.join(problemDir,'.open-math/open-policy.json'),policyBytes);
 writeDescriptor(protocolCommit);writeDeployment(deployment);
 return {tmp,protocolRoot,problemDir,mocks,protocolCommit,deployment,writeDescriptor,writeDeployment};
}

// GitHub at api.github.com: the live research head M1 is one merge ahead of the
// signed base B0; PR 7 adds a static research note directly on B0.
async function splitCheckoutGitHub(problem,{protocolCommit}){
 const B0=commit('b'),H=commit('c'),M1=commit('d'),PR=7,COMMENT=7001,login='note-author';
 const slug='ancestor-note',notePath=`research/notes/${slug}.md`,recordPath=`research/submissions/${slug}.json`;
 const note=Buffer.from('# Ancestor note\n\nA static research note signed on an ancestor of the live research head.\n');
 const record=Buffer.from(json({schema_version:3,problem:'p-vs-np',kind:'research-note',title:'An ancestor-base research note',
  claim:'This note is signed on a canonical ancestor of the live research branch head and must still be admitted.',
  novelty:'It exercises ancestor-snapshot admission through the split review and protocol checkouts.',prior_art:[],
  research_direction:'Split checkout regression',provenance:{mode:'extension',sources:[],
   discovery_basis:'This pilot checks repository context only; no claim of a globally novel mathematical discovery is made.'},
  evidence:{kind:'research-note',artifact_path:notePath,reproduce:'Read the exact note and follow each stated assumption and implication.'},
  dependencies:[],attribution:{wallet:contributor.address,contributions:'I wrote the note and documented its limitations.'},
  limitations:'This is a reviewed argument, not a formal Lean proof or a solution to P versus NP.'}));
 const readme={path:'README.md',mode:'100644',type:'blob',sha:gitBlob(Buffer.from('readme'))};
 const research={path:'research',mode:'040000',type:'tree',sha:commit('e')};
 const entry=(p,bytes)=>({path:p,mode:'100644',type:'blob',sha:gitBlob(bytes)});
 const merged=[entry('research/submissions/merged.json',Buffer.from('{}')),entry('research/notes/merged.md',Buffer.from('m'))];
 const trees={[commit('1')]:[readme,research],[commit('2')]:[readme,research,entry(recordPath,record),entry(notePath,note)],[commit('3')]:[readme,research,...merged]};
 const claim={version:4,domain:problem.deployment.origin,chainId:61999,problem:'p-vs-np',repository:problem.deployment.repository,
  pr:PR,head:H,base:B0,branch:'research',contract:problem.deployment.contract,policy:problem.policyHash,
  submission_path:recordPath,submission_hash:sha256(record),wallet:contributor.address,
  nonce:'8'.repeat(32),expires:Date.parse(CREATED)+300000,protocol_commit:protocolCommit};
 const envelope={claim,signature:await contributor.signMessage({message:message(claim)})};
 const comment={id:COMMENT,user:{id:AUTHOR},created_at:CREATED,updated_at:CREATED,
  issue_url:`https://api.github.com/repos/${claim.repository}/issues/${PR}`,
  body:[`Open-Mathematics-Claim: ${digest(claim)}`,'```json',JSON.stringify(envelope,null,2),'```'].join('\n')};
 const repo=`/repos/${claim.repository}`;
 const routes={
  [`${repo}/pulls/${PR}`]:{number:PR,state:'open',merged:false,draft:false,mergeable:true,user:{id:AUTHOR,login},
   head:{sha:H},base:{ref:'research',sha:B0,repo:{full_name:claim.repository}}},
  [`${repo}/issues/comments/${COMMENT}`]:comment,
  [`${repo}/git/ref/heads/research`]:{object:{type:'commit',sha:M1}},
  [`${repo}/rules/branches/research?per_page=100`]:[],
  [`${repo}/compare/${B0}...${M1}`]:{status:'ahead',ahead_by:1,behind_by:0,merge_base_commit:{sha:B0}},
  [`${repo}/git/commits/${B0}`]:{sha:B0,tree:{sha:commit('1')},parents:[]},
  [`${repo}/git/commits/${H}`]:{sha:H,tree:{sha:commit('2')},parents:[{sha:B0}]},
  [`${repo}/git/commits/${M1}`]:{sha:M1,tree:{sha:commit('3')},parents:[{sha:B0},{sha:commit('f')}]},
  [`/users/${login}`]:{id:AUTHOR,login,type:'User',created_at:'2020-01-01T00:00:00Z'},
 };
 for(const [sha,tree] of Object.entries(trees))routes[`${repo}/git/trees/${sha}?recursive=1`]={sha,truncated:false,tree};
 for(const bytes of [record,note])routes[`${repo}/git/blobs/${gitBlob(bytes)}`]={sha:gitBlob(bytes),encoding:'base64',content:bytes.toString('base64'),size:bytes.length};
 return {claim,envelope,routes,M1,COMMENT};
}

// The verifier child runs with a scrubbed environment, so a wrapper "node" preloads
// fetch and Studio stubs; nothing reaches the network.
function mockVerifierNode(mocks,routes){
 const routesFile=path.join(mocks,'routes.json'),runtime=path.join(mocks,'runtime.mjs');
 fs.writeFileSync(routesFile,JSON.stringify(routes));
 fs.writeFileSync(runtime,`import {loadOpenProblem,openNativeConfiguration} from ${JSON.stringify(new URL('../src/open-research.mjs',import.meta.url).href)};
export const clientFor=()=>({getChainId:async()=>61999});
export async function read(client,contract,method){
 if(method==='get_config')return openNativeConfiguration(loadOpenProblem(process.env.OPEN_MATH_PROBLEM_DIR));
 throw Error('unexpected Studio read '+method);
}
`);
 fs.writeFileSync(path.join(mocks,'hooks.mjs'),`export async function resolve(specifier,context,next){
 if(specifier==='./runtime.mjs'&&context.parentURL?.endsWith('/github/open-verify.mjs'))return {url:${JSON.stringify('file://'+runtime)},shortCircuit:true};
 return next(specifier,context);
}
`);
 fs.writeFileSync(path.join(mocks,'preload.mjs'),`import fs from 'node:fs';
import {register} from 'node:module';
register(${JSON.stringify('file://'+path.join(mocks,'hooks.mjs'))});
const routes=JSON.parse(fs.readFileSync(${JSON.stringify(routesFile)},'utf8'));
globalThis.fetch=async url=>{
 const u=new URL(String(url));
 if(u.origin!=='https://api.github.com')throw Error('unexpected network '+u.origin);
 const body=routes[u.pathname+u.search];
 return body===undefined?new Response('{}',{status:404}):new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}});
};
`);
 const node=path.join(mocks,'node');
 fs.writeFileSync(node,`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --import ${JSON.stringify(path.join(mocks,'preload.mjs'))} "$@"\n`,{mode:0o755});
 return node;
}

test('ResearchV5 split checkout: review verifier admits an ancestor-base note against the pinned protocol checkout',async t=>{
 const world=splitCheckoutWorld(t);
 const problem=loadOpenProblem(world.problemDir);
 const {claim,envelope,routes,COMMENT}=await splitCheckoutGitHub(problem,world);
 const node=mockVerifierNode(world.mocks,routes);
 const saved={execPath:process.execPath,...Object.fromEntries(['GITHUB_REF','GITHUB_TOKEN','VERIFIER_SIGNING_KEY'].map(k=>[k,process.env[k]]))};
 t.after(()=>{
  process.execPath=saved.execPath;
  for(const k of ['GITHUB_REF','GITHUB_TOKEN','VERIFIER_SIGNING_KEY'])saved[k]===undefined?delete process.env[k]:process.env[k]=saved[k];
 });
 process.execPath=node;
 Object.assign(process.env,{GITHUB_REF:'refs/heads/main',GITHUB_TOKEN:'test-token',VERIFIER_SIGNING_KEY:VERIFIER_KEY});
 const candidate={envelope,commentId:COMMENT,createdAt:CREATED};
 // The review checkout is a different directory from the pinned protocol checkout.
 assert.notEqual(world.protocolRoot,REVIEW_ROOT);
 const attestation=await verifierRun(problem,candidate,world.protocolRoot);
 assert.equal(attestation.evidence.worker_commit,claim.protocol_commit);
 assert.equal(attestation.evidence.worker_commit,world.protocolCommit);
 assert.equal(attestation.evidence.base,claim.base);
 assert.equal(attestation.evidence.evidence_kind,'research-note');
 assert.equal(attestation.evidence.claim_digest,digest(claim));
 assert.equal(attestation.claimDigest,digest(claim));
 assert.equal(attestation.verifier,world.deployment.verifier);
 // The child verified OPEN_MATH_VERIFIER_DIR, not its own checkout, against codeHash and the pin.
 world.writeDeployment({...world.deployment,codeHash:'0'.repeat(64)});
 await assert.rejects(verifierRun(loadOpenProblem(world.problemDir),candidate,world.protocolRoot),/Proof verifier rejected: .*deployed contract source mismatch/);
 world.writeDeployment(world.deployment);
 world.writeDescriptor(commit('a'));
 await assert.rejects(verifierRun(loadOpenProblem(world.problemDir),candidate,world.protocolRoot),/Proof verifier rejected: .*refresh tools to the pinned protocol commit/);
});
