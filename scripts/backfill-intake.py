#!/usr/bin/env python3
"""Backfill an evidence checkout using local Git objects and already installed images.

python3 scripts/backfill-intake.py --repo TRACK_CLONE --evidence EVIDENCE_CHECKOUT
Add --run to verify each bundle and atomically update the local intake index.
The default prints the plan. Neither mode publishes anything.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
ID = re.compile(r'pr-[1-9][0-9]*-[a-f0-9]{12}-[a-f0-9]{12}')
HASH = re.compile(r'[a-f0-9]{64}')
COMMIT = re.compile(r'[a-f0-9]{40}')


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def git(repo, *args):
    return subprocess.check_output(['git', '-C', str(repo), *args],
                                   env={**os.environ, 'GIT_NO_LAZY_FETCH': '1'})


def evidence_record(folder, id_):
    require(ID.fullmatch(id_), 'Invalid record ID')
    report = json.loads((folder / 'reports' / (id_ + '.json')).read_bytes())
    e = report['attestation']['evidence']
    native = report['record']['evidence']
    require(report['id'] == id_ and report['status'] == report['record']['status'] == 'credited' and
            native['id'] == id_ and e['evidence_kind'] == 'formal' and
            all(native.get(k) == e[k] for k in ('statement_hash', 'bundle_hash', 'artifact_hash', 'head', 'repository', 'contract')) and
            e['verification'] == 'verified' and e['bundle_hash'] == e['artifact_hash'], 'Expected credited formal record')
    return e


def artifact(repo, e):
    require(COMMIT.fullmatch(e['head']) and re.fullmatch(r'research/artifacts/[a-z0-9][a-z0-9-]{0,63}\.json', e['artifact_path']),
            'Invalid artifact reference')
    data = git(repo, 'show', e['head'] + ':' + e['artifact_path'])
    require(digest(data) == e['bundle_hash'], 'Credited artifact bytes differ')
    return data


def verify_row(repo, folder, id_, policies):
    e = evidence_record(folder, id_)
    raw = artifact(repo, e)
    if json.loads(raw)['version'] != 2:
        return None
    with tempfile.TemporaryDirectory(prefix='intake-backfill-') as tmp:
        work = Path(tmp)
        (work / 'bundle.json').write_bytes(raw)
        (work / 'policy.json').write_bytes(policies[e['policy']])
        dependencies = []
        for dep, expected in e['dependency_bundle_hashes'].items():
            credited = evidence_record(folder, dep)
            require(credited['repository'] == e['repository'] and credited['bundle_hash'] == expected, 'Dependency identity mismatch')
            file = work / (dep + '.json')
            file.write_bytes(artifact(repo, credited))
            dependencies.append({'id': dep, 'bundle_hash': expected, 'artifact_hash': expected, 'path': str(file),
                                 **({'legacy_disclosure': True} if credited['contract'].lower() != e['contract'].lower()
                                    and json.loads(policies[e['policy']])['version'] >= 7 else {})})
        (work / 'deps.json').write_text(json.dumps({'version': 1, 'artifacts': dependencies}, indent=2) + '\n')
        args = [sys.executable, '-B', str(ROOT / 'scripts/verify_full_lean.py'), '--bundle', str(work / 'bundle.json'),
                '--dependencies', str(work / 'deps.json'), '--policy', str(work / 'policy.json'), '--policy-hash', e['policy'],
                '--protocol-commit', e['protocol_commit'], '--repository', e['repository'], '--head', e['head'], '--base', e['base']]
        output = subprocess.check_output(args, env={'PATH': os.environ['PATH'], 'TRUSTED_LEAN_IMAGE': e['image'],
                                                    'OPEN_RUN_INTAKE_PROBE': '1', 'TMPDIR': tmp})
        v = json.loads(output)
        require(v['production_verified'] is True and v['statement_hash'] == e['statement_hash'] and
                v['bundle_hash'] == e['bundle_hash'] and v['full_kernel']['export_hash'] == e['full_kernel']['export_hash'],
                'Recomputed proof differs from credited evidence')
        probe = v.get('intake_probe')
        return {'id': id_, 'statement_hash': v['statement_hash'],
                'declarations': probe['target']['declarations'] if probe else [],
                'truncated': probe['target']['truncated'] if probe else False, 'probe': 'available' if probe else 'unavailable'}


def save(folder, row, contract):
    require(re.fullmatch(r'0x[0-9a-f]{40}', contract), 'Invalid ledger address')
    target = folder / 'intake' / (contract + '.json')
    target.parent.mkdir(exist_ok=True)
    fd = os.open(target.parent, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        data = json.loads(target.read_bytes()) if target.exists() else {'version': 1, 'records': []}
        require(data['version'] == 1, 'Unknown intake index')
        prior = next((r for r in data['records'] if r['id'] == row['id']), None)
        if prior:
            require(prior['statement_hash'] == row['statement_hash'], 'Conflicting credited statement hash')
            if prior.get('probe') != 'unavailable' or row['probe'] != 'available':
                return
            prior.update(row)
        else:
            data['records'].append(row)
        raw = (json.dumps(data, ensure_ascii=False, separators=(',', ':')) + '\n').encode()
        require(len(raw) <= 8 * 1024 * 1024, 'Evidence file exceeds reader limit')
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as out:
            out.write(raw)
        os.replace(out.name, target)
    finally:
        os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True, type=Path)
    parser.add_argument('--evidence', required=True, type=Path)
    parser.add_argument('--record', help='Only verify this credited record')
    parser.add_argument('--run', action='store_true')
    args = parser.parse_args()
    index = json.loads((args.evidence / 'index.json').read_bytes())
    rows = [r for r in index['entries'] if r['status'] == 'credited' and r.get('evidenceKind') in (None, 'formal') and
            (args.record is None or r['id'] == args.record)]
    if args.record and not rows:
        parser.error('No matching credited formal record in the evidence index')
    print(f'{len(rows)} credited formal records. Verify exact source, dependencies, policy, image, export and statement hash.')
    if not args.run:
        for r in rows:
            print(shlex.join([sys.executable, __file__, '--repo', str(args.repo), '--evidence', str(args.evidence),
                              '--record', r['id'], '--run']))
        return 0
    policy_path = '.open-math/open-policy.json'
    policies = {}
    for commit in git(args.repo, 'log', '--all', '--diff-filter=AM', '--format=%H', '--', policy_path).decode().splitlines():
        raw = git(args.repo, 'show', commit + ':' + policy_path)
        policies[digest(raw)] = raw
    failures = 0
    for r in rows:
        try:
            e = evidence_record(args.evidence, r['id'])
            require(e['contract'].lower() == r['contract'].lower() and e['repository'] == r['repository'] and
                    e['head'] == r['head'], 'Index and credited report differ')
            row = verify_row(args.repo, args.evidence, r['id'], policies)
            if row:
                save(args.evidence, row, e['contract'].lower())
                print(r['id'], row['probe'])
        except (ValueError, KeyError, OSError, subprocess.SubprocessError) as err:
            failures += 1
            print(f"{r['id']}: {err}", file=sys.stderr)
    return int(bool(failures))


if __name__ == '__main__':
    sys.exit(main())
