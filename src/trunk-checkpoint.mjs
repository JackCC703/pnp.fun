// Wave 3 (Policy v8) deterministic .olean Trunk Checkpointing Engine.
// Compiles finalized credited ledger bundles (pr-*) into prebuilt PnpTrunk Lake
// modules and a Merkle-committed trunk-checkpoint.v1.json manifest, resetting
// downstream export depth and stage MiB to 0 while preserving upstream author
// metadata for cross-epoch 20% impact reserve routing.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const stableJSON = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
      : v,
  );
export const sha256 = (value) =>
  createHash('sha256')
    .update(typeof value === 'string' || value instanceof Uint8Array ? value : stableJSON(value))
    .digest('hex');
export const isHash = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);

export const TRUNK_SCHEMA = 'trunk-checkpoint.v1';

export const POLICY_V8_BASELINE = Object.freeze({
  policyVersion: 8,
  toolchain: 'lean4:4.36.0',
  leanCommit: '611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9',
  mathlibCommit: 'fc4f59e577feb1a4956671bc04ac18aaaf8cd842',
  ethlibCommit: '102cfcdca98a8fd0979a0ca5d354147007f1ec96',
  maxDirect: 8,
  maxImported: 16,
  maxDepth: 12,
  maxClosureBytes: 524288,
  maxExportBytes: 384 * 1024 * 1024,
  maxTotalExportBytes: 1536 * 1024 * 1024,
  trunkDepthCost: 0,
  trunkExportCost: 0,
  genvmRecordByteCeiling: 44000,
});

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const V8_LIB_RE = /^(?:Mathlib|EthLib|VCVio|QuantumFoundations|PolyFun|CompPoly|FastFields|Statement|Common|LeanXmss|XmssSecurity|Sphincs|FORS|LeanDa|PqDas|LeanVM|OptimalOTS|RiscvZkvm)(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const TRUNK_MOD_RE = /^PnpTrunk\.Epoch_([1-9][0-9]*)\.B_([a-f0-9]{64})$/;
const DECL_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/;

function need(ok, message) {
  if (!ok) {
    throw new Error(`Trunk checkpoint: ${message}`);
  }
}

function isWallet(value) {
  return typeof value === 'string' && /^0x[a-fA-F0-9]{40}$/.test(value) && !/^0x0{40}$/i.test(value);
}

/** Return the deterministic Lake module name for a compacted bundle. */
export function trunkModuleName(epoch, bundleHash) {
  need(Number.isSafeInteger(epoch) && epoch >= 1, 'positive integer epoch required');
  need(isHash(bundleHash), '64-hex bundleHash required');
  return `PnpTrunk.Epoch_${epoch}.B_${bundleHash}`;
}

/** Return the relative Lake source file path for a compacted bundle. */
export function trunkFilePath(epoch, bundleHash) {
  need(Number.isSafeInteger(epoch) && epoch >= 1, 'positive integer epoch required');
  need(isHash(bundleHash), '64-hex bundleHash required');
  return `PnpTrunk/Epoch_${epoch}/B_${bundleHash}.lean`;
}

/** Parse a PnpTrunk.Epoch_<N>.B_<hash> module identifier. */
export function parseTrunkModuleName(moduleName) {
  const match = typeof moduleName === 'string' ? moduleName.match(TRUNK_MOD_RE) : null;
  need(match !== null, `invalid trunk module name: ${moduleName}`);
  return {epoch: Number(match[1]), bundleHash: match[2]};
}

/** Compute a deterministic SHA-256 binary Merkle root over hex leaf hashes. */
export function computeMerkleRoot(leafHashes) {
  need(Array.isArray(leafHashes), 'leafHashes array required');
  if (leafHashes.length === 0) {
    return sha256('trunk-merkle:empty');
  }
  let level = leafHashes.map((h) => {
    need(isHash(h), '64-hex leaf hash required');
    return sha256(`trunk-merkle:leaf:${h}`);
  });
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : left;
      next.push(sha256(`trunk-merkle:node:${left}:${right}`));
    }
    level = next;
  }
  return level[0];
}

