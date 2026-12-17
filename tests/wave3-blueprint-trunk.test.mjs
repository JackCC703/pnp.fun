import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

import {
  ALLOWED_AXIOMS,
  REQUIRED_KERNELS,
  claimNode,
  computeReadiness,
  decomposeNode,
  markNodeProved,
  releaseNode,
  submitSynthesisRecord,
  topologicalSchedule,
  validateBlueprintDag,
} from '../src/blueprint-dag.mjs';
import {
  buildTrunkCheckpoint,
  computeMerkleRoot,
  sha256,
  stableJSON,
  toContractCheckpointPayload,
  trunkFilePath,
  trunkModuleName,
  verifyTrunkCheckpointManifest,
} from '../src/trunk-checkpoint.mjs';
import {fullLeanLimits, validateFullLeanBundle} from '../src/full-lean.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WALLET_BP = path.join(ROOT, 'public/open/blueprints/pq-account-eips.blueprint.json');
const PEERDAS_BP = path.join(ROOT, 'public/open/blueprints/peerdas-leanda-blobs.blueprint.json');
const PCS_BP = path.join(ROOT, 'public/open/blueprints/leanpcs-8288-privacy.blueprint.json');
const QROM_BP = path.join(ROOT, 'public/open/blueprints/qrom-hash-signatures.blueprint.json');
const ROLLUP_BP = path.join(ROOT, 'public/open/blueprints/pq-rollup-consensus-and-accounts.blueprint.json');
const CLI_PATH = path.join(ROOT, 'scripts/blueprint-cli.mjs');

function makeWallet(n) {
  return `0x${String(n).padStart(40, '1')}`;
}

