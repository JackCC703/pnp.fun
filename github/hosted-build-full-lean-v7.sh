#!/usr/bin/env bash
set -euo pipefail

# These are disposable runner tools. Never remove anything on contributor
# machines, self-hosted runners, or jobs outside the trusted workflow.
workflow=
case "${GITHUB_JOB:-}" in
    preverify) workflow=preverify ;;
    process) workflow=research ;;
esac
if [[ -z $workflow || ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted ||
      ${RUNNER_OS:-} != Linux || ${RUNNER_ARCH:-} != X64 ||
      ${GITHUB_REF:-} != refs/heads/main || -z ${GITHUB_REPOSITORY:-} ||
      ${GITHUB_WORKFLOW_REF:-} != "${GITHUB_REPOSITORY:-}/.github/workflows/${workflow}.yml@refs/heads/main" ||
      -z ${GITHUB_ENV:-} ]]; then
    echo 'Lean setup requires the GitHub-hosted preverify or research process job on main.' >&2
    exit 1
fi

builder="$(dirname -- "${BASH_SOURCE[0]}")/build-full-lean-v7.sh"
disk_report() {
    printf 'Lean setup %s (%ss elapsed)\n' "$1" "$SECONDS"
    df -h / || true
}
cleanup_tools() {
    echo 'Freeing runner disk space for Lean.'
    sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /opt/hostedtoolcache/CodeQL
    disk_report 'after cleanup'
}

can_pull_without_cleanup() {
    # Only the published image is eligible. A source build or an unfamiliar
    # layout still gets the original cleanup before the normal pinned build.
    [[ ${FULL_LEAN_V7_IMAGE:-} =~ ^ghcr\.io/muncleuscles/open-math-full-lean-v7@sha256:[a-f0-9]{64}$ ]] || return 1
    [[ -z ${DOCKER_HOST:-} && ${DOCKER_CONTEXT:-default} == default ]] || return 1
    local root report available mount extra
    root=$(docker info --format '{{.DockerRootDir}}') || return 1
    [[ $root == /var/lib/docker ]] || return 1
    report=$(df -B1 --output=avail,target -- "$root") || return 1
    read -r available mount extra <<< "${report##*$'\n'}" || return 1
    [[ $mount == / && -z $extra && $available =~ ^[0-9]{1,16}$ ]] || return 1
    printf 'Docker root %s on %s has %s bytes available.\n' "$root" "$mount" "$available"
    (( 10#$available >= 75 * 1024 * 1024 * 1024 ))
}

disk_report 'before image setup'
trap 'disk_report "after image setup"' EXIT
if can_pull_without_cleanup; then
    echo 'Pulling the pinned Lean image without toolchain cleanup.'
    # Capture only the fast pull's diagnostics. A failed immutable digest
    # check, authentication or network failure must never trigger a retry.
    if output=$(bash "$builder" 2>&1); then
        printf '%s\n' "$output"
        exit 0
    else
        status=$?
        printf '%s\n' "$output" >&2
        last=${output##*$'\n'}
        if [[ ! $last =~ (^|:[[:space:]])(no[[:space:]]space[[:space:]]left[[:space:]]on[[:space:]]device|ENOSPC)$ ]]; then
            exit "$status"
        fi
        echo 'Docker ran out of space. Cleaning up and retrying once.'
    fi
fi
cleanup_tools
bash "$builder"
