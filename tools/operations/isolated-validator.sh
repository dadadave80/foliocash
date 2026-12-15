#!/usr/bin/env bash
# For the disposable GitHub-hosted Linux runner. Agave 4.5.0 listens on
# wildcard RPC and faucet addresses even when the client uses 127.0.0.1.
set -euo pipefail

check_validator_namespace() {
  local parent=$1 current=$2 uid=$3 gid=$4 status=$5 links=$6 ipv4=$7
  [[ $parent =~ ^net:\[[0-9]+\]$ && $current =~ ^net:\[[0-9]+\]$ && $parent != "$current" ]] &&
    [[ $uid =~ ^[1-9][0-9]*$ && $gid =~ ^[1-9][0-9]*$ ]] &&
    [[ $(grep -Ec '^Cap(Inh|Prm|Eff|Bnd|Amb):[[:blank:]]+0+$' <<< "$status") == 5 ]] &&
    grep -Eq '^NoNewPrivs:[[:blank:]]+1$' <<< "$status" &&
    [[ $links == "1: lo: "* && $links != *$'\n'* && $ipv4 == *" inet 127.0.0.1/8 "* ]]
}

run_isolated_suites() {
  local suite
  echo "Isolated storage test"
  bun --no-env-file test ./tools/operations/storage-loopback.test.ts || return "$?"
  for suite in test:validator test:deployment:validator test:bootstrap:validator test:worker:validator \
    test:services:validator test:browser:validator test:cli:validator test:restore:validator; do
    echo "Isolated validator suite $suite"
    bun --no-env-file run "$suite" || return "$?"
  done
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  cd "$(dirname "$0")/../.."
  umask 077
  if [[ $# == 2 && $1 == --isolated ]]; then
    check_validator_namespace "$2" "$(readlink /proc/self/ns/net)" "$EUID" "$(id -g)" \
      "$(< /proc/self/status)" "$(/usr/sbin/ip -o link show up)" \
      "$(/usr/sbin/ip -o -4 address show dev lo up)" || {
        echo "Validator isolation or privilege check failed" >&2
        exit 1
      }
    [[ $(bun --version) == 1.4.5 ]]
    [[ $(solana-test-validator --version) == "solana-test-validator 4.5.0 "* ]]
    run_isolated_suites
    exit 0
  fi
  if [[ $# != 0 || $EUID == 0 || ${GITHUB_ACTIONS:-} != true ||
    ${RUNNER_ENVIRONMENT:-} != github-hosted || ${RUNNER_OS:-} != Linux ||
    ${RUNNER_ARCH:-} != X64 || $(uname -s) != Linux ]]; then
    echo "Requires a disposable GitHub-hosted Linux x64 runner" >&2
    exit 2
  fi
  gid=$(id -g)
  [[ $gid != 0 ]]
  parent=$(readlink /proc/self/ns/net)
  bun_path=$(type -P bun)
  validator_path=$(type -P solana-test-validator)
  [[ $bun_path == /* && $validator_path == /* ]]
  tools="${bun_path%/*}:${validator_path%/*}:/usr/bin:/bin"
  temp=$(mktemp -d /tmp/folio-ci.XXXXXXXX)
  trap 'rm -rf -- "$temp"' EXIT

  # Only system tools create the namespaces and bring up the new loopback
  # device. Drop back to the runner before loading any checkout code. The
  # private PID namespace also ends descendant processes if a suite fails.
  /usr/bin/sudo -n -- /usr/bin/unshare --net --pid --mount-proc --fork --kill-child -- \
    /usr/bin/env -i /bin/sh -eu -c '
      /usr/sbin/ip link set dev lo up
      exec /usr/bin/setpriv "$@"
    ' sh --reuid="$EUID" --regid="$gid" --clear-groups --no-new-privs \
      --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- \
      /usr/bin/env -i HOME="$temp" TMPDIR="$temp" PATH="$tools" PLAYWRIGHT_BROWSERS_PATH=0 \
      /bin/bash --noprofile --norc tools/operations/isolated-validator.sh --isolated "$parent"
fi
