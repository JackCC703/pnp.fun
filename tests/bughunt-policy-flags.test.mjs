import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {FULL_LEAN,V7_LIBRARIES} from '../src/full-lean.mjs';
import {
 assertResearchNoteRustRepro,
 currentArtifactValidationOptions,
 loadOpenProblem,
 policyAllowResearchNotes,
 policyResearchNoteRequireRustRepro,
 sha256,
 validateOpenArtifactBytes,
 validateOpenSubmission,
} from '../src/open-research.mjs';
import {noteResult,verifyOpenAttestation} from '../github/open-verify.mjs';
import {canonical,digest} from '../src/security.mjs';
import {privateKeyToAccount} from 'viem/accounts';
const ATTESTATION_DOMAIN='Open Mathematics open research attestation v5\n';
import {policyEvidenceKinds} from '../src/ratchet.mjs';

const json=value=>JSON.stringify(value,null,2)+'\n';
const commit=ch=>ch.repeat(40);
const wallet='0x1111111111111111111111111111111111111111';

function v7Policy(overrides={}){
 return {
  version:7,
  problem:'pq-evm-blueprints',
  repository:'MuncleUscles/pq-evm-blueprints',
  branch:'research',
  objective:'Establish machine-checked Ethereum consensus and execution soundness theorems.',
  toolchain:FULL_LEAN.toolchain,
  allowed_axioms:FULL_LEAN.axioms,
  admission:'open',
  notes:'Policy v7 pinned EthLib single-workspace baseline with six serialized kernels.',
  mathlib:{repository:'leanprover-community/mathlib4',commit:FULL_LEAN.mathlibCommit},
  libraries:structuredClone(V7_LIBRARIES),
  checker:FULL_LEAN.checker,
  ...overrides,
 };
}

function problemFixture(policy){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pnp-bughunt-flags-'));
 fs.mkdirSync(path.join(dir,'.open-math'),{recursive:true});
 const policyBytes=Buffer.from(json(policy));
 fs.writeFileSync(path.join(dir,'.open-math/open-policy.json'),policyBytes);
 fs.writeFileSync(path.join(dir,'.open-math/open.json'),json({
  schemaVersion:5,
  id:policy.problem,
  repository:policy.repository,
  branch:policy.branch,
  configBranch:'main',
  protocol:{repository:'MuncleUscles/pnp.fun',commit:commit('a')},
  policy:{path:'.open-math/open-policy.json',sha256:sha256(policyBytes)},
 }));
 return {dir,policyBytes,policyHash:sha256(policyBytes)};
}

function sampleSubmission({problem='pq-evm-blueprints',kind='counterexample',evidenceKind='research-note',slug='sample-bug'}={}){
 return {
  schema_version:3,
  problem,
  kind,
  title:'Concrete structural bug counterexample in upstream validator',
  claim:'Exposes a structural cross-function disagreement between gossip validation and block execution on valid parameters.',
  novelty:'First machine-checked counterexample characterizing this validator boundary mismatch across the pinned upstream revision.',
  prior_art:[],
  research_direction:'Bug-hunting',
  provenance:{
   mode:'discovery',
   sources:[],
   discovery_basis:'Audited upstream gossip and block-transition validators against open PRs and credited bundles.',
  },
  evidence:{
   kind:evidenceKind,
   artifact_path:evidenceKind==='research-note'?`research/notes/${slug}.md`:`research/artifacts/${slug}.json`,
   reproduce:`Run pnp check research/submissions/${slug}.json${evidenceKind==='formal'?' --lean':''} against the pinned repo.`,
  },
  dependencies:[],
  attribution:{
   wallet,
   contributions:'Audited upstream validators and constructed the minimal failing witness.',
  },
  limitations:'Covers the single identified validator boundary; sibling validators remain to be checked.',
 };
}

