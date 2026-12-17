"""Strict data-only submission and accepted-dependency assembly.

This module never executes Lean. The resulting source is hostile input and must
only be handed to the isolated compiler/exporter stage.
"""
import re
from open_check import (MAX_BUNDLE, MAX_CLOSURE, MAX_DIRECT, MAX_IMPORTED, MAX_DEPTH,
                        HASH, ID, bounded_file, namespace, declarations,
                        parse_bundle as legacy_bundle, validate_bundle_expressions)
from problem_check import require, sha, parse_policy
from full_lean.legacy_adapters import compilation_bundle

MODULE = re.compile(r'Mathlib(?:\.[A-Za-z][A-Za-z0-9_]*)+')
V6_PREFIXES = ('Mathlib',)
V7_PREFIXES = (
    'Mathlib', 'EthLib', 'VCVio', 'ArkLib', 'QuantumFoundations', 'PolyFun',
    'CompPoly', 'FastFields', 'Statement', 'Common', 'LeanXmss', 'XmssSecurity',
    'Sphincs', 'FORS', 'LeanDa', 'PqDas', 'LeanVM', 'OptimalOTS', 'RiscvZkvm',
    'Spec', 'Security', 'Bridge', 'Fast', 'Elf', 'RustcIngest', 'Kraken',
    'PnpTrunk',
)
V7_MODULE = re.compile(r'(?:' + '|'.join(V7_PREFIXES) + r')(?:\.[A-Za-z][A-Za-z0-9_]*)+')
DECL = re.compile(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*')
TOOLCHAIN = 'lean4:4.36.0'
MATHLIB_COMMIT = 'fc4f59e577feb1a4956671bc04ac18aaaf8cd842'
LEGACY_ETHLIB_COMMIT = '212d502f4cdecf59985e427a7c31e5a623be5416'
PRIOR_ETHLIB_COMMIT = '7e6e4b9152463e04e21d1597bcfcd17cd3ca823c'
ETHLIB_COMMIT = '102cfcdca98a8fd0979a0ca5d354147007f1ec96'
VCVIO_COMMIT = 'de1c84d6a948a3f7f6b379d94dd4358904188b34'
QUANTUM_FOUNDATIONS_COMMIT = '5ecbeec205ce3e9e4a5b7cb900c181884856ba19'
POLYFUN_COMMIT = '7f64d8b21a0e52d5f84b1a9477e9e65e44edf429'
COMPPOLY_COMMIT = 'afb9b1363984a70f10e24bd597f6ff40ebc8afbb'
PRIOR_LEANVM_COMMIT = 'b813e6792f81be77b6b6bef8baae539a0426fe48'
LEANVM_COMMIT = 'ae8153db6b1d4e1baa47e4921bbf64352d99e7f0'
LEAN_SPHINCS_COMMIT = 'e03316dff00781c6e11a9ddaba15d3f6b63a87d5'
OPTIMAL_OTS_COMMIT = '8b140a99afa5b3e0bc785ab202c7b0a9c1f7fe7c'
RISCV_ZKVM_COMMIT = 'b878729f3e58629819283635240d021b5f6c21ac'
# Policy v7 pins ethereum/EthLib@pq (102cfcdc), leanEthereum/leanVM@ae8153db
# (sharing identical mathlib/VCVio/PolyFun/CompPoly pins), ethereum/lean-sphincs@e03316df,
# leanEthereum/ots.golf-dev@8b140a99, and Verified-zkEVM/riscv-zkvm@b878729f, while keeping
# PRIOR_V7_LIBRARIES (EthLib@7e6e4b91 + leanVM@b813e679) and LEGACY_V7_LIBRARIES (EthLib@212d502f)
# valid for already-deployed ledgers.
LEGACY_V7_LIBRARIES = [
    {'prefix': 'EthLib', 'repository': 'ethereum/EthLib', 'commit': LEGACY_ETHLIB_COMMIT},
    {'prefix': 'VCVio', 'repository': 'Verified-zkEVM/VCVio', 'commit': VCVIO_COMMIT},
    {'prefix': 'QuantumFoundations', 'repository': 'lean-crypto-foundations/QuantumFoundations', 'commit': QUANTUM_FOUNDATIONS_COMMIT},
    {'prefix': 'PolyFun', 'repository': 'Verified-zkEVM/PolyFun', 'commit': POLYFUN_COMMIT},
]
PRIOR_V7_LIBRARIES = [
    {'prefix': 'EthLib', 'repository': 'ethereum/EthLib', 'commit': PRIOR_ETHLIB_COMMIT},
    {'prefix': 'VCVio', 'repository': 'Verified-zkEVM/VCVio', 'commit': VCVIO_COMMIT},
    {'prefix': 'QuantumFoundations', 'repository': 'lean-crypto-foundations/QuantumFoundations', 'commit': QUANTUM_FOUNDATIONS_COMMIT},
    {'prefix': 'PolyFun', 'repository': 'Verified-zkEVM/PolyFun', 'commit': POLYFUN_COMMIT},
    {'prefix': 'CompPoly', 'repository': 'Verified-zkEVM/CompPoly', 'commit': COMPPOLY_COMMIT},
    {'prefix': 'LeanVM', 'repository': 'leanEthereum/leanVM', 'commit': PRIOR_LEANVM_COMMIT},
    {'prefix': 'OptimalOTS', 'repository': 'leanEthereum/ots.golf-dev', 'commit': OPTIMAL_OTS_COMMIT},
    {'prefix': 'RiscvZkvm', 'repository': 'Verified-zkEVM/riscv-zkvm', 'commit': RISCV_ZKVM_COMMIT},
]
V7_LIBRARIES = [
    {'prefix': 'EthLib', 'repository': 'ethereum/EthLib', 'commit': ETHLIB_COMMIT},
    {'prefix': 'VCVio', 'repository': 'Verified-zkEVM/VCVio', 'commit': VCVIO_COMMIT},
    {'prefix': 'QuantumFoundations', 'repository': 'lean-crypto-foundations/QuantumFoundations', 'commit': QUANTUM_FOUNDATIONS_COMMIT},
    {'prefix': 'PolyFun', 'repository': 'Verified-zkEVM/PolyFun', 'commit': POLYFUN_COMMIT},
    {'prefix': 'CompPoly', 'repository': 'Verified-zkEVM/CompPoly', 'commit': COMPPOLY_COMMIT},
    {'prefix': 'LeanVM', 'repository': 'leanEthereum/leanVM', 'commit': LEANVM_COMMIT},
    {'prefix': 'OptimalOTS', 'repository': 'leanEthereum/ots.golf-dev', 'commit': OPTIMAL_OTS_COMMIT},
    {'prefix': 'RiscvZkvm', 'repository': 'Verified-zkEVM/riscv-zkvm', 'commit': RISCV_ZKVM_COMMIT},
]
LEGACY_V7_MANIFEST_PINS = (
    ('mathlib', MATHLIB_COMMIT),
    ('VCVio', VCVIO_COMMIT),
    ('QuantumFoundations', QUANTUM_FOUNDATIONS_COMMIT),
    ('PolyFun', POLYFUN_COMMIT),
    ('plausible', '054b228ce0ac61d767c6e71ba73a24728f191b72'),
    ('LeanSearchClient', '4fb58e749ef3fc0395fe274f6cab70c2ea85f1c9'),
    ('importGraph', '8370c640afcd1cc3fb1cb9bf1560cc66eafee5e0'),
    ('proofwidgets', '2f0f3520daeac2d9310ff25b7a877a0e5cdaa203'),
    ('aesop', '66ff77cf0c4c898799e4b94d14db55f7a02d0c5a'),
    ('Qq', 'ff055a2fcc835935e0ae607339b455a5f5896b4b'),
    ('batteries', 'b4b25a3886a16daacaf6615c2eea7170a6e8f458'),
    ('cslib', '22b39634cb3dc80d829683ad1f65c5680b722309'),
    ('Cli', '50810f72af7618bee62fe9800dc26e806c188703'),
)
PRIOR_V7_MANIFEST_PINS = LEGACY_V7_MANIFEST_PINS + (
    ('CompPoly', COMPPOLY_COMMIT),
    ('statement', PRIOR_LEANVM_COMMIT),
    ('lean-xmss-security', PRIOR_LEANVM_COMMIT),
)
PRIOR_V7_EXTRA_REPO_PINS = (
    ('/opt/leanvm', PRIOR_LEANVM_COMMIT),
    ('/opt/ots-golf', OPTIMAL_OTS_COMMIT),
    ('/opt/riscv-zkvm', RISCV_ZKVM_COMMIT),
)
# Complete Git package closure of EthLib@pq (102cfcdc) + shared leanVM packages.
V7_MANIFEST_PINS = LEGACY_V7_MANIFEST_PINS + (
    ('CompPoly', COMPPOLY_COMMIT),
    ('statement', LEANVM_COMMIT),
    ('lean-xmss-security', LEANVM_COMMIT),
    ('leansphincs', LEAN_SPHINCS_COMMIT),
)
V7_EXTRA_REPO_PINS = (
    ('/opt/leanvm', LEANVM_COMMIT),
    ('/opt/ots-golf', OPTIMAL_OTS_COMMIT),
    ('/opt/riscv-zkvm', RISCV_ZKVM_COMMIT),
)
# Dedicated pq-theory Wave 2 baseline: ArkLib@08dd9464aa25 + VCVio@27feb655 + #1547@60ceac56.
ARKLIB_COMMIT = '08dd9464aa25b80202f3877103676d59f24aa013'
PQ_THEORY_VCVIO_COMMIT = '27feb655b193341c6405d05ec4b0028284b44779'
PQ_THEORY_VCVIO_PR1547_COMMIT = '60ceac56e0d3e113d52c9f7182ab42102f337bf6'
PQ_THEORY_POLYFUN_COMMIT = 'ecbda703308f84f08f5c3532abe8d136f025a652'
PQ_THEORY_COMPPOLY_COMMIT = 'ab99722d732540d50314d07589c202266ed0b845'
PQ_THEORY_V7_LIBRARIES = [
    {'prefix': 'ArkLib', 'repository': 'Verified-zkEVM/ArkLib', 'commit': ARKLIB_COMMIT},
    {'prefix': 'VCVio', 'repository': 'Verified-zkEVM/VCVio', 'commit': PQ_THEORY_VCVIO_COMMIT},
    {'prefix': 'QuantumFoundations', 'repository': 'lean-crypto-foundations/QuantumFoundations', 'commit': QUANTUM_FOUNDATIONS_COMMIT},
    {'prefix': 'PolyFun', 'repository': 'Verified-zkEVM/PolyFun', 'commit': PQ_THEORY_POLYFUN_COMMIT},
    {'prefix': 'CompPoly', 'repository': 'Verified-zkEVM/CompPoly', 'commit': PQ_THEORY_COMPPOLY_COMMIT},
]
PQ_THEORY_V7_MANIFEST_PINS = (
    ('mathlib', MATHLIB_COMMIT),
    ('QuantumFoundations', QUANTUM_FOUNDATIONS_COMMIT),
    ('PolyFun', PQ_THEORY_POLYFUN_COMMIT),
    ('CompPoly', PQ_THEORY_COMPPOLY_COMMIT),
)
# Dedicated verified-ethereum Wave 2 baseline: leanVM@1dc254984ed1 (Spec + Security + Bridge
# + Proofs/{fast,common,elf} + Kraken@6930e39c + Mathlib/VCVio/QuantumFoundations/PolyFun/CompPoly).
VERIFIED_ETHEREUM_LEANVM_COMMIT = '1dc254984ed1ec6e8256bced8fe210871df777e2'
VERIFIED_ETHEREUM_KRAKEN_COMMIT = '6930e39c710ac5e5307612e985f97520858023ab'
VERIFIED_ETHEREUM_V7_LIBRARIES = [
    {'prefix': 'Spec', 'repository': 'leanEthereum/leanVM', 'commit': VERIFIED_ETHEREUM_LEANVM_COMMIT},
    {'prefix': 'Security', 'repository': 'leanEthereum/leanVM', 'commit': VERIFIED_ETHEREUM_LEANVM_COMMIT},
    {'prefix': 'Bridge', 'repository': 'leanEthereum/leanVM', 'commit': VERIFIED_ETHEREUM_LEANVM_COMMIT},
    {'prefix': 'Kraken', 'repository': 'kevaundray/kraken', 'commit': VERIFIED_ETHEREUM_KRAKEN_COMMIT},
    {'prefix': 'VCVio', 'repository': 'Verified-zkEVM/VCVio', 'commit': VCVIO_COMMIT},
    {'prefix': 'QuantumFoundations', 'repository': 'lean-crypto-foundations/QuantumFoundations', 'commit': QUANTUM_FOUNDATIONS_COMMIT},
    {'prefix': 'PolyFun', 'repository': 'Verified-zkEVM/PolyFun', 'commit': POLYFUN_COMMIT},
    {'prefix': 'CompPoly', 'repository': 'Verified-zkEVM/CompPoly', 'commit': COMPPOLY_COMMIT},
]
VERIFIED_ETHEREUM_V7_MANIFEST_PINS = (
    ('mathlib', MATHLIB_COMMIT),
    ('VCVio', VCVIO_COMMIT),
    ('QuantumFoundations', QUANTUM_FOUNDATIONS_COMMIT),
    ('PolyFun', POLYFUN_COMMIT),
    ('CompPoly', COMPPOLY_COMMIT),
)
VERIFIED_ETHEREUM_V7_EXTRA_REPO_PINS = (
    ('/opt/leanvm', VERIFIED_ETHEREUM_LEANVM_COMMIT),
    ('/opt/leanvm/formal/Bridge/.lake/packages/Kraken', VERIFIED_ETHEREUM_KRAKEN_COMMIT),
)
ALLOWED_AXIOMS = ['propext', 'Classical.choice', 'Quot.sound']


def policy_limits(policy_version=6):
    require(type(policy_version) is int and policy_version in (6, 7), 'Unsupported full Lean policy version')
    if policy_version == 7:
        # Multi-step cryptographic game-hopping, EVM bytecode refinement (M1..M5-v2), and
        # bridge reductions over EthLib/VCVio allow single-PR closures up to 250,000 B Lean
        # source / 262,144 B bundle JSON, 32 imported artifacts, depth 16, 8 direct fan-in,
        # and 2,097,152 closure bytes. V7_MAX_TOTAL_EXPORT (3,072 MiB) still bounds serialized NDJSON.
        return {'max_imports': 16, 'max_closure_imports': 96, 'max_direct': 8,
                'max_imported': 32, 'max_depth': 16, 'max_bundle': 262144,
                'max_source': 250000, 'max_closure': 2097152, 'module': V7_MODULE}
    return {'max_imports': 8, 'max_closure_imports': 32, 'max_direct': MAX_DIRECT,
            'max_imported': MAX_IMPORTED, 'max_depth': MAX_DEPTH, 'max_bundle': MAX_BUNDLE,
            'max_source': 30000, 'max_closure': MAX_CLOSURE, 'module': MODULE}


def parse_bundle(raw, policy_version=6, ethlib_lint=False):
    limits = policy_limits(policy_version)
    require(len(raw) <= limits['max_bundle'], f"Bundle exceeds {limits['max_bundle']} UTF-8 bytes")
    bundle = parse_policy(raw, maximum=limits['max_bundle'])
    if bundle.get('version') == 1:
        return legacy_bundle(raw)
    require(set(bundle) == {'version', 'imports', 'source', 'theorem', 'dependencies'}
            and type(bundle['version']) is int and bundle['version'] == 2,
            'Exact version-two full Lean bundle required')
    imports = bundle['imports']
    require(isinstance(imports, list) and len(imports) <= limits['max_imports'] and
            all(isinstance(x, str) and len(x) <= 160 and limits['module'].fullmatch(x) for x in imports)
            and len(imports) == len(set(imports)),
            'At most eight specific Mathlib module imports' if policy_version == 6
            else 'At most sixteen specific pinned library module imports')
    require(isinstance(bundle['source'], str) and bundle['source'].strip() and len(bundle['source'].encode()) <= limits['max_source']
            and not re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', bundle['source']), 'Nonempty UTF-8 Lean source required')
    require(isinstance(bundle['theorem'], str) and len(bundle['theorem']) <= 160
            and DECL.fullmatch(bundle['theorem']) and not bundle['theorem'].startswith('B_'),
            'Relative theorem name required')
    require(isinstance(bundle['dependencies'], list) and len(bundle['dependencies']) <= limits['max_direct'],
            'At most four direct dependencies' if policy_version == 6 else 'At most eight direct dependencies')
    ids, hashes = set(), set()
    for pin in bundle['dependencies']:
        require(isinstance(pin, dict) and set(pin) == {'id', 'bundle_hash'}
                and isinstance(pin['id'], str) and len(pin['id']) <= 100 and ID.fullmatch(pin['id'])
                and isinstance(pin['bundle_hash'], str) and HASH.fullmatch(pin['bundle_hash']),
                'Exact dependency ID and bundle hash required')
        require(pin['id'] not in ids and pin['bundle_hash'] not in hashes, 'Repeated dependency')
        ids.add(pin['id']); hashes.add(pin['bundle_hash'])
    if ethlib_lint:
        require_ethlib_contributing(bundle)
    return bundle


def theorem(item):
    return namespace(item['bundle_hash']) + '.' + (
        item['bundle']['theorem'] if item['bundle']['version'] == 2 else 'result')


def load_closure(raw, manifest_raw, policy_version=6, ethlib_lint=False):
    limits = policy_limits(policy_version)
    root = {'bytes': raw, 'bundle_hash': sha(raw), 'bundle': parse_bundle(raw, policy_version=policy_version, ethlib_lint=ethlib_lint)}
    manifest = parse_policy(manifest_raw)
    require(set(manifest) == {'version', 'artifacts'} and type(manifest['version']) is int
            and manifest['version'] == 1 and isinstance(manifest['artifacts'], list)
            and len(manifest['artifacts']) <= limits['max_imported'], 'Bounded trusted manifest required')
    artifacts, hashes = {}, set()
    base_keys = {'id', 'bundle_hash', 'artifact_hash', 'path'}
    for item in manifest['artifacts']:
        # Policy v7 only: the trusted caller marks a dependency credited on a predecessor
        # ledger under an earlier policy (never set from bundle JSON; v6 manifests are exact).
        legacy = (policy_version >= 7 and isinstance(item, dict) and set(item) == base_keys | {'legacy_disclosure'}
                  and item['legacy_disclosure'] is True)
        require(isinstance(item, dict) and (set(item) == base_keys or legacy)
                and isinstance(item['id'], str) and ID.fullmatch(item['id'])
                and isinstance(item['bundle_hash'], str) and HASH.fullmatch(item['bundle_hash'])
                and item['artifact_hash'] == item['bundle_hash']
                and isinstance(item['path'], str) and len(item['path']) <= 2048,
                'Exact accepted artifact metadata required')
        require(item['id'] not in artifacts and item['bundle_hash'] not in hashes
                and item['bundle_hash'] != root['bundle_hash'], 'Duplicate or self dependency')
        data = bounded_file(item['path'], limits['max_bundle'])
        require(sha(data) == item['bundle_hash'], 'Accepted dependency bytes changed')
        artifacts[item['id']] = {**item, 'bytes': data, 'bundle': parse_bundle(data, policy_version=policy_version)}
        hashes.add(item['bundle_hash'])
    require(len(raw) + sum(len(a['bytes']) for a in artifacts.values()) <= limits['max_closure'],
            'Dependency closure exceeds byte bound')
    visiting, visited, order, heights = set(), set(), [], {}

    def visit(item, depth):
        require(depth <= limits['max_depth'], 'Dependency depth bound')
        for pin in sorted(item['bundle']['dependencies'], key=lambda p: p['id']):
            key = pin['id']
            require(key in artifacts and artifacts[key]['bundle_hash'] == pin['bundle_hash'],
                    'Missing or mismatched accepted dependency')
            require(key not in visiting, 'Circular dependency')
            if key not in visited:
                visiting.add(key); visit(artifacts[key], depth + 1); visiting.remove(key)
                visited.add(key); order.append(key)
                heights[key] = 1 + max([heights[p['id']] for p in artifacts[key]['bundle']['dependencies']], default=0)
        if item['bundle']['version'] == 1:
            require(all(artifacts[p['id']]['bundle']['version'] == 1 for p in item['bundle']['dependencies']),
                    'Legacy bundle cannot import modern source')
            validate_bundle_expressions(item['bundle'], artifacts)

    visit(root, 0)
    require(visited == set(artifacts), 'Extraneous accepted dependency')
    require(max([heights[p['id']] for p in root['bundle']['dependencies']], default=0) <= limits['max_depth'],
            'Dependency longest path bound')
    return root, artifacts, order


def _library_imports(items, policy_version):
    limits = policy_limits(policy_version)
    imports = sorted({module for item in items for module in item['bundle'].get('imports', [])})
    require(len(imports) <= limits['max_closure_imports'], 'Closure import bound')
    return imports


def _bodies(items):
    source = ''
    for item in items:
        if item['bundle']['version'] == 1:
            compiled, _ = compilation_bundle(item)
            source += '\nset_option autoImplicit false\n' + declarations({**item, 'bundle': compiled})
        else:
            prefix = namespace(item['bundle_hash'])
            source += '\nnamespace ' + prefix + '\n' + item['bundle']['source'] + '\nend ' + prefix + '\n'
    return source


def assemble(items, policy_version=6):
    imports = _library_imports(items, policy_version)
    source = 'import Init\n' + ''.join('import ' + module + '\n' for module in imports) + _bodies(items)
    return source.encode('utf-8'), ['Init'] + imports


# ---------------------------------------------------------------------------
# Policy v7 stage modules (policy_version >= 7 only; v6 never calls these).
#
# A credited bundle's declarations are a function of the exact Lean module it
# was elaborated in: the import header AND the earlier blocks of that same
# module (Lean shares module-local caches such as abstracted `_proof_N`
# auxiliary theorems across blocks). Every artifact credited before stage
# modules existed was elaborated monolithically: `assemble(own closure + self)`.
#
# The canonical elaboration of a bundle X ("C(X)") is therefore:
#   * monolithic  -- assemble(local DFS order of closure(X) + [X]) as ONE module,
#     when X has at most one maximal direct dependency, or X is an inherited
#     legacy record (credited under an earlier ledger/policy), or its maximal
#     dependency modules would overlap;
#   * modular     -- a module holding only X's block that imports C(m) for each
#     maximal direct dependency m, when X has >= 2 maximal direct dependencies
#     whose module closures are disjoint.
# Every pre-existing credited record has <= 1 maximal direct dependency or is
# inherited, so C(X) reproduces its credited compile. A new root combining
# several independently credited bundles (pnp.fun#148, exact-52) no longer
# re-elaborates them under the union of their imports next to each other.
# Every module is compiled with main module name `Candidate`, so private names
# (`_private.Candidate.0.B_<hash>...`) are identical to monolithic compiles.
# ---------------------------------------------------------------------------

def local_order(key, artifacts):
    """The exact DFS post-order load_closure gives when `key` itself is the root."""
    order, seen = [], set()

    def visit(item):
        for pin in sorted(item['bundle']['dependencies'], key=lambda p: p['id']):
            if pin['id'] not in seen:
                seen.add(pin['id']); visit(artifacts[pin['id']]); order.append(pin['id'])
    visit(artifacts[key])
    return order


def _closure(item, artifacts):
    found = set()

    def collect(record):
        for pin in record['bundle']['dependencies']:
            if pin['id'] not in found:
                found.add(pin['id']); collect(artifacts[pin['id']])
    collect(item)
    return found


def maximal_dependencies(item, artifacts):
    """Direct dependencies that are not ancestors of another direct dependency, in load_closure DFS order."""
    direct = [pin['id'] for pin in sorted(item['bundle']['dependencies'], key=lambda p: p['id'])]
    closures = {key: _closure(artifacts[key], artifacts) for key in direct}
    return [key for key in direct if not any(key in closures[other] for other in direct if other != key)]


def module_plan(root, artifacts, order, policy_version=7):
    """Deterministic stage-module plan for a policy v7 closure (data only, never executes Lean).

    Returns {'modules': [...topological...], 'hosting': {id: module name}, 'root': {...}} where each
    module is {'name', 'head', 'kind': 'monolithic'|'modular', 'local': [ids], 'imports': [module names]}
    and 'root' is {'kind', 'imports'}. Module names are `Dep_<index of head in order>`.
    """
    require(type(policy_version) is int and policy_version >= 7, 'Stage modules are policy v7 only')
    index = {key: i for i, key in enumerate(order)}
    modules = {}

    def transitive(names):
        seen, todo = [], list(names)
        while todo:
            name = todo.pop()
            if name not in seen:
                seen.append(name); todo.extend(modules[name]['imports'])
        return seen

    def disjoint(names):
        claimed = set()
        for name in transitive(names):
            local = set(modules[name]['local'])
            if claimed & local: return False
            claimed |= local
        return True

    def scheme(item, legacy):
        maximal = maximal_dependencies(item, artifacts)
        if legacy or len(maximal) <= 1:
            return 'monolithic', []
        imports = [build(key) for key in maximal]
        return ('modular', imports) if disjoint(imports) else ('monolithic', [])

    def build(key):
        name = 'Dep_' + str(index[key])
        if name in modules: return name
        item = artifacts[key]
        kind, imports = scheme(item, item.get('legacy_disclosure') is True)
        local = (local_order(key, artifacts) if kind == 'monolithic' else []) + [key]
        modules[name] = {'name': name, 'head': key, 'kind': kind, 'local': local, 'imports': imports}
        return name

    root_kind, root_imports = scheme(root, False)
    for key in maximal_dependencies(root, artifacts):
        build(key)
    # Topological (imports first), deterministic by order index of each module head.
    ordered, placed = [], set()

    def place(name):
        if name in placed: return
        for dep in modules[name]['imports']: place(dep)
        placed.add(name); ordered.append(modules[name])
    for name in sorted(modules, key=lambda n: index[modules[n]['head']]):
        place(name)
    hosting = {}
    for module in ordered:
        for key in module['local']:
            hosting.setdefault(key, module['name'])
    require(set(hosting) == set(order), 'Stage modules must host every accepted dependency')
    return {'modules': ordered, 'hosting': hosting, 'root': {'kind': root_kind, 'imports': root_imports}}


def assemble_module(item_key, module, artifacts, policy_version=7):
    """Lean source of one stage module. Monolithic modules are byte-identical to assemble()."""
    require(type(policy_version) is int and policy_version >= 7, 'Stage modules are policy v7 only')
    items = [artifacts[key] for key in module['local']]
    if module['kind'] == 'monolithic':
        return assemble(items, policy_version=policy_version)[0]
    closure_items = [artifacts[key] for key in local_order(item_key, artifacts)] + items
    return _modular_source(closure_items, items, module['imports'], policy_version)


def assemble_root_module(root, artifacts, order, imports, policy_version=7):
    """Lean source of a modular root Candidate importing its maximal dependency stage modules."""
    require(type(policy_version) is int and policy_version >= 7, 'Stage modules are policy v7 only')
    return _modular_source([artifacts[key] for key in order] + [root], [root], imports, policy_version)


def _modular_source(closure_items, items, module_imports, policy_version):
    # Same library header as the monolithic closure compile, then the stage modules.
    libraries = _library_imports(closure_items, policy_version)
    require(all(re.fullmatch(r'Dep_[0-9]{1,3}', name) for name in module_imports), 'Invalid stage module name')
    source = ('import Init\n' + ''.join('import ' + module + '\n' for module in libraries)
              + ''.join('import ' + module + '\n' for module in module_imports) + _bodies(items))
    return source.encode('utf-8')


# ---------------------------------------------------------------------------
# Deterministic ethereum/EthLib@pq CONTRIBUTING.md compliance gate.
# Mirrors src/ethlib-lint.mjs line-for-line.
# ---------------------------------------------------------------------------

_ETHLIB_RAW_OPEN = re.compile(r'r(#*)"')
_ETHLIB_CHAR_LIT = re.compile(r"'(?:\\[^'\n]*|[^\\'\n])'")
_FORBIDDEN_SPEC_RE = re.compile(
    r'(?:consensus|execution)(?:[-_ ]|%2[dD]|%5[fF]|%20)specs|(?<![A-Za-z0-9_])pyspecs?(?![A-Za-z0-9_])',
    re.IGNORECASE,
)
_LEAN_COMMAND_RE = re.compile(
    r"(?:^[ \t]*|(?<![\w'])in[ \t]+)(#[A-Za-z_][A-Za-z0-9_]*!?)(?![A-Za-z0-9_!\[])"
)
_UNFINISHED_PROOF_RE = re.compile(r"(?<![.\w'])(sorry|admit)(?![\w'])")
_COMPILER_TACTIC_RE = re.compile(
    r"(?<![.\w'])(?:native_decide|bv_decide)(?![\w'])|(?<![.\w'])decide[ \t]*\+[ \t]*native(?![\w'])"
)
_EXPERIMENTAL_VCGEN_RE = re.compile(r"(?<![.\w'])(vcgen|mvcgen)(?![\w'])")
_DECL_ESCAPE_RE = re.compile(
    r"^[ \t]*(?:@\[[^\]]*\][ \t]*)*(?:(?:private|protected|noncomputable|scoped|partial)[ \t]+)*(axiom|unsafe)(?![\w'])"
)
_ATTR_LIST_RE = re.compile(r"(?:@|(?<![.\w'])attribute[ \t]*)\[([^\]]*)\]")
_FORBIDDEN_ATTR_RE = re.compile(r"(?<![.\w'])(extern|implemented_by|csimp)(?![\w'])")


def _blank_span(text):
    return re.sub(r'[^\n]', ' ', text)


def _is_lean_ident_cont(ch):
    return ch.isalnum() or ch in "_'!?"


def strip_lean_comments_and_strings(text):
    """Blank Lean comments and string/char literals while preserving newlines and column offsets."""
    out, i, n = [], 0, len(text)
    while i < n:
        if text.startswith('/-', i):
            j, depth = i + 2, 1
            while j < n and depth > 0:
                if text.startswith('/-', j):
                    depth += 1; j += 2
                elif text.startswith('-/', j):
                    depth -= 1; j += 2
                else:
                    j += 1
            out.append(_blank_span(text[i:j])); i = j; continue
        if text.startswith('--', i):
            nl = text.find('\n', i)
            j = n if nl < 0 else nl
            out.append(_blank_span(text[i:j])); i = j; continue
        prev_ident = i > 0 and _is_lean_ident_cont(text[i - 1])
        if not prev_ident and text[i] == 'r' and (m := _ETHLIB_RAW_OPEN.match(text, i)):
            close = '"' + m.group(1)
            end_idx = text.find(close, m.end())
            j = n if end_idx < 0 else end_idx + len(close)
            out.append(_blank_span(text[i:j])); i = j; continue
        if text[i] == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == '\\' else 1
            j = min(j + 1, n)
            out.append(_blank_span(text[i:j])); i = j; continue
        if not prev_ident and text[i] == "'" and (m := _ETHLIB_CHAR_LIT.match(text, i)):
            j = m.end()
            out.append(_blank_span(text[i:j])); i = j; continue
        out.append(text[i]); i += 1
    return ''.join(out)


def _snippet_of(raw_line):
    trimmed = raw_line.strip()
    return trimmed[:137] + '...' if len(trimmed) > 140 else trimmed


def lint_ethlib_source(source, kind='lean'):
    """Return deterministic EthLib CONTRIBUTING.md static rule violations."""
    require(isinstance(source, str), 'EthLib lint requires string source')
    require(kind in ('lean', 'markdown'), 'Unsupported EthLib lint kind')
    normalized = source.replace('\r\n', '\n').replace('\r', '\n')
    raw_lines = normalized.split('\n')
    violations = []

    for idx, raw_line in enumerate(raw_lines):
        for m in _FORBIDDEN_SPEC_RE.finditer(raw_line):
            violations.append({
                'rule': 'forbidden-spec-citation',
                'line': idx + 1,
                'column': m.start() + 1,
                'match': m.group(0),
                'snippet': _snippet_of(raw_line),
                'advice': ("EthLib CONTRIBUTING.md (§Sources of truth / C12) forbids naming or linking "
                           "consensus-specs, execution-specs, or pyspec; cite the primary EIP/RFC/FIPS/paper "
                           "or state the rule formally in EthLib's own words"),
            })

    if kind == 'lean':
        stripped = strip_lean_comments_and_strings(normalized)
        code_lines = stripped.split('\n')
        for idx, code_line in enumerate(code_lines):
            raw_line = raw_lines[idx]
            line = idx + 1
            for m in _LEAN_COMMAND_RE.finditer(code_line):
                cmd = m.group(1)
                col = m.start(1) + 1
                violations.append({
                    'rule': 'lean-build-command',
                    'line': line,
                    'column': col,
                    'match': cmd,
                    'snippet': _snippet_of(raw_line),
                    'advice': ("EthLib CONTRIBUTING.md (§Proofs / check_lean_commands.py) forbids leaving "
                               "build-time '#' commands such as #check, #eval, or #print in Lean modules"),
                })
            for m in _UNFINISHED_PROOF_RE.finditer(code_line):
                violations.append({
                    'rule': 'unfinished-proof',
                    'line': line,
                    'column': m.start() + 1,
                    'match': m.group(1),
                    'snippet': _snippet_of(raw_line),
                    'advice': 'EthLib CONTRIBUTING.md (§Proofs) forbids unfinished proofs (sorry, admit)',
                })
            for m in _COMPILER_TACTIC_RE.finditer(code_line):
                violations.append({
                    'rule': 'compiler-trusting-tactic',
                    'line': line,
                    'column': m.start() + 1,
                    'match': m.group(0),
                    'snippet': _snippet_of(raw_line),
                    'advice': ('EthLib CONTRIBUTING.md (§Proofs / check-decls) forbids compiler-trusting '
                               'tactics (native_decide, bv_decide, decide +native); use kernel-checked proofs'),
                })
            for m in _EXPERIMENTAL_VCGEN_RE.finditer(code_line):
                violations.append({
                    'rule': 'experimental-vcgen',
                    'line': line,
                    'column': m.start() + 1,
                    'match': m.group(1),
                    'snippet': _snippet_of(raw_line),
                    'advice': 'EthLib CONTRIBUTING.md (§Proofs) forbids experimental vcgen and mvcgen tactics in library proofs',
                })
            decl_match = _DECL_ESCAPE_RE.match(code_line)
            if decl_match:
                kw = decl_match.group(1)
                violations.append({
                    'rule': 'forbidden-decl-override',
                    'line': line,
                    'column': decl_match.start(1) + 1,
                    'match': kw,
                    'snippet': _snippet_of(raw_line),
                    'advice': ('EthLib CONTRIBUTING.md (§Checks / check-decls) forbids axiom declarations, '
                               'unsafe constants, and @[extern]/@[implemented_by]/@[csimp] overrides'),
                })

        line_starts = [0]
        for pos_idx, ch in enumerate(stripped):
            if ch == '\n':
                line_starts.append(pos_idx + 1)

        def offset_to_line_col(offset):
            lo, hi = 0, len(line_starts) - 1
            while lo <= hi:
                mid = (lo + hi) // 2
                if line_starts[mid] <= offset:
                    lo = mid + 1
                else:
                    hi = mid - 1
            line_idx = max(0, hi)
            return line_idx + 1, offset - line_starts[line_idx] + 1

        for am in _ATTR_LIST_RE.finditer(stripped):
            inner_offset = am.start(1)
            inner = am.group(1)
            for fm in _FORBIDDEN_ATTR_RE.finditer(inner):
                ln, col = offset_to_line_col(inner_offset + fm.start(1))
                violations.append({
                    'rule': 'forbidden-decl-override',
                    'line': ln,
                    'column': col,
                    'match': fm.group(1),
                    'snippet': _snippet_of(raw_lines[ln - 1]),
                    'advice': ('EthLib CONTRIBUTING.md (§Checks / check-decls) forbids axiom declarations, '
                               'unsafe constants, and @[extern]/@[implemented_by]/@[csimp] overrides'),
                })

    violations.sort(key=lambda v: (v['line'], v['column'], v['rule']))
    return violations


def format_ethlib_violations(violations):
    if not violations:
        return ''
    count = len(violations)
    import json as _json
    details = '; '.join(
        f"line {v['line']}:{v['column']} [{v['rule']}] {_json.dumps(v['snippet'])} ({v['advice']})"
        for v in violations[:5]
    )
    more = f'; +{count - 5} more' if count > 5 else ''
    plural = '' if count == 1 else 's'
    return f'EthLib CONTRIBUTING.md preflight failed ({count} violation{plural}): {details}{more}'


def require_ethlib_contributing(bundle_or_source, kind='lean'):
    if isinstance(bundle_or_source, dict):
        if bundle_or_source.get('version') != 2:
            return []
        source = bundle_or_source['source']
    else:
        source = bundle_or_source
    violations = lint_ethlib_source(source, kind=kind)
    require(not violations, format_ethlib_violations(violations))
    return violations
