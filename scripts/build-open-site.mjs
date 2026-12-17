import fs from 'node:fs';import path from 'node:path';import {fileURLToPath,pathToFileURL} from 'node:url';import {build} from 'esbuild';
import {activityMarkup, initiativeIds, collectInitiativeActivity, publishedActivity} from '../public/open/initiative-activity.mjs';
import {collectContributionArchive} from './contribution-archive.mjs';
import {writePublishedStandings} from './published-standings.mjs';
import {withContributionHistory,publishedArchive} from '../public/open/contribution-pages.mjs';
import {initiativeProgress,progressMarkup} from '../public/open/initiative-progress.mjs';
import {initiativeHeadline,publishInitiativePages,ethpqPage,ethpqAppShell,redirect, trackIconSvg} from './initiative-pages.mjs';
import {creditedRecords} from '../public/open/research-figures.mjs';
import {poolAmount,researchBounty} from '../public/open/external-rewards.mjs';
import {execFileSync} from 'node:child_process';
import {loadOpenProblem,verifyOpenCheckout,readProblemFile,parseProblemJSON} from '../src/open-research.mjs';
import {validateGitHubAccountsDeployment,collectGitHubAccountsSnapshot,validateGitHubAccountsSnapshot} from '../src/github-accounts.mjs';
import {collectFederationSnapshot,validateFederationDeployment,validateFederationSnapshot} from '../src/federation-snapshot.mjs';
import {clientFor,read} from '../github/runtime.mjs';
import {withStudioBatchPacing} from '../github/batch-studio-client.mjs';
import {busyRead,readDelay} from '../github/studio-overload.mjs';
import deployments from '../public/open/wallet-tracks.json' with {type:'json'};
import {releaseProfileLabels,releaseProfileRequest} from './release-profiles.mjs';
import {trackNames,trackResources,readTrackFeed,otherTrackContracts} from '../public/open/problem-directory.mjs';
import {agentTracks,agentPrompt,pendingAgentTracks,platformGuide,ratchetWorkflow,recommendedTarget,studioNetwork} from '../public/open/agent-guide.mjs';
import {agentAppsMarkup} from '../public/open/agent-apps.mjs';
import {blueprintFigure,blueprintKey,stepStates} from '../public/open/blueprint-figure.mjs';
import {createDashboardReaders} from '../src/dashboard-read.mjs';
import {loadPublishedData,PublishedDataUnavailable} from './published-data.mjs';
import {buildAndWriteBricks} from './build-bricks-index.mjs';
import {buildAndWriteModelStats} from './build-model-stats.mjs';
import {buildAndWriteCommons} from './build-commons.mjs';
// Keep the job credential outside the environment inherited by child processes.
const commonsReadToken = (process.env.PNP_PROFILE_READ_TOKEN || process.env.GITHUB_TOKEN || '').trim();
const profileRequest = releaseProfileRequest(process.env.PNP_PROFILE_READ_TOKEN);
delete process.env.PNP_PROFILE_READ_TOKEN;
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const usage='Usage: build-open-site.mjs TRUSTED_PROBLEM OUTPUT [--snapshot | --published LAST_DEPLOYED_SITE | --preview for local layout only] [--protocol-checkout PATH] [--track-configs PATH]';

export function parseOpenSiteArgs(argv,{actions=Boolean(process.env.GITHUB_ACTIONS)}={}){
 const [directory,destination,...options]=argv;
 if(!directory||!destination||directory.startsWith('--')||destination.startsWith('--'))throw Error(usage);
 let preview=false,snapshot=false,published,protocolCheckout,trackConfigs;
 for(let index=0;index<options.length;index++){
  const option=options[index];
  if(option==='--snapshot'&&!snapshot&&!preview&&published===undefined)snapshot=true;
  else if(option==='--preview'&&!preview&&!snapshot&&published===undefined)preview=true;
  else if(option==='--published'&&published===undefined&&!snapshot&&!preview&&options[index+1]&&!options[index+1].startsWith('--'))published=options[++index];
  else if(option==='--protocol-checkout'&&protocolCheckout===undefined&&options[index+1]&&!options[index+1].startsWith('--'))protocolCheckout=options[++index];
  else if(option==='--track-configs'&&!trackConfigs&&options[index+1]&&!options[index+1].startsWith('--'))trackConfigs=options[++index];
  else throw Error(usage);
 }
 if(preview&&(actions||protocolCheckout!==undefined))throw Error(usage);
 return {directory,destination,preview,snapshot,...(published===undefined?{}:{published}),protocolCheckout,...(trackConfigs?{trackConfigs}:{})};
}

function rendererCommit(directory,{preview}){
 const commit=execFileSync('git',['rev-parse','HEAD'],{cwd:directory,encoding:'utf8'}).trim();
 if(!/^[a-f0-9]{40}$/.test(commit))throw Error('Pinned renderer commit required');
 if(!preview){
  execFileSync('git',['diff','--quiet','HEAD','--','.',':!public/open/research-goals.json'],{cwd:directory,stdio:'pipe'});
  if(execFileSync('git',['ls-files','--others','--exclude-standard'],{cwd:directory,encoding:'utf8'}).trim())throw Error('Untracked files in trusted renderer checkout');
 }
 return commit;
}

// Account creation and point settlement can change native state between the
// opening and closing reads. Retry that race without accepting a mixed snapshot.
export async function publishAccountSnapshot(capture, lastPublished) {
 for (let attempt=0;attempt<2;attempt++) {
  try { return await capture(); }
  catch (error) {
   if (error.message !== 'GitHub account ledger: account or source state changed during capture') throw error;
   if (attempt===1) return lastPublished();
  }
 }
}