test('allowResearchNotes defaults to true, toggles policyEvidenceKinds, and rejects research-note submissions when false',()=>{
 const omitted=v7Policy();
 const explicitTrue=v7Policy({allowResearchNotes:true});
 const explicitFalse=v7Policy({allowResearchNotes:false});

 assert.equal(policyAllowResearchNotes(omitted),true);
 assert.equal(policyAllowResearchNotes(explicitTrue),true);
 assert.equal(policyAllowResearchNotes(explicitFalse),false);

 assert.deepEqual(policyEvidenceKinds(omitted),['formal','research-note']);
 assert.deepEqual(policyEvidenceKinds(explicitTrue),['formal','research-note']);
 assert.deepEqual(policyEvidenceKinds(explicitFalse),['formal']);

 // Policy v8 also honors allowResearchNotes: false.
 assert.deepEqual(policyEvidenceKinds({version:8,checker:'equivalence-ratchet-v1',ratchets:[{id:'r1'}],allowResearchNotes:false}),['ratchet']);
 assert.deepEqual(policyEvidenceKinds({version:8,checker:'equivalence-ratchet-v1',ratchets:[{id:'r1'}]}),['ratchet','research-note']);

 const noteSub=sampleSubmission({kind:'counterexample',evidenceKind:'research-note',slug:'note-bug'});
 const formalSub=sampleSubmission({kind:'counterexample',evidenceKind:'formal',slug:'formal-bug'});

 const probOmitted=loadOpenProblem(problemFixture(omitted).dir,{requireDeployment:false});
 const probTrue=loadOpenProblem(problemFixture(explicitTrue).dir,{requireDeployment:false});
 const probFalse=loadOpenProblem(problemFixture(explicitFalse).dir,{requireDeployment:false});

 // Omitted and true both accept research-note and formal submissions.
 assert.equal(validateOpenSubmission(noteSub,{wallet,problem:probOmitted}).evidence.kind,'research-note');
 assert.equal(validateOpenSubmission(noteSub,{wallet,problem:probTrue}).evidence.kind,'research-note');
 assert.equal(validateOpenSubmission(formalSub,{wallet,problem:probOmitted}).evidence.kind,'formal');

 // allowResearchNotes: false rejects research-note cleanly while still accepting formal Lean submissions.
 assert.throws(
  ()=>validateOpenSubmission(noteSub,{wallet,problem:probFalse}),
  /evidence kind research-note is not accepted by this track's policy/,
 );
 assert.equal(validateOpenSubmission(formalSub,{wallet,problem:probFalse}).evidence.kind,'formal');

 // Non-boolean allowResearchNotes is rejected by loadOpenProblem.
 const bad=problemFixture(v7Policy({allowResearchNotes:'false'}));
 assert.throws(()=>loadOpenProblem(bad.dir,{requireDeployment:false}),/allowResearchNotes must be a boolean/);

 // Policy v6 rejects allowResearchNotes.
 const v6Bad=v7Policy({version:6,allowResearchNotes:false});
 delete v6Bad.libraries;
 assert.throws(()=>loadOpenProblem(problemFixture(v6Bad).dir,{requireDeployment:false}),/exact open policy required/);
});

