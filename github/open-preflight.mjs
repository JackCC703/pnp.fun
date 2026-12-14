#!/usr/bin/env node
// Hosted zero-wallet PR preflight ("Open-Mathematics-Check").
// On claim-first tracks the unsigned formal path ends at static diagnostics.
// Only the funded pre-verifier and research worker run Lean on those submissions.
// Never uses VERIFIER_SIGNING_KEY / EXECUTOR_SIGNING_KEY and never registers on-chain.
import {intakeSummary,intakeMode,probeEnabled,staticIntake} from '../src/formal-intake.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {GitHub} from '../src/github.mjs';
import {requiresSubmittedClaim,STATIC_PREFLIGHT_TITLE} from '../src/hosted-lean.mjs';
import {fetchGitHubIdentity} from '../src/github-identity.mjs';
import {decodeOpenSubmission,openSubmissionBlobs,shouldRequireSubmissionLicense,validateOpenArtifactBytes} from '../src/open-research.mjs';
import {isCanonicalAncestor,pathsAbsentFromTree,readCommitTree,requiresUpToDateBranch} from '../src/canonical-ancestor.mjs';
import {estimateBundleRisks,policyEthlibLint,policyNoSelfDefsInStatement} from '../src/full-lean.mjs';
import {botComment,loadWorkflowOpenProblem,openTrackScope} from './open-select.mjs';
import {finishFormalIntake,resolveOpenDependencies,validateBundleDeps,writeOpenDependencyManifest,openVerifierFailure,nativeRatchetConfig,runIsolatedRatchet} from './open-verify.mjs';
import {MAX_RATCHET_ARTIFACT,ratchetBeats} from '../src/ratchet.mjs';
import {createOpenNativeReader,isUnknownContribution} from '../scripts/open-agent.mjs';
import {readEvidenceFile} from './evidence-file.mjs';
import {assertNoteAllowance,creditedIndexIds,loadCreditedRecords,NOTE_LIMIT_WARNING} from '../src/note-cap.mjs';

const PROTOCOL_ROOT=process.env.OPEN_MATH_VERIFIER_DIR||fileURLToPath(new URL('../',import.meta.url));
export const PREFLIGHT_MARKER='<!-- open-mathematics-preflight -->';
export const PREFLIGHT_CHECK_NAME='open-mathematics/preflight';
export const MAX_PREFLIGHTS_PER_HOUR=8;
// Anti-spam cap on raw trigger comments when slots are counted from check runs.
export const MAX_PREFLIGHT_TRIGGERS_PER_HOUR=25;

export function parsePreflightTrigger(body){
 if(typeof body!=='string'||body.length>500)return null;
 const match=/^Open-Mathematics-Check(?::\s*([a-f0-9]{7,40}))?\s*$/i.exec(body.trim());
 if(!match)return null;
 return {requestedHead:match[1]?match[1].toLowerCase():null};
}

// With checkRuns, only published (non-cancelled) preflight check runs consume a slot, so a
// trigger that died before publishing its check run (GitHub 500, runner loss) is free.
// Without checkRuns (legacy callers), trigger comments are counted directly.
export function enforcePreflightRateLimit(comments,{prAuthorId,repoOwner,checkRuns=null,now=Date.now()}={}){
 const windowStart=now-3600*1000;
 const recent=Array.isArray(comments)?comments.filter(c=>{
  if(!c||typeof c.body!=='string'||!parsePreflightTrigger(c.body))return false;
  if(repoOwner&&String(c.user?.login||'').toLowerCase()===repoOwner.toLowerCase())return false;
  if(prAuthorId&&c.user?.id!==prAuthorId)return false;
  const t=Date.parse(c.created_at||'');
  return Number.isFinite(t)&&t>=windowStart;
 }):[];
 if(Array.isArray(checkRuns)){
  if(recent.length>MAX_PREFLIGHT_TRIGGERS_PER_HOUR)
   throw Error(`Rate limit exceeded: at most ${MAX_PREFLIGHT_TRIGGERS_PER_HOUR} Open-Mathematics-Check trigger comments per hour per PR.`);
  // Each preflight publishes a separate in_progress run and one completed run; count completed ones.
  const runs=checkRuns.filter(r=>r&&r.status==='completed'&&r.conclusion!=='cancelled'&&Date.parse(r.started_at||r.completed_at||'')>=windowStart);
  if(runs.length>=MAX_PREFLIGHTS_PER_HOUR)
   throw Error(`Rate limit exceeded: at most ${MAX_PREFLIGHTS_PER_HOUR} Open-Mathematics-Check preflight runs per hour per PR.`);
  return;
 }
 if(recent.length>MAX_PREFLIGHTS_PER_HOUR){
  throw Error(`Rate limit exceeded: at most ${MAX_PREFLIGHTS_PER_HOUR} Open-Mathematics-Check preflight runs per hour per PR.`);
 }
}