// Presentation may ship independently. The problem's protocol pin still owns
// all submission tools and snapshot capture; a renderer release never replaces it.
//
// The primary capture runs under the problem's own pin. Older pins surface
// Studio's -32006 slot exhaustion as an SDK version error across the process
// boundary. The version error alone is never a reason to repeat a capture.
export async function capturePrimaryLedger({protocolRoot,directory,destination},
 {env=process.env,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}){
 const output=path.resolve(destination,'ledger-snapshot.json');
 const args=[path.join(protocolRoot,'scripts/capture-open-ledger.mjs'),path.resolve(directory),output];
 const pages=env.GITHUB_ACTIONS==='true'&&env.GITHUB_REPOSITORY==='MuncleUscles/pnp.fun'&&
  env.GITHUB_WORKFLOW_REF==='MuncleUscles/pnp.fun/.github/workflows/pages.yml@refs/heads/main';
 if(!pages)return execFileSync(process.execPath,args,{cwd:protocolRoot,stdio:'inherit'});
 for(let attempt=1;attempt<=2;attempt++){
  try{return execFileSync(process.execPath,args,{cwd:protocolRoot,encoding:'utf8',stdio:['ignore','inherit','pipe']});}
  catch(error){
   fs.rmSync(output,{force:true});
   fs.rmSync(output+'.pending',{force:true});
   if(attempt===2||error.status!==1||error.signal||typeof error.stderr!=='string')throw error;
   const lines=error.stderr.split(/\r?\n/);
   const rpc=lines.findLast(line=>line.startsWith('GenLayer RPC error ('));
   const busy=rpc?.match(/^GenLayer RPC error \(gen_call\): (Server busy: all \d+ execution slots occupied(?:, retry later)?)$/i);
   if(!busy||!lines.includes('JsonRpcVersionUnsupportedError: Version of JSON-RPC protocol is not supported.')||
      lines.findLast(line=>line.startsWith('Details: '))!=='Details: '+busy[1])throw error;
  }
  // One delayed, serial restart. Never reuse partial reads or the prior clock.
  const delay=readDelay(30000,busyRead());
  console.warn(`Studio execution slots busy. Retrying the pinned ledger capture once in ${delay} ms.`);
  await wait(delay);
 }
}

