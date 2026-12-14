// Dispatch inputs are not in the Actions runs list. Only a successful gate
// step for this exact input distinguishes a deployment from a failed-run retry.
import {execFileSync} from 'node:child_process';
import {isCommit,parseProblemJSON,readProblemFile,sha256,stableJSON} from '../src/problem.mjs';
import {gitBlobSha} from './evidence-file.mjs';

export const DEPLOYMENT_GATE='Confirm deployment catch-up';
export function deploymentCatchup(event){
 const inputs=event?.inputs;
 return inputs?.recover_run==='deployment'&&(!Object.hasOwn(inputs,'comment_id')||inputs.comment_id==='')&&
  Object.keys(inputs).every(key=>key==='recover_run'||key==='comment_id');
}

/**
 * True once the track's configuration folder (`.open-math`: the pin, the policy, the
 * deployment, the wallet intake) on `branch` is no longer the tree `tree` this job read.
 * One request for the branch's root tree. Anything unreadable is false.
 */
export async function trackConfigChanged({github,branch,tree}){
 if(typeof tree!=='string'||!/^[0-9a-f]{40}$/.test(tree)||typeof branch!=='string'||!branch)return false;
 try{
  const listed=await github.request(`/git/trees/${encodeURIComponent(branch)}`);
  if(!Array.isArray(listed?.tree))return false;
  const current=listed.tree.find(entry=>entry?.path==='.open-math'&&entry.type==='tree')?.sha;
  return typeof current==='string'&&/^[0-9a-f]{40}$/.test(current)&&current!==tree;
 }catch{return false;}
}

const positive=n=>Number.isSafeInteger(n)&&n>0;
const researchPath='.github/workflows/research.yml';
const queueQuery=`query($owner:String!,$name:String!,$branch:String!,$pr:Int!,$descriptor:String!,$policy:String!,$deployment:String!,$wallet:String!){
 repository(owner:$owner,name:$name){
  nameWithOwner
  descriptor:object(expression:$descriptor){...on Blob{text isTruncated}}
  policy:object(expression:$policy){oid}
  deployment:object(expression:$deployment){...on Blob{text isTruncated}}
  wallet:object(expression:$wallet){...on Blob{text isTruncated}}
  pullRequests(states:OPEN,baseRefName:$branch,first:1){totalCount}
  pullRequest(number:$pr){
   number state isDraft mergeable baseRefName headRefOid
   comments(first:100){pageInfo{hasNextPage} nodes{databaseId body createdAt updatedAt author{...on User{databaseId}}}}
  }
 }
}`;

function manifest(blob){
 if(blob?.isTruncated!==false||typeof blob.text!=='string'||Buffer.byteLength(blob.text)>65536)
  throw Error('Expected a complete deployment manifest');
 return parseProblemJSON(Buffer.from(blob.text));
}