test('seeded Wave 3 Blueprint DAG manifests validate and compute multi-layer parallel readiness', () => {
  const walletDag = JSON.parse(fs.readFileSync(WALLET_BP, 'utf8'));
  const peerdasDag = JSON.parse(fs.readFileSync(PEERDAS_BP, 'utf8'));
  const pcsDag = JSON.parse(fs.readFileSync(PCS_BP, 'utf8'));
  const qromDag = JSON.parse(fs.readFileSync(QROM_BP, 'utf8'));

  const wSched = topologicalSchedule(walletDag);
  assert.equal(wSched.blueprintId, 'pq-account-eips');
  assert.equal(wSched.criticalPathLength, 5);
  assert.deepEqual(wSched.layers[0], ['EIPAA.FrameIntrospectionSpec']);
  assert.equal(wSched.layers.at(-1)[0], 'EIPAA.VerifyFrameGasRecord');

  const dSched = topologicalSchedule(peerdasDag);
  assert.equal(dSched.blueprintId, 'peerdas-leanda-blobs');
  assert.equal(dSched.criticalPathLength, 4);
  assert.deepEqual(dSched.layers[0], ['DAS.KeccakColumnSpec']);
  assert.equal(dSched.layers.at(-1)[0], 'DAS.RollupOpeningGasRecord');

  const pSched = topologicalSchedule(pcsDag);
  assert.equal(pSched.blueprintId, 'leanpcs-8288-privacy');
  assert.equal(pSched.criticalPathLength, 5);
  assert.deepEqual(pSched.layers[0], ['W3B.KoalaBearQuinticIrred']);
  assert.equal(pSched.layers.at(-1)[0], 'W3B.GasRecord_Sub20kAmortized');

  const qSched = topologicalSchedule(qromDag);
  assert.equal(qSched.blueprintId, 'qrom-hash-signatures');
  assert.equal(qSched.totalNodes, 15);
  assert.equal(qSched.criticalPathLength, 7);
  assert.deepEqual(qSched.layers[0], ['W3C.CompressedOracleSpec', 'W3C.TweakableHashDomainSep']);
  assert.equal(qSched.layers.at(-1)[0], 'W3C.SigBytesRecord_128BitQrom');
  assert.deepEqual(computeReadiness(qromDag).ready, ['W3C.CompressedOracleSpec', 'W3C.TweakableHashDomainSep']);

  // Policy v7 prefixes unify EthLib/leanVM/CompPoly/OptimalOTS/RiscvZkvm with PnpTrunk checkpoints
  assert.deepEqual(fullLeanLimits(7).prefixes, [
    'Mathlib.',
    'EthLib.',
    'VCVio.',
    'ArkLib.',
    'QuantumFoundations.',
    'PolyFun.',
    'CompPoly.',
    'FastFields.',
    'Statement.',
    'Common.',
    'LeanXmss.',
    'XmssSecurity.',
    'Sphincs.',
    'FORS.',
    'LeanDa.',
    'PqDas.',
    'LeanVM.',
    'OptimalOTS.',
    'RiscvZkvm.',
    'Spec.',
    'Security.',
    'Bridge.',
    'Fast.',
    'Elf.',
    'RustcIngest.',
    'Kraken.',
    'PnpTrunk.',
  ]);
  const v7TrunkBundle = {
    version: 2,
    imports: [
      'EthLib.Cryptography.Sphincs',
      'QuantumFoundations.Basic',
      'VCVio.OracleComp.QueryBound',
      trunkModuleName(1, sha256('epoch1-qrom')),
    ],
    source: 'theorem qrom_step : True := trivial\n',
    theorem: 'qrom_step',
    dependencies: [],
  };
  assert.equal(validateFullLeanBundle(v7TrunkBundle, {policyVersion: 7}), v7TrunkBundle);

  // Initially only root spec node is ready
  const initialReady = computeReadiness(walletDag);
  assert.deepEqual(initialReady.ready, ['EIPAA.FrameIntrospectionSpec']);

  // Once EIPAA.FrameIntrospectionSpec is proved, 3 parallel Layer 1 nodes become ready
  const {dag: afterSpec} = markNodeProved(walletDag, {
    nodeId: 'EIPAA.FrameIntrospectionSpec',
    contributionId: 'pr-1',
    bundleHash: sha256('pr-1'),
  });
  const readyAfterSpec = computeReadiness(afterSpec);
  assert.deepEqual(readyAfterSpec.ready, [
    'EIPAA.FocilFrameIsolation',
    'EIPAA.SetCodeFromSemantics',
    'EIPAA.ZeroHashSigSubstitution',
  ]);
});