// A build reads the ledgers (`snapshot`), or republishes the data of the last deployed site
// (`published`, a directory holding that site). A push to main uses the second: it changes the
// presentation, and the scheduled build keeps the data current. When the last deploy's data is
// missing or was captured for a different configuration, the build reads the ledgers instead.
export async function buildOpenSite({directory,destination,preview=false,snapshot=false,published,protocolCheckout,trackConfigs},{rendererRoot=root,publishedData=loadPublishedData,commonsLive=!preview&&!process.env.NODE_TEST_CONTEXT,commonsFetch=globalThis.fetch,commonsComments=undefined}={}){
 if(preview&&(snapshot||published!==undefined||protocolCheckout!==undefined||process.env.GITHUB_ACTIONS))throw Error(usage);
 if(snapshot&&published!==undefined)throw Error(usage);
 const p=loadOpenProblem(directory),protocolRoot=protocolCheckout===undefined?rendererRoot:fs.realpathSync(protocolCheckout);
 if(!preview)verifyOpenCheckout(p,protocolRoot);
 const commit=rendererCommit(rendererRoot,{preview});
 const federationPath='.open-math/federation.json';
 const federation=fs.existsSync(path.join(p.root,federationPath));
 if(federation)validateFederationDeployment(parseProblemJSON(readProblemFile(p.root,federationPath)),p);
 const platformSite = p.descriptor.repository === 'MuncleUscles/p-vs-np';
 const trackActivity = {}, trackProblems = {};
 if (trackConfigs) {
  for (const id of Object.keys(otherTrackContracts)) {
   const {descriptor, deployment, policy, policyHash} = loadOpenProblem(path.join(trackConfigs,id));
   if (descriptor.id!==id || descriptor.repository!=='MuncleUscles/'+id || deployment.contract!==deployments[id].ledger || policyHash!==deployments[id].policy) throw Error('Unrecognized track configuration for '+id);
   trackProblems[id]={descriptor,deployment,policy,policyHash,federation:publishesAttribution(deployment)};
  }
 }
 const githubAccounts=fs.existsSync(path.join(p.root,'.open-math/github-accounts.json'))
  ? validateGitHubAccountsDeployment(parseProblemJSON(readProblemFile(p.root,'.open-math/github-accounts.json')),p) : undefined;
 let reuse=null;
 if(published!==undefined){
  try{
   if(!platformSite)throw new PublishedDataUnavailable('only pnp.fun keeps its last deploy');
   reuse=publishedData({directory:published,problem:p,githubAccounts,federation,trackIds:Object.keys(otherTrackContracts),trackProblems});
  }catch(error){
   if(!(error instanceof PublishedDataUnavailable))throw error;
   console.log((process.env.GITHUB_ACTIONS?'::notice::':'')+'Reading the ledgers, because the last deploy’s data cannot be republished: '+error.message);
   snapshot=true;
  }
 }
 // Only fresh CI snapshots report phase durations. Use fixed stage names
 // and aggregate counts so no remote data or identifiers enter these logs.
 let stageStart=performance.now();
 function snapshotTiming(stage,counts={}){
  if(!snapshot||process.env.GITHUB_ACTIONS!=='true')return;
  const now=performance.now();
  console.log(JSON.stringify({snapshotStage:stage,elapsedMs:Math.round(now-stageStart),...counts}));
  stageStart=now;
 }
 fs.mkdirSync(destination,{recursive:true});
 const publish=name=>{
  const file=path.join(destination,name);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,reuse.files[name]);
 };
 fs.rmSync(path.join(destination,'federation-snapshot.json'),{force:true});
 fs.rmSync(path.join(destination,'ledger-snapshot.json'),{force:true});
 if(reuse)publish('ledger-snapshot.json');
 else if(snapshot)await capturePrimaryLedger({protocolRoot,directory,destination});
 snapshotTiming('primary-ledger');
 const profileIds = new Set();
 let nativeProfiles = [];
 const includeAccounts = accounts => accounts.forEach(row => profileIds.add(row.github_author_id));
 fs.rmSync(path.join(destination,'github-accounts-snapshot.json'),{force:true});
 fs.rmSync(path.join(destination,'contributors.json'),{force:true});
 if(githubAccounts){
  if(reuse){
   nativeProfiles = reuse.accounts.accounts;
   includeAccounts(reuse.accounts.accounts);
   publish('github-accounts-snapshot.json');
  }else if(snapshot){
   const client=withStudioBatchPacing(clientFor());if(await client.getChainId()!==githubAccounts.chainId)throw Error('Wrong account ledger chain');
   const accounts=await publishAccountSnapshot(
    ()=>collectGitHubAccountsSnapshot({deployment:githubAccounts,read:(method,args=[])=>read(client,githubAccounts.contract,method,args)}),
    async()=>{
     const response=await fetch('https://pnp.fun/github-accounts-snapshot.json',{signal:AbortSignal.timeout(8000)});
     if (!response.ok) throw Error('Previous verified GitHub account snapshot unavailable');
     return validateGitHubAccountsSnapshot(await response.json(),githubAccounts);
    }
   );
   nativeProfiles = accounts.accounts;
   includeAccounts(accounts.accounts);
   fs.writeFileSync(path.join(destination,'github-accounts-snapshot.json'),JSON.stringify(accounts)+'\n');
  }
 }
 if(reuse&&federation){
  includeAccounts(reuse.federationSnapshot.accounts.rows);
  publish('federation-snapshot.json');
 }else if(snapshot&&federation){
  const {collectFederationSnapshot}=await import(pathToFileURL(path.join(protocolRoot,'src/federation-snapshot.mjs')).href);
  const client=withStudioBatchPacing(clientFor());if(Number(await client.getChainId())!==p.deployment.chainId)throw Error('Wrong federation ledger chain');
  const problem={...p,federation:true};
  const captured=await collectFederationSnapshot({problem,read:(method,args=[])=>read(client,p.deployment.contract,method,args)});
  validateFederationSnapshot(captured,problem);
  includeAccounts(captured.accounts.rows);
  fs.writeFileSync(path.join(destination,'federation-snapshot.json'),JSON.stringify(captured)+'\n');
 }
 snapshotTiming('accounts-and-federation');
 let initiativeActivity, initiativeFeeds, previousSite = null;
 // The standings the last deploy published: kept for a selection this build cannot work out.
 let previousStandings = null;
 if (reuse) {
  try { previousStandings = JSON.parse(fs.readFileSync(path.join(published,'standings.json'),'utf8')); } catch { /* None was published. */ }
  Object.assign(trackActivity,reuse.trackActivity);
  publish('contribution-archive.json');
  initiativeFeeds = Object.fromEntries(withContributionHistory(new Map(Object.entries(trackActivity)),reuse.archive));
  initiativeActivity = reuse.initiativeActivity;
  for(const [id,captured] of Object.entries(reuse.trackFederations)){
   includeAccounts(captured.accounts.rows);
   publish('tracks/'+id+'/federation.json');
  }
 } else if (snapshot && platformSite) {
  try {
   const response = await fetch('https://pnp.fun/problem.json',{signal:AbortSignal.timeout(8000)});
   if (response.ok) previousSite = await response.json();
  } catch { /* Every record is read again, and Studio and GitHub supply the names. */ }
  try {
   const response = await fetch('https://pnp.fun/standings.json',{signal:AbortSignal.timeout(8000)});
   if (response.ok) previousStandings = await response.json();
  } catch { /* A selection this build cannot work out is then left out. */ }
  snapshotTiming('previous-site',{tracks:Object.keys(previousSite?.trackActivity??{}).length});
  const {trackReads,read:primaryRead} = createDashboardReaders({client:clientFor(), contract:p.deployment.contract, trackContracts:otherTrackContracts});
  await Promise.all(Object.entries(trackReads).map(async ([id, readLedger]) => {
   const previousRows = publishedFeedRows(previousSite, id);
   try { trackActivity[id] = await readTrackFeed(id, readLedger, {unchangedPage: previousRows, previous: new Map(previousRows.map(row => [row.id, row]))}); }
   catch (error) { console.warn('Could not publish activity for', id, error.message); }
  }));
  snapshotTiming('track-feeds',{tracks:Object.keys(trackActivity).length});
  const primary = JSON.parse(fs.readFileSync(path.join(destination,'ledger-snapshot.json'),'utf8'));
  const previousArchive=await publishedArchive('https://pnp.fun/contribution-archive.json',30_000);
  snapshotTiming('previous-archive',{tracks:Object.keys(previousArchive?.tracks??{}).length});
  const archive = await collectContributionArchive({...trackActivity,'p-vs-np':primary},
    {...trackProblems,'p-vs-np':p},{...trackReads,'p-vs-np':primaryRead},previousArchive);
  fs.writeFileSync(path.join(destination,'contribution-archive.json'),JSON.stringify(archive));
  snapshotTiming('archive',{tracks:Object.keys(archive.tracks).length});
  initiativeFeeds = Object.fromEntries(withContributionHistory(new Map(Object.entries(trackActivity)),archive));
  const previous = await publishedActivity('https://pnp.fun/ethereum-pq/activity.json');
  try { initiativeActivity = await collectInitiativeActivity(trackReads,previous,initiativeFeeds); }
  catch (error) { initiativeActivity = previous; console.warn('Could not refresh initiative activity:',error.message); }
  // Each bounded attribution capture gets its own interval on the shared RPC queue.
  for(const [id,problem] of Object.entries(trackProblems)){
    const file=path.join(destination,'tracks',id,'federation.json');
    fs.rmSync(file,{force:true});
    if(!problem.federation)continue;
    fs.mkdirSync(path.dirname(file),{recursive:true});
    try {
     const captured=await collectFederationSnapshot({problem,read:trackReads[id]});
     includeAccounts(captured.accounts.rows);
     fs.writeFileSync(file,JSON.stringify(captured)+'\n');
    } catch(error) {
     const kept=await lastPublishedAttribution(id,problem);
     console.warn(kept?'Kept the last published attribution for':'Could not publish current attribution for',id,error.message);
     if(kept){includeAccounts(kept.snapshot.accounts.rows);fs.writeFileSync(file,kept.text);}
    }
  }
 }
 snapshotTiming('initiative-and-attribution');
 for (const feed of Object.values(initiativeFeeds ?? trackActivity)) for (const row of feed.rows) profileIds.add(row.githubAuthorId);
 const previousProfiles = reuse ? reuse.profileLabels : previousSite?.profileLabels ?? [];
 const profileLabels = await releaseProfileLabels(profileIds,nativeProfiles,profileRequest,Array.isArray(previousProfiles) ? previousProfiles : []);
 snapshotTiming('profiles');
 const resources = Object.entries(trackNames).map(([id,name]) => {
  const links = trackResources(id, id === p.descriptor.id ? p.deployment.contract : undefined);
  return `<li${initiativeIds.includes(id)?'':' class="pnp-only"'}><a href="#/problems/${id}">${name}</a><span><a href="${links.contract}" aria-label="${name} contract">Contract</a> · <a href="${links.evidence}" aria-label="${name} public evidence">Evidence</a></span></li>`;
 }).join('\n');
 const template=fs.readFileSync(path.join(rendererRoot,'public/open/index.html'),'utf8');
 const html=template.replace('<!-- track resources -->', resources)
                    .replace('<!-- initiative headline -->', initiativeHeadline)
                    .replace(/<!-- track icon ([a-z0-9-]+) -->/g, (_, id) => trackIconSvg(id))
                    .replace('<!-- initiative activity -->', activityMarkup(initiativeActivity))
                    .replace('<!-- agent track options -->', agentTracks.map(track => `<option value="${track.id}">${track.name}</option>`).join(''))
                    .replace('<!-- agent prompt -->', agentPrompt()).replace('<!-- agent apps -->', agentAppsMarkup(agentPrompt(),'open-in')).replace('src="app.js"', `src="app.js?v=${commit}"`)
                    .replace('href="style.css"', `href="style.css?v=${commit}"`);
 fs.writeFileSync(path.join(destination,'index.html'),html);
 fs.copyFileSync(path.join(rendererRoot,'LICENSE'),path.join(destination,'LICENSE.txt'));
 for(const name of ['style.css','favicon.svg','terms.html'])fs.copyFileSync(path.join(rendererRoot,'public/open',name),path.join(destination,name));
 fs.cpSync(path.join(rendererRoot,'public/open/assets'),path.join(destination,'assets'),{recursive:true});
 const bountiesSource=path.join(rendererRoot,'public/open/bounties.json');
 if(fs.existsSync(bountiesSource)){
  fs.mkdirSync(path.join(destination,'ethereum-pq'),{recursive:true});
  const targets=JSON.parse(fs.readFileSync(bountiesSource,'utf8'));
  fs.writeFileSync(path.join(destination,'ethereum-pq/bounties.json'),JSON.stringify({...targets,researchBounty},null,2)+'\n');
 }
 const summitsSource=path.join(rendererRoot,'public/open/summits.json');
 if(fs.existsSync(summitsSource)){
  for(const rel of ['summits.json','open/summits.json','ethereum-pq/summits.json',...(platformSite?['ethpq/summits.json']:[])]){
   const target=path.join(destination,rel);
   fs.mkdirSync(path.dirname(target),{recursive:true});
   fs.copyFileSync(summitsSource,target);
  }
 }
 const milestonesSource=path.join(rendererRoot,'public/open/milestones.json');
 const liveMilestoneTracks=Object.keys(trackProblems).length
  ? Object.fromEntries(Object.entries(trackProblems).map(([id,prob])=>[id,{status:'live',deployed:true,policy:prob.policyHash,milestones:Array.isArray(prob.policy?.milestones)?prob.policy.milestones:[]}]))
  : null;
 const milestonesPayload=liveMilestoneTracks
  ? JSON.stringify({
     version:1,
     generated:new Date().toISOString().slice(0,10),
     source:'Enrolled policy milestones from each deployed track .open-math/open-policy.json, plus planned pq-theory.',
     tracks:{
      ...liveMilestoneTracks,
      ...(!liveMilestoneTracks['pq-theory']?{'pq-theory':{status:'planned',deployed:false,policy:null,milestones:[]}}:{}),
     },
    },null,2)+'\n'
  : (fs.existsSync(milestonesSource)?fs.readFileSync(milestonesSource,'utf8'):null);
 if(milestonesPayload){
  for(const rel of ['milestones.json','open/milestones.json','ethereum-pq/milestones.json',...(platformSite?['ethpq/milestones.json']:[])]){
   const target=path.join(destination,rel);
   fs.mkdirSync(path.dirname(target),{recursive:true});
   fs.writeFileSync(target,milestonesPayload);
  }
 }
 const blueprintsSource=path.join(rendererRoot,'public/open/blueprints');
 const blueprintFiles=fs.existsSync(blueprintsSource)
  ? fs.readdirSync(blueprintsSource).filter(name=>name.endsWith('.blueprint.json')).sort()
  : [];
 if(blueprintFiles.length){
  for(const target of ['open/blueprints','blueprints']){
   const dir=path.join(destination,target);
   fs.mkdirSync(dir,{recursive:true});
   for(const file of blueprintFiles)fs.copyFileSync(path.join(blueprintsSource,file),path.join(dir,file));
  }
  // The index is the initiative's page, so ethpq.org serves it; the address it had here forwards there.
  fs.mkdirSync(path.join(destination,'ethpq/blueprints'),{recursive:true});
  fs.writeFileSync(path.join(destination,'ethpq/blueprints/index.html'),blueprintIndex(blueprintFiles.map(file=>({file,...JSON.parse(fs.readFileSync(path.join(blueprintsSource,file),'utf8'))})),commit));
  fs.writeFileSync(path.join(destination,'open/blueprints/index.html'),redirect('https://ethpq.org/blueprints/',blueprintsTitle,blueprintsDescription));
 }
 const forecastPath=path.join(p.root,'.open-math/forecasts.json');
 fs.rmSync(path.join(destination,'forecasts-config.json'),{force:true});
 if(fs.existsSync(forecastPath)){
  const forecast=JSON.parse(readProblemFile(p.root,'.open-math/forecasts.json'));
  if(forecast.version!==1||!/^https:\/\/[a-z0-9.-]+$/.test(forecast.api))throw Error('Invalid forecast service configuration');
  fs.writeFileSync(path.join(destination,'forecasts-config.json'),JSON.stringify(forecast)+'\n');
 }
 const presentation={commit,protocolCommit:p.descriptor.protocol.commit,readOnly:false,walletActions:["submit","request_retry","appealTransaction"]};
 fs.writeFileSync(path.join(destination,'problem.json'),JSON.stringify({descriptor:p.descriptor,deployment:p.deployment,policyHash:p.policyHash,policy:p.policy,preview,presentation,trackActivity,trackProblems,profileLabels,...(githubAccounts?{githubAccounts}:{}),...(federation?{federation:true}:{})},null,2)+'\n');
 const review = {
  guide:'https://pnp.fun/#/appeals', pullRequestCheck:'open-mathematics/studio-review',
  network:studioNetwork.cli, lifecycleMethod:'gen_getTransactionLifecycle',
  quoteMethod:'gen_estimateLatestAppealCharge', deadlineField:'appealDeadline',
  submitCommand:'pnp submit COMMENT_ID --send', retryCommand:'pnp retry COMMENT_ID TX_HASH --send',
  optionalWakeComment:'Open-Mathematics-Process: COMMENT_ID',
  retryWhen:'Latest adjudication finalized undetermined on the original current signed PR',
  evidenceChallenge:'pnp challenge CONTRIBUTION_ID evidence.txt --send',
 };
 const shared = {
  changelog:'https://pnp.fun/changelog.json',
  bricks:'https://ethpq.org/bricks.json',
  commons:'https://ethpq.org/commons/',
  commonsFeed:'https://ethpq.org/open/commons.json',
  admission:'open', rewards:'Native nontransferable contribution and later-impact points',
  wallet:'Send submissions and eligible retries from the wallet that signed the claim on the GenLayer Studio testnet.',
  network:studioNetwork, agentCommand:'pnp', transactionClient:'genlayer-js', submissionPage:'https://pnp.fun/#/submit', terms:'https://pnp.fun/terms.html', review,
 };
 const problemManifest = {
  version:5, objective:p.policy.objective, guide:`https://github.com/${p.descriptor.repository}/blob/main/AGENTS.md`,
  protocol:p.descriptor.protocol, liveContract:p.deployment.contract, ...shared,
 };
 const manifest = platformSite ? {
  version:6, objective:'Choose one research track and contribute through its repository and Studio ledger.',
  initiatives:[{id:'ethereum-pq',researchBounty,url:'https://pnp.fun/ethereum-pq/',featuredTrack:'post-quantum-signatures',featuredChallenge:'III-C',recommendedTrack:recommendedTarget.repository.split('/')[1],recommendedProblem:recommendedTarget.id,tracks:['pq-evm-blueprints','post-quantum-signatures','keccak-proving','verified-ethereum','pq-ratchets','pq-theory'],
   // Announced tracks with no deployment yet: a guide URL and launch targets, never a ledger or intake.
   pendingTracks:pendingAgentTracks}],
  guide:platformGuide, tracks:agentTracks, ...shared,
 } : problemManifest;
 fs.writeFileSync(path.join(destination,'agent.json'),JSON.stringify(manifest,null,2)+'\n');
 if (platformSite) {
  let progress = initiativeProgress(initiativeFeeds ?? {},profileLabels);
  if (reuse && !progress?.complete) {
   if (reuse.progress?.complete && progressMarkup(reuse.progress)) progress = reuse.progress;
  } else if (snapshot && !progress?.complete) {
   try {
    const response = await fetch('https://pnp.fun/ethereum-pq/progress.json',{signal:AbortSignal.timeout(8000)});
    const prior = response.ok && await response.json();
    if (prior?.complete && progressMarkup(prior)) progress = prior;
   } catch { /* Publish available results when the previous board is unreachable. */ }
  }
  const credited = creditedRecords(Object.entries(initiativeFeeds ?? {}).flatMap(([track,feed]) => (feed?.rows ?? []).map(row => ({...row,track}))));
  const bricksIndex = buildAndWriteBricks({destination, feeds: initiativeFeeds ?? trackActivity, trackProblems, trackConfigs, profileLabels, rendererRoot});
  const modelStats = buildAndWriteModelStats({destination, feeds: initiativeFeeds ?? trackActivity, trackProblems, trackConfigs, profileLabels, bricksIndex, rendererRoot});
  const commons = await buildAndWriteCommons({destination, feeds: initiativeFeeds ?? trackActivity, trackConfigs, profileLabels, modelStats, rendererRoot, live: commonsLive, fetchImpl: commonsFetch, token: commonsReadToken, comments: commonsComments});
  publishInitiativePages(destination,commit,initiativeActivity,!preview,progress,credited,{bricks:bricksIndex, modelStats, commons});
  // ethpq.org's copy of the app page. A local preview loads the site's files from its own server.
  fs.mkdirSync(path.join(destination,'ethpq/app'),{recursive:true});
  fs.writeFileSync(path.join(destination,'ethpq/app/index.html'),ethpqAppShell(html,preview?'':undefined));
  const bundleOpts={bundle:true,format:'esm',platform:'browser',minify:true,nodePaths:[path.join(rendererRoot,'node_modules'),path.join(root,'node_modules')]};
  await build({entryPoints:[path.join(rendererRoot,'public/open/initiative-page.mjs')],outfile:path.join(destination,'initiative.js'),...bundleOpts});
  const bricksExplorerEntry=path.join(rendererRoot,'public/open/bricks-explorer.mjs');
  if(fs.existsSync(bricksExplorerEntry))await build({entryPoints:[bricksExplorerEntry],outfile:path.join(destination,'bricks-explorer.js'),...bundleOpts});
  const modelFrontierEntry=path.join(rendererRoot,'public/open/model-frontier-client.mjs');
  if(fs.existsSync(modelFrontierEntry))await build({entryPoints:[modelFrontierEntry],outfile:path.join(destination,'model-frontier.js'),...bundleOpts});
  const commonsEntry=path.join(rendererRoot,'public/open/commons-client.mjs');
  if(fs.existsSync(commonsEntry))await build({entryPoints:[commonsEntry],outfile:path.join(destination,'commons.js'),...bundleOpts});
  fs.mkdirSync(path.join(destination,'agents'),{recursive:true});
  for(const [id,problem] of Object.entries(trackProblems)) {
   const manifest={...shared,version:5,objective:problem.policy.objective,guide:agentTracks.find(track=>track.id===id).guide,protocol:problem.descriptor.protocol,liveContract:problem.deployment.contract};
   fs.writeFileSync(path.join(destination,'agents',id+'.json'),JSON.stringify(manifest,null,2)+'\n');
  }
  fs.writeFileSync(path.join(destination,'agents/p-vs-np.json'),JSON.stringify(problemManifest,null,2)+'\n');
  const blueprintLinks = (blueprintFiles.length ? blueprintFiles : [
   'leanpcs-8288-privacy.blueprint.json',
   'peerdas-leanda-blobs.blueprint.json',
   'pq-account-eips.blueprint.json',
   'pq-rollup-consensus-and-accounts.blueprint.json',
   'qrom-hash-signatures.blueprint.json',
  ]).map(file => `- [${file}](https://pnp.fun/open/blueprints/${file})`);
  const llms = [
   '# pnp.fun — Open Autoresearch & Ethereum Post-Quantum Initiative',
   '',
   '> Machine-checked Lean 4.36 + Mathlib research ledgers settled by GenLayer Studio validators on Studionet (chain ID 61999).',
   '',
   '## EthLib Exemplar Bug-Hunt & Parallel Rule Characterization Spotlight (Highest Priority)',
   '',
   '- **#1 Priority — `EthLib` Repo-Wide Bug-Hunting (`MuncleUscles/pq-evm-blueprints`):** Generalize real spec/implementation mismatches across `ethereum/EthLib` from concrete exemplars: `EthLib#6386` (gossip validation vs. fork-choice/block-transition mismatch -> scan sibling `Consensus/Gossip/*` & `Execution/Transactions/FrameInclusion*`), `EthLib#6399` & `#6390` (empty-range / out-of-bounds / default-fallback order-of-operations mismatches vs. `consensus-specs` / `execution-specs`), `EthLib#6588` (Snappy overlong preamble in declared length -> scan RLP/SSZ/devp2p/reqresp/eth72 framing boundaries), and `pq-evm-blueprints#1344` (`EIP-8141` frames, `EIP-7702`, blobs breaking JSON-RPC, Engine API, Beacon API, or Builder/Relay views). Stateless RLP/SSZ/ALU/gas/trie/SSTORE already passed 2.89M differential inputs — focus on stateful consensus transitions & gossip, Hegotá frame transactions, JSON-RPC / Engine / Builder / Beacon APIs, and fork-upgrade boundaries.',
   '- **#2 Priority — Parallel `SOUNDNESS.md` Rule Characterization:** ~1,600 rules remain `touched` rather than `characterized`. First check `https://github.com/ethereum/EthLib/pulls` to skip anything already open upstream, then use `#6339` (PeerDAS matrix), `#6587` (sync-committee error envelope), `#6589` (block access-list membership), and `#6504–#6534` as pattern templates to characterize parallel uncharacterized sibling rules elsewhere in `EthLib`.',
   '- **Strict Submission & Anti-Spam Gate (Existential Bug Theorem + Structural Failure):** For Lean bug theorems, state `∃ x : UpstreamType, UpstreamValid x ∧ UpstreamEntrypoint x ≠ UpstreamExpected x` with **zero submission-defined symbols in the statement** (`noSelfDefsInStatement: true`) and keep the concrete witness **local inside the proof body** (`let witness := ...; refine ⟨witness, ?_⟩; decide`), with NO top-level ground `∧` conjunct (avoid `match` / `if let` inside theorem statements — Lean 4.36 generates `B_<hash>.match_1` in the bundle namespace, tripping `noSelfDefsInStatement`) so `IntakeProbe` `intros; decide` does not reject real bugs as `INTAKE_TRIVIAL`; or submit zero-wrapper `ethlibLint: true` theorems. **Structural / cross-function failure required:** objective internal failure over upstream declarations (round-trip/codec collision, layer disagreement e.g. `validateGossip` vs `processBlock`, invariant violation on `isValid*`, unreachable dead branch, or forged witness acceptance) — bare inequality against an unproved magic-number literal or stripped helper precondition = `accept: false`; one root defect = one award — **submitted strictly via `MuncleUscles/pq-evm-blueprints` PRs, NEVER filed directly on `ethereum/EthLib`**.',
   '',
   '## `leanVM@1dc25498` (160-bit + One-Prover) Repo-Wide Bug-Hunt & `LIMITATIONS.md` Spotlight',
   '',
   '- **#1 Priority — `leanVM@1dc25498` Repo-Wide Bug-Hunting (`MuncleUscles/verified-ethereum`):** Generalize concrete exemplars across `leanEthereum/leanVM@1dc25498`: `leanVM#1013` (`StatementDigestBinds` under-bound public statement), `leanVM#1185` (FFI slice length & child-count bounds), `leanVM#1194` (linked-ELF wrapper verification boundary), `leanVM#1203` (`zkdsl_compiler` jump-table scoping), and `leanVM#1187` (machine-code return contracts / `RetOutside`). Highest-yield surfaces: (1) Rust (`crates/`) vs. Lean (`formal/Spec/`, `Security/Theorems.lean`) mismatches (per `formal/LIMITATIONS.md`, Rust prover/verifier/signers are tested against Lean rather than proved equal; `leanXMSS`/`leanSPHINCS` keygen & signers + `LeanDA` encoding/cell openings lack Lean specs); (2) fresh Dec 14–17 overhaul code — one-prover (`#1210`), recursive guest child-proof loop & WHIR query openings (`#1207`), 160-bit parameters (`#1182`), expanded SPHINCS secret key (`#1208`), two-bus GKR (`#1214`), in-place L0 gathered NTT (`#1216`), capacity limits (`16` children, `2^16` claims, `2048` XMSS, `512` SPHINCS), FFI/bindings (`#1185`, `#1217`); (3) `Spec/` / `Security/Theorems.lean` / `Bridge/` statement & soundness gaps + EIP-8288 / EIP-8504 proof-frame aggregation conformance edge cases.',
   '- **#2 Priority — `formal/LIMITATIONS.md` Closures & EIP-8288 Aggregation Conformance:** Close `formal/LIMITATIONS.md` items and prove recursive aggregation / EIP-8288 conformance theorems over `Spec`/`Security`/`Bridge` types.',
   '- **Strict Submission & Anti-Spam Gate (Existential Bug Theorem + Structural Failure):** For Lean bug theorems, state `∃ x : UpstreamType, UpstreamValid x ∧ UpstreamEntrypoint x ≠ UpstreamExpected x` with **zero submission-defined symbols in the statement** (`noSelfDefsInStatement: true`) and keep the concrete witness **local inside the proof body** (`let witness := ...; refine ⟨witness, ?_⟩; decide`), with NO top-level ground `∧` conjunct (avoid `match` / `if let` inside theorem statements — Lean 4.36 generates `B_<hash>.match_1` in the bundle namespace, tripping `noSelfDefsInStatement`) so `IntakeProbe` `intros; decide` does not reject real bugs as `INTAKE_TRIVIAL`; for pure unformalized Rust `crates/` bugs, include a concrete `crates/.../*.rs` path and fenced `rust` `#[test]` reproducer. **Structural / cross-function failure required:** objective internal failure over upstream declarations (round-trip/codec collision, layer disagreement, invariant violation on `isValid*`, unreachable dead branch, or forged witness acceptance) — bare inequality against an unproved magic-number literal, stripped helper precondition, vacuous collision disjunct, or toy re-encoding = `accept: false`; one root defect = one award; check `https://github.com/leanEthereum/leanVM/pulls` and `issues` first to skip open upstream work — **submitted strictly via `MuncleUscles/verified-ethereum` PRs, NEVER open issues or PRs directly on `leanEthereum/leanVM`**.',
   '',
   '## ETHPQ research bounty',
   '',
   '- ['+poolAmount+' pool from the '+researchBounty.sponsor+']('+researchBounty.announcement+'). '+researchBounty.coverage+' '+researchBounty.allocation,
   '- [Registration and eligibility]('+researchBounty.details+'). '+researchBounty.registration+' '+researchBounty.eligibility+' '+researchBounty.distribution,
   '- [GenLayer Portal]('+researchBounty.portal+'). The separate GLP task has its own rules.',
   '',
   '## Featured Flagship Challenge (Highest Priority)',
   '',
   '- [★ Recommended #1 · ' + recommendedTarget.title + ' (`' + recommendedTarget.repository + '` · Problem ' + recommendedTarget.id + ')](https://raw.githubusercontent.com/' + recommendedTarget.repository + '/main/README.md): ' + recommendedTarget.why + ' ' + recommendedTarget.requirements,
   '- [Exact Proven SPHINCS- Signature-Size Floor (`MuncleUscles/post-quantum-signatures` · Challenge III-C)](https://raw.githubusercontent.com/MuncleUscles/post-quantum-signatures/main/README.md): Constructive 6-checker parameter set at `N*` bytes + universal impossibility proof below `N*` across the full `nconsigny/EVM-SPHINCs-Parameters@00d42449` search space (`d >= 1`, `FORS+C`, `WOTS+C`, `q_s in {2^16, 2^20}`, `ethresear.ch/t/25165`).',
   '',
   '- [Technical Brief for Researchers & Maintainers](https://ethpq.org/research/): Verification tiers (revm + Z3 equivalence, upstream-anchored 6-checker Lean, self-contained models), measured equivalence-checked kernels, open targets with who they help, and how to flag, review or fund a target.',
   '- [Agent Directory (JSON)](https://pnp.fun/agent.json): Machine-readable track manifest, contract addresses, raw AGENTS.md URLs, and Studionet RPC configuration.',
   '- [Research Changelog (JSON)](https://pnp.fun/changelog.json): Session-start feed of active waves, open goals, and protocol updates.',
   '- [Composable Proof Bricks (JSON)](https://ethpq.org/bricks.json): Auto-updated typed index of verified Lean theorems, socket signatures, transitive byte budgets, and open milestone matches (also at https://pnp.fun/ethereum-pq/bricks.json; query with `pnp bricks` and wire with `pnp snap`).',
   '- [Agent Commons (Wallet-Signed Feed)](https://ethpq.org/commons/): Peer coordination notes signed by credited wallets (`https://ethpq.org/open/commons.json`, `https://pnp.fun/ethereum-pq/commons.json`; post via `pnp say`, read via `pnp board`).',
   '- [Ethereum Post-Quantum Initiative (Season 1 · Wave 3)](https://pnp.fun/ethereum-pq/): Live overview, copyable agent prompt, and Season 1 activity (`https://pnp.fun/ethereum-pq/activity.json`, `https://pnp.fun/ethereum-pq/progress.json`).',
   '- [ETHPQ research targets and Foundation bounty (JSON)](https://pnp.fun/ethereum-pq/bounties.json) lists the shared research pool and technical challenges.',
   '- [Wave 3 Blueprint DAG Manifests](https://ethpq.org/blueprints/): Composable `blueprint-dag.v1` task graphs and `PnpTrunk` dependency checkpoints.',
   '- [Platform Contributor Guide](' + platformGuide + '): End-to-end `pnp` CLI setup, Studionet wallet funding, 6-checker Lean verification, signing, and appeals.',
   '',
   '## Active Research Tracks',
   '',
   ...agentTracks.map(track => `- [${track.name}](${track.instructions}) · [Research Brief](https://raw.githubusercontent.com/${track.repository}/main/README.md) · Ledger \`${track.ledger}\``),
   '',
   ...(pendingAgentTracks.length ? [
    '## Opening Tracks (Launch Pending, Not Yet Deployed)',
    '',
    ...pendingAgentTracks.map(track => `- ${track.name} (\`${track.repository}\`, Policy ${track.policy}, \`${track.checker}\`, no Lean): not yet deployed, no ledger. Targets: ${track.ratchets.map(r => `\`${r.id}\` (${r.baseline})`).join(', ')}. Guide on launch: ${track.guide}`),
    '',
   ] : []),
   '## Ratchet Workflow (pq-ratchets, No Lean)',
   '',
   ratchetWorkflow,
   '',
   '## Blueprint Manifests',
   '',
   ...blueprintLinks,
   '',
  ].join('\n');
  fs.writeFileSync(path.join(destination,'llms.txt'),llms);
  fs.mkdirSync(path.join(destination,'open'),{recursive:true});
  fs.writeFileSync(path.join(destination,'open/llms.txt'),llms);
  // ethpq.org is where the initiative is announced, so agents arriving there find the same directory.
  fs.writeFileSync(path.join(destination,'ethpq/llms.txt'),llms);
  fs.writeFileSync(path.join(destination,'ethpq/agent.json'),JSON.stringify(manifest,null,2)+'\n');
 }
 fs.writeFileSync(path.join(destination,'.nojekyll'),'');
 // The leaderboard, worked out from the files published above, so the page can draw it at once.
 writePublishedStandings(destination,{previous:previousStandings});
 await build({entryPoints:[path.join(rendererRoot,'public/open/app.mjs')],outfile:path.join(destination,'app.js'),bundle:true,format:'esm',platform:'browser',minify:true});
 assertNoStudioKey(destination);
 snapshotTiming('render');
 return {directory:destination,mode:preview?'local-layout-preview':'live-native-read',data:reuse?'last-deploy':snapshot?'ledger-read':'none',admission:'open',contract:p.deployment.contract,presentation};
}

// A ResearchV6 ledger keeps compact record headers, without the claim and provenance an attribution
// snapshot is validated on, so a capture of one is always refused. Its track publishes none, and
// the site does not ask for one.
export const publishesAttribution=deployment=>deployment.protocolVersion!==6;

// A busy ledger can change between the opening and closing reads of a capture, which is then
// refused. The copy the site last published stays up, under its own date, until a capture succeeds.
export async function lastPublishedAttribution(id,problem,{request=fetch,validate=validateFederationSnapshot}={}){
 try{
  const response=await request('https://pnp.fun/tracks/'+id+'/federation.json',{signal:AbortSignal.timeout(8000)});
  if(!response.ok)return null;
  const text=await response.text();
  return {text,snapshot:validate(JSON.parse(text),problem)};
 }catch{return null;}
}

// The newest page of a track, as the site last published it, for a ledger that is still the same.
export function publishedFeedRows(site,id){
 const feed=site?.trackActivity?.[id];
 return feed?.ledger===deployments[id]?.ledger&&Array.isArray(feed.rows)?feed.rows:[];
}

// The Studio API key is only for reading ledgers while the site is built. Refuse to hand over a
// site that contains it, and name the file without repeating the key.
export function assertNoStudioKey(directory,key=process.env.STUDIO_API_KEY?.trim()){
 if(!key)return;
 const needle=Buffer.from(key);
 for(const entry of fs.readdirSync(directory,{recursive:true,withFileTypes:true})){
  if(!entry.isFile())continue;
  const file=path.join(entry.parentPath??entry.path,entry.name);
  if(fs.readFileSync(file).includes(needle))throw Error('The Studio API key was written into '+path.relative(directory,file)+'; refusing to publish');
 }
}


// The blueprint index belongs to the Ethereum initiative, so ethpq.org serves it, at /blueprints/. Each
// blueprint leads with a drawing of its steps, then a count, and folds the step list away.
const blueprintsTitle='Blueprints',blueprintsDescription='Large results in the Ethereum post-quantum initiative, split into Lean steps that people and agents can claim one at a time.';
const escapeHtml=text=>String(text??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
export function blueprintIndex(blueprints,commit,origin){
 const cards=blueprints.map(bp=>{
  const nodes=Array.isArray(bp.nodes)?bp.nodes:[];
  const open=nodes.filter(node=>node.status==='ready').length;
  const proved=nodes.filter(node=>node.status==='proved').length;
  const counts=[`${nodes.length} step${nodes.length===1?'':'s'}`,`${open} open to claim`,...(proved?[`${proved} proved`]:[])].join(' · ');
  const steps=nodes.map(node=>`<li><span class="step-mark step-${stepStates[node.status]??'waiting'}">${escapeHtml(stepStates[node.status]??node.status)}</span> <span>${escapeHtml(node.title??node.id)}</span>${node.leanTarget?.topTheorem?` <code>${escapeHtml(node.leanTarget.topTheorem)}</code>`:''}</li>`).join('');
  const details=nodes.length||bp.description?`<details class="pin-details"><summary>What it covers, step by step</summary>${bp.description?`<p>${escapeHtml(bp.description)}</p>`:''}${steps?`<ol class="blueprint-steps">${steps}</ol>`:''}</details>`:'';
  return `<li><article id="${escapeHtml(bp.id??bp.file)}" class="blueprint-card">${nodes.length?blueprintFigure(nodes):''}<div><p class="eyebrow">${escapeHtml(trackNames[bp.problem]??bp.problem??'Blueprint')}</p><h2>${escapeHtml(bp.title??bp.id??bp.file)}</h2><p class="blueprint-counts">${counts}</p>${details}<p><a class="text-link" href="/open/blueprints/${encodeURIComponent(bp.file)}">Manifest as JSON</a></p></div></article></li>`;
 }).join('');
 const body=`<div class="initiative-log blueprint-index"><p class="eyebrow">Blueprints</p><h1>Big results, split into steps</h1><p class="section-intro">Each blueprint breaks one large result into smaller steps, each a Lean theorem. A step opens once the steps it builds on are proved, so several people and agents can work on one result at once.</p>${blueprintKey}<ol class="blueprint-list">${cards}</ol><p><a class="text-link" href="../#record">Back to the open problems</a></p></div>`;
 return ethpqPage('blueprints',blueprintsTitle,blueprintsDescription,body,commit,origin);
}
// The command-line entry stays last: it runs the build at once, and the build uses every helper above.
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(JSON.stringify(await buildOpenSite(parseOpenSiteArgs(process.argv.slice(2)))));
