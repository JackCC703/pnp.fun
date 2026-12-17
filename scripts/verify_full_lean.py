#!/usr/bin/env python3
"""Verify full Lean/Mathlib bundles using separate hostile and trusted containers.

No candidate compiled object, process output claiming success, or PR build script
is trusted. Only bounded serialized proofs cross from compilation into fresh
kernel containers and the data-only semantic audit. There is no unsandboxed mode.
"""
from contextlib import ExitStack
import hashlib
import json
import math
import os
from pathlib import Path
import re
import selectors
import signal
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / 'lean'))
from problem_check import COMMIT, REPOSITORY, SLUG, require, sha, parse_policy, stable_json
from open_check import bounded_file, namespace, MAX_BUNDLE
from full_lean.bundle import (TOOLCHAIN, MATHLIB_COMMIT, ETHLIB_COMMIT, PRIOR_ETHLIB_COMMIT, LEGACY_ETHLIB_COMMIT,
                              ARKLIB_COMMIT, PQ_THEORY_VCVIO_COMMIT, PQ_THEORY_VCVIO_PR1547_COMMIT,
                              VERIFIED_ETHEREUM_LEANVM_COMMIT,
                              V7_LIBRARIES, PRIOR_V7_LIBRARIES, LEGACY_V7_LIBRARIES, PQ_THEORY_V7_LIBRARIES,
                              VERIFIED_ETHEREUM_V7_LIBRARIES,
                              V7_MANIFEST_PINS, PRIOR_V7_MANIFEST_PINS, LEGACY_V7_MANIFEST_PINS,
                              PQ_THEORY_V7_MANIFEST_PINS, VERIFIED_ETHEREUM_V7_MANIFEST_PINS,
                              V7_EXTRA_REPO_PINS, PRIOR_V7_EXTRA_REPO_PINS,
                              VERIFIED_ETHEREUM_V7_EXTRA_REPO_PINS,
                              ALLOWED_AXIOMS, policy_limits, load_closure, assemble, theorem, module_plan,
                              assemble_module, assemble_root_module)
from full_lean.legacy_adapters import applied_adapters
from full_lean.export import MAX_EXPORT, V7_MAX_EXPORT, unique, declaration_names, in_bundle_namespace

LEAN_COMMIT = '611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9'
CHECKERS = ['leanchecker', 'leanchecker-paranoid', 'lean4lean', 'nanoda', 'con-leche', 'con-ron']
PRIMITIVES = ['Nat.add', 'Nat.sub', 'Nat.mul', 'Nat.pow', 'Nat.gcd', 'Nat.div', 'Nat.mod',
              'Nat.beq', 'Nat.ble', 'Nat.land', 'Nat.lor', 'Nat.xor', 'Nat.shiftLeft',
              'Nat.shiftRight', 'String.ofList', 'Char.ofNat', 'List', 'eagerReduce',
              'Nat', 'String', 'String.mk', 'Char', 'optParam', 'autoParam', 'semiOutParam',
              'outParam', 'Quot', 'Quot.mk', 'Quot.lift', 'Quot.ind']
MAX_LOG = 32768
TOTAL_TIMEOUT = 1100
# Policy v7 only: closures of up to 16 artifacts (exact-52 is 7) with six kernels.
V7_TOTAL_TIMEOUT = 2400
# Policy v7 stage-module .olean bounds (compiled only from accepted dependency sources).
V7_MAX_MODULE_OLEAN = 256 * 1024 * 1024
V7_MAX_TOTAL_OLEAN = 1024 * 1024 * 1024
FRAME_HEADER = re.compile(rb'([A-Za-z0-9_.-]{1,64}) ([0-9]{1,12})\n')
# Policy v6 total serialized export bound (unchanged vs base commit 5318706).
MAX_TOTAL_EXPORT = 512 * 1024 * 1024
# Policy v7 total serialized export bound across dependency + candidate stages.
V7_MAX_TOTAL_EXPORT = 3072 * 1024 * 1024
IMAGE_V6 = re.compile(r'sha256:[a-f0-9]{64}')
IMAGE_V7 = re.compile(r'(?:[A-Za-z0-9][A-Za-z0-9./:_-]*@)?sha256:[a-f0-9]{64}')
MILESTONE_SLUG = re.compile(r'[a-z][a-z0-9_-]{0,63}')
DIGEST_RE = re.compile(r'[a-f0-9]{64}')
MILESTONE_LIMIT = 64
MILESTONE_KEYS = {'id', 'title', 'statement_hash', 'bonus_points', 'reserve_bps'}


def validate_policy_milestones(milestones):
    require(isinstance(milestones, list) and len(milestones) <= MILESTONE_LIMIT,
            'Bounded v7 policy milestones required')
    seen_ids = set()
    seen_hashes = set()
    for item in milestones:
        require(isinstance(item, dict) and set(item) == MILESTONE_KEYS,
                'Exact v7 policy milestone fields required')
        require(isinstance(item['id'], str) and MILESTONE_SLUG.fullmatch(item['id'])
                and item['id'] not in seen_ids, 'Unique v7 milestone slug required')
        seen_ids.add(item['id'])
        require(isinstance(item['title'], str) and len(item['title'].strip()) >= 8
                and len(item['title']) <= 200, 'Bounded v7 milestone title required')
        require(isinstance(item['statement_hash'], str) and DIGEST_RE.fullmatch(item['statement_hash'])
                and item['statement_hash'] not in seen_hashes, 'Unique v7 milestone statement_hash required')
        seen_hashes.add(item['statement_hash'])
        require(type(item['bonus_points']) is int and 100 <= item['bonus_points'] <= 10000,
                'Milestone bonus_points must be 100..10000')
        require(type(item['reserve_bps']) is int and 0 <= item['reserve_bps'] <= 8000,
                'Milestone reserve_bps must be 0..8000')


def policy_no_self_defs(policy):
    return policy.get('noSelfDefsInStatement') is True or policy.get('no_self_defs_in_statement') is True


def policy_ethlib_lint(policy):
    return policy.get('ethlibLint') is True or policy.get('ethlib_lint') is True


def policy_baseline_only_statement(policy):
    return policy.get('baselineOnlyStatement') is True