// All (not only latest) preflight check runs on this head; github.checks() uses filter=latest.
export async function preflightCheckRunHistory(github,head){
 if(!/^[a-f0-9]{40}$/.test(head||''))throw Error('Invalid check head');
 const result=await github.request(`/commits/${head}/check-runs?check_name=${encodeURIComponent(PREFLIGHT_CHECK_NAME)}&filter=all&per_page=100`);
 if(!Array.isArray(result?.check_runs))throw Error('Check-run list required');
 return result.check_runs.filter(r=>r?.name===PREFLIGHT_CHECK_NAME);
}

export function preflightArtifactLimit(kind,policyVersion=6){
 return kind==='ratchet'?MAX_RATCHET_ARTIFACT:kind==='research-note'?12000:(policyVersion>=7?262144:32768);
}

async function readImmutableBlob(github,sha,maximum){
 const b=await github.request(`/git/blobs/${sha}`);
 const encodedLimit=Math.ceil(maximum/3)*4;
 if(b.sha!==sha||b.encoding!=='base64'||typeof b.content!=='string'||
    b.content.length>encodedLimit+Math.ceil(encodedLimit/30)+4||
    !Number.isSafeInteger(b.size)||b.size<1||b.size>maximum)
  throw Error(`Bounded immutable Git blob required (maximum ${maximum} bytes)`);
 const bytes=Buffer.from(b.content,'base64');
 const actual=createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
 if(bytes.length!==b.size||actual!==sha)throw Error('Immutable blob hash mismatch');
 return bytes;
}

export async function inspectPreflightPR(options){
 return inspectPreflightSnapshot(await options.github.pr(options.prNumber),options);
}