// A new worker pin must still accept this signature on the same ledger and
// intake. A direct comment lookup alone cannot prove the FIFO scan will see it.
async function covered({github,problem,selected,event,head,maxPulls}){
 const {descriptor,root}=problem,{claim,commentId,createdAt}=selected;
 const [owner,name]=github.repository.split('/');
 const files={policy:descriptor.policy.path,deployment:'.open-math/open-deployment.json',wallet:'.open-math/wallet-intake.json'};
 const paths=Object.fromEntries(Object.entries(files).map(([k,path])=>[k,head+':'+path]));
 const {repository:r}=await github.graphql(queueQuery,{owner,name,branch:claim.branch,pr:claim.pr,
  descriptor:head+':.open-math/open.json',...paths});
 if(r?.nameWithOwner!==github.repository||!positive(r.pullRequests?.totalCount)||
    !positive(maxPulls)||r.pullRequests.totalCount>maxPulls)return false;
 const policy=readProblemFile(root,files.policy);
 if(r.policy?.oid!==gitBlobSha(policy)||sha256(policy)!==problem.policyHash)return false;
 const next=manifest(r.descriptor);
 const {commit,previousCommits:pins,...origin}=next.protocol;
 if(!isCommit(commit)||!Array.isArray(pins)||!pins.every(isCommit)||new Set([commit,...pins]).size!==pins.length+1||
    !pins.includes(descriptor.protocol.commit)||!pins.includes(claim.protocol_commit)||
    stableJSON(origin)!==stableJSON({repository:descriptor.protocol.repository})||
    stableJSON({...next,protocol:descriptor.protocol})!==stableJSON(descriptor))return false;
 // Rotation rewrites exactly one pin in each manifest. Bind both ends to
 // their own descriptor before comparing every other field, including policy.
 for(const [name,key] of [['deployment','protocolCommit'],['wallet','clientCommit']]){
  const before=parseProblemJSON(readProblemFile(root,files[name])),after=manifest(r[name]);
  if(before[key]!==descriptor.protocol.commit||after[key]!==commit||
     stableJSON({...before,[key]:commit})!==stableJSON(after))return false;
 }
 const pr=r.pullRequest;
 if(pr?.number!==claim.pr||pr.state!=='OPEN'||pr.isDraft!==false||pr.mergeable!=='MERGEABLE'||
    pr.headRefOid!==claim.head||pr.baseRefName!==claim.branch||pr.comments?.pageInfo?.hasNextPage!==false)return false;
 const comments=pr.comments.nodes.filter(c=>c.databaseId===commentId);
 return comments.length===1&&comments[0].body===event.comment.body&&comments[0].createdAt===createdAt&&
  comments[0].updatedAt===createdAt&&comments[0].author?.databaseId===event.comment.user.id;
}

async function pendingDeployment(github,run,head){
 const {jobs,total_count}=await github.request('/actions/runs/'+run.id+'/jobs?per_page=5');
 if(total_count!==2||jobs.length!==2||!jobs.every(job=>positive(job.id)&&job.run_id===run.id&&
   job.run_attempt===1&&job.head_sha===head&&job.head_branch==='main'))return false;
 const gate=jobs.find(j=>j.name==='gate'),process=jobs.find(j=>j.name==='process');
 return gate?.status==='completed'&&gate.conclusion==='success'&&
  gate.steps.some(s=>s.name===DEPLOYMENT_GATE&&s.status==='completed'&&s.conclusion==='success')&&
  process?.status==='pending'&&process.conclusion===null&&process.runner_id===null&&
  (process.runner_name===null||process.runner_name==='')&&(process.steps===null||Array.isArray(process.steps)&&!process.steps.length);
}

// A report can precede its index update. Always look up the candidate itself.
// A verifying entry on a different PR can be an old wallet checkpoint. Confirm
// it has no registration or attestation before leaving it in the queue.
export async function clearEvidence({readEvidence,selected,problem,allowAuditHold=false}){
 const index=await readEvidence('index.json'),d=problem.deployment;
 if(!Array.isArray(index?.entries)||await readEvidence('reports/'+selected.id+'.json')!=null)return false;
 let checked=0;
 for(const entry of index.entries){
  if(!entry||typeof entry.id!=='string'||entry.id===selected.id||entry.commentId===selected.commentId||
     typeof entry.contract!=='string'||entry.repository!==d.repository||entry.chainId!==d.chainId)return false;
  if(entry.contract.toLowerCase()!==d.contract.toLowerCase())continue;
  if(entry.registrationPendingSince||entry.creditDueAt!==undefined)return false;
  if(entry.needsResume===false&&['rejected','credited','invalid','expired'].includes(entry.status))continue;
  // The selector already excludes a dependency audit until explicit review.
  // Leave it untouched. Only a different, unregistered PR with an empty
  // journal can coexist with a cold selection. Deployment handoff stays strict.
  const audit=allowAuditHold&&entry.status==='dependency-audit-pending'&&entry.needsResume===false;
  if((!audit&&entry.status!=='verifying')||!positive(entry.pr)||!positive(entry.commentId)||entry.pr===selected.claim.pr||++checked>4)return false;
  const report=await readEvidence('reports/'+entry.id+'.json');
  if(report?.id!==entry.id||report.status!==entry.status||report.commentId!==entry.commentId||
     audit&&(report.operatorStop||report.blockedConsensus||report.temporaryFailure||report.completedAt)||
     report.contract!==d.contract||report.chainId!==d.chainId||report.repository!==d.repository||
     report.pr!==entry.pr||report.registrationPendingSince||report.record||report.attestation||
     report.evidenceJSON!==undefined||stableJSON(report.transactions)!=='{}')return false;
 }
 return true;
}