def policy_input(args):
    raw = bounded_file(args.policy, 65536)
    require(sha(raw) == args.policy_hash, 'Full Lean policy hash mismatch')
    policy = parse_policy(raw)
    version = policy.get('version')
    base_keys = {'version', 'problem', 'repository', 'branch', 'objective', 'toolchain',
                 'allowed_axioms', 'admission', 'notes', 'mathlib', 'checker'}
    has_image = version == 7 and 'image' in policy
    has_no_self_camel = version == 7 and 'noSelfDefsInStatement' in policy
    has_no_self_snake = version == 7 and 'no_self_defs_in_statement' in policy
    require(not (has_no_self_camel and has_no_self_snake),
            'Specify at most one of noSelfDefsInStatement or no_self_defs_in_statement')
    no_self_keys = ({'noSelfDefsInStatement'} if has_no_self_camel
                    else {'no_self_defs_in_statement'} if has_no_self_snake else set())
    has_ethlib_camel = version == 7 and 'ethlibLint' in policy
    has_ethlib_snake = version == 7 and 'ethlib_lint' in policy
    require(not (has_ethlib_camel and has_ethlib_snake),
            'Specify at most one of ethlibLint or ethlib_lint')
    ethlib_keys = ({'ethlibLint'} if has_ethlib_camel
                   else {'ethlib_lint'} if has_ethlib_snake else set())
    has_allow_notes = version == 7 and 'allowResearchNotes' in policy
    has_rust_repro = version == 7 and 'researchNoteRequireRustRepro' in policy
    note_flag_keys = (({'allowResearchNotes'} if has_allow_notes else set())
                      | ({'researchNoteRequireRustRepro'} if has_rust_repro else set()))
    has_baseline_only = version == 7 and 'baselineOnlyStatement' in policy
    baseline_only_keys = {'baselineOnlyStatement'} if has_baseline_only else set()
    has_milestones = version == 7 and 'milestones' in policy
    expected_keys = (base_keys | ({'libraries'} if version == 7 else set())
                     | ({'image'} if has_image else set()) | no_self_keys | ethlib_keys | note_flag_keys
                     | baseline_only_keys | ({'milestones'} if has_milestones else set()))
    require(type(version) is int and version in (6, 7) and set(policy) == expected_keys,
            'Exact v6 or v7 policy required')
    for key in no_self_keys | ethlib_keys | note_flag_keys | baseline_only_keys:
        require(type(policy[key]) is bool, f'Boolean {key} policy flag required')
    require(not (policy.get('allowResearchNotes') is False and policy.get('researchNoteRequireRustRepro') is True),
            'Contradictory policy flags: researchNoteRequireRustRepro cannot be true when allowResearchNotes is false')
    if has_milestones:
        validate_policy_milestones(policy['milestones'])
    require(isinstance(policy['problem'], str) and SLUG.fullmatch(policy['problem'])
            and policy['repository'] == args.repository and policy['branch'] == 'research'
            and policy['admission'] == 'open', 'Open policy identity mismatch')
    require(policy['toolchain'] == TOOLCHAIN and policy['allowed_axioms'] == ALLOWED_AXIOMS
            and policy['checker'] == 'serialized-kernels-v1'
            and policy['mathlib'] == {'repository': 'leanprover-community/mathlib4', 'commit': MATHLIB_COMMIT},
            'Pinned compiler, Mathlib, axioms and kernel pipeline required')
    if version == 7:
        require(policy['libraries'] in (V7_LIBRARIES, PRIOR_V7_LIBRARIES, LEGACY_V7_LIBRARIES,
                                        PQ_THEORY_V7_LIBRARIES, VERIFIED_ETHEREUM_V7_LIBRARIES),
                'Pinned v7 upstream libraries required')
        if has_image:
            require(isinstance(policy['image'], str) and IMAGE_V7.fullmatch(policy['image']),
                    'Pinned v7 Docker image digest required')
    require(isinstance(policy['objective'], str) and 20 <= len(policy['objective']) <= 2000
            and isinstance(policy['notes'], str) and len(policy['notes']) <= 2000, 'Bounded policy text required')
    return raw, policy


def docker_command(directory, image, name, command, writable=False, trusted_code=False, policy_version=6):
    image_re = IMAGE_V7 if policy_version >= 7 else IMAGE_V6
    require(isinstance(image, str) and image_re.fullmatch(image),
            'Pinned full Lean Docker image required')
    memory = '8g' if policy_version >= 7 else '4g'
    fsize = V7_MAX_EXPORT if policy_version >= 7 else MAX_EXPORT
    result = ['docker', 'run', '--rm', '--pull=never', '--platform=linux/amd64', '--name', name,
              '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
              '--cpus=2', f'--memory={memory}', f'--memory-swap={memory}', '--pids-limit=128',
              '--ulimit=nofile=1024:1024', f'--ulimit=fsize={fsize}:{fsize}', '--user=65534:65534',
              '--env=LEAN_ABORT_ON_PANIC=1', '--env=HOME=/tmp',
              # All repositories visible here belong to this reviewed read-only
              # image; input mounts contain only proof data/source, never .git.
              '--env=GIT_CONFIG_COUNT=1', '--env=GIT_CONFIG_KEY_0=safe.directory',
              '--env=GIT_CONFIG_VALUE_0=*',
              '--tmpfs=/tmp:rw,noexec,nosuid,size=256m', '-v', str(directory) + ':/input:ro']
    if writable: result += ['--tmpfs=/workspace:rw,noexec,nosuid,size=2g,mode=1777']
    if trusted_code: result += ['-v', str(ROOT / 'lean') + ':/trusted:ro']
    return result + [image] + command


DIAG_HEADER = re.compile(r'^(?:/|\S).*?:\d+:\d+:\s+(error|warning|info):', re.MULTILINE)


def format_stderr(raw_bytes, limit=2400):
    """Surface real compiler `: error:` blocks even after KB of dependency warnings (#208)."""
    text = raw_bytes.decode('utf-8', 'replace')
    matches = list(DIAG_HEADER.finditer(text))
    if any(m.group(1) == 'error' for m in matches) and any(m.group(1) != 'error' for m in matches):
        spans = [(matches[i].start(), matches[i + 1].start() if i + 1 < len(matches) else len(text), matches[i].group(1))
                 for i in range(len(matches))]
        err_parts = [text[s:e].rstrip() for s, e, kind in spans if kind == 'error']
        omitted = sum(1 for _, _, kind in spans if kind != 'error')
        summary = '\n'.join(err_parts)
        if omitted:
            summary += f'\n({omitted} earlier warning/info diagnostic(s) omitted)'
        return summary[:limit]
    if len(text) <= limit:
        return text
    return '...[earlier stderr omitted]...\n' + text[-(limit - 31):]


class StageTimeout(ValueError):
    pass


