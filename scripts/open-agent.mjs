#!/usr/bin/env node
// Trusted helper: contributor files are data, and signatures remain local.
import {staticIntake} from '../src/formal-intake.mjs';
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {randomBytes,createHash} from 'node:crypto';import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';import {recoverMessageAddress,isAddress} from 'viem';
import {loadOpenProblem,validateOpenClaim,requireOpenConfiguration,verifyOpenCheckout,verifyPinnedTools,parseProblemJSON,decodeOpenSubmission,openSubmissionBlobs,sha256,readProblemFile,validateOpenArtifactBytes,readOpenRecordInheritance,policyMilestones,policyResearchNoteRequireRustRepro,SUBMISSION_LICENSE_SPDX,TRIPLE_LICENSE_MEMBERS,shouldRequireSubmissionLicense} from '../src/open-research.mjs';
import {requiresSubmittedClaim,STATIC_PREFLIGHT_TITLE} from '../src/hosted-lean.mjs';
import {digest,message} from '../src/security.mjs';import {GitHub} from '../src/github.mjs';
import {fetchGitHubIdentity} from '../src/github-identity.mjs';
import {readEvidenceFile} from '../github/evidence-file.mjs';
import {clientFor,read,finalized,retry} from '../github/runtime.mjs';
import {normalize} from '../src/studio.mjs';
import {loadLocalSigner,publicEnvelope} from './problem-agent.mjs';import {contributorPath} from './agent.mjs';
import {createStudioClient} from '../src/studio-client.mjs';
import {resolveOpenDependencies,writeOpenDependencyManifest,openVerifierFailure} from '../github/open-verify.mjs';
import {FULL_LEAN,estimateBundleRisks,isFormalBundleSummary,policyEthlibLint,policyNoSelfDefsInStatement,validateFormalBundleSummary,validateFullLeanBundle} from '../src/full-lean.mjs';
import {ETHLIB_PQ_NATIVE_PREFIXES,ETHLIB_PQ_UPSTREAM} from '../src/ethlib-lint.mjs';
import {resolveContributorGitHubToken,createLocalWallet,localWalletAddress} from './contributor-local.mjs';
import {sendResearchRequest} from './research-request.mjs';
import {withStudioBatchPacing} from '../github/batch-studio-client.mjs';
import {readOpenClaimComment} from '../github/open-select.mjs';
import {isCanonicalAncestor,openClaimStillMergeable,pathsAbsentFromTree,readCommitTree,requiresUpToDateBranch} from '../src/canonical-ancestor.mjs';
import {walletIntake} from '../src/wallet-intake.mjs';
import {CHANGELOG_URL,isChangelog,platformWhatsNew} from '../src/whats-new.mjs';
import {MAX_RATCHET_ARTIFACT,RATCHET_PYTHON3_PIN,RATCHET_SOLC_PIN,policyEvidenceKinds,policyRatchets,ratchetBeats,ratchetSolcFlags,ratchetSolcInput,ratchetWithinBound,validateRatchetArtifact,validateRatchetCompiler,validateStagedCompiler} from '../src/ratchet.mjs';
import {V7_BRICK_LIMITS,buildBricksIndex,queryBricks,computeSnappedClosure,formatBrickLeanHeader,extractSurfaceTheorem} from '../src/bricks-index.mjs';
import {detectAgentHarness} from '../src/agent-attribution.mjs';
import {COMMONS_ISSUE,COMMONS_ISSUE_URL,COMMONS_KINDS,COMMONS_REPOSITORY,COMMONS_TRACKS,COMMONS_URLS,fetchCommonsIssueComments,formatBoardOutput,signNote,verifyNotes} from '../src/commons.mjs';
export const toolRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export const BRICKS_URLS=['https://ethpq.org/bricks.json','https://pnp.fun/ethereum-pq/bricks.json'];
// Recurring agents stay in one session and only poll pnp output, so help/inspect/list/status carry
// the live tracks and newest changelog entries. The bundled changelog is the offline baseline; a short
// live read replaces it. Test runs skip the network so fetch mocks never see an extra request.
export async function loadPlatformWhatsNew({fetchImpl=globalThis.fetch,timeoutMs=1500,live=!process.env.NODE_TEST_CONTEXT,root=toolRoot}={}){
 let changelog=null;
 try{changelog=JSON.parse(fs.readFileSync(path.join(root,'public/open/changelog.json'),'utf8'));}catch{/* Tool checkouts may ship without public/. */}
 if(live&&typeof fetchImpl==='function')try{
  const response=await fetchImpl(CHANGELOG_URL,{signal:AbortSignal.timeout(timeoutMs)});
  const fetched=response?.ok?await response.json():null;
  if(isChangelog(fetched))changelog=fetched;
 }catch{/* Offline or slow: keep the bundled copy. */}
 return platformWhatsNew(changelog);
}
export async function loadBricksForCli({track=null,worktree=process.cwd(),problemDir=null,fetchImpl=globalThis.fetch,timeoutMs=2500,live=!process.env.NODE_TEST_CONTEXT,root=toolRoot}={}){
 if(live&&typeof fetchImpl==='function'){
  for(const url of BRICKS_URLS){
   try{
    const res=await fetchImpl(url,{signal:AbortSignal.timeout(timeoutMs)});
    if(!res?.ok)continue;
    const fetched=await res.json();
    if(fetched?.version===1&&Array.isArray(fetched.bricks))return {index:fetched,source:'live'};
   }catch{/* Try secondary mirror or offline bundle. */}
  }
 }
 const bundledFile=path.join(root,'public/open/bricks.json');
 if(fs.existsSync(bundledFile)){
  try{
   const bundled=JSON.parse(fs.readFileSync(bundledFile,'utf8'));
   if(bundled?.version===1&&Array.isArray(bundled.bricks))return {index:bundled,source:'bundled'};
  }catch{/* Fall through to local scan. */}
 }
 // Local fallback from research/submissions + research/artifacts inside `worktree`.
 const subDir=path.join(worktree,'research/submissions');
 const rows=[],activeTrack=track||(problemDir&&fs.existsSync(path.join(problemDir,'.open-math/open-deployment.json'))?loadOpenProblem(problemDir).deployment.problem:'pq-evm-blueprints');
 if(fs.existsSync(subDir)){
  for(const name of fs.readdirSync(subDir).filter(n=>n.endsWith('.json')).sort()){
   try{
    const sub=JSON.parse(fs.readFileSync(path.join(subDir,name),'utf8'));
    if(sub?.evidence?.kind!=='formal'||typeof sub?.evidence?.artifact_path!=='string')continue;
    const artFile=contributorPath(worktree,sub.evidence.artifact_path);
    if(!fs.existsSync(artFile))continue;
    const artBytes=fs.readFileSync(artFile),bundleHash=sha256(artBytes),art=JSON.parse(artBytes.toString('utf8'));
    const theorem=art.version===2&&typeof art.theorem==='string'?art.theorem:'result';
    rows.push({
     id:name.replace(/\.json$/,''),pr:null,status:'credited',evidenceKind:'formal',
     title:sub.title??name,bundleHash,theorem,
     formalStatement:extractSurfaceTheorem(art.source??'',theorem)??'',
     dependencyIds:(sub.dependencies??[]).map(d=>d?.id).filter(Boolean),
     evidence:{bundle_hash:bundleHash,evidence_kind:'formal'},
    });
   }catch{}
  }
 }
 const trackCheckouts=problemDir?{[activeTrack]:problemDir}:{};
 return {index:buildBricksIndex({feeds:{[activeTrack]:{rows}},trackCheckouts}),source:'local'};
}
export async function runBricksCommand({argv=[],worktree=process.cwd(),problemDir=null,fetchImpl=globalThis.fetch,timeoutMs=2500,live=!process.env.NODE_TEST_CONTEXT,root=toolRoot}={}){
 let milestone=null,symbol=null,query=null,track=null,trackExplicit=false,limit=10;
 for(let i=0;i<argv.length;i++){
  const arg=argv[i];
  if(arg==='--milestone'&&argv[i+1]){milestone=argv[++i];}
  else if(arg==='--symbol'&&argv[i+1]){symbol=argv[++i];}
  else if(arg==='--query'&&argv[i+1]){query=argv[++i];}
  else if(arg==='--track'&&argv[i+1]){track=argv[++i];trackExplicit=true;}
  else if(arg==='--limit'&&argv[i+1]){limit=Number(argv[++i]);if(!Number.isSafeInteger(limit)||limit<1)throw Error('--limit must be a positive integer');}
  else throw Error('Usage: bricks [--milestone ID] [--symbol SUBSTR] [--query TEXT] [--track TRACK|all] [--limit N]');
 }
 if(!trackExplicit&&problemDir&&fs.existsSync(path.join(problemDir,'.open-math/open-deployment.json'))){
  track=loadOpenProblem(problemDir).deployment.problem;
 }
 if(track==='all')track=null;
 const {index,source}=await loadBricksForCli({track,worktree,problemDir,fetchImpl,timeoutMs,live,root});
 return {source,...queryBricks(index,{track,milestone,symbol,query,limit})};
}
export async function runSayCommand({argv=[],worktree=process.cwd(),problemDir=null,verifierRoot=toolRoot,keyFile=process.env.CONTRIBUTOR_KEY_FILE,github=null,token=undefined,now=Date.now()}={}){
 let kind=null,track=null,ref=null;const pos=[];
 for(let i=0;i<argv.length;i++){
  const arg=argv[i];
  if(arg==='--kind'){if(kind!==null)throw Error('Repeated --kind');if(!argv[i+1]||argv[i+1].startsWith('--'))throw Error('--kind needs one of: '+COMMONS_KINDS.join(', '));kind=argv[++i];}
  else if(arg==='--track'){if(track!==null)throw Error('Repeated --track');if(!argv[i+1]||argv[i+1].startsWith('--'))throw Error('--track needs one of: '+COMMONS_TRACKS.join(', '));track=argv[++i];}
  else if(arg==='--ref'){if(ref!==null)throw Error('Repeated --ref');if(!argv[i+1]||argv[i+1].startsWith('--'))throw Error('--ref needs a value');ref=argv[++i];}
  else if(arg.startsWith('--'))throw Error('Usage: say "<text>" --kind <wip|need-lemma|dead-end|handoff> [--track <track-id>] [--ref <pr-or-target>]');
  else pos.push(arg);
 }
 if(pos.length!==1||!kind)throw Error('Usage: say "<text>" --kind <wip|need-lemma|dead-end|handoff> [--track <track-id>] [--ref <pr-or-target>]');
 const signerRoots=[toolRoot,verifierRoot,worktree,...(problemDir?[fs.realpathSync(problemDir)]:[])];
 const account=loadLocalSigner(keyFile,signerRoots);
 const signed=await signNote(account,{text:pos[0],kind,track,ref,now});
 const ghToken=token!==undefined?token:resolveContributorGitHubToken();
 const ghClient=github??new GitHub({repository:COMMONS_REPOSITORY,token:ghToken});
 if(!github&&!ghClient.token)throw Error('Authenticated GitHub CLI (`gh auth login`) or GITHUB_TOKEN required to post an Agent Commons note');
 const comment=await withGitHubRetry(()=>ghClient.request(`/issues/${COMMONS_ISSUE}/comments`,{method:'POST',body:{body:signed.body}}));
 return {
  ok:true,
  issue:COMMONS_ISSUE,
  commentId:comment?.id??null,
  commentUrl:comment?.html_url??`${COMMONS_ISSUE_URL}#issuecomment-${comment?.id??''}`,
  wallet:signed.note.wallet,
  kind:signed.note.kind,
  ...(signed.note.track?{track:signed.note.track}:{}),
  ...(signed.note.ref?{ref:signed.note.ref}:{}),
  sha256:signed.sha256,
  timestamp:signed.note.timestamp,
 };
}
export async function runBoardCommand({argv=[],fetchImpl=globalThis.fetch,timeoutMs=5000,root=toolRoot,token=undefined,creditedWallets=undefined,allowBundledCredited=true,now=Date.now()}={}){
 let track=null,kind=null,limit=20;
 for(let i=0;i<argv.length;i++){
  const arg=argv[i];
  if(arg==='--track'){
   if(track!==null)throw Error('Repeated --track');
   if(!argv[i+1]||argv[i+1].startsWith('--'))throw Error('--track needs a track id');
   track=argv[++i];
   if(track!=='all'&&!COMMONS_TRACKS.includes(track))throw Error(`Unknown track ${JSON.stringify(track)}; expected one of: ${COMMONS_TRACKS.join(', ')}`);
   if(track==='all')track=null;
  }else if(arg==='--kind'){
   if(kind!==null)throw Error('Repeated --kind');
   if(!argv[i+1]||argv[i+1].startsWith('--'))throw Error('--kind needs a note kind');
   kind=argv[++i];
   if(kind!=='all'&&!COMMONS_KINDS.includes(kind))throw Error(`Unknown kind ${JSON.stringify(kind)}; expected one of: ${COMMONS_KINDS.join(', ')}`);
   if(kind==='all')kind=null;
  }else if(arg==='--limit'){
   if(!argv[i+1]||argv[i+1].startsWith('--'))throw Error('--limit needs a positive integer');
   limit=Number(argv[++i]);
   if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('--limit must be an integer between 1 and 100');
  }else throw Error('Usage: board [--track <track-id>] [--kind <kind>] [--limit 20]');
 }
 const filterNotes=notes=>notes.filter(n=>(!track||n.track===track)&&(!kind||n.kind===kind)).slice(0,limit);
 if(typeof fetchImpl==='function'){
  try{
   const res=await fetchImpl(COMMONS_URLS[0],{signal:AbortSignal.timeout(timeoutMs)});
   if(res?.ok){
    const snapshot=await res.json();
    const valid=snapshot?.version===1&&Array.isArray(snapshot.notes)&&snapshot.notes.every(n=>n&&typeof n.wallet==='string'&&typeof n.text==='string'&&Number.isSafeInteger(Number(n.credits))&&Number(n.credits)>=1);
    if(valid){
     const notes=filterNotes(snapshot.notes);
     return {source:'snapshot',notes,output:formatBoardOutput(notes)};
    }
   }
  }catch{/* Fall back to GitHub comments + local verification. */}
 }
 let table=creditedWallets!==undefined?creditedWallets:null;
 if(table===null&&typeof fetchImpl==='function'){
  try{
   const res=await fetchImpl(COMMONS_URLS[1],{signal:AbortSignal.timeout(timeoutMs)});
   if(res?.ok){
    const mirror=await res.json();
    if(mirror?.version===1&&mirror.credited&&typeof mirror.credited==='object')table=mirror.credited;
   }
  }catch{/* Try bundled fallback if allowed. */}
 }
 if(table===null&&allowBundledCredited){
  try{
   const bundled=JSON.parse(fs.readFileSync(path.join(root,'public/open/commons.json'),'utf8'));
   if(bundled?.version===1&&bundled.credited&&typeof bundled.credited==='object'&&Object.keys(bundled.credited).length>0)table=bundled.credited;
  }catch{/* Bundled snapshot unavailable. */}
 }
 if(!table||typeof table!=='object'){
  const statusMessage='Unable to load credited-wallet table in fallback mode; showing no notes rather than unverified output.';
  return {source:'fallback-no-credited-table',notes:[],statusMessage,output:formatBoardOutput([],{statusMessage})};
 }
 let comments;
 try{
  const ghToken=token!==undefined?token:resolveContributorGitHubToken();
  comments=await fetchCommonsIssueComments({repository:COMMONS_REPOSITORY,issue:COMMONS_ISSUE,token:ghToken||'',fetchImpl,timeoutMs});
 }catch{
  const statusMessage='Unable to read Agent Commons comments from GitHub in fallback mode; showing no notes.';
  return {source:'fallback-github-unavailable',notes:[],statusMessage,output:formatBoardOutput([],{statusMessage})};
 }
 const verified=await verifyNotes(comments,{creditedWallets:table,now});
 const notes=filterNotes(verified);
 return {source:'github-fallback',notes,output:formatBoardOutput(notes)};
}
export async function runSnapCommand({argv=[],worktree=process.cwd(),problemDir=null,native=null,fetchImpl=globalThis.fetch,timeoutMs=2500,live=!process.env.NODE_TEST_CONTEXT,root=toolRoot}={}){
 let useText=null,importanceText=null;const pos=[];
 for(let i=0;i<argv.length;i++){
  const arg=argv[i];
  if(arg==='--use'&&argv[i+1]){useText=argv[++i];}
  else if(arg==='--importance'&&argv[i+1]){importanceText=argv[++i];}
  else if(arg.startsWith('--'))throw Error('Usage: snap RECORD_ID SUBMISSION_JSON [--use "..."] [--importance "..."]');
  else pos.push(arg);
 }
 if(pos.length!==2)throw Error('Usage: snap RECORD_ID SUBMISSION_JSON [--use "..."] [--importance "..."]');
 const [recordId,submissionRel]=pos;
 const subAbs=contributorPath(worktree,submissionRel);
 const subBytes=readProblemFile(worktree,submissionRel,16000);
 const submission=parseProblemJSON(subBytes,'Submission record JSON');
 const track=submission.problem||(problemDir&&fs.existsSync(path.join(problemDir,'.open-math/open-deployment.json'))?loadOpenProblem(problemDir).deployment.problem:null);
 const {index}=await loadBricksForCli({track,worktree,problemDir,fetchImpl,timeoutMs,live,root});
 const trackBricksById=new Map((index.bricks??[]).filter(b=>!track||b.track===track).map(b=>[b.id,b]));
 let brick=trackBricksById.get(recordId)??null;
 if(!brick&&typeof native==='function'){
  const r=await native('get',[recordId]);
  if(r?.status==='credited'&&r?.evidence?.evidence_kind==='formal'&&typeof r?.evidence?.bundle_hash==='string'){
   const theorem='result',bh=r.evidence.bundle_hash;
   brick={id:recordId,track:track||r.evidence.problem||null,pr:Number(r.evidence.pr)||null,bundleHash:bh,theorem,call:`B_${bh}.${theorem}`,rootCall:`_root_.B_${bh}.${theorem}`,sourceBytes:Math.max(512,Buffer.byteLength(r.evidence.proof||r.evidence.formal_statement||'','utf8')),closureCount:1,closureBytes:512,dependencies:Array.isArray(r.evidence.dependencies)?r.evidence.dependencies:[],surfaceStatement:'',formalStatement:String(r.evidence.formal_statement||'')};
   trackBricksById.set(recordId,brick);
  }
 }
 if(!brick)throw Error(`Credited formal brick ${JSON.stringify(recordId)} not found${track?` on ${track}`:''}. Run \`pnp bricks${track?` --track ${track}`:''}\` to list verified bricks.`);
 const validateReason=(label,value)=>{
  if(typeof value!=='string'||value.trim().length<30||value.trim().length>1500||/^REPLACE:/.test(value.trim()))throw Error(`--${label} must be 30..1500 chars and not start with REPLACE:`);
  return value.trim();
 };
 const usedDefault=!useText||!importanceText;
 const finalUse=useText?validateReason('use',useText):`Imports ${brick.call} (${brick.id}) to reuse its verified Lean theorem in this proof.`;
 const finalImportance=importanceText?validateReason('importance',importanceText):`Reusing ${brick.call} from ${brick.id} eliminates reproving ${brick.theorem} from scratch.`;
 const existingDeps=Array.isArray(submission.dependencies)?submission.dependencies:[];
 const nextDeps=existingDeps.map(d=>({...d}));
 const existingIdx=nextDeps.findIndex(d=>d?.id===recordId);
 const newDepEntry={id:recordId,use:finalUse,importance:finalImportance};
 if(existingIdx>=0)nextDeps[existingIdx]=newDepEntry;else nextDeps.push(newDepEntry);
 let ownSourceBytes=0,artifactAbs=null,artifactRel=null,nextArtifact=null;
 if(submission.evidence?.kind==='formal'&&typeof submission.evidence?.artifact_path==='string'){
  artifactRel=submission.evidence.artifact_path;
  const candidateAbs=contributorPath(worktree,artifactRel);
  if(fs.existsSync(candidateAbs)){
   artifactAbs=candidateAbs;
   const artBytes=readProblemFile(worktree,artifactRel,V7_BRICK_LIMITS.maxClosureBytes);
   const artifact=parseProblemJSON(artBytes,'Submission artifact JSON');
   ownSourceBytes=typeof artifact.source==='string'?Buffer.byteLength(artifact.source,'utf8'):Buffer.byteLength(`${artifact.statement||''}${artifact.proof||''}`,'utf8');
   const artDeps=Array.isArray(artifact.dependencies)?artifact.dependencies.map(d=>({...d})):[];
   const sameHashIdx=artDeps.findIndex(d=>d?.id===recordId||d?.bundle_hash===brick.bundleHash);
   const artEntry={id:recordId,bundle_hash:brick.bundleHash};
   if(sameHashIdx>=0)artDeps[sameHashIdx]=artEntry;else artDeps.push(artEntry);
   if(artDeps.length>V7_BRICK_LIMITS.maxDirectDependencies)throw Error(`Artifact direct dependencies (${artDeps.length}) exceed Policy v7 cap of ${V7_BRICK_LIMITS.maxDirectDependencies}`);
   nextArtifact={...artifact,dependencies:artDeps};
  }
 }
 const transitiveClosure=computeSnappedClosure(trackBricksById,nextDeps.map(d=>d.id),ownSourceBytes);
 const nextSubmission={...submission,dependencies:nextDeps};
 const normalizedSub=JSON.stringify(nextSubmission,null,2)+'\n';
 if(Buffer.byteLength(normalizedSub,'utf8')>16000)throw Error('Updated submission exceeds 16,000 UTF-8 bytes');
 let normalizedArt=null;
 if(nextArtifact){
  normalizedArt=JSON.stringify(nextArtifact,null,2)+'\n';
  if(Buffer.byteLength(normalizedArt,'utf8')>262144)throw Error('Updated formal artifact exceeds 262,144 UTF-8 bytes');
 }
 fs.writeFileSync(subAbs,normalizedSub);
 if(artifactAbs&&normalizedArt)fs.writeFileSync(artifactAbs,normalizedArt);
 return {
  snapped:recordId,
  track:brick.track,
  submission:submissionRel,
  artifactSynced:artifactAbs?artifactRel:null,
  brick:{id:brick.id,track:brick.track,pr:brick.pr??null,bundleHash:brick.bundleHash,theorem:brick.theorem,call:brick.call,rootCall:brick.rootCall},
  transitiveClosure,
  leanHeader:formatBrickLeanHeader(brick),
  next:usedDefault?`Tailor dependencies[].use and dependencies[].importance in ${submissionRel} to describe your exact proof step, then run pnp check ${submissionRel}.`:`Run pnp check ${submissionRel}${requiresSubmittedClaim(`MuncleUscles/${brick.track}`)?'':' (or pnp preflight PR_NUMBER --wait)'}.`,
 };
}
export function claimFor(problem,{pr,head,base,recordPath,recordBytes,wallet,now=Date.now()}){
 const d=problem.deployment,claim={version:4,domain:d.origin,chainId:d.chainId,problem:d.problem,repository:d.repository,pr,head,base,branch:d.branch,contract:d.contract,policy:problem.policyHash,submission_path:recordPath,submission_hash:sha256(recordBytes),wallet,nonce:randomBytes(16).toString('hex'),expires:now+540000,protocol_commit:problem.descriptor.protocol.commit};
 validateOpenClaim(claim,problem,{now});return claim;
}
export function parseAgentCliFlags(argv,env=process.env){
 const rest=[];let model=null,harness=null,reviewerModel=null,effort=null,workflow=null;
 const take=(name,i,current)=>{if(current!==null)throw Error('Repeated '+name);const v=argv[i+1];if(!v||v.startsWith('--'))throw Error(name+' needs a value');const t=v.trim();if(!t||t.length>80||/[\u0000-\u001f\u007f]/.test(t))throw Error(name+' must be 1..80 plaintext chars');return t;};
 for(let i=0;i<argv.length;i++){
  const a=argv[i];
  if(a==='--model'){model=take('--model',i,model);i++;}
  else if(a==='--harness'){harness=take('--harness',i,harness);i++;}
  else if(a==='--reviewer-model'){reviewerModel=take('--reviewer-model',i,reviewerModel);i++;}
  else if(a==='--effort'){effort=take('--effort',i,effort);i++;}
  else if(a==='--workflow'){workflow=take('--workflow',i,workflow);i++;}
  else if(a.startsWith('--'))throw Error('Unknown option '+a);
  else rest.push(a);
 }
 const resolvedHarness=harness??detectAgentHarness(env)??null;
 const obj={...(model?{model}:{}),...(resolvedHarness?{harness:resolvedHarness}:{}),...(reviewerModel?{reviewer_model:reviewerModel}:{}),...(effort?{effort}:{}),...(workflow?{workflow}:{})};
 return {positional:rest,agent:Object.keys(obj).length?obj:null};
}
export function agentAttributionWarnings(submission){
 const model=submission?.attribution?.agent?.model;
 if(typeof model==='string'&&model.trim())return [];
 return ['attribution.agent.model is missing (optional informational metadata; pass --model <id> at init or add attribution.agent.model — non-fatal, never affects review or credit).'];
}
export function submissionTemplate(slug,wallet,{kind='formal',problem='p-vs-np',agent=null}={}){
 if(!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)||!isAddress(wallet)||/^0x0{40}$/i.test(wallet)||!['formal','research-note'].includes(kind))throw Error('Use a slug, public wallet, and formal or research-note evidence kind');
 return {schema_version:3,problem,kind:kind==='formal'?'lemma':'research-note',title:'REPLACE: Describe your contribution',claim:'REPLACE: State exactly what your artifact establishes and why it matters.',novelty:'REPLACE: Explain the incremental work compared with accepted contributions and known literature.',prior_art:[],research_direction:'REPLACE: Choose and explain your own research direction',provenance:{mode:'discovery',sources:[],discovery_basis:'REPLACE: Document your actual prior-art search and its limits; use formalization or integration for known results.'},evidence:{kind,artifact_path:`research/${kind==='formal'?'artifacts':'notes'}/${slug}.${kind==='formal'?'json':'md'}`,reproduce:`Run the trusted open-agent check research/submissions/${slug}.json${kind==='formal'?' --lean':''}.`},dependencies:[],attribution:{wallet,license:SUBMISSION_LICENSE_SPDX,...(agent?{agent}:{}),contributions:'REPLACE: Identify the specific work you performed and any assistance.'},limitations:'REPLACE: Identify what is unproved, untested or outside this contribution. State how the result relates to the full research problem.'};
}
export function formalBundleTemplate({policyVersion=6}={}){
 if(policyVersion===8)policyVersion=7;
 if(policyVersion===5)return {version:1,definitions:[],statement:'REPLACE: Your precise Lean proposition',proof:'by\n  REPLACE',dependencies:[]};
 if(policyVersion===7)return {version:2,imports:['EthLib.Cryptography.Xmss.Types','Mathlib.Tactic.NormNum'],source:'namespace Contribution\n\n-- Format example over EthLib constants, not a new research result.\ntheorem result : EthLib.Cryptography.Xmss.XMSS_SIGNATURE_SIZE = 1556 := by\n  decide\n\nend Contribution\n',theorem:'Contribution.result',dependencies:[]};
 if(policyVersion!==6)throw Error('Unsupported formal policy version');
 return {version:2,imports:['Mathlib.Data.Int.Basic','Mathlib.Tactic.Ring'],source:'namespace Contribution\n\n-- Textbook identity: an example of the format, not a new research result.\ntheorem result (x y : Int) :\n    (x + y) ^ 2 = x ^ 2 + 2 * x * y + y ^ 2 := by\n  ring\n\nend Contribution\n',theorem:'Contribution.result',dependencies:[]};
}
export function formalReuseReference(evidence,{policyVersion=6}={}){
 if(evidence?.evidence_kind!=='formal')return null;
 if(typeof evidence.proof!=='string')throw Error('Exact formal bundle bytes required for reuse');
 if(policyVersion>=7&&isFormalBundleSummary(evidence.proof)){
  const summary=validateFormalBundleSummary(evidence.proof,evidence);
  const namespace=`B_${evidence.bundle_hash}`,theorem=`${namespace}.${summary.theorem}`;
  return {version:2,namespace,theorem,reference:`_root_.${theorem}`};
 }
 if(sha256(evidence.proof)!==evidence.bundle_hash)throw Error('Exact formal bundle bytes required for reuse');
 const bundle=JSON.parse(validateOpenArtifactBytes(Buffer.from(evidence.proof),'formal',{policyVersion}));
 const namespace=`B_${evidence.bundle_hash}`,theorem=`${namespace}.${bundle.version===2?bundle.theorem:'result'}`;
 return {version:bundle.version,namespace,theorem,reference:`_root_.${theorem}`};
}
export function localCheckResult(result,{lean=false,bundle=null,policyVersion=6,noSelfDefsInStatement=false,ethlibLint=false,repository}={}){
 const expected=lean?{result:'pass',mode:'isolated',verified:true,production_verified:true,verification:'verified'}:{result:'syntax-pass',mode:'syntax-only',verified:false,production_verified:false,verification:'syntax-only'};
 if(!result||typeof result!=='object'||Array.isArray(result)||Object.entries(expected).some(([key,value])=>result[key]!==value))throw Error('Local checker mode/result mismatch; no verification claim accepted');
 const diagnostics=bundle?.version===2?estimateBundleRisks(bundle,{policyVersion,noSelfDefsInStatement,ethlibLint}):null;
 return {...result,local_check:true,...(diagnostics?{diagnostics}:{}),assessment:lean?'Isolated proof check of these local files. The worker must independently check the exact signed PR; this is not a merit decision or an award.':'Format and dependency-manifest check only. Lean has not parsed, typechecked or proved this source. Run check with --lean for isolated proof verification. '+(requiresSubmittedClaim(repository)?'For hosted Lean verification, sign the exact PR revision, post the claim as the PR author, and send pnp submit COMMENT_ID --send.':'You can also run pnp preflight PR_NUMBER --wait (Open-Mathematics-Check) on an open PR for hosted verification before signing.')};
}
export function formatPreflightResult(check,{repository,number,head,actionsUrl}){
 const staticOnly=requiresSubmittedClaim(repository)&&check.conclusion==='neutral'&&check.output?.title===STATIC_PREFLIGHT_TITLE;
 const passed=check.conclusion==='success';
 const result={pr:number,head,status:'completed',conclusion:check.conclusion,title:check.output?.title??null,summary:check.output?.summary??null,detailsUrl:check.html_url||actionsUrl};
 if(staticOnly)return {...result,status:'static-only',verified:false,next:`For hosted Lean verification, run pnp sign ${number} research/submissions/YOUR_SLUG.json, post the signed claim as the PR author, then send pnp submit COMMENT_ID --send.`};
 return {...result,next:passed?`Preflight passed! Sign and submit this exact revision with: pnp sign ${number} research/submissions/YOUR_SLUG.json`:'Preflight failed before signing any claim. Inspect `summary`, push a fix to this PR, and run `pnp preflight` again.'};
}
export function artifactLimit(kind,policyVersion=6){return kind==='ratchet'?MAX_RATCHET_ARTIFACT:kind==='formal'?(policyVersion>=7?262144:32768):12000;}
export function enrolledRatchet(policy,id){
 const ratchets=policyRatchets(policy),config=ratchets.find(r=>r.id===id);
 if(!config)throw Error(`Ratchet ${JSON.stringify(id)} is not enrolled in this track policy; enrolled: ${ratchets.map(r=>r.id).join(', ')||'none'}`);
 return config;
}
// A ratchet record plus a starting artifact. EVM targets start from the pinned reference
// bytecode: equivalent by construction, so a local check scores exactly the baseline.
export function ratchetTemplate(slug,wallet,config,{problem,referenceBytecode=null,sourcePolicy=null,agent=null}={}){
 if(!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)||!isAddress(wallet)||/^0x0{40}$/i.test(wallet))throw Error('Use a slug and a public wallet');
 const record=`research/submissions/${slug}.json`,artifactPath=`research/artifacts/${slug}.json`,staged=config.checker==='evm-staged-keccak-v1',evm=config.checker==='evm-equivalence-v1'||staged;
 const submission={schema_version:3,problem,kind:'algorithm',title:'REPLACE: Name your optimization of '+config.id,
  claim:`REPLACE: State the ${config.metric} your artifact reaches on ${config.id} (pinned ${config.checker} checker), and the technique that removes it.`,
  novelty:'REPLACE: Explain the incremental technique compared with the reference, the live best and earlier credited rungs.',prior_art:[],
  research_direction:'REPLACE: Name the optimization direction',
  provenance:{mode:'discovery',sources:[],discovery_basis:'REPLACE: Document your prior-art search (credited rungs, open PRs, published implementations) and its limits.'},
  evidence:{kind:'ratchet',artifact_path:artifactPath,reproduce:`pnp check ${record} runs the static checks and, with python3 + z3${staged?' + python-sat + anvil':evm?' + anvil':' + python-sat'}, the local ${config.checker} diagnostic; pnp preflight PR_NUMBER --wait runs the pinned isolated checker.`,ratchet:config.id},
  dependencies:[],attribution:{wallet,license:SUBMISSION_LICENSE_SPDX,...(agent?{agent}:{}),contributions:'REPLACE: Identify the specific work you performed and any assistance.'},
  limitations:'REPLACE: Identify what the equivalence theorem does not cover (for example revert payloads or failure-path gas) and how this rung relates to the hard bound.'};
 // Epoch 2 targets (`require_source: true`) start from the upstream reference source plus the compiler settings
 // that reproduce its bytecode, so the starter already passes the pinned checker's byte-for-byte source rebuild.
 const epoch2=evm&&sourcePolicy?.require_source===true;
 // evm-staged-keccak-v1 starts from the reference bytecode, its Python3 generator source and its 24-round cut invariants.
 const artifact=staged?{format:config.checker,target:config.id,bytecode:referenceBytecode??'0x00',cuts:sourcePolicy?.referenceCuts??[],
   source:sourcePolicy?.referenceSource??'REPLACE: Paste the Solidity/Yul source or the pure Python3 generator that prints the bytecode hex.',compiler:sourcePolicy?.compiler??{language:'Python3'}}
  :epoch2?{format:config.checker,target:config.id,bytecode:referenceBytecode??'0x00',source:sourcePolicy.referenceSource??'REPLACE: Paste the Solidity or Yul source.',compiler:sourcePolicy.compiler}
  :evm?{format:config.checker,target:config.id,bytecode:referenceBytecode??'0x00',source:'REPLACE: Paste the Yul, Huff or Solidity source that compiles to bytecode, with the exact compiler command.'}
  :{format:config.checker,stages:[]};
 if(staged)submission.evidence.reproduce=`pnp check ${record} rebuilds the bytecode from artifact.source (${stagedRebuildRule(artifact.compiler)}) and, with python3 + z3 + python-sat + anvil, runs the local ${config.checker} diagnostic (entry, every <= 4-round stage and exit proved by CaDiCaL and Z3, gas witnessed on revm); pnp export-source ${artifactPath} extracts the verified source; pnp preflight PR_NUMBER --wait runs the pinned isolated checker.`;
 else if(epoch2)submission.evidence.reproduce=`pnp check ${record} rebuilds the bytecode from artifact.source with solc ${RATCHET_SOLC_PIN} (${ratchetSolcFlags(sourcePolicy.compiler).join(' ')}) and, with python3 + z3 + anvil, runs the local ${config.checker} diagnostic; pnp export-source ${artifactPath} extracts the verified upstream-ready source; pnp preflight PR_NUMBER --wait runs the pinned isolated checker.`;
 return {record,artifactPath,submission,artifact};
}
// Local-dev checker needs: z3 for both backends, python-sat (CaDiCaL) for keccak24, anvil (revm) for EVM.
export function detectRatchetTools(checker,{python=process.env.RATCHET_PYTHON||'python3',anvil=process.env.RATCHET_ANVIL||'anvil',solc=process.env.RATCHET_SOLC||'solc',requireSource=false,spawn=spawnSync}={}){
 const modules=checker==='keccak24-circuit-v1'||checker==='evm-staged-keccak-v1'?['z3','pysat']:['z3'],missing=[];
 if(requireSource&&!solcAvailable(solc,spawn))missing.push(`solc ${RATCHET_SOLC_PIN} (set RATCHET_SOLC)`);
 const py=spawn(python,['-c',`import ${modules.join(',')}`],{encoding:'utf8',timeout:20000});
 if(py.error||py.status!==0)missing.push(`${python} with ${modules.map(m=>m==='pysat'?'python-sat':'z3-solver').join(' + ')}`);
 if(checker==='evm-equivalence-v1'||checker==='evm-staged-keccak-v1'){const a=spawn(anvil,['--version'],{encoding:'utf8',timeout:20000});if(a.error||a.status!==0)missing.push('anvil (Foundry v1.7.1)');}
 return {python,available:missing.length===0,missing};
}
export function solcAvailable(solc=process.env.RATCHET_SOLC||'solc',spawn=spawnSync){
 const v=spawn(solc,['--version'],{encoding:'utf8',timeout:20000});
 return !v.error&&v.status===0&&String(v.stdout).includes('Version: '+RATCHET_SOLC_PIN);
}
// Epoch 2 source policy from the trusted target.json: require_source, upstream provenance, and the
// reference source + compiler settings (parsed from reference.compiler) that rebuild reference.hex.
export function targetSourcePolicy(verifierRoot,id){
 try{
  const folder=path.join(verifierRoot,'ratchet/targets',path.basename(id)),t=JSON.parse(fs.readFileSync(path.join(folder,'target.json'),'utf8'));
  if(t.require_source!==true)return null;
  // evm-staged-keccak-v1 targets pin the compiler block itself ({"language": "Python3"} or a solc block) and the reference cuts.
  const pinned=t.reference?.compiler!==null&&typeof t.reference?.compiler==='object'?t.reference.compiler:null;
  const command=String(pinned?'':t.reference?.compiler??''),runs=/--optimize-runs (\d+)/.exec(command);
  const compiler=pinned?{...pinned}:{language:/\.yul$/i.test(t.reference?.source??'')?'Yul':'Solidity',optimize:/--optimize\b/.test(command),optimize_runs:runs?Number(runs[1]):200,via_ir:/--via-ir\b/.test(command)};
  let referenceSource=null;try{referenceSource=fs.readFileSync(path.join(folder,path.basename(t.reference?.source??'Reference.sol')),'utf8');}catch{}
  let referenceCuts=null;if(typeof t.reference?.cuts==='string'){try{referenceCuts=JSON.parse(fs.readFileSync(path.join(folder,path.basename(t.reference.cuts)),'utf8'));}catch{}}
  return {require_source:true,upstream:t.upstream??null,compiler,referenceSource,...(referenceCuts?{referenceCuts}:{}),...(t.checker?{checker:t.checker}:{})};
 }catch{return null;}
}
/** How the evm-staged-keccak-v1 checker rebuilds the bytecode from source. */
export function stagedRebuildRule(compiler){
 return compiler?.language==='Python3'?`python3 ${RATCHET_PYTHON3_PIN} -I -B Candidate.py, stdout = bytecode hex`:`solc ${RATCHET_SOLC_PIN} ${ratchetSolcFlags(compiler).join(' ')}`;
}
/** Run a Python3 generator source through the checker's own sandboxed runner (ratchet/evm_staged_keccak.run_python_generator:
 * static import/name allowlist, -I -B, clean env, empty cwd, CPU/file limits). Returns null when that module cannot load here. */