async function inspectPreflightSnapshot(pr,{github,problem,prNumber,requestedHead=null,commentUser=null,now=Date.now()}){
 const d=problem.deployment,repoOwner=d.repository.split('/')[0];
 if(pr.state!=='open'||pr.merged||pr.base?.ref!==d.branch||pr.base?.repo?.full_name!==d.repository)
  throw Error(`PR #${prNumber} must be an open pull request targeting ${d.repository}:${d.branch}`);
 if(pr.draft===true)
  throw Error(`PR #${prNumber} is marked as Draft; mark it ready for review (\`gh pr ready ${prNumber}\`) before running preflight or signing a claim`);
 if(commentUser){
  const isOwner=String(commentUser.login||'').toLowerCase()===repoOwner.toLowerCase();
  if(!isOwner&&commentUser.id!==pr.user?.id)
   throw Error('Only the PR author (or repository owner) can trigger Open-Mathematics-Check');
 }
 if(requestedHead&&!String(pr.head?.sha||'').toLowerCase().startsWith(requestedHead))
  throw Error(`PR head changed to ${String(pr.head?.sha||'').slice(0,12)}; comment Open-Mathematics-Check for the current head`);
 if(pr.mergeable===false)
  throw Error(`PR #${prNumber} conflicts with ${d.branch}; rebase onto upstream/${d.branch} (and rename a duplicate slug) first.`);
 const canonicalBase=await github.branchHead(d.branch);
 if(pr.base.sha!==canonicalBase&&!await isCanonicalAncestor(github,pr.base.sha,canonicalBase))
  throw Error(`PR base (${pr.base.sha.slice(0,12)}) is not within the last 250 commits of canonical ${d.branch} (${canonicalBase.slice(0,12)}). Rebase onto upstream/${d.branch} first.`);
 await fetchGitHubIdentity({github,authorId:pr.user.id,login:pr.user.login,at:now,minimumAgeDays:d.minimumGitHubAccountAgeDays});

 const comments=await github.request(`/issues/${prNumber}/comments?per_page=100`);
 let checkRuns=null;
 try{checkRuns=await preflightCheckRunHistory(github,pr.head.sha);}catch{}
 enforcePreflightRateLimit(comments,{prAuthorId:pr.user.id,repoOwner,checkRuns,now});

 // The signed base is the contribution commit's parent: any of the last 250 canonical commits.
 const head=await github.commit(pr.head.sha);
 if(head.sha!==pr.head.sha||head.parents?.length!==1||!/^[a-f0-9]{40}$/.test(head.parents[0]?.sha||''))
  throw Error('PR must be one contribution commit directly on a canonical research commit');
 const signedBase=head.parents[0].sha;
 if(signedBase!==canonicalBase&&await requiresUpToDateBranch(github,d.branch))
  throw Error(`PR commit parent (${signedBase.slice(0,12)}) is behind canonical ${d.branch} (${canonicalBase.slice(0,12)}) and this track requires up-to-date branches. Rebase onto upstream/${d.branch} first.`);
 if(!await isCanonicalAncestor(github,signedBase,canonicalBase))
  throw Error(`PR commit parent (${signedBase.slice(0,12)}) is not within the last 250 commits of canonical ${d.branch} (${canonicalBase.slice(0,12)}). Rebase onto upstream/${d.branch} first.`);
 const base=await github.commit(signedBase);
 if(base.sha!==signedBase)throw Error('Immutable head/base commit binding required');
 const [tree,baseTree]=await Promise.all([
  github.request(`/git/trees/${head.tree.sha}?recursive=1`),
  github.request(`/git/trees/${base.tree.sha}?recursive=1`),
 ]);
 if(tree.truncated!==false||baseTree.truncated!==false)throw Error('Complete immutable Git tree required');
 const submissionEntry=tree.tree.find(e=>{
  if(!/^research\/submissions\/[a-z0-9][a-z0-9-]{0,63}\.json$/.test(e.path))return false;
  const prior=baseTree.tree.find(b=>b.path===e.path);
  return !prior||prior.sha!==e.sha;
 });
 if(!submissionEntry)throw Error('PR must add one new research/submissions/<slug>.json file on current research base');
 const files=openSubmissionBlobs({claim:{base:signedBase,submission_path:submissionEntry.path},tree,baseTree,head});
 if(canonicalBase!==signedBase&&!pathsAbsentFromTree(await readCommitTree(github,canonicalBase),[submissionEntry.path,files.artifactPath]))
  throw Error(`Submission slug already exists on canonical ${d.branch}: rename ${submissionEntry.path} and its artifact to a new unique slug.`);
 // The record decides the artifact limit: ratchet artifacts (Policy v8) may be up to 48 MiB.
 const recordBytes=await readImmutableBlob(github,files.submissionSha,16000);
 const parsedRecord=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(recordBytes));
 const submission=decodeOpenSubmission(recordBytes,{wallet:parsedRecord.attribution?.wallet,problem,requireLicense:shouldRequireSubmissionLicense(problem)});
 if(submission.evidence.artifact_path!==files.artifactPath)throw Error('Submission artifact_path differs from changed artifact file');
 const artifactBytes=await readImmutableBlob(github,files.artifactSha,preflightArtifactLimit(submission.evidence.kind,problem.policy.version));
 const artifactText=validateOpenArtifactBytes(artifactBytes,submission.evidence.kind,{policyVersion:problem.policy.version,ethlibLint:policyEthlibLint(problem.policy)});
 const bundle=submission.evidence.kind==='formal'?JSON.parse(artifactText):null;
 if(bundle)validateBundleDeps(bundle,submission.dependencies.map(dep=>dep.id),problem.policy.version);
 const diagnostics=bundle?estimateBundleRisks(bundle,{policyVersion:problem.policy.version,noSelfDefsInStatement:policyNoSelfDefsInStatement(problem.policy),ethlibLint:policyEthlibLint(problem.policy)}):null;
 const staticCheck=[6,7].includes(problem.policy.version)?staticIntake(bundle):undefined;
 if(staticCheck?.message)diagnostics.warnings.push({code:'intake-static',message:staticCheck.message});
 return {
  staticCheck,
  pr,
  signedBase,
  recordPath:submissionEntry.path,
  artifactPath:files.artifactPath,
  recordBytes,
  artifactBytes,
  artifactText,
  submission,
  bundle,
  diagnostics,
  existingComments:comments,
 };
}