function renderV1Source(bundle) {
  const defs = (bundle.definitions || [])
    .map((d) => `def ${d.name} : (\n  ${d.type}\n) := (\n  ${d.value}\n)`)
    .join('\n');
  const thm = `theorem result : (\n  ${bundle.statement}\n) := (\n  ${bundle.proof}\n)`;
  return `${defs ? `${defs}\n` : ''}${thm}`;
}

function normalizeBundleEntry(rawEntry) {
  need(rawEntry && typeof rawEntry === 'object', 'bundle entry object required');
  const id = rawEntry.id;
  need(typeof id === 'string' && ID_RE.test(id), `invalid contribution id: ${id}`);

  let bundleObj = rawEntry.bundle;
  if (typeof bundleObj === 'string' || rawEntry.rawBytes instanceof Uint8Array) {
    const bytes = rawEntry.rawBytes ?? Buffer.from(bundleObj, 'utf8');
    const computedHash = sha256(bytes);
    if (rawEntry.bundle_hash !== undefined) {
      need(rawEntry.bundle_hash === computedHash, `bundle_hash mismatch for ${id}`);
    }
    bundleObj = JSON.parse(Buffer.from(bytes).toString('utf8'));
    rawEntry = {...rawEntry, bundle_hash: computedHash, bundle: bundleObj};
  }
  need(bundleObj && typeof bundleObj === 'object', `missing parsed bundle for ${id}`);

  const bundleHash = rawEntry.bundle_hash ?? sha256(stableJSON(bundleObj));
  need(isHash(bundleHash), `invalid bundle_hash for ${id}`);
  const artifactHash = rawEntry.artifact_hash ?? bundleHash;
  need(isHash(artifactHash), `invalid artifact_hash for ${id}`);
  const statementHash = rawEntry.statement_hash ?? sha256(`statement:${id}:${bundleHash}`);
  need(isHash(statementHash), `invalid statement_hash for ${id}`);

  need(isWallet(rawEntry.wallet), `valid contributor wallet required for ${id}`);
  const ghId = rawEntry.github_author_id;
  need(Number.isSafeInteger(ghId) && ghId >= 1, `positive github_author_id required for ${id}`);

  const version = bundleObj.version ?? 2;
  need(version === 1 || version === 2, `unsupported bundle version ${version} for ${id}`);

  const imports = Array.isArray(bundleObj.imports) ? bundleObj.imports : [];
  const trunkImports = Array.isArray(bundleObj.trunk_imports) ? bundleObj.trunk_imports : [];
  for (const imp of imports) {
    need(
      typeof imp === 'string' && (V8_LIB_RE.test(imp) || TRUNK_MOD_RE.test(imp)),
      `invalid import '${imp}' in ${id}`,
    );
  }
  for (const imp of trunkImports) {
    need(typeof imp === 'string' && TRUNK_MOD_RE.test(imp), `invalid trunk import '${imp}' in ${id}`);
  }

  let relTheorem = 'result';
  let sourceBody = '';
  if (version === 2) {
    need(typeof bundleObj.source === 'string' && bundleObj.source.trim().length > 0, `nonempty source required for ${id}`);
    need(
      typeof bundleObj.theorem === 'string' && DECL_RE.test(bundleObj.theorem) && !bundleObj.theorem.startsWith('B_'),
      `relative theorem name required for ${id}`,
    );
    relTheorem = bundleObj.theorem;
    sourceBody = bundleObj.source.trimEnd();
  } else {
    sourceBody = renderV1Source(bundleObj);
  }

  const dependencies = Array.isArray(bundleObj.dependencies) ? bundleObj.dependencies : [];
  for (const dep of dependencies) {
    need(
      dep && typeof dep === 'object' && typeof dep.id === 'string' && ID_RE.test(dep.id) && isHash(dep.bundle_hash),
      `invalid dependency pin in ${id}`,
    );
  }

  const claim = typeof rawEntry.claim === 'string' ? rawEntry.claim.slice(0, 400) : '';

  return {
    id,
    bundleHash,
    artifactHash,
    statementHash,
    wallet: rawEntry.wallet,
    githubAuthorId: ghId,
    claim,
    imports,
    trunkImports,
    dependencies,
    relTheorem,
    sourceBody,
  };
}

