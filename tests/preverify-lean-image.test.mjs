import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const wrapper=fileURLToPath(new URL('../github/preverify-build-full-lean-v7.sh',import.meta.url));
const image='ghcr.io/muncleuscles/open-math-full-lean-v7@sha256:'+'1'.repeat(64);
const threshold=75*1024**3;
const cleanup='sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /opt/hostedtoolcache/CodeQL';

// Run the real wrapper and builder with a closed PATH. No Docker, sudo,
// deletion tool or runner setting from this machine is available.
function setup(t,overrides={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'preverify-image-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=name=>path.join(root,name),read=name=>fs.existsSync(file(name))?fs.readFileSync(file(name),'utf8'):'';
 fs.symlinkSync('/bin/bash',file('bash'));
 fs.symlinkSync('/usr/bin/dirname',file('dirname'));
 const stub=(name,body)=>fs.writeFileSync(file(name),'#!/bin/bash\necho "'+name+' $*" >> "$TRACE"\n'+body,{mode:0o700});
 stub('sudo','exit "$CLEANUP_STATUS"');
 stub('df',`
  if [[ $1 == -h ]]; then echo "disk state"; exit 0; fi
  [[ $* == '-B1 --output=avail,target -- /var/lib/docker' ]] || exit 44
  echo 'Avail Mounted on'
  echo "$FREE $MOUNT"
  exit "$DF_STATUS"`);
 stub('docker',`
  case "$1 $2" in
   "info --format") echo "$DOCKER_ROOT"; exit "$INFO_STATUS" ;;
   "build --platform=linux/amd64") exit 0 ;;
   "pull --platform=linux/amd64")
    if [[ -n "$PULL_ERROR" && ( ! -f "$ATTEMPT" || -n "$FAIL_TWICE" ) ]]; then
     echo 'pulling' > "$ATTEMPT"
     echo "$PULL_ERROR" >&2
     exit 9
    fi ;;
   "image inspect")
    if [[ $* == *RepoDigests* ]]; then echo "[\\"$DIGEST\\"]"; else echo "$IMAGE_ID"; fi ;;
   *) exit 55 ;;
  esac`);
 const result=spawnSync('/bin/bash',[wrapper],{encoding:'utf8',timeout:5000,env:{
  PATH:root,CLEANUP_STATUS:'0',DF_STATUS:'0',INFO_STATUS:'0',TRACE:file('trace'),ATTEMPT:file('attempt'),GITHUB_ENV:file('env'),
  RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Linux',RUNNER_ARCH:'X64',GITHUB_ACTIONS:'true',
  GITHUB_JOB:'preverify',GITHUB_REPOSITORY:'MuncleUscles/verified-ethereum',GITHUB_REF:'refs/heads/main',
  GITHUB_WORKFLOW_REF:'MuncleUscles/verified-ethereum/.github/workflows/preverify.yml@refs/heads/main',
  FULL_LEAN_V7_IMAGE:image,DIGEST:image,IMAGE_ID:'sha256:'+'2'.repeat(64),
  DOCKER_ROOT:'/var/lib/docker',MOUNT:'/',FREE:String(threshold),...overrides,
 }});
 assert.ifError(result.error);
 const commands=read('trace').split('\n').filter(Boolean);
 return {...result,commands,env:read('env'),cleanups:commands.filter(line=>line.startsWith('sudo ')),
  pulls:commands.filter(line=>line.startsWith('docker pull '))};
}

test('the verified GHCR pull skips cleanup at exactly 75 GiB on the known root and reports both measurements',t=>{
 for(const free of [threshold,threshold+1]){
  const r=setup(t,{FREE:String(free)});
  assert.equal(r.status,0,r.stderr);
  assert.deepEqual(r.cleanups,[]);
  assert.deepEqual(r.pulls,['docker pull --platform=linux/amd64 '+image]);
  assert.ok(r.commands.some(c=>c.includes('RepoDigests')));
  assert.equal(r.env,'TRUSTED_LEAN_IMAGE='+image+'\n');
  assert.match(r.stdout,/before image setup[\s\S]+after image setup/);
  assert.ok(r.stdout.includes(free+' bytes available'));
 }
});

test('unknown layouts, insufficient space, failed measurements and other digest repositories use the original cleanup first',t=>{
 const another=image.replace('muncleuscles','other');
 for(const opts of [{FREE:String(threshold-1)},{FREE:'?'},{FREE:'99999999999999999999999999'},
  {MOUNT:'/var/lib/docker'},{DOCKER_ROOT:'/mnt/data'},{DOCKER_CONTEXT:'remote'},{DOCKER_HOST:'tcp://elsewhere'},
  {INFO_STATUS:'1'},{DF_STATUS:'1'},{FULL_LEAN_V7_IMAGE:another,DIGEST:another}]){
  const r=setup(t,opts);
  assert.equal(r.status,0,r.stderr);
  assert.deepEqual(r.cleanups,[cleanup]);
  assert.equal(r.pulls.length,1);
  assert.ok(r.commands.indexOf(cleanup)<r.commands.indexOf(r.pulls[0]));
 }
});

test('source builds and local image IDs keep cleanup and immutable image inspection',t=>{
 const local='sha256:'+'2'.repeat(64);
 for(const ref of ['',local]){
  const r=setup(t,{FULL_LEAN_V7_IMAGE:ref});
  assert.equal(r.status,0,r.stderr);
  assert.deepEqual(r.cleanups,[cleanup]);
  assert.equal(r.pulls.length,0);
  assert.equal(r.commands.some(c=>c.startsWith('docker build ')),!ref);
  assert.equal(r.env,'TRUSTED_LEAN_IMAGE='+local+'\n');
 }
});

test('only an out-of-space pull can trigger one cleanup and a single fresh attempt',t=>{
 const PULL_ERROR='failed to register layer: write /var/lib/docker/layer: no space left on device';
 const r=setup(t,{PULL_ERROR});
 assert.equal(r.status,0,r.stderr);
 assert.equal(r.pulls.length,2);
 assert.deepEqual(r.cleanups,[cleanup]);
 assert.ok(r.commands.indexOf(r.pulls[0])<r.commands.indexOf(cleanup));
 assert.ok(r.commands.indexOf(cleanup)<r.commands.lastIndexOf(r.pulls[0]));
 assert.equal(r.env,'TRUSTED_LEAN_IMAGE='+image+'\n');
 const failed=setup(t,{PULL_ERROR,FAIL_TWICE:'1'});
 assert.equal(failed.status,9);
 assert.equal(failed.pulls.length,2);
 assert.deepEqual(failed.cleanups,[cleanup]);
 assert.equal(failed.env,'');
 const low=setup(t,{PULL_ERROR,FREE:'0'});
 assert.equal(low.status,9);
 assert.deepEqual(low.cleanups,[cleanup]);
 assert.equal(low.pulls.length,1);
 const denied=setup(t,{PULL_ERROR,CLEANUP_STATUS:'17'});
 assert.equal(denied.status,17);
 assert.equal(denied.pulls.length,1);
});

test('an image mismatch, network error or unrelated stderr does not cause a cleanup retry or set the trusted image',t=>{
 for(const opts of [{DIGEST:'different'},{PULL_ERROR:'unauthorized'},{PULL_ERROR:'network timeout'},
  {PULL_ERROR:'no space left on device\nregistry access denied'}]){
  const r=setup(t,opts);
  assert.notEqual(r.status,0);
  assert.deepEqual(r.cleanups,[]);
  assert.equal(r.pulls.length,1);
  assert.equal(r.env,'');
 }
});

test('no local or self-hosted invocation reaches Docker or cleanup',t=>{
 for(const opts of [{GITHUB_ACTIONS:''},{RUNNER_ENVIRONMENT:'self-hosted'},{RUNNER_ENVIRONMENT:''},{RUNNER_OS:'macOS'},
  {RUNNER_ARCH:'ARM64'},{GITHUB_JOB:'other'},{GITHUB_REF:'refs/heads/untrusted'},{GITHUB_WORKFLOW_REF:''},{GITHUB_ENV:''}]){
  const r=setup(t,opts);
  assert.notEqual(r.status,0);
  assert.deepEqual(r.commands,[]);
 }
});
