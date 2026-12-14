#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
bin="$root/.tools/extraction"
test "$("$bin/charon" version)" = '0.1.341 (f981ec142c425fd41aa6b1087112af0cb55c9409)'
test "$("$bin/aeneas" -version 2>&1)" = 'aeneas nightly-2026.12.14-b89ab1e'
test "$("$bin/charon" toolchain-version)" = nightly-2026-11-25
test "$(cat "$bin/backends/lean/lean-toolchain")" = "$(cat proofs/lean-toolchain)"
mkdir -p target/extraction
probe=$(mktemp -d "$root/target/extraction/run.XXXXXXXX")
# Exclude derived display code, including rustc's unsupported debug formatter.
# No policy, arithmetic, transition, comparison, or error definition is opaque.
(cd crates/mandate-core && "$bin/charon" cargo --preset=aeneas \
  '--exclude=mandate_core::types::{impl core::fmt::Debug for _}' \
  '--exclude=mandate_core::transition::{impl core::fmt::Debug for _}' \
  --dest-file="$probe/mandate_core.llbc" -- --locked --offline)
"$bin/aeneas" -no-progress-bar -backend lean "$probe/mandate_core.llbc" \
  -dest "$probe" -subdir FolioCash/Generated -split-files -namespace MandateCore
src="$probe/FolioCash/Generated"
test -s "$src/Types.lean"
test -s "$src/Funs.lean"
test "$(find "$src" -type f | wc -l | tr -d ' ')" = 2
if grep -En '(^|[[:space:]])(axiom|sorry|admit|opaque|sorryAx|native_decide)([[:space:]]|$)' "$src"/*.lean; then exit 1; fi
for f in arithmetic.floor_met arithmetic.ceiling arithmetic.validate_terms transition.begin transition.apply_leg transition.may_execute_next transition.finalize transition.cancel; do
  grep -Fqx "def $f" "$src/Funs.lean" || grep -Fq "def $f " "$src/Funs.lean"
done
# Normalize printer-only trailing whitespace identically on all hosts.
for f in Types Funs; do
  sed 's/[[:space:]]*$//' "$src/$f.lean" > "$probe/$f.lean"
  mv "$probe/$f.lean" "$src/$f.lean"
done
if [[ "${1:-}" = "--write" ]]; then
  mkdir -p proofs/FolioCash/Generated
  cp "$src"/*.lean proofs/FolioCash/Generated/
elif [[ "$#" -ne 0 ]]; then
  echo 'Usage: bash tools/extract-core.sh [--write]' >&2
  exit 2
fi
diff -ru proofs/FolioCash/Generated "$src"
shasum -a 256 crates/mandate-core/src/*.rs proofs/FolioCash/Generated/*.lean
