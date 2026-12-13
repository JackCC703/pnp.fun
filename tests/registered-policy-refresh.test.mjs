import test from 'node:test';
import assert from 'node:assert/strict';
import {generatePrivateKey, privateKeyToAccount} from 'viem/accounts';
import {openEvidenceJSON} from '../github/open-worker.mjs';
import {FULL_LEAN, V7_LIBRARIES} from '../src/full-lean.mjs';
import {sha256} from '../src/open-research.mjs';
import {canonical, digest} from '../src/security.mjs';

const oldPolicy = 'a'.repeat(64);
const newPolicy = 'b'.repeat(64);
const workerCommit = '2'.repeat(40);
const authorId = 17;
const createdAt = '2026-12-12T00:00:00Z';
const attestationDomain = 'Open Mathematics open research attestation v5\n';

async function formalClaim() {
  const verifier = privateKeyToAccount(generatePrivateKey());
  const wallet = '0x' + '3'.repeat(40);
  const contract = '0x' + '4'.repeat(40);
  const policy = {version: 7, problem: 'verified-ethereum', repository: 'Owner/problem', branch: 'research',
    toolchain: FULL_LEAN.toolchain, allowed_axioms: ['propext', 'Classical.choice', 'Quot.sound'],
    libraries: V7_LIBRARIES};
  const deployment = {protocolVersion: 6, problem: policy.problem, repository: policy.repository, branch: policy.branch,
    chainId: 61999, contract, verifier: verifier.address, minimumGitHubAccountAgeDays: 30,
    policyHash: oldPolicy, priorPolicyHashes: []};
  const previous = {policy, deployment, policyHash: oldPolicy, descriptor: {id: policy.problem, protocol: {commit: workerCommit}}};
  const current = {...previous, policyHash: newPolicy, gracePolicy: oldPolicy,
    deployment: {...deployment, policyHash: newPolicy, priorPolicyHashes: [oldPolicy]}};
  const artifactPath = 'research/artifacts/fixture.json';
  const source = 'namespace Contribution\ntheorem result : True := True.intro\nend Contribution\n';
  const artifact = JSON.stringify({version: 2, imports: [], source, theorem: 'Contribution.result', dependencies: []}, null, 2) + '\n';
  const artifactHash = sha256(artifact);
  const submission = {
    schema_version: 3, problem: policy.problem, kind: 'lemma', title: 'Controlled mathematical fixture',
    claim: 'Test the exact formal handling of a result after the policy rotates.',
    novelty: 'The fixture tests recovery and introduces no claim of mathematical discovery.',
    prior_art: [], research_direction: 'Reusable bounded proof components',
    provenance: {mode: 'extension', sources: [], discovery_basis: 'A familiar mathematical example with no priority claim.'},
    evidence: {kind: 'formal', artifact_path: artifactPath, reproduce: 'Run the matching verifier in the pinned environment.'},
    dependencies: [],
    attribution: {wallet, contributions: 'The fixture supplied the exact checked artifact and record.'},
    limitations: 'The fixture exercises a narrow component and offers no full problem resolution.',
  };
  const submissionText = JSON.stringify(submission, null, 2) + '\n';
  const claim = {
    problem: policy.problem, repository: policy.repository, branch: policy.branch, pr: 8,
    head: '5'.repeat(40), base: '6'.repeat(40), chainId: deployment.chainId, contract, wallet,
    policy: oldPolicy, protocol_commit: workerCommit, submission_path: 'research/submissions/fixture.json',
    submission_hash: sha256(submissionText),
  };
  const claimDigest = digest(claim);
  const candidate = {id: `pr-8-${claim.head.slice(0, 12)}-${claimDigest.slice(0, 12)}`, claim, commentId: 81, createdAt};
  const semantic = {version: 1, type: '0'.repeat(64), definitions: [], levelParams: []};
  const evidence = {
    ...claim, checker: 'open-mathematics-v5', worker_commit: workerCommit, claim_digest: claimDigest,
    result: 'pass', mode: 'isolated', verified: true, production_verified: true, verification: 'verified',
    sorry: false, toolchain: policy.toolchain, image: 'ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:' + '7'.repeat(64),
    bundle_hash: artifactHash, artifact_hash: artifactHash, assembly_hash: '8'.repeat(64), proof_hash: sha256(source),
    theorem: `B_${artifactHash}.Contribution.result`, formal_statement: 'True', proposition_hash: sha256('True'),
    canonical_semantics: semantic, statement_hash: sha256(semantic), export_closure_hash: '9'.repeat(64),
    axioms: [], proof_body_uses: [], verified_dependencies: [], dependency_bundle_hashes: {},
    dependency_artifact_hashes: {}, dependency_statement_hashes: {}, dependency_export_closure_hashes: {},
    legacy_adapters: {},
    full_kernel: {version: 1, lean_commit: FULL_LEAN.leanCommit, mathlib_commit: FULL_LEAN.mathlibCommit,
      libraries: V7_LIBRARIES, export_hash: 'd'.repeat(64), baseline_hash: 'e'.repeat(64),
      checker_set: ['leanchecker', 'leanchecker-paranoid', 'lean4lean', 'nanoda', 'con-leche', 'con-ron']},
    github_author_id: authorId, github_account_created_at: Date.parse(createdAt) / 1000 - 31 * 86400,
    github_account_type: 'User', comment_id: candidate.commentId, comment_created_at: createdAt,
    submission_text: submissionText, evidence_kind: 'formal', artifact_path: artifactPath, proof: artifact, submission,
  };
  const sign = async result => ({
    claimDigest, evidence: result, verifier: verifier.address,
    signature: await verifier.signMessage({message: attestationDomain + canonical(result)}),
  });
  return {previous, current, candidate, evidence, sign};
}