// Zero-gas enforcement of the contract's one-credited-note-per-account rule.
// Only records the native contract confirms as credited count.
export async function assertPreflightNoteAllowance({github,problem,authorId,readRecord,readIndex=()=>readEvidenceFile(github,'index.json')}){
 const entries=(await readIndex())?.data?.entries||[];
 const records=await loadCreditedRecords({ids:creditedIndexIds(entries,{inScope:openTrackScope(problem.deployment),limit:0}),readRecord,skipError:isUnknownContribution});
 assertNoteAllowance({evidenceKind:'research-note',authorId,records});
}

export async function syncPreflightComment({github,prNumber,body,comments=null}){
 const list=comments||await github.request(`/issues/${prNumber}/comments?per_page=100`);
 const existing=Array.isArray(list)?list.find(c=>botComment(c)&&c.body.includes(PREFLIGHT_MARKER)):null;
 if(existing?.id){
  await github.request(`/issues/comments/${existing.id}`,{method:'PATCH',body:{body}});
  return existing.id;
 }
 const created=await github.request(`/issues/${prNumber}/comments`,{method:'POST',body:{body}});
 return created?.id??null;
}

export function formatPreflightComment({pr,recordPath,status,elapsedSeconds=null,formalStatementBytes=null,estimatedEvidenceBytes=null,verifiedDependencies=[],diagnostics=null,error=null,runUrl=null,ratchet=null,intake=null}){
 const shortHead=String(pr.head?.sha||'').slice(0,12);
 const runPart=runUrl?` · [Actions run](${runUrl})`:'';
 const warnLines=(diagnostics?.warnings||[]).map(w=>`- **Static warning (\`${w.code}\`):** ${w.message}`).join('\n');
 const warnSection=warnLines?`\n\n#### Static Risk Notes\n${warnLines}`:'';

 if(status==='static-only'){
  return `${PREFLIGHT_MARKER}
### Static checks only · head \`${shortHead}\`

**Lean has not run.** The PR layout and submission files passed static validation.${runPart}
Check the proof locally with \`pnp check ${recordPath} --lean\`. For hosted verification, sign this revision with \`pnp sign ${pr.number} ${recordPath}\`, post the signed claim on this PR and run \`pnp submit COMMENT_ID --send\` with that comment's ID. The worker checks the proof after the wallet request is finalized.${warnSection}
`;
 }
 if(status==='running'&&ratchet){
  return `${PREFLIGHT_MARKER}
### Preflight Check Running · head \`${shortHead}\`

Running the pinned isolated \`${ratchet.checker}\` ratchet checker for \`${ratchet.id}\` on \`${recordPath}\` (**zero wallet signature or Studio gas used**, hard cap **26 min**)${runPart}.
`;
 }
 if(status==='running'){
  return `${PREFLIGHT_MARKER}
### Preflight Check Running · head \`${shortHead}\`

Running the exact isolated Lean 4.36 + 6-checker + \`32,768\`-byte statement check on \`${recordPath}\` (**zero wallet signature or Studio gas used**, typically **2–5 min**, hard cap **18m 20s**)${runPart}.${warnSection}
`;
 }
 if(status==='pass'||status==='note-pass'||status==='ratchet-pass'){
  const metrics=status==='ratchet-pass'
   ?`- **Ratchet checker:** Passed (\`${ratchet.checker}\`, equivalence to reference \`${String(ratchet.reference_hash).slice(0,12)}\`)\n- **Metric:** **${ratchet.metric} = ${ratchet.metric_value}** (${ratchet.direction}; live best **${ratchet.best}**, required step **${ratchet.min_step_delta}**)\n- **Elapsed checker time:** **${elapsedSeconds}s**\n- **Note:** another merged rung can still move the frontier before your claim is reviewed; the worker re-checks the live best.`
   :status==='pass'
   ?`- **6-checker verification:** Passed (\`leanchecker\`, \`leanchecker-paranoid\`, \`lean4lean\`, \`nanoda\`, \`con-leche\`, \`con-ron\`)\n- **Elapsed verifier time:** **${elapsedSeconds}s** / 1,100s limit\n- **Rendered \`formal_statement\` size:** **${formalStatementBytes} / 32,768 bytes**${formalStatementBytes>22000?' *(approaching limit — keep concise if extending)*':''}\n- **Estimated native evidence size:** **~${estimatedEvidenceBytes} / 65,536 bytes**\n- **Verified proof-body dependencies:** ${verifiedDependencies.length?verifiedDependencies.map(id=>`\`${id}\``).join(', '):'none'}`
   :`- **Research note format check:** Passed (notes are reviewed on merit by GenLayer Studio; no Lean kernel stage)\n- **Research-note limit:** ${NOTE_LIMIT_WARNING}`;
  return `${PREFLIGHT_MARKER}