def time_left(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise StageTimeout('Full verifier timed out')
    return remaining


def process(command, output, deadline, maximum=MAX_LOG):
    """Stream bounded stdout to a new file; stderr can never become proof data."""
    time_left(deadline)
    child = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    size, errors, error_size = 0, [], 0
    try:
        with open(output, 'xb') as destination, selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ, 'out')
            selector.register(child.stderr, selectors.EVENT_READ, 'err')
            while selector.get_map():
                for key, _ in selector.select(min(0.1, time_left(deadline))):
                    chunk = os.read(key.fileobj.fileno(), 65536)
                    if not chunk: selector.unregister(key.fileobj); continue
                    if key.data == 'out':
                        size += len(chunk); require(size <= maximum, 'Verifier stdout exceeds bound'); destination.write(chunk)
                    else:
                        error_size += len(chunk); require(error_size <= MAX_LOG, 'Verifier stderr exceeds bound'); errors.append(chunk)
            status = child.wait(timeout=time_left(deadline))
        require(status == 0, 'Isolated stage rejected input: ' + format_stderr(b''.join(errors)))
    finally:
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL); child.wait(timeout=5)
        child.stdout.close(); child.stderr.close()


def run_container(directory, image, command, output, deadline, maximum=MAX_LOG, writable=False, trusted_code=False, policy_version=6):
    name = 'open-full-' + os.urandom(8).hex()
    try:
        process(docker_command(directory, image, name, command, writable, trusted_code, policy_version=policy_version), output, deadline, maximum)
    finally:
        try:
            subprocess.run(['docker', 'rm', '--force', name], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=10, check=False)
        except (OSError, subprocess.SubprocessError): pass


# Retain only the root compiler's private tmpfs for optional diagnostics. Stream
# the unmodified export through the usual stdout bound. Kernel/audit containers
# never mount this tmpfs. The probe only runs AFTER the mandatory work finishes.
class RootCompiler:
    def __init__(self, cleanup):
        self.name = 'open-intake-' + os.urandom(8).hex()
        self.cleanup = cleanup
        self.paused = False

    def close(self):
        try:
            subprocess.run(['docker', 'rm', '--force', self.name], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=5, check=False)
        except (OSError, subprocess.SubprocessError):
            pass

    def compile(self, inputs, image, command, output, deadline, maximum, writable, policy_version):
        start = docker_command(inputs, image, self.name, ['sleep', str(V7_TOTAL_TIMEOUT + 60)],
                               writable=True, trusted_code=True, policy_version=policy_version)
        start.insert(2, '--detach')
        self.cleanup.callback(self.close)
        process(start, output.with_suffix('.cid'), deadline, 128)
        process(['docker', 'exec', self.name] + command, output, deadline, maximum)
        # Freeze the candidate namespace while independent containers run. A
        # background child of the compiler must not compete with kernel stages.
        try:
            process(['docker', 'pause', self.name], output.with_suffix('.paused'), min(deadline, time.monotonic()+3), 128)
            self.paused = True
        except (OSError, ValueError, subprocess.SubprocessError):
            self.close()
            self.paused = False

    def observe(self, root, statement_hash, output, deadline):
        if not self.paused:
            return None
        command = ['docker', 'exec', '--env', 'PNP_ROOT=' + theorem(root),
                   '--env', 'PNP_TRIVIAL=' + ('off' if os.environ.get('OPEN_INTAKE_TRIVIAL') == 'off' else 'report'),
                   '--env', 'PNP_STATEMENT_HASH=' + statement_hash, self.name, 'sh', '-ec',
                   "cd /opt/full-lean; exec lake env sh -ec '"
                   'export LEAN_PATH="/workspace:/input/modules:$LEAN_PATH:/opt/extra-lean/lib"; '
                   "exec lean --trust=0 /trusted/full_lean/IntakeProbe.lean'"]
        try:
            # Leave cleanup time inside the original verifier deadline. No
            # optional process can consume time reserved for the six kernels.
            setting = os.environ.get('OPEN_INTAKE_PROBE_SECONDS', '').strip()
            try:
                seconds = float(setting)
            except ValueError:
                seconds = 90
            if not math.isfinite(seconds) or seconds < 0:
                seconds = 90
            probe_deadline = min(time.monotonic() + seconds, deadline - 6)
            process(['docker', 'unpause', self.name], output.with_suffix('.unpaused'), probe_deadline, 128)
            trivial_off = os.environ.get('OPEN_INTAKE_TRIVIAL') == 'off'
            try:
                process(command, output, probe_deadline, 16384)
                time_left(probe_deadline)
            except (StageTimeout, subprocess.TimeoutExpired):
                # Discard any partial tactic output after the first newline.
                first, newline, _ = output.read_bytes().partition(b'\n')
                require(newline, 'Incomplete target record')
                lines = [first]
            else:
                *lines, tail = output.read_bytes().split(b'\n')
                require(tail == b'' and len(lines) == (1 if trivial_off else 2), 'Unexpected probe lines')
            target = json.loads(lines[0], object_pairs_hook=unique)
            require(isinstance(target, dict) and set(target) == {'statement_hash', 'target'}, 'Unexpected target record')
            parts = None
            if len(lines) == 2:
                record = json.loads(lines[1], object_pairs_hook=unique)
                require(isinstance(record, dict) and set(record) == {'parts'} and isinstance(record['parts'], dict),
                        'Expected tactic observations')
                parts = record['parts']
            return validate_intake_probe({**target, 'parts': parts}, statement_hash)
        except (OSError, ValueError, TypeError, KeyError, RecursionError, subprocess.SubprocessError):
            return None


def validate_intake_probe(probe, statement_hash):
    require(isinstance(probe, dict) and set(probe) == {'statement_hash', 'target', 'parts'}
            and probe['statement_hash'] == statement_hash, 'Unexpected probe identity')
    target, parts = probe['target'], probe['parts']
    require(isinstance(target, dict) and set(target) == {'roots', 'declarations', 'truncated'}
            and (parts is None or isinstance(parts, dict) and set(parts) == {'total', 'fallen', 'by_tactic'}), 'Unexpected probe fields')
    roots, names = target['roots'], target['declarations']
    require(isinstance(roots, dict) and len(roots) <= 128 and all(
            re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,79}', key) and type(n) is int and 0 < n <= 400000
            for key, n in roots.items()), 'Invalid module counts')
    require(isinstance(names, list) and len(names) <= 200 and type(target['truncated']) is bool
            and all(isinstance(n, str) and n.isprintable() and 0 < len(n) <= 512 for n in names)
            and len(set(names)) == len(names), 'Invalid declarations')
    # The evidence writer rejects token-shaped text anywhere in a report.
    # Treat a diagnostic that cannot be persisted as unavailable.
    require(not any(re.search(r'glk_[A-Za-z0-9._~-]{8,}', n) for n in [*roots, *names]),
            'Unpublishable diagnostic name')
    if parts is None:
        return probe
    tactics = parts['by_tactic']
    require(type(parts['fallen']) is int and type(parts['total']) is int and
            0 <= parts['fallen'] <= parts['total'] <= 400000 and parts['total'] > 0 and
            isinstance(tactics, dict) and set(tactics) <=
            {'rfl', 'simp_all', 'simp_all+defs', 'decide', 'omega', 'defs+split', 'grind'} and
            all(type(n) is int and n > 0 for n in tactics.values()) and
            sum(tactics.values()) == parts['fallen'], 'Invalid tactic counts')
    return probe


