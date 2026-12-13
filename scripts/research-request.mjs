// Submit from a contributor's Studio wallet. The GitHub comment binds its author to the signed claim.
import {GitHub} from '../src/github.mjs';
import {walletIntake,walletRequest} from '../src/wallet-intake.mjs';
import {clientFor,read,finalized} from '../github/runtime.mjs';
import {exactOpenReport,MAX_COMMENT_PAGES,readOpenClaimComment,requestPages,requireClaimAuthor,withChainPolicyGrace} from '../github/open-select.mjs';
import {readEvidenceFile} from '../github/evidence-file.mjs';
import {listPreverifyArtifacts} from '../github/preverify-cache.mjs';
import {resolveContributorGitHubToken} from './contributor-local.mjs';
import {loadLocalSigner} from './problem-agent.mjs';
import {createStudioClient} from '../src/studio-client.mjs';
import {openClaimStillMergeable} from '../src/canonical-ancestor.mjs';
import {requiresSubmittedClaim} from '../src/hosted-lean.mjs';

// The GenLayer CLI infers scalar types. Only offer a shell command when every
// argument round-trips with its native type, including unusual numeric digests.
export function cliSubmission(address,request){
 if(request.method!=='submit')return null;
 const [claim,pr,comment]=request.args;
 if(!/^0x[0-9a-fA-F]{40}$/.test(address)||!/^[0-9a-f]{64}$/.test(claim)||!Number.isNaN(Number(claim))||
    ![pr,comment].every(value=>Number.isSafeInteger(value)&&value>0))return null;
 return `genlayer write ${address} submit --args ${claim} ${pr} ${comment}`;
}

export function staleBaseMessage({claim,branch,canonicalHead,prBase,reason}){
 const why=reason==='path-collision'||reason==='conflict'
  ?`. Its submission slug (${claim.submission_path} or its matching artifact) already exists on ${branch} or GitHub reports a conflict, so this claim can never merge and sending it would waste a Studio transaction. Rename to a new unique slug, rebase and sign a fresh claim: `
  :`. ${!reason||reason==='strict-branch'?'Another contribution merged first':'The signed base is outside the 250-commit canonical ancestor window'}, so this claim can never merge and sending it would waste a Studio transaction. Rebase and sign a fresh claim: `;
 return `The signed PR is no longer current: claim ${claim.pr} was signed against base ${claim.base.slice(0,12)}, but current ${branch} head is ${canonicalHead.slice(0,12)}`+
  (prBase&&prBase!==canonicalHead?` (PR base ${prBase.slice(0,12)})`:'')+why+
  `git fetch origin ${branch} && git rebase origin/${branch} && git push --force-with-lease; then pnp sign ${claim.pr} ${claim.submission_path} > /tmp/claim.md && gh pr comment ${claim.pr} --body-file /tmp/claim.md; then pnp submit <NEW_COMMENT_ID> --send`;
}

// A canonical merge during finality makes this finalized claim stale; tell the contributor now.
// `stillMergeable` (from the ancestor-snapshot check) suppresses the warning when
// research advanced without touching this claim's paths.
export function postFinalityBaseWarning({claim,branch,postHead,stillMergeable=false}){
 if(!postHead||postHead===claim.base||stillMergeable===true)return {};
 return {staleBaseAfterFinality:true,currentCanonicalBase:postHead,
  warning:'Canonical '+branch+' advanced to '+postHead.slice(0,12)+' while your submit transaction was finalizing; rebase onto origin/'+branch+' and sign + submit a fresh claim now (no need to wait for the queue).'};
}