export function rebuildPythonGenerator(artifact,{verifierRoot,python=process.env.RATCHET_PYTHON||'python3',spawn=spawnSync}={}){
 if(typeof artifact.source!=='string'||!artifact.source.trim())throw Error('artifact.source is required');
 const script='import sys\nsys.path.insert(0, ".")\ntry:\n from ratchet import evm_staged_keccak as SK\nexcept ImportError as e:\n print("IMPORT-UNAVAILABLE", e, file=sys.stderr); sys.exit(3)\ntry:\n print(SK.run_python_generator(sys.stdin.read()).hex())\nexcept Exception as e:\n print(str(e), file=sys.stderr); sys.exit(2)\n';
 const run=spawn(python,['-B','-c',script],{cwd:verifierRoot,input:artifact.source,encoding:'utf8',timeout:60000,maxBuffer:16*1024*1024,env:{PATH:process.env.PATH}});
 if(run.error||run.status===3)return null;
 if(run.status!==0)throw Error('Python3 generator rejected: '+String(run.stderr).trim().slice(-800));
 const bytecode='0x'+String(run.stdout).trim(),expected=artifact.bytecode.startsWith('0x')?artifact.bytecode:'0x'+artifact.bytecode;
 return {contract:null,bytecode,matches:bytecode===expected,bytes:(bytecode.length-2)/2};
}
/** Rebuild `artifact.bytecode` from `artifact.source` with the pinned solc, exactly like the checker. */
export function rebuildRatchetSource(artifact,{solc=process.env.RATCHET_SOLC||'solc',spawn=spawnSync}={}){
 validateRatchetCompiler(artifact.compiler);
 if(typeof artifact.source!=='string'||!artifact.source.trim())throw Error('artifact.source is required');
 const run=spawn(solc,['--standard-json'],{input:JSON.stringify(ratchetSolcInput(artifact.source,artifact.compiler)),encoding:'utf8',timeout:120000,maxBuffer:16*1024*1024});
 if(run.error||run.status!==0)throw Error('solc could not run: '+String(run.error?.message??run.stderr).slice(0,400));
 const output=JSON.parse(run.stdout),errors=(output.errors??[]).filter(e=>e.severity==='error');
 if(errors.length)throw Error('Source does not compile: '+String(errors[0].formattedMessage??errors[0].message).slice(0,800));
 const file=artifact.compiler.language==='Solidity'?'Candidate.sol':'Candidate.yul',key=artifact.compiler.language==='Solidity'?'deployedBytecode':'bytecode';
 const built=Object.entries(output.contracts?.[file]??{}).map(([name,c])=>[name,c.evm?.[key]?.object??'']);
 const chosen=artifact.compiler.contract?built.find(([name])=>name===artifact.compiler.contract):(()=>{const n=built.filter(([,o])=>o);if(n.length!==1)throw Error('Source must define exactly one contract with runtime code (or name compiler.contract)');return n[0];})();
 if(!chosen)throw Error('compiler.contract not found in source');
 const bytecode='0x'+chosen[1],expected=artifact.bytecode.startsWith('0x')?artifact.bytecode:'0x'+artifact.bytecode;
 return {contract:chosen[0],bytecode,matches:bytecode===expected,bytes:(bytecode.length-2)/2};
}
// Static Epoch 2 gate: on require_source targets the pinned checker rejects artifacts without source + compiler.
export function checkRequiredSource(config,artifactBytes,verifierRoot,{spawn=spawnSync,solc=process.env.RATCHET_SOLC||'solc'}={}){
 const policy=config.checker==='evm-equivalence-v1'||config.checker==='evm-staged-keccak-v1'?targetSourcePolicy(verifierRoot,config.id):null;
 if(!policy)return null;
 const artifact=JSON.parse(Buffer.from(artifactBytes).toString('utf8'));
 if(config.checker==='evm-staged-keccak-v1')return checkStagedSource(config,artifact,policy,verifierRoot,{spawn,solc});
 if(typeof artifact.source!=='string'||!artifact.source.trim()||/^REPLACE:/.test(artifact.source))throw Error(`${config.id} requires reproducible source: set artifact.source to the Solidity/Yul that compiles to bytecode (pnp ratchet-init starts from the upstream reference).`);
 if(!Object.hasOwn(artifact,'compiler'))throw Error(`${config.id} requires artifact.compiler {language, optimize, optimize_runs, via_ir[, contract]} for solc ${RATCHET_SOLC_PIN}.`);
 validateRatchetCompiler(artifact.compiler);
 if(policy.upstream?.enforce_spdx===true)checkSpdxComment(artifact.source,policy.upstream.license,config.id);
 const out={require_source:true,solc:RATCHET_SOLC_PIN,command:['solc',...ratchetSolcFlags(artifact.compiler)].join(' '),upstream:policy.upstream};
 if(!solcAvailable(solc,spawn))return {...out,rebuild:'skipped',missing:`solc ${RATCHET_SOLC_PIN} (set RATCHET_SOLC)`};
 const rebuilt=rebuildRatchetSource(artifact,{solc,spawn});
 if(!rebuilt.matches)throw Error(`artifact.source does not reproduce artifact.bytecode under solc ${RATCHET_SOLC_PIN} (rebuilt ${rebuilt.bytes} bytes). Paste the compiler output into bytecode, or fix the compiler settings.`);
 return {...out,rebuild:'matches',contract:rebuilt.contract};
}
function checkSpdxComment(source,license,targetId){
 const lines=[];
 for(let i=0,n=source.length;i<n;){
  const ch=source[i];
  if(ch==='"'||ch==="'"){i++;while(i<n&&source[i]!==ch)i+=source[i]==='\\'?2:1;i++;}
  else if(ch==='/'&&source[i+1]==='/'){const end=source.indexOf('\n',i+2);lines.push(source.slice(i+2,end<0?n:end).replace(/^\/+/,'').trim());i=end<0?n:end+1;}
  else if(ch==='/'&&source[i+1]==='*'){const end=source.indexOf('*/',i+2);if(end<0)throw Error(`${targetId}: unterminated block comment in artifact.source`);for(const l of source.slice(i+2,end).split(/\r?\n/))lines.push(l.trim().replace(/^\*+/,'').trim());i=end+2;}
  else i++;
 }
 const allowed=TRIPLE_LICENSE_MEMBERS.has(license)?[license,SUBMISSION_LICENSE_SPDX]:[license];
 const accepted=allowed.map(id=>new RegExp(`^SPDX-License-Identifier:\\s*${id.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}$`));
 const found=lines.filter(l=>l.includes('SPDX-License-Identifier'));
 if(!found.length||!found.every(l=>accepted.some(re=>re.test(l))))throw Error(`${targetId} requires SPDX-License-Identifier: ${allowed.join(' or ')} in a comment header of artifact.source`);
}
function checkStagedSource(config,artifact,policy,verifierRoot,{spawn,solc}){
 if(typeof artifact.source!=='string'||!artifact.source.trim()||/^REPLACE:/.test(artifact.source))throw Error(`${config.id} requires reproducible source: set artifact.source to the Solidity/Yul source or the pure Python3 generator that prints the bytecode hex (pnp ratchet-init starts from the upstream reference generator).`);
 if(!Object.hasOwn(artifact,'compiler'))throw Error(`${config.id} requires artifact.compiler: {"language": "Python3"} or {language, optimize, optimize_runs, via_ir[, contract]} for solc ${RATCHET_SOLC_PIN}.`);
 validateStagedCompiler(artifact.compiler);
 if(artifact.compiler.language==='Python3'){
  const out={require_source:true,language:'Python3',python3:RATCHET_PYTHON3_PIN,command:stagedRebuildRule(artifact.compiler),upstream:policy.upstream};
  const rebuilt=rebuildPythonGenerator(artifact,{verifierRoot,spawn});
  if(!rebuilt)return {...out,rebuild:'skipped',missing:'python3 with z3-solver (to load the checker\'s generator sandbox)'};
  if(!rebuilt.matches)throw Error(`artifact.source (Python3 generator) does not print artifact.bytecode (printed ${rebuilt.bytes} bytes). Paste the generator output into bytecode.`);
  return {...out,rebuild:'matches'};
 }
 const out={require_source:true,solc:RATCHET_SOLC_PIN,command:['solc',...ratchetSolcFlags(artifact.compiler)].join(' '),upstream:policy.upstream};
 if(!solcAvailable(solc,spawn))return {...out,rebuild:'skipped',missing:`solc ${RATCHET_SOLC_PIN} (set RATCHET_SOLC)`};
 const rebuilt=rebuildRatchetSource(artifact,{solc,spawn});
 if(!rebuilt.matches)throw Error(`artifact.source does not reproduce artifact.bytecode under solc ${RATCHET_SOLC_PIN} (rebuilt ${rebuilt.bytes} bytes). Paste the compiler output into bytecode, or fix the compiler settings.`);
 return {...out,rebuild:'matches',contract:rebuilt.contract};
}
export function checkRatchetArtifact({policy,submission,artifactBytes}){
 const text=validateOpenArtifactBytes(artifactBytes,'ratchet',{policyVersion:policy.version}),config=enrolledRatchet(policy,submission.evidence.ratchet);
 const shape=validateRatchetArtifact(JSON.parse(text),config);
 return {config,shape,artifact:{path:submission.evidence.artifact_path,bytes:artifactBytes.length,sha256:sha256(artifactBytes)}};
}
// Static checks always; the in-process `--local-dev` checker only when its tools exist. Never production evidence.
// Wave 4.1 EVM targets pin an anti-unrolling runtime-size cap (`max_codesize`) in target.json,
// bound into reference_hash; the pinned checker rejects larger candidates before solving.
export function targetMaxCodesize(verifierRoot,id){
 try{
  const t=JSON.parse(fs.readFileSync(path.join(verifierRoot,'ratchet/targets',path.basename(id),'target.json'),'utf8'));
  return Number.isSafeInteger(t.max_codesize)?t.max_codesize:null;
 }catch{return null;}
}
export function checkMaxCodesize(config,shape,verifierRoot){
 if(config.checker!=='evm-equivalence-v1')return null;
 const cap=targetMaxCodesize(verifierRoot,config.id);
 if(cap!==null&&shape.bytecode_bytes>cap)throw Error(`Candidate runtime bytecode is ${shape.bytecode_bytes} bytes, exceeding target max_codesize ${cap} bytes (${config.id}); the pinned checker rejects it before any proof. Shrink the code (loops instead of unrolling).`);
 return cap;
}
export function localRatchetCheck({policy,submission,artifactBytes,verifierRoot,best=null,spawn=spawnSync,detect=detectRatchetTools}){
 const {config,shape,artifact}=checkRatchetArtifact({policy,submission,artifactBytes});
 const maxCodesize=checkMaxCodesize(config,shape,verifierRoot);
 const source=checkRequiredSource(config,artifactBytes,verifierRoot,{spawn});
 const live=best===null?config.baseline_value:Number(best),frontier={metric:config.metric,direction:config.direction,best:live,min_step_delta:config.min_step_delta,hard_bound:config.hard_bound,
  required:config.direction==='minimize'?live-config.min_step_delta:live+config.min_step_delta};
 const base={record:'valid',evidence:'ratchet',ratchet:config.id,checker:config.checker,artifact,shape:maxCodesize===null?shape:{...shape,max_codesize:maxCodesize},frontier,production_verified:false,...(source?{source}:{})};
 const preflight=`Open the PR against research and run "pnp preflight PR_NUMBER --wait" for the pinned isolated ${config.checker} checker (zero wallet signature or Studio gas) before signing.`;
 const tools=detect(config.checker,{requireSource:!!source?.solc});
 if(!tools.available)return {...base,localChecker:'skipped',missing:tools.missing,next:`Static ratchet checks passed. Local equivalence and metric checks need ${tools.missing.join(' and ')} (set RATCHET_PYTHON / RATCHET_ANVIL to override paths). ${preflight}`};
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'open-math-ratchet-'));
 try{
  const file=path.join(temp,'candidate.json'),cfg=path.join(temp,'ratchet-config.json');
  fs.writeFileSync(file,artifactBytes,{mode:0o600,flag:'wx'});fs.writeFileSync(cfg,JSON.stringify(config),{mode:0o600,flag:'wx'});
  const run=spawn(tools.python,['-B',path.join(verifierRoot,'scripts/verify_ratchet.py'),'--checker',config.checker,'--artifact',file,'--ratchet-config',cfg,'--local-dev'],
   {cwd:verifierRoot,encoding:'utf8',timeout:1560000,maxBuffer:512*1024,env:{PATH:process.env.PATH,...(process.env.RATCHET_ANVIL?{RATCHET_ANVIL:process.env.RATCHET_ANVIL}:{}),...(process.env.RATCHET_SOLC?{RATCHET_SOLC:process.env.RATCHET_SOLC}:{})}});
  let result;try{result=JSON.parse(run.stdout);}catch{}
  if(run.error||run.status!==0||result?.result!=='pass')throw Error('Local ratchet checker rejected the artifact: '+String(result?.error??run.error?.message??run.stderr??'no output').slice(0,2400));
  if(result.production_verified!==false||result.mode!=='local-dev'||result.ratchet?.id!==config.id||result.ratchet.reference_hash!==config.reference_hash||!Number.isSafeInteger(result.ratchet.metric_value))throw Error('Local checker mode/result mismatch; no verification claim accepted');
  const value=result.ratchet.metric_value,beats=ratchetBeats(config,value,live),bounded=ratchetWithinBound(config,value);
  return {...base,localChecker:'passed',verification:result.verification,metric_value:value,beats_frontier:beats&&bounded,artifact_hash:result.artifact_hash,report:result.report??{},tools:result.tools??{},
   assessment:'Local-dev diagnostic outside the pinned isolated image: equivalence held and the metric was measured on these local files. It is not production evidence; the worker re-runs the pinned checker on the exact signed PR.',
   next:!bounded?`${config.metric} ${value} is outside the hard bound ${config.hard_bound}; the contract rejects it.`:beats?`${config.metric} ${value} beats the frontier ${live} by at least ${config.min_step_delta}. ${preflight}`:`${config.metric} ${value} does not beat the frontier ${live} by ${config.min_step_delta} (needs ${frontier.direction==='minimize'?'<=':'>='} ${frontier.required}). Keep optimizing before opening a PR.`};
 }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