def file_hash(path):
    h = hashlib.sha256()
    with open(path, 'rb') as stream:
        for chunk in iter(lambda: stream.read(65536), b''): h.update(chunk)
    return h.hexdigest()


def write_input(directory, name, data):
    path = directory / name
    path.write_bytes(data); path.chmod(0o444)
    return path


def link_readonly(source, destination):
    # All stages use this one private temporary filesystem. Read-only hardlinks
    # avoid multiplying a hostile export's bounded disk consumption per checker.
    source.chmod(0o444)
    os.link(source, destination)


def verify_kernels(export_path, image, directory, deadline, policy_version=6):
    # Only serialized data/config enters these containers. There is no Candidate
    # source, .olean, .so, Lake configuration or attacker-writable shared volume.
    inputs = directory / 'kernel-input'; inputs.mkdir(mode=0o755)
    proof = inputs / 'proof.ndjson'; link_readonly(export_path, proof)
    config = {'use_stdin': False, 'export_file_path': '/input/proof.ndjson',
              'permitted_axioms': ALLOWED_AXIOMS, 'unpermitted_axiom_hard_error': True,
              'num_threads': 2, 'nat_extension': True, 'string_extension': True}
    write_input(inputs, 'nanoda.json', stable_json(config).encode())
    con_args = ['--jobs=2', '/input/proof.ndjson'] if policy_version >= 7 else ['/input/proof.ndjson']
    commands = [
        ['leanchecker', '--silent', '--from-export', '/input/proof.ndjson'],
        ['leanchecker-paranoid', '--silent', '--from-export', '/input/proof.ndjson'],
        ['lean4lean', '--import', '/input/proof.ndjson'],
        ['nanoda_bin', '/input/nanoda.json'],
        ['con-leche'] + con_args, ['con-ron'] + con_args,
    ]
    for index, command in enumerate(commands):
        try:
            run_container(inputs, image, ['/opt/lean/bin/' + command[0]] + command[1:],
                          directory / ('kernel-' + str(index) + '.log'), deadline, policy_version=policy_version)
        except ValueError as error:
            raise ValueError('Kernel ' + CHECKERS[index] + ' rejected serialized proof: ' + str(error)) from error


def export_candidate(items, image, directory, deadline, maximum=None, policy_version=6, check_kernels=True, run=None):
    stage_max = V7_MAX_EXPORT if policy_version >= 7 else MAX_EXPORT
    if maximum is None:
        maximum = stage_max
    source, imports = assemble(items, policy_version=policy_version)
    inputs = directory / 'source-input'; inputs.mkdir(mode=0o755)
    write_input(inputs, 'Candidate.lean', source)
    targets = [theorem(item) for item in items] + PRIMITIVES + ALLOWED_AXIOMS
    # Every interpolated argument is generated from strict identifier/hash data.
    if policy_version >= 7:
        script = ('cd /opt/full-lean\n'
                  'lake env sh -eu -c \'export LEAN_PATH="$LEAN_PATH:/opt/extra-lean/lib"; '
                  'lean --root=/input --trust=0 -DmaxHeartbeats=2000000 '
                  '-o /workspace/Candidate.olean /input/Candidate.lean >&2; '
                  'export LEAN_PATH="/workspace:$LEAN_PATH"; '
                  'exec /opt/lean/bin/leanexport Candidate -- ' + ' '.join(targets) + "'\n")
    else:
        script = ('cd /opt/full-lean\n'
                  'lake env lean --root=/input --trust=0 -DmaxHeartbeats=2000000 '
                  '-o /workspace/Candidate.olean /input/Candidate.lean >&2\n'
                  'lake env sh -eu -c \'export LEAN_PATH="/workspace:$LEAN_PATH"; '
                  'exec /opt/lean/bin/leanexport Candidate -- ' + ' '.join(targets) + "'\n")
    output = directory / 'proof.ndjson'
    try:
        (run or run_container)(inputs, image, ['sh', '-eu', '-c', script], output, deadline, min(stage_max, maximum), writable=True, policy_version=policy_version)
    except ValueError as error:
        raise ValueError('Compiler/exporter rejected source: ' + str(error)) from error
    if check_kernels:
        verify_kernels(output, image, directory, deadline, policy_version=policy_version)
    return output, source, imports


def split_frames(stream_path, expected, directory):
    """Split one bounded framed stage stdout (`<name> <size>\\n<bytes>`...) into exact expected files.

    The frame names, order and per-file bounds are fixed by the trusted caller; any
    deviation, truncation or trailing byte rejects the whole stage.
    """
    result = {}
    with open(stream_path, 'rb') as source:
        for name, maximum in expected:
            match = FRAME_HEADER.fullmatch(source.readline(96))
            require(match is not None and match.group(1).decode('ascii') == name, 'Unexpected stage output frame')
            size = int(match.group(2)); require(size <= maximum, 'Stage output frame exceeds bound')
            path = directory / name
            with open(path, 'xb') as destination:
                remaining = size
                while remaining:
                    chunk = source.read(min(remaining, 1 << 20))
                    require(chunk, 'Truncated stage output frame')
                    destination.write(chunk); remaining -= len(chunk)
            path.chmod(0o444)
            result[name] = path
        require(source.read(1) == b'', 'Unexpected trailing stage output')
    stream_path.unlink()
    return result