### Preflight Passed — Ready to Sign & Submit · head \`${shortHead}\`

${metrics}${runPart}${intakeSummary(intake)?'\n\n'+intakeSummary(intake):''}

#### Next step (sign & submit this exact revision)
\`\`\`sh
pnp sign ${pr.number} ${recordPath} > /tmp/public-claim.txt
CLAIM_URL=$(gh pr comment ${pr.number} --repo ${pr.base.repo.full_name} --body-file /tmp/public-claim.txt)
COMMENT_ID=\${CLAIM_URL##*#issuecomment-}
pnp submit "$COMMENT_ID" --send
\`\`\`${warnSection}
`;
 }
 return `${PREFLIGHT_MARKER}
### Preflight Failed (No Claim Signed · 0 Studio Gas Spent) · head \`${shortHead}\`

${elapsedSeconds!==null?`- **Elapsed time before stop:** **${elapsedSeconds}s** / ${ratchet?'1,560':'1,100'}s limit\n`:''}- **What to do next:** Fix the issue below, push a new commit to this PR, and comment \`Open-Mathematics-Check\` (or run \`pnp preflight ${pr.number} --wait\`) again before signing any claim.${runPart}

\`\`\`text
${String(error||'Preflight failed').slice(0,2600)}
\`\`\`${warnSection}
`;
}

/** Prepare a ratchet preflight: the native config must equal the reviewed policy entry. */
export async function prepareRatchetPreflight({problem,inspected,prNumber,readNative,tempRoot,repository}){
 const {config,best}=await nativeRatchetConfig({problem,submission:inspected.submission,readNative});
 const workDir=fs.mkdtempSync(path.join(tempRoot,'open-preflight-work-'));
 const artifactPath=path.join(workDir,'artifact.json');
 fs.writeFileSync(artifactPath,inspected.artifactBytes,{mode:0o600});
 return {kind:'ratchet',prNumber,
  pr:{number:inspected.pr.number,head:{sha:inspected.pr.head.sha},base:{sha:inspected.pr.base.sha,repo:{full_name:repository}}},
  recordPath:inspected.recordPath,artifactPath,artifactSha256:createHash('sha256').update(inspected.artifactBytes).digest('hex'),
  config,best:String(best),
  ratchet:{id:config.id,checker:config.checker,metric:config.metric,direction:config.direction,reference_hash:config.reference_hash,min_step_delta:config.min_step_delta,best:String(best)}};
}

/** Run the pinned ratchet checker on the exact prepared bytes and publish the outcome. */
export async function verifyRatchetPreflight({github,plan,runUrl,run=runIsolatedRatchet,now=Date.now}){
 const started=now();
 const ratchet={...plan.ratchet};
 try{
  const artifactBytes=fs.readFileSync(plan.artifactPath);
  if(createHash('sha256').update(artifactBytes).digest('hex')!==plan.artifactSha256)throw Error('Prepared ratchet artifact changed');
  const {verifierResult}=run({artifactBytes,config:plan.config});
  const elapsedSeconds=Math.max(1,Math.round((now()-started)/1000));
  ratchet.metric_value=verifierResult.ratchet.metric_value;
  if(!ratchetBeats(plan.config,ratchet.metric_value,plan.best))
   throw Object.assign(Error(`Ratchet ${plan.config.metric} ${ratchet.metric_value} does not beat the live best ${plan.best} by ${plan.config.min_step_delta}`),{elapsedSeconds});
  const passBody=formatPreflightComment({pr:plan.pr,recordPath:plan.recordPath,status:'ratchet-pass',elapsedSeconds,runUrl,ratchet});
  await syncPreflightComment({github,prNumber:plan.prNumber,body:passBody});
  await publishPreflightCheckRun(github,{headSha:plan.pr.head.sha,status:'completed',conclusion:'success',
   title:`Ratchet preflight passed (${plan.config.metric} = ${ratchet.metric_value} · ${elapsedSeconds}s)`,summary:passBody,detailsUrl:runUrl});
  return {status:'pass',metric_value:ratchet.metric_value};
 }catch(error){
  const elapsedSeconds=error.elapsedSeconds??Math.max(1,Math.round((now()-started)/1000));
  const failBody=formatPreflightComment({pr:plan.pr,recordPath:plan.recordPath,status:'fail',elapsedSeconds,error:error.message,runUrl,ratchet});
  await syncPreflightComment({github,prNumber:plan.prNumber,body:failBody}).catch(()=>{});
  await publishPreflightCheckRun(github,{headSha:plan.pr.head.sha,status:'completed',conclusion:'failure',
   title:'Ratchet preflight failed',summary:failBody,detailsUrl:runUrl});
  throw error;
 }
}