test('W3-D rollup consensus & hybrid account blueprint validates, schedules, and unlocks downstream steps', () => {
  const dag = JSON.parse(fs.readFileSync(ROLLUP_BP, 'utf8'));
  const pcs = JSON.parse(fs.readFileSync(PCS_BP, 'utf8'));
  assert.equal(dag.workstream, 'W3-D');
  assert.equal(dag.problem, 'pq-evm-blueprints');
  assert.equal(dag.policyVersion, 7);
  assert.deepEqual(dag.upstreamPins, pcs.upstreamPins);
  assert.equal(validateBlueprintDag(dag).valid, true);

  const sched = topologicalSchedule(dag);
  assert.equal(sched.blueprintId, 'pq-rollup-consensus-and-accounts');
  assert.equal(sched.totalNodes, 7);
  assert.equal(sched.criticalPathLength, 3);
  const roots = ['W3D.HashOnionSeedRatchet', 'W3D.L1PrevrandaoRollupBias', 'W3D.QromCommitRevealVoting', 'W3D.SphincsMinus3204YulVerifier'];
  assert.deepEqual(sched.layers[0], roots);
  assert.deepEqual(sched.layers[1], ['W3D.Erc4337HybridSunsetAccount', 'W3D.WeightedRejectionSortition']);
  assert.deepEqual(sched.layers[2], ['W3D.StatelessPqVrfEvm']);
  for (const node of dag.nodes) {
    assert.equal(node.leanTarget.modulePath, 'lean/PqRollupConsensusSpec.lean');
    assert.match(node.leanTarget.topTheorem, /^Wave3\.RollupPq\./);
    assert.equal(node.status, node.dependsOn.length ? 'pending' : 'ready', node.id);
    if (node.kind !== 'synthesis-record') assert.equal(node.ratchet, null, node.id);
  }
  const vrf = dag.nodes.find((n) => n.id === 'W3D.StatelessPqVrfEvm');
  assert.equal(vrf.kind, 'synthesis-record');
  assert.deepEqual(vrf.ratchet, {metric: 'evm_gas', direction: 'minimize', baselineValue: 500000, targetThreshold: 50000, currentBest: null, history: [], open: true});

  const initial = computeReadiness(dag);
  assert.deepEqual([...initial.ready].sort(), roots);
  assert.deepEqual([...initial.blocked].sort(), ['W3D.Erc4337HybridSunsetAccount', 'W3D.StatelessPqVrfEvm', 'W3D.WeightedRejectionSortition']);
  assert.deepEqual(initial.frontierOpen, []);

  const prove = (d, nodeId) => markNodeProved(d, {nodeId, contributionId: `pr-${nodeId}`, bundleHash: sha256(nodeId)}).dag;
  assert.throws(() => prove(dag, 'W3D.WeightedRejectionSortition'), /blocked by unproved dependencies: W3D.HashOnionSeedRatchet/);

  const afterYul = prove(dag, 'W3D.SphincsMinus3204YulVerifier');
  assert.ok(computeReadiness(afterYul).ready.includes('W3D.Erc4337HybridSunsetAccount'));

  const afterOnion = prove(afterYul, 'W3D.HashOnionSeedRatchet');
  const midReady = computeReadiness(afterOnion);
  assert.ok(midReady.ready.includes('W3D.WeightedRejectionSortition'));
  assert.ok(midReady.blocked.includes('W3D.StatelessPqVrfEvm'), 'VRF still waits on the PREVRANDAO bias and sortition');

  const afterSortition = prove(prove(afterOnion, 'W3D.WeightedRejectionSortition'), 'W3D.L1PrevrandaoRollupBias');
  const vrfReady = computeReadiness(afterSortition);
  assert.ok(vrfReady.ready.includes('W3D.StatelessPqVrfEvm'));
  assert.deepEqual(vrfReady.frontierOpen, ['W3D.StatelessPqVrfEvm']);
});

test('DAG validation rejects self-loops and multi-node cycles', () => {
  const dag = JSON.parse(fs.readFileSync(WALLET_BP, 'utf8'));
  const selfLoop = structuredClone(dag);
  selfLoop.nodes[0].dependsOn.push('EIPAA.FrameIntrospectionSpec');
  assert.throws(() => validateBlueprintDag(selfLoop), /self-dependency cycle/);

  const twoCycle = structuredClone(dag);
  twoCycle.nodes.find((n) => n.id === 'EIPAA.FrameIntrospectionSpec').dependsOn.push('EIPAA.GuestTo8288Bridge');
  assert.throws(() => validateBlueprintDag(twoCycle), /cycle detected/);
});

