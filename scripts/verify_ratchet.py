#!/usr/bin/env python3
"""Verify a quantitative ratchet artifact (`keccak24-circuit-v1`, `evm-equivalence-v1` or `evm-staged-keccak-v1`).

Production mode runs the trusted checker inside a fresh, pinned, isolated
container (TRUSTED_RATCHET_IMAGE = name@sha256:..., --network=none, read-only
root, all capabilities dropped, no-new-privileges, nobody user, bounded
CPU/memory/pids/output). Only the container's bounded stdout JSON is parsed
(duplicate keys rejected, exact fields required) and checked against the
contract's ratchet config (checker, metric, reference_hash). Only this mode
emits `production_verified: true, verification: "verified"`.

`--local-dev` runs the same checker in-process for diagnostics and always emits
`production_verified: false`.
"""
import argparse
import hashlib
import json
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
sys.path.insert(0, str(ROOT))
from ratchet.common import RatchetError, strict_json  # noqa: E402

CHECKERS = ('keccak24-circuit-v1', 'evm-equivalence-v1', 'evm-staged-keccak-v1')
IMAGE = re.compile(r'(?:[A-Za-z0-9][A-Za-z0-9./:_-]*@)?sha256:[a-f0-9]{64}')
SLUG = re.compile(r'[a-z][a-z0-9_-]{0,63}')
METRIC = re.compile(r'[a-z][a-z0-9_.-]{0,63}')
HEX64 = re.compile(r'[a-f0-9]{64}')
MAX_ARTIFACT = 48 * 1024 * 1024
MAX_STDOUT = 256 * 1024
MAX_STDERR = 32768
TOTAL_TIMEOUT = 1500
RESULT_KEYS = {'result', 'checker', 'metric', 'metric_value', 'reference_hash', 'report', 'tools'}
OPTIONAL_KEYS = {'boundaries', 'baseline_value', 'target', 'bytecode_sha256'}


def require(ok, message):
    if not ok:
        raise RatchetError(message)


def ratchet_config(path):
    raw = Path(path).read_bytes()
    cfg = strict_json(raw, 65536)
    fields = {'id', 'metric', 'direction', 'baseline_value', 'min_step_delta', 'hard_bound', 'checker', 'reference_hash'}
    require(isinstance(cfg, dict) and set(cfg) == fields, 'Exact contract ratchet config required')
    require(isinstance(cfg['id'], str) and SLUG.fullmatch(cfg['id']) and isinstance(cfg['metric'], str) and METRIC.fullmatch(cfg['metric'])
            and cfg['checker'] in CHECKERS and isinstance(cfg['reference_hash'], str) and HEX64.fullmatch(cfg['reference_hash']),
            'Valid pinned ratchet config required')
    return cfg


def docker_command(directory, image, name):
    require(isinstance(image, str) and IMAGE.fullmatch(image) is not None, 'Pinned TRUSTED_RATCHET_IMAGE ([name@]sha256:...) required')
    return ['docker', 'run', '--rm', '--pull=never', '--platform=linux/amd64', '--name', name,
            '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
            '--cpus=2', '--memory=12g', '--memory-swap=12g', '--pids-limit=128',
            '--ulimit=nofile=1024:1024', '--ulimit=fsize=67108864:67108864', '--user=65534:65534',
            '--env=HOME=/tmp', '--env=PYTHONDONTWRITEBYTECODE=1', '--env=PYTHONHASHSEED=0',
            '--tmpfs=/tmp:rw,noexec,nosuid,size=256m',
            '-v', str(directory) + ':/input:ro', '-v', str(ROOT / 'ratchet') + ':/trusted/ratchet:ro',
            image]


def process(command, deadline):
    """Bounded stdout/stderr capture; stderr never becomes result data."""
    child = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    out, err, out_size, err_size = [], [], 0, 0
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ, 'out')
            selector.register(child.stderr, selectors.EVENT_READ, 'err')
            while selector.get_map():
                require(time.monotonic() < deadline, 'Ratchet verifier timed out (not judged)')
                for key, _ in selector.select(0.1):
                    chunk = os.read(key.fileobj.fileno(), 65536)
                    if not chunk:
                        selector.unregister(key.fileobj)
                        continue
                    if key.data == 'out':
                        out_size += len(chunk)
                        require(out_size <= MAX_STDOUT, 'Verifier stdout exceeds bound')
                        out.append(chunk)
                    else:
                        err_size += len(chunk)
                        require(err_size <= MAX_STDERR, 'Verifier stderr exceeds bound')
                        err.append(chunk)
            status = child.wait(timeout=max(.01, deadline - time.monotonic()))
    finally:
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait(timeout=5)
        child.stdout.close()
        child.stderr.close()
    return status, b''.join(out), b''.join(err)