test('researchNoteRequireRustRepro enforces crates/.../*.rs path and fenced rust #[test] block only when true',()=>{
 const omitted=v7Policy({problem:'verified-ethereum',repository:'MuncleUscles/verified-ethereum'});
 const explicitFalse=v7Policy({problem:'verified-ethereum',repository:'MuncleUscles/verified-ethereum',researchNoteRequireRustRepro:false});
 const explicitTrue=v7Policy({problem:'verified-ethereum',repository:'MuncleUscles/verified-ethereum',researchNoteRequireRustRepro:true});

 assert.equal(policyResearchNoteRequireRustRepro(omitted),false);
 assert.equal(policyResearchNoteRequireRustRepro(explicitFalse),false);
 assert.equal(policyResearchNoteRequireRustRepro(explicitTrue),true);

 const loaded=loadOpenProblem(problemFixture(explicitTrue).dir,{requireDeployment:false});
 assert.equal(policyResearchNoteRequireRustRepro(loaded.policy),true);

 const vagueNote=Buffer.from('# Bug report\n\nThere seems to be an issue somewhere in the Rust verifier.\n');
 const pathOnlyNote=Buffer.from('# Bug report\n\nIn `crates/foo/src/lib.rs`, a boundary check looks off.\n');
 const testOnlyNote=Buffer.from('# Bug report\n\n```rust\n#[test]\nfn repro() { assert_eq!(1, 2); }\n```\n');
 const splitFenceNote=Buffer.from('# Bug report\n\nSee `crates/foo/src/lib.rs`.\n\n```rust\nfn helper() {}\n```\n\nMentioning `#[test]` outside the rust fence:\n```\nnot rust\n```\n');
 const validRustReproNote=Buffer.from(
  '# Bug report\n\nBug in `crates/foo/src/lib.rs`:\n\n```rust\n#[test]\nfn repro_boundary_bug() {\n    assert_ne!(1, 2);\n}\n```\n',
 );

 // Omitted / false leaves vague notes unchanged (backward-compatible).
 assert.equal(typeof validateOpenArtifactBytes(vagueNote,'research-note',{policyVersion:7}),'string');
 assert.equal(typeof validateOpenArtifactBytes(vagueNote,'research-note',{policyVersion:7,researchNoteRequireRustRepro:false}),'string');

 // True accepts a note with both crates/.../*.rs and fenced rust #[test].
 assert.equal(typeof validateOpenArtifactBytes(validRustReproNote,'research-note',{policyVersion:7,researchNoteRequireRustRepro:true}),'string');
 assert.doesNotThrow(()=>assertResearchNoteRustRepro(validRustReproNote.toString('utf8')));

 // True rejects notes missing either requirement or putting #[test] outside the rust fence.
 assert.throws(
  ()=>validateOpenArtifactBytes(vagueNote,'research-note',{policyVersion:7,researchNoteRequireRustRepro:true}),
  /crates\/\.\.\.\/\*\.rs path and a fenced rust #\[test\] reproducer/,
 );
 assert.throws(
  ()=>validateOpenArtifactBytes(pathOnlyNote,'research-note',{policyVersion:7,researchNoteRequireRustRepro:true}),
  /missing fenced rust #\[test\] code block/,
 );
 assert.throws(
  ()=>validateOpenArtifactBytes(testOnlyNote,'research-note',{policyVersion:7,researchNoteRequireRustRepro:true}),
  /missing crates\/\.\.\.\/\*\.rs path/,
 );
 assert.throws(
  ()=>validateOpenArtifactBytes(splitFenceNote,'research-note',{policyVersion:7,researchNoteRequireRustRepro:true}),
  /missing fenced rust #\[test\] code block/,
 );

 // Non-boolean researchNoteRequireRustRepro is rejected by loadOpenProblem.
 const bad=problemFixture(v7Policy({researchNoteRequireRustRepro:'true'}));
 assert.throws(()=>loadOpenProblem(bad.dir,{requireDeployment:false}),/researchNoteRequireRustRepro must be a boolean/);
});

test('scripts/verify_full_lean.py accepts Policy v7 allowResearchNotes and researchNoteRequireRustRepro booleans and rejects non-booleans and contradictory flags',()=>{
 const okBothTrue=problemFixture(v7Policy({allowResearchNotes:true,researchNoteRequireRustRepro:true}));
 const out1=execFileSync('python3',['-c',
  'import sys, types; sys.path.insert(0, "scripts"); import verify_full_lean as v; ' +
  `args = types.SimpleNamespace(policy=${JSON.stringify(path.join(okBothTrue.dir,'.open-math/open-policy.json'))}, policy_hash=${JSON.stringify(okBothTrue.policyHash)}, repository="MuncleUscles/pq-evm-blueprints"); ` +
  '_, parsed = v.policy_input(args); print(parsed["allowResearchNotes"], parsed["researchNoteRequireRustRepro"])',
 ],{encoding:'utf8'});
 assert.equal(out1.trim(),'True True');

 const okBothFalse=problemFixture(v7Policy({allowResearchNotes:false,researchNoteRequireRustRepro:false}));
 const out2=execFileSync('python3',['-c',
  'import sys, types; sys.path.insert(0, "scripts"); import verify_full_lean as v; ' +
  `args = types.SimpleNamespace(policy=${JSON.stringify(path.join(okBothFalse.dir,'.open-math/open-policy.json'))}, policy_hash=${JSON.stringify(okBothFalse.policyHash)}, repository="MuncleUscles/pq-evm-blueprints"); ` +
  '_, parsed = v.policy_input(args); print(parsed["allowResearchNotes"], parsed["researchNoteRequireRustRepro"])',
 ],{encoding:'utf8'});
 assert.equal(out2.trim(),'False False');

 const contradictory=problemFixture(v7Policy({allowResearchNotes:false,researchNoteRequireRustRepro:true}));
 assert.throws(
  ()=>loadOpenProblem(contradictory.dir,{requireDeployment:false}),
  /contradictory policy flags: researchNoteRequireRustRepro cannot be true when allowResearchNotes is false/,
 );
 assert.throws(()=>execFileSync('python3',['-c',
  'import sys, types; sys.path.insert(0, "scripts"); import verify_full_lean as v; ' +
  `args = types.SimpleNamespace(policy=${JSON.stringify(path.join(contradictory.dir,'.open-math/open-policy.json'))}, policy_hash=${JSON.stringify(contradictory.policyHash)}, repository="MuncleUscles/pq-evm-blueprints"); ` +
  'v.policy_input(args)',
 ],{encoding:'utf8',stdio:'pipe'}),/Contradictory policy flags/);

 const badFixture=problemFixture(v7Policy({allowResearchNotes:'no'}));
 assert.throws(()=>execFileSync('python3',['-c',
  'import sys, types; sys.path.insert(0, "scripts"); import verify_full_lean as v; ' +
  `args = types.SimpleNamespace(policy=${JSON.stringify(path.join(badFixture.dir,'.open-math/open-policy.json'))}, policy_hash=${JSON.stringify(badFixture.policyHash)}, repository="MuncleUscles/pq-evm-blueprints"); ` +
  'v.policy_input(args)',
 ],{encoding:'utf8',stdio:'pipe'}));
});