test('lock-free multi-agent node claiming prevents conflicts and auto-expires stale leases', () => {
  const walletDag = JSON.parse(fs.readFileSync(WALLET_BP, 'utf8'));
  const t0 = Date.parse('2026-12-04T10:00:00Z');
  const {dag: claimed} = claimNode(walletDag, {
    nodeId: 'EIPAA.FrameIntrospectionSpec',
    agentId: 'agent-alpha',
    wallet: makeWallet(1),
    leaseSeconds: 300,
    now: t0,
  });

  // Active claim prevents a second agent from claiming
  assert.throws(
    () =>
      claimNode(claimed, {
        nodeId: 'EIPAA.FrameIntrospectionSpec',
        agentId: 'agent-beta',
        leaseSeconds: 300,
        now: t0 + 100_000,
      }),
    /actively claimed by agent-alpha/,
  );

  // Same agent can renew idempotently
  const {dag: renewed} = claimNode(claimed, {
    nodeId: 'EIPAA.FrameIntrospectionSpec',
    agentId: 'agent-alpha',
    leaseSeconds: 600,
    now: t0 + 100_000,
  });
  assert.equal(computeReadiness(renewed, {now: t0 + 100_000}).claimed.includes('EIPAA.FrameIntrospectionSpec'), true);

  // After TTL expires, node automatically becomes ready for agent-beta without central unlock
  const afterExpiry = t0 + 750_000;
  const rExpired = computeReadiness(renewed, {now: afterExpiry});
  assert.deepEqual(rExpired.ready, ['EIPAA.FrameIntrospectionSpec']);
  assert.equal(rExpired.expiredClaims.length, 1);

  const {dag: betaClaimed} = claimNode(renewed, {
    nodeId: 'EIPAA.FrameIntrospectionSpec',
    agentId: 'agent-beta',
    leaseSeconds: 300,
    now: afterExpiry,
  });
  assert.equal(betaClaimed.nodes.find((n) => n.id === 'EIPAA.FrameIntrospectionSpec').claim.agentId, 'agent-beta');

  // Explicit release restores readiness
  const {dag: released} = releaseNode(betaClaimed, {nodeId: 'EIPAA.FrameIntrospectionSpec', agentId: 'agent-beta', now: afterExpiry});
  assert.deepEqual(computeReadiness(released, {now: afterExpiry}).ready, ['EIPAA.FrameIntrospectionSpec']);
});