def compile_stage_modules(plan, artifacts, order, image, directory, deadline, export_budget, policy_version=7):
    """Compile every stage module ONCE from accepted dependency sources only (never the root
    candidate), exporting each dependency from the module that hosts it.

    Returns ({module name: .olean path}, {order index: dependency export path}).
    """
    stage_max = V7_MAX_EXPORT
    index = {key: i for i, key in enumerate(order)}
    inputs = directory / 'modules-input'; inputs.mkdir(mode=0o755)
    sources = inputs / 'src'; sources.mkdir(mode=0o755)
    expected = []
    # Every interpolated argument is generated from strict identifier/hash data.
    lines = ['set -eu', 'export LEAN_PATH="/workspace:$LEAN_PATH:/opt/extra-lean/lib"',
             'emit() { printf "%s %s\\n" "$1" "$(wc -c < "$2" | tr -d " ")"; cat "$2"; }']
    for module in plan['modules']:
        name = module['name']
        folder = sources / name; folder.mkdir(mode=0o755)
        write_input(folder, 'Candidate.lean', assemble_module(module['head'], module, artifacts, policy_version=policy_version))
        # Main module name is `Candidate` (as in every monolithic compile); only the file differs.
        lines += [f'lean --root=/input/src/{name} --trust=0 -DmaxHeartbeats=2000000 '
                  f'-o /workspace/{name}.olean /input/src/{name}/Candidate.lean >&2',
                  f'emit {name}.olean /workspace/{name}.olean']
        expected.append((name + '.olean', V7_MAX_MODULE_OLEAN))
        for key in sorted((k for k in module['local'] if plan['hosting'][k] == name), key=index.get):
            ancestors = _ancestors(artifacts[key], artifacts)
            targets = [theorem(artifacts[k]) for k in order if k in ancestors] + [theorem(artifacts[key])] + PRIMITIVES + ALLOWED_AXIOMS
            filename = f'dependency-{index[key]}.ndjson'
            lines += [f'/opt/lean/bin/leanexport {name} -- ' + ' '.join(targets) + ' > /workspace/export.ndjson',
                      f'emit {filename} /workspace/export.ndjson', 'rm -f /workspace/export.ndjson']
            expected.append((filename, stage_max))
    write_input(inputs, 'run.sh', ('\n'.join(lines) + '\n').encode())
    frames = directory / 'modules.frames'
    maximum = export_budget + V7_MAX_TOTAL_OLEAN + 128 * len(expected)
    try:
        run_container(inputs, image, ['sh', '-eu', '-c', 'cd /opt/full-lean; exec lake env sh -eu /input/run.sh'],
                      frames, deadline, maximum, writable=True, policy_version=policy_version)
    except ValueError as error:
        raise ValueError('Compiler/exporter rejected accepted dependency module: ' + str(error)) from error
    files = split_frames(frames, expected, directory)
    oleans = {name[:-len('.olean')]: path for name, path in files.items() if name.endswith('.olean')}
    exports = {int(name[len('dependency-'):-len('.ndjson')]): path for name, path in files.items() if name.endswith('.ndjson')}
    require(sum(p.stat().st_size for p in oleans.values()) <= V7_MAX_TOTAL_OLEAN, 'Stage module objects exceed bound')
    require(sum(p.stat().st_size for p in exports.values()) <= export_budget, 'Total serialized export exceeds bound')
    return oleans, exports


def module_closure(plan, names):
    by_name = {module['name']: module for module in plan['modules']}
    seen, todo = [], list(names)
    while todo:
        name = todo.pop()
        if name not in seen:
            seen.append(name); todo.extend(by_name[name]['imports'])
    return sorted(seen)


def mount_modules(inputs, oleans, names):
    folder = inputs / 'modules'; folder.mkdir(mode=0o755)
    for name in names:
        os.link(oleans[name], folder / (name + '.olean'))


def export_modular_candidate(root, artifacts, order, plan, oleans, image, directory, deadline, maximum, policy_version=7, run=None):
    """Compile only the root block against read-only stage modules, then run all six kernels."""
    inputs = directory / 'source-input'; inputs.mkdir(mode=0o755)
    write_input(inputs, 'Candidate.lean', assemble_root_module(root, artifacts, order, plan['root']['imports'], policy_version=policy_version))
    mount_modules(inputs, oleans, module_closure(plan, plan['root']['imports']))
    targets = [theorem(artifacts[key]) for key in order] + [theorem(root)] + PRIMITIVES + ALLOWED_AXIOMS
    script = ('cd /opt/full-lean\n'
              'lake env sh -eu -c \'export LEAN_PATH="/input/modules:/workspace:$LEAN_PATH:/opt/extra-lean/lib"; '
              'lean --root=/input --trust=0 -DmaxHeartbeats=2000000 -o /workspace/Candidate.olean /input/Candidate.lean >&2; '
              'exec /opt/lean/bin/leanexport Candidate -- ' + ' '.join(targets) + "'\n")
    output = directory / 'proof.ndjson'
    try:
        (run or run_container)(inputs, image, ['sh', '-eu', '-c', script], output, deadline, min(V7_MAX_EXPORT, maximum),
                      writable=True, policy_version=policy_version)
    except ValueError as error:
        raise ValueError('Compiler/exporter rejected source: ' + str(error)) from error
    verify_kernels(output, image, directory, deadline, policy_version=policy_version)
    return output


def realize_from_module(items, item_prefix, module_name, plan, oleans, reference_exports, image, directory, deadline, maximum, policy_version=7):
    """Realize on-demand reserved declarations on the dependency's own accepted stage module (never the root candidate)."""
    inputs = directory / 'realize-input'; inputs.mkdir(mode=0o755)
    mount_modules(inputs, oleans, module_closure(plan, [module_name]))
    mounted_exports = []
    for idx, ref_path in enumerate(reference_exports):
        name = f'ref-{idx}.ndjson'
        link_readonly(ref_path, inputs / name)
        mounted_exports.append('/input/' + name)
    plan_json = {
        'policy_version': policy_version, 'imports': [module_name], 'search_paths': ['/input/modules'],
        'exports': mounted_exports, 'seeds': [theorem(item) for item in items] + PRIMITIVES + ALLOWED_AXIOMS,
        'prefix': item_prefix,
    }
    write_input(inputs, 'realize-plan.json', stable_json(plan_json).encode())
    output = directory / 'realized.ndjson'
    try:
        run_container(inputs, image, ['sh', '-eu', '-c', 'cd /opt/full-lean; exec lake env sh -eu -c '
                                      '\'export LEAN_PATH="$LEAN_PATH:/opt/extra-lean/lib"; '
                                      'exec lean --run /trusted/full_lean/ExportBaseline.lean /input/realize-plan.json\''],
                      output, deadline, min(V7_MAX_EXPORT, maximum), trusted_code=True, policy_version=policy_version)
    except ValueError as error:
        raise ValueError('Dependency realization rejected source: ' + str(error)) from error
    return output