async function postLateWake({github,candidate,authorId,body,now}){
 if(!github.token||now()-Date.parse(candidate.createdAt)<80_000)return;
 const {claim,commentId,createdAt,id,envelope}=candidate,path=`/issues/${claim.pr}/comments`;
 const [actor,comments,saved,artifacts]=await Promise.all([
  github.fetcher('https://api.github.com/user',{redirect:'error',signal:AbortSignal.timeout(8000),
   headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${github.token}`}}),
  requestPages(github,path,MAX_COMMENT_PAGES),
  readEvidenceFile(github,`reports/${id}.json`,{shaOnly:true}),
  listPreverifyArtifacts({github,id}),
 ]);
 // A full final page may hide an existing wake. Leave the manual hint available.
 if(saved||artifacts.length||!comments||comments.length>=100*MAX_COMMENT_PAGES||
    comments.some(comment=>comment.user?.id===authorId&&comment.body?.trim()===body))return;
 if(!actor.ok||actor.redirected||(await actor.json())?.id!==authorId)return;
 const pr=await github.bindAuthor(envelope,{commentId,createdAt});
 if(pr.user.id!==authorId||pr.state!=='open'||pr.merged!==false||pr.draft===true||pr.base.ref!==claim.branch||
    !(await openClaimStillMergeable({github,claim,pr})).ok)return;
 const posted=await github.request(path,{method:'POST',body:{body}});
 if(Number.isSafeInteger(posted?.id)&&posted.id>0)return posted.id;
}

export async function sendResearchRequest(args,{problem,signerRoots}, {
 makeGitHub=repository=>new GitHub({repository,token:resolveContributorGitHubToken()}),
 makeClient=clientFor,makeIntake=walletIntake,loadSigner=loadLocalSigner,makeSigner=createStudioClient,
 confirm=finalized,now=Date.now,
}={}){
 const usage='pnp submit COMMENT_ID [--wake-if-late] [--send] | pnp retry COMMENT_ID FAILED_REVIEW_HASH [--send]';
 const [command,comment]=args,prior=command==='retry'?args[2]:undefined;
 const flags=args.slice(command==='retry'?3:2),send=flags.includes('--send'),wake=flags.includes('--wake-if-late');
 if(!['submit','retry'].includes(command)||new Set(flags).size!==flags.length||(send&&args.at(-1)!=='--send')||
    flags.some(flag=>flag!=='--send'&&(flag!=='--wake-if-late'||command!=='submit'))||
    !/^[1-9][0-9]*$/.test(comment)||!Number.isSafeInteger(Number(comment))||
    (command==='retry'&&!/^0x[a-f0-9]{64}$/.test(prior)))throw Error(usage);
 const d=problem.deployment,github=makeGitHub(d.repository);
 const client=makeClient(),commentId=Number(comment),original=await github.request('/issues/comments/'+commentId);
 // A claim signed under the previous policy needs the chain's grace window; only then is Studio read this early.
 let candidate;
 try{candidate=await readOpenClaimComment({comment:original,commentId,problem});}
 catch{candidate=await readOpenClaimComment({comment:original,commentId,problem:await withChainPolicyGrace(problem,client)});}
 const {claim,id}=candidate,pr=await github.pr(claim.pr);
 requireClaimAuthor(candidate,original,pr,d);
 if(pr.draft===true)throw Error(`PR #${claim.pr} is marked as Draft; mark it ready for review (gh pr ready ${claim.pr}) before submitting to GenLayer Studio`);
 if(pr.state!=='open'||pr.merged!==false||pr.base.ref!==d.branch||pr.head.sha!==claim.head)throw Error('The signed PR is no longer current');
 const canonicalHead=await github.branchHead(d.branch);
 if(pr.base.sha!==claim.base||canonicalHead!==claim.base||pr.mergeable===false){
  const live=await openClaimStillMergeable({github,claim,pr,canonicalHead});
  if(!live.ok)throw Error(staleBaseMessage({claim,branch:d.branch,canonicalHead,prBase:pr.base.sha,reason:live.reason}));
 }
 const intake=makeIntake(problem,client),previous=prior||'';
 const alreadySent=await intake.has(candidate,previous);
 const request=walletRequest(candidate,previous);
 const info={network:'GenLayer Studio',chainId:61999,contract:intake.contract,sender:claim.wallet,...request};
 const notify='Open-Mathematics-Process: '+commentId;
 if(alreadySent){console.log(JSON.stringify({...info,status:'already finalized',optionalWakeComment:notify},null,2));return;}
 if(prior){
  const record=await read(client,d.contract,'get',[id]),round=Number(record?.round);
  const report=(await readEvidenceFile(github,`reports/${id}.json`))?.data;
  if(!report||!exactOpenReport(candidate,report,d)||!['submitted','challenged'].includes(record?.status)||
     Number(record.adjudication_started_round)!==round||Number(record.adjudication_finished_round)===round||
     report.transactions?.[`adjudicate-r${round}`]?.hash!==prior||!await intake.canRetry(candidate,prior,round))
   throw Error('Retry requires the latest finalized undetermined review of this open claim and round');
 }
 if(!send){console.log(JSON.stringify({...info,studio:'https://studio.genlayer.com/contracts?import-contract='+intake.contract,genlayerCli:cliSubmission(intake.contract,request),next:'Repeat with --send to use GenLayerJS. For the optional CLI command, select studionet and confirm the active account matches sender.'},null,2));return;}
 const account=loadSigner(process.env.CONTRIBUTOR_KEY_FILE,signerRoots);
 if(account.address.toLowerCase()!==claim.wallet.toLowerCase())throw Error('The transaction sender must be the wallet that signed this claim');
 const signer=makeSigner({account});
 if(await signer.getChainId()!==61999)throw Error('GenLayer Studio testnet (Studionet) chain ID 61999 required');
 const hash=await signer.writeContract({address:intake.contract,functionName:request.method,args:request.args,leaderOnly:false});
 console.error('Broadcast Studio request '+hash+'. Keep this hash if confirmation is interrupted.');
 const receipt=await confirm(client,hash,{address:intake.contract,...request});
 if(receipt.from_address?.toLowerCase()!==claim.wallet.toLowerCase()||!await intake.has(candidate,previous))
  throw Error('Finalized sender or intake state mismatch for '+hash);
 let postHead=null;
 let stillMergeable=false;
 try{
  postHead=await github.branchHead(d.branch);
  if(postHead!==claim.base)stillMergeable=(await openClaimStillMergeable({github,claim,pr:await github.pr(claim.pr),canonicalHead:postHead})).ok;
 }catch(error){console.error('Could not re-read canonical '+d.branch+' after finality: '+error.message);}
 let wakeCommentId;
 if(wake&&requiresSubmittedClaim(d.repository)){
  try{wakeCommentId=await postLateWake({github,candidate,authorId:pr.user.id,body:notify,now});}
  catch{console.error('Could not post the optional wake comment. The Studio request is finalized.');}
 }
 console.log(JSON.stringify({...info,hash,status:'finalized',optionalWakeComment:notify,
  ...(wakeCommentId?{wakeCommentId}:{}),...postFinalityBaseWarning({claim,branch:d.branch,postHead,stillMergeable})},null,2));
}
