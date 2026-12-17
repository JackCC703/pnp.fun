"""Policy v8 .olean Trunk Checkpointing validator and proof-term dependency scanner.

Under Policy v8, finalized credited ledger bundles are precompiled into `PnpTrunk`
Lake `.olean` modules inside the verifier image (`PnpTrunk.Epoch_<N>.B_<hash>`).
Precompiled trunk imports reset downstream dependency depth and cumulative stage
export bytes to 0 while preserving exact proof-body attribution via
`verified_trunk_dependencies`.
"""
import re
from pathlib import Path
from open_check import (
    MAX_BUNDLE, HASH, ID, bounded_file, namespace, declarations,
    parse_bundle as legacy_bundle, validate_bundle_expressions,
)
from problem_check import require, sha, stable_json, parse_policy
from full_lean.bundle import ALLOWED_AXIOMS, TOOLCHAIN, MATHLIB_COMMIT
from full_lean.export import (
    Export, V7_MAX_EXPORT, V7_MAX_NODES, audit, semantics, proof_references, qualified, display_name,
)
from full_lean.legacy_adapters import compilation_bundle

TRUNK_SCHEMA = 'trunk-checkpoint.v1'
ETHLIB_COMMIT = '102cfcdca98a8fd0979a0ca5d354147007f1ec96'
V8_PREFIXES = (
    'Mathlib', 'EthLib', 'VCVio', 'QuantumFoundations', 'PolyFun',
    'CompPoly', 'FastFields', 'Statement', 'Common', 'LeanXmss', 'XmssSecurity',
    'Sphincs', 'FORS', 'LeanDa', 'PqDas', 'LeanVM', 'OptimalOTS', 'RiscvZkvm',
)
V8_LIB_MODULE = re.compile(r'(?:' + '|'.join(V8_PREFIXES) + r')(?:\.[A-Za-z][A-Za-z0-9_]*)+')
TRUNK_MODULE = re.compile(r'PnpTrunk\.Epoch_([1-9][0-9]*)\.B_([a-f0-9]{64})')
DECL = re.compile(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*')

V8_LIMITS = {
    'policy_version': 8,
    'max_imports': 16,
    'max_trunk_imports': 64,
    'max_closure_imports': 64,
    'max_direct': 8,
    'max_imported': 16,
    'max_depth': 12,
    'max_bundle': 262144,
    'max_source': 250000,
    'max_closure': 2097152,
    'max_export': V7_MAX_EXPORT,
    'max_total_export': 1536 * 1024 * 1024,
    'max_nodes': V7_MAX_NODES,
    'trunk_depth_cost': 0,
    'trunk_export_cost': 0,
}


def compute_merkle_root(leaf_hashes):
    """Compute the deterministic SHA-256 binary Merkle root matching src/trunk-checkpoint.mjs."""
    require(isinstance(leaf_hashes, list), 'Leaf hash list required')
    if not leaf_hashes:
        return sha(b'trunk-merkle:empty')
    level = []
    for h in leaf_hashes:
        require(isinstance(h, str) and HASH.fullmatch(h), '64-hex leaf hash required')
        level.append(sha(('trunk-merkle:leaf:' + h).encode('utf-8')))
    while len(level) > 1:
        nxt = []
        for i in range(0, len(level), 2):
            left = level[i]
            right = level[i + 1] if i + 1 < len(level) else left
            nxt.append(sha(('trunk-merkle:node:' + left + ':' + right).encode('utf-8')))
        level = nxt
    return level[0]


def parse_trunk_module(module_name):
    """Parse `PnpTrunk.Epoch_<N>.B_<64-hex-hash>` into `(epoch, bundle_hash)`."""
    m = TRUNK_MODULE.fullmatch(module_name) if isinstance(module_name, str) else None
    require(m is not None, f'Invalid trunk import module: {module_name}')
    return int(m.group(1)), m.group(2)


def validate_trunk_manifest(manifest):
    """Validate structural integrity, leaf commitments, Merkle root, and manifest hash."""
    require(isinstance(manifest, dict) and manifest.get('schema') == TRUNK_SCHEMA,
            f'Expected {TRUNK_SCHEMA} manifest')
    epoch = manifest.get('epoch')
    require(type(epoch) is int and epoch >= 1, 'Positive integer trunk epoch required')
    included = manifest.get('includedIds')
    require(isinstance(included, list) and len(included) > 0 and len(set(included)) == len(included),
            'Nonempty unique includedIds required')
    leaf_hashes = manifest.get('leafHashes')
    require(isinstance(leaf_hashes, list) and len(leaf_hashes) == len(included),
            'leafHashes length mismatch')
    module_map = manifest.get('moduleMap')
    authors = manifest.get('upstreamAuthors')
    require(isinstance(module_map, dict) and isinstance(authors, dict), 'moduleMap and upstreamAuthors required')

    recomputed = []
    for cid in included:
        require(isinstance(cid, str) and ID.fullmatch(cid), f'Invalid contribution id in manifest: {cid}')
        mod = module_map.get(cid)
        auth = authors.get(cid)
        require(isinstance(mod, dict) and isinstance(auth, dict), f'Missing moduleMap/author entry for {cid}')
        bhash = mod.get('bundleHash')
        require(isinstance(bhash, str) and HASH.fullmatch(bhash), f'Invalid bundleHash for {cid}')
        expected_mod = f'PnpTrunk.Epoch_{epoch}.B_{bhash}'
        require(mod.get('module') == expected_mod, f'Module name mismatch for {cid}')
        require(auth.get('artifact_hash') == mod.get('artifactHash') and auth.get('bundle_hash') == bhash,
                f'Author/module hash mismatch for {cid}')
        gh_id = auth.get('github_author_id')
        require(type(gh_id) is int and gh_id >= 1, f'Positive github_author_id required for {cid}')
        require(isinstance(auth.get('wallet'), str) and auth['wallet'].startswith('0x'),
                f'Wallet required for {cid}')
        leaf = sha(stable_json({
            'id': cid,
            'epoch': epoch,
            'bundleHash': bhash,
            'artifactHash': mod['artifactHash'],
            'statementHash': mod['statementHash'],
            'module': expected_mod,
            'theorem': mod['theorem'],
            'wallet': auth['wallet'].lower(),
            'github_author_id': gh_id,
        }).encode('utf-8'))
        recomputed.append(leaf)

    require(recomputed == leaf_hashes, 'Trunk leafHashes commitment mismatch')
    require(compute_merkle_root(leaf_hashes) == manifest.get('merkleRoot'), 'Trunk merkleRoot mismatch')

    body = {k: v for k, v in manifest.items() if k != 'manifestHash'}
    require(isinstance(manifest.get('manifestHash'), str)
            and sha(stable_json(body).encode('utf-8')) == manifest['manifestHash'],
            'Trunk manifestHash mismatch')
    return manifest


def index_trunk_manifests(trunk_manifests):
    """Build lookup indices `{module_name -> resolved_entry}` from validated trunk manifests."""
    by_module = {}
    by_hash = {}
    by_id = {}
    for manifest in (trunk_manifests or []):
        validate_trunk_manifest(manifest)
        epoch = manifest['epoch']
        for cid in manifest['includedIds']:
            mod = manifest['moduleMap'][cid]
            auth = manifest['upstreamAuthors'][cid]
            entry = {
                'id': cid,
                'epoch': epoch,
                'module': mod['module'],
                'bundleHash': mod['bundleHash'],
                'artifactHash': mod['artifactHash'],
                'statementHash': mod['statementHash'],
                'theorem': mod['theorem'],
                'wallet': auth['wallet'],
                'github_author_id': auth['github_author_id'],
                'merkleRoot': manifest['merkleRoot'],
            }
            require(mod['module'] not in by_module, f'Duplicate trunk module across manifests: {mod["module"]}')
            by_module[mod['module']] = entry
            by_hash[mod['bundleHash']] = entry
            by_id[cid] = entry
    return by_module, by_hash, by_id


def validate_trunk_imports(trunk_imports, trunk_manifests=None):
    """Validate `PnpTrunk.Epoch_<N>.B_<hash>` imports against limits and optional manifests."""
    require(isinstance(trunk_imports, list), 'trunk_imports list required')
    require(len(trunk_imports) <= V8_LIMITS['max_trunk_imports'], 'Too many trunk imports')
    require(len(trunk_imports) == len(set(trunk_imports)), 'Duplicate trunk import')

    by_module, _, _ = index_trunk_manifests(trunk_manifests) if trunk_manifests is not None else ({}, {}, {})
    resolved = []
    for mod_name in trunk_imports:
        epoch, bhash = parse_trunk_module(mod_name)
        if trunk_manifests is not None:
            require(mod_name in by_module, f'Unknown trunk import not in verified manifests: {mod_name}')
            resolved.append(by_module[mod_name])
        else:
            resolved.append({
                'id': None,
                'epoch': epoch,
                'module': mod_name,
                'bundleHash': bhash,
                'artifactHash': bhash,
                'theorem': None,
            })
    return resolved


def parse_v8_bundle(raw, trunk_manifests=None):
    """Parse a Policy v8 bundle supporting `trunk_imports` alongside v2/v1 fields."""
    require(len(raw) <= V8_LIMITS['max_bundle'], f"Bundle exceeds {V8_LIMITS['max_bundle']} UTF-8 bytes")
    bundle = parse_policy(raw, maximum=V8_LIMITS['max_bundle'])
    if bundle.get('version') == 1:
        parsed = legacy_bundle(raw)
        return {**parsed, 'lib_imports': [], 'trunk_imports': [], 'trunk_resolved': []}

    base_keys = {'version', 'imports', 'source', 'theorem', 'dependencies'}
    require(type(bundle.get('version')) is int and bundle['version'] == 2
            and set(bundle) in (base_keys, base_keys | {'trunk_imports'}),
            'Exact version-two Policy v8 bundle required')

    raw_imports = bundle['imports']
    require(isinstance(raw_imports, list) and len(raw_imports) == len(set(raw_imports)),
            'Unique imports list required')

    lib_imports = []
    inline_trunk = []
    for imp in raw_imports:
        require(isinstance(imp, str) and len(imp) <= 160, 'Bounded import module name required')
        if TRUNK_MODULE.fullmatch(imp):
            inline_trunk.append(imp)
        else:
            require(V8_LIB_MODULE.fullmatch(imp), f'Unsupported Policy v8 import: {imp}')
            lib_imports.append(imp)

    require(len(lib_imports) <= V8_LIMITS['max_imports'], 'At most sixteen pinned library imports')

    explicit_trunk = bundle.get('trunk_imports', [])
    require(isinstance(explicit_trunk, list) and len(explicit_trunk) == len(set(explicit_trunk)),
            'Unique trunk_imports list required')
    overlap = set(inline_trunk) & set(explicit_trunk)
    require(not overlap, 'Duplicate trunk import across imports and trunk_imports')
    all_trunk = explicit_trunk + inline_trunk
    trunk_resolved = validate_trunk_imports(all_trunk, trunk_manifests=trunk_manifests)

    require(isinstance(bundle['source'], str) and bundle['source'].strip()
            and len(bundle['source'].encode('utf-8')) <= V8_LIMITS['max_source']
            and not re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', bundle['source']),
            'Nonempty UTF-8 Lean source required')
    require(isinstance(bundle['theorem'], str) and len(bundle['theorem']) <= 160
            and DECL.fullmatch(bundle['theorem']) and not bundle['theorem'].startswith('B_'),
            'Relative theorem name required')
    require(isinstance(bundle['dependencies'], list) and len(bundle['dependencies']) <= V8_LIMITS['max_direct'],
            'At most eight direct dependencies')
    ids, hashes = set(), set()
    for pin in bundle['dependencies']:
        require(isinstance(pin, dict) and set(pin) == {'id', 'bundle_hash'}
                and isinstance(pin['id'], str) and len(pin['id']) <= 100 and ID.fullmatch(pin['id'])
                and isinstance(pin['bundle_hash'], str) and HASH.fullmatch(pin['bundle_hash']),
                'Exact dependency ID and bundle hash required')
        require(pin['id'] not in ids and pin['bundle_hash'] not in hashes, 'Repeated dependency')
        ids.add(pin['id'])
        hashes.add(pin['bundle_hash'])

    return {
        **bundle,
        'lib_imports': lib_imports,
        'trunk_imports': all_trunk,
        'trunk_resolved': trunk_resolved,
    }


def load_v8_closure(raw, manifest_raw, trunk_manifests=None, raw_stage_export_bytes=None):
    """Load a Policy v8 submission closure where precompiled trunk imports reset depth & export to 0.

    Returns `(root, artifacts, order, trunk_entries, metrics)`.
    """
    root_bundle = parse_v8_bundle(raw, trunk_manifests=trunk_manifests)
    root = {'bytes': raw, 'bundle_hash': sha(raw), 'bundle': root_bundle}
    manifest = parse_policy(manifest_raw)
    require(set(manifest) == {'version', 'artifacts'} and type(manifest['version']) is int
            and manifest['version'] == 1 and isinstance(manifest['artifacts'], list)
            and len(manifest['artifacts']) <= V8_LIMITS['max_imported'],
            'Bounded trusted manifest required')

    artifacts, hashes = {}, set()
    for item in manifest['artifacts']:
        require(isinstance(item, dict) and set(item) == {'id', 'bundle_hash', 'artifact_hash', 'path'}
                and isinstance(item['id'], str) and ID.fullmatch(item['id'])
                and isinstance(item['bundle_hash'], str) and HASH.fullmatch(item['bundle_hash'])
                and item['artifact_hash'] == item['bundle_hash']
                and isinstance(item['path'], str) and len(item['path']) <= 2048,
                'Exact accepted artifact metadata required')
        require(item['id'] not in artifacts and item['bundle_hash'] not in hashes
                and item['bundle_hash'] != root['bundle_hash'], 'Duplicate or self dependency')
        data = bounded_file(item['path'], V8_LIMITS['max_bundle'])
        require(sha(data) == item['bundle_hash'], 'Accepted dependency bytes changed')
        artifacts[item['id']] = {
            **item,
            'bytes': data,
            'bundle': parse_v8_bundle(data, trunk_manifests=trunk_manifests),
        }
        hashes.add(item['bundle_hash'])

    raw_closure_bytes = len(raw) + sum(len(a['bytes']) for a in artifacts.values())
    require(raw_closure_bytes <= V8_LIMITS['max_closure'], 'Dependency closure exceeds byte bound')

    visiting, visited, order, heights = set(), set(), [], {}

    def visit(item, depth):
        require(depth <= V8_LIMITS['max_depth'], 'Dependency depth bound')
        for pin in sorted(item['bundle']['dependencies'], key=lambda p: p['id']):
            key = pin['id']
            require(key in artifacts and artifacts[key]['bundle_hash'] == pin['bundle_hash'],
                    'Missing or mismatched accepted dependency')
            require(key not in visiting, 'Circular dependency')
            if key not in visited:
                visiting.add(key)
                visit(artifacts[key], depth + 1)
                visiting.remove(key)
                visited.add(key)
                order.append(key)
                heights[key] = 1 + max(
                    [heights[p['id']] for p in artifacts[key]['bundle']['dependencies']],
                    default=0,
                )
        if item['bundle']['version'] == 1:
            require(all(artifacts[p['id']]['bundle']['version'] == 1 for p in item['bundle']['dependencies']),
                    'Legacy bundle cannot import modern source')
            validate_bundle_expressions(item['bundle'], artifacts)

    visit(root, 0)
    require(visited == set(artifacts), 'Extraneous accepted dependency')
    effective_depth = max([heights[p['id']] for p in root['bundle']['dependencies']], default=0)
    require(effective_depth <= V8_LIMITS['max_depth'], 'Dependency longest path bound')

    # Collect unique trunk imports across root and raw artifacts (trunk imports reset depth & export to 0).
    trunk_map = {}
    for item in [artifacts[k] for k in order] + [root]:
        for t in item['bundle']['trunk_resolved']:
            require(t['bundleHash'] not in hashes and t['bundleHash'] != root['bundle_hash'],
                    'Dependency cannot appear as both raw artifact and precompiled trunk import')
            trunk_map[t['module']] = t
    trunk_entries = list(trunk_map.values())

    # Validate cumulative stage export budget: trunk imports contribute 0 stage export bytes.
    stage_export_bytes = 0
    if raw_stage_export_bytes is not None:
        for size in raw_stage_export_bytes:
            require(type(size) is int and 0 <= size <= V8_LIMITS['max_export'],
                    'Stage export exceeds single-stage bound')
            stage_export_bytes += size
        require(stage_export_bytes <= V8_LIMITS['max_total_export'],
                'Cumulative stage export exceeds 1536 MiB bound')

    metrics = {
        'policy_version': 8,
        'effective_depth': effective_depth,
        'raw_closure_bytes': raw_closure_bytes,
        'trunk_import_count': len(trunk_entries),
        'trunk_depth_cost': 0,
        'trunk_export_bytes': 0,
        'cumulative_stage_export_bytes': stage_export_bytes,
        'reset_applied': bool(trunk_entries),
    }
    return root, artifacts, order, trunk_entries, metrics


def assemble_v8(items):
    """Assemble Policy v8 Lean source with sorted library + `PnpTrunk.*` imports."""
    lib_imports = sorted({m for item in items for m in item['bundle'].get('lib_imports', [])})
    require(len(lib_imports) <= V8_LIMITS['max_closure_imports'], 'Closure library import bound')
    trunk_imports = sorted({m for item in items for m in item['bundle'].get('trunk_imports', [])})
    require(len(trunk_imports) <= V8_LIMITS['max_trunk_imports'], 'Closure trunk import bound')

    all_imports = trunk_imports + lib_imports
    source = 'import Init\n' + ''.join('import ' + m + '\n' for m in all_imports)
    for item in items:
        if item['bundle']['version'] == 1:
            compiled, _ = compilation_bundle(item)
            source += '\nset_option autoImplicit false\n' + declarations({**item, 'bundle': compiled})
        else:
            prefix = namespace(item['bundle_hash'])
            source += '\nnamespace ' + prefix + '\n' + item['bundle']['source'] + '\nend ' + prefix + '\n'
    return source.encode('utf-8'), ['Init'] + all_imports


def scan_trunk_proof_references(candidate_env, theorem_name, trunk_entries, trusted=None):
    """Scan a candidate Export proof body for `_root_.B_<hash>.*` trunk constant uses.

    Uses `full_lean.export.proof_references` (bounded beta/zeta/projection reduction)
    to ensure only constants surviving in the actual proof term count as
    `verified_trunk_dependencies`, ignoring dead bindings or unused trunk imports.
    """
    if not trunk_entries:
        return [], {}
    refs = proof_references(candidate_env, theorem_name, trusted=trusted, wanted=None)
    by_prefix = {}
    for entry in trunk_entries:
        bhash = entry['bundleHash']
        by_prefix['B_' + bhash] = entry

    matched_constants = {}
    for const_name in refs:
        if const_name and isinstance(const_name[0], str) and const_name[0] in by_prefix:
            matched_constants.setdefault(const_name[0], []).append(display_name(const_name))

    verified_trunk = []
    seen_ids = set()
    for entry in trunk_entries:
        prefix = 'B_' + entry['bundleHash']
        if prefix in matched_constants:
            dep_id = entry.get('id') or prefix
            if dep_id in seen_ids:
                continue
            seen_ids.add(dep_id)
            verified_trunk.append({
                'id': dep_id,
                'epoch': entry['epoch'],
                'artifact_hash': entry.get('artifactHash') or entry['bundleHash'],
                'proof_body_use': True,
            })
    for prefix in matched_constants:
        matched_constants[prefix].sort()
    return verified_trunk, matched_constants


def audit_v8_candidate(candidate_env, baseline_env, theorem_name, trunk_entries,
                       dependency_exports=(), allowed_axioms=ALLOWED_AXIOMS):
    """Audit a Policy v8 candidate Export against baseline + trunk `.olean` constants.

    Verifies:
    - No candidate tampering with baseline or `PnpTrunk` constants (`B_<trunk_hash>.*`).
    - All reachable declarations use only allowed axioms and safe terms.
    - Scans the reduced proof body for `_root_.B_<hash>.*` occurrences to emit
      `verified_trunk_dependencies`.
    """
    trusted, reachable, axioms = audit(candidate_env, baseline_env, theorem_name,
                                       allowed_axioms, dependency_exports)
    # Enforce namespace confinement for candidate: cannot inject into any trunk B_<hash> namespace
    target_prefix = qualified(theorem_name)[0]
    trunk_prefixes = {'B_' + entry['bundleHash'] for entry in trunk_entries}
    require(target_prefix not in trunk_prefixes, 'Candidate cannot impersonate a trunk namespace')
    for name in candidate_env.constants:
        if name not in trusted and name and name[0] in trunk_prefixes:
            raise ValueError('Candidate injected untrusted declaration into trunk namespace: ' + display_name(name))

    statement, statement_hash, definition_hash, canonical = semantics(candidate_env, theorem_name, trusted)
    verified_trunk, matched_constants = scan_trunk_proof_references(
        candidate_env, theorem_name, trunk_entries, trusted=trusted,
    )
    return {
        'formal_statement': statement,
        'statement_hash': statement_hash,
        'definition_closure_hash': definition_hash,
        'canonical_semantics': canonical,
        'axioms': axioms,
        'reachable_count': len(reachable),
        'verified_trunk_dependencies': verified_trunk,
        'matched_trunk_constants': matched_constants,
    }
