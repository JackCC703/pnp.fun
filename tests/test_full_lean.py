"""Semantic trust-boundary tests plus opt-in real isolated Mathlib/kernel smoke."""
import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'lean'), str(ROOT / 'scripts')]
from problem_check import sha, stable_json
from full_lean.bundle import (
    parse_bundle, load_closure, assemble, theorem, ALLOWED_AXIOMS, MATHLIB_COMMIT, PRIOR_ETHLIB_COMMIT, LEGACY_ETHLIB_COMMIT,
    ARKLIB_COMMIT, PQ_THEORY_VCVIO_COMMIT, PQ_THEORY_VCVIO_PR1547_COMMIT,
    VERIFIED_ETHEREUM_LEANVM_COMMIT,
    V7_LIBRARIES, PRIOR_V7_LIBRARIES, LEGACY_V7_LIBRARIES, PQ_THEORY_V7_LIBRARIES,
    VERIFIED_ETHEREUM_V7_LIBRARIES,
    V7_MANIFEST_PINS, PRIOR_V7_MANIFEST_PINS, LEGACY_V7_MANIFEST_PINS, PQ_THEORY_V7_MANIFEST_PINS,
    VERIFIED_ETHEREUM_V7_MANIFEST_PINS, VERIFIED_ETHEREUM_V7_EXTRA_REPO_PINS,
    V7_EXTRA_REPO_PINS, PRIOR_V7_EXTRA_REPO_PINS,
    lint_ethlib_source, require_ethlib_contributing, strip_lean_comments_and_strings,
)
from full_lean.export import (Export, MAX_EXPORT, MAX_NODES, V7_MAX_EXPORT, V7_MAX_NODES,
                              audit, bundle_closure_hash, require_no_self_defs_in_statement,
                              semantics, qualified, proof_references, compare_baseline, display_name)
import full_lean.audit_driver as audit_driver
from full_lean.legacy_adapters import compilation_bundle, applied_adapters, MANIFEST_HASH
import verify_full_lean as verifier


def bundle(source='namespace Contribution\ntheorem result : True := by trivial\nend Contribution', **changes):
    value = {'version': 2, 'imports': [], 'source': source, 'theorem': 'Contribution.result', 'dependencies': []}
    value.update(changes)
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode()


class Fixture:
    """Small explicit export records; these are parser tests, not kernel proofs."""
    def __init__(self):
        self.rows = [{'meta': {'exporter': {'name': 'lean4export', 'version': '3.1.0'},
                              'lean': {'version': '4.36.0', 'githash': verifier.LEAN_COMMIT},
                              'format': {'version': '3.1.0'}}}]
        self.names = {(): 0}; self.next_expr = 0

    def name(self, name):
        name = qualified(name) if isinstance(name, str) else name
        if name not in self.names:
            parent = self.name(name[:-1]); index = len(self.names)
            self.names[name] = index
            part = name[-1]
            if isinstance(part, int):
                self.rows.append({'in': index, 'num': {'pre': parent, 'i': part}})
            else:
                self.rows.append({'in': index, 'str': {'pre': parent, 'str': part}})
        return self.names[name]

    def expr(self, kind, value):
        self.next_expr += 1; self.rows.append({'ie': self.next_expr, kind: value}); return self.next_expr

    def const(self, name):
        return self.expr('const', {'name': self.name(name), 'us': []})

    def thm(self, name, type_, value):
        self.rows.append({'thm': {'name': self.name(name), 'levelParams': [], 'type': type_, 'value': value, 'all': []}})

    def base(self):
        prop = self.expr('sort', 0); true = self.name('True'); intro = self.name('True.intro'); ty = self.const('True')
        self.rows.append({'inductive': {'types': [{'name': true, 'levelParams': [], 'type': prop,
            'numParams': 0, 'numIndices': 0, 'all': [true], 'ctors': [intro], 'numNested': 0,
            'isRec': False, 'isUnsafe': False, 'isReflexive': False}],
            'ctors': [{'name': intro, 'levelParams': [], 'type': ty, 'induct': true, 'cidx': 0,
                       'numParams': 0, 'numFields': 0, 'isUnsafe': False}], 'recs': []}})
        return ty, self.const('True.intro')

    def export(self):
        env = Export(); env.metadata = self.rows[0]['meta']
        for row in self.rows[1:]: env.item(row)
        return env