function indexPriorCheckpoints(priorCheckpoints) {
  const index = new Map();
  for (const cp of priorCheckpoints) {
    if (!cp) continue;
    verifyTrunkCheckpointManifest(cp);
    for (const id of cp.includedIds) {
      const mod = cp.moduleMap[id];
      index.set(id, mod);
    }
  }
  return index;
}

/**
 * Compile an ordered list of finalized credited ledger bundles (`pr-*`) into a
 * deterministic `PnpTrunk` Lake module layout and `trunk-checkpoint.v1.json` manifest.
 */
export function buildTrunkCheckpoint({
  epoch,
  bundles,
  parentCheckpoint = null,
  priorCheckpoints = [],
  outDir = null,
  writeFiles = false,
  policyVersion = 8,
} = {}) {
  need(Number.isSafeInteger(epoch) && epoch >= 1, 'epoch >= 1 required');
  need(Array.isArray(bundles) && bundles.length > 0, 'at least one finalized bundle required');
  need(policyVersion === 7 || policyVersion === 8, 'Policy v7 or v8 required for trunk checkpointing');

  if (parentCheckpoint !== null) {
    verifyTrunkCheckpointManifest(parentCheckpoint);
    need(parentCheckpoint.epoch === epoch - 1, `parentCheckpoint epoch must be ${epoch - 1}`);
  }
  const allPriors = parentCheckpoint ? [...priorCheckpoints, parentCheckpoint] : [...priorCheckpoints];
  const priorById = indexPriorCheckpoints(allPriors);

  const seenIds = new Set();
  const seenHashes = new Set();
  const currentById = new Map();
  const includedIds = [];
  const moduleMap = {};
  const upstreamAuthors = {};
  const leafHashes = [];
  const files = {};

  for (const rawEntry of bundles) {
    const entry = normalizeBundleEntry(rawEntry);
    need(!seenIds.has(entry.id), `duplicate contribution id in epoch: ${entry.id}`);
    need(!seenHashes.has(entry.bundleHash), `duplicate bundleHash in epoch: ${entry.bundleHash}`);
    need(!priorById.has(entry.id), `contribution ${entry.id} already compacted in earlier epoch`);
    seenIds.add(entry.id);
    seenHashes.add(entry.bundleHash);

    const resolvedDeps = [];
    const depModules = new Set();
    for (const dep of entry.dependencies) {
      const prior = priorById.get(dep.id) ?? currentById.get(dep.id);
      need(prior !== undefined, `dependency ${dep.id} for ${entry.id} not yet finalized/compacted`);
      need(prior.bundleHash === dep.bundle_hash, `dependency ${dep.id} bundleHash mismatch`);
      depModules.add(prior.module);
      resolvedDeps.push({id: dep.id, bundleHash: dep.bundle_hash, module: prior.module, epoch: prior.epoch});
    }

    const libImports = [];
    const explicitTrunkImports = new Set(entry.trunkImports);
    for (const imp of entry.imports) {
      if (TRUNK_MOD_RE.test(imp)) {
        explicitTrunkImports.add(imp);
      } else {
        libImports.push(imp);
      }
    }
    for (const tMod of explicitTrunkImports) {
      const parsed = parseTrunkModuleName(tMod);
      need(parsed.epoch <= epoch, `forward epoch import ${tMod} forbidden`);
      depModules.add(tMod);
    }

    const allImports = [...new Set([...libImports, ...depModules])].sort();
    const modName = trunkModuleName(epoch, entry.bundleHash);
    const filePath = trunkFilePath(epoch, entry.bundleHash);
    const fullTheorem = `B_${entry.bundleHash}.${entry.relTheorem}`;

    const headerLines = [
      `-- Auto-generated by W3-D PnpTrunk Checkpointing Engine (Policy v${policyVersion})`,
      `-- Contribution: ${entry.id} | Epoch: ${epoch} | Bundle: ${entry.bundleHash}`,
      ...allImports.map((m) => `import ${m}`),
      '',
      `namespace B_${entry.bundleHash}`,
      entry.sourceBody,
      `end B_${entry.bundleHash}`,
      '',
    ];
    const leanText = headerLines.join('\n');
    const sourceHash = sha256(leanText);
    files[filePath] = leanText;

    const modRecord = {
      id: entry.id,
      epoch,
      module: modName,
      filePath,
      bundleHash: entry.bundleHash,
      artifactHash: entry.artifactHash,
      statementHash: entry.statementHash,
      theorem: fullTheorem,
      sourceHash,
      dependencies: resolvedDeps,
      trunkImports: [...depModules].sort(),
    };
    const authorRecord = {
      id: entry.id,
      epoch,
      wallet: entry.wallet,
      github_author_id: entry.githubAuthorId,
      artifact_hash: entry.artifactHash,
      bundle_hash: entry.bundleHash,
      statement_hash: entry.statementHash,
      claim: entry.claim,
    };

    const leafDigest = sha256(
      stableJSON({
        id: entry.id,
        epoch,
        bundleHash: entry.bundleHash,
        artifactHash: entry.artifactHash,
        statementHash: entry.statementHash,
        module: modName,
        theorem: fullTheorem,
        wallet: entry.wallet.toLowerCase(),
        github_author_id: entry.githubAuthorId,
      }),
    );

    includedIds.push(entry.id);
    moduleMap[entry.id] = modRecord;
    upstreamAuthors[entry.id] = authorRecord;
    leafHashes.push(leafDigest);
    currentById.set(entry.id, modRecord);
  }

  const epochBarrelPath = `PnpTrunk/Epoch_${epoch}.lean`;
  const epochBarrelContent = [
    `-- Auto-generated PnpTrunk Epoch ${epoch} aggregate module`,
    ...includedIds.map((id) => `import ${moduleMap[id].module}`),
    '',
  ].join('\n');
  files[epochBarrelPath] = epochBarrelContent;

  const merkleRoot = computeMerkleRoot(leafHashes);
  const manifestBody = {
    schema: TRUNK_SCHEMA,
    epoch,
    policyVersion,
    toolchain: POLICY_V8_BASELINE.toolchain,
    ethlibCommit: POLICY_V8_BASELINE.ethlibCommit,
    parentEpoch: parentCheckpoint ? parentCheckpoint.epoch : null,
    parentMerkleRoot: parentCheckpoint ? parentCheckpoint.merkleRoot : null,
    includedIds,
    moduleMap,
    upstreamAuthors,
    leafHashes,
    merkleRoot,
  };
  const manifestHash = sha256(stableJSON(manifestBody));
  const manifest = {...manifestBody, manifestHash};

  const manifestFileName = `trunk-checkpoint.v1.json`;
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  files[manifestFileName] = manifestText;

  if (writeFiles) {
    need(typeof outDir === 'string' && outDir.length > 0, 'outDir required when writeFiles=true');
    const resolvedOut = path.resolve(outDir);
    for (const [relPath, content] of Object.entries(files)) {
      const target = path.join(resolvedOut, relPath);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, content, 'utf8');
    }
  }

  return {manifest, files, merkleRoot, manifestHash};
}