def _ancestors(item, artifacts):
    found = set()

    def collect(record):
        for pin in record['bundle']['dependencies']:
            if pin['id'] not in found:
                found.add(pin['id']); collect(artifacts[pin['id']])
    collect(item)
    return found


def verify(args):
    for key in ('head', 'base', 'protocol_commit'):
        require(isinstance(getattr(args, key), str) and COMMIT.fullmatch(getattr(args, key)), 'Exact commit bindings required')
    require(isinstance(args.repository, str) and REPOSITORY.fullmatch(args.repository), 'Repository binding required')
    require(not getattr(args, 'lean', None), 'Full Lean has no unsandboxed execution mode')
    policy_bytes, policy = policy_input(args)
    version = policy['version']
    raw = bounded_file(args.bundle, policy_limits(version)['max_bundle'])
    manifest = bounded_file(args.dependencies, 65536) if args.dependencies else b'{\n  "version": 1,\n  "artifacts": []\n}\n'
    root, artifacts, order = load_closure(raw, manifest, policy_version=version, ethlib_lint=policy_ethlib_lint(policy))
    source, imports = assemble([artifacts[key] for key in order] + [root], policy_version=version)
    if getattr(args, 'syntax_only', False):
        return {'result': 'syntax-pass', 'mode': 'syntax-only', 'checker': 'open-mathematics-v5',
                'verified': False, 'production_verified': False, 'verification': 'syntax-only',
                'bundle_hash': root['bundle_hash'], 'toolchain': TOOLCHAIN,
                'note': 'Envelope validation only; no Lean source has been executed or proved.'}
    image = os.environ.get('TRUSTED_LEAN_IMAGE', '')
    if version == 7 and 'image' in policy:
        require(image == policy['image'], 'Trusted Lean image differs from policy image pin')
    max_total_export = V7_MAX_TOTAL_EXPORT if version >= 7 else MAX_TOTAL_EXPORT
    stage_max_export = V7_MAX_EXPORT if version >= 7 else MAX_EXPORT
    deadline = time.monotonic() + (V7_TOTAL_TIMEOUT if version >= 7 else TOTAL_TIMEOUT)
    with tempfile.TemporaryDirectory(prefix='open-full-lean-') as temp, ExitStack() as cleanup:
        compiler = (RootCompiler(cleanup) if root['bundle']['version'] == 2 and
                    os.environ.get('OPEN_RUN_INTAKE_PROBE') == '1' else None)
        root_options = {'run': compiler.compile} if compiler else {}
        directory = Path(temp); directory.chmod(0o755)
        audit_inputs = directory / 'audit-input'; audit_inputs.mkdir(mode=0o755)
        if version < 7:
            # Exact commit 5318706 v6 execution schedule.
            dependency_plans, export_bytes = [], 0
            for index, key in enumerate(order):
                item = artifacts[key]
                ancestors = set()
                def collect(record):
                    for pin in record['bundle']['dependencies']:
                        if pin['id'] not in ancestors:
                            ancestors.add(pin['id']); collect(artifacts[pin['id']])
                collect(item)
                items = [artifacts[k] for k in order if k in ancestors] + [item]
                stage = directory / ('dependency-' + str(index)); stage.mkdir(mode=0o755)
                path, _, _ = export_candidate(items, image, stage, deadline, max_total_export - export_bytes,
                                              policy_version=version, check_kernels=True)
                export_bytes += path.stat().st_size
                filename = 'dependency-' + str(index) + '.ndjson'
                link_readonly(path, audit_inputs / filename)
                dependency_plans.append({'id': key, 'theorem': theorem(item), 'file': filename,
                                         'ancestors': [k for k in order if k in ancestors]})
            stage = directory / 'candidate'; stage.mkdir(mode=0o755)
            export_path, actual_source, _ = export_candidate([artifacts[key] for key in order] + [root], image, stage, deadline,
                                                             max_total_export - export_bytes, policy_version=version, check_kernels=True, **root_options)
            require(actual_source == source, 'Source assembly changed')
            link_readonly(export_path, audit_inputs / 'candidate.ndjson')
            baseline_plan = {'imports': imports, 'exports': ['/input/candidate.ndjson'] +
                             ['/input/' + item['file'] for item in dependency_plans]}
        else:
            # Policy v7 stage-module schedule (lean/full_lean/bundle.py: module_plan). Accepted
            # dependency sources compile once into stage modules in one container that never sees
            # the root source; each dependency is exported from its hosting module. The root is
            # then compiled (monolithic, or against read-only stage modules) and kernel-checked.
            plan = module_plan(root, artifacts, order, policy_version=version)
            oleans, dependency_exports = {}, {}
            if order:
                modules_stage = directory / 'modules'; modules_stage.mkdir(mode=0o755)
                oleans, dependency_exports = compile_stage_modules(plan, artifacts, order, image, modules_stage, deadline,
                                                                   max_total_export, policy_version=version)
            export_bytes = sum(path.stat().st_size for path in dependency_exports.values())
            stage = directory / 'candidate'; stage.mkdir(mode=0o755)
            if plan['root']['kind'] == 'modular':
                export_path = export_modular_candidate(root, artifacts, order, plan, oleans, image, stage, deadline,
                                                       max_total_export - export_bytes, policy_version=version, **root_options)
            else:
                export_path, actual_source, _ = export_candidate([artifacts[key] for key in order] + [root], image, stage, deadline,
                                                                 max_total_export - export_bytes, policy_version=version, check_kernels=True, **root_options)
                require(actual_source == source, 'Source assembly changed')
            export_bytes += export_path.stat().st_size
            require(export_bytes <= max_total_export, 'Total serialized export exceeds bound')
            link_readonly(export_path, audit_inputs / 'candidate.ndjson')
            names_cache = {}

            def names_of(path):
                if path not in names_cache:
                    names_cache[path] = declaration_names(path, max_export=stage_max_export)
                return names_cache[path]
            plans_by_index, downstream_exports = {}, [export_path]
            for index in range(len(order) - 1, -1, -1):
                key = order[index]
                item = artifacts[key]
                ancestors = _ancestors(item, artifacts)
                own_path = dependency_exports[index]
                prefix = namespace(item['bundle_hash'])
                # Single-pass host scan (cached per export): a realization container is spawned only
                # when a downstream export names a declaration under B_<dep> absent from its own export.
                own_names = names_of(own_path)
                # Only exports that name an extra B_<dep> declaration can contribute to realization;
                # the dependency's own declarations are the closure of the seeds themselves.
                sources = [path for path in downstream_exports
                           if any(in_bundle_namespace(name, prefix) and name not in own_names for name in names_of(path))]
                realized_path = None
                if sources:
                    realize_stage = directory / ('dependency-' + str(index) + '-realized'); realize_stage.mkdir(mode=0o755)
                    realized_path = realize_from_module(
                        [artifacts[k] for k in order if k in ancestors] + [item], prefix, plan['hosting'][key], plan, oleans,
                        sources, image, realize_stage, deadline, max_total_export - export_bytes,
                        policy_version=version,
                    )
                filename = 'dependency-' + str(index) + '.ndjson'
                link_readonly(own_path, audit_inputs / filename)
                downstream_exports.append(own_path)
                plan_entry = {
                    'id': key, 'bundle_hash': item['bundle_hash'], 'theorem': theorem(item),
                    'file': filename, 'ancestors': [k for k in order if k in ancestors],
                }
                if item.get('legacy_disclosure') is True:
                    plan_entry['legacy_disclosure'] = True
                if realized_path is not None:
                    export_bytes += realized_path.stat().st_size
                    require(export_bytes <= max_total_export, 'Total serialized export exceeds bound')
                    realized_filename = 'dependency-' + str(index) + '-realized.ndjson'
                    link_readonly(realized_path, audit_inputs / realized_filename)
                    downstream_exports.append(realized_path)
                    plan_entry['realized_file'] = realized_filename
                plans_by_index[index] = plan_entry
            dependency_plans = [plans_by_index[i] for i in range(len(order))]
            baseline_plan = {'policy_version': version, 'imports': imports, 'exports': ['/input/candidate.ndjson']}
        write_input(audit_inputs, 'baseline-plan.json', stable_json(baseline_plan).encode())
        baseline_path = directory / 'baseline.ndjson'
        pin_check = ''
        baseline_cmd = 'cd /opt/full-lean; exec lake env lean --run /trusted/full_lean/ExportBaseline.lean /input/baseline-plan.json'
        if version == 7:
            if policy['libraries'] == LEGACY_V7_LIBRARIES:
                pin_check = f'test "$(git -C /opt/full-lean rev-parse HEAD)" = {LEGACY_ETHLIB_COMMIT}; ' + ''.join(
                    f'test "$(git -C /opt/full-lean/.lake/packages/{pkg} rev-parse HEAD)" = {rev}; '
                    for pkg, rev in LEGACY_V7_MANIFEST_PINS
                )
            elif policy['libraries'] == PRIOR_V7_LIBRARIES:
                pin_check = (
                    f'test "$(git -C /opt/full-lean rev-parse HEAD)" = {PRIOR_ETHLIB_COMMIT}; '
                    + ''.join(
                        f'test "$(git -C /opt/full-lean/.lake/packages/{pkg} rev-parse HEAD)" = {rev}; '
                        for pkg, rev in PRIOR_V7_MANIFEST_PINS
                    )
                    + ''.join(
                        f'test "$(git -C {repo_dir} rev-parse HEAD)" = {rev}; '
                        for repo_dir, rev in PRIOR_V7_EXTRA_REPO_PINS
                    )
                )
                baseline_cmd = ('cd /opt/full-lean; exec lake env sh -eu -c '
                                '\'export LEAN_PATH="$LEAN_PATH:/opt/extra-lean/lib"; '
                                'exec lean --run /trusted/full_lean/ExportBaseline.lean /input/baseline-plan.json\'')
            elif policy['libraries'] == PQ_THEORY_V7_LIBRARIES:
                pin_check = (
                    f'test "$(git -C /opt/full-lean rev-parse HEAD)" = {ARKLIB_COMMIT}; '
                    f'test "$(git -C /opt/vcvio rev-parse HEAD^1)" = {PQ_THEORY_VCVIO_COMMIT}; '
                    f'test "$(git -C /opt/vcvio rev-parse HEAD^2)" = {PQ_THEORY_VCVIO_PR1547_COMMIT}; '
                    + ''.join(
                        f'test "$(git -C /opt/full-lean/.lake/packages/{pkg} rev-parse HEAD)" = {rev}; '
                        for pkg, rev in PQ_THEORY_V7_MANIFEST_PINS
                    )
                )
            elif policy['libraries'] == VERIFIED_ETHEREUM_V7_LIBRARIES:
                pin_check = (
                    f'test "$(git -C /opt/full-lean rev-parse HEAD)" = {VERIFIED_ETHEREUM_LEANVM_COMMIT}; '
                    + ''.join(
                        f'test "$(git -C /opt/full-lean/.lake/packages/{pkg} rev-parse HEAD)" = {rev}; '
                        for pkg, rev in VERIFIED_ETHEREUM_V7_MANIFEST_PINS
                    )
                    + ''.join(
                        f'test "$(git -C {repo_dir} rev-parse HEAD)" = {rev}; '
                        for repo_dir, rev in VERIFIED_ETHEREUM_V7_EXTRA_REPO_PINS
                    )
                )
                baseline_cmd = ('cd /opt/full-lean; exec lake env sh -eu -c '
                                '\'export LEAN_PATH="$LEAN_PATH:/opt/extra-lean/lib"; '
                                'exec lean --run /trusted/full_lean/ExportBaseline.lean /input/baseline-plan.json\'')
            else:
                pin_check = (
                    f'test "$(git -C /opt/full-lean rev-parse HEAD)" = {ETHLIB_COMMIT}; '
                    + ''.join(
                        f'test "$(git -C /opt/full-lean/.lake/packages/{pkg} rev-parse HEAD)" = {rev}; '
                        for pkg, rev in V7_MANIFEST_PINS
                    )
                    + ''.join(
                        f'test "$(git -C {repo_dir} rev-parse HEAD)" = {rev}; '
                        for repo_dir, rev in V7_EXTRA_REPO_PINS
                    )
                )
                baseline_cmd = ('cd /opt/full-lean; exec lake env sh -eu -c '
                                '\'export LEAN_PATH="$LEAN_PATH:/opt/extra-lean/lib"; '
                                'exec lean --run /trusted/full_lean/ExportBaseline.lean /input/baseline-plan.json\'')
        run_container(audit_inputs, image, ['sh', '-eu', '-c', pin_check + baseline_cmd],
                      baseline_path, deadline, stage_max_export, trusted_code=True, policy_version=version)
        link_readonly(baseline_path, audit_inputs / 'baseline.ndjson')
        direct = root['bundle']['dependencies']
        audit_plan = {
            **({'policy_version': version, 'bundle_hash': root['bundle_hash']} if version >= 7 else {}),
            **({'no_self_defs_in_statement': True} if policy_no_self_defs(policy) else {}),
            **({'baseline_only_statement': True} if policy_baseline_only_statement(policy) else {}),
            'theorem': theorem(root), 'primitives': PRIMITIVES, 'dependencies': dependency_plans,
            'direct': [{'id': pin['id'], 'theorem': theorem(artifacts[pin['id']])} for pin in direct],
        }
        write_input(audit_inputs, 'audit-plan.json', stable_json(audit_plan).encode())
        report_path = directory / 'audit.json'
        run_container(audit_inputs, image, ['python3', '/trusted/full_lean/audit_driver.py', '/input/audit-plan.json'],
                      report_path, deadline, maximum=131072, trusted_code=True, policy_version=version)
        # This bounded output is produced by our fresh trusted auditor, not by
        # candidate execution. The large hostile export is never parsed on host.
        report = json.loads(report_path.read_text(), object_pairs_hook=unique)
        expected_report_keys = {'formal_statement', 'statement_hash', 'definition_closure_hash', 'canonical_semantics',
                                'axioms', 'proof_body_uses', 'declaration_axioms'}
        if version >= 7:
            expected_report_keys |= {'export_closure_hash', 'dependency_statement_hashes', 'dependency_export_closure_hashes'}
        require(set(report) == expected_report_keys, 'Exact trusted audit output required')
        formal_statement, statement_hash = report['formal_statement'], report['statement_hash']
        definition_hash, canonical = report['definition_closure_hash'], report['canonical_semantics']
        axioms, used = report['axioms'], report['proof_body_uses']
        v7_closure_fields = {}
        if version >= 7:
            export_closure_hash = report['export_closure_hash']
            require(isinstance(export_closure_hash, str) and re.fullmatch(r'[a-f0-9]{64}', export_closure_hash),
                    'Exact export closure hash required')
            dep_statement_hashes = report['dependency_statement_hashes']
            dep_export_closure_hashes = report['dependency_export_closure_hashes']
            for mapping, label in ((dep_statement_hashes, 'statement'), (dep_export_closure_hashes, 'export closure')):
                require(isinstance(mapping, dict) and set(mapping) == set(order)
                        and all(isinstance(v, str) and re.fullmatch(r'[a-f0-9]{64}', v) for v in mapping.values()),
                        'Exact dependency ' + label + ' hashes required')
            v7_closure_fields = {
                'dependency_statement_hashes': {key: dep_statement_hashes[key] for key in order},
                'dependency_export_closure_hashes': {key: dep_export_closure_hashes[key] for key in order},
                'export_closure_hash': export_closure_hash,
            }
        verified_dependencies = [{'id': key, 'artifact_hash': artifacts[key]['artifact_hash'],
                                  'proof_body_use': True, 'constant': theorem(artifacts[key])} for key in used]
        full_kernel = {'version': 1, 'lean_commit': LEAN_COMMIT, 'mathlib_commit': MATHLIB_COMMIT,
                       **({'libraries': policy['libraries']} if version == 7 else {}),
                       'export_hash': file_hash(export_path), 'baseline_hash': file_hash(baseline_path),
                       'checker_set': CHECKERS}
        probe_fields = ({'intake_probe': compiler.observe(root, statement_hash, directory / 'probe.json', deadline)}
                        if compiler else {})
    proof = root['bundle']['source'] if root['bundle']['version'] == 2 else root['bundle']['proof']
    return {'result': 'pass', 'mode': 'isolated', 'verified': True, 'production_verified': True,
            'verification': 'verified', 'checker': 'open-mathematics-v5', 'problem': policy['problem'],
            'repository': args.repository, 'head': args.head, 'base': args.base, 'protocol_commit': args.protocol_commit,
            'policy': sha(policy_bytes), 'toolchain': TOOLCHAIN, 'image': image, 'bundle_hash': root['bundle_hash'],
            'artifact_hash': root['bundle_hash'], 'assembly_hash': sha(source), 'proof_hash': sha(proof.encode()),
            'statement_hash': statement_hash, 'proposition_hash': sha(formal_statement.encode()),
            'formal_statement': formal_statement, 'canonical_semantics': canonical, 'theorem': theorem(root),
            'axioms': axioms, 'declaration_axioms': report['declaration_axioms'], 'sorry': False,
            'proof_body_uses': used, 'verified_dependencies': verified_dependencies,
            'dependency_bundle_hashes': {key: artifacts[key]['bundle_hash'] for key in order},
            'dependency_artifact_hashes': {key: artifacts[key]['artifact_hash'] for key in order},
            **v7_closure_fields, **probe_fields,
            'dependency_theorems': {key: theorem(artifacts[key]) for key in order},
            'definition_closure_hash': definition_hash, 'full_kernel': full_kernel, 'log': '',
            'legacy_adapters': applied_adapters([artifacts[key] for key in order] + [root]),
            'reuse_limit': 'Direct references after bounded beta/zeta/constructor-projection reduction; not necessity, novelty, independence or allocation.',
            'commit_binding': 'Trusted caller resolves immutable accepted records and exact Git commits; checker binds identifiers and bytes.'}


