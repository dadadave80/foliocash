#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${1:-}" == "--" ]]; then shift; fi
export FOLIOCASH_CPMM_ELF="${FOLIOCASH_CPMM_ELF:-$PWD/.tools/program-data/raydium-devnet.so}"
expected=30a9273dda17d7b3513889af1dab1185d9facc4756a6edf36c42f30ba228d8d1
if [[ ! -s "$FOLIOCASH_CPMM_ELF" || "$(shasum -a 256 "$FOLIOCASH_CPMM_ELF" | cut -d " " -f1)" != "$expected" ]]; then
  echo "Missing or mismatched test ELF. Run bash tools/fetch-cpmm.sh to retrieve the pinned public devnet program." >&2
  exit 1
fi
cpmm_dir=$(cd "$(dirname "$FOLIOCASH_CPMM_ELF")" && pwd)
FOLIOCASH_CPMM_ELF="$cpmm_dir/$(basename "$FOLIOCASH_CPMM_ELF")"
bash tools/build-sbf.sh --test-only
export SBF_OUT_DIR="$PWD/target/test-program/fixture"
export RUST_LOG="${RUST_LOG:-warn}"
if [[ "$#" -eq 0 ]]; then set -- lifecycle accounts recovery execution rollback capacity; fi
args=()
for suite in "$@"; do
  case "$suite" in
    lifecycle|accounts|recovery|execution|rollback|capacity) args+=(--test "$suite");;
    *) echo "Unknown program test suite: $suite" >&2; exit 2;;
  esac
done
cargo test --offline --locked -p foliocash "${args[@]}" -- --nocapture