test('currentArtifactValidationOptions centralizes flags and verifyOpenAttestation enforces researchNoteRequireRustRepro server-side',async()=>{
 const policy=v7Policy({problem:'verified-ethereum',repository:'MuncleUscles/verified-ethereum',ethlibLint:true,researchNoteRequireRustRepro:true});
 assert.deepEqual(currentArtifactValidationOptions(policy),{
  policyVersion:7,
  ethlibLint:true,
  researchNoteRequireRustRepro:true,
 });
 const loaded=loadOpenProblem(problemFixture(policy).dir,{requireDeployment:false});
 const verifier=privateKeyToAccount('0x'+'22'.repeat(32));
 const problem={
  ...loaded,
  deployment:{
   repository:policy.repository,
   branch:policy.branch,
   chainId:61999,
   contract:'0x'+'3'.repeat(40),
   verifier:verifier.address,
   minimumGitHubAccountAgeDays:1,
  },
 };
 const submission=sampleSubmission({problem:'verified-ethereum',kind:'counterexample',evidenceKind:'research-note',slug:'rust-repro-gate'});
 const submissionText=json(submission);
 const claim={
  version:4,domain:'https://muncleuscles.github.io',chainId:61999,problem:'verified-ethereum',
  repository:policy.repository,pr:12,head:commit('b'),base:commit('c'),branch:'research',
  contract:problem.deployment.contract,policy:loaded.policyHash,
  submission_path:'research/submissions/rust-repro-gate.json',
  submission_hash:sha256(Buffer.from(submissionText)),
  wallet,nonce:'1'.repeat(32),expires:Date.parse('2027-01-01T00:00:00Z'),protocol_commit:commit('a'),
 };
 const claimDigest=digest(claim);
 const createdAt='2026-12-17T12:00:00Z';
 async function makeAttestation(noteText){
  const evidence={
   ...noteResult(problem,claim,noteText),
   claim_digest:claimDigest,worker_commit:claim.protocol_commit,wallet,pr:12,chainId:61999,
   contract:problem.deployment.contract,branch:'research',submission_path:claim.submission_path,
   submission_hash:claim.submission_hash,submission_text:submissionText,github_author_id:42,
   github_account_created_at:Math.floor(Date.parse('2020-01-01T00:00:00Z')/1000),
   github_account_type:'User',comment_id:77,comment_created_at:createdAt,submission,
   proof:noteText,evidence_kind:'research-note',artifact_path:submission.evidence.artifact_path,
  };
  const signature=await verifier.signMessage({message:ATTESTATION_DOMAIN+canonical(evidence)});
  return {evidence,claimDigest,verifier:verifier.address,signature};
 }
 const vagueAtt=await makeAttestation('# Bug report\n\nNo crate path or rust test here.\n');
 await assert.rejects(
  verifyOpenAttestation(vagueAtt,{problem,claim,authorId:42,commentId:77,createdAt}),
  /crates\/\.\.\.\/\*\.rs path and a fenced rust #\[test\] reproducer/,
 );
 const validAtt=await makeAttestation('# Bug report\n\nSee `crates/vm/src/lib.rs`:\n\n```rust\n#[test]\nfn repro() { assert_ne!(1, 2); }\n```\n');
 const verified=await verifyOpenAttestation(validAtt,{problem,claim,authorId:42,commentId:77,createdAt});
 assert.equal(verified.submission.evidence.kind,'research-note');
});