run = verify


def main():
    # Reuse argument and atomic-output hygiene without its v1 verification path.
    from verify_open import arguments
    args = arguments(); output = None
    try:
        if args.output:
            output = Path(args.output).absolute()
            require(output.suffix == '.json' and output.parent.is_dir() and not output.is_symlink()
                    and (not output.exists() or output.is_file()), 'Regular output JSON required')
            inputs = [args.bundle, args.policy] + ([args.dependencies] if args.dependencies else [])
            require(output.resolve() not in [Path(p).resolve() for p in inputs], 'Result cannot replace input')
            require(not output.resolve().is_relative_to(ROOT) or output.resolve().is_relative_to(ROOT / '.data'),
                    'Protocol results must stay under .data')
            output.unlink(missing_ok=True)
        evidence = verify(args); encoded = json.dumps(evidence, ensure_ascii=False, indent=2) + '\n'
        if output:
            with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=output.parent, prefix='.full-result-', delete=False) as file:
                file.write(encoded); file.flush(); os.fsync(file.fileno()); temporary = Path(file.name)
            temporary.replace(output)
        print(encoded, end=''); return 0
    except (OSError, ValueError, TypeError, KeyError, RecursionError, subprocess.SubprocessError) as error:
        print(json.dumps({'result': 'fail', 'checker': 'open-mathematics-v5', 'verified': False,
                          'production_verified': False, 'verification': 'failed', 'error': str(error)[:2800]}))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