function writeGitHubOutput(entries){
 const out=process.env.GITHUB_OUTPUT;
 if(!out)return;
 for(const [k,v] of Object.entries(entries))fs.appendFileSync(out,`${k}=${v}\n`);
}

async function publishPreflightCheckRun(github,{headSha,status,conclusion,title,summary,detailsUrl}){
 try{
  await github.request('/check-runs',{method:'POST',body:{
   name:PREFLIGHT_CHECK_NAME,
   head_sha:headSha,
   status,
   ...(conclusion?{conclusion}:{}),
   ...(detailsUrl?{details_url:detailsUrl}:{}),
   output:{title,summary:String(summary).slice(0,60000)},
  }});
 }catch(err){
  console.warn('Could not publish open-mathematics/preflight check-run:',err.message);
 }
}

// The diagnostic check run must never be confused with verified proof evidence.
export async function finishStaticPreflight({github,repository,inspected,runUrl}){
 if(inspected.submission.evidence.kind!=='formal'||!requiresSubmittedClaim(repository))return false;
 const {pr,recordPath,diagnostics,existingComments}=inspected;
 const body=formatPreflightComment({pr,recordPath,diagnostics,status:'static-only',runUrl});
 await syncPreflightComment({github,prNumber:pr.number,body,comments:existingComments});
 await publishPreflightCheckRun(github,{headSha:pr.head.sha,status:'completed',conclusion:'neutral',
  title:STATIC_PREFLIGHT_TITLE,summary:body,detailsUrl:runUrl});
 return true;
}

// A queued request can outlive its revision. Fail that job without publishing
// a check or overwriting the preflight comment for a different revision.
export async function reportPreflightFailure({github,prNumber,pr,requestedHead,error,runUrl}){
 const head=pr?.head?.sha;
 if(!head||(requestedHead&&!head.toLowerCase().startsWith(requestedHead)))return;
 const current=await github.pr(prNumber).catch(()=>null);
 if(current?.head?.sha!==head)return;
 const body=formatPreflightComment({pr,recordPath:'research/submissions/<slug>.json',status:'fail',error:error.message,runUrl});
 await syncPreflightComment({github,prNumber,body}).catch(()=>{});
 await publishPreflightCheckRun(github,{headSha:head,status:'completed',conclusion:'failure',title:'Preflight rejected before Lean run',summary:body,detailsUrl:runUrl});
}