/** Verify structural, Merkle root, and manifest hash integrity of a trunk-checkpoint.v1.json manifest. */
export function verifyTrunkCheckpointManifest(manifest) {
  need(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'manifest object required');
  need(manifest.schema === TRUNK_SCHEMA, `expected schema ${TRUNK_SCHEMA}`);
  need(Number.isSafeInteger(manifest.epoch) && manifest.epoch >= 1, 'positive integer epoch required');
  need(Array.isArray(manifest.includedIds) && manifest.includedIds.length > 0, 'nonempty includedIds required');
  need(new Set(manifest.includedIds).size === manifest.includedIds.length, 'duplicate includedIds forbidden');
  need(Array.isArray(manifest.leafHashes) && manifest.leafHashes.length === manifest.includedIds.length, 'leafHashes length mismatch');

  const recomputedLeaves = [];
  for (const id of manifest.includedIds) {
    const mod = manifest.moduleMap?.[id];
    const auth = manifest.upstreamAuthors?.[id];
    need(mod && typeof mod === 'object', `missing moduleMap entry for ${id}`);
    need(auth && typeof auth === 'object', `missing upstreamAuthors entry for ${id}`);
    need(mod.module === trunkModuleName(manifest.epoch, mod.bundleHash), `module name mismatch for ${id}`);
    need(mod.filePath === trunkFilePath(manifest.epoch, mod.bundleHash), `filePath mismatch for ${id}`);
    need(auth.artifact_hash === mod.artifactHash && auth.bundle_hash === mod.bundleHash, `author/module hash mismatch for ${id}`);
    need(isWallet(auth.wallet) && Number.isSafeInteger(auth.github_author_id) && auth.github_author_id >= 1, `valid author identity required for ${id}`);
    recomputedLeaves.push(
      sha256(
        stableJSON({
          id,
          epoch: manifest.epoch,
          bundleHash: mod.bundleHash,
          artifactHash: mod.artifactHash,
          statementHash: mod.statementHash,
          module: mod.module,
          theorem: mod.theorem,
          wallet: auth.wallet.toLowerCase(),
          github_author_id: auth.github_author_id,
        }),
      ),
    );
  }
  need(stableJSON(recomputedLeaves) === stableJSON(manifest.leafHashes), 'leafHashes commitment mismatch');
  need(computeMerkleRoot(manifest.leafHashes) === manifest.merkleRoot, 'merkleRoot commitment mismatch');

  const {manifestHash, ...body} = manifest;
  need(isHash(manifestHash) && sha256(stableJSON(body)) === manifestHash, 'manifestHash commitment mismatch');
  return true;
}