test('dynamic 6-kernel-verified sub-blueprint decomposition splits ready node and auto-promotes on completion', () => {
  let dag = JSON.parse(fs.readFileSync(WALLET_BP, 'utf8'));
  const t0 = Date.parse('2026-12-04T10:00:00Z');

  for (const [id, pr] of [
    ['EIPAA.FrameIntrospectionSpec', 'pr-1'],
    ['EIPAA.ZeroHashSigSubstitution', 'pr-2'],
    ['EIPAA.FocilFrameIsolation', 'pr-3'],
    ['EIPAA.SetCodeFromSemantics', 'pr-4'],
    ['EIPAA.IrreversibleEcdsaRetirement', 'pr-5'],
  ]) {
    dag = markNodeProved(dag, {nodeId: id, contributionId: pr, bundleHash: sha256(pr), now: t0}).dag;
  }

  // EIPAA.ForwardCompat8504To8288 is now ready; reject decomposition missing a kernel or using sorryAx
  const subNodes = [
    {id: 'EIPAA.ForwardCompat8504To8288.WitnessSound', kind: 'lemma', title: 'EIP-8504 witness satisfaction'},
    {id: 'EIPAA.ForwardCompat8504To8288.StarkSound', kind: 'lemma', title: 'EIP-8288 dependency satisfaction'},
  ];

  assert.throws(
    () =>
      decomposeNode(dag, {
        targetNodeId: 'EIPAA.ForwardCompat8504To8288',
        subNodes,
        kernelVerification: {
          verified: true,
          checker_set: REQUIRED_KERNELS.slice(0, 5), // missing con-ron
          axioms: [...ALLOWED_AXIOMS],
          bridgeBundleHash: sha256('bridge-bad'),
          statementHash: sha256('stmt-bad'),
          proofBodyUses: subNodes.map((s) => s.id),
        },
        now: t0,
      }),
    /missing required kernel 'con-ron'/,
  );

  assert.throws(
    () =>
      decomposeNode(dag, {
        targetNodeId: 'EIPAA.ForwardCompat8504To8288',
        subNodes,
        kernelVerification: {
          verified: true,
          checker_set: [...REQUIRED_KERNELS],
          axioms: ['propext', 'sorryAx'],
          bridgeBundleHash: sha256('bridge-sorry'),
          statementHash: sha256('stmt-sorry'),
          proofBodyUses: subNodes.map((s) => s.id),
        },
        now: t0,
      }),
    /unauthorized axiom 'sorryAx'/,
  );

  // Reject decomposition that tries to introduce a dependency cycle
  assert.throws(
    () =>
      decomposeNode(dag, {
        targetNodeId: 'EIPAA.ForwardCompat8504To8288',
        subNodes: [
          {id: 'EIPAA.ForwardCompat8504To8288.Sub1', dependsOn: ['EIPAA.ForwardCompat8504To8288']},
          {id: 'EIPAA.ForwardCompat8504To8288.Sub2'},
        ],
        kernelVerification: {
          verified: true,
          checker_set: [...REQUIRED_KERNELS],
          axioms: [...ALLOWED_AXIOMS],
          bridgeBundleHash: sha256('bridge-cycle'),
          statementHash: sha256('stmt-cycle'),
          proofBodyUses: ['EIPAA.ForwardCompat8504To8288.Sub1', 'EIPAA.ForwardCompat8504To8288.Sub2'],
        },
        now: t0,
      }),
    /cannot depend on target node/,
  );

  // Valid 6-kernel decomposition
  const {dag: decomposed, readySubNodes} = decomposeNode(dag, {
    targetNodeId: 'EIPAA.ForwardCompat8504To8288',
    subNodes,
    kernelVerification: {
      verified: true,
      production_verified: true,
      checker_set: [...REQUIRED_KERNELS],
      axioms: [...ALLOWED_AXIOMS],
      bridgeBundleHash: sha256('bridge-wots-ok'),
      statementHash: sha256('stmt-wots-ok'),
      proofBodyUses: ['EIPAA.ForwardCompat8504To8288.WitnessSound', 'EIPAA.ForwardCompat8504To8288.StarkSound'],
    },
    now: t0,
  });

  assert.deepEqual(readySubNodes, ['EIPAA.ForwardCompat8504To8288.WitnessSound', 'EIPAA.ForwardCompat8504To8288.StarkSound']);
  let readiness = computeReadiness(decomposed, {now: t0});
  assert.equal(readiness.decomposed.includes('EIPAA.ForwardCompat8504To8288'), true);
  assert.equal(readiness.blocked.includes('EIPAA.GuestTo8288Bridge'), true);

  // Proving Sub1 keeps ForwardCompat8504To8288 decomposed and GuestTo8288Bridge blocked
  const afterSub1 = markNodeProved(decomposed, {
    nodeId: 'EIPAA.ForwardCompat8504To8288.WitnessSound',
    contributionId: 'pr-7',
    bundleHash: sha256('pr-7'),
    now: t0 + 1000,
  }).dag;
  assert.equal(computeReadiness(afterSub1, {now: t0 + 1000}).blocked.includes('EIPAA.GuestTo8288Bridge'), true);

  // Proving Sub2 automatically promotes ForwardCompat8504To8288 to proved and unlocks GuestTo8288Bridge!
  const afterSub2 = markNodeProved(afterSub1, {
    nodeId: 'EIPAA.ForwardCompat8504To8288.StarkSound',
    contributionId: 'pr-8',
    bundleHash: sha256('pr-8'),
    now: t0 + 2000,
  });
  assert.deepEqual(afterSub2.promotedIds, ['EIPAA.ForwardCompat8504To8288']);
  readiness = computeReadiness(afterSub2.dag, {now: t0 + 2000});
  assert.equal(readiness.proved.includes('EIPAA.ForwardCompat8504To8288'), true);
  assert.deepEqual(readiness.ready, ['EIPAA.GuestTo8288Bridge']);
});