def run_isolated(checker, raw, image):
    deadline = time.monotonic() + TOTAL_TIMEOUT
    with tempfile.TemporaryDirectory(prefix='open-ratchet-') as temp:
        directory = Path(temp)
        directory.chmod(0o755)
        artifact = directory / 'artifact.json'
        artifact.write_bytes(raw)
        artifact.chmod(0o444)
        name = 'open-ratchet-' + os.urandom(8).hex()
        command = docker_command(directory, image, name) + ['python3', '-I', '-B', '/trusted/ratchet/run.py', checker, '/input/artifact.json']
        try:
            status, out, err = process(command, deadline)
        finally:
            try:
                subprocess.run(['docker', 'rm', '--force', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False)
            except (OSError, subprocess.SubprocessError):
                pass
    out = out.strip()
    if not out:
        if status in (137, -signal.SIGKILL):
            raise RatchetError('Isolated checker was killed (SIGKILL) before it produced a result')
        if status != 0:
            raise RatchetError(f'Isolated checker exited with status {status} before it produced a result')
        raise RatchetError('Isolated checker completed without producing a result')
    result = strict_json(out, MAX_STDOUT)
    require(isinstance(result, dict) and isinstance(result.get('result'), str), 'Exact checker output required')
    if result['result'] != 'pass' or status != 0:
        raise RatchetError('Checker rejected artifact: ' + str(result.get('error', err.decode('utf-8', 'replace')))[:2400])
    return result


def run_local(checker, raw):
    from ratchet import run as entry
    result = entry.check(checker, raw, require_pins=False)
    result['report'] = {k: v for k, v in result.get('report', {}).items() if k != 'stages'}
    return {'result': 'pass', **result}


def verify(args):
    require(args.checker in CHECKERS, 'Unknown checker')
    raw = Path(args.artifact).read_bytes()
    require(len(raw) <= MAX_ARTIFACT, 'Artifact exceeds bound')
    cfg = ratchet_config(args.ratchet_config)
    require(cfg['checker'] == args.checker, 'Contract ratchet config pins a different checker')
    if args.local_dev:
        result = run_local(args.checker, raw)
        image = None
    else:
        image = os.environ.get('TRUSTED_RATCHET_IMAGE', '')
        result = run_isolated(args.checker, raw, image)
    require(set(RESULT_KEYS) <= set(result) <= RESULT_KEYS | OPTIONAL_KEYS, 'Exact checker output fields required')
    require(result['checker'] == args.checker and result['metric'] == cfg['metric'], 'Checker or metric differs from the contract pin')
    require(result['reference_hash'] == cfg['reference_hash'], 'Reference hash differs from the contract pin')
    require(type(result['metric_value']) is int, 'Integer metric required')
    if args.checker in ('evm-equivalence-v1', 'evm-staged-keccak-v1'):
        require(result.get('target') == cfg['id'], 'EVM target differs from the ratchet id')
    ratchet = {'id': cfg['id'], 'checker': args.checker, 'metric': cfg['metric'],
               'metric_value': result['metric_value'], 'reference_hash': result['reference_hash']}
    production = not args.local_dev
    return {'result': 'pass', 'mode': 'isolated' if production else 'local-dev', 'checker': args.checker,
            'verified': production, 'production_verified': production,
            'verification': 'verified' if production else 'local-dev-unverified',
            'image': image, 'artifact_hash': hashlib.sha256(raw).hexdigest(), 'ratchet': ratchet,
            'report': result.get('report', {}), 'tools': result.get('tools', {}),
            **({'note': 'Diagnostic run outside the pinned isolated image; never production evidence.'} if not production else {})}


def arguments(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--checker', required=True, choices=CHECKERS)
    parser.add_argument('--artifact', required=True)
    parser.add_argument('--ratchet-config', required=True, help='The contract ratchet config entry (JSON) for this ratchet id')
    parser.add_argument('--output')
    parser.add_argument('--local-dev', action='store_true', help='Diagnostic in-process run; production_verified is always false')
    return parser.parse_args(argv)


def main(argv=None):
    args = arguments(argv)
    try:
        output = None
        if args.output:
            output = Path(args.output).absolute()
            require(output.suffix == '.json' and output.parent.is_dir() and not output.is_symlink(), 'Regular output JSON required')
            require(output.resolve() != Path(args.artifact).resolve(), 'Result cannot replace input')
        evidence = verify(args)
        encoded = json.dumps(evidence, ensure_ascii=False, indent=2, sort_keys=True) + '\n'
        if output:
            with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=output.parent, prefix='.ratchet-result-', delete=False) as file:
                file.write(encoded)
                file.flush()
                os.fsync(file.fileno())
                temporary = Path(file.name)
            temporary.replace(output)
        print(encoded, end='')
        return 0
    except (OSError, ValueError, TypeError, KeyError, RecursionError, subprocess.SubprocessError) as error:
        print(json.dumps({'result': 'fail', 'checker': getattr(args, 'checker', None), 'verified': False,
                          'production_verified': False, 'verification': 'failed', 'error': str(error)[:2800]}))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
