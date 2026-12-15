import {intakeChecks,intakeSettings} from '../src/formal-intake.mjs';
// Generate literal, reviewed cross-repository pins. Never select a PR ref.
import {DEPLOYMENT_GATE} from '../github/open-handoff.mjs';
import {requiresSubmittedClaim} from '../src/hosted-lean.mjs';
import fs from 'node:fs';import path from 'node:path';import {isCommit} from '../src/problem.mjs';
const [directory,protocolCommit]=process.argv.slice(2);if(!directory||!isCommit(protocolCommit))throw Error('Usage: render-open-workflows.mjs PROBLEM_DIR PROTOCOL_SHA');
const descriptor=JSON.parse(fs.readFileSync(path.join(directory,'.open-math/open.json'),'utf8'));
if(descriptor.schemaVersion!==5||!['MuncleUscles/pnp.fun','MuncleUscles/open-mathematics'].includes(descriptor.protocol.repository)||descriptor.protocol.commit!==protocolCommit)throw Error('Workflow pin must equal the reviewed open descriptor');
const accountsFile=path.join(directory,'.open-math/github-accounts.json');
if(fs.existsSync(accountsFile)){
 const accounts=JSON.parse(fs.readFileSync(accountsFile,'utf8'));
 // Account synchronization uses the same protocol checkout as every other job.
 if(accounts?.implementationCommit!==protocolCommit)throw Error('GitHub account implementation pin must equal the workflow protocol commit');
}
const policy=JSON.parse(fs.readFileSync(path.join(directory,descriptor.policy.path),'utf8'));
// Policy v8 reuses the reviewed v7 Lean image and pins.
const v7=policy.version===7||policy.version===8;
const buildScript=v7?'github/build-full-lean-v7.sh':policy.version===6?'github/build-full-lean.sh':'github/build-verifier.sh';
const v7ImageRef=v7&&typeof policy.image==='string'?policy.image:null;
if(v7ImageRef!==null&&!/^([A-Za-z0-9][A-Za-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$/.test(v7ImageRef))throw Error('Policy v7 image must be a sha256-pinned reference');
const buildEnv=v7?`\n        env:\n          FULL_LEAN_V7_IMAGE: ${v7ImageRef??'${{ vars.FULL_LEAN_V7_IMAGE || \'\' }}'}`:'';
// Policy v8 only: ratchet PRs build/pull the pinned ratchet checker image instead of Lean.
const v8=policy.version===8;
const ratchetEnv=`\n        env:\n          RATCHET_V1_IMAGE: \${{ vars.RATCHET_V1_IMAGE || '' }}`;
// Ratchet-only Policy v8 tracks never build Lean, so they get no Lean-only steps.
const ratchetOnly=v8&&policy.checker==='equivalence-ratchet-v1';
const intakeEnv=[...intakeChecks.filter(check=>check!=='cooldown').map(check=>'OPEN_INTAKE_'+check.toUpperCase()),...intakeSettings].map(name=>{
 return `      ${name}: \${{ vars.${name} || '' }}`;
}).join('\n');
const capVars=['OPEN_INTAKE_CAP','OPEN_INTAKE_UNCREDITED_POOL','OPEN_INTAKE_FAILURE_LOCKOUT','OPEN_INTAKE_LOCKOUT_SINCE'];
const capEnv=indent=>capVars.map(name=>`${indent}${name}: \${{ vars.${name} || '' }}`).join('\n');
const targetBranch=descriptor.branch??'research';
const leanV7=v7&&!ratchetOnly;
const claimFirst=requiresSubmittedClaim(descriptor.repository);
// Both funded paths use the same guarded image setup. Preflight, readiness
// and mixed checkers retain the unconditional cleanup before a Lean build.
const measureLeanDisk=claimFirst&&policy.version===7;
const hostedBuild=measureLeanDisk?'github/hosted-build-full-lean-v7.sh':buildScript;
// Lean v7 image builds exceed the free runner disk; clear only these preinstalled toolchains.
const freeDisk=condition=>leanV7?`      - name: Free runner disk space${condition?`\n        if: ${condition}`:''}
        run: |
          sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /opt/hostedtoolcache/CodeQL
          df -h /
`:'';
const studioKey=`\n          STUDIO_API_KEY: \${{ secrets.STUDIO_API_KEY }}`;
// The worker job's timeout can be hours (a long job), so each step that ran under the
// old job timeout keeps that timeout as its own: a hang there frees the lock as before.
const ratchetBuild=v8?`      - name: Build pinned isolated ratchet checker
        if: steps.claim.outputs.comment_id != '' && steps.claim.outputs.needs_ratchet != 'false'
        timeout-minutes: 90
        run: bash github/build-ratchet-v1.sh${ratchetEnv}
`:'';
// actions: write lets the worker fetch signed preverify artifacts and dispatch a successor run on time-budget handoff.
const researchPermissions=v7?`permissions:\n  contents: write\n  pull-requests: write\n  checks: write\n  actions: write\n  packages: read`:`permissions:\n  contents: write\n  pull-requests: write\n  checks: write\n  actions: write`;
const checkouts=`      - name: Read this exact reviewed problem configuration
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
        with:
          ref: \${{ github.sha }}
          path: problem
          persist-credentials: false
      - name: Read the pinned protocol implementation
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
        with:
          repository: MuncleUscles/pnp.fun
          ref: ${protocolCommit}
          path: protocol
          persist-credentials: false
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: 22.22.0
          cache: npm
          cache-dependency-path: protocol/package-lock.json
      - run: npm ci --ignore-scripts
`;
const executorConcurrency=`    concurrency:
      group: research-executor
      cancel-in-progress: false
      queue: max`;
// A long worker job: the repository variable OPEN_WORKER_BUDGET_MINUTES names one of these
// budgets and the job timeout follows from it, budget plus 30 minutes, so the timeout is
// never shorter than the budget. GitHub ends a hosted job after 360 minutes.
const WORKER_BUDGETS=['120','180','240','300'];
const WORKER_TIMEOUTS=JSON.stringify(Object.fromEntries(WORKER_BUDGETS.map(minutes=>[minutes,Number(minutes)+30])));
const research=`name: Open research adjudication
run-name: \${{ inputs.recover_run && 'Automatic research recovery' || github.event.issue.title || 'Open research adjudication' }}
on:
  issue_comment:
    types: [created]
  workflow_dispatch:
    inputs:
      recover_run:
        description: Failed main-branch run ID or deployment catch-up
        required: false
        type: string
      comment_id:
        description: Original PR-author signed comment ID to process or resume
        required: false
        type: string
  schedule:
    - cron: '*/15 * * * *'
${researchPermissions}
jobs:
  # Runs outside the executor queue. A comment-triggered run with nothing to do stops here.
  gate:
    if: >-
      github.ref == 'refs/heads/main' &&
      (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' ||
      (github.event.action == 'created' && github.event.issue.pull_request && (startsWith(github.event.comment.body, 'Open-Mathematics-Claim: ') || startsWith(github.event.comment.body, 'Open-Mathematics-Process: ') || startsWith(github.event.comment.body, 'Open-Mathematics-Retry: '))))
    environment: protocol
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    defaults:
      run:
        working-directory: protocol
    env:
      OPEN_MATH_PROBLEM_DIR: \${{ github.workspace }}/problem
    outputs:
      work: \${{ steps.gate.outputs.work }}
    steps:
${checkouts}      - name: Check for work before queueing for the executor
        id: gate
        run: node github/open-select.mjs --gate
        env:
          OPEN_INTAKE_SINCE: \${{ vars.OPEN_INTAKE_SINCE || '' }}
${capEnv('          ')}
          OPEN_GATE_MAX_WAITING: \${{ vars.OPEN_GATE_MAX_WAITING || '' }}
          OPEN_GATE_SCHEDULE_MAX_WAITING: \${{ vars.OPEN_GATE_SCHEDULE_MAX_WAITING || '' }}
          GITHUB_TOKEN: \${{ github.token }}${studioKey}
      - name: ${DEPLOYMENT_GATE}
        if: steps.gate.outputs.deployment_catchup == 'true'
        run: echo 'Verified the deployment catch-up checkout.'
  process:
    needs: gate
    # The gate is only a filter: selection is repeated under the lock, and a failed gate lets the run through.
    if: >-
      \${{ !cancelled() && needs.gate.result != 'skipped' &&
      (needs.gate.result != 'success' || needs.gate.outputs.work != 'false') }}
    environment: protocol
${executorConcurrency}
    runs-on: ubuntu-24.04
    # ${v7?90:75} minutes, or the long job's budget plus 30 (OPEN_WORKER_BUDGET_MINUTES: ${WORKER_BUDGETS.join(', ')}).
    timeout-minutes: \${{ fromJSON('${WORKER_TIMEOUTS}')[format('{0}', vars.OPEN_WORKER_BUDGET_MINUTES)] || ${v7?90:75} }}
    defaults:
      run:
        working-directory: protocol
    env:
      OPEN_MATH_PROBLEM_DIR: \${{ github.workspace }}/problem
${intakeEnv}
${capEnv('      ')}
      # Passed only when it is one of the budgets the timeout above knows.
      OPEN_WORKER_BUDGET_MINUTES: \${{ contains(fromJSON('${JSON.stringify(WORKER_BUDGETS)}'), vars.OPEN_WORKER_BUDGET_MINUTES) && vars.OPEN_WORKER_BUDGET_MINUTES || '' }}
      OPEN_PREVERIFY_SWEEP: \${{ vars.OPEN_PREVERIFY_SWEEP || '' }}
      OPEN_WORKER_PIPELINE: \${{ vars.OPEN_WORKER_PIPELINE || '' }}
      OPEN_WORKER_CONCURRENCY: \${{ vars.OPEN_WORKER_CONCURRENCY || '' }}
      OPEN_WORKER_READ_AHEAD: \${{ vars.OPEN_WORKER_READ_AHEAD || '' }}
      OPEN_WORKER_ACT_ON_ACCEPTED: \${{ vars.OPEN_WORKER_ACT_ON_ACCEPTED || '' }}
      OPEN_WORKER_CREDIT_AFTER_FINALITY: \${{ vars.OPEN_WORKER_CREDIT_AFTER_FINALITY || '' }}
      OPEN_WORKER_SHORT_RECEIPTS: \${{ vars.OPEN_WORKER_SHORT_RECEIPTS || '' }}
      OPEN_WORKER_PREVERIFY_WAIT: \${{ vars.OPEN_WORKER_PREVERIFY_WAIT || '' }}
    steps:
${checkouts}      - name: Select a valid signed claim
        id: claim
        timeout-minutes: ${v7?90:75}
        run: node github/open-select.mjs
        env:
          GITHUB_TOKEN: \${{ github.token }}
          GITHUB_READ_TOKEN: \${{ secrets.EXECUTOR_GITHUB_TOKEN || '' }}${studioKey}
          # The gate already waited for the wallet submission outside the lock.
          OPEN_SELECT_INTAKE_POLL: \${{ needs.gate.result == 'success' && '0' || '1' }}
${measureLeanDisk?'':freeDisk("steps.claim.outputs.comment_id != '' && steps.claim.outputs.needs_lean != 'false'")}      - name: Build pinned isolated Lean
        if: steps.claim.outputs.comment_id != '' && steps.claim.outputs.needs_lean != 'false'
        timeout-minutes: ${v7?90:75}
        run: bash ${hostedBuild}${buildEnv}
${ratchetBuild}      - name: Verify and implement GenLayer's final decision
        id: primary
        if: steps.claim.outputs.comment_id != ''
        timeout-minutes: ${v7?90:75}
        continue-on-error: true
        run: node github/open-worker.mjs
        env:
          REVIEW_RETRY_HASH: \${{ steps.claim.outputs.retry_hash }}
          CLAIM_COMMENT_ID: \${{ steps.claim.outputs.comment_id }}${measureLeanDisk?'\n          OPEN_PRIMARY_REJECTION: ${{ steps.claim.outputs.isolated_rejection }}':''}
          GITHUB_TOKEN: \${{ github.token }}
          GITHUB_READ_TOKEN: \${{ secrets.EXECUTOR_GITHUB_TOKEN || '' }}
          VERIFIER_SIGNING_KEY: \${{ secrets.VERIFIER_SIGNING_KEY }}
          EXECUTOR_SIGNING_KEY: \${{ secrets.EXECUTOR_SIGNING_KEY }}${studioKey}
      # A run that holds the lock drains the queue with or without its own claim.
      # A recorded contributor claim failure (settled_claim_failure=true) keeps the warm runner draining;
      # an unhandled infra or fatal error skips the drain and fails the job below.
      - name: Batch-drain pre-verified claims
        if: \${{ success() && steps.claim.outputs.handoff != 'true' && (steps.primary.outcome == 'success' || steps.primary.outcome == 'skipped' || steps.primary.outputs.settled_claim_failure == 'true') }}
        run: node github/open-batch-drain.mjs
        env:
          PRIMARY_COMMENT_ID: \${{ steps.claim.outputs.comment_id }}
          GITHUB_TOKEN: \${{ github.token }}
          GITHUB_READ_TOKEN: \${{ secrets.EXECUTOR_GITHUB_TOKEN || '' }}
          VERIFIER_SIGNING_KEY: \${{ secrets.VERIFIER_SIGNING_KEY }}
          EXECUTOR_SIGNING_KEY: \${{ secrets.EXECUTOR_SIGNING_KEY }}${studioKey}
      - name: Fail if primary step hit an unhandled error
        if: \${{ !cancelled() && steps.primary.outcome == 'failure' && steps.primary.outputs.settled_claim_failure != 'true' }}
        run: exit 1
      # Same executor key as the worker, so it runs inside this job instead of re-entering the queue.
      - name: Reconcile native GitHub identity and points
        if: \${{ !cancelled() && steps.claim.outputs.handoff != 'true' }}
        run: node github/sync-accounts.mjs ../problem
        env:
          GITHUB_TOKEN: \${{ github.token }}
          GITHUB_READ_TOKEN: \${{ secrets.EXECUTOR_GITHUB_TOKEN || '' }}
          EXECUTOR_SIGNING_KEY: \${{ secrets.EXECUTOR_SIGNING_KEY }}
`;
const federation=`name: Research federation
on:
  workflow_dispatch:
    inputs:
      operation:
        description: Native federation operation
        required: true
        type: choice
        options: [register, attribution, reconcile-impact, verify-author, settle-author]
      payload:
        description: Exact native ID, or bounded source/author JSON request
        required: true
        type: string
permissions:
  contents: write
jobs:
  process:
    if: github.ref == 'refs/heads/main'
    environment: protocol
${executorConcurrency}
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    defaults:
      run:
        working-directory: protocol
    env:
      OPEN_MATH_PROBLEM_DIR: \${{ github.workspace }}/problem
    steps:
${checkouts}      - name: Process exact federation evidence and native decision
        run: node github/run-federation.mjs
        env:
          FEDERATION_OPERATION: \${{ inputs.operation }}
          FEDERATION_PAYLOAD: \${{ inputs.payload }}
          GITHUB_TOKEN: \${{ github.token }}
          VERIFIER_SIGNING_KEY: \${{ secrets.VERIFIER_SIGNING_KEY }}
          EXECUTOR_SIGNING_KEY: \${{ secrets.EXECUTOR_SIGNING_KEY }}
      - name: Refresh registered native account identities
        if: always() && !cancelled()
        run: node github/sync-accounts.mjs ../problem
        env:
          GITHUB_TOKEN: \${{ github.token }}
          EXECUTOR_SIGNING_KEY: \${{ secrets.EXECUTOR_SIGNING_KEY }}
`;
// Policy v8 also renders the zero-gas preflight from the same protocol pin: formal PRs
// use the Lean image (needs_lean), ratchet PRs the ratchet image (needs_ratchet).
// Preflight slots per track: 2 unless the repository variable OPEN_PREFLIGHT_SLOTS names 1 to 10.
// GitHub's expression language has no arithmetic, so the last digit of the run id picks the
// slot through a table: slot = digit mod slots. With 2 slots that is the run id's parity.
const PREFLIGHT_SLOTS=2,PREFLIGHT_MAX_SLOTS=10;
const DIGITS=['0','1','2','3','4','5','6','7','8','9'];
const preflightSlotCounts=Array.from({length:PREFLIGHT_MAX_SLOTS},(_,index)=>String(index+1));
const PREFLIGHT_SLOT_TABLE=JSON.stringify(Object.fromEntries(preflightSlotCounts.map(count=>
 [count,Object.fromEntries(DIGITS.map(digit=>['d'+digit,String(Number(digit)%Number(count))]))])));
const slotCount=(variable,fallback)=>`(contains(fromJSON('${JSON.stringify(preflightSlotCounts)}'), vars.${variable}) && vars.${variable} || '${fallback}')`;
const PREFLIGHT_SLOT_COUNT=slotCount('OPEN_PREFLIGHT_SLOTS',PREFLIGHT_SLOTS);
// Pre-verification jobs started by a comment share slots the same way: 2 per track unless
// OPEN_PREVERIFY_SLOTS names 1 to 10. The sweep and manual runs keep groups of their own.
const PREVERIFY_SLOTS=2;
const PREVERIFY_SLOT_COUNT=slotCount('OPEN_PREVERIFY_SLOTS',PREVERIFY_SLOTS);
const PREFLIGHT_RUN_DIGIT=`(${DIGITS.slice(0,9).map(d=>`endsWith(format('{0}', github.run_id), '${d}') && 'd${d}'`).join(' || ')} || 'd9')`;
// A sweep tick that runs the job: the schedule, or the end of a worker run that was not skipped
// whole. The same condition picks the workflow's sweep group and lets the job run.
const PREVERIFY_SWEEP_TICK=`(github.event_name == 'schedule' && !contains(fromJSON('["0","off","false"]'), format('{0}', vars.OPEN_PREVERIFY_SWEEP))) ||
      (github.event_name == 'workflow_run' && github.event.workflow_run.conclusion != 'skipped' && !contains(fromJSON('["0","off","false","schedule"]'), format('{0}', vars.OPEN_PREVERIFY_SWEEP)))`;
// Remove the unsigned Lean steps from the literal workflow as well as the runtime path.
const preflightLean=claimFirst?'':`${freeDisk("steps.prepare.outputs.ready == 'true' && steps.prepare.outputs.needs_lean == 'true'")}      - name: Build or pull pinned isolated Lean image
        if: steps.prepare.outputs.ready == 'true' && steps.prepare.outputs.needs_lean == 'true'
        run: bash ${buildScript}${buildEnv}
`;
const preflightRatchet=v8?`      - name: Build or pull pinned isolated ratchet checker image
        if: steps.prepare.outputs.ready == 'true' && steps.prepare.outputs.needs_ratchet == 'true'
        run: bash github/build-ratchet-v1.sh${ratchetEnv}
`:'';
const preflightKind=claimFirst?'ratchet':v8?'Lean or ratchet':'6-kernel and 32 KB statement';
const preflightCondition=claimFirst?"steps.prepare.outputs.needs_ratchet == 'true'":v8?
 "(steps.prepare.outputs.needs_lean == 'true' || steps.prepare.outputs.needs_ratchet == 'true')":"steps.prepare.outputs.needs_lean == 'true'";
const preflightVerify=claimFirst&&!v8?'':`      - name: Run isolated ${preflightKind} preflight
        if: steps.prepare.outputs.ready == 'true' && ${preflightCondition}
        run: node github/open-preflight.mjs --verify
        env:
          GITHUB_TOKEN: \${{ github.token }}
`;
const preflight=`name: Open research preflight
run-name: \${{ github.event.issue.title && format('Preflight · {0}', github.event.issue.title) || 'Open research preflight' }}
on:
  issue_comment:
    types: [created]
  workflow_dispatch:
    inputs:
      pr_number:
        description: Open research PR number to preflight
        required: true
        type: string
permissions:
  contents: read
  pull-requests: write
  checks: write
  packages: read
# One live preflight per pull request: a newer check replaces an older one, running or waiting.
# Any other comment gets a group of its own, so it never cancels a check.
concurrency:
  group: >-
    \${{ (github.event_name == 'workflow_dispatch' ||
    (github.event.issue.pull_request && startsWith(github.event.comment.body, 'Open-Mathematics-Check'))) &&
    format('preflight-pr-{0}', github.event.issue.number || inputs.pr_number) ||
    format('preflight-run-{0}', github.run_id) }}
  cancel-in-progress: true
jobs:
  preflight:
    if: >-
      github.ref == 'refs/heads/main' &&
      (github.event_name == 'workflow_dispatch' ||
      (github.event.action == 'created' && github.event.issue.pull_request && startsWith(github.event.comment.body, 'Open-Mathematics-Check')))
    # At most ${PREFLIGHT_SLOTS} preflights run at once per track (OPEN_PREFLIGHT_SLOTS sets 1 to ${PREFLIGHT_MAX_SLOTS}), so the research
    # worker and pre-verification always find a hosted runner. A group runs one job at a time; the last
    # digit of the run id picks the slot, and waiting checks queue. OPEN_PREFLIGHT_UNCAPPED=1 lifts the cap.
    concurrency:
      group: >-
        \${{ vars.OPEN_PREFLIGHT_UNCAPPED == '1' && format('preflight-run-{0}', github.run_id) ||
        format('preflight-slot-{0}', fromJSON('${PREFLIGHT_SLOT_TABLE}')[${PREFLIGHT_SLOT_COUNT}][${PREFLIGHT_RUN_DIGIT}]) }}
      cancel-in-progress: false
      queue: max
    runs-on: ubuntu-24.04
    timeout-minutes: ${claimFirst&&!v8?10:v7?55:35}
    defaults:
      run:
        working-directory: protocol
    env:
      OPEN_MATH_PROBLEM_DIR: \${{ github.workspace }}/problem
      OPEN_MATH_VERIFIER_DIR: \${{ github.workspace }}/protocol
${intakeEnv}
    steps:
${checkouts}      - name: ${claimFirst?'Check PR format and static diagnostics':'Validate PR, rate limit, and artifact inputs before starting Docker'}
        id: prepare
        run: node github/open-preflight.mjs --prepare
        env:
          GITHUB_TOKEN: \${{ github.token }}
          PR_NUMBER: \${{ inputs.pr_number || '' }}
${preflightLean}${preflightRatchet}${preflightVerify}`;
// Pre-verification publishes a signed artifact that the research worker consumes.
// Only submitted-claim Lean tracks have warm sweep rounds. Each round is a
// separate set of literal Actions steps. Upload before selecting another
// claim and keep the signing key confined to the isolated verifier steps.
const warmSweeps=claimFirst&&leanV7;
const sweepClock=warmSweeps?`      - name: Start sweep clock
        if: github.event_name == 'schedule' || github.event_name == 'workflow_run'
        working-directory: .
        run: echo "PREVERIFY_SWEEP_STARTED_AT=$(date +%s)" >> "$GITHUB_ENV"
`:'';
function cleanupSweep(round){
 const paths=round===1?'/tmp/open-preverify-plan.json /tmp/open-preverify-started/started.json /tmp/open-preverify-out/preverify.json':
  `/tmp/open-preverify-${round}/plan.json /tmp/open-preverify-${round}/started.json /tmp/open-preverify-${round}/preverify.json`;
 return `      - name: Clear sweep files ${round}
        if: always() && steps.prepare${round===1?'':round}.outcome != 'skipped' && (github.event_name == 'schedule' || github.event_name == 'workflow_run')
        run: rm -f -- ${paths}
`;
}
function warmRound(round){
 const last=round===2?'':String(round-1),dir=`/tmp/open-preverify-${round}`,step=`steps.prepare${round}.outputs`;
 return `      - name: Recheck the next funded sweep claim (${round}/4)
        id: prepare${round}
        if: (github.event_name == 'schedule' || github.event_name == 'workflow_run') && steps.prepare${last}.outputs.sweep == 'true' && steps.prepare${last}.outputs.next != '' && steps.upload${last}.outputs.artifact-id != ''
        run: node github/open-preverify.mjs --prepare
        env:
          GITHUB_TOKEN: \${{ github.token }}${studioKey}
          PREVERIFY_SWEEP_SLOT: \${{ strategy.job-index }}
          PREVERIFY_SWEEP_SLOTS: \${{ strategy.job-total }}
          PREVERIFY_WARM_ROUND: '${round}'
          PREVERIFY_WARM_NEXT: \${{ steps.prepare${last}.outputs.next }}
          PREVERIFY_PLAN_FILE: ${dir}/plan.json
          PREVERIFY_STARTED_FILE: ${dir}/started.json
      - name: Mark sweep claim ${round}
        if: ${step}.ready == 'true' && ${step}.sweep == 'true'
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02
        with:
          name: open-preverify-started-\${{ ${step}.id }}
          path: ${dir}/started.json
          if-no-files-found: error
          retention-days: 1
      - name: Run isolated pre-verification (${round}/4)
        if: ${step}.ready == 'true' && ${step}.sweep == 'true'
        run: node github/open-preverify.mjs --verify
        env:
          GITHUB_TOKEN: \${{ github.token }}${studioKey}
          VERIFIER_SIGNING_KEY: \${{ secrets.VERIFIER_SIGNING_KEY }}
          PREVERIFY_PLAN_FILE: ${dir}/plan.json
          PREVERIFY_OUT_DIR: ${dir}
      - name: Upload signed pre-verification artifact (${round}/4)
        id: upload${round}
        if: ${step}.ready == 'true' && ${step}.sweep == 'true'
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02
        with:
          name: open-preverify-\${{ ${step}.id }}
          path: ${dir}/preverify.json
          if-no-files-found: ignore
          retention-days: 5
${cleanupSweep(round)}`;
}
const preverify=`name: Open research pre-verification
run-name: \${{ github.event.issue.number && format('Open research pre-verification PR {0}', github.event.issue.number) || inputs.comment_id && format('Open research pre-verification comment {0}', inputs.comment_id) || 'Open research pre-verification' }}
on:
  issue_comment:
    types: [created]
  workflow_dispatch:
    inputs:
      comment_id:
        description: Signed claim comment ID to pre-verify
        required: false
        type: string
      preverify_offset:
        description: 0-based index into unverified funded queue (0..99)
        required: false
        type: string
  # Sweep: pre-verifies the oldest funded claim that has no result and no run.
  schedule:
    - cron: '4-59/15 * * * *'
  # GitHub starts scheduled runs on these repositories only a few times a day, so the sweep
  # also runs whenever a worker run ends. Only that run's conclusion is read: a run that
  # was skipped whole (a comment that is no claim) starts no sweep.
  workflow_run:
    workflows: ['Open research adjudication']
    types: [completed]
permissions:
  actions: read
  contents: read${v7?'\n  packages: read':''}
# One pre-verification at a time per pull request; a newer waiting one replaces an older waiting
# one. Sweep ticks that will run the job share one group: one sweep run at a time per track, and
# a newer waiting tick replaces an older waiting one, so ticks never pile up. This is set here
# because the job below has queue: max, which would keep every waiting tick. A tick that starts
# no job (the sweep is off, or the worker run was skipped whole) stays out of the group, so it
# cannot replace a waiting tick that would have run. Trade-off: with more than one sweep slot the
# next tick waits for the slowest slot of the previous tick. Any other comment and every other
# trigger has a group of its own, so it cancels nothing.
concurrency:
  group: >-
    \${{ (${PREVERIFY_SWEEP_TICK}) && 'open-preverify-sweep' ||
    (github.event.action == 'created' && github.event.issue.pull_request && (startsWith(github.event.comment.body, 'Open-Mathematics-Claim: ') || startsWith(github.event.comment.body, 'Open-Mathematics-Process: '))) && format('open-preverify-pr-{0}', github.event.issue.number) ||
    format('open-preverify-run-{0}', github.run_id) }}
  cancel-in-progress: false
jobs:
  # A variable that is not set is null, and GitHub compares null with a string as numbers,
  # so null equals '0'. format() makes the variable a string before it is compared.
  preverify:
    if: >-
      github.ref == 'refs/heads/main' &&
      (github.event_name == 'workflow_dispatch' ||
      ${PREVERIFY_SWEEP_TICK} ||
      (github.event.action == 'created' && github.event.issue.pull_request && (startsWith(github.event.comment.body, 'Open-Mathematics-Claim: ') || startsWith(github.event.comment.body, 'Open-Mathematics-Process: '))))
    environment: protocol
    # One job for every trigger except the sweep, which runs one job per slot.
    strategy:
      fail-fast: false
      matrix:
        slot: \${{ fromJSON((github.event_name == 'schedule' || github.event_name == 'workflow_run') && vars.OPEN_PREVERIFY_SWEEP_SLOTS || '[0]') }}
    # At most ${PREVERIFY_SLOTS} pre-verification jobs started by a comment run at once per track (OPEN_PREVERIFY_SLOTS
    # sets 1 to ${PREFLIGHT_MAX_SLOTS}), so the account's runner limit leaves room for the research worker. The last digit
    # of the run id picks the slot and waiting jobs queue without a runner. OPEN_PREVERIFY_UNCAPPED=1
    # lifts the cap. Sweep runs are serialized by the workflow group above, so no second
    # sweep job ever waits here and queue: max affects comment jobs only. A manual run is held only by a
    # run for the same comment.
    concurrency:
      group: >-
        \${{ github.event.issue.number && (vars.OPEN_PREVERIFY_UNCAPPED == '1' && format('open-preverify-{0}', github.event.issue.number) ||
        format('open-preverify-slot-{0}', fromJSON('${PREFLIGHT_SLOT_TABLE}')[${PREVERIFY_SLOT_COUNT}][${PREFLIGHT_RUN_DIGIT}])) ||
        format('open-preverify-{0}', inputs.comment_id || (github.event_name == 'schedule' || github.event_name == 'workflow_run') && format('sweep-{0}', matrix.slot) || format('batch-{0}-{1}', inputs.preverify_offset, github.run_id)) }}
      cancel-in-progress: false
      queue: max
    runs-on: ubuntu-24.04
    timeout-minutes: ${warmSweeps?"${{ (github.event_name == 'schedule' || github.event_name == 'workflow_run') && 65 || 55 }}":v7?55:40}
    defaults:
      run:
        working-directory: protocol
    env:
      OPEN_MATH_PROBLEM_DIR: \${{ github.workspace }}/problem
      OPEN_MATH_VERIFIER_DIR: \${{ github.workspace }}/protocol
${intakeEnv}
${capEnv('      ')}
    steps:
${sweepClock}${checkouts}      - name: Select a funded claim for pre-verification
        id: prepare
        run: node github/open-preverify.mjs --prepare
        env:
          GITHUB_TOKEN: \${{ github.token }}${studioKey}
          COMMENT_ID: \${{ inputs.comment_id || '' }}
          PREVERIFY_OFFSET: \${{ inputs.preverify_offset || '' }}
          PREVERIFY_SWEEP_SLOT: \${{ strategy.job-index }}
          PREVERIFY_SWEEP_SLOTS: \${{ strategy.job-total }}
      - name: Mark the claim this sweep took
        if: steps.prepare.outputs.ready == 'true' && steps.prepare.outputs.sweep == 'true'
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02
        with:
          name: open-preverify-started-\${{ steps.prepare.outputs.id }}
          path: /tmp/open-preverify-started/started.json
          retention-days: 1
${ratchetOnly?'':`${measureLeanDisk?'':freeDisk("steps.prepare.outputs.ready == 'true' && steps.prepare.outputs.needs_lean == 'true'")}      - name: Build or pull pinned isolated Lean image
        if: steps.prepare.outputs.ready == 'true' && steps.prepare.outputs.needs_lean == 'true'
        run: bash ${hostedBuild}${buildEnv}
`}${v8?`      - name: Build or pull pinned isolated ratchet checker image
        if: steps.prepare.outputs.ready == 'true' && steps.prepare.outputs.needs_ratchet == 'true'
        run: bash github/build-ratchet-v1.sh${ratchetEnv}
`:''}      - name: Run isolated pre-verification
        if: steps.prepare.outputs.ready == 'true'
        run: node github/open-preverify.mjs --verify
        env:
          GITHUB_TOKEN: \${{ github.token }}${studioKey}
          VERIFIER_SIGNING_KEY: \${{ secrets.VERIFIER_SIGNING_KEY }}
          PREVERIFY_OUT_DIR: /tmp/open-preverify-out
      - name: Upload signed pre-verification artifact
${warmSweeps?'        id: upload\n':''}        if: steps.prepare.outputs.ready == 'true'
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02
        with:
          name: open-preverify-\${{ steps.prepare.outputs.id }}
          path: /tmp/open-preverify-out/preverify.json
          if-no-files-found: ignore
          retention-days: 5
${warmSweeps?cleanupSweep(1)+[2,3,4].map(warmRound).join(''):''}`;
// Readiness proves the pinned Lean image accepts and rejects proofs; ratchet-only tracks have no Lean.
const verifyReadiness=`name: ${descriptor.id??'Open research'} Lean v${v7?7:policy.version} readiness
on:
  pull_request:
    branches: [main]
    paths: ['.open-math/**', '.github/workflows/verify-readiness.yml', '.github/check-verifier.py']
  push:
    branches: [main]
    paths: ['.open-math/**', '.github/workflows/verify-readiness.yml', '.github/check-verifier.py']
  workflow_dispatch:
permissions:
  contents: read${v7?'\n  packages: read':''}
jobs:
  verify:
    runs-on: ubuntu-24.04
    timeout-minutes: ${v7?60:45}
    steps:
      - name: Read this exact reviewed problem configuration
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
        with:
          ref: \${{ github.sha }}
          path: problem
          persist-credentials: false
      - name: Read the pinned protocol implementation
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
        with:
          repository: MuncleUscles/pnp.fun
          ref: ${protocolCommit}
          path: protocol
          persist-credentials: false
${freeDisk('')}      - name: Build pinned Lean image
        working-directory: protocol
        run: bash ${buildScript}${buildEnv}
      - name: Check proof acceptance and rejection
        working-directory: protocol
        run: python3 ../problem/.github/check-verifier.py ../problem
`;
const intakeCapSteps=`      - name: Read reviewed problem configuration from main
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
        with:
          ref: main
          path: problem
          persist-credentials: false
          fetch-depth: 1
      - name: Read the pinned protocol implementation
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
        with:
          repository: MuncleUscles/pnp.fun
          ref: ${protocolCommit}
          path: protocol
          persist-credentials: false
          fetch-depth: 1
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: 22.22.0
          cache: npm
          cache-dependency-path: protocol/package-lock.json
      - working-directory: protocol
        run: npm ci --ignore-scripts
`;
const intakeCap=`name: Intake Cap
on:
  pull_request_target:
    types: [opened, reopened, edited]
    branches: [${targetBranch}]
  schedule:
    - cron: '*/30 * * * *'
  workflow_dispatch:
permissions:
  contents: read
  pull-requests: write
jobs:
  check:
    if: >-
      github.event_name == 'pull_request_target' &&
      github.event.pull_request.base.ref == '${targetBranch}' &&
      (github.event.action != 'edited' || github.event.changes.base != null) &&
      (vars.OPEN_INTAKE_CAP == 'report' || vars.OPEN_INTAKE_CAP == 'enforce')
    concurrency:
      group: intake-cap-\${{ github.repository }}-author-\${{ github.event.pull_request.user.id }}
      cancel-in-progress: false
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps:
${intakeCapSteps}      - name: Check contributor in-flight cap
        run: node protocol/github/open-intake-cap.mjs
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          OPEN_PROBLEM_DIR: problem
${capEnv('          ')}
  sweep:
    if: >-
      (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') &&
      (vars.OPEN_INTAKE_CAP == 'report' || vars.OPEN_INTAKE_CAP == 'enforce')
    concurrency:
      group: intake-cap-sweep-\${{ github.repository }}
      cancel-in-progress: false
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
${intakeCapSteps}      - name: Sweep unclaimed over-cap pull requests
        run: node protocol/github/open-intake-cap.mjs --sweep
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          OPEN_PROBLEM_DIR: problem
${capEnv('          ')}
          OPEN_INTAKE_SWEEP_MAX_CLOSE: \${{ vars.OPEN_INTAKE_SWEEP_MAX_CLOSE || '' }}
`;
const outputs={'research.yml':research,'federation.yml':federation,...(v7?{'preflight.yml':preflight}:{}),'preverify.yml':preverify,'intake-cap.yml':intakeCap,...(ratchetOnly?{}:{'verify-readiness.yml':verifyReadiness})};
fs.mkdirSync(path.join(directory,'.github/workflows'),{recursive:true});for(const [name,value]of Object.entries(outputs))fs.writeFileSync(path.join(directory,'.github/workflows',name),value);
console.log(JSON.stringify({protocolCommit,files:Object.keys(outputs)}));