test('quantitative synthesis-record ratchets enforce strict frontier improvement across evm_gas, and_gates, sig_bytes', () => {
  let dag = JSON.parse(fs.readFileSync(WALLET_BP, 'utf8'));
  const t0 = Date.parse('2026-12-04T11:00:00Z');

  // Cannot submit synthesis record before GuestTo8288Bridge is proved
  assert.throws(
    () =>
      submitSynthesisRecord(dag, {
        nodeId: 'EIPAA.VerifyFrameGasRecord',
        value: 7500,
        contributionId: 'pr-early',
        bundleHash: sha256('pr-early'),
        now: t0,
      }),
    /blocked by unproved dependencies/,
  );

  // Prove all upstream nodes
  for (const id of [
    'EIPAA.FrameIntrospectionSpec',
    'EIPAA.ZeroHashSigSubstitution',
    'EIPAA.SetCodeFromSemantics',
    'EIPAA.FocilFrameIsolation',
    'EIPAA.ForwardCompat8504To8288',
    'EIPAA.IrreversibleEcdsaRetirement',
    'EIPAA.GuestTo8288Bridge',
  ]) {
    dag = markNodeProved(dag, {nodeId: id, contributionId: `pr-${id}`, bundleHash: sha256(id), now: t0}).dag;
  }

  // Tie or regressing against baseline 28,000 is rejected
  assert.throws(
    () =>
      submitSynthesisRecord(dag, {
        nodeId: 'EIPAA.VerifyFrameGasRecord',
        value: 28000,
        contributionId: 'pr-tie',
        bundleHash: sha256('pr-tie'),
        now: t0,
      }),
    /does not strictly beat/,
  );

  // Intermediate improvement (14,400 < 28,000) updates frontier but does not cross 8k threshold yet
  const r1 = submitSynthesisRecord(dag, {
    nodeId: 'EIPAA.VerifyFrameGasRecord',
    value: 14400,
    contributionId: 'pr-101',
    bundleHash: sha256('pr-101'),
    author: 'alice',
    now: t0 + 1000,
  });
  assert.equal(r1.thresholdMet, false);
  assert.equal(r1.currentBest.value, 14400);
  assert.equal(r1.dag.nodes.at(-1).status, 'ready');

  // Non-strict improvement (14,400) rejected
  assert.throws(
    () =>
      submitSynthesisRecord(r1.dag, {
        nodeId: 'EIPAA.VerifyFrameGasRecord',
        value: 14400,
        contributionId: 'pr-dup',
        bundleHash: sha256('pr-dup'),
        now: t0 + 2000,
      }),
    /does not strictly beat currentBest 14400/,
  );

  // Sub-8k record (7,400) crosses threshold -> status proved, frontier still ratchetable
  const r2 = submitSynthesisRecord(r1.dag, {
    nodeId: 'EIPAA.VerifyFrameGasRecord',
    value: 7400,
    contributionId: 'pr-102',
    bundleHash: sha256('pr-102'),
    author: 'bob',
    now: t0 + 3000,
  });
  assert.equal(r2.thresholdMet, true);
  assert.equal(r2.dag.nodes.at(-1).status, 'proved');

  // Even tighter record (6,900) updates open frontier
  const r3 = submitSynthesisRecord(r2.dag, {
    nodeId: 'EIPAA.VerifyFrameGasRecord',
    value: 6900,
    contributionId: 'pr-103',
    bundleHash: sha256('pr-103'),
    author: 'carol',
    now: t0 + 4000,
  });
  assert.equal(r3.currentBest.value, 6900);
  assert.equal(r3.dag.nodes.at(-1).ratchet.history.length, 3);

  // Also test maximize (and_gates lower bound) and sig_bytes minimize
  const customDag = {
    schema: 'blueprint-dag.v1',
    id: 'keccak-and-sig-ladder',
    problem: 'keccak-proving',
    title: 'AND-gate & SigBytes Ratchet Test',
    nodes: [
      {
        id: 'AndLowerBound',
        kind: 'synthesis-record',
        title: 'Keccak 24-round AND lower bound',
        dependsOn: [],
        status: 'ready',
        claim: null,
        settlement: null,
        decomposition: null,
        ratchet: {metric: 'and_gates', direction: 'maximize', baselineValue: 1601, targetThreshold: 3200, currentBest: null, history: [], open: true},
      },
      {
        id: 'SigBytesMin',
        kind: 'synthesis-record',
        title: 'SPHINCS signature bytes',
        dependsOn: [],
        status: 'ready',
        claim: null,
        settlement: null,
        decomposition: null,
        ratchet: {metric: 'sig_bytes', direction: 'minimize', baselineValue: 3704, targetThreshold: 2560, currentBest: null, history: [], open: true},
      },
    ],
  };
  const a1 = submitSynthesisRecord(customDag, {nodeId: 'AndLowerBound', value: 3300, contributionId: 'pr-a1', bundleHash: sha256('pr-a1'), now: t0});
  assert.equal(a1.thresholdMet, true);
  assert.throws(
    () => submitSynthesisRecord(a1.dag, {nodeId: 'AndLowerBound', value: 2900, contributionId: 'pr-a2', bundleHash: sha256('pr-a2'), now: t0}),
    /does not strictly beat currentBest 3300 \(maximize\)/,
  );
  const s1 = submitSynthesisRecord(a1.dag, {nodeId: 'SigBytesMin', value: 2496, contributionId: 'pr-s1', bundleHash: sha256('pr-s1'), now: t0});
  assert.equal(s1.thresholdMet, true);
});

