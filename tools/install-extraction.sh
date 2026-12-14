#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tag=nightly-2026.12.14-b89ab1e
case "$(uname -sm)" in
  'Darwin arm64') machine=macos-aarch64; digest=4010869075a5644a9ef77c7d7833d8f9bf2e06b79eca74fd56bd24731d98dc85 ;;
  'Linux x86_64') machine=linux-x86_64; digest=c7f37e5b603cc3c8051f91eb0f2a2a52fc3980d58c838622ea7bc2ef25108061 ;;
  'Linux aarch64') machine=linux-aarch64; digest=a5b7562a9ad7f7fe2c23d789235bb1f2897881de74bf366f5f56f5bea1fb92a6 ;;
  *) echo 'No reviewed release for this host' >&2; exit 1 ;;
esac
mkdir -p .tools/extraction
archive="aeneas-$machine.tar.gz"
if [ ! -f ".tools/$archive" ]; then
  gh release download "$tag" --repo AeneasVerif/aeneas --pattern "$archive" --dir .tools
fi
echo "$digest  .tools/$archive" | shasum -a 256 -c -
tar xzf ".tools/$archive" -C .tools/extraction
test "$(.tools/extraction/charon toolchain-version)" = nightly-2026-11-25
rustup toolchain install nightly-2026-11-25 --profile minimal -c rustc-dev,llvm-tools,rust-src,miri
elan toolchain install "$(cat proofs/lean-toolchain)"
# Fetch only the mathlib closure imported by Aeneas. The committed Lake manifest
# pins each dependency. Running lake update belongs to a deliberate tool upgrade.
cd proofs
export MATHLIB_CACHE_DIR="$PWD/.lake/mathcache"
mkdir -p "$MATHLIB_CACHE_DIR"
modules="$PWD/.lake/cache-modules"
grep -rhE --include="*.lean" '^((public|private) )?import (all |meta )?Mathlib[.][[:alnum:]_.]+' \
  ../.tools/extraction/backends/lean/{Aeneas,AeneasMeta} \
  | sed -E 's/^.*(Mathlib\.[[:alnum:]_.]+).*$/\1/' | LC_ALL=C sort -u > "$modules"
test -s "$modules"
xargs lake exe cache get < "$modules"