async function main(){
 const mode=process.argv.includes('--verify')?'verify':'prepare';
 const problem=loadWorkflowOpenProblem(process.env),d=problem.deployment;
 const github=new GitHub({repository:d.repository,token:process.env.GITHUB_TOKEN});
 const tempRoot=process.env.RUNNER_TEMP||os.tmpdir();
 const planFile=path.join(tempRoot,'open-preflight-plan.json');
 const runUrl=process.env.GITHUB_RUN_ID?`https://github.com/${d.repository}/actions/runs/${process.env.GITHUB_RUN_ID}`:null;

 if(mode==='prepare'){
  const event=process.env.GITHUB_EVENT_PATH?JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH,'utf8')):{};
  let prNumber=Number(process.env.PR_NUMBER||0),requestedHead=null,commentUser=null;
  if(event.issue?.pull_request&&event.comment){
   const parsed=parsePreflightTrigger(event.comment.body);
   if(!parsed){writeGitHubOutput({ready:'false',needs_lean:'false',needs_ratchet:'false'});return;}
   prNumber=Number(event.issue.number);
   requestedHead=parsed.requestedHead;
   commentUser=event.comment.user;
  }
  if(!Number.isSafeInteger(prNumber)||prNumber<1)throw Error('Valid PR number required for preflight');
  let pr=null;
  try{
   pr=await github.pr(prNumber);
   const inspected=await inspectPreflightSnapshot(pr,{github,problem,prNumber,requestedHead,commentUser});
   if(await finishStaticPreflight({github,repository:d.repository,inspected,runUrl})){
    writeGitHubOutput({ready:'false',needs_lean:'false',needs_ratchet:'false'});
    return;
   }
   const native=createOpenNativeReader(problem);
   const resolved=await resolveOpenDependencies({
    problem,submission:inspected.submission,artifactText:inspected.artifactText,github,
    readRecord:id=>native('get',[id]),readInheritance:id=>native('get_inheritance',[id]),
   });
   if(inspected.submission.evidence.kind==='research-note'){
    await assertPreflightNoteAllowance({github,problem,authorId:inspected.pr.user.id,readRecord:id=>native('get',[id])});
    const body=formatPreflightComment({pr:inspected.pr,recordPath:inspected.recordPath,status:'note-pass',runUrl});
    await syncPreflightComment({github,prNumber,body,comments:inspected.existingComments});
    await publishPreflightCheckRun(github,{headSha:inspected.pr.head.sha,status:'completed',conclusion:'success',title:'Research-note format verified',summary:body,detailsUrl:runUrl});
    writeGitHubOutput({ready:'true',needs_lean:'false',needs_ratchet:'false'});
    return;
   }
   if(inspected.submission.evidence.kind==='ratchet'){
    const plan=await prepareRatchetPreflight({problem,inspected,prNumber,readNative:native,tempRoot,repository:d.repository});
    fs.writeFileSync(planFile,JSON.stringify(plan,null,2),{mode:0o600});
    const runningBody=formatPreflightComment({pr:inspected.pr,recordPath:inspected.recordPath,status:'running',runUrl,ratchet:plan.ratchet});
    await syncPreflightComment({github,prNumber,body:runningBody,comments:inspected.existingComments});
    await publishPreflightCheckRun(github,{headSha:inspected.pr.head.sha,status:'in_progress',title:`Running isolated ${plan.ratchet.checker} ratchet preflight`,summary:runningBody,detailsUrl:runUrl});
    writeGitHubOutput({ready:'true',needs_lean:'false',needs_ratchet:'true'});
    return;
   }
   const workDir=fs.mkdtempSync(path.join(tempRoot,'open-preflight-work-'));
   const bundlePath=path.join(workDir,'candidate.json');
   fs.writeFileSync(bundlePath,inspected.artifactBytes,{mode:0o600});
   const manifestPath=writeOpenDependencyManifest(workDir,resolved);
   fs.writeFileSync(planFile,JSON.stringify({
    prNumber,
    pr:{number:inspected.pr.number,head:{sha:inspected.pr.head.sha},base:{sha:inspected.pr.base.sha,repo:{full_name:d.repository}}},
    recordPath:inspected.recordPath,
    artifactBytesLength:inspected.artifactBytes.length,
    formalV2:inspected.bundle?.version===2&&[6,7].includes(problem.policy.version),
    submissionKind:inspected.submission.kind,staticCheck:inspected.staticCheck,
    declaredDependencies:inspected.submission.dependencies.map(dep=>dep.id),
    diagnostics:inspected.diagnostics,
    bundlePath,
    manifestPath,
   },null,2),{mode:0o600});
   const runningBody=formatPreflightComment({pr:inspected.pr,recordPath:inspected.recordPath,status:'running',diagnostics:inspected.diagnostics,runUrl});
   await syncPreflightComment({github,prNumber,body:runningBody,comments:inspected.existingComments});
   await publishPreflightCheckRun(github,{headSha:inspected.pr.head.sha,status:'in_progress',title:'Running isolated 6-checker preflight (~2–5m)',summary:runningBody,detailsUrl:runUrl});
   writeGitHubOutput({ready:'true',needs_lean:'true',needs_ratchet:'false'});
  }catch(error){
   await reportPreflightFailure({github,prNumber,pr,requestedHead,error,runUrl});
   writeGitHubOutput({ready:'false',needs_lean:'false',needs_ratchet:'false'});
   throw error;
  }
  return;
 }

 const plan=JSON.parse(fs.readFileSync(planFile,'utf8'));
 if(plan.kind==='ratchet'){await verifyRatchetPreflight({github,plan,runUrl});return;}
 if(requiresSubmittedClaim(d.repository))throw Error('Use a submitted claim for hosted Lean verification.');
 const started=Date.now();
 try{
  const run=spawnSync('python3',[
   '-B',path.join(PROTOCOL_ROOT,'scripts/verify_open.py'),
   '--bundle',plan.bundlePath,
   '--dependencies',plan.manifestPath,
   '--policy',path.join(problem.root,problem.descriptor.policy.path),
   '--policy-hash',problem.policyHash,
   '--repository',d.repository,
   '--head',plan.pr.head.sha,
   '--base',plan.pr.base.sha,
   '--protocol-commit',problem.descriptor.protocol.commit,
  ],{
   cwd:PROTOCOL_ROOT,encoding:'utf8',
   timeout:problem.policy.version>=7?2520000:problem.policy.version>=6?1260000:120000,
   maxBuffer:250000,
   env:{PATH:process.env.PATH,TRUSTED_LEAN_IMAGE:process.env.TRUSTED_LEAN_IMAGE,OPEN_INTAKE_TRIVIAL:intakeMode('trivial'),
    OPEN_INTAKE_PROBE_SECONDS:process.env.OPEN_INTAKE_PROBE_SECONDS,OPEN_RUN_INTAKE_PROBE:probeEnabled(process.env)?'1':'0'},
  });
  const elapsedSeconds=Math.max(1,Math.round((Date.now()-started)/1000));
  if(run.status!==0)throw Object.assign(Error(openVerifierFailure(run)),{elapsedSeconds});
  const output=JSON.parse(run.stdout);
  if(plan.formalV2)await finishFormalIntake({github,problem,submission:{kind:plan.submissionKind},result:output,staticCheck:plan.staticCheck,
   readCredited:id=>createOpenNativeReader(problem)('get',[id])});
  const formalStatementBytes=Buffer.byteLength(output.formal_statement||'','utf8');
  const onChainProofBytes=problem.policy.version>=7&&plan.artifactBytesLength>32768?1500:plan.artifactBytesLength;
  const estimatedEvidenceBytes=onChainProofBytes+formalStatementBytes+3000;
  const usedSet=new Set(output.proof_body_uses||[]);
  const unused=plan.declaredDependencies.filter(id=>!usedSet.has(id));
  if(unused.length){
   throw Object.assign(Error(`Declared dependency not referenced in reduced proof term (proof_body_uses): ${unused.join(', ')}. Either use the dependency directly in your proof or remove it from dependencies.`),{elapsedSeconds});
  }
  if(estimatedEvidenceBytes>65536){
   throw Object.assign(Error(`Combined on-chain evidence (${onChainProofBytes} B) + rendered formal_statement (${formalStatementBytes} B) + metadata exceeds the 65,536-byte contract limit.`),{elapsedSeconds});
  }
  const passBody=formatPreflightComment({
   pr:plan.pr,recordPath:plan.recordPath,status:'pass',elapsedSeconds,
   formalStatementBytes,estimatedEvidenceBytes,verifiedDependencies:output.proof_body_uses||[],
   diagnostics:plan.diagnostics,intake:output.intake,runUrl,
  });
  await syncPreflightComment({github,prNumber:plan.prNumber,body:passBody});
  await publishPreflightCheckRun(github,{
   headSha:plan.pr.head.sha,status:'completed',conclusion:'success',
   title:`6-checker preflight passed (${elapsedSeconds}s · ${formalStatementBytes} / 32,768 B statement)`,
   summary:passBody,detailsUrl:runUrl,
  });
 }catch(error){
  const elapsedSeconds=error.elapsedSeconds??Math.max(1,Math.round((Date.now()-started)/1000));
  const failBody=formatPreflightComment({
   pr:plan.pr,recordPath:plan.recordPath,status:'fail',elapsedSeconds,
   diagnostics:plan.diagnostics,error:error.message,runUrl,
  });
  await syncPreflightComment({github,prNumber:plan.prNumber,body:failBody}).catch(()=>{});
  await publishPreflightCheckRun(github,{
   headSha:plan.pr.head.sha,status:'completed',conclusion:'failure',
   title:'6-checker preflight failed',summary:failBody,detailsUrl:runUrl,
  });
  throw error;
 }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(fs.realpathSync(process.argv[1])).href){
 main().catch(err=>{console.error(err.message);process.exitCode=1;});
}