test('fresh current-policy attestation must reconstruct the exact registered evidence bytes', async () => {
  const {previous, current, candidate, evidence, sign} = await formalClaim();
  const oldAttestation = await sign(evidence);
  const saved = await openEvidenceJSON({problem: previous, candidate, authorId, attestation: oldAttestation});
  const replay = {problem: current, candidate, authorId, cached: saved};
  await assert.rejects(openEvidenceJSON({...replay, attestation: oldAttestation}), /Formal verifier result policy mismatch/);
  const currentAttestation = await sign({...evidence, policy: newPolicy});
  assert.equal(await openEvidenceJSON({...replay, attestation: currentAttestation}), saved);
  assert.equal(JSON.parse(saved).policy, oldPolicy);

  const changedSemantic = {...evidence.canonical_semantics, type: 'f'.repeat(64)};
  const changedAttestation = await sign({...evidence, policy: newPolicy, canonical_semantics: changedSemantic,
    statement_hash: sha256(changedSemantic)});
  await assert.rejects(openEvidenceJSON({...replay, attestation: changedAttestation}), /Cached report differs from signed verifier evidence/);
});

test('a historical attestation keeps the current verifier checks and exact evidence binding', async () => {
  const {previous, current, candidate, evidence, sign} = await formalClaim();
  const attestation = await sign(evidence);
  const registered = await openEvidenceJSON({problem: previous, candidate, authorId, attestation});
  const problem = {...current, policyHash: oldPolicy};
  const replay = {problem, candidate, authorId, attestation, cached: registered};

  assert.equal(await openEvidenceJSON(replay), registered);
  assert.equal(JSON.parse(registered).policy, oldPolicy);

  const changedImage = {...problem, policy: {...current.policy,
    image: 'ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:' + 'f'.repeat(64)}};
  await assert.rejects(openEvidenceJSON({...replay, problem: changedImage}), /Isolated production proof verification required/);
  await assert.rejects(openEvidenceJSON({...replay, authorId: authorId + 1}), /Attestation identity mismatch/);
  await assert.rejects(openEvidenceJSON({...replay, candidate: {...candidate, commentId: candidate.commentId + 1}}),
    /Attestation identity mismatch/);
  await assert.rejects(openEvidenceJSON({...replay, cached: registered + '\n'}),
    /Cached report differs from signed verifier evidence/);

  const changedSemantic = {...evidence.canonical_semantics, type: 'f'.repeat(64)};
  const changedAttestation = await sign({...evidence, canonical_semantics: changedSemantic,
    statement_hash: sha256(changedSemantic)});
  await assert.rejects(openEvidenceJSON({...replay, attestation: changedAttestation}),
    /Cached report differs from signed verifier evidence/);
});
