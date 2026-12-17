"""Trusted bounded-container entry point. Never import candidate Python/Lean code."""
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from open_check import namespace
from problem_check import require, stable_json
from full_lean.bundle import ALLOWED_AXIOMS
from full_lean.export import (
    Export, MAX_EXPORT, MAX_NODES, V7_MAX_EXPORT, V7_MAX_NODES,
    audit, bundle_closure_hash, reachable_axioms, require_baseline_only_statement,
    require_no_self_defs_in_statement, semantics, proof_references, qualified,
)


def _bundle_prefix(entry):
    prefix = namespace(entry['bundle_hash']) if 'bundle_hash' in entry else qualified(entry['theorem'])[0]
    require(qualified(entry['theorem'])[0] == prefix, 'Theorem namespace does not match bundle hash')
    return prefix


def run(plan, base=Path('/input')):
    base = Path(base)
    policy_version = plan.get('policy_version', 6)
    require(type(policy_version) is int and policy_version in (6, 7), 'Unsupported policy version in audit plan')
    no_self_defs = plan.get('no_self_defs_in_statement', False)
    require(type(no_self_defs) is bool, 'Boolean no_self_defs_in_statement flag required')
    baseline_only = plan.get('baseline_only_statement', False)
    require(type(baseline_only) is bool, 'Boolean baseline_only_statement flag required')
    if policy_version < 7:
        # Exact commit 5318706 v6 execution path — zero behavioral or schema changes unless no_self_defs_in_statement is explicitly set.
        baseline = Export.read(base / 'baseline.ndjson')
        for name in plan['primitives'] + ALLOWED_AXIOMS:
            require(qualified(name) in baseline.constants, 'Trusted baseline missing primitive or axiom')
        dependencies, reports = {}, {}
        for item in plan['dependencies']:
            require(item['file'].startswith('dependency-') and '/' not in item['file'], 'Invalid dependency export path')
            env = Export.read(base / item['file'])
            _, _, axioms = audit(env, baseline, item['theorem'], ALLOWED_AXIOMS,
                                 [dependencies[key] for key in item['ancestors']])
            dependencies[item['id']] = env
            reports[item['theorem']] = axioms
        candidate = Export.read(base / 'candidate.ndjson')
        for name in plan['primitives'] + ALLOWED_AXIOMS:
            require(qualified(name) in candidate.constants, 'Candidate export missing primitive or axiom')
        trusted, _, axioms = audit(candidate, baseline, plan['theorem'], ALLOWED_AXIOMS, list(dependencies.values()))
        if no_self_defs:
            require_no_self_defs_in_statement(candidate, plan['theorem'], _bundle_prefix(plan))
        if baseline_only:
            require_baseline_only_statement(candidate, baseline, plan['theorem'])
        statement, statement_hash, definition_hash, canonical = semantics(candidate, plan['theorem'], trusted)
        wanted = {qualified(item['theorem']) for item in plan['direct']}
        references = proof_references(candidate, plan['theorem'], trusted, wanted) if wanted else set()
        used = [item['id'] for item in plan['direct'] if qualified(item['theorem']) in references]
        return {'formal_statement': statement, 'statement_hash': statement_hash, 'definition_closure_hash': definition_hash,
                'canonical_semantics': canonical, 'axioms': axioms, 'proof_body_uses': used,
                'declaration_axioms': {**reports, plan['theorem']: axioms}}

    max_export = V7_MAX_EXPORT
    max_nodes = V7_MAX_NODES
    baseline = Export.read(base / 'baseline.ndjson', max_export=max_export, max_nodes=max_nodes)
    # Only baseline.constants is consulted during auditing; release temporary parser tables.
    baseline.nodes.clear(); baseline.exprs.clear(); baseline.names.clear(); baseline.levels.clear()
    for name in plan['primitives'] + ALLOWED_AXIOMS:
        require(qualified(name) in baseline.constants, 'Trusted baseline missing primitive or axiom')
    own_dependencies, dependencies, stage_reports, dep_prefixes = {}, {}, {}, {}
    dep_statement_hashes, dep_export_closure_hashes, realized_closure_hashes = {}, {}, {}
    dep_disclosed = {}
    for item in plan['dependencies']:
        require(item['file'].startswith('dependency-') and '/' not in item['file'], 'Invalid dependency export path')
        dep_prefix = _bundle_prefix(item)
        dep_prefixes[item['id']] = dep_prefix
        require(all(key in dependencies for key in item['ancestors']), 'Ancestor dependency export missing')
        own_env = Export.read(base / item['file'], max_export=max_export, max_nodes=max_nodes)
        realized_file = item.get('realized_file')
        if realized_file is not None:
            require(isinstance(realized_file, str) and realized_file.startswith('dependency-') and '/' not in realized_file,
                    'Invalid realized dependency export path')
            realized_env = Export.read(base / realized_file, max_export=max_export, max_nodes=max_nodes)
        else:
            realized_env = own_env
        ancestor_envs = [dependencies[key] for key in item['ancestors']]
        _, _, dep_axioms = audit(
            own_env, baseline, item['theorem'], ALLOWED_AXIOMS,
            ancestor_envs,
            policy_version=policy_version,
            expected_prefix=dep_prefix,
        )
        if realized_env is not own_env:
            for name, decl in own_env.constants.items():
                require(realized_env.constants.get(name) == decl, 'Realized dependency export altered declaration')
            audit(
                realized_env, baseline, item['theorem'], ALLOWED_AXIOMS,
                ancestor_envs,
                policy_version=policy_version,
                expected_prefix=dep_prefix,
            )
        # Only baseline declarations and constants overtly disclosed in ancestor statements
        # may be rendered by name; proof-only constants in dependencies cannot be laundered.
        stage_semantic_trusted = set(baseline.constants)
        for key in item['ancestors']:
            stage_semantic_trusted |= dep_disclosed[key]
        disclosed = set()
        _, dep_stmt_hash, _, _ = semantics(own_env, item['theorem'], stage_semantic_trusted, disclosed_out=disclosed)
        if item.get('legacy_disclosure') is True:
            # Inherited record credited under policy <= 6 on a predecessor ledger: keep the
            # v6 trust it was credited with (every own dependency constant renders by name),
            # so its statement_hash stays equal to the predecessor's. Native v7 bundles keep
            # strict disclosed-only rendering.
            disclosed = disclosed | set(own_env.constants)
        dep_disclosed[item['id']] = disclosed
        dep_statement_hashes[item['id']] = dep_stmt_hash
        # Commit export_closure_hash to own_env so saved reports/<id>.json attestations match!
        dep_export_closure_hashes[item['id']] = bundle_closure_hash(own_env, dep_prefix)
        realized_closure_hashes[item['id']] = bundle_closure_hash(realized_env, dep_prefix)
        # Retain only constants so multi-artifact closures do not multiply interned node tables in RAM.
        own_env.nodes.clear(); own_env.exprs.clear(); own_env.names.clear(); own_env.levels.clear()
        if realized_env is not own_env:
            realized_env.nodes.clear(); realized_env.exprs.clear(); realized_env.names.clear(); realized_env.levels.clear()
        own_dependencies[item['id']] = own_env
        dependencies[item['id']] = realized_env
        stage_reports[item['theorem']] = dep_axioms
    candidate = Export.read(base / 'candidate.ndjson', max_export=max_export, max_nodes=max_nodes)
    for name in plan['primitives'] + ALLOWED_AXIOMS:
        require(qualified(name) in candidate.constants, 'Candidate export missing primitive or axiom')
    for own_env in own_dependencies.values():
        require(set(own_env.constants) <= set(candidate.constants),
                'Dependency export contains constant absent from kernel-checked candidate export')
    root_prefix = _bundle_prefix(plan)
    trusted, _, axioms = audit(
        candidate, baseline, plan['theorem'], ALLOWED_AXIOMS,
        list(dependencies.values()),
        policy_version=policy_version,
        expected_prefix=root_prefix,
        check_subset=True,
    )
    if no_self_defs:
        require_no_self_defs_in_statement(candidate, plan['theorem'], root_prefix)
    if baseline_only:
        require_baseline_only_statement(candidate, baseline, plan['theorem'])
    for dep_id, dep_prefix in dep_prefixes.items():
        require(bundle_closure_hash(candidate, dep_prefix) == realized_closure_hashes[dep_id],
                'Candidate altered dependency bundle closure')
    # Recompute dependency axiom reports directly from the kernel-checked candidate export.
    reports = {}
    for item in plan['dependencies']:
        _, verified_axioms = reachable_axioms(candidate, baseline, qualified(item['theorem']), ALLOWED_AXIOMS)
        require(verified_axioms == stage_reports[item['theorem']], 'Dependency axiom closure changed between stages')
        reports[item['theorem']] = verified_axioms
    semantic_trusted = set(baseline.constants)
    for disclosed in dep_disclosed.values():
        semantic_trusted |= disclosed
    statement, statement_hash, definition_hash, canonical = semantics(candidate, plan['theorem'], semantic_trusted)
    export_closure_hash = bundle_closure_hash(candidate, root_prefix)
    wanted = {qualified(item['theorem']) for item in plan['direct']}
    references = proof_references(candidate, plan['theorem'], trusted, wanted) if wanted else set()
    used = [item['id'] for item in plan['direct'] if qualified(item['theorem']) in references]
    return {
        'formal_statement': statement,
        'statement_hash': statement_hash,
        'definition_closure_hash': definition_hash,
        'canonical_semantics': canonical,
        'axioms': axioms,
        'proof_body_uses': used,
        'declaration_axioms': {**reports, plan['theorem']: axioms},
        'export_closure_hash': export_closure_hash,
        'dependency_statement_hashes': dep_statement_hashes,
        'dependency_export_closure_hashes': dep_export_closure_hashes,
    }


if __name__ == '__main__':
    try:
        plan = json.loads(Path(sys.argv[1]).read_text())
        print(stable_json(run(plan)))
    except (OSError, ValueError, TypeError, KeyError, RecursionError) as error:
        print(str(error)[:2400], file=sys.stderr)
        raise SystemExit(1)