const localTree=root=>execFileSync('git',['rev-parse','HEAD:.open-math'],{cwd:root,encoding:'utf8',stdio:'pipe'}).trim();

// Under the executor lock only. The caller selected the original signed,
// funded comment afresh. A missing, stale or ambiguous signal keeps the work.
export async function deploymentSuccessor({github,problem,event,selected,env,readEvidence,maxPulls,
 treeOf=localTree,now=Date.now}){
 try{
  const {repository}=github,{deployment:d}=problem,branch=problem.descriptor.configBranch;
  if(env.GITHUB_JOB!=='process'||env.GITHUB_RUN_ATTEMPT!=='1'||env.GITHUB_EVENT_NAME!=='issue_comment'||
     env.GITHUB_WORKFLOW_REF!==repository+'/'+researchPath+'@refs/heads/main'||!isCommit(env.GITHUB_SHA)||
     d.protocolVersion!==6||d.repository!==repository||branch!=='main'||event?.repository?.full_name!==repository||
     !positive(Number(env.GITHUB_RUN_ID))||event.inputs||event.action!=='created'||!event.issue?.pull_request||!event.comment?.body?.startsWith('Open-Mathematics-Claim: ')||
     !positive(event.comment.user?.id)||event.sender?.id!==event.comment.user.id||event.issue.user?.id!==event.comment.user.id||
     !positive(selected?.commentId)||selected.commentId!==event.comment.id||selected.claim.pr!==event.issue.number||
     event.comment.created_at!==selected.createdAt||event.comment.updated_at!==selected.createdAt||
     selected.claim.repository!==repository||selected.claim.branch!==d.branch||
     selected.retryHash||selected.recoveryOnly||selected.claim.policy!==problem.policyHash)return;
  if(!await trackConfigChanged({github,branch,tree:treeOf(problem.root)}))return;
  const head=await github.branchHead(branch);
  if(!isCommit(head)||head===env.GITHUB_SHA)return;
  const listed=await github.request('/actions/workflows/research.yml/runs?status=pending&event=workflow_dispatch&per_page=10');
  if(!Array.isArray(listed?.workflow_runs)||listed.total_count!==listed.workflow_runs.length)return;
  const candidates=listed.workflow_runs.filter(r=>positive(r.id)&&r.id>Number(env.GITHUB_RUN_ID)&&
   r.run_attempt===1&&r.status==='pending'&&r.event==='workflow_dispatch'&&r.path===researchPath&&
   r.head_branch===branch&&r.head_sha===head&&r.repository?.full_name===repository&&r.head_repository?.full_name===repository&&
   r.display_title==='Automatic research recovery'&&Date.parse(r.created_at)>Date.parse(selected.createdAt)&&
   Date.parse(r.created_at)<=now()&&now()-Date.parse(r.created_at)<24*3600_000);
  if(candidates.length!==1)return;
  const [run]=candidates;
  if(!await covered({github,problem,event,selected,head,maxPulls}))return;
  if(!await clearEvidence({readEvidence,selected,problem}))return;
  if(await github.branchHead(branch)===head&&await pendingDeployment(github,run,head))return run.id;
 }catch{/* This optimization never changes what ordinary selection may do. */}
}