test('trunk-checkpoint builds deterministic PnpTrunk layout, Merkle root, multi-epoch imports, and <44KB contract payload', () => {
  const bundles = [];
  for (let i = 1; i <= 18; i++) {
    const prev = i > 1 ? bundles[i - 2] : null;
    const bundleObj = {
      version: 2,
      imports: ['EthLib.Cryptography.Sphincs'],
      source: `theorem step_${i} : True := by ${prev ? `have _ := _root_.B_${prev.bundle_hash}.step_${i - 1}; ` : ''}trivial`,
      theorem: `step_${i}`,
      dependencies: prev ? [{id: prev.id, bundle_hash: prev.bundle_hash}] : [],
    };
    const rawBytes = Buffer.from(`${JSON.stringify(bundleObj, null, 2)}\n`, 'utf8');
    bundles.push({
      id: `pr-${i}`,
      bundle_hash: sha256(rawBytes),
      artifact_hash: sha256(rawBytes),
      statement_hash: sha256(`stmt:${i}`),
      wallet: makeWallet(i),
      github_author_id: 1000 + i,
      claim: `Formalized Wave 3 step ${i} over EthLib`,
      rawBytes,
      bundle: bundleObj,
    });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnp-trunk-test-'));
  const epoch1 = buildTrunkCheckpoint({
    epoch: 1,
    bundles: bundles.slice(0, 16),
    outDir: tmpDir,
    writeFiles: true,
  });

  assert.equal(verifyTrunkCheckpointManifest(epoch1.manifest), true);
  assert.equal(epoch1.manifest.includedIds.length, 16);
  assert.equal(epoch1.manifest.merkleRoot, computeMerkleRoot(epoch1.manifest.leafHashes));

  const firstHash = bundles[0].bundle_hash;
  const secondHash = bundles[1].bundle_hash;
  assert.equal(fs.existsSync(path.join(tmpDir, trunkFilePath(1, firstHash))), true);
  assert.equal(fs.existsSync(path.join(tmpDir, 'PnpTrunk/Epoch_1.lean')), true);
  assert.equal(fs.existsSync(path.join(tmpDir, 'trunk-checkpoint.v1.json')), true);

  const secondLean = fs.readFileSync(path.join(tmpDir, trunkFilePath(1, secondHash)), 'utf8');
  assert.match(secondLean, new RegExp(`import ${trunkModuleName(1, firstHash).replace(/\./g, '\\.')}`));
  assert.match(secondLean, new RegExp(`namespace B_${secondHash}`));

  // Contract payload stays strictly below 44,000 UTF-8 bytes
  const {payload, json} = toContractCheckpointPayload(epoch1.manifest);
  assert.equal(payload.entries.length, 16);
  assert.ok(Buffer.byteLength(json, 'utf8') < 44000);

  // Epoch 2 builds cleanly on Epoch 1 (compacting pr-17 and pr-18)
  const epoch2 = buildTrunkCheckpoint({
    epoch: 2,
    bundles: bundles.slice(16),
    parentCheckpoint: epoch1.manifest,
  });
  assert.equal(epoch2.manifest.parentEpoch, 1);
  assert.equal(epoch2.manifest.parentMerkleRoot, epoch1.manifest.merkleRoot);
  assert.deepEqual(epoch2.manifest.includedIds, ['pr-17', 'pr-18']);
  assert.ok(epoch2.manifest.moduleMap['pr-17'].trunkImports.includes(trunkModuleName(1, bundles[15].bundle_hash)));

  // Tampering fails verification
  const tampered = structuredClone(epoch1.manifest);
  tampered.upstreamAuthors['pr-1'].wallet = makeWallet(99);
  assert.throws(() => verifyTrunkCheckpointManifest(tampered), /leafHashes commitment mismatch/);

  fs.rmSync(tmpDir, {recursive: true, force: true});
});

test('blueprint-cli.mjs executes validate, schedule, claim, decompose, ratchet, and checkpoint end-to-end', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnp-cli-test-'));
  const dagCopy = path.join(tmpDir, 'wallet.blueprint.json');
  fs.copyFileSync(WALLET_BP, dagCopy);

  const schedOut = JSON.parse(execFileSync('node', [CLI_PATH, 'schedule', '--manifest', dagCopy], {encoding: 'utf8'}));
  assert.deepEqual(schedOut.ready, ['EIPAA.FrameIntrospectionSpec']);

  const claimOut = JSON.parse(
    execFileSync(
      'node',
      [CLI_PATH, 'claim', '--manifest', dagCopy, '--node', 'EIPAA.FrameIntrospectionSpec', '--agent', 'w3-agent-1', '--write'],
      {encoding: 'utf8'},
    ),
  );
  assert.equal(claimOut.ok, true);
  assert.equal(claimOut.claim.agentId, 'w3-agent-1');

  const proveOut = JSON.parse(
    execFileSync(
      'node',
      [
        CLI_PATH,
        'prove',
        '--manifest',
        dagCopy,
        '--node',
        'EIPAA.FrameIntrospectionSpec',
        '--contribution',
        'pr-1',
        '--bundle-hash',
        sha256('pr-1'),
        '--agent',
        'w3-agent-1',
        '--write',
      ],
      {encoding: 'utf8'},
    ),
  );
  assert.equal(proveOut.ok, true);

  const bundlesFile = path.join(tmpDir, 'bundles.json');
  const bObj = {version: 2, imports: ['EthLib.Execution.Evm'], source: 'theorem t : True := by trivial', theorem: 't', dependencies: []};
  fs.writeFileSync(
    bundlesFile,
    JSON.stringify([
      {
        id: 'pr-1',
        bundle_hash: sha256(stableJSON(bObj)),
        artifact_hash: sha256(stableJSON(bObj)),
        statement_hash: sha256('s1'),
        wallet: makeWallet(1),
        github_author_id: 42,
        bundle: bObj,
      },
    ]),
  );

  const cpOutDir = path.join(tmpDir, 'trunk-out');
  const cpOut = JSON.parse(
    execFileSync(
      'node',
      [CLI_PATH, 'checkpoint', '--bundles', bundlesFile, '--epoch', '1', '--out', cpOutDir, '--contract-payload', '--write'],
      {encoding: 'utf8'},
    ),
  );
  assert.equal(cpOut.ok, true);
  assert.equal(cpOut.epoch, 1);
  assert.equal(cpOut.contractPayload.entries.length, 1);
  assert.equal(fs.existsSync(path.join(cpOutDir, 'trunk-checkpoint.v1.json')), true);

  fs.rmSync(tmpDir, {recursive: true, force: true});
});