class FullLeanDataTests(unittest.TestCase):
    def fixture(self, prefix='B_' + 'a' * 64):
        baseline = Fixture(); ty, proof = baseline.base()
        candidate = copy.deepcopy(baseline); target = prefix + '.Contribution.result'
        candidate.thm(target, ty, proof)
        return baseline.export(), candidate.export(), target

    def test_full_source_is_data_until_isolated_execution(self):
        source = 'run_cmd do IO.println "hostile audit"\nnamespace Contribution\ntheorem result : True := by trivial\nend Contribution'
        raw = bundle(source)
        root, deps, order = load_closure(raw, b'{\n  "version": 1,\n  "artifacts": []\n}\n')
        assembled, imports = assemble([root])
        self.assertIn(source.encode(), assembled)
        self.assertEqual(imports, ['Init']); self.assertEqual(order, [])
        self.assertEqual(theorem(root), 'B_' + sha(raw) + '.Contribution.result')

    def test_envelope_rejects_configs_bad_imports_and_duplicate_keys(self):
        for raw in [bundle(imports=['Mathlib']), bundle(imports=['Mathlib;touch.bad']),
                    bundle(theorem='result;evil'), bundle(extra='lakefile'),
                    b'{"version":2,"version":2}']:
            with self.assertRaises((ValueError, KeyError)): parse_bundle(raw)

    def test_baseline_redefinition_rejected_even_if_not_in_theorem_closure(self):
        baseline, candidate, target = self.fixture()
        candidate.constants[qualified('True')]['numParams'] = 1
        with self.assertRaisesRegex(ValueError, 'changed trusted declaration'): audit(candidate, baseline, target, ALLOWED_AXIOMS)

    def test_axiom_name_does_not_authorize_a_changed_axiom_type(self):
        base = Fixture(); ty, proof = base.base()
        base.rows.append({'axiom': {'name': base.name('propext'), 'levelParams': [], 'type': ty, 'isUnsafe': False}})
        candidate = copy.deepcopy(base); other_type = candidate.expr('sort', 0)
        target = 'B_' + 'a' * 64 + '.Contribution.result'
        candidate.thm(target, ty, candidate.const('propext'))
        env = candidate.export(); env.constants[qualified('propext')]['type'] = env.exprs[other_type]
        with self.assertRaisesRegex(ValueError, 'changed trusted declaration'): audit(env, base.export(), target, ALLOWED_AXIOMS)

    def test_missing_export_dependency_is_rejected(self):
        baseline, candidate, target = self.fixture()
        del candidate.constants[qualified('True.intro')]
        with self.assertRaisesRegex(ValueError, 'Missing declaration'): audit(candidate, baseline, target, ALLOWED_AXIOMS)

    def test_duplicate_declarations_and_indices_are_rejected(self):
        data = Fixture(); data.base(); env = data.export()
        with self.assertRaisesRegex(ValueError, 'Duplicate'): env.item(data.rows[-2])
        with self.assertRaisesRegex(ValueError, 'Duplicate'): env.item({'in': 0, 'str': {'pre': 0, 'str': 'x'}})

    def test_selected_axiom_cannot_be_a_proved_theorem(self):
        baseline, candidate, target = self.fixture()
        candidate.constants[qualified(target)]['kind'] = 'axiom'
        with self.assertRaisesRegex(ValueError, 'proved theorem'): audit(candidate, baseline, target, ALLOWED_AXIOMS)

    def test_namespace_only_changes_do_not_create_new_statement_identity(self):
        first_base, first, target1 = self.fixture()
        second_base, second, target2 = self.fixture('B_' + 'b' * 64)
        s1 = semantics(first, target1, first_base.constants)
        s2 = semantics(second, target2, second_base.constants)
        self.assertEqual(s1[0], 'theorem : True')
        self.assertEqual(s1[1], s2[1])
        self.assertEqual(s1[1], sha(stable_json(s1[3]).encode()))

    def test_new_definition_body_is_displayed_and_committed(self):
        base = Fixture(); ty, proof = base.base(); candidate = copy.deepcopy(base)
        alias = 'B_' + 'a' * 64 + '.Meaning'; target = 'B_' + 'a' * 64 + '.Contribution.result'
        prop = candidate.expr('sort', 0)
        candidate.rows.append({'def': {'name': candidate.name(alias), 'levelParams': [], 'type': prop,
                                      'value': ty, 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
        candidate.thm(target, candidate.const(alias), proof)
        env = candidate.export(); statement, before, _, _ = semantics(env, target, base.export().constants)
        self.assertIn('def SELF.Meaning : (Sort 0) := True', statement)
        env.constants[qualified(alias)]['value'] = env.exprs[prop]
        self.assertNotEqual(before, semantics(env, target, base.export().constants)[1])

    def test_accepted_dependency_cannot_be_replaced_by_candidate(self):
        baseline, dependency, dep_target = self.fixture()
        candidate = copy.deepcopy(dependency)
        candidate.constants[qualified(dep_target)]['all'] = [qualified('True')]
        with self.assertRaisesRegex(ValueError, 'changed trusted declaration'):
            compare_baseline(candidate, baseline, [dependency])

    def test_name_components_cannot_impersonate_dotted_names(self):
        self.assertNotEqual(qualified('True.intro'), ('True.intro',))
        self.assertNotEqual(display_name(qualified('True.intro')), display_name(('True.intro',)))

    def test_unused_beta_and_let_dependency_is_not_attributed(self):
        data = Fixture(); ty, proof = data.base()
        dep = 'B_' + 'b' * 64 + '.result'; data.thm(dep, ty, proof)
        dep_expr = data.const(dep)
        lam = data.expr('lam', {'name': data.name('ignored'), 'type': ty, 'body': proof, 'binderInfo': 'default'})
        applied = data.expr('app', {'fn': lam, 'arg': dep_expr})
        let = data.expr('letE', {'name': data.name('unused'), 'type': ty, 'value': dep_expr, 'body': applied, 'nondep': True})
        target = 'B_' + 'a' * 64 + '.result'; data.thm(target, ty, let)
        refs = proof_references(data.export(), target)
        self.assertNotIn(qualified(dep), refs); self.assertIn(qualified('True.intro'), refs)

    def test_real_direct_dependency_is_attributed(self):
        data = Fixture(); ty, proof = data.base()
        dep = 'B_' + 'b' * 64 + '.result'; data.thm(dep, ty, proof)
        target = 'B_' + 'a' * 64 + '.result'; data.thm(target, ty, data.const(dep))
        self.assertIn(qualified(dep), proof_references(data.export(), target))

    def test_shared_proof_nodes_and_distinct_substitutions(self):
        data = Fixture(); ty, proof = data.base()
        names = ['First.result', 'Second.result']
        for name in names:
            data.thm(name, ty, proof)
        variable = data.expr('bvar', 0)
        identity = data.expr('lam', {'name': data.name('x'), 'type': ty, 'body': variable, 'binderInfo': 'default'})
        pieces = [data.expr('app', {'fn': identity, 'arg': data.const(name)}) for name in names]
        shared = data.expr('app', {'fn': pieces[0], 'arg': pieces[1]})
        for _ in range(24):
            shared = data.expr('app', {'fn': shared, 'arg': shared})
        data.thm('Local.result', ty, shared)
        # A missing target forces exhaustive traversal of the shared graph.
        wanted = {qualified(name) for name in [*names, 'Absent.result']}
        used = proof_references(data.export(), 'Local.result', wanted=wanted)
        self.assertEqual(used & wanted, {qualified(name) for name in names})

    def test_owned_discard_function_does_not_farm_dependency_credit(self):
        data = Fixture(); ty, proof = data.base(); prefix = 'B_' + 'a' * 64
        dep = 'B_' + 'b' * 64 + '.result'; data.thm(dep, ty, proof)
        lam = data.expr('lam', {'name': data.name('ignored'), 'type': ty, 'body': proof, 'binderInfo': 'default'})
        function_type = data.expr('forallE', {'name': data.name('ignored'), 'type': ty, 'body': ty, 'binderInfo': 'default'})
        data.rows.append({'def': {'name': data.name(prefix + '.discard'), 'levelParams': [],
                                 'type': function_type, 'value': lam, 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
        applied = data.expr('app', {'fn': data.const(prefix + '.discard'), 'arg': data.const(dep)})
        target = prefix + '.result'; data.thm(target, ty, applied)
        self.assertNotIn(qualified(dep), proof_references(data.export(), target))

    def test_definition_outside_wrapper_cannot_farm_dependency_credit(self):
        data = Fixture(); ty, proof = data.base(); base = data.export()
        dep = 'B_' + 'b' * 64 + '.result'; data.thm(dep, ty, proof)
        lam = data.expr('lam', {'name': data.name('ignored'), 'type': ty, 'body': proof, 'binderInfo': 'default'})
        function_type = data.expr('forallE', {'name': data.name('ignored'), 'type': ty, 'body': ty, 'binderInfo': 'default'})
        data.rows.append({'def': {'name': data.name('globalDiscard'), 'levelParams': [],
                                 'type': function_type, 'value': lam, 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
        applied = data.expr('app', {'fn': data.const('globalDiscard'), 'arg': data.const(dep)})
        target = 'B_' + 'a' * 64 + '.result'; data.thm(target, ty, applied)
        self.assertNotIn(qualified(dep), proof_references(data.export(), target, base.constants))

    def test_owned_helper_theorem_real_dependency_is_attributed(self):
        data = Fixture(); ty, proof = data.base(); prefix = 'B_' + 'a' * 64
        dep = 'B_' + 'b' * 64 + '.result'; data.thm(dep, ty, proof)
        helper = prefix + '.helper'; data.thm(helper, ty, data.const(dep))
        target = prefix + '.result'; data.thm(target, ty, data.const(helper))
        self.assertIn(qualified(dep), proof_references(data.export(), target))

    def test_inductive_constructor_and_recursor_metadata_are_namespace_invariant(self):
        def construct(prefix):
            data = Fixture(); ty, proof = data.base(); base = data.export()
            prop = data.expr('sort', 0); ind = data.name(prefix + '.Marker')
            ctor = data.name(prefix + '.Marker.make'); rec = data.name(prefix + '.Marker.rec')
            marker = data.const(prefix + '.Marker'); rhs = data.const(prefix + '.Marker.make')
            data.rows.append({'inductive': {'types': [{'name': ind, 'levelParams': [], 'type': prop,
                'numParams': 0, 'numIndices': 0, 'all': [ind], 'ctors': [ctor], 'numNested': 0,
                'isRec': False, 'isUnsafe': False, 'isReflexive': False}],
                'ctors': [{'name': ctor, 'levelParams': [], 'type': marker, 'induct': ind, 'cidx': 0,
                           'numParams': 0, 'numFields': 0, 'isUnsafe': False}],
                'recs': [{'name': rec, 'levelParams': [], 'type': marker, 'all': [ind], 'numParams': 0,
                          'numIndices': 0, 'numMotives': 0, 'numMinors': 0,
                          'rules': [{'ctor': ctor, 'nfields': 0, 'rhs': rhs}], 'k': False, 'isUnsafe': False}]}})
            # Mention the recursor in the selected type so its entire metadata is included.
            selected = data.expr('app', {'fn': data.const(prefix + '.Marker.rec'), 'arg': marker})
            target = prefix + '.result'; data.thm(target, selected, proof)
            return semantics(data.export(), target, base.constants)
        left = construct('B_' + 'a'*64); right = construct('B_' + 'b'*64)
        self.assertEqual(left[0], right[0]); self.assertEqual(left[1], right[1])
        self.assertNotIn('B_', left[0])

    def test_universe_parameter_spelling_does_not_reroll_statement_identity(self):
        def construct(parameter):
            data = Fixture(); _, proof = data.base(); base = data.export()
            param = data.name(parameter); data.rows.append({'il': 1, 'param': param})
            typ = data.expr('sort', 1); target = 'B_' + 'a'*64 + '.result'
            data.rows.append({'thm': {'name': data.name(target), 'levelParams': [param], 'type': typ,
                                      'value': proof, 'all': []}})
            return semantics(data.export(), target, base.constants)
        left = construct('u'); right = construct('v')
        self.assertEqual(left[0], right[0]); self.assertEqual(left[1], right[1])

    def test_global_and_wrapped_definition_order_uses_normalized_names(self):
        def construct(prefix):
            data = Fixture(); ty, proof = data.base(); base = data.export()
            prop = data.expr('sort', 0)
            for alias in [prefix + '.Meaning', 'B_b.GlobalMeaning']:
                data.rows.append({'def': {'name': data.name(alias), 'levelParams': [], 'type': prop,
                    'value': ty, 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
            typ = data.expr('app', {'fn': data.const(prefix + '.Meaning'), 'arg': data.const('B_b.GlobalMeaning')})
            target = prefix + '.result'; data.thm(target, typ, proof)
            return semantics(data.export(), target, base.constants)
        left = construct('B_' + 'a'*64); right = construct('B_' + 'c'*64)
        self.assertEqual(left[0], right[0]); self.assertEqual(left[1], right[1])

    def test_binder_elaboration_metadata_is_not_a_different_kernel_statement(self):
        def construct(info):
            data = Fixture(); ty, proof = data.base()
            typ = data.expr('forallE', {'name': data.name('x'), 'type': ty, 'body': ty, 'binderInfo': info})
            value = data.expr('lam', {'name': data.name('x'), 'type': ty, 'body': proof, 'binderInfo': info})
            data.thm('libraryTheorem', typ, value)
            return data.export()
        implicit, explicit = construct('implicit'), construct('default')
        compare_baseline(implicit, explicit)
        self.assertEqual(implicit.constants[qualified('libraryTheorem')], explicit.constants[qualified('libraryTheorem')])
        # This does not permit an actual change to the elaborated type/body.
        explicit.constants[qualified('libraryTheorem')]['type'] = explicit.constants[qualified('True')]['type']
        with self.assertRaisesRegex(ValueError, 'changed trusted declaration'): compare_baseline(implicit, explicit)

    def test_canonical_statement_bound_preserves_large_semantics_without_truncation(self):
        def construct(name_length, copies):
            data = Fixture(); ty, proof = data.base(); base = data.export()
            alias = 'B_' + 'a'*64 + '.' + 'x'*name_length
            prop = data.expr('sort', 0)
            data.rows.append({'def': {'name': data.name(alias), 'levelParams': [], 'type': prop,
                'value': ty, 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
            alias_expr = data.const(alias); typ = alias_expr
            for _ in range(copies):
                typ = data.expr('forallE', {'name': data.name('x'), 'type': alias_expr, 'body': typ, 'binderInfo': 'default'})
            target = 'B_' + 'a'*64 + '.result'; data.thm(target, typ, proof)
            return semantics(data.export(), target, base.constants)
        statement, _, _, canonical = construct(2500, 1)
        self.assertGreater(len(statement.encode('utf-8')), 4000)
        self.assertLessEqual(len(statement.encode('utf-8')), 32768)
        self.assertTrue(statement.endswith(' := True'))
        self.assertEqual(len(canonical['definitions'][0]['name'][-1]), 2500)
        with self.assertRaisesRegex(ValueError, '32768-byte'):
            construct(8000, 4)

    def test_statement_limit_counts_only_separators_present_in_output(self):
        target = 'B_' + 'a' * 64 + '.result'
        for levels in ([], [0], [0, 0], [0, 0, 0, 0]):
            suffix = '.{' + ','.join('0' for _ in levels) + '}' if levels else ''
            prefix, ending = 'theorem : (app ', suffix + ' (Sort 0))'
            for size in (32768, 32769):
                with self.subTest(levels=len(levels), size=size):
                    namespace = ('A' * 8000 + '.') * 4
                    name = namespace + 'x' * (size - len(prefix + namespace + ending))
                    data = Fixture()
                    _, proof = data.base()
                    constant = data.expr('const', {'name': data.name(name), 'us': levels})
                    typ = data.expr('app', {'fn': constant, 'arg': data.expr('sort', 0)})
                    data.thm(target, typ, proof)
                    env = data.export()
                    if size == 32768:
                        statement = semantics(env, target, {qualified(name)})[0]
                        self.assertEqual(statement, prefix + name + ending)
                    else:
                        with self.assertRaisesRegex(ValueError, '32768-byte'):
                            semantics(env, target, {qualified(name)})

    def legacy_c(self):
        raw = (ROOT / 'tests/fixtures/full-lean/c-legacy.json').read_bytes()
        return {'bytes': raw, 'bundle_hash': sha(raw), 'bundle': parse_bundle(raw)}

    def test_historical_port_is_bound_to_exact_bytes_and_changes_only_proof(self):
        item = self.legacy_c(); before = copy.deepcopy(item)
        compiled, report = compilation_bundle(item)
        self.assertEqual(item, before)
        self.assertEqual({k:v for k,v in compiled.items() if k != 'proof'},
                         {k:v for k,v in item['bundle'].items() if k != 'proof'})
        self.assertEqual(sha(compiled['proof'].encode()), report['compiled_proof_hash'])
        self.assertEqual(sha(item['bundle']['proof'].encode()), report['original_proof_hash'])
        self.assertEqual(report['manifest_hash'], MANIFEST_HASH)
        self.assertEqual(set(applied_adapters([item])), {item['bundle_hash']})

    def test_historical_port_rejects_claim_mutation_under_known_hash(self):
        for field in ('statement', 'proof'):
            item = self.legacy_c(); item['bundle'][field] += ' '
            with self.assertRaisesRegex(ValueError, 'exact original bundle bytes'): compilation_bundle(item)

    def test_unknown_or_modern_bundles_never_receive_historical_port(self):
        item = self.legacy_c(); item['bytes'] += b'\n'; item['bundle_hash'] = sha(item['bytes'])
        compiled, report = compilation_bundle(item)
        self.assertIsNone(report); self.assertIs(compiled, item['bundle'])
        item = self.legacy_c(); item['bundle'] = parse_bundle(bundle())
        self.assertIsNone(compilation_bundle(item)[1])

    def test_legacy_declarations_disable_auto_implicit(self):
        raw = (ROOT/'tests/fixtures/full-lean/a-legacy.json').read_bytes()
        source, _ = assemble([{'bytes':raw,'bundle_hash':sha(raw),'bundle':parse_bundle(raw)}])
        self.assertIn(b'set_option autoImplicit false\nnamespace B_', source)

    def test_containers_have_no_network_secrets_or_host_write_mount(self):
        command = verifier.docker_command(Path('/tmp/test'), 'sha256:' + 'a'*64, 'test', ['leanchecker'], False)
        for flag in ['--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534']:
            self.assertIn(flag, command)
        self.assertIn('/tmp/test:/input:ro', command)
        self.assertFalse(any('/workspace' in item for item in command))
        self.assertFalse(any('GITHUB_TOKEN' in item or 'PRIVATE_KEY' in item for item in command))

    def test_v7_bundle_prefixes_imports_and_direct_dependencies_preserve_v6_limits(self):
        v7_imports = [
            'Mathlib.Data.Nat.Basic',
            'EthLib.Cryptography.Proofs.Xmss.Unforgeability.MultiKey',
            'VCVio.OracleComp.QueryBound',
            'QuantumFoundations.Basic',
            'PolyFun.Basic',
            'CompPoly.Fields.Binary.BF64',
            'FastFields.FieldWords',
            'Statement.Theorems',
            'Common.Transfer',
            'LeanXmss.Codec',
            'XmssSecurity.Rpm',
            'Sphincs.Security',
            'FORS.Scheme.RandomOracle',
            'LeanDa.End',
            'OptimalOTS.OracleAlgorithm',
            'PnpTrunk.Epoch_1.B_' + 'a' * 64,
        ]
        raw_v7 = bundle(imports=v7_imports)
        with self.assertRaisesRegex(ValueError, 'Mathlib'):
            parse_bundle(raw_v7)
        self.assertEqual(parse_bundle(raw_v7, policy_version=7)['imports'], v7_imports)

        extra_v7 = ['PqDas.Defs', 'LeanVM.Parameters.Field', 'RiscvZkvm.Rv64']
        self.assertEqual(parse_bundle(bundle(imports=extra_v7), policy_version=7)['imports'], extra_v7)

        sixteen = [f'EthLib.Mod{i}' for i in range(16)]
        self.assertEqual(len(parse_bundle(bundle(imports=sixteen), policy_version=7)['imports']), 16)
        with self.assertRaisesRegex(ValueError, 'sixteen'):
            parse_bundle(bundle(imports=sixteen + ['EthLib.Mod16']), policy_version=7)

        for forbidden in ['EthLib', 'VCVio', 'PnpTrunk', 'Statement', 'OptimalOTS', 'Lean.Expr', 'System.IO', 'Extern.SHA256', 'Cslib.Basic']:
            with self.assertRaises(ValueError):
                parse_bundle(bundle(imports=[forbidden]), policy_version=7)

        eight_deps = [{'id': f'dep-{i}', 'bundle_hash': f'{i:064x}'} for i in range(1, 9)]
        with self.assertRaisesRegex(ValueError, 'four direct'):
            parse_bundle(bundle(dependencies=eight_deps[:5]), policy_version=6)
        self.assertEqual(len(parse_bundle(bundle(dependencies=eight_deps), policy_version=7)['dependencies']), 8)
        with self.assertRaisesRegex(ValueError, 'eight direct'):
            parse_bundle(bundle(dependencies=eight_deps + [{'id': 'dep-9', 'bundle_hash': '9' * 64}]), policy_version=7)

    def test_v7_closure_depth_imported_bytes_and_imports_preserve_v6(self):
        with tempfile.TemporaryDirectory() as temp:
            root_dir = Path(temp)
            chain = []
            for idx in range(16):
                deps = [{'id': chain[-1]['id'], 'bundle_hash': chain[-1]['bundle_hash']}] if chain else []
                raw = bundle(imports=[f'EthLib.Layer{idx}', f'VCVio.Layer{idx}', f'PolyFun.Layer{idx}'], dependencies=deps)
                path = root_dir / f'dep-{idx}.json'; path.write_bytes(raw)
                chain.append({'id': f'dep-{idx}', 'bundle_hash': sha(raw), 'artifact_hash': sha(raw), 'path': str(path)})
            top = bundle(imports=['Mathlib.Data.Nat.Basic'], dependencies=[{'id': chain[-1]['id'], 'bundle_hash': chain[-1]['bundle_hash']}])
            manifest = (json.dumps({'version': 1, 'artifacts': chain}, indent=2) + '\n').encode()
            with self.assertRaises(ValueError):
                load_closure(top, manifest, policy_version=6)
            parsed_root, artifacts, order = load_closure(top, manifest, policy_version=7)
            self.assertEqual(len(order), 16)
            assembled, all_imports = assemble([artifacts[k] for k in order] + [parsed_root], policy_version=7)
            self.assertEqual(len(all_imports), 50)  # Init + 49 unique imports (>32 v6 cap, <=96 v7 cap)
            with self.assertRaisesRegex(ValueError, 'Closure import bound'):
                assemble([artifacts[k] for k in order] + [parsed_root], policy_version=6)

            # Depth 17 fails under v7.
            extra_raw = bundle(dependencies=[{'id': chain[-1]['id'], 'bundle_hash': chain[-1]['bundle_hash']}])
            extra_path = root_dir / 'dep-16.json'; extra_path.write_bytes(extra_raw)
            chain17 = chain + [{'id': 'dep-16', 'bundle_hash': sha(extra_raw), 'artifact_hash': sha(extra_raw), 'path': str(extra_path)}]
            top17 = bundle(dependencies=[{'id': 'dep-16', 'bundle_hash': sha(extra_raw)}])
            with self.assertRaisesRegex(ValueError, 'depth|path'):
                load_closure(top17, (json.dumps({'version': 1, 'artifacts': chain17}, indent=2) + '\n').encode(), policy_version=7)

    def test_v7_supports_250kb_source_and_256kb_bundle_while_preserving_v6(self):
        big_source = 'namespace BigV7\n-- ' + ('a' * 120000) + '\ntheorem result : True := by trivial\nend BigV7'
        big_raw = bundle(source=big_source, imports=['EthLib.Execution.Proofs.Transactions.ProofFrame'])
        self.assertGreater(len(big_raw), 65536)
        self.assertLessEqual(len(big_raw), 262144)
        with self.assertRaisesRegex(ValueError, '32768'):
            parse_bundle(big_raw, policy_version=6)
        parsed = parse_bundle(big_raw, policy_version=7)
        self.assertEqual(parsed['theorem'], 'Contribution.result')

        with tempfile.TemporaryDirectory() as temp:
            root_dir = Path(temp)
            dep_path = root_dir / 'big-dep.json'
            dep_path.write_bytes(big_raw)
            manifest = (json.dumps({'version': 1, 'artifacts': [
                {'id': 'dep-big', 'bundle_hash': sha(big_raw), 'artifact_hash': sha(big_raw), 'path': str(dep_path)}
            ]}, indent=2) + '\n').encode()
            child = bundle(
                source='namespace Child\n-- ' + ('b' * 70000) + '\ntheorem result : True := by trivial\nend Child',
                imports=['EthLib.Base'],
                dependencies=[{'id': 'dep-big', 'bundle_hash': sha(big_raw)}],
            )
            _, artifacts, order = load_closure(child, manifest, policy_version=7)
            self.assertEqual(order, ['dep-big'])
            self.assertEqual(artifacts['dep-big']['bundle_hash'], sha(big_raw))

        over_source = bundle(source='namespace TooBig\n-- ' + ('a' * 250001) + '\ntheorem result : True := by trivial\nend TooBig')
        with self.assertRaisesRegex(ValueError, 'source|262144'):
            parse_bundle(over_source, policy_version=7)
        over_bundle = bundle(source='namespace PadJson\n' + ('\n' * 15000) + '-- ' + ('x' * 234000) + '\ntheorem result : True := by trivial\nend PadJson')
        self.assertGreater(len(over_bundle), 262144)
        with self.assertRaisesRegex(ValueError, '262144'):
            parse_bundle(over_bundle, policy_version=7)

    def test_dependency_constants_must_be_subset_of_candidate_export(self):
        baseline, dependency, dep_target = self.fixture('B_' + 'b' * 64)
        extra_data = Fixture(); ty, proof = extra_data.base()
        extra_data.thm(dep_target, ty, proof)
        extra_data.thm('B_' + 'b' * 64 + '.unexportedInCandidate', ty, proof)
        dep_with_extra = extra_data.export()
        cand_data = Fixture(); ty2, proof2 = cand_data.base()
        cand_data.thm(dep_target, ty2, proof2)
        cand_data.thm('B_' + 'a' * 64 + '.Contribution.result', ty2, cand_data.const(dep_target))
        # v6 default (check_subset=False) preserves commit 5318706 behavior; v7 (check_subset=True) rejects.
        compare_baseline(cand_data.export(), baseline, [dep_with_extra])
        with self.assertRaisesRegex(ValueError, 'absent from kernel-checked candidate export'):
            compare_baseline(cand_data.export(), baseline, [dep_with_extra], check_subset=True)

    def test_namespace_confinement_blocks_upstream_spoofing_and_allows_private_bundle_decls(self):
        base_data = Fixture(); ty, proof = base_data.base(); baseline = base_data.export()
        prefix = 'B_' + 'a' * 64
        dep_prefix = 'B_' + 'b' * 64
        target = prefix + '.Contribution.result'

        # v6 default (policy_version=6, expected_prefix=None) preserves commit 5318706 behavior.
        v6_root_data = copy.deepcopy(base_data)
        v6_root_data.thm('GlobalHelper', ty, proof)
        v6_root_data.thm(target, ty, proof)
        audit(v6_root_data.export(), baseline, target, ALLOWED_AXIOMS, policy_version=6)

        for spoof in ['EthLib.Cryptography.FakeGoal', 'XmssSecurity.HashSpec', 'GlobalSpoof',
                      '_private.Candidate.0.EthLib.Spoof', prefix, dep_prefix + '.Injected']:
            spoof_data = copy.deepcopy(base_data)
            if spoof.startswith('_private.'):
                n = ('_private', 'Candidate', 0, 'EthLib', 'Spoof')
                idx = spoof_data.name(n)
                spoof_data.rows.append({'thm': {'name': idx, 'levelParams': [], 'type': ty, 'value': proof, 'all': []}})
            elif spoof == prefix:
                spoof_data.thm(prefix, ty, proof)
            else:
                spoof_data.thm(spoof, ty, proof)
            spoof_data.thm(target, ty, proof)
            with self.assertRaisesRegex(ValueError, 'outside bundle namespace|Exact bundle namespace prefix'):
                audit(spoof_data.export(), baseline, target, ALLOWED_AXIOMS, policy_version=7, expected_prefix=prefix)

        # Even with a valid dependency export in `dependency_exports`, root cannot declare a new constant in dep_prefix.
        dep_data = copy.deepcopy(base_data)
        dep_thm = dep_prefix + '.Contribution.result'
        dep_data.thm(dep_thm, ty, proof)
        dep_env = dep_data.export()
        cross_data = copy.deepcopy(dep_data)
        cross_data.thm(dep_prefix + '.Injected', ty, proof)
        cross_data.thm(target, ty, cross_data.const(dep_thm))
        with self.assertRaisesRegex(ValueError, 'Untrusted declaration outside bundle namespace'):
            audit(cross_data.export(), baseline, target, ALLOWED_AXIOMS, [dep_env], expected_prefix=prefix)

        # Legitimate Lean 4.36 private declaration inside Candidate + B_<hash> passes.
        ok_data = copy.deepcopy(base_data)
        priv_idx = ok_data.name(('_private', 'Candidate', 0, prefix, 'helper'))
        ok_data.rows.append({'thm': {'name': priv_idx, 'levelParams': [], 'type': ty, 'value': proof, 'all': []}})
        ok_data.thm(target, ty, ok_data.expr('const', {'name': priv_idx, 'us': []}))
        _, reachable, axioms = audit(ok_data.export(), baseline, target, ALLOWED_AXIOMS, expected_prefix=prefix)
        self.assertEqual(axioms, [])
        self.assertIn(('_private', 'Candidate', 0, prefix, 'helper'), reachable)

    def test_v6_resource_caps_and_kernel_cli_unchanged_while_v7_raises_bounded_caps(self):
        # Exact v6 constants vs v7 constants (consistent with 4g vs 8g RAM).
        self.assertEqual(MAX_EXPORT, 256 * 1024 * 1024)
        self.assertEqual(MAX_NODES, 2_000_000)
        self.assertEqual(verifier.MAX_TOTAL_EXPORT, 512 * 1024 * 1024)
        self.assertEqual(V7_MAX_EXPORT, 384 * 1024 * 1024)
        self.assertEqual(V7_MAX_NODES, 6_000_000)
        self.assertEqual(verifier.V7_MAX_TOTAL_EXPORT, 3072 * 1024 * 1024)

        # Node bound enforcement is real, not just a constant.
        small_env = Export(max_nodes=2)
        small_env.intern(('sort', small_env.levels[0]))
        with self.assertRaisesRegex(ValueError, 'Serialized proof node bound'):
            small_env.intern(('bvar', 0))

        # Docker flags: v6 gets 4g/256MiB and rejects repo@sha256:, v7 gets 8g/384MiB and accepts repo@sha256:.
        cmd_v6 = verifier.docker_command(Path('/tmp/t'), 'sha256:' + 'a' * 64, 'c6', ['leanchecker'])
        self.assertIn('--memory=4g', cmd_v6)
        self.assertIn('--memory-swap=4g', cmd_v6)
        self.assertIn('--ulimit=fsize=268435456:268435456', cmd_v6)
        with self.assertRaisesRegex(ValueError, 'Pinned full Lean Docker image'):
            verifier.docker_command(Path('/tmp/t'), 'ghcr.io/org/img@sha256:' + 'a' * 64, 'c6', ['leanchecker'], policy_version=6)

        cmd_v7 = verifier.docker_command(Path('/tmp/t'), 'ghcr.io/org/img@sha256:' + 'a' * 64, 'c7', ['leanchecker'], policy_version=7)
        self.assertIn('--memory=8g', cmd_v7)
        self.assertIn('--memory-swap=8g', cmd_v7)
        self.assertIn('--ulimit=fsize=402653184:402653184', cmd_v7)

        # Kernel CLI: v6 runs con-leche/con-ron WITHOUT --jobs=2; v7 adds --jobs=2.
        for pv, expect_jobs in [(6, False), (7, True)]:
            seen_cmds = []
            orig_run = verifier.run_container
            try:
                verifier.run_container = lambda inp, img, cmd, out, dl, **kw: (seen_cmds.append((cmd, kw.get('policy_version'))), out.write_bytes(b''))
                with tempfile.TemporaryDirectory() as td:
                    td = Path(td); exp = td / 'e.ndjson'; exp.write_bytes(b'{}')
                    verifier.verify_kernels(exp, 'sha256:' + 'a' * 64, td, 1e12, policy_version=pv)
            finally:
                verifier.run_container = orig_run
            self.assertEqual(len(seen_cmds), 6)
            self.assertTrue(all(ver == pv for _, ver in seen_cmds))
            if expect_jobs:
                self.assertEqual(seen_cmds[4][0], ['/opt/lean/bin/con-leche', '--jobs=2', '/input/proof.ndjson'])
                self.assertEqual(seen_cmds[5][0], ['/opt/lean/bin/con-ron', '--jobs=2', '/input/proof.ndjson'])
            else:
                self.assertEqual(seen_cmds[4][0], ['/opt/lean/bin/con-leche', '/input/proof.ndjson'])
                self.assertEqual(seen_cmds[5][0], ['/opt/lean/bin/con-ron', '/input/proof.ndjson'])

    def test_v7_blocks_statement_laundering_through_proof_only_dependency_definitions(self):
        with tempfile.TemporaryDirectory() as temp:
            inp = Path(temp)
            dep_hash = 'b' * 64
            root_hash = 'a' * 64
            dep_prefix = 'B_' + dep_hash
            root_prefix = 'B_' + root_hash
            dep_thm = dep_prefix + '.Contribution.result'
            root_thm = root_prefix + '.Contribution.result'
            disclosed_def = dep_prefix + '.DisclosedProp'
            hidden_goal = dep_prefix + '.HiddenGoal'

            base = Fixture(); ty, proof = base.base()
            prop = base.expr('sort', 0)
            for ax in ALLOWED_AXIOMS:
                base.rows.append({'axiom': {'name': base.name(ax), 'levelParams': [], 'type': ty, 'isUnsafe': False}})

            dep = copy.deepcopy(base)
            # DisclosedProp appears in dep's theorem type (seen by dep's jury).
            dep.rows.append({'def': {'name': dep.name(disclosed_def), 'levelParams': [], 'type': prop,
                                     'value': ty, 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
            # HiddenGoal appears ONLY inside dep's proof term via a discarded lambda ("P-anchoring").
            dep.rows.append({'def': {'name': dep.name(hidden_goal), 'levelParams': [], 'type': prop,
                                     'value': ty, 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
            discard = dep.expr('lam', {'name': dep.name('u'), 'type': prop, 'body': proof, 'binderInfo': 'default'})
            dep_proof = dep.expr('app', {'fn': discard, 'arg': dep.const(hidden_goal)})
            dep.thm(dep_thm, dep.const(disclosed_def), dep_proof)

            cand = copy.deepcopy(dep)
            # Root states: DisclosedProp -> (HiddenGoal -> True)
            inner = cand.expr('forallE', {'name': cand.name('h2'), 'type': cand.const(hidden_goal), 'body': ty, 'binderInfo': 'default'})
            outer = cand.expr('forallE', {'name': cand.name('h1'), 'type': cand.const(disclosed_def), 'body': inner, 'binderInfo': 'default'})
            lam_inner = cand.expr('lam', {'name': cand.name('h2'), 'type': cand.const(hidden_goal), 'body': proof, 'binderInfo': 'default'})
            lam_outer = cand.expr('lam', {'name': cand.name('h1'), 'type': cand.const(disclosed_def), 'body': lam_inner, 'binderInfo': 'default'})
            cand.thm(root_thm, outer, lam_outer)

            for fname, rows in [('baseline.ndjson', base.rows), ('dependency-0.ndjson', dep.rows), ('candidate.ndjson', cand.rows)]:
                (inp / fname).write_text(''.join(json.dumps(r) + '\n' for r in rows))

            plan = {
                'policy_version': 7,
                'bundle_hash': root_hash,
                'theorem': root_thm,
                'primitives': [],
                'dependencies': [{'id': 'dep-0', 'bundle_hash': dep_hash, 'theorem': dep_thm, 'file': 'dependency-0.ndjson', 'ancestors': []}],
                'direct': [],
            }
            report = audit_driver.run(plan, base=inp)
            # HiddenGoal was NEVER in dep-0's statement, so root's statement MUST render HiddenGoal's full body!
            self.assertIn(f'def {hidden_goal} : (Sort 0) := True', report['formal_statement'])
            # DisclosedProp WAS in dep-0's verified statement, so it is referenced without re-expanding its body.
            self.assertNotIn(f'def {disclosed_def}', report['formal_statement'])
            self.assertEqual(report['export_closure_hash'], bundle_closure_hash(cand.export(), root_prefix))
            self.assertEqual(report['dependency_export_closure_hashes']['dep-0'], bundle_closure_hash(dep.export(), dep_prefix))

    def test_audit_driver_recomputes_dependency_axioms_from_candidate(self):
        with tempfile.TemporaryDirectory() as temp:
            inp = Path(temp)
            dep_hash = 'b' * 64
            root_hash = 'a' * 64
            dep_prefix = 'B_' + dep_hash
            root_prefix = 'B_' + root_hash
            dep_thm = dep_prefix + '.Contribution.result'
            root_thm = root_prefix + '.Contribution.result'

            base = Fixture(); ty, proof = base.base()
            for ax in ALLOWED_AXIOMS:
                base.rows.append({'axiom': {'name': base.name(ax), 'levelParams': [], 'type': ty, 'isUnsafe': False}})

            dep_own = copy.deepcopy(base)
            dep_own.thm(dep_thm, ty, dep_own.const('propext'))

            dep_realized = copy.deepcopy(dep_own)
            dep_realized.thm(dep_prefix + '.Contribution.depRec_eq_1', ty, proof)

            cand = copy.deepcopy(dep_realized)
            cand.thm(root_thm, ty, cand.const(dep_thm))

            def write_ndjson(name, rows):
                (inp / name).write_text(''.join(json.dumps(r) + '\n' for r in rows))

            write_ndjson('baseline.ndjson', base.rows)
            write_ndjson('dependency-0.ndjson', dep_own.rows)
            write_ndjson('dependency-0-realized.ndjson', dep_realized.rows)
            write_ndjson('candidate.ndjson', cand.rows)

            # 1. Default v6 plan: exact 5318706 behavior & 7-key output.
            v6_plan = {
                'theorem': root_thm,
                'primitives': [],
                'dependencies': [{'id': 'dep-0', 'theorem': dep_thm, 'file': 'dependency-0.ndjson', 'ancestors': []}],
                'direct': [{'id': 'dep-0', 'theorem': dep_thm}],
            }
            v6_report = audit_driver.run(v6_plan, base=inp)
            self.assertEqual(v6_report['declaration_axioms'][dep_thm], ['propext'])
            self.assertEqual(v6_report['declaration_axioms'][root_thm], ['propext'])
            self.assertEqual(v6_report['proof_body_uses'], ['dep-0'])
            self.assertNotIn('export_closure_hash', v6_report)

            # 2. v7 plan with realized_file: dependency_export_closure_hashes binds own_env while candidate matches realized_env!
            v7_plan = {
                'policy_version': 7,
                'bundle_hash': root_hash,
                'theorem': root_thm,
                'primitives': [],
                'dependencies': [{
                    'id': 'dep-0', 'bundle_hash': dep_hash, 'theorem': dep_thm,
                    'file': 'dependency-0.ndjson', 'realized_file': 'dependency-0-realized.ndjson',
                    'ancestors': [],
                }],
                'direct': [{'id': 'dep-0', 'theorem': dep_thm}],
            }
            v7_report = audit_driver.run(v7_plan, base=inp)
            self.assertEqual(v7_report['declaration_axioms'][dep_thm], ['propext'])
            self.assertEqual(v7_report['dependency_export_closure_hashes']['dep-0'],
                             bundle_closure_hash(dep_own.export(), dep_prefix))
            self.assertNotEqual(bundle_closure_hash(dep_own.export(), dep_prefix),
                                bundle_closure_hash(dep_realized.export(), dep_prefix))

    def test_backfill_default_only_prints_commands(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            entry = {'status': 'credited', 'evidenceKind': 'formal', 'id': 'pr-8-' + 'a' * 12 + '-' + 'b' * 12}
            source = path / 'index.json'
            source.write_text(json.dumps({'entries': [entry, {**entry, 'status': 'invalid'}]}))
            run = subprocess.run([sys.executable, '-B', str(ROOT / 'scripts/backfill-intake.py'),
                                  '--repo', str(path / 'no-git-required'), '--evidence', str(path)],
                                 check=True, capture_output=True, text=True)
            self.assertIn('1 credited formal records', run.stdout)
            self.assertIn('--record ' + entry['id'] + ' --run', run.stdout)
            self.assertEqual(list(path.iterdir()), [source])

    def test_intake_unavailable_on_process_failure_timeout_and_invalid_output(self):
        compiler = verifier.RootCompiler(None)
        compiler.paused = True
        root = {'bundle_hash': 'a' * 64, 'bundle': {'version': 2, 'theorem': 'result'}}
        h = 'c' * 64
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'probe.json'
            deadline = time.monotonic() + 120
            target = json.dumps({'statement_hash': h, 'target': {'roots': {}, 'declarations': [], 'truncated': False}}).encode()
            for failure in [OSError('crash'), ValueError('bad output'), subprocess.TimeoutExpired('docker', 1)]:
                with patch.object(verifier, 'process', side_effect=failure):
                    self.assertIsNone(compiler.observe(root, h, path, deadline))
            with patch.object(verifier, 'process'):
                for data in [b'{}', b'[]', b'[]\n{}', b'null', b'\xff', target + b'\n',
                             target + b'\n{"parts":null}\n', target + b'\ninvalid\n']:
                    path.write_bytes(data)
                    self.assertIsNone(compiler.observe(root, h, path, deadline))
            path.write_bytes(target + b'\n')
            with patch.object(verifier, 'process', side_effect=[None, ValueError('probe crashed')]):
                self.assertIsNone(compiler.observe(root, h, path, deadline))

    def test_intake_deadline_is_shared_by_unpause_and_probe_in_each_mode(self):
        compiler = verifier.RootCompiler(None)
        compiler.paused = True
        root = {'bundle_hash': 'a' * 64, 'bundle': {'version': 2, 'theorem': 'result'}}
        h = 'c' * 64
        target = {'statement_hash': h, 'target': {'roots': {'Init': 1}, 'declarations': [], 'truncated': False}}
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'probe.json'
            for mode in ('off', 'report', 'enforce'):
                for setting, deadline, expected in [('', 300, 190), ('bad', 300, 190), ('inf', 300, 190),
                                                    ('0.5', 300, 100.5), ('90', 140, 134)]:
                    with self.subTest(mode=mode, setting=setting, deadline=deadline), patch.dict(os.environ, {
                            'OPEN_INTAKE_TRIVIAL': mode, 'OPEN_INTAKE_PROBE_SECONDS': setting}), patch.object(
                            verifier.time, 'monotonic', return_value=100), patch.object(
                            verifier, 'process', side_effect=[None, verifier.StageTimeout('cap')]) as run:
                        path.write_bytes(json.dumps(target).encode() + b'\n{"parts":')
                        self.assertEqual(compiler.observe(root, h, path, deadline), {**target, 'parts': None})
                        self.assertEqual([call.args[2] for call in run.call_args_list], [expected, expected])
                        self.assertIn('PNP_TRIVIAL=' + ('off' if mode == 'off' else 'report'), run.call_args.args[0])

    def test_intake_cap_stops_a_running_process_and_requires_a_complete_target(self):
        compiler = verifier.RootCompiler(None)
        compiler.paused = True
        h = 'c' * 64
        root = {'bundle_hash': 'a' * 64, 'bundle': {'version': 2, 'theorem': 'result'}}
        target = {'statement_hash': h, 'target': {'roots': {}, 'declarations': [], 'truncated': False}}
        process = verifier.process
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {'OPEN_INTAKE_PROBE_SECONDS': '1',
                                                                           'OPEN_INTAKE_TRIVIAL': 'enforce'}):
            for newline in (True, False):
                def run(command, path, deadline, maximum):
                    if command[1] == 'exec':
                        # Stand in for a stalled Lean process with a flushed or torn target line.
                        writer = 'import sys,time; sys.stdout.write(sys.argv[1]); sys.stdout.flush(); time.sleep(20)'
                        data = json.dumps(target) + ('\n' if newline else '')
                        process([sys.executable, '-c', writer, data], path, deadline, maximum)

                with patch.object(verifier, 'process', side_effect=run):
                    start = time.monotonic()
                    result = compiler.observe(root, h, Path(temp) / str(newline), start + 120)
                    self.assertLess(time.monotonic() - start, 5)
                    self.assertEqual(result, {**target, 'parts': None} if newline else None)

    def test_probe_rejects_mismatched_hash_and_malformed_diagnostic_counts(self):
        h = 'c' * 64
        probe = {'statement_hash': h, 'target': {'roots': {}, 'declarations': [], 'truncated': False},
                 'parts': {'total': 1, 'fallen': 1, 'by_tactic': {'rfl': 1}}}
        self.assertEqual(verifier.validate_intake_probe(probe, h), probe)
        with self.assertRaises(ValueError):
            verifier.validate_intake_probe(probe, 'a' * 64)
        for parts in [{'total': 1, 'fallen': 2, 'by_tactic': {'rfl': 2}},
                      {'total': 2, 'fallen': 1, 'by_tactic': {'other': 1}}]:
            with self.assertRaises(ValueError):
                verifier.validate_intake_probe({**probe, 'parts': parts}, h)

    def test_v7_policy_validation_and_skip_dependency_kernels(self):
        with tempfile.TemporaryDirectory() as temp:
            root_dir = Path(temp)
            pinned_image = 'ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:' + 'd' * 64
            policy = {
                'version': 7, 'problem': 'post-quantum-signatures',
                'repository': 'MuncleUscles/post-quantum-signatures', 'branch': 'research',
                'objective': 'Formal post-quantum signature security bounds over EthLib.',
                'toolchain': 'lean4:4.36.0', 'allowed_axioms': ALLOWED_AXIOMS, 'admission': 'open',
                'notes': 'Isolated serialized proof validation with pinned EthLib.',
                'mathlib': {'repository': 'leanprover-community/mathlib4', 'commit': MATHLIB_COMMIT},
                'libraries': copy.deepcopy(V7_LIBRARIES),
                'image': pinned_image,
                'checker': 'serialized-kernels-v1',
            }
            pol_file = root_dir / 'policy.json'
            pol_file.write_text(json.dumps(policy, indent=2) + '\n')
            dep_raw = bundle(imports=['EthLib.Cryptography.Xmss.Constants'])
            dep_file = root_dir / 'dep.json'; dep_file.write_bytes(dep_raw)
            manifest = root_dir / 'deps.json'
            manifest.write_text(json.dumps({'version': 1, 'artifacts': [
                {'id': 'dep-0', 'bundle_hash': sha(dep_raw), 'artifact_hash': sha(dep_raw), 'path': str(dep_file)}
            ]}, indent=2) + '\n')
            cand_raw = bundle(imports=['EthLib.Cryptography.Proofs.Xmss.Unforgeability.MultiKey'],
                              dependencies=[{'id': 'dep-0', 'bundle_hash': sha(dep_raw)}])
            cand_file = root_dir / 'cand.json'; cand_file.write_bytes(cand_raw)
            args = types.SimpleNamespace(
                policy=str(pol_file), policy_hash=sha(pol_file.read_bytes()),
                bundle=str(cand_file), dependencies=str(manifest),
                repository=policy['repository'], head='a'*40, base='b'*40, protocol_commit='c'*40,
                lean=None, syntax_only=True,
            )
            syn = verifier.verify(args)
            self.assertEqual(syn['result'], 'syntax-pass')

            # Mutated library commit is rejected.
            bad_policy = copy.deepcopy(policy)
            bad_policy['libraries'][0]['commit'] = '0' * 40
            bad_file = root_dir / 'bad-policy.json'
            bad_file.write_text(json.dumps(bad_policy, indent=2) + '\n')
            bad_args = copy.copy(args); bad_args.policy = str(bad_file); bad_args.policy_hash = sha(bad_file.read_bytes())
            with self.assertRaisesRegex(ValueError, 'Pinned v7 upstream libraries'):
                verifier.policy_input(bad_args)

            # Verify v7 passes check_kernels=False on deps, skips realized_file when UNCHANGED, checks all 14 Git commits,
            # binds policy['image'], while v6 passes check_kernels=True on deps and keeps exact v6 baseline-plan and report keys.
            calls, baseline_plans, audit_plans = [], [], []
            orig_export = verifier.export_candidate
            orig_run = verifier.run_container
            orig_env = os.environ.get('TRUSTED_LEAN_IMAGE')
            os.environ['TRUSTED_LEAN_IMAGE'] = pinned_image
            try:
                module_runs = []

                def fake_export(items, image, stage_dir, deadline, maximum=None, policy_version=6, check_kernels=True):
                    calls.append((stage_dir.name, policy_version, check_kernels, maximum))
                    out = stage_dir / 'proof.ndjson'; out.write_bytes(b'{"meta":{}}\n' if policy_version >= 7 else b'x' * 100)
                    src, imps = assemble(items, policy_version=policy_version)
                    return out, src, imps

                def fake_run(directory, image, command, output, deadline, maximum=verifier.MAX_LOG, writable=False, trusted_code=False, policy_version=6):
                    if output.name == 'modules.frames':
                        # Stage-module container: one framed stdout, frames exactly as run.sh emits them.
                        script = (directory / 'run.sh').read_text()
                        module_runs.append(script)
                        self.assertNotIn('cand', ''.join(p.name for p in directory.rglob('*')))
                        with open(output, 'wb') as out:
                            for line in script.splitlines():
                                if line.startswith('emit '):
                                    data = b'{"meta":{}}\n' if line.split()[1].endswith('.ndjson') else b'olean'
                                    out.write(line.split()[1].encode() + b' ' + str(len(data)).encode() + b'\n' + data)
                    elif output.name == 'realized.ndjson':
                        raise AssertionError('realization must not run when no downstream export names extra B_<dep> declarations')
                    elif output.name == 'baseline.ndjson':
                        baseline_plans.append(json.loads((directory / 'baseline-plan.json').read_text()))
                        if policy_version == 7:
                            self.assertIn(verifier.ETHLIB_COMMIT, command[-1])
                            for pkg, rev in V7_MANIFEST_PINS:
                                self.assertIn(f'.lake/packages/{pkg} rev-parse HEAD)" = {rev}', command[-1])
                            for repo_dir, rev in V7_EXTRA_REPO_PINS:
                                self.assertIn(f'git -C {repo_dir} rev-parse HEAD)" = {rev}', command[-1])
                        else:
                            self.assertNotIn(verifier.ETHLIB_COMMIT, command[-1])
                        output.write_bytes(b'{}')
                    elif output.name == 'audit.json':
                        audit_plans.append(json.loads((directory / 'audit-plan.json').read_text()))
                        base_report = {
                            'formal_statement': 'theorem : True',
                            'statement_hash': '1' * 64,
                            'definition_closure_hash': '2' * 64,
                            'canonical_semantics': {'version': 1, 'type': '3' * 64, 'definitions': [], 'levelParams': []},
                            'axioms': [],
                            'proof_body_uses': ['dep-0'],
                            'declaration_axioms': {},
                        }
                        if policy_version >= 7:
                            base_report['export_closure_hash'] = '4' * 64
                            base_report['dependency_statement_hashes'] = {'dep-0': '5' * 64}
                            base_report['dependency_export_closure_hashes'] = {'dep-0': '6' * 64}
                        output.write_text(json.dumps(base_report))
                verifier.export_candidate = fake_export
                verifier.run_container = fake_run
                args.syntax_only = False
                res = verifier.verify(args)
                v7_calls = list(calls)

                # Wrong TRUSTED_LEAN_IMAGE vs policy['image'] is rejected.
                os.environ['TRUSTED_LEAN_IMAGE'] = 'sha256:' + 'e' * 64
                with self.assertRaisesRegex(ValueError, 'differs from policy image pin'):
                    verifier.verify(args)

                # Check v6 behavior on Mathlib-only dependency closure: check_kernels=True on dep-0,
                # baseline-plan has no policy_version and lists both candidate.ndjson and dependency-0.ndjson,
                # audit-plan has no policy_version, no v7 fields emitted.
                v6_pol = {
                    'version': 6, 'problem': 'p-vs-np', 'repository': 'MuncleUscles/p-vs-np', 'branch': 'research',
                    'objective': 'Open-ended mathematical progress toward P versus NP.',
                    'toolchain': 'lean4:4.36.0', 'allowed_axioms': ALLOWED_AXIOMS, 'admission': 'open',
                    'notes': 'Isolated serialized proof validation.',
                    'mathlib': {'repository': 'leanprover-community/mathlib4', 'commit': MATHLIB_COMMIT},
                    'checker': 'serialized-kernels-v1',
                }
                v6_pol_file = root_dir / 'policy-v6.json'; v6_pol_file.write_text(json.dumps(v6_pol, indent=2) + '\n')
                v6_dep = bundle(imports=['Mathlib.Data.Nat.Basic'])
                v6_dep_file = root_dir / 'dep-v6.json'; v6_dep_file.write_bytes(v6_dep)
                v6_man = root_dir / 'deps-v6.json'
                v6_man.write_text(json.dumps({'version': 1, 'artifacts': [
                    {'id': 'dep-0', 'bundle_hash': sha(v6_dep), 'artifact_hash': sha(v6_dep), 'path': str(v6_dep_file)}
                ]}, indent=2) + '\n')
                v6_cand = bundle(imports=['Mathlib.Data.Int.Basic'], dependencies=[{'id': 'dep-0', 'bundle_hash': sha(v6_dep)}])
                v6_cand_file = root_dir / 'cand-v6.json'; v6_cand_file.write_bytes(v6_cand)
                os.environ['TRUSTED_LEAN_IMAGE'] = 'sha256:' + 'f' * 64
                calls.clear()
                v6_args = types.SimpleNamespace(
                    policy=str(v6_pol_file), policy_hash=sha(v6_pol_file.read_bytes()),
                    bundle=str(v6_cand_file), dependencies=str(v6_man),
                    repository=v6_pol['repository'], head='a'*40, base='b'*40, protocol_commit='c'*40,
                    lean=None, syntax_only=False,
                )
                res_v6 = verifier.verify(v6_args)
            finally:
                verifier.export_candidate = orig_export
                verifier.run_container = orig_run
                if orig_env is None: os.environ.pop('TRUSTED_LEAN_IMAGE', None)
                else: os.environ['TRUSTED_LEAN_IMAGE'] = orig_env
            # Actual verifier envelopes from the same deterministic fixture at main de68e36.
            for version, result in [(6, res_v6), (7, res)]:
                expected = ROOT / f'tests/fixtures/full-lean/intake/main-verifier-v{version}.json'
                self.assertEqual((json.dumps(result, ensure_ascii=False, indent=2) + '\n').encode(), expected.read_bytes())
            # v7: dependency compiled once in the stage-module container (never re-exported per stage);
            # single-dependency root stays monolithic and is the only kernel-checked export.
            self.assertEqual([(c[0], c[1], c[2]) for c in v7_calls], [('candidate', 7, True)])
            self.assertEqual(v7_calls[0][3], 3072 * 1024 * 1024 - len(b'{"meta":{}}\n'))
            self.assertEqual(len(module_runs), 1)
            self.assertIn('lean --root=/input/src/Dep_0 --trust=0 -DmaxHeartbeats=2000000 -o /workspace/Dep_0.olean', module_runs[0])
            self.assertIn('/opt/lean/bin/leanexport Dep_0 -- B_', module_runs[0])
            self.assertNotIn('realized_file', audit_plans[0]['dependencies'][0])
            self.assertNotIn('legacy_disclosure', audit_plans[0]['dependencies'][0])
            self.assertEqual([(c[0], c[1], c[2]) for c in calls], [('dependency-0', 6, True), ('candidate', 6, True)])
            self.assertEqual(baseline_plans[0], {'policy_version': 7, 'imports': baseline_plans[0]['imports'], 'exports': ['/input/candidate.ndjson']})
            self.assertEqual(baseline_plans[1], {'imports': baseline_plans[1]['imports'], 'exports': ['/input/candidate.ndjson', '/input/dependency-0.ndjson']})
            self.assertNotIn('policy_version', audit_plans[1])
            self.assertEqual(res['full_kernel']['libraries'], V7_LIBRARIES)
            self.assertEqual(res['export_closure_hash'], '4' * 64)
            self.assertNotIn('libraries', res_v6['full_kernel'])
            self.assertNotIn('export_closure_hash', res_v6)

            # Reviewed prior Dec 7 8-library (EthLib@7e6e4b91), legacy 4-library (EthLib@212d502f),
            # and pq-theory Wave 2 (ArkLib@08dd9464aa25 + VCVio@27feb655+#1547@60ceac56) v7 policies
            # remain valid while tampered commits still fail closed.
            for expected_libs, fname in (
                (PRIOR_V7_LIBRARIES, 'prior-v7-policy.json'),
                (LEGACY_V7_LIBRARIES, 'legacy-v7-policy.json'),
                (PQ_THEORY_V7_LIBRARIES, 'pq-theory-v7-policy.json'),
                (VERIFIED_ETHEREUM_V7_LIBRARIES, 'verified-ethereum-v7-policy.json'),
            ):
                alt_policy = copy.deepcopy(policy)
                alt_policy['libraries'] = copy.deepcopy(expected_libs)
                alt_file = root_dir / fname
                alt_file.write_text(json.dumps(alt_policy, indent=2) + '\n')
                alt_args = copy.copy(args); alt_args.policy = str(alt_file); alt_args.policy_hash = sha(alt_file.read_bytes())
                _, parsed_alt = verifier.policy_input(alt_args)
                self.assertEqual(parsed_alt['libraries'], expected_libs)

            # Prior Dec 7 8-library tracks (EthLib@7e6e4b91 / leanVM@b813e679) verify against
            # PRIOR_V7_MANIFEST_PINS / PRIOR_V7_EXTRA_REPO_PINS without requiring leansphincs.
            prior_file = root_dir / 'prior-v7-policy.json'
            prior_args = copy.copy(args)
            prior_args.policy = str(prior_file)
            prior_args.policy_hash = sha(prior_file.read_bytes())
            prior_args.syntax_only = False
            prior_baseline_cmds = []
            orig_export, orig_run, orig_env = verifier.export_candidate, verifier.run_container, os.environ.get('TRUSTED_LEAN_IMAGE')
            os.environ['TRUSTED_LEAN_IMAGE'] = pinned_image
            try:
                def fake_prior_export(items, image, stage_dir, deadline, maximum=None, policy_version=6, check_kernels=True):
                    stage_dir.mkdir(parents=True, exist_ok=True)
                    out = stage_dir / 'proof.ndjson'; out.write_bytes(b'{"meta":{}}\n')
                    src, imps = assemble(items, policy_version=policy_version)
                    return out, src, imps
                def fake_prior_run(directory, image, command, output, deadline, maximum=verifier.MAX_LOG, writable=False, trusted_code=False, policy_version=6):
                    if output.name == 'modules.frames':
                        script = (directory / 'run.sh').read_text()
                        with open(output, 'wb') as out:
                            for line in script.splitlines():
                                if line.startswith('emit '):
                                    data = b'{"meta":{}}\n' if line.split()[1].endswith('.ndjson') else b'olean'
                                    out.write(line.split()[1].encode() + b' ' + str(len(data)).encode() + b'\n' + data)
                    elif output.name == 'baseline.ndjson':
                        prior_baseline_cmds.append(command[-1])
                        output.write_bytes(b'{}')
                    elif output.name == 'audit.json':
                        output.write_text(json.dumps({
                            'formal_statement': 'theorem : True',
                            'statement_hash': '1' * 64,
                            'definition_closure_hash': '2' * 64,
                            'canonical_semantics': {'version': 1, 'type': '3' * 64, 'definitions': [], 'levelParams': []},
                            'axioms': [],
                            'proof_body_uses': ['dep-0'],
                            'declaration_axioms': {},
                            'export_closure_hash': '4' * 64,
                            'dependency_statement_hashes': {'dep-0': '5' * 64},
                            'dependency_export_closure_hashes': {'dep-0': '6' * 64},
                        }))
                verifier.export_candidate = fake_prior_export
                verifier.run_container = fake_prior_run
                prior_res = verifier.verify(prior_args)
            finally:
                verifier.export_candidate = orig_export
                verifier.run_container = orig_run
                if orig_env is None: os.environ.pop('TRUSTED_LEAN_IMAGE', None)
                else: os.environ['TRUSTED_LEAN_IMAGE'] = orig_env
            self.assertEqual(prior_res['full_kernel']['libraries'], PRIOR_V7_LIBRARIES)
            self.assertEqual(len(prior_baseline_cmds), 1)
            self.assertIn(PRIOR_ETHLIB_COMMIT, prior_baseline_cmds[0])
            self.assertNotIn(verifier.ETHLIB_COMMIT, prior_baseline_cmds[0])
            self.assertNotIn('leansphincs', prior_baseline_cmds[0])
            for pkg, rev in PRIOR_V7_MANIFEST_PINS:
                self.assertIn(f'.lake/packages/{pkg} rev-parse HEAD)" = {rev}', prior_baseline_cmds[0])
            for repo_dir, rev in PRIOR_V7_EXTRA_REPO_PINS:
                self.assertIn(f'git -C {repo_dir} rev-parse HEAD)" = {rev}', prior_baseline_cmds[0])

            # pq-theory Wave 2 tracks (ArkLib@08dd9464aa25 + VCVio@27feb655+#1547@60ceac56) verify
            # against PQ_THEORY_V7_MANIFEST_PINS and /opt/vcvio merge parents without EthLib/leansphincs.
            pq_file = root_dir / 'pq-theory-v7-policy.json'
            pq_args = copy.copy(args)
            pq_args.policy = str(pq_file)
            pq_args.policy_hash = sha(pq_file.read_bytes())
            pq_args.syntax_only = False
            pq_baseline_cmds = []
            orig_export, orig_run, orig_env = verifier.export_candidate, verifier.run_container, os.environ.get('TRUSTED_LEAN_IMAGE')
            os.environ['TRUSTED_LEAN_IMAGE'] = pinned_image
            try:
                def fake_pq_export(items, image, stage_dir, deadline, maximum=None, policy_version=6, check_kernels=True):
                    stage_dir.mkdir(parents=True, exist_ok=True)
                    out = stage_dir / 'proof.ndjson'; out.write_bytes(b'{"meta":{}}\n')
                    src, imps = assemble(items, policy_version=policy_version)
                    return out, src, imps
                def fake_pq_run(directory, image, command, output, deadline, maximum=verifier.MAX_LOG, writable=False, trusted_code=False, policy_version=6):
                    if output.name == 'modules.frames':
                        script = (directory / 'run.sh').read_text()
                        with open(output, 'wb') as out:
                            for line in script.splitlines():
                                if line.startswith('emit '):
                                    data = b'{"meta":{}}\n' if line.split()[1].endswith('.ndjson') else b'olean'
                                    out.write(line.split()[1].encode() + b' ' + str(len(data)).encode() + b'\n' + data)
                    elif output.name == 'baseline.ndjson':
                        pq_baseline_cmds.append(command[-1])
                        output.write_bytes(b'{}')
                    elif output.name == 'audit.json':
                        output.write_text(json.dumps({
                            'formal_statement': 'theorem : True',
                            'statement_hash': '1' * 64,
                            'definition_closure_hash': '2' * 64,
                            'canonical_semantics': {'version': 1, 'type': '3' * 64, 'definitions': [], 'levelParams': []},
                            'axioms': [],
                            'proof_body_uses': ['dep-0'],
                            'declaration_axioms': {},
                            'export_closure_hash': '4' * 64,
                            'dependency_statement_hashes': {'dep-0': '5' * 64},
                            'dependency_export_closure_hashes': {'dep-0': '6' * 64},
                        }))
                verifier.export_candidate = fake_pq_export
                verifier.run_container = fake_pq_run
                pq_res = verifier.verify(pq_args)
            finally:
                verifier.export_candidate = orig_export
                verifier.run_container = orig_run
                if orig_env is None: os.environ.pop('TRUSTED_LEAN_IMAGE', None)
                else: os.environ['TRUSTED_LEAN_IMAGE'] = orig_env
            self.assertEqual(pq_res['full_kernel']['libraries'], PQ_THEORY_V7_LIBRARIES)
            self.assertEqual(len(pq_baseline_cmds), 1)
            self.assertIn(f'git -C /opt/full-lean rev-parse HEAD)" = {ARKLIB_COMMIT}', pq_baseline_cmds[0])
            self.assertIn(f'git -C /opt/vcvio rev-parse HEAD^1)" = {PQ_THEORY_VCVIO_COMMIT}', pq_baseline_cmds[0])
            self.assertIn(f'git -C /opt/vcvio rev-parse HEAD^2)" = {PQ_THEORY_VCVIO_PR1547_COMMIT}', pq_baseline_cmds[0])
            self.assertNotIn(verifier.ETHLIB_COMMIT, pq_baseline_cmds[0])
            self.assertNotIn('leansphincs', pq_baseline_cmds[0])
            for pkg, rev in PQ_THEORY_V7_MANIFEST_PINS:
                self.assertIn(f'.lake/packages/{pkg} rev-parse HEAD)" = {rev}', pq_baseline_cmds[0])

            # verified-ethereum Wave 2 tracks (leanVM@1dc254984ed1 + Kraken@6930e39c + Mathlib/VCVio/PolyFun/CompPoly)
            # verify against VERIFIED_ETHEREUM_V7_MANIFEST_PINS and VERIFIED_ETHEREUM_V7_EXTRA_REPO_PINS
            # with /opt/extra-lean/lib on LEAN_PATH and without EthLib/leansphincs.
            ve_file = root_dir / 'verified-ethereum-v7-policy.json'
            ve_args = copy.copy(args)
            ve_args.policy = str(ve_file)
            ve_args.policy_hash = sha(ve_file.read_bytes())
            ve_args.syntax_only = False
            ve_baseline_cmds = []
            orig_export, orig_run, orig_env = verifier.export_candidate, verifier.run_container, os.environ.get('TRUSTED_LEAN_IMAGE')
            os.environ['TRUSTED_LEAN_IMAGE'] = pinned_image
            try:
                def fake_ve_export(items, image, stage_dir, deadline, maximum=None, policy_version=6, check_kernels=True):
                    stage_dir.mkdir(parents=True, exist_ok=True)
                    out = stage_dir / 'proof.ndjson'; out.write_bytes(b'{"meta":{}}\n')
                    src, imps = assemble(items, policy_version=policy_version)
                    return out, src, imps
                def fake_ve_run(directory, image, command, output, deadline, maximum=verifier.MAX_LOG, writable=False, trusted_code=False, policy_version=6):
                    if output.name == 'modules.frames':
                        script = (directory / 'run.sh').read_text()
                        with open(output, 'wb') as out:
                            for line in script.splitlines():
                                if line.startswith('emit '):
                                    data = b'{"meta":{}}\n' if line.split()[1].endswith('.ndjson') else b'olean'
                                    out.write(line.split()[1].encode() + b' ' + str(len(data)).encode() + b'\n' + data)
                    elif output.name == 'baseline.ndjson':
                        ve_baseline_cmds.append(command[-1])
                        output.write_bytes(b'{}')
                    elif output.name == 'audit.json':
                        output.write_text(json.dumps({
                            'formal_statement': 'theorem : True',
                            'statement_hash': '1' * 64,
                            'definition_closure_hash': '2' * 64,
                            'canonical_semantics': {'version': 1, 'type': '3' * 64, 'definitions': [], 'levelParams': []},
                            'axioms': [],
                            'proof_body_uses': ['dep-0'],
                            'declaration_axioms': {},
                            'export_closure_hash': '4' * 64,
                            'dependency_statement_hashes': {'dep-0': '5' * 64},
                            'dependency_export_closure_hashes': {'dep-0': '6' * 64},
                        }))
                verifier.export_candidate = fake_ve_export
                verifier.run_container = fake_ve_run
                ve_res = verifier.verify(ve_args)
            finally:
                verifier.export_candidate = orig_export
                verifier.run_container = orig_run
                if orig_env is None: os.environ.pop('TRUSTED_LEAN_IMAGE', None)
                else: os.environ['TRUSTED_LEAN_IMAGE'] = orig_env
            self.assertEqual(ve_res['full_kernel']['libraries'], VERIFIED_ETHEREUM_V7_LIBRARIES)
            self.assertEqual(len(ve_baseline_cmds), 1)
            self.assertIn(f'git -C /opt/full-lean rev-parse HEAD)" = {VERIFIED_ETHEREUM_LEANVM_COMMIT}', ve_baseline_cmds[0])
            self.assertIn('/opt/extra-lean/lib', ve_baseline_cmds[0])
            self.assertNotIn(verifier.ETHLIB_COMMIT, ve_baseline_cmds[0])
            self.assertNotIn('leansphincs', ve_baseline_cmds[0])
            for pkg, rev in VERIFIED_ETHEREUM_V7_MANIFEST_PINS:
                self.assertIn(f'.lake/packages/{pkg} rev-parse HEAD)" = {rev}', ve_baseline_cmds[0])
            for repo_dir, rev in VERIFIED_ETHEREUM_V7_EXTRA_REPO_PINS:
                self.assertIn(f'git -C {repo_dir} rev-parse HEAD)" = {rev}', ve_baseline_cmds[0])
            ve_src, ve_imps = assemble([{
                'bundle_hash': 'e' * 64,
                'bundle': {
                    'version': 2,
                    'imports': ['Spec.Schemes.LeanXmss', 'Security.Theorems', 'Bridge.SphincsAsm.Statement.X64', 'Fast.Keccak', 'Elf.X64', 'RustcIngest.Generate', 'Kraken.Basic'],
                    'source': 'theorem result : True := trivial\n',
                    'theorem': 'result',
                    'dependencies': [],
                },
            }], policy_version=7)
            self.assertIn('Spec.Schemes.LeanXmss', ve_imps)
            self.assertIn('Security.Theorems', ve_imps)
            self.assertIn('Bridge.SphincsAsm.Statement.X64', ve_imps)

    def test_no_self_defs_in_statement_rejects_candidate_type_defs_and_allows_proof_helpers_and_deps(self):
        with tempfile.TemporaryDirectory() as temp:
            inp = Path(temp)
            dep_hash = 'b' * 64
            root_hash = 'a' * 64
            dep_prefix = 'B_' + dep_hash
            root_prefix = 'B_' + root_hash
            dep_thm = dep_prefix + '.Contribution.result'
            root_thm = root_prefix + '.Contribution.result'

            base = Fixture(); ty, proof = base.base()
            prop = base.expr('sort', 0)
            for ax in ALLOWED_AXIOMS:
                base.rows.append({'axiom': {'name': base.name(ax), 'levelParams': [], 'type': ty, 'isUnsafe': False}})

            dep = copy.deepcopy(base)
            dep_def = dep_prefix + '.CreditedGoal'
            dep.rows.append({'def': {'name': dep.name(dep_def), 'levelParams': [], 'type': prop,
                                     'value': ty, 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
            dep.thm(dep_thm, dep.const(dep_def), proof)

            def write_plan_files(cand_fixture):
                for fname, rows in [('baseline.ndjson', base.rows), ('dependency-0.ndjson', dep.rows), ('candidate.ndjson', cand_fixture.rows)]:
                    (inp / fname).write_text(''.join(json.dumps(r) + '\n' for r in rows))

            def make_plan(**extra):
                return {
                    'policy_version': 7,
                    'bundle_hash': root_hash,
                    'theorem': root_thm,
                    'primitives': [],
                    'dependencies': [{'id': 'dep-0', 'bundle_hash': dep_hash, 'theorem': dep_thm, 'file': 'dependency-0.ndjson', 'ancestors': []}],
                    'direct': [{'id': 'dep-0', 'theorem': dep_thm}],
                    **extra,
                }

            # Case 1: Public helper def, private helper def, and helper lemma used ONLY in proof value,
            # while statement references upstream `True` and credited dependency `B_<dep>.CreditedGoal`.
            ok_cand = copy.deepcopy(dep)
            pub_helper_def = root_prefix + '.Contribution.helperDef'
            ok_cand.rows.append({'def': {'name': ok_cand.name(pub_helper_def), 'levelParams': [], 'type': ty,
                                         'value': proof, 'hints': {'regular': 1}, 'safety': 'safe', 'all': []}})
            priv_helper_name = ('_private', 'Candidate', 0, root_prefix, 'Contribution', 'privLemma')
            priv_idx = ok_cand.name(priv_helper_name)
            dep_def_const = ok_cand.const(dep_def)
            ok_cand.rows.append({'thm': {'name': priv_idx, 'levelParams': [], 'type': dep_def_const,
                                         'value': ok_cand.const(dep_thm), 'all': []}})
            discard = ok_cand.expr('lam', {'name': ok_cand.name('u'), 'type': ty,
                                           'body': ok_cand.expr('const', {'name': priv_idx, 'us': []}), 'binderInfo': 'default'})
            proof_val = ok_cand.expr('app', {'fn': discard, 'arg': ok_cand.const(pub_helper_def)})
            ok_cand.thm(root_thm, dep_def_const, proof_val)
            write_plan_files(ok_cand)
            report_ok = audit_driver.run(make_plan(no_self_defs_in_statement=True), base=inp)
            self.assertEqual(report_ok['proof_body_uses'], ['dep-0'])

            # Case 2: Candidate public `def`/`abbrev` in statement type -> allowed when omitted/False, rejected when True.
            bad_def_cand = copy.deepcopy(dep)
            self_prop = root_prefix + '.Contribution.MyWrapperProp'
            bad_def_cand.rows.append({'def': {'name': bad_def_cand.name(self_prop), 'levelParams': [], 'type': prop,
                                              'value': ty, 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
            bad_def_cand.thm(root_thm, bad_def_cand.const(self_prop), proof)
            write_plan_files(bad_def_cand)
            # Default omitted preserves backward compatibility:
            default_report = audit_driver.run(make_plan(), base=inp)
            self.assertIn('def SELF.Contribution.MyWrapperProp', default_report['formal_statement'])
            false_report = audit_driver.run(make_plan(no_self_defs_in_statement=False), base=inp)
            self.assertEqual(default_report['statement_hash'], false_report['statement_hash'])
            with self.assertRaisesRegex(ValueError, 'no_self_defs_in_statement.*MyWrapperProp'):
                audit_driver.run(make_plan(no_self_defs_in_statement=True), base=inp)

            # Case 3: Candidate private definition referenced in statement type -> rejected when True.
            bad_priv_cand = copy.deepcopy(dep)
            priv_prop_name = ('_private', 'Candidate', 0, root_prefix, 'Contribution', 'SecretSpec')
            priv_prop_idx = bad_priv_cand.name(priv_prop_name)
            bad_priv_cand.rows.append({'def': {'name': priv_prop_idx, 'levelParams': [], 'type': prop,
                                               'value': ty, 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
            bad_priv_cand.thm(root_thm, bad_priv_cand.expr('const', {'name': priv_prop_idx, 'us': []}), proof)
            write_plan_files(bad_priv_cand)
            with self.assertRaisesRegex(ValueError, 'no_self_defs_in_statement.*SecretSpec'):
                audit_driver.run(make_plan(no_self_defs_in_statement=True), base=inp)

            # Case 4: Candidate structure/inductive/projection in statement type -> rejected when True.
            bad_ind_cand = copy.deepcopy(dep)
            ind_name = bad_ind_cand.name(root_prefix + '.Contribution.Box')
            ctor_name = bad_ind_cand.name(root_prefix + '.Contribution.Box.mk')
            box_const = bad_ind_cand.const(root_prefix + '.Contribution.Box')
            ctor_ty = bad_ind_cand.expr('forallE', {'name': bad_ind_cand.name('p'), 'type': prop, 'body': box_const, 'binderInfo': 'default'})
            bad_ind_cand.rows.append({'inductive': {
                'types': [{'name': ind_name, 'levelParams': [], 'type': prop, 'numParams': 0, 'numIndices': 0,
                           'all': [ind_name], 'ctors': [ctor_name], 'numNested': 0,
                           'isRec': False, 'isUnsafe': False, 'isReflexive': False}],
                'ctors': [{'name': ctor_name, 'levelParams': [], 'type': ctor_ty, 'induct': ind_name, 'cidx': 0,
                           'numParams': 0, 'numFields': 1, 'isUnsafe': False}],
                'recs': [],
            }})
            mk_box = bad_ind_cand.expr('app', {'fn': bad_ind_cand.const(root_prefix + '.Contribution.Box.mk'), 'arg': ty})
            proj_expr = bad_ind_cand.expr('proj', {'typeName': ind_name, 'idx': 0, 'struct': mk_box})
            bad_ind_cand.thm(root_thm, proj_expr, proof)
            write_plan_files(bad_ind_cand)
            with self.assertRaisesRegex(ValueError, 'no_self_defs_in_statement.*Box'):
                audit_driver.run(make_plan(no_self_defs_in_statement=True), base=inp)

            # Non-boolean no_self_defs_in_statement in plan fails closed.
            with self.assertRaisesRegex(ValueError, 'Boolean no_self_defs_in_statement'):
                audit_driver.run(make_plan(no_self_defs_in_statement=1), base=inp)

            # policy_input accepts camelCase or snake_case boolean and rejects invalid shapes.
            base_pol = {
                'version': 7, 'problem': 'post-quantum-signatures',
                'repository': 'MuncleUscles/post-quantum-signatures', 'branch': 'research',
                'objective': 'Formal post-quantum signature security bounds over EthLib.',
                'toolchain': 'lean4:4.36.0', 'allowed_axioms': ALLOWED_AXIOMS, 'admission': 'open',
                'notes': 'Isolated serialized proof validation with pinned EthLib.',
                'mathlib': {'repository': 'leanprover-community/mathlib4', 'commit': MATHLIB_COMMIT},
                'libraries': copy.deepcopy(V7_LIBRARIES),
                'checker': 'serialized-kernels-v1',
            }
            for extra, expected in [({'noSelfDefsInStatement': True}, True),
                                    ({'no_self_defs_in_statement': True}, True),
                                    ({'noSelfDefsInStatement': False}, False),
                                    ({}, False)]:
                pf = inp / 'pol.json'
                pf.write_text(json.dumps({**base_pol, **extra}, indent=2) + '\n')
                _, loaded = verifier.policy_input(types.SimpleNamespace(
                    policy=str(pf), policy_hash=sha(pf.read_bytes()), repository=base_pol['repository']))
                self.assertIs(verifier.policy_no_self_defs(loaded), expected)
            for bad_extra in [{'noSelfDefsInStatement': 'true'},
                              {'noSelfDefsInStatement': True, 'no_self_defs_in_statement': True}]:
                pf = inp / 'bad-pol.json'
                pf.write_text(json.dumps({**base_pol, **bad_extra}, indent=2) + '\n')
                with self.assertRaisesRegex(ValueError, 'Boolean|at most one'):
                    verifier.policy_input(types.SimpleNamespace(
                        policy=str(pf), policy_hash=sha(pf.read_bytes()), repository=base_pol['repository']))

    def test_baseline_only_statement_rejects_dependency_defs_in_statement_while_allowing_dep_lemmas_in_proof(self):
        with tempfile.TemporaryDirectory() as temp:
            inp = Path(temp)
            dep_hash = 'c' * 64
            root_hash = 'd' * 64
            dep_prefix = 'B_' + dep_hash
            root_prefix = 'B_' + root_hash
            dep_thm = dep_prefix + '.Contribution.result'
            root_thm = root_prefix + '.Contribution.result'

            base = Fixture(); ty, proof = base.base()
            prop = base.expr('sort', 0)
            for ax in ALLOWED_AXIOMS:
                base.rows.append({'axiom': {'name': base.name(ax), 'levelParams': [], 'type': ty, 'isUnsafe': False}})

            dep = copy.deepcopy(base)
            dep_def = dep_prefix + '.CreditedDef'
            dep.rows.append({'def': {'name': dep.name(dep_def), 'levelParams': [], 'type': prop,
                                     'value': ty, 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
            dep.thm(dep_thm, ty, proof)

            def write_plan_files(cand_fixture):
                for fname, rows in [('baseline.ndjson', base.rows), ('dependency-0.ndjson', dep.rows), ('candidate.ndjson', cand_fixture.rows)]:
                    (inp / fname).write_text(''.join(json.dumps(r) + '\n' for r in rows))

            def make_plan(**extra):
                return {
                    'policy_version': 7,
                    'bundle_hash': root_hash,
                    'theorem': root_thm,
                    'primitives': [],
                    'dependencies': [{'id': 'dep-0', 'bundle_hash': dep_hash, 'theorem': dep_thm, 'file': 'dependency-0.ndjson', 'ancestors': []}],
                    'direct': [{'id': 'dep-0', 'theorem': dep_thm}],
                    **extra,
                }

            # Case 1: Candidate statement uses ONLY baseline `True`, while proof body uses credited dependency lemma `dep_thm`.
            ok_cand = copy.deepcopy(dep)
            ok_cand.thm(root_thm, ty, ok_cand.const(dep_thm))
            write_plan_files(ok_cand)
            report_ok = audit_driver.run(make_plan(baseline_only_statement=True), base=inp)
            self.assertEqual(report_ok['proof_body_uses'], ['dep-0'])

            # Case 2: Candidate statement references credited dependency `def` (`B_<dep>.CreditedDef`).
            # Allowed under no_self_defs_in_statement=True, but REJECTED under baseline_only_statement=True.
            dep_def_stmt_cand = copy.deepcopy(dep)
            dep_def_stmt_cand.thm(root_thm, dep_def_stmt_cand.const(dep_def), dep_def_stmt_cand.const(dep_thm))
            write_plan_files(dep_def_stmt_cand)
            self.assertEqual(audit_driver.run(make_plan(no_self_defs_in_statement=True), base=inp)['proof_body_uses'], ['dep-0'])
            with self.assertRaisesRegex(ValueError, 'baseline_only_statement.*CreditedDef'):
                audit_driver.run(make_plan(baseline_only_statement=True), base=inp)

            # Non-boolean baseline_only_statement fails closed.
            with self.assertRaisesRegex(ValueError, 'Boolean baseline_only_statement'):
                audit_driver.run(make_plan(baseline_only_statement='yes'), base=inp)

            # policy_input validates baselineOnlyStatement boolean flag.
            base_pol = {
                'version': 7, 'problem': 'post-quantum-signatures',
                'repository': 'MuncleUscles/post-quantum-signatures', 'branch': 'research',
                'objective': 'Formal post-quantum signature security bounds over EthLib.',
                'toolchain': 'lean4:4.36.0', 'allowed_axioms': ALLOWED_AXIOMS, 'admission': 'open',
                'notes': 'Isolated serialized proof validation with pinned EthLib.',
                'mathlib': {'repository': 'leanprover-community/mathlib4', 'commit': MATHLIB_COMMIT},
                'libraries': copy.deepcopy(V7_LIBRARIES),
                'checker': 'serialized-kernels-v1',
            }
            for extra, expected in [({'baselineOnlyStatement': True}, True),
                                    ({'baselineOnlyStatement': False}, False),
                                    ({}, False)]:
                pf = inp / 'pol-baseline.json'
                pf.write_text(json.dumps({**base_pol, **extra}, indent=2) + '\n')
                _, loaded = verifier.policy_input(types.SimpleNamespace(
                    policy=str(pf), policy_hash=sha(pf.read_bytes()), repository=base_pol['repository']))
                self.assertIs(verifier.policy_baseline_only_statement(loaded), expected)
            pf = inp / 'bad-pol-baseline.json'
            pf.write_text(json.dumps({**base_pol, 'baselineOnlyStatement': 'true'}, indent=2) + '\n')
            with self.assertRaisesRegex(ValueError, 'Boolean baselineOnlyStatement'):
                verifier.policy_input(types.SimpleNamespace(
                    policy=str(pf), policy_hash=sha(pf.read_bytes()), repository=base_pol['repository']))

    def test_ethlib_contributing_lint_and_policy_flag_parity(self):
        # Clean FullLean v2 bundle with docstrings, vector/array literals, primes, and kernel decide passes.
        clean_src = (
            '/-!\n# Proofs: XMSS layout\n\nCites RFC 8391 §4.1 directly.\n-- #check sorry native_decide in comment\n-/\n'
            'namespace Contribution\n'
            'def arr : Array Nat := #[1, 2, 3]\n'
            "theorem result (x' : Nat) : x' = x' ∧ (1 : Nat) = 1 := ⟨rfl, by decide⟩\n"
            'end Contribution\n'
        )
        self.assertEqual(lint_ethlib_source(clean_src), [])
        require_ethlib_contributing(clean_src)

        # Rejects consensus-specs / execution-specs / pyspec across line comments, docstrings, URLs, and identifiers.
        bad_citations = (
            '/-! Derived from https://github.com/ethereum/consensus-specs/blob/dev/specs/phase0/beacon-chain.md -/\n'
            'namespace Contribution\n'
            '-- Mirrors execution-specs header rule and CONSENSUS_SPECS helper.\n'
            '/-- Also references execution_specs and pyspec vectors. -/\n'
            'theorem result : True := trivial\n'
            'end Contribution\n'
        )
        findings = [(v['line'], v['rule'], v['match'].lower()) for v in lint_ethlib_source(bad_citations)]
        self.assertEqual(findings, [
            (1, 'forbidden-spec-citation', 'consensus-specs'),
            (3, 'forbidden-spec-citation', 'execution-specs'),
            (3, 'forbidden-spec-citation', 'consensus_specs'),
            (4, 'forbidden-spec-citation', 'execution_specs'),
            (4, 'forbidden-spec-citation', 'pyspec'),
        ])
        with self.assertRaisesRegex(ValueError, r'line 1:\d+ \[forbidden-spec-citation\].*consensus-specs'):
            parse_bundle(bundle(bad_citations, imports=['EthLib.Cryptography.Xmss.Types']),
                         policy_version=7, ethlib_lint=True)

        # Rejects deterministic EthLib code/tactic escapes outside comments and strings.
        code_escapes = (
            'namespace Contribution\n'
            '#eval 1 + 1\n'
            'axiom badAx : False\n'
            '@[implemented_by id] def ovr (x : Nat) : Nat := x\n'
            'theorem t1 : True := by sorry\n'
            'theorem t2 : (1 : Nat) = 1 := by native_decide\n'
            'theorem t3 : True := by vcgen\n'
            'end Contribution\n'
        )
        self.assertEqual(
            [(v['line'], v['rule'], v['match']) for v in lint_ethlib_source(code_escapes)],
            [
                (2, 'lean-build-command', '#eval'),
                (3, 'forbidden-decl-override', 'axiom'),
                (4, 'forbidden-decl-override', 'implemented_by'),
                (5, 'unfinished-proof', 'sorry'),
                (6, 'compiler-trusting-tactic', 'native_decide'),
                (7, 'experimental-vcgen', 'vcgen'),
            ],
        )
        self.assertIn('#print Nat', strip_lean_comments_and_strings("let a' := \"#eval\"\n#print Nat\n"))

        with tempfile.TemporaryDirectory() as temp:
            inp = Path(temp)
            base_pol = {
                'version': 7, 'problem': 'verified-ethereum',
                'repository': 'MuncleUscles/verified-ethereum', 'branch': 'research',
                'objective': 'Formal post-quantum Ethereum protocol bounds over EthLib@pq.',
                'toolchain': 'lean4:4.36.0', 'allowed_axioms': ALLOWED_AXIOMS, 'admission': 'open',
                'notes': 'Isolated serialized proof validation with pinned EthLib@pq.',
                'mathlib': {'repository': 'leanprover-community/mathlib4', 'commit': MATHLIB_COMMIT},
                'libraries': copy.deepcopy(V7_LIBRARIES),
                'checker': 'serialized-kernels-v1',
            }
            for extra, expected in [({'ethlibLint': True}, True),
                                    ({'ethlib_lint': True}, True),
                                    ({'ethlibLint': False}, False),
                                    ({'ethlib_lint': False}, False),
                                    ({'no_self_defs_in_statement': True, 'ethlib_lint': True}, True),
                                    ({}, False)]:
                pf = inp / 'pol.json'
                pf.write_text(json.dumps({**base_pol, **extra}, indent=2) + '\n')
                _, loaded = verifier.policy_input(types.SimpleNamespace(
                    policy=str(pf), policy_hash=sha(pf.read_bytes()), repository=base_pol['repository']))
                self.assertIs(verifier.policy_ethlib_lint(loaded), expected)

            for bad_extra in [{'ethlibLint': 'yes'},
                              {'ethlib_lint': 1},
                              {'ethlibLint': True, 'ethlib_lint': False}]:
                pf = inp / 'bad-pol.json'
                pf.write_text(json.dumps({**base_pol, **bad_extra}, indent=2) + '\n')
                with self.assertRaisesRegex(ValueError, 'Boolean|at most one'):
                    verifier.policy_input(types.SimpleNamespace(
                        policy=str(pf), policy_hash=sha(pf.read_bytes()), repository=base_pol['repository']))

            # Policy v6 rejects ethlibLint.
            v6_pol = {
                'version': 6, 'problem': 'p-vs-np', 'repository': 'MuncleUscles/p-vs-np', 'branch': 'research',
                'objective': 'Open-ended mathematical progress toward P versus NP.',
                'toolchain': 'lean4:4.36.0', 'allowed_axioms': ALLOWED_AXIOMS, 'admission': 'open',
                'notes': 'Isolated serialized proof validation.',
                'mathlib': {'repository': 'leanprover-community/mathlib4', 'commit': MATHLIB_COMMIT},
                'checker': 'serialized-kernels-v1', 'ethlibLint': True,
            }
            v6_pf = inp / 'v6-pol.json'
            v6_pf.write_text(json.dumps(v6_pol, indent=2) + '\n')
            with self.assertRaisesRegex(ValueError, 'Exact v6 or v7 policy required'):
                verifier.policy_input(types.SimpleNamespace(
                    policy=str(v6_pf), policy_hash=sha(v6_pf.read_bytes()), repository=v6_pol['repository']))

            # verify() enforces ethlibLint on candidate root before Docker while keeping historical credited deps readable.
            hist_dep = bundle(
                'namespace Contribution\n-- Historical dep mentioning consensus-specs before ethlibLint.\ntheorem result : True := trivial\nend Contribution',
                imports=['EthLib.Cryptography.Xmss.Types'],
            )
            dep_file = inp / 'dep.json'; dep_file.write_bytes(hist_dep)
            manifest = inp / 'deps.json'
            manifest.write_text(json.dumps({'version': 1, 'artifacts': [
                {'id': 'dep-0', 'bundle_hash': sha(hist_dep), 'artifact_hash': sha(hist_dep), 'path': str(dep_file)}
            ]}, indent=2) + '\n')
            strict_pol = inp / 'strict-pol.json'
            strict_pol.write_text(json.dumps({**base_pol, 'ethlibLint': True}, indent=2) + '\n')

            clean_cand = bundle(
                clean_src,
                imports=['EthLib.Cryptography.Xmss.Types'],
                dependencies=[{'id': 'dep-0', 'bundle_hash': sha(hist_dep)}],
            )
            clean_file = inp / 'clean.json'; clean_file.write_bytes(clean_cand)
            ok_args = types.SimpleNamespace(
                policy=str(strict_pol), policy_hash=sha(strict_pol.read_bytes()),
                bundle=str(clean_file), dependencies=str(manifest),
                repository=base_pol['repository'], head='a' * 40, base='b' * 40, protocol_commit='c' * 40,
                lean=None, syntax_only=True,
            )
            self.assertEqual(verifier.verify(ok_args)['result'], 'syntax-pass')

            bad_cand = bundle(bad_citations, imports=['EthLib.Cryptography.Xmss.Types'])
            bad_file = inp / 'bad.json'; bad_file.write_bytes(bad_cand)
            bad_args = copy.copy(ok_args); bad_args.bundle = str(bad_file); bad_args.dependencies = None
            with self.assertRaisesRegex(ValueError, r'forbidden-spec-citation.*consensus-specs'):
                verifier.verify(bad_args)



def _closure_fixture(edges, legacy=(), imports=None):
    """Synthetic accepted closure: edges = {id: [dependency ids]} (ids sort like real pr ids)."""
    imports = imports or {}
    done = {}

    def make(key):
        if key in done: return done[key]
        deps = [{'id': d, 'bundle_hash': sha(make(d))} for d in edges[key]]
        raw = bundle(f'namespace Contribution\ntheorem result : True := by trivial -- {key}\nend Contribution',
                     imports=imports.get(key, []), dependencies=deps)
        done[key] = raw
        return raw
    for key in edges: make(key)
    return done


def _all_deps(edges, key, seen=None):
    seen = set() if seen is None else seen
    for d in edges.get(key, []):
        if d not in seen: seen.add(d); _all_deps(edges, d, seen)
    return seen


class FullLeanV7StageModuleTests(unittest.TestCase):
    """Policy v7 stage modules: deterministic plan, exact credited-compile reproduction, bounded frames."""

    def load(self, edges, root_deps, legacy=(), imports=None, policy_version=7, root_imports=()):
        raws = _closure_fixture(edges, imports=imports)
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        folder = Path(self.temp.name)
        entries = []
        for key, raw in raws.items():
            path = folder / (key + '.json'); path.write_bytes(raw)
            entry = {'id': key, 'bundle_hash': sha(raw), 'artifact_hash': sha(raw), 'path': str(path)}
            if key in legacy: entry['legacy_disclosure'] = True
            entries.append(entry)
        root = bundle('namespace Contribution\ntheorem result : True := by trivial -- root\nend Contribution',
                      imports=list(root_imports), dependencies=[{'id': d, 'bundle_hash': sha(raws[d])} for d in root_deps])
        needed = set(root_deps)
        for d in root_deps: needed |= _all_deps(edges, d)
        manifest = (json.dumps({'version': 1, 'artifacts': [e for e in entries if e['id'] in needed]}, indent=2) + '\n').encode()
        return load_closure(root, manifest, policy_version=policy_version)

    def test_single_maximal_dependency_keeps_exact_monolithic_compiles(self):
        from full_lean.bundle import module_plan, assemble_module, local_order
        edges = {'pr-1-a': [], 'pr-2-b': ['pr-1-a'], 'pr-3-c': ['pr-2-b', 'pr-1-a']}
        root, artifacts, order = self.load(edges, ['pr-3-c'])
        plan = module_plan(root, artifacts, order)
        self.assertEqual(plan['root'], {'kind': 'monolithic', 'imports': []})
        self.assertEqual([(m['name'], m['kind'], m['local']) for m in plan['modules']],
                         [('Dep_2', 'monolithic', ['pr-1-a', 'pr-2-b', 'pr-3-c'])])
        self.assertEqual(plan['hosting'], {k: 'Dep_2' for k in order})
        module = plan['modules'][0]
        # Byte-identical to the monolithic compile pr-3-c was credited with (its own DFS order).
        self.assertEqual(assemble_module('pr-3-c', module, artifacts),
                         assemble([artifacts[k] for k in local_order('pr-3-c', artifacts)] + [artifacts['pr-3-c']], policy_version=7)[0])
        self.assertEqual(local_order('pr-3-c', artifacts), ['pr-1-a', 'pr-2-b'])

    def test_two_disjoint_maximal_dependencies_compile_root_against_isolated_modules(self):
        # pnp.fun#148 / exact-52 B shape: siblings never share a module or an import header.
        from full_lean.bundle import module_plan, assemble_module, assemble_root_module
        edges = {'pr-1-a': [], 'pr-2-b': ['pr-1-a'], 'pr-3-c': [], 'pr-4-d': []}
        imports = {'pr-1-a': ['Mathlib.Data.Nat.Basic'], 'pr-3-c': ['Mathlib.Data.Int.Basic'], 'pr-4-d': ['Mathlib.Logic.Basic']}
        root, artifacts, order = self.load(edges, ['pr-2-b', 'pr-3-c', 'pr-4-d'], imports=imports)
        plan = module_plan(root, artifacts, order)
        index = {k: i for i, k in enumerate(order)}
        names = {m['head']: m['name'] for m in plan['modules']}
        self.assertEqual(plan['root']['kind'], 'modular')
        self.assertEqual(plan['root']['imports'], [names['pr-2-b'], names['pr-3-c'], names['pr-4-d']])
        self.assertEqual(sorted(m['kind'] for m in plan['modules']), ['monolithic'] * 3)
        for module in plan['modules']:
            self.assertEqual(module['name'], 'Dep_' + str(index[module['head']]))
            source = assemble_module(module['head'], module, artifacts).decode()
            # Each module sees only its own closure's library imports: no sibling perturbation.
            if module['head'] == 'pr-3-c':
                self.assertIn('import Mathlib.Data.Int.Basic', source)
                self.assertNotIn('Mathlib.Data.Nat.Basic', source); self.assertNotIn('Mathlib.Logic.Basic', source)
            self.assertNotIn('-- root', source)
        root_source = assemble_root_module(root, artifacts, order, plan['root']['imports']).decode()
        header = [line for line in root_source.splitlines() if line.startswith('import ')]
        self.assertEqual(header, ['import Init', 'import Mathlib.Data.Int.Basic', 'import Mathlib.Data.Nat.Basic',
                                  'import Mathlib.Logic.Basic'] + ['import ' + n for n in plan['root']['imports']])
        self.assertEqual(root_source.count('namespace B_'), 1)  # only the root block is elaborated here
        self.assertIn('namespace B_' + root['bundle_hash'], root_source)

    def test_legacy_or_overlapping_dependencies_stay_monolithic(self):
        from full_lean.bundle import module_plan
        # An inherited legacy record with two maximal deps keeps the monolithic compile it was credited with.
        edges = {'pr-1-a': [], 'pr-2-b': [], 'pr-3-c': ['pr-1-a', 'pr-2-b'], 'pr-4-d': []}
        root, artifacts, order = self.load(edges, ['pr-3-c', 'pr-4-d'], legacy={'pr-1-a', 'pr-2-b', 'pr-3-c'})
        plan = module_plan(root, artifacts, order)
        by_head = {m['head']: m for m in plan['modules']}
        self.assertEqual(by_head['pr-3-c']['kind'], 'monolithic')
        self.assertEqual(by_head['pr-3-c']['local'], ['pr-1-a', 'pr-2-b', 'pr-3-c'])
        self.assertEqual(plan['root']['kind'], 'modular')
        # Without the legacy flag the same record would itself be modular.
        root2, artifacts2, order2 = self.load(edges, ['pr-3-c', 'pr-4-d'])
        plan2 = module_plan(root2, artifacts2, order2)
        self.assertEqual({m['head']: m['kind'] for m in plan2['modules']}['pr-3-c'], 'modular')
        # Diamond: two maximal deps whose monolithic modules both contain pr-1-a -> root falls back to monolithic.
        diamond = {'pr-1-a': [], 'pr-2-b': ['pr-1-a'], 'pr-3-c': ['pr-1-a']}
        root3, artifacts3, order3 = self.load(diamond, ['pr-2-b', 'pr-3-c'])
        plan3 = module_plan(root3, artifacts3, order3)
        self.assertEqual(plan3['root'], {'kind': 'monolithic', 'imports': []})
        self.assertEqual(set(plan3['hosting']), set(order3))
        with self.assertRaisesRegex(ValueError, 'policy v7 only'):
            module_plan(root3, artifacts3, order3, policy_version=6)

    def test_manifest_legacy_flag_is_trusted_policy_v7_only_and_exactly_true(self):
        edges = {'pr-1-a': []}
        root, artifacts, _ = self.load(edges, ['pr-1-a'], legacy={'pr-1-a'})
        self.assertIs(artifacts['pr-1-a']['legacy_disclosure'], True)
        with self.assertRaisesRegex(ValueError, 'Exact accepted artifact metadata'):
            self.load(edges, ['pr-1-a'], legacy={'pr-1-a'}, policy_version=6)
        raw = bundle()
        folder = Path(self.temp.name); dep = folder / 'x.json'; dep.write_bytes(raw)
        top = bundle(dependencies=[{'id': 'pr-9-x', 'bundle_hash': sha(raw)}])
        for value in (False, 1, 'true', None):
            manifest = (json.dumps({'version': 1, 'artifacts': [{'id': 'pr-9-x', 'bundle_hash': sha(raw), 'artifact_hash': sha(raw),
                                                                 'path': str(dep), 'legacy_disclosure': value}]}, indent=2) + '\n').encode()
            with self.assertRaisesRegex(ValueError, 'Exact accepted artifact metadata'):
                load_closure(top, manifest, policy_version=7)
        # The flag can never come from bundle JSON: bundles have an exact key set.
        with self.assertRaisesRegex(ValueError, 'Exact version-two'):
            parse_bundle(bundle(legacy_disclosure=True), policy_version=7)

    def test_framed_stage_output_is_exact_bounded_and_complete(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)

            def frames(data, expected):
                stream = folder / 'frames'; stream.write_bytes(data)
                out = folder / ('out-' + os.urandom(4).hex()); out.mkdir()
                return verifier.split_frames(stream, expected, out)
            got = frames(b'Dep_0.olean 3\nabcdependency-0.ndjson 2\n{}', [('Dep_0.olean', 10), ('dependency-0.ndjson', 10)])
            self.assertEqual(got['Dep_0.olean'].read_bytes(), b'abc')
            self.assertEqual(got['dependency-0.ndjson'].read_bytes(), b'{}')
            bad = [
                (b'Dep_1.olean 3\nabc', [('Dep_0.olean', 10)], 'Unexpected stage output frame'),
                (b'Dep_0.olean 30\n' + b'a' * 30, [('Dep_0.olean', 10)], 'exceeds bound'),
                (b'Dep_0.olean 3\nab', [('Dep_0.olean', 10)], 'Truncated'),
                (b'Dep_0.olean 3\nabcX', [('Dep_0.olean', 10)], 'trailing'),
                (b'../x 3\nabc', [('../x', 10)], 'Unexpected stage output frame'),
                (b'', [('Dep_0.olean', 10)], 'Unexpected stage output frame'),
            ]
            for data, expected, message in bad:
                with self.assertRaisesRegex(ValueError, message):
                    frames(data, expected)

    def test_declaration_name_scan_matches_full_reader(self):
        from full_lean.export import declaration_names
        fixture = Fixture(); ty, proof = fixture.base()
        fixture.thm('B_' + 'a' * 64 + '.x', ty, proof)
        fixture.thm(('_private', 'Candidate', 0, 'B_' + 'a' * 64, 'y'), ty, proof)
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'e.ndjson'
            path.write_text(''.join(json.dumps(r, sort_keys=True) + '\n' for r in fixture.rows))
            self.assertEqual(declaration_names(path), set(fixture.export().constants))
            # Unsorted keys (hostile ordering) are parsed, never silently skipped.
            path.write_text(''.join(json.dumps(r) + '\n' for r in fixture.rows))
            self.assertEqual(declaration_names(path), set(fixture.export().constants))
            path.write_text(json.dumps(fixture.rows[0]) + '\n' + json.dumps({'thm': {'name': 999}}) + '\n')
            with self.assertRaisesRegex(ValueError, 'Unknown serialized proof reference'):
                declaration_names(path)

    def legacy_audit(self, legacy):
        inp = Path(self.temp_audit.name)
        plan = {
            'policy_version': 7, 'bundle_hash': 'a' * 64, 'theorem': 'B_' + 'a' * 64 + '.Contribution.result',
            'primitives': [], 'direct': [],
            'dependencies': [{'id': 'dep-0', 'bundle_hash': 'b' * 64, 'theorem': 'B_' + 'b' * 64 + '.Contribution.result',
                              'file': 'dependency-0.ndjson', 'ancestors': [], **({'legacy_disclosure': True} if legacy else {})}],
        }
        return audit_driver.run(plan, base=inp)

    def test_legacy_disclosure_keeps_v6_trust_only_for_inherited_dependencies(self):
        # Inherited policy<=6 dependency whose statement does not disclose a helper definition
        # that a downstream statement mentions (the pr-10 / Bound24 and exact-52 A pattern).
        self.temp_audit = tempfile.TemporaryDirectory(); self.addCleanup(self.temp_audit.cleanup)
        inp = Path(self.temp_audit.name)
        dep_prefix, root_prefix = 'B_' + 'b' * 64, 'B_' + 'a' * 64
        helper = dep_prefix + '.Helper'
        base = Fixture(); ty, proof = base.base(); prop = base.expr('sort', 0)
        for ax in ALLOWED_AXIOMS:
            base.rows.append({'axiom': {'name': base.name(ax), 'levelParams': [], 'type': ty, 'isUnsafe': False}})
        dep = copy.deepcopy(base)
        dep.rows.append({'def': {'name': dep.name(helper), 'levelParams': [], 'type': prop, 'value': ty,
                                 'hints': 'abbrev', 'safety': 'safe', 'all': []}})
        discard = dep.expr('lam', {'name': dep.name('u'), 'type': prop, 'body': proof, 'binderInfo': 'default'})
        dep.thm(dep_prefix + '.Contribution.result', ty, dep.expr('app', {'fn': discard, 'arg': dep.const(helper)}))
        cand = copy.deepcopy(dep)
        stmt = cand.expr('forallE', {'name': cand.name('h'), 'type': cand.const(helper), 'body': ty, 'binderInfo': 'default'})
        body = cand.expr('lam', {'name': cand.name('h'), 'type': cand.const(helper), 'body': proof, 'binderInfo': 'default'})
        cand.thm(root_prefix + '.Contribution.result', stmt, body)
        for fname, rows in [('baseline.ndjson', base.rows), ('dependency-0.ndjson', dep.rows), ('candidate.ndjson', cand.rows)]:
            (inp / fname).write_text(''.join(json.dumps(r) + '\n' for r in rows))
        strict, legacy = self.legacy_audit(False), self.legacy_audit(True)
        # Native v7 dependency: undisclosed helper is inlined into the root statement (strict disclosure).
        self.assertIn(f'def {helper} : (Sort 0) := True', strict['formal_statement'])
        # Inherited dependency: rendered by name exactly as policy 6 did.
        self.assertNotIn(f'def {helper}', legacy['formal_statement'])
        self.assertIn(helper, legacy['formal_statement'])
        self.assertNotEqual(strict['statement_hash'], legacy['statement_hash'])
        # The dependency's own statement hash is unchanged by the flag.
        self.assertEqual(strict['dependency_statement_hashes'], legacy['dependency_statement_hashes'])
        self.assertEqual(strict['dependency_export_closure_hashes'], legacy['dependency_export_closure_hashes'])
        # Legacy v7 root statement == the policy-6 audit of the same exports (V5 statement_hash equality).
        v6 = audit_driver.run({'theorem': root_prefix + '.Contribution.result', 'primitives': [], 'direct': [],
                               'dependencies': [{'id': 'dep-0', 'theorem': dep_prefix + '.Contribution.result',
                                                 'file': 'dependency-0.ndjson', 'ancestors': []}]}, base=inp)
        self.assertEqual(legacy['statement_hash'], v6['statement_hash'])
        self.assertEqual(legacy['formal_statement'], v6['formal_statement'])

    def test_realization_runs_only_on_exports_naming_extra_dependency_declarations(self):
        policy = {
            'version': 7, 'problem': 'post-quantum-signatures', 'repository': 'MuncleUscles/post-quantum-signatures',
            'branch': 'research', 'objective': 'Formal post-quantum signature security bounds over EthLib.',
            'toolchain': 'lean4:4.36.0', 'allowed_axioms': ALLOWED_AXIOMS, 'admission': 'open',
            'notes': 'Isolated serialized proof validation with pinned EthLib.',
            'mathlib': {'repository': 'leanprover-community/mathlib4', 'commit': MATHLIB_COMMIT},
            'libraries': copy.deepcopy(V7_LIBRARIES), 'checker': 'serialized-kernels-v1',
        }
        edges = {'pr-1-a': [], 'pr-2-b': []}
        root, artifacts, order = self.load(edges, ['pr-1-a', 'pr-2-b'])
        folder = Path(self.temp.name)
        pol = folder / 'policy.json'; pol.write_text(json.dumps(policy, indent=2) + '\n')
        root_file = folder / 'root.json'; root_file.write_bytes(root['bytes'])
        manifest = folder / 'deps.json'
        manifest.write_text(json.dumps({'version': 1, 'artifacts': [
            {k: artifacts[key][k] for k in ('id', 'bundle_hash', 'artifact_hash', 'path')} for key in order]}, indent=2) + '\n')
        prefix_a = 'B_' + artifacts['pr-1-a']['bundle_hash']

        def export(names):
            fx = Fixture(); ty, proof = fx.base()
            for name in names: fx.thm(name, ty, proof)
            return ''.join(json.dumps(r) + '\n' for r in fx.rows).encode()
        own_a = export([prefix_a + '.Contribution.result'])
        extra = prefix_a + '.Contribution.result.eq_1'
        realized = []

        def fake_run(directory, image, command, output, deadline, maximum=verifier.MAX_LOG, writable=False, trusted_code=False, policy_version=6):
            if output.name == 'modules.frames':
                with open(output, 'wb') as out:
                    for line in (directory / 'run.sh').read_text().splitlines():
                        if line.startswith('emit '):
                            name = line.split()[1]
                            data = b'olean' if name.endswith('.olean') else (own_a if name == f"dependency-{order.index('pr-1-a')}.ndjson" else export([]))
                            out.write(name.encode() + b' ' + str(len(data)).encode() + b'\n' + data)
            elif output.name == 'proof.ndjson':
                output.write_bytes(export([prefix_a + '.Contribution.result', extra]))
            elif output.name == 'realized.ndjson':
                realized.append((sorted(p.name for p in directory.iterdir()), json.loads((directory / 'realize-plan.json').read_text())))
                output.write_bytes(export([prefix_a + '.Contribution.result', extra]))
            elif output.name == 'baseline.ndjson':
                output.write_bytes(b'{}')
            elif output.name == 'audit.json':
                output.write_text(json.dumps({
                    'formal_statement': 'theorem : True', 'statement_hash': '1' * 64, 'definition_closure_hash': '2' * 64,
                    'canonical_semantics': {}, 'axioms': [], 'proof_body_uses': [], 'declaration_axioms': {},
                    'export_closure_hash': '4' * 64, 'dependency_statement_hashes': {k: '5' * 64 for k in order},
                    'dependency_export_closure_hashes': {k: '6' * 64 for k in order}}))
        args = types.SimpleNamespace(policy=str(pol), policy_hash=sha(pol.read_bytes()), bundle=str(root_file),
                                     dependencies=str(manifest), repository=policy['repository'], head='a' * 40,
                                     base='b' * 40, protocol_commit='c' * 40, lean=None, syntax_only=False)
        orig_run, orig_kernels, orig_env = verifier.run_container, verifier.verify_kernels, os.environ.get('TRUSTED_LEAN_IMAGE')
        try:
            verifier.run_container, verifier.verify_kernels = fake_run, lambda *a, **k: None
            os.environ['TRUSTED_LEAN_IMAGE'] = 'sha256:' + 'e' * 64
            verifier.verify(args)
        finally:
            verifier.run_container, verifier.verify_kernels = orig_run, orig_kernels
            if orig_env is None: os.environ.pop('TRUSTED_LEAN_IMAGE', None)
            else: os.environ['TRUSTED_LEAN_IMAGE'] = orig_env
        # Exactly one realization (pr-1-a, whose eq_1 appears only in the candidate), on its own stage module,
        # mounting only the candidate export: no own export, no sibling export, no root source.
        self.assertEqual(len(realized), 1)
        files, plan = realized[0]
        self.assertEqual(files, ['modules', 'realize-plan.json', 'ref-0.ndjson'])
        self.assertEqual(plan['prefix'], prefix_a)
        self.assertEqual(plan['imports'], ['Dep_' + str(order.index('pr-1-a'))])
        self.assertEqual(plan['search_paths'], ['/input/modules'])

    def test_v7_deadline_is_raised_only_for_policy_v7(self):
        self.assertEqual(verifier.TOTAL_TIMEOUT, 1100)
        self.assertEqual(verifier.V7_TOTAL_TIMEOUT, 2400)

    def test_format_stderr_surfaces_errors_ahead_of_dependency_warnings(self):
        warnings = ''.join(
            f'/input/Candidate.lean:{100 + i}:6: warning: `if_neg` has been deprecated: Use `ite_eq_right` instead\n'
            'Hint: Replace the deprecated name\n'
            for i in range(45)
        )
        err = (
            '/input/Candidate.lean:1193:43: error: Type mismatch\n'
            '  BlockEnvironment.mk 1 addr 0\n'
            '/input/Candidate.lean:1198:15: error: Application type mismatch\n'
        )
        formatted = verifier.format_stderr((warnings + err).encode('utf-8'))
        self.assertIn('/input/Candidate.lean:1193:43: error: Type mismatch', formatted)
        self.assertIn('/input/Candidate.lean:1198:15: error: Application type mismatch', formatted)
        self.assertIn('(45 earlier warning/info diagnostic(s) omitted)', formatted)
        self.assertLessEqual(len(formatted), 2400)
        # Short exact budget-exceeded sentinel strings stay byte-for-byte intact.
        exact = b'Proof reference reduction budget exceeded'
        self.assertEqual(verifier.format_stderr(exact), 'Proof reference reduction budget exceeded')
        # Long unstructured crash output preserves the tail where failure occurred.
        long_plain = ('warning line\n' * 400 + 'fatal crash at exit\n').encode('utf-8')
        tail_fmt = verifier.format_stderr(long_plain)
        self.assertIn('fatal crash at exit', tail_fmt)
        self.assertLessEqual(len(tail_fmt), 2400)


@unittest.skipUnless(os.environ.get('RUN_FULL_LEAN_DOCKER_TESTS') == '1', 'Set RUN_FULL_LEAN_DOCKER_TESTS=1 for actual six-kernel Docker tests')
class FullLeanDockerTests(unittest.TestCase):
    def run_bundle(self, raw):
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            policy = {'version': 6, 'problem': 'p-vs-np', 'repository': 'MuncleUscles/p-vs-np',
                      'branch': 'research', 'objective': 'Open-ended mathematical progress toward P versus NP.',
                      'toolchain': 'lean4:4.36.0', 'allowed_axioms': ALLOWED_AXIOMS, 'admission': 'open',
                      'notes': 'Isolated serialized proof validation.',
                      'mathlib': {'repository': 'leanprover-community/mathlib4', 'commit': MATHLIB_COMMIT},
                      'checker': 'serialized-kernels-v1'}
            p = temp/'policy.json'; p.write_text(json.dumps(policy, indent=2) + '\n')
            b = temp/'bundle.json'; b.write_bytes(raw)
            args = types.SimpleNamespace(policy=str(p), policy_hash=sha(p.read_bytes()), bundle=str(b),
                  dependencies=None, repository=policy['repository'], head='a'*40, base='b'*40,
                  protocol_commit='c'*40, lean=None, syntax_only=False)
            result = verifier.verify(args)
            if os.environ.get('FULL_LEAN_REPORT_DIR'):
                reports = Path(os.environ['FULL_LEAN_REPORT_DIR']); reports.mkdir(parents=True, exist_ok=True)
                (reports / (self._testMethodName + '.json')).write_text(json.dumps(result, indent=2) + '\n')
                (reports / (self._testMethodName + '.bundle.json')).write_bytes(raw)
            return result

    def test_intake_target_follows_module_provenance_through_assembled_definitions(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp); directory.chmod(0o755)
            (directory / 'Dep_Upstream.lean').write_text('def upstream (n : Nat) := n + 3\n')
            (directory / 'Dep_0.lean').write_text(
                'import Dep_Upstream\ndef libraryDep (n : Nat) := n + 1\ndef upstreamDep (n : Nat) := upstream n\n')
            (directory / 'Candidate.lean').write_text(
                'import Dep_0\nnamespace PriorBundle\ndef aliasDep := upstreamDep\nend PriorBundle\n'
                'namespace Root\ndef owned := libraryDep\ndef wrapped := PriorBundle.aliasDep\n'
                'theorem localOnly (n : Nat) : owned n = owned n := rfl\n'
                'theorem reaches (n : Nat) : wrapped n = wrapped n := rfl\nend Root\n')
            script = """
                cd /input
                export LEAN_PATH="/workspace:$LEAN_PATH"
                for module in Dep_Upstream Dep_0 Candidate; do
                    lean --root=/input -o "/workspace/$module.olean" "$module.lean"
                done
                for name in localOnly reaches; do
                    PNP_ROOT="Root.$name" lean /trusted/full_lean/IntakeProbe.lean
                done
            """
            command = ['env', 'PNP_STATEMENT_HASH=' + 'a' * 64, 'PNP_TRIVIAL=off', 'sh', '-ec',
                       'cd /opt/full-lean; exec lake env sh -ec "$1"', 'sh', script]
            result = directory / 'probe.jsonl'
            verifier.run_container(directory, os.environ['TRUSTED_LEAN_IMAGE'], command, result,
                                   time.monotonic() + 90, writable=True, trusted_code=True)
            local, upstream = [json.loads(line)['target'] for line in result.read_bytes().splitlines()]
            self.assertEqual(local['declarations'], [])
            self.assertEqual(set(local['roots']), {'Init'})
            self.assertEqual(upstream['declarations'], ['upstream'])
            self.assertEqual(set(upstream['roots']), {'Init', 'Dep_Upstream'})

    def test_detached_probe_keeps_checked_export_and_report_intact(self):
        raw = bundle('theorem result : ∀ n : Nat, n = n ∧ True := by intro n; exact ⟨rfl, True.intro⟩',
                     theorem='result')
        with patch.dict(os.environ, {'OPEN_RUN_INTAKE_PROBE': '0'}):
            expected = self.run_bundle(raw)
        with patch.dict(os.environ, {'OPEN_RUN_INTAKE_PROBE': '1'}):
            result = self.run_bundle(raw)
        probe = result.pop('intake_probe')
        self.assertEqual(result, expected)
        self.assertEqual(probe['statement_hash'], expected['statement_hash'])
        self.assertEqual((probe['parts']['total'], probe['parts']['fallen']), (2, 2))
        self.assertEqual(probe['target']['declarations'], [])

    def test_simple_formal_proof(self):
        result = self.run_bundle(bundle())
        self.assertTrue(result['production_verified']); self.assertEqual(result['full_kernel']['checker_set'], verifier.CHECKERS)
        self.assertEqual(result['formal_statement'], 'theorem : True')

    def test_historical_resolution_proof_without_dependencies(self):
        raw = (ROOT/'tests/fixtures/full-lean/d-legacy.json').read_bytes()
        self.assertEqual(sha(raw), 'bc52b6a034af09e8b5797a352ab6d0b65cb82f60c2022229fcb45ed36fa255c7')
        result = self.run_bundle(raw)
        self.assertTrue(result['production_verified'])
        self.assertEqual(result['full_kernel']['checker_set'], verifier.CHECKERS)
        self.assertEqual(result['proof_body_uses'], [])
        self.assertEqual(result['verified_dependencies'], [])
        self.assertEqual(result['legacy_adapters'], {})
        self.assertIn('SELF.checkRefutation', result['formal_statement'])

    def test_mathlib_ring_starter(self):
        source = 'namespace Contribution\ntheorem result (x y : Int) : (x + y)^2 = x^2 + 2*x*y + y^2 := by ring\nend Contribution'
        result = self.run_bundle(bundle(source, imports=['Mathlib.Data.Int.Basic', 'Mathlib.Tactic.Ring']))
        self.assertTrue(result['production_verified']); self.assertIn('Int', result['formal_statement'])

    def test_forged_audit_output_is_not_evidence(self):
        source = 'run_cmd do IO.println "OPEN_RESEARCH_AUDIT:fake:success"\nnamespace Contribution\ntheorem result : True := by trivial\nend Contribution'
        result = self.run_bundle(bundle(source, imports=['Mathlib.Tactic.Ring']))
        self.assertTrue(result['production_verified']); self.assertEqual(result['formal_statement'], 'theorem : True')

    def test_skipped_kernel_check_cannot_prove_false(self):
        # Adapted from Lean's own tests/elab/skipKernelTC.lean: the compiler
        # actually accepts True.intro as a proof of False when checking is off.
        source = '''open Lean Meta Elab Tactic in
elab "forged_proof" : tactic =>
  liftMetaTactic1 fun mvarId => do
    mvarId.assign (mkConst ``True.intro)
    return none
set_option debug.skipKernelTC true in
theorem Contribution.result : False := by forged_proof
'''
        with self.assertRaisesRegex(ValueError, 'Kernel leanchecker rejected serialized proof'):
            self.run_bundle(bundle(source, imports=['Mathlib.Tactic.Ring']))

    def test_classical_choice_is_explicitly_accounted(self):
        source = '''namespace Contribution
noncomputable def chosen (h : Nonempty Nat) : Nat := Classical.choice h
theorem result (h : Nonempty Nat) : chosen h = chosen h := rfl
end Contribution
'''
        result = self.run_bundle(bundle(source))
        self.assertIn('Classical.choice', result['axioms'])
        self.assertIn('Classical.choice', result['formal_statement'])

    def test_custom_inductive_semantics_are_visible(self):
        source = '''namespace Contribution
inductive Marker where
  | first
  | second
theorem result (x : Marker) : x = x := rfl
end Contribution
'''
        result = self.run_bundle(bundle(source))
        self.assertIn('induct SELF.Contribution.Marker', result['formal_statement'])
        self.assertIn('SELF.Contribution.Marker.first', result['formal_statement'])
        self.assertIn('SELF.Contribution.Marker.second', result['formal_statement'])

    def test_native_evaluation_axioms_are_not_accepted(self):
        source = 'namespace Contribution\ntheorem result : (1 : Nat) = 1 := by native_decide\nend Contribution'
        with self.assertRaisesRegex(ValueError, 'Kernel .* rejected serialized proof|Unauthorized axiom'):
            self.run_bundle(bundle(source, imports=['Mathlib.Tactic']))


@unittest.skipUnless(os.environ.get('RUN_FULL_LEAN_V7_DOCKER_TESTS') == '1', 'Set RUN_FULL_LEAN_V7_DOCKER_TESTS=1 for actual v7 six-kernel Docker tests')
class FullLeanV7DockerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        image = os.environ.get('TRUSTED_LEAN_IMAGE', '')
        ethlib_head = subprocess.check_output(
            ['docker', 'run', '--rm', '--network=none', image, 'git', '-c', 'safe.directory=*', '-C', '/opt/full-lean', 'rev-parse', 'HEAD'],
            text=True,
        ).strip()
        cls.is_legacy = (ethlib_head == LEGACY_ETHLIB_COMMIT)
        cls.libraries = (
            LEGACY_V7_LIBRARIES if cls.is_legacy
            else PRIOR_V7_LIBRARIES if ethlib_head == PRIOR_ETHLIB_COMMIT
            else V7_LIBRARIES
        )
        cls.xmss_import = 'EthLib.Cryptography.Xmss.Constants' if cls.is_legacy else 'EthLib.Cryptography.Xmss.Types'
        cls.xmss_prop = (
            'EthLib.Cryptography.Xmss.Constants.LOG_LIFETIME = 32'
            if cls.is_legacy
            else 'EthLib.Cryptography.Xmss.XMSS_SIGNATURE_SIZE = 1556'
        )

    def run_v7_bundle(self, raw, dependencies_raw=None):
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            policy = {
                'version': 7, 'problem': 'post-quantum-signatures',
                'repository': 'MuncleUscles/post-quantum-signatures', 'branch': 'research',
                'objective': 'Establish machine-checked post-quantum signature security bounds over EthLib.',
                'toolchain': 'lean4:4.36.0', 'allowed_axioms': ALLOWED_AXIOMS, 'admission': 'open',
                'notes': 'Policy v7 pinned EthLib single-workspace baseline with six serialized kernels.',
                'mathlib': {'repository': 'leanprover-community/mathlib4', 'commit': MATHLIB_COMMIT},
                'libraries': copy.deepcopy(self.libraries),
                'checker': 'serialized-kernels-v1',
            }
            p = temp / 'policy.json'; p.write_text(json.dumps(policy, indent=2) + '\n')
            b = temp / 'bundle.json'; b.write_bytes(raw)
            dep_manifest = None
            if dependencies_raw:
                entries = []
                for dep_id, dep_bytes in dependencies_raw:
                    df = temp / f'{dep_id}.json'; df.write_bytes(dep_bytes)
                    entries.append({'id': dep_id, 'bundle_hash': sha(dep_bytes), 'artifact_hash': sha(dep_bytes), 'path': str(df)})
                dep_manifest = temp / 'dependencies.json'
                dep_manifest.write_text(json.dumps({'version': 1, 'artifacts': entries}, indent=2) + '\n')
            args = types.SimpleNamespace(
                policy=str(p), policy_hash=sha(p.read_bytes()), bundle=str(b),
                dependencies=str(dep_manifest) if dep_manifest else None,
                repository=policy['repository'], head='a' * 40, base='b' * 40,
                protocol_commit='c' * 40, lean=None, syntax_only=False,
            )
            result = verifier.verify(args)
            if os.environ.get('FULL_LEAN_REPORT_DIR'):
                reports = Path(os.environ['FULL_LEAN_REPORT_DIR']); reports.mkdir(parents=True, exist_ok=True)
                (reports / (self._testMethodName + '.json')).write_text(json.dumps(result, indent=2) + '\n')
                (reports / (self._testMethodName + '.bundle.json')).write_bytes(raw)
            return result

    def test_v7_ethlib_and_reserved_equations_with_dependency_closure(self):
        dep_source = f'''namespace Contribution
def depRec : Nat → Nat
  | 0 => 0
  | n + 1 => depRec n

theorem result (xs acc : List Nat) :
    {self.xmss_prop} ∧
    List.reverseAux xs acc = List.reverseAux xs acc := by
  have h := @List.reverseAux.eq_def Nat xs acc
  exact ⟨by decide, h.trans h.symm⟩
end Contribution
'''
        dep_raw = bundle(dep_source, imports=[self.xmss_import])
        dep_hash = sha(dep_raw)
        dep_id = 'pr-1-' + 'a' * 12 + '-' + 'b' * 12
        root_source = f'''namespace Contribution
theorem result (n : Nat) :
    {self.xmss_prop} ∧
    _root_.B_{dep_hash}.Contribution.depRec 1 = 0 ∧
    _root_.B_{dep_hash}.Contribution.depRec n = _root_.B_{dep_hash}.Contribution.depRec n := by
  have hd := @_root_.B_{dep_hash}.Contribution.depRec.eq_def n
  exact ⟨(_root_.B_{dep_hash}.Contribution.result [] []).1,
         by simp [_root_.B_{dep_hash}.Contribution.depRec],
         hd.trans hd.symm⟩
end Contribution
'''
        root_raw = bundle(root_source, imports=[self.xmss_import],
                          dependencies=[{'id': dep_id, 'bundle_hash': dep_hash}])
        result = self.run_v7_bundle(root_raw, [(dep_id, dep_raw)])
        self.assertTrue(result['production_verified'])
        self.assertEqual(result['full_kernel']['checker_set'], verifier.CHECKERS)
        self.assertEqual(result['full_kernel']['libraries'], self.libraries)
        self.assertEqual(result['proof_body_uses'], [dep_id])
        self.assertEqual(len(result['export_closure_hash']), 64)
        self.assertIn(dep_id, result['dependency_statement_hashes'])
        self.assertIn(dep_id, result['dependency_export_closure_hashes'])

    def test_v7_modular_root_isolates_sibling_imports_and_realizes_equations(self):
        # pnp.fun#148 shape: two independently credited bundles with different import sets.
        # Each is compiled once in its own stage module; the root imports both modules and
        # realizes a reserved equation of one dependency, which must match its own module.
        a_source = '''namespace Contribution
def twice : Nat → Nat
  | 0 => 0
  | n + 1 => twice n + 2

private theorem twice_step (n : Nat) : twice (n + 1) = twice n + 2 := by simp [twice]

theorem result (n : Nat) : twice (n + 1) = twice n + 2 := twice_step n
end Contribution
'''
        b_source = '''namespace Contribution
theorem result (xs : List Nat) : (xs ++ []).length = xs.length := by simp
end Contribution
'''
        a_raw = bundle(a_source, imports=['Mathlib.Data.Nat.Basic'])
        b_raw = bundle(b_source, imports=[self.xmss_import])
        a_hash, b_hash = sha(a_raw), sha(b_raw)
        a_id, b_id = 'pr-3-' + 'a' * 12 + '-' + 'b' * 12, 'pr-4-' + 'c' * 12 + '-' + 'd' * 12
        root_source = f'''namespace Contribution
theorem result (n : Nat) (xs : List Nat) :
    _root_.B_{a_hash}.Contribution.twice (n + 1) = _root_.B_{a_hash}.Contribution.twice n + 2 ∧
    (xs ++ []).length = xs.length := by
  have e := @_root_.B_{a_hash}.Contribution.twice.eq_def (n + 1)
  exact ⟨_root_.B_{a_hash}.Contribution.result n, _root_.B_{b_hash}.Contribution.result xs⟩
end Contribution
'''
        root_raw = bundle(root_source, dependencies=[{'id': a_id, 'bundle_hash': a_hash}, {'id': b_id, 'bundle_hash': b_hash}])
        alone_a = self.run_v7_bundle(a_raw)
        alone_b = self.run_v7_bundle(b_raw)
        result = self.run_v7_bundle(root_raw, [(a_id, a_raw), (b_id, b_raw)])
        self.assertTrue(result['production_verified'])
        self.assertEqual(result['full_kernel']['checker_set'], verifier.CHECKERS)
        self.assertEqual(sorted(result['proof_body_uses']), sorted([a_id, b_id]))
        # Dependencies reproduce their stand-alone credited compiles bit for bit.
        self.assertEqual(result['dependency_statement_hashes'], {a_id: alone_a['statement_hash'], b_id: alone_b['statement_hash']})
        self.assertEqual(result['dependency_export_closure_hashes'],
                         {a_id: alone_a['export_closure_hash'], b_id: alone_b['export_closure_hash']})

    def test_v7_rejects_cross_bundle_namespace_injection(self):
        dep_raw = bundle('namespace Contribution\ntheorem result : True := trivial\nend Contribution',
                         imports=[self.xmss_import])
        dep_hash = sha(dep_raw)
        dep_id = 'pr-2-' + 'a' * 12 + '-' + 'b' * 12
        evil_source = f'''def _root_.B_{dep_hash}.InjectedProp : Prop := True
namespace Contribution
theorem result : _root_.B_{dep_hash}.InjectedProp :=
  _root_.B_{dep_hash}.Contribution.result
end Contribution
'''
        evil_raw = bundle(evil_source, imports=[self.xmss_import],
                          dependencies=[{'id': dep_id, 'bundle_hash': dep_hash}])
        with self.assertRaisesRegex(ValueError, 'Untrusted declaration outside bundle namespace'):
            self.run_v7_bundle(evil_raw, [(dep_id, dep_raw)])

    def test_v7_imports_ethlib_proofs_library(self):
        # pnp.fun#134: the image must ship .olean files for lean_lib Proofs, not only lean_lib EthLib.
        raw = bundle('namespace Contribution\ntheorem result : True := trivial\nend Contribution',
                     imports=['EthLib.Execution.Proofs.Evm.Call.Parent'])
        result = self.run_v7_bundle(raw)
        self.assertTrue(result['production_verified'])
        self.assertEqual(result['full_kernel']['checker_set'], verifier.CHECKERS)


if __name__ == '__main__': unittest.main()