/**
 * Produce a bounded (< 44,000 UTF-8 bytes) contract payload for
 * `ResearchV5.register_trunk_checkpoint(manifest_json)`.
 */
export function toContractCheckpointPayload(manifest, {ids = null} = {}) {
  verifyTrunkCheckpointManifest(manifest);
  const selectedIds = ids ?? manifest.includedIds;
  const entries = selectedIds.map((id) => {
    const mod = manifest.moduleMap[id];
    const auth = manifest.upstreamAuthors[id];
    need(mod && auth, `unknown trunk entry ${id}`);
    return {
      id,
      artifact_hash: auth.artifact_hash,
      bundle_hash: auth.bundle_hash,
      statement_hash: auth.statement_hash,
      wallet: auth.wallet,
      github_author_id: auth.github_author_id,
      ...(auth.claim ? {claim: auth.claim} : {}),
    };
  });
  const payload = {
    epoch: manifest.epoch,
    merkle_root: manifest.merkleRoot,
    manifest_hash: manifest.manifestHash,
    entries,
  };
  const json = JSON.stringify(payload);
  need(
    Buffer.byteLength(json, 'utf8') < POLICY_V8_BASELINE.genvmRecordByteCeiling,
    `contract checkpoint payload exceeds ${POLICY_V8_BASELINE.genvmRecordByteCeiling} UTF-8 bytes`,
  );
  return {payload, json};
}