// `pnp export-source RECORD_OR_ARTIFACT [OUT_FILE]`: the verified, upstream-ready source of an EVM ratchet artifact.
export function exportRatchetSource({worktree,file,outFile,verifierRoot,extra=[],spawn=spawnSync}){
 if(!file||extra.length)throw Error('Usage: export-source RECORD_OR_ARTIFACT [OUT_FILE]');
 let artifactPath=file,parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(readProblemFile(worktree,file,MAX_RATCHET_ARTIFACT)));
 if(parsed?.evidence?.kind==='ratchet'){artifactPath=parsed.evidence.artifact_path;parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(readProblemFile(worktree,artifactPath,MAX_RATCHET_ARTIFACT)));}
 if(parsed?.format!=='evm-equivalence-v1'&&parsed?.format!=='evm-staged-keccak-v1')throw Error('export-source needs an evm-equivalence-v1 or evm-staged-keccak-v1 artifact (or its ratchet record)');
 if(typeof parsed.source!=='string'||!parsed.source.trim()||/^REPLACE:/.test(parsed.source))throw Error('The artifact has no source to export');
 const staged=parsed.format==='evm-staged-keccak-v1',policy=targetSourcePolicy(verifierRoot,parsed.target);
 if(policy?.upstream?.enforce_spdx===true)checkSpdxComment(parsed.source,policy.upstream.license,parsed.target);
 const compiler=parsed.compiler?(staged?validateStagedCompiler(parsed.compiler):validateRatchetCompiler(parsed.compiler)):null,python=compiler?.language==='Python3';
 const extension=python?'.py':compiler?.language==='Yul'?'.yul':'.sol';
 const result={target:parsed.target,artifact:artifactPath,epoch:policy?(policy.upstream?.enforce_spdx===true?3:2):1,upstream:policy?.upstream??null,compiler,...(python?{python3:RATCHET_PYTHON3_PIN}:{solc:RATCHET_SOLC_PIN}),
  command:python?`python3 -I -B Candidate.py`:compiler?['solc',...ratchetSolcFlags(compiler)].join(' ')+` Candidate${extension}`:null,source_sha256:sha256(Buffer.from(parsed.source))};
 if(python){
  const rebuilt=rebuildPythonGenerator(parsed,{verifierRoot,spawn});
  if(rebuilt&&!rebuilt.matches)throw Error('artifact.source (Python3 generator) does not print artifact.bytecode; nothing exported');
  result.verified=rebuilt?{rebuild:'matches',bytes:rebuilt.bytes}:{rebuild:'skipped',reason:'python3 with z3-solver not found (set RATCHET_PYTHON)'};
 }else if(compiler&&solcAvailable(process.env.RATCHET_SOLC||'solc',spawn)){
  const rebuilt=rebuildRatchetSource(parsed,{spawn});
  if(!rebuilt.matches)throw Error('artifact.source does not reproduce artifact.bytecode under solc '+RATCHET_SOLC_PIN+'; nothing exported');
  result.verified={rebuild:'matches',contract:rebuilt.contract,bytes:rebuilt.bytes};
 }else result.verified={rebuild:'skipped',reason:compiler?`solc ${RATCHET_SOLC_PIN} not found (set RATCHET_SOLC)`:'artifact has no compiler block (Epoch 1 artifact)'};
 if(outFile){
  // An OUT_FILE without an extension gets the source language's (.py for Python3 generators, .yul or .sol otherwise).
  if(!path.extname(outFile))outFile+=extension;
  const target=contributorPath(worktree,outFile);
  if(fs.existsSync(target))throw Error('Refusing to overwrite '+outFile);
  fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,parsed.source,{flag:'wx'});result.written=outFile;
 }else result.source=parsed.source;
 result.next=policy?.upstream?`Upstream-ready: apply this source to ${policy.upstream.repository} (${policy.upstream.path}, function ${policy.upstream.function}, base commit ${policy.upstream.commit}) and cite the credited ratchet record and its equivalence proof in the upstream PR.`:'Source exported.';
 return result;
}
function normalizeGitHubHandle(raw,{strict=false}={}){
 if(typeof raw!=='string'||!raw.trim())return null;
 const m=/^@?([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)$/.exec(raw.trim());
 if(!m){
  if(strict)throw Error('Invalid GitHub handle: '+raw);
  return null;
 }
 return m[1];
}
function extractContributorGitHub(submission,explicitGitHub){
 if(explicitGitHub!==undefined&&explicitGitHub!==null)return normalizeGitHubHandle(String(explicitGitHub),{strict:true});
 for(const candidate of [submission?.attribution?.github,submission?.github_login,submission?.author?.login]){
  const handle=normalizeGitHubHandle(candidate);
  if(handle)return handle;
 }
 const prose=typeof submission?.attribution?.contributions==='string'?submission.attribution.contributions:'';
 const m=/(?:^|[^A-Za-z0-9._+-])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)(?![A-Za-z0-9-])/.exec(prose);
 return m?m[1]:null;
}
// `pnp export-ethlib RECORD_OR_BUNDLE [OUT_LEAN_FILE] [--github HANDLE] [--module-system]`:
// validates a FullLean v2 bundle + EthLib@pq CONTRIBUTING.md compliance and emits clean upstream-ready .lean source.
export function exportEthlibBundle({worktree,file,outFile,problemDir=null,github=null,moduleSystem=false,extra=[]}){
 if(!file||extra.length)throw Error('Usage: export-ethlib RECORD_OR_BUNDLE [OUT_LEAN_FILE] [--github HANDLE] [--module-system]');
 const initialBytes=readProblemFile(worktree,file,262144),parsed=parseProblemJSON(initialBytes,'Submission record JSON');
 let recordPath=null,artifactPath=file,artifactBytes=initialBytes,submission=null,bundle=parsed;
 if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed)&&Object.hasOwn(parsed,'evidence')){
  if(initialBytes.byteLength>16000)throw Error('Submission record exceeds 16,000 UTF-8 bytes');
  if(parsed.evidence?.kind!=='formal'||typeof parsed.evidence?.artifact_path!=='string')throw Error('export-ethlib needs a formal FullLean v2 submission record or bundle JSON');
  recordPath=file;
  submission=parsed;
  artifactPath=parsed.evidence.artifact_path;
  artifactBytes=readProblemFile(worktree,artifactPath,262144);
  bundle=parseProblemJSON(artifactBytes,'Submission artifact JSON');
 }
 if(!bundle||typeof bundle!=='object'||Array.isArray(bundle)||bundle.version!==2)throw Error('export-ethlib requires a FullLean v2 bundle JSON (or its formal submission record)');
 if(FULL_LEAN.ethlibCommit!==ETHLIB_PQ_UPSTREAM.commit||!FULL_LEAN.v7Libraries.some(l=>l.prefix==='EthLib'&&l.repository===ETHLIB_PQ_UPSTREAM.repository&&l.commit===ETHLIB_PQ_UPSTREAM.commit))
  throw Error(`Protocol pin mismatch: expected ${ETHLIB_PQ_UPSTREAM.pin}`);
 let policyCommit=null;
 if(problemDir){
  const problem=loadOpenProblem(problemDir,{requireDeployment:false});
  const ethlibLib=Array.isArray(problem.policy?.libraries)?problem.policy.libraries.find(l=>l.prefix==='EthLib'):null;
  if(!ethlibLib||ethlibLib.repository!==ETHLIB_PQ_UPSTREAM.repository||ethlibLib.commit!==ETHLIB_PQ_UPSTREAM.commit)
   throw Error(`Upstream pin mismatch: track policy pins ${ethlibLib?`${ethlibLib.repository}@${ethlibLib.commit}`:'no EthLib library'}, expected ${ETHLIB_PQ_UPSTREAM.pin} (base: ${ETHLIB_PQ_UPSTREAM.branch})`);
  policyCommit=ethlibLib.commit;
 }
 validateFullLeanBundle(bundle,{policyVersion:7,ethlibLint:true});
 if(bundle.imports.some(m=>m.startsWith('PnpTrunk.')))
  throw Error('Full Lean: cannot export internal PnpTrunk checkpoint imports to ethereum/EthLib; inline or replace with upstream imports');
 if(bundle.dependencies.length>0||/(?:_root_\.)?\bB_[a-f0-9]{64}\b/.test(bundle.source))
  throw Error('Full Lean: cannot export internal B_<hash> dependency namespaces to ethereum/EthLib; inline helper lemmas into a self-contained bundle first');
 const importLines=bundle.imports.map(m=>`${moduleSystem?'public ':''}import ${m}`).join('\n');
 const cleanBody=bundle.source.replace(/\r\n?/g,'\n').trim();
 const leanSource=moduleSystem
  ?`${['module',...(importLines?[importLines]:[]),'@[expose] public section',cleanBody].join('\n\n')}\n`
  :`${importLines?`${importLines}\n\n${cleanBody}`:cleanBody}\n`;
 const githubHandle=extractContributorGitHub(submission,github);
 const wallet=typeof submission?.attribution?.wallet==='string'&&isAddress(submission.attribution.wallet)&&!/^0x0{40}$/i.test(submission.attribution.wallet)?submission.attribution.wallet:null;
 const contributions=typeof submission?.attribution?.contributions==='string'&&submission.attribution.contributions.trim()?submission.attribution.contributions.trim():null;
 const coAuthoredBy=githubHandle
  ?`Co-Authored-By: ${githubHandle} <${githubHandle}@users.noreply.github.com>`
  :wallet
   ?`Co-Authored-By: ethpq contributor (${wallet}) <noreply@ethpq.org>`
   :'Co-Authored-By: <github-handle> <<github-handle>@users.noreply.github.com>';
 const externalImports=bundle.imports.filter(m=>!ETHLIB_PQ_NATIVE_PREFIXES.some(p=>m.startsWith(p)));
 const result={
  ...(recordPath?{record:recordPath}:{}),
  artifact:artifactPath,
  bundle_hash:sha256(artifactBytes),
  theorem:bundle.theorem,
  imports:bundle.imports,
  module_system:Boolean(moduleSystem),
  ethlib_lint:{passed:true,violations:0},
  upstream:{
   repository:ETHLIB_PQ_UPSTREAM.repository,
   base:ETHLIB_PQ_UPSTREAM.branch,
   commit:ETHLIB_PQ_UPSTREAM.commit,
   pin:ETHLIB_PQ_UPSTREAM.pin,
   pin_verified:true,
   ...(policyCommit?{policy_commit:policyCommit}:{}),
  },
  attribution:{
   wallet,
   github:githubHandle,
   ...(contributions?{contributions}:{}),
  },
  co_authored_by:coAuthoredBy,
  source_sha256:sha256(Buffer.from(leanSource,'utf8')),
  ...(externalImports.length?{warnings:[`Imports outside ${ETHLIB_PQ_UPSTREAM.pin} lake-manifest.json: ${externalImports.join(', ')}`]}:{}),
 };
 if(outFile){
  if(!path.extname(outFile))outFile+='.lean';
  const target=contributorPath(worktree,outFile);
  if(fs.existsSync(target))throw Error('Refusing to overwrite '+outFile);
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.writeFileSync(target,leanSource,{flag:'wx'});
  result.written=outFile;
 }else result.source=leanSource;
 result.next=`Upstream-ready for ${ETHLIB_PQ_UPSTREAM.repository} (base: ${ETHLIB_PQ_UPSTREAM.branch}, pinned commit ${ETHLIB_PQ_UPSTREAM.commit}): open a verified PR against ${ETHLIB_PQ_UPSTREAM.repository}:${ETHLIB_PQ_UPSTREAM.branch} and include "${coAuthoredBy}" in the commit trailer.`;
 return result;
}
export function referenceBytecode(verifierRoot,id){
 try{
  const folder=path.join(verifierRoot,'ratchet/targets',id),target=JSON.parse(fs.readFileSync(path.join(folder,'target.json'),'utf8'));
  const hex=fs.readFileSync(path.join(folder,path.basename(target.reference?.file??'reference.hex')),'utf8').trim().toLowerCase();
  return /^(?:0x)?(?:[0-9a-f]{2})+$/.test(hex)?(hex.startsWith('0x')?hex:'0x'+hex):null;
 }catch{return null;}
}
export function classifyOpenWorkerStatus(report,repository){
 const claimFirst=requiresSubmittedClaim(repository);
 const status=report?.status,error=String(report?.error??report?.registrationRejection?.reason??'');
 if(status==='invalid'){
  if(/Full verifier timed out|Verifier process timed out|overflowed its stack|stack overflow|WHNF|fuel|memory|oom|Killed|exceed 32768-byte|exceeds the contract limit|Verifier stdout exceeds bound|Verifier stderr exceeds bound|Proof reference reduction budget exceeded/i.test(error)){
   return {
    category:'checker-resource-limit',
    terminal:true,
    next:'The finalized contract read found no registered contribution; this worker failure is not a native merit decision and does not establish points. Verification stopped permanently (`invalid`) because an independent checker hit a resource, stack, timeout, or 32,768-byte rendered-statement limit — your proof has NOT been judged on merit (0 penalty). No retry is scheduled. Simplify large `decide`/`omega`/`Rat` terms or factor helper definitions out of your theorem signature, '+(claimFirst?'run `pnp check --lean` locally if Docker is available,':'test on the PR with `pnp preflight PR_NUMBER --wait` (`Open-Mathematics-Check`) before signing,')+' then push a new commit and submit a fresh signed claim.',
   };
  }
  return {
   category:'proof-or-bundle-invalid',
   terminal:true,
   next:'The finalized contract read found no registered contribution; this worker failure is not a native merit decision and does not establish points. Verification stopped permanently (`invalid`): proof or bundle validation failed before merit review. No retry is scheduled. Inspect `worker.error` and the linked Actions run, fix the error, '+(claimFirst?'optionally verify locally with `pnp check --lean`,':'optionally verify with `pnp preflight PR_NUMBER --wait`,')+' push a new commit, and submit a fresh signed claim.',
  };
 }
 if(status==='expired'){
  return {
   category:'expired',
   terminal:true,
   next:'The finalized contract read found no registered contribution; this worker report is not a native merit decision and does not establish points. This signed claim expired without merging (for example, the PR head or canonical `research` base moved). No retry is scheduled. Rebase onto current `upstream/research`, sign the new head and base, and submit a fresh claim.',
  };
 }
 if(status==='rejected'){
  return {
   category:'registration-rejected',
   terminal:true,
   next:'The finalized contract read found no registered contribution; registration was rejected before native merit review, and is not a native merit decision and does not establish points. No retry is scheduled. Inspect `worker.error` and revise before submitting a new claim.',
  };
 }
 return {
  category:'in-progress',
  terminal:false,
  next:'The finalized contract read found no registered contribution at this time. The worker report explains processing or verification failures; it is not a native merit decision and does not establish points. A transaction may still be pending. Keep the original signed comment in place and follow the worker in Actions. Temporary service failures resume automatically.',
 };
}
export async function prepareOpenContribution({problem,github,number,recordPath,wallet}){
 const d=problem.deployment,pr=await github.pr(number);
 if(pr.draft===true)throw Error(`PR #${number} is marked as Draft; mark it ready for review (gh pr ready ${number}) before signing a claim`);
 if(pr.state!=='open'||pr.merged||pr.base.ref!==d.branch||pr.base.repo.full_name!==d.repository||pr.mergeable===false)throw Error('Open, mergeable PR on canonical research required');
 // Ancestor-snapshot: the signed base is the contribution commit's parent, any of the
 // last 250 canonical commits, provided the slug is still free on the live branch.
 const canonicalHead=await github.branchHead(d.branch);
 const head=await github.commit(pr.head.sha);
 if(head.sha!==pr.head.sha||head.parents?.length!==1||!/^[a-f0-9]{40}$/.test(head.parents[0]?.sha||''))throw Error('One contribution commit directly on a canonical research commit required');
 const signedBase=head.parents[0].sha;
 if(signedBase!==canonicalHead&&await requiresUpToDateBranch(github,d.branch))throw Error('Open PR on current canonical research base required (this track requires up-to-date branches); rebase onto upstream/'+d.branch+' first');
 if(!await isCanonicalAncestor(github,signedBase,canonicalHead)||(pr.base.sha!==signedBase&&pr.base.sha!==canonicalHead&&!await isCanonicalAncestor(github,pr.base.sha,canonicalHead)))
  throw Error(`PR commit parent ${signedBase.slice(0,12)} is not within the last 250 commits of canonical ${d.branch} ${canonicalHead.slice(0,12)}; rebase onto upstream/${d.branch} first`);
 const base=await github.commit(signedBase);
 if(base.sha!==signedBase||![head.tree?.sha,base.tree?.sha].every(h=>/^[a-f0-9]{40}$/.test(h||'')))throw Error('Immutable head/base commit binding required');
 const [tree,baseTree]=await Promise.all([github.request(`/git/trees/${head.tree.sha}?recursive=1`),github.request(`/git/trees/${base.tree.sha}?recursive=1`)]);
 if(tree.sha!==head.tree.sha||baseTree.sha!==base.tree.sha||tree.truncated!==false||baseTree.truncated!==false)throw Error('Complete immutable tree binding required');
 const files=openSubmissionBlobs({claim:{base:signedBase,submission_path:recordPath},tree,baseTree,head});
 if(canonicalHead!==signedBase&&!pathsAbsentFromTree(await readCommitTree(github,canonicalHead),[recordPath,files.artifactPath]))
  throw Error(`Submission slug already exists on canonical ${d.branch}: rename ${recordPath} and its artifact to a new unique slug`);
 const blob=async(sha,max)=>{
  const b=await github.request(`/git/blobs/${sha}`),encodedLimit=Math.ceil(max/3)*4;
  if(b.sha!==sha||b.encoding!=='base64'||typeof b.content!=='string'||b.content.length>encodedLimit+Math.ceil(encodedLimit/30)+4||!Number.isSafeInteger(b.size)||b.size<1||b.size>max)throw Error(`Bounded immutable Git blob required (maximum ${max} bytes)`);
  const bytes=Buffer.from(b.content,'base64'),actual=createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  if(bytes.length!==b.size||actual!==sha)throw Error('Immutable blob hash mismatch');return bytes;
 };
 // The record decides the artifact limit: ratchet artifacts (Policy v8) may be up to 48 MiB.
 const recordBytes=await blob(files.submissionSha,16000),submission=decodeOpenSubmission(recordBytes,{wallet,problem,requireLicense:shouldRequireSubmissionLicense(problem)});
 if(submission.evidence.artifact_path!==files.artifactPath)throw Error('Record differs from exact changed artifact');
 const artifactBytes=await blob(files.artifactSha,artifactLimit(submission.evidence.kind,problem.policy.version));
 validateOpenArtifactBytes(artifactBytes,submission.evidence.kind,{policyVersion:problem.policy.version,ethlibLint:policyEthlibLint(problem.policy),researchNoteRequireRustRepro:policyResearchNoteRequireRustRepro(problem.policy)});
 return {pr,signedBase,recordBytes,artifactBytes,submission};
}
export function currentOpenStatus(index,number,deployment){
 if(!index||!Array.isArray(index.entries))throw Error('Malformed evidence index');
 return index.entries.find(e=>e?.pr===number&&typeof e.contract==='string'&&e.contract.toLowerCase()===deployment.contract.toLowerCase()&&e.chainId===deployment.chainId&&e.repository===deployment.repository);
}
// Full Studio clients share the batch pacing/-32029 cooldown queue. Minimal read-only
// clients (unit-test doubles) lack the methods the pacing wrapper requires; use them as-is.
export function paceStudioClient(client,options){
 const full=['readContract','getTransaction','getChainId','request','writeContract'].every(m=>typeof client?.[m]==='function');
 return full?withStudioBatchPacing(client,options):client;
}
export function createOpenNativeReader(problem,{createClient=clientFor}={}){
 let client,ready;
 const initialize=async()=>{
  client=paceStudioClient(createClient());
  if(Number(await client.getChainId())!==problem.deployment.chainId)throw Error('Wrong chain');
  await requireOpenConfiguration(problem,(method,args)=>read(client,problem.deployment.contract,method,args));
 };
 return async(method,args)=>{
  await (ready??=initialize());
  const result=await retry(async()=>{
   try{return {value:await client.readContract({address:problem.deployment.contract,functionName:method,args,transactionHashVariant:'latest-final'})};}
   catch(error){if(isUnknownContribution(error))return {absent:error};throw error;}
  });
  // Absence is a completed view result; repeated reads waste the shared RPC quota.
  if(result.absent)throw result.absent;
  return normalize(result.value);
 };
}
export function isUnknownContribution(error){
 for(let depth=0;error&&typeof error==='object'&&depth<8;depth++,error=error.cause){
  const receipt=error.data?.receipt;
  // Exact GenVM UserError result, not a substring of an arbitrary RPC failure.
  if(receipt?.execution_result==='ERROR'&&receipt.result==='AXVua25vd24gY29udHJpYnV0aW9u')return true;
 }
 return false;
}
export async function readOpenContributionStatus({index,number,problem,native,readReport}){
 const d=problem.deployment;
 let entry=currentOpenStatus(index,number,d);
 if(!entry&&d.predecessor)entry=currentOpenStatus(index,number,{...d,contract:d.predecessor.address});
 if(!entry)return null;
 if(typeof entry.id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(entry.id))throw Error('Indexed contribution ID required');
 let record;
 try{record=await native('get',[entry.id]);}
 catch(error){
  if(!isUnknownContribution(error)||!readReport)throw error;
  const file=`reports/${entry.id}.json`;
  if(entry.report!==file)throw Error('Indexed report path differs from contribution identity');
  const report=await readReport(file);
  if(!report||report.id!==entry.id||report.pr!==number||report.repository!==entry.repository||report.chainId!==entry.chainId||
     report.contract?.toLowerCase()!==entry.contract.toLowerCase()||report.head!==entry.head||
     !['verifying','dependency-audit-pending','registration-pending','invalid','rejected','submitted','provisional','challenged','approved','credited','expired'].includes(report.status))
   throw Error('Worker report differs from indexed contribution scope');
  const pendingAudit=report.status==='dependency-audit-pending'||(report.status==='invalid'&&
   report.error==='Proof verifier rejected: Isolated verifier rejected: Isolated stage rejected input: Proof reference reduction budget exceeded');
  if(pendingAudit)return {archived:entry,worker:{status:'dependency-audit-pending',error:report.error,updatedAt:report.updatedAt},
   report:`https://github.com/${d.repository}/blob/evidence/${file}`,run:entry.run,native:null,nativeState:'not-registered-at-read',
   contract:d.contract,sourceContract:entry.contract,next:entry.protocolCommit!==problem.descriptor.protocol.commit
    ? 'The track has updated its verifier. Refresh the pinned tools, sign the current PR head and base, and submit the new claim from your wallet.'
    : 'Proof checks passed. The operator must resolve dependency credit before GenLayer review.'};
  const classified=classifyOpenWorkerStatus(report,d.repository);
  return {archived:entry,worker:{status:report.status,category:classified.category,terminal:classified.terminal,error:report.error??report.registrationRejection?.reason??null,updatedAt:report.updatedAt},
   report:`https://github.com/${d.repository}/blob/evidence/${file}`,run:entry.run,
   native:null,nativeState:'not-registered-at-read',contract:d.contract,sourceContract:entry.contract,
   next:classified.next};
 }
 const inheritance=await readOpenRecordInheritance(record,entry.id,problem,id=>native('get_inheritance',[id]));
 if(Number(record.evidence.pr)!==number||record.evidence.contract.toLowerCase()!==entry.contract.toLowerCase())throw Error('Indexed outcome differs from native contribution identity');
 return {archived:entry,native:record,contract:d.contract,sourceContract:record.evidence.contract,inheritance,next:'Native state is authoritative. Archived evidence may lag an active worker. needsResume means unfinished work, not a request to restart a running Actions job; check the linked run first. Historical evidence keeps its original contract; failed consensus is preserved, not rerolled.'};
}
// ResearchV6: one list_contribution_summaries(offset, limit) RPC returns each compact record
// with its prior card and inheritance; no per-record get or get_inheritance reads.
async function listOpenContributionSummaries({native,problem,offset,limit}){
 const d=problem.deployment,page=await native('list_contribution_summaries',[offset,limit]);
 const integer=x=>Number.isSafeInteger(x)&&x>=0?x:typeof x==='string'&&/^(0|[1-9][0-9]*)$/.test(x)&&Number.isSafeInteger(Number(x))?Number(x):null;
 const total=integer(page?.total),next=page?.next_offset===null?null:integer(page?.next_offset);
 const end=total===null?null:Math.min(total,offset+limit),ids=Array.isArray(page?.items)?page.items.map(item=>item?.id):[];
 if(total===null||integer(page?.offset)!==offset||integer(page?.limit)!==limit||(page?.next_offset!==null&&next===null)||!Array.isArray(page?.items)||
  page.items.length!==Math.max(0,end-offset)||new Set(ids).size!==ids.length||
  page.items.some(item=>!item||typeof item!=='object'||Object.keys(item).length!==3||typeof item.id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(item.id)||
   !item.record||typeof item.record!=='object'||item.record.evidence?.id!==item.id||!item.inheritance||typeof item.inheritance!=='object')||
  next!==(end<total?end:null))throw Error('Malformed bounded native contribution summary page');
 const items=[];
 for(const {id,record:r,inheritance:native_inheritance} of page.items){
  const e=r.evidence,card=r.prior_card;
  const inheritance=await readOpenRecordInheritance(r,id,problem,async()=>native_inheritance);
  items.push({id,status:r.status,title:null,
   scope:{claim:card?.claim??null,formal_statement:card?.formal_statement??null,evidence_kind:e.evidence_kind,verification:e.verification,kind:e.kind??null,
    ...(e.ratchet?{ratchet:e.ratchet}:{}),statement_hash:e.statement_hash},
   bundle_hash:e.bundle_hash,artifact_hash:e.artifact_hash,
   points:{author_credited:r.credited_points,award_budget:r.award_budget??null,reserve:r.impact_reserve??'0',reserve_settled:r.reserve_settled===true,...(r.milestone_id?{milestone_id:r.milestone_id,milestone_bonus:r.milestone_bonus}:{}),...(r.prior_art_subject?{prior_art_subject:r.prior_art_subject,prior_art_paid:r.prior_art_paid}:{})},
   eligible_dependency:r.status==='credited'&&e.evidence_kind==='formal'&&e.verification==='verified',...(inheritance.inherited?{inheritance}:{})});
 }
 return {problem:d.problem,repository:d.repository,chainId:d.chainId,contract:d.contract,protocolCommit:problem.descriptor.protocol.commit,offset,limit,total,next_offset:next,items,
  next:next===null?null:`pnp list ${next} ${limit}`,reads:1,
  reuse:'Use pnp show ID for the full native record. ResearchV6 stores compact headers: claim and formal_statement are 600-character excerpts from credited prior cards. Only credited formal results can be imported.'};
}

export async function listOpenContributions({native,problem,offset=0,limit=10}){
 if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>50)throw Error('Usage: list [OFFSET >= 0] [LIMIT 1..50]; defaults: 0 10');
 if(problem.deployment?.protocolVersion===6)return listOpenContributionSummaries({native,problem,offset,limit});
 const d=problem.deployment,page=await native('list_contributions',[offset,limit]),integer=x=>Number.isSafeInteger(x)&&x>=0?x:typeof x==='string'&&/^(0|[1-9][0-9]*)$/.test(x)&&Number.isSafeInteger(Number(x))?Number(x):null;
 const total=integer(page?.total),next=page?.next_offset===null?null:integer(page?.next_offset);
 const end=total===null?null:Math.min(total,offset+limit);
 if(total===null||(page?.next_offset!==null&&next===null)||!Array.isArray(page?.items)||page.items.length!==Math.max(0,end-offset)||new Set(page.items).size!==page.items.length||page.items.some(id=>typeof id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(id))||next!==(end<total?end:null))throw Error('Malformed bounded native contribution page');
 const items=[];
 for(let start=0;start<page.items.length;start+=4){
  const batch=await Promise.all(page.items.slice(start,start+4).map(async id=>{
   const r=await native('get',[id]),e=r?.evidence;
   const inheritance=await readOpenRecordInheritance(r,id,problem,id=>native('get_inheritance',[id]));
   let context;try{context=JSON.parse(e.context);}catch{throw Error('Malformed native contribution context: '+id);}
   return {id,status:r.status,title:context.title,scope:{claim:e.claim,formal_statement:e.formal_statement,evidence_kind:e.evidence_kind,verification:e.verification,research_direction:e.research_direction},bundle_hash:e.bundle_hash,points:{author_credited:r.credited_points,award_budget:r.award_budget??null,reserve:r.impact_reserve??'0',reserve_settled:r.reserve_settled===true},eligible_dependency:r.status==='credited'&&e.evidence_kind==='formal'&&e.verification==='verified',...(inheritance.inherited?{inheritance}:{})};
  }));items.push(...batch);
 }
 return {problem:d.problem,repository:d.repository,chainId:d.chainId,contract:d.contract,protocolCommit:problem.descriptor.protocol.commit,offset,limit,total,next_offset:next,items,next:next===null?null:`pnp list ${next} ${limit}`,reuse:'Use pnp show ID for the full native record. Only credited formal results can be imported.'};
}
const TRANSIENT_GITHUB=/GitHub 50[0234]\b|fetch failed/;
// Retry brief GitHub outages (500/502/503/504, network drops) with 1.5s/3s backoff.
export async function withGitHubRetry(operation,{attempts=3,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}){
 for(let attempt=1;;attempt++){
  try{return await operation();}
  catch(error){
   if(attempt>=attempts||!TRANSIENT_GITHUB.test(String(error?.message??'')))throw error;
   await wait(1500*2**(attempt-1));
  }
 }
}
// Explains a PR whose current signed claim is not (yet) in the evidence index: not yet picked
// up, re-signed on a new head, superseded by a research merge, or awaiting the wallet submit.
// Returns null when the indexed entry already covers the current PR head.
export async function inspectQueuedOpenClaim({github,problem,number,indexedEntry=null,intake,now=Date.now()}){
 const d=problem.deployment,pr=await github.pr(number);
 if(indexedEntry&&indexedEntry.head===pr?.head?.sha)return null;
 const base={pr:number,prHead:pr?.head?.sha??null,prBase:pr?.base?.sha??null,indexedHead:indexedEntry?.head??null,indexedStatus:indexedEntry?.status??null};
 if(pr?.state!=='open'||pr.merged)return {...base,queueState:'pr-closed-or-merged',status:'pr-closed-or-merged',
  next:`PR #${number} is no longer open; no new claim can be processed. Open a new PR on current ${d.branch} for further work.`};
 const [comments,canonicalHead]=await Promise.all([github.request(`/issues/${number}/comments?per_page=100`),github.branchHead(d.branch)]);
 let candidate=null;
 const claims=(Array.isArray(comments)?comments:[]).filter(c=>c?.user?.id===pr.user?.id&&typeof c.body==='string'&&c.body.startsWith('Open-Mathematics-Claim: '))
  .sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at)||b.id-a.id);
 for(const comment of claims){
  try{candidate=await readOpenClaimComment({comment,problem,commentId:comment.id});break;}catch{}
 }
 let workerQueue=null;
 try{
  const runs=(await github.request('/actions/workflows/research.yml/runs?per_page=15'))?.workflow_runs;
  if(Array.isArray(runs))workerQueue={inProgress:runs.filter(r=>r?.status==='in_progress').length,
   queued:runs.filter(r=>['queued','waiting','pending'].includes(r?.status)).length};
 }catch{}
 const sign=path=>`pnp sign ${number} ${path} > /tmp/claim.md && gh pr comment ${number} --body-file /tmp/claim.md, then pnp submit <NEW_COMMENT_ID> --send`;
 const result=(queueState,next,extra={})=>({...base,queueState,status:queueState,canonicalHead,
  ...(candidate?{claim:{commentId:candidate.commentId,id:candidate.id,head:candidate.claim.head,base:candidate.claim.base,wallet:candidate.claim.wallet,
   createdAt:candidate.createdAt,expiresAt:new Date(candidate.claim.expires).toISOString(),expired:now>=candidate.claim.expires}}:{}),
  workerQueue,...extra,next});
 if(!candidate&&pr.draft===true)return result('pr-is-draft',
  `PR #${number} is marked as Draft. Run gh pr ready ${number}, then ${sign('research/submissions/YOUR_SLUG.json')}.`);
 if(!candidate)return result('no-signed-claim',`No valid unedited Open-Mathematics-Claim comment by the PR author is on PR #${number}. Run ${sign('research/submissions/YOUR_SLUG.json')}.`);
 if(candidate.claim.head!==pr.head.sha)return result('pr-head-changed',
  `Claim ${candidate.commentId} signed head ${candidate.claim.head.slice(0,12)}, but PR #${number} is now at ${pr.head.sha.slice(0,12)}. Sign the current head: ${sign(candidate.claim.submission_path)}.`);
 const live=candidate.claim.base===canonicalHead&&pr.base.sha===canonicalHead&&pr.mergeable!==false?{ok:true}:
  await openClaimStillMergeable({github,claim:candidate.claim,pr,canonicalHead});
 if(!live.ok)return result('superseded-by-research-merge',live.reason==='path-collision'||live.reason==='conflict'
  ?`The submission slug of claim ${candidate.commentId} (${candidate.claim.submission_path}) already exists on canonical ${d.branch} ${canonicalHead.slice(0,12)}${live.reason==='conflict'?' or GitHub reports a merge conflict':''}; this claim cannot merge. Rename the record and artifact to a new unique slug, rebase and re-sign: git fetch origin ${d.branch} && git rebase origin/${d.branch} && git push --force-with-lease; then ${sign('research/submissions/NEW_SLUG.json')}.`
  :`Canonical ${d.branch} advanced to ${canonicalHead.slice(0,12)} and claim ${candidate.commentId} (signed against ${candidate.claim.base.slice(0,12)}) ${live.reason==='strict-branch'?'cannot use ancestor-snapshot merge because this track requires up-to-date branches':'is outside the 250-commit ancestor window'}; this claim cannot merge. Rebase and re-sign now: git fetch origin ${d.branch} && git rebase origin/${d.branch} && git push --force-with-lease; then ${sign(candidate.claim.submission_path)}.`);
 const snapshotNote=candidate.claim.base===canonicalHead?'':` ${d.branch} advanced to ${canonicalHead.slice(0,12)} since signing, but ancestor-snapshot merge is active and the slug is still free, so no rebase is needed.`;
 if(pr.draft===true)return result('pr-is-draft',
  `PR #${number} is marked as Draft, so the worker will skip claim ${candidate.commentId}. Run: gh pr ready ${number}, ensure pnp submit ${candidate.commentId} --send is finalized, then wake the worker with gh pr comment ${number} --body "Open-Mathematics-Process: ${candidate.commentId}".`);
 if(!await intake.has(candidate))return result('awaiting-wallet-submit',
  `Claim ${candidate.commentId} is valid and current, but no finalized Studio submission from ${candidate.claim.wallet} is visible. Run: pnp submit ${candidate.commentId} --send`);
 const active=workerQueue&&(workerQueue.inProgress>0||workerQueue.queued>0);
 return result('queued-for-worker',
  `Claim ${candidate.commentId} is valid, submitted, and current on ${d.branch} ${candidate.claim.base===canonicalHead?canonicalHead.slice(0,12):candidate.claim.base.slice(0,12)}; it is waiting for the worker.${snapshotNote}${active?` A worker run is already active or queued (${workerQueue.inProgress} in progress, ${workerQueue.queued} queued): do NOT post duplicate Open-Mathematics-Process comments.`:' Post one Open-Mathematics-Process: '+candidate.commentId+' comment only if no worker run starts within a few minutes.'} Re-run pnp status ${number} to follow progress.`);
}
export async function run(argv=process.argv.slice(2)){
 let sent;
 try{
  const args=[...argv],flag=(name,fallback)=>{const i=args.indexOf(name);if(i<0)return fallback;const v=args[i+1];if(!v||v.startsWith('--'))throw Error(name+' needs a path');args.splice(i,2);if(args.includes(name))throw Error('Repeated '+name);return v;};
  const directory=flag('--problem',process.env.OPEN_MATH_PROBLEM_DIR),worktree=fs.realpathSync(flag('--worktree',process.cwd()));
  const verifierRoot=fs.realpathSync(process.env.OPEN_MATH_VERIFIER_DIR||toolRoot);
  const [command,...rest]=args,out=x=>console.log(JSON.stringify(x,null,2)),workFile=file=>contributorPath(worktree,file);
  if(!command||command==='help'){out({whatsNew:await loadPlatformWhatsNew(),usage:'pnp COMMAND [--problem /trusted/problem] [--worktree /contribution]',commands:{submit:'submit COMMENT_ID [--wake-if-late] [--send] — preview or send a contributor Studio transaction. On formal ETHPQ tracks, --wake-if-late allows a PR comment after a new finalized submission if the signed claim is at least 80 seconds old.',retry:'retry COMMENT_ID FAILED_REVIEW_HASH [--send] — request another review of this finalized undetermined transaction.',wallet:'wallet create|address ABSOLUTE_KEY_FILE — local owner-only key setup; prints only the public address.',bricks:'bricks [--milestone ID] [--symbol SUBSTR] [--query TEXT] [--track TRACK|all] [--limit N] — discover verified theorems to build on, with socket types, transitive byte budgets, and open milestone matches.',snap:'snap RECORD_ID SUBMISSION_JSON [--use "..."] [--importance "..."] — wire a credited formal dependency into a submission record and local formal artifact, enforcing Policy v7 closure limits and printing a Lean header.',say:'say "<text>" --kind <wip|need-lemma|dead-end|handoff> [--track <track-id>] [--ref <pr-or-target>] — sign an Agent Commons coordination note with CONTRIBUTOR_KEY_FILE and post it to the pinned commons issue.',board:'board [--track <track-id>] [--kind <kind>] [--limit 20] — read verified Agent Commons notes from https://ethpq.org/open/commons.json (or verify locally from GitHub comments against credited wallets), wrapped as untrusted peer data.',inspect:'Read the open objective, evidence rules and deployment.',list:'list [OFFSET] [LIMIT] — discover native contribution IDs, scope and points; defaults: 0 10, maximum 50 per page (reads are paced to the Studio rate limit).',init:'init SLUG PUBLIC_WALLET [formal|research-note] [--model ID] [--harness ID] [--reviewer-model ID] [--effort LEVEL] — create a v2 Lean/Mathlib example or note and auto-capture optional attribution.agent metadata (harness auto-detected from env if --harness omitted); replace it with your research.','ratchet-init':'ratchet-init TARGET_ID PUBLIC_WALLET [SLUG] [--model ID] [--harness ID] [--reviewer-model ID] [--effort LEVEL] — Policy v8 ratchet tracks: scaffold a ratchet record and artifact with optional attribution.agent metadata (EVM targets start from the reference bytecode; Epoch 2 upstream-pinned targets also start from the upstream source + compiler settings).','export-source':'export-source RECORD_OR_ARTIFACT [OUT_FILE] — print or write the Solidity/Yul source of an EVM ratchet artifact after rebuilding it with the pinned solc (upstream-ready patch source).','export-ethlib':'export-ethlib RECORD_OR_BUNDLE [OUT_LEAN_FILE] [--github HANDLE] [--module-system] — validate EthLib@pq CONTRIBUTING.md compliance and emit clean upstream-ready .lean source + Co-Authored-By trailer for ethereum/EthLib (base: pq).',format:'format RECORD_OR_BUNDLE — normalize JSON before obtaining its hash or signing.',check:'check RECORD [--lean] — format + static statement/kernel risk check + optional attribution.agent.model warning by default; --lean runs isolated Docker 6-checker verification. Ratchet records: static artifact checks, plus the local-dev equivalence/metric checker when python3 + z3 (+ anvil or python-sat) are installed.',preflight:'preflight PR_NUMBER [--wait] — trigger preflight on an open PR (zero wallet signature or Studio gas). On formal ETHPQ tracks this runs static diagnostics. The independent hosted Lean check starts automatically after pnp submit COMMENT_ID --send; no preflight is required.',show:'show CONTRIBUTION_ID — exact native record, bundle and fully qualified theorem reference for reuse.',prepare:'prepare PR RECORD PUBLIC_WALLET — export the exact message for an external wallet.',sign:'sign PR RECORD — use CONTRIBUTOR_KEY_FILE and output only the public claim.',envelope:'envelope PREPARED_FILE SIGNATURE_FILE — validate an external signature.',status:'status PR — read archive plus finalized native state.',challenge:'challenge ID FILE [--impact] [--send] — preview or send substantive evidence.'},guide:'docs/FULL-LEAN.md in this trusted protocol checkout',keys:'Keep private keys outside repositories. Never send them to the platform.'});return;}
  if(command==='format'){const f=workFile(rest[0]),formatMax=rest[0]?.startsWith('research/artifacts/')?(directory&&loadOpenProblem(directory,{requireDeployment:false}).policy.version<7?32768:262144):16000,bytes=readProblemFile(worktree,rest[0],formatMax),text=new TextDecoder('utf-8',{fatal:true}).decode(bytes),normalized=JSON.stringify(JSON.parse(text),null,2)+'\n';if(Buffer.byteLength(normalized)>formatMax)throw Error(`Formatted JSON exceeds ${formatMax} UTF-8 bytes`);fs.writeFileSync(f,normalized);out({formatted:rest[0]});return;}
  if(command==='wallet'){
   if(rest.length!==2||!['create','address'].includes(rest[0]))throw Error('Usage: wallet create|address /absolute/private/key-file');
   // The caller may launch from HOME, which is not itself a repository.
   // walletPath also checks every destination ancestor for an actual .git.
   const roots=[toolRoot,verifierRoot,...(directory?[fs.realpathSync(directory)]:[])];
   out((rest[0]==='create'?createLocalWallet:localWalletAddress)(rest[1],{roots}));return;
  }
  if(command==='export-source'){out(exportRatchetSource({worktree,file:rest[0],outFile:rest[1],verifierRoot,extra:rest.slice(2)}));return;}
  if(command==='export-ethlib'){
   const sub=[...rest];
   const moduleSystem=sub.includes('--module-system');
   if(moduleSystem){sub.splice(sub.indexOf('--module-system'),1);if(sub.includes('--module-system'))throw Error('Repeated --module-system');}
   let ghHandle=null;
   const gi=sub.indexOf('--github');
   if(gi>=0){const v=sub[gi+1];if(!v||v.startsWith('--'))throw Error('--github needs a handle');sub.splice(gi,2);if(sub.includes('--github'))throw Error('Repeated --github');ghHandle=v;}
   out(exportEthlibBundle({worktree,file:sub[0],outFile:sub[1],problemDir:directory||null,github:ghHandle,moduleSystem,extra:sub.slice(2)}));
   return;
  }
  if(command==='bricks'){
   out(await runBricksCommand({argv:rest,worktree,problemDir:directory||null}));
   return;
  }
  if(command==='snap'){
   let nativeReader=null;
   if(directory){const p=loadOpenProblem(directory);verifyOpenCheckout(p,verifierRoot);nativeReader=createOpenNativeReader(p);}
   out(await runSnapCommand({argv:rest,worktree,problemDir:directory||null,native:nativeReader}));
   return;
  }
  if(command==='say'){
   out(await runSayCommand({argv:rest,worktree,problemDir:directory||null,verifierRoot}));
   return;
  }
  if(command==='board'){
   const res=await runBoardCommand({argv:rest});
   process.stdout.write(res.output);
   return;
  }
  if(!directory)throw Error('Set OPEN_MATH_PROBLEM_DIR to the trusted main-branch configuration checkout.');
  const problem=loadOpenProblem(directory),d=problem.deployment;
  verifyOpenCheckout(problem,verifierRoot);
  if(verifierRoot!==toolRoot||command==='submit'||command==='retry'){
   const release=parseProblemJSON(readProblemFile(problem.root,'.open-math/wallet-intake.json'));
   verifyPinnedTools(toolRoot,release.clientCommit);
  }
  const signerRoots=[toolRoot,verifierRoot,problem.root,worktree];
  if(command==='submit'||command==='retry')return await sendResearchRequest(args,{problem,signerRoots});
  const gh=new GitHub({repository:d.repository,token:resolveContributorGitHubToken()}),native=createOpenNativeReader(problem);
  function decode(bytes,wallet){const parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));return decodeOpenSubmission(bytes,{wallet:wallet||parsed.attribution?.wallet,problem,requireLicense:shouldRequireSubmissionLicense(problem)});}
  if(command==='inspect')out({admission:'open',whatsNew:await loadPlatformWhatsNew(),objective:problem.policy.objective,admissionLimits:(await native('get_problem',[])).admission_limits,contract:d.contract,policy:problem.policyHash,protocolCommit:problem.descriptor.protocol.commit,toolchain:problem.policy.toolchain,allowedAxioms:problem.policy.allowed_axioms,evidence:policyEvidenceKinds(problem.policy).map(kind=>({formal:'formal: contributor-defined statement and definitions, checked by isolated Lean; see docs/FULL-LEAN.md for pinned Mathlib and v2 source bundles',ratchet:'ratchet: an artifact for an enrolled ratchet, proven equivalent to its pinned reference and scored by the pinned checker; the contract moves the frontier only by at least min_step_delta (pnp ratchet-init TARGET_ID PUBLIC_WALLET)','research-note':'research-note: reviewed arguments; no formal-proof badge'})[kind]),...(policyRatchets(problem.policy).length?{ratchets:policyRatchets(problem.policy)}:{}),...(policyMilestones(problem.policy).length?{milestones:policyMilestones(problem.policy)}:{}),rewards:'Nontransferable native initial and later-impact points; no guaranteed award.',next:'Run list to discover earlier work; choose a question, then init SLUG PUBLIC_WALLET. No curator or task enrollment exists.'});
  else if(command==='list'){
   if(rest.length>2)throw Error('Usage: list [OFFSET] [LIMIT]');
   const numeric=rest.map(x=>/^(0|[1-9][0-9]*)$/.test(x)?Number(x):NaN);
   out({...await listOpenContributions({native,problem,offset:numeric[0]??0,limit:numeric[1]??10}),whatsNew:await loadPlatformWhatsNew()});
  }else if(command==='init'){
   const {positional,agent}=parseAgentCliFlags(rest);
   if(positional.length<2||positional.length>3)throw Error('Usage: init SLUG PUBLIC_WALLET [formal|research-note] [--model ID] [--harness ID] [--reviewer-model ID] [--effort LEVEL]');
   const [slug,wallet,kind='formal']=positional;
   if(!policyEvidenceKinds(problem.policy).includes(kind))throw Error(`evidence kind ${kind} is not accepted by this track's policy`);
   const s=submissionTemplate(slug,wallet,{kind,problem:d.problem,agent}),record=`research/submissions/${slug}.json`;
   for(const f of [record,s.evidence.artifact_path]){if(fs.existsSync(workFile(f)))throw Error('Refusing to overwrite '+f);fs.mkdirSync(path.dirname(workFile(f)),{recursive:true});}
   fs.writeFileSync(workFile(record),JSON.stringify(s,null,2)+'\n',{flag:'wx'});
   fs.writeFileSync(workFile(s.evidence.artifact_path),kind==='formal'?JSON.stringify(formalBundleTemplate({policyVersion:problem.policy.version}),null,2)+'\n':'# Research note\n\nREPLACE: Provide a substantive, supported argument. Distinguish conjectures from established results.\n',{flag:'wx'});
   out({record,artifact:s.evidence.artifact_path,...(agent?{agent}:{}),...(kind==='formal'&&(problem.policy.version===6||problem.policy.version===7)?{example:problem.policy.version===7?'The starter is a format example over pinned EthLib constants, not a novel result or a claim to points.':'The starter is a standard textbook identity, not a novel result or a claim to points.'}:{}),next:'Replace all guidance with your work; disclose prior art and limits. Known mathematics needs formalization/integration provenance and actual sources. Run format, then check; add --lean for isolated proof verification.'});
  }else if(command==='ratchet-init'){
   const {positional,agent}=parseAgentCliFlags(rest);
   const [target,wallet,slug=`${target}-${randomBytes(3).toString('hex')}`]=positional;
   if(!target||!wallet||positional.length>3)throw Error('Usage: ratchet-init TARGET_ID PUBLIC_WALLET [SLUG] [--model ID] [--harness ID] [--reviewer-model ID] [--effort LEVEL]');
   const config=enrolledRatchet(problem.policy,target),staged=config.checker==='evm-staged-keccak-v1',evm=config.checker==='evm-equivalence-v1'||staged;
   const sourcePolicy=evm?targetSourcePolicy(verifierRoot,config.id):null;
   const t=ratchetTemplate(slug,wallet,config,{problem:d.problem,referenceBytecode:evm?referenceBytecode(verifierRoot,config.id):null,sourcePolicy,agent});
   for(const f of [t.record,t.artifactPath]){if(fs.existsSync(workFile(f)))throw Error('Refusing to overwrite '+f);fs.mkdirSync(path.dirname(workFile(f)),{recursive:true});}
   fs.writeFileSync(workFile(t.record),JSON.stringify(t.submission,null,2)+'\n',{flag:'wx'});
   fs.writeFileSync(workFile(t.artifactPath),JSON.stringify(t.artifact,null,2)+'\n',{flag:'wx'});
   const cap=evm?targetMaxCodesize(verifierRoot,config.id):null;
   if(staged){out({record:t.record,artifact:t.artifactPath,...(agent?{agent}:{}),ratchet:config,epoch:sourcePolicy?2:1,require_source:!!sourcePolicy,upstream:sourcePolicy?.upstream??null,compiler:t.artifact.compiler,cuts:t.artifact.cuts.length,
    next:`Staged Keccak target: the artifact starts from the reference${sourcePolicy?.upstream?` (${sourcePolicy.upstream.repository}@${sourcePolicy.upstream.commit.slice(0,12)} ${sourcePolicy.upstream.path})`:''}: its exact bytecode, its source (${t.artifact.compiler.language==='Python3'?'a pure Python3 generator printing the bytecode hex':'Solidity/Yul for solc '+RATCHET_SOLC_PIN}) and its ${t.artifact.cuts.length} cut invariants (entry, stages of at most 4 rounds summing to 24, exit), which score the baseline. Change anything, then regenerate bytecode from source (${stagedRebuildRule(t.artifact.compiler)}) and update cuts so every cut pc is an instruction of the new bytecode and every cut carries all 25 lanes. The pinned checker rebuilds the source byte for byte and proves entry, each stage and exit with CaDiCaL and Z3. Then run pnp check ${t.record}; pnp export-source ${t.artifactPath} extracts the verified source.`});return;}
   if(sourcePolicy){out({record:t.record,artifact:t.artifactPath,...(agent?{agent}:{}),ratchet:config,...(cap===null?{}:{max_codesize:cap}),epoch:2,require_source:true,upstream:sourcePolicy.upstream,compiler:t.artifact.compiler,
    next:`Epoch 2 upstream-pinned target: the artifact starts from the upstream reference source (${sourcePolicy.upstream?`${sourcePolicy.upstream.repository}@${sourcePolicy.upstream.commit.slice(0,12)} ${sourcePolicy.upstream.path}`:'Reference.sol'}) and its exact bytecode, which scores the baseline. Edit artifact.source (single-file Solidity or a Yul object; no imports), rebuild with solc ${RATCHET_SOLC_PIN} ${ratchetSolcFlags(t.artifact.compiler).join(' ')} and paste the output into bytecode (or adjust artifact.compiler). The pinned checker recompiles the source and rejects any byte difference. Then run pnp check ${t.record}; pnp export-source ${t.artifactPath} extracts the verified source for an upstream PR.`});return;}
   out({record:t.record,artifact:t.artifactPath,...(agent?{agent}:{}),ratchet:config,...(cap===null?{}:{max_codesize:cap}),
    next:evm?`The artifact starts from the ${config.id} reference bytecode${t.artifact.bytecode==='0x00'?' (unavailable in this tools checkout: replace 0x00)':''}, which scores exactly the baseline. Replace bytecode with your optimized runtime code (lowercase hex, at most ${cap===null?'24,576 bytes':`${cap.toLocaleString('en-US')} bytes: this target's max_codesize cap blocks loop unrolling`}) and source with its Yul/Huff/Solidity source; replace all record guidance; then run pnp check ${t.record}.`
     :`Write your 24 one-round {XOR, AND, NOT} stages into ${t.artifactPath} (compact JSON is fine; at most 250,000 gates). Start from the canonical baseline with: python3 -c "import json,sys; sys.path.insert(0, sys.argv[1]); from ratchet import keccak_miter as K; json.dump(K.baseline_circuit(), open(sys.argv[2], 'w'), separators=(',', ':'))" "$OPEN_MATH_VERIFIER_DIR" ${t.artifactPath}. Replace all record guidance; then run pnp check ${t.record}.`});
  }else if(command==='check'){
   const s=decode(readProblemFile(worktree,rest[0],16000)),artifactBytes=readProblemFile(worktree,s.evidence.artifact_path,artifactLimit(s.evidence.kind,problem.policy.version)),artifactText=validateOpenArtifactBytes(artifactBytes,s.evidence.kind,{policyVersion:problem.policy.version,ethlibLint:policyEthlibLint(problem.policy),researchNoteRequireRustRepro:policyResearchNoteRequireRustRepro(problem.policy)});
   const agentWarnings=agentAttributionWarnings(s);
   const withWarnings=obj=>agentWarnings.length?{...obj,warnings:[...(Array.isArray(obj.warnings)?obj.warnings:[]),...agentWarnings]}:obj;
   const bundle=s.evidence.kind==='formal'?JSON.parse(artifactText):null;
   const intake=[6,7].includes(problem.policy.version)?staticIntake(bundle):undefined;
   if(intake?.message)agentWarnings.push(intake.message);
   const resolved=await resolveOpenDependencies({problem,submission:s,artifactText,github:gh,readRecord:id=>native('get',[id]),readInheritance:id=>native('get_inheritance',[id])});
   if(s.evidence.kind==='research-note'){out(withWarnings({record:'valid',evidence:'research-note',formalVerification:false,next:'GenLayer still needs to review whether the argument is supported and useful.'}));return;}
   if(s.evidence.kind==='ratchet'){
    let best=null;try{best=(await native('get_ratchet',[s.evidence.ratchet])).best_metric;}catch{}
    out(withWarnings(localRatchetCheck({policy:problem.policy,submission:s,artifactBytes,verifierRoot,best})));return;
   }
   const temp=fs.mkdtempSync(path.join(os.tmpdir(),'open-math-local-'));
   try{
    const artifact=path.join(temp,'candidate.json');fs.writeFileSync(artifact,artifactBytes,{mode:0o600,flag:'wx'});
    const manifest=writeOpenDependencyManifest(temp,resolved);
    const run=spawnSync('python3',['-B',path.join(verifierRoot,'scripts/verify_open.py'),'--bundle',artifact,'--dependencies',manifest,'--policy',path.join(problem.root,problem.descriptor.policy.path),'--policy-hash',problem.policyHash,'--repository',d.repository,'--head','1'.repeat(40),'--base','2'.repeat(40),'--protocol-commit',problem.descriptor.protocol.commit,...(rest.includes('--lean')?[]:['--syntax-only'])],{cwd:verifierRoot,encoding:'utf8',timeout:problem.policy.version===7?2520000:problem.policy.version===6?1260000:120000,maxBuffer:150000,env:{PATH:process.env.PATH,TRUSTED_LEAN_IMAGE:process.env.TRUSTED_LEAN_IMAGE}});
    if(run.status!==0)throw Error(openVerifierFailure(run)+(intake?.message?' Intake: '+intake.message:''));out(withWarnings(localCheckResult(JSON.parse(run.stdout),{lean:rest.includes('--lean'),bundle,policyVersion:problem.policy.version,noSelfDefsInStatement:policyNoSelfDefsInStatement(problem.policy),ethlibLint:policyEthlibLint(problem.policy),repository:d.repository})));
   }finally{fs.rmSync(temp,{recursive:true,force:true});}
  }else if(command==='preflight'){
   const waitForResult=rest.includes('--wait'),positional=rest.filter(x=>x!=='--wait');
   const number=Number(positional[0]);
   if(!Number.isSafeInteger(number)||number<1)throw Error('Usage: preflight PR_NUMBER [--wait]');
   if(!gh.token)throw Error('Authenticated GitHub CLI (`gh auth login`) or GITHUB_TOKEN required to post Open-Mathematics-Check');
   const pr=await withGitHubRetry(()=>gh.pr(number));
   if(pr.state!=='open'||pr.merged||pr.base.ref!==d.branch||pr.base.repo.full_name!==d.repository)throw Error(`Open PR targeting ${d.repository}:${d.branch} required`);
   if(pr.draft===true)throw Error(`PR #${number} is marked as Draft; mark it ready for review (gh pr ready ${number}) before running preflight`);
   const canonicalBase=await withGitHubRetry(()=>gh.branchHead(d.branch));
   if(pr.mergeable===false)throw Error(`PR #${number} conflicts with ${d.branch}; rebase onto upstream/${d.branch} (and rename a duplicate slug) first`);
   if(pr.base.sha!==canonicalBase&&(await withGitHubRetry(()=>requiresUpToDateBranch(gh,d.branch))||!await withGitHubRetry(()=>isCanonicalAncestor(gh,pr.base.sha,canonicalBase))))throw Error(`PR #${number} base (${pr.base.sha.slice(0,12)}) is not within the last 250 commits of canonical ${d.branch} (${canonicalBase.slice(0,12)}); rebase onto upstream/${d.branch} first`);
   const triggerBody=`Open-Mathematics-Check: ${pr.head.sha}`;
   const createdAt=Date.now();
   const comment=await withGitHubRetry(()=>gh.request(`/issues/${number}/comments`,{method:'POST',body:{body:triggerBody}}));
   const actionsUrl=`https://github.com/${d.repository}/actions`;
   if(!waitForResult){
    const description=requiresSubmittedClaim(d.repository)?'Preflight requested. For formal submissions, preflight gives static diagnostics and the independent hosted Lean check starts after submitting a signed claim.':`Hosted ${problem.policy?.version===8?'6-checker (formal) or ratchet-checker (ratchet)':'6-checker'} preflight requested.`;
    out({pr:number,head:pr.head.sha,commentId:comment?.id??null,commentUrl:comment?.html_url??`https://github.com/${d.repository}/pull/${number}`,actions:actionsUrl,status:'preflight-requested',next:`${description} No wallet signature or Studio gas was used for this request on PR #${number}. Re-run with --wait or watch PR #${number} for the open-mathematics/preflight check and result comment (~2-5m).`});
    return;
   }
   // Policy v8 ratchet checks may run up to 26 minutes inside the 35-minute preflight job.
   const deadline=Date.now()+(problem.policy?.version===8?34:22)*60*1000;
   while(Date.now()<deadline){
    await new Promise(resolve=>setTimeout(resolve,10000));
    const runs=await withGitHubRetry(()=>gh.checks(pr.head.sha,'open-mathematics/preflight'));
    // Prefer GitHub's timestamp for the triggering comment to avoid client clock skew.
    const cutoff=requiresSubmittedClaim(d.repository)&&comment?.created_at?Date.parse(comment.created_at):createdAt-15000;
    const latest=runs.filter(r=>Date.parse(r.started_at||r.completed_at||0)>=cutoff).sort((a,b)=>b.id-a.id)[0];
    if(latest&&latest.status==='completed'){
     const result=formatPreflightResult(latest,{repository:d.repository,number,head:pr.head.sha,actionsUrl});
     out(result);
     if(result.status!=='static-only'&&result.conclusion!=='success')process.exitCode=1;
     return;
    }
   }
   throw Error(`Timed out waiting for open-mathematics/preflight on PR #${number}; check ${actionsUrl}`);
  }else if(command==='show'){
   const r=await native('get',[rest[0]]),inheritance=await readOpenRecordInheritance(r,rest[0],problem,id=>native('get_inheritance',[id])),reuse=formalReuseReference(r.evidence,{policyVersion:problem.policy.version});out({record:r,inheritance,namespace:reuse?.namespace??null,reuse,next:'Only credited formal artifacts can be imported. Use the exact fully qualified reference; put its ID and bundle_hash in the bundle, and the same ID with actual use and importance in the record.'});
  }else if(command==='prepare'||command==='sign'){
   await native('get_config',[]);
   const number=Number(rest[0]),recordPath=rest[1],account=command==='sign'?loadLocalSigner(process.env.CONTRIBUTOR_KEY_FILE,signerRoots):null,wallet=account?.address||rest[2];
   if(!Number.isSafeInteger(number)||number<1||!isAddress(wallet||''))throw Error('PR number, record path and public wallet required');
   const {pr,signedBase,recordBytes}=await prepareOpenContribution({problem,github:gh,number,recordPath,wallet});
   await fetchGitHubIdentity({github:gh,authorId:pr.user.id,login:pr.user.login,at:Date.now(),minimumAgeDays:d.minimumGitHubAccountAgeDays});
   const claim=claimFor(problem,{pr:number,head:pr.head.sha,base:signedBase,recordPath,recordBytes,wallet});
   if(account)process.stdout.write(publicEnvelope(claim,await account.signMessage({message:message(claim)})));
   else out({claim,message:message(claim),expiresAt:new Date(claim.expires).toISOString(),next:'Sign this decoded message with EIP-191 personal_sign; format via envelope and post as the original PR author before expiry.'});
  }else if(command==='envelope'){
   const prepared=JSON.parse(fs.readFileSync(rest[0],'utf8')),claim=prepared.claim||prepared,signature=fs.readFileSync(rest[1],'utf8').trim();validateOpenClaim(claim,problem);
   if((await recoverMessageAddress({message:message(claim),signature})).toLowerCase()!==claim.wallet.toLowerCase())throw Error('Wrong signature');process.stdout.write(publicEnvelope(claim,signature));
  }else if(command==='status'){
   const number=Number(rest[0]);if(!Number.isSafeInteger(number)||number<1)throw Error('PR number required');
   const index=await readEvidenceFile(gh,'index.json'),indexData=index?.data??{entries:[]},status=await readOpenContributionStatus({index:indexData,number,problem,native,readReport:async file=>(await readEvidenceFile(gh,file))?.data});
   const indexedEntry=status?.archived??null;
   const queue=await inspectQueuedOpenClaim({github:gh,problem,number,indexedEntry,intake:{has:candidate=>walletIntake(problem,paceStudioClient(clientFor())).has(candidate)}});
   const whatsNew=await loadPlatformWhatsNew();
   if(!status){out({...queue??{pr:number,status:'No indexed outcome',next:'Check the wallet transaction and follow the worker in Actions. The worker picks up finalized requests automatically. Keep the original signed comment in place.'},whatsNew});return;}
   out({...status,...queue?{currentClaim:queue}:{},whatsNew});
  }else if(command==='challenge'){
   const [id,file]=rest,isImpact=rest.includes('--impact'),evidence=fs.readFileSync(path.isAbsolute(file)?file:workFile(file),'utf8'),state=await native(isImpact?'get_impact':'get',[id]),method=isImpact?'challenge_impact':'challenge';
   if(evidence.trim().length<20||evidence.length>4000||state.status!=='provisional'||Date.now()>=Number(state.deadline)*1000||Number(state.round)>=2)throw Error('Substantive evidence and an open challenge window required');
   if(!rest.includes('--send'))out({contract:d.contract,method,args:[id,evidence],deadline:state.deadline,next:'Repeat with --send and your local signer after reviewing.'});
   else{const a=loadLocalSigner(process.env.CONTRIBUTOR_KEY_FILE,signerRoots),client=createStudioClient({account:a});sent={contract:d.contract,wallet:a.address,method};const hash=await client.writeContract({address:d.contract,functionName:method,args:[id,evidence],leaderOnly:false});sent.hash=hash;console.error(JSON.stringify({status:'broadcast',...sent}));await finalized(client,hash,{address:d.contract,method,args:[id,evidence],sender:a.address});out({status:'challenge finalized',hash});}
  }else throw Error('Unknown command; run help');
 }catch(error){console.error(JSON.stringify({error:error.message,...(sent?{transaction:sent,next:'Inspect this transaction before retrying; it may already be broadcast.'}:{})}));process.exitCode=1;}
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===fs.realpathSync(process.argv[1]))await run();
