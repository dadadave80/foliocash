#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
# Never write a fixture build into the deploy directory, or reuse it as a launch artifact.
fixture="9C6hybhQ6Aycep9jaUnP6uL9ZYvDjUp1aSkFWPUFJtpj"
if [[ "$#" -eq 1 && "$1" == "--test-only" ]]; then
  export FOLIOCASH_BOOTSTRAP_AUTHORITY="$fixture"
  fixture_build=true
  export CARGO_TARGET_DIR="$PWD/target/test-program"
  out="$CARGO_TARGET_DIR/fixture"
elif [[ "$#" -eq 0 ]]; then
  fixture_build=false
  : "${FOLIOCASH_BOOTSTRAP_AUTHORITY:?Set the dedicated devnet bootstrap public key}"
  if [[ "$FOLIOCASH_BOOTSTRAP_AUTHORITY" == "$fixture" || ! "$FOLIOCASH_BOOTSTRAP_AUTHORITY" =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]]; then
    echo "Refusing unsafe bootstrap public key" >&2
    exit 1
  fi
  export CARGO_TARGET_DIR="$PWD/target"
  out="$CARGO_TARGET_DIR/deploy"
else
  echo "Usage: bash tools/build-sbf.sh [--test-only]" >&2
  exit 2
fi
export PATH="$PWD/.tools/bin:$PATH"
tools="${FOLIOCASH_PLATFORM_TOOLS:-$HOME/.cache/solana/v1.58/platform-tools}"
if [[ ! -x "$tools/rust/bin/rustc" ]] || ! cargo-build-sbf --version | grep '^cargo-build-sbf 4\.6\.0$' >/dev/null; then
  echo "Install cargo-build-sbf 4.6.0 and platform-tools v1.58 as documented in docs/toolchain-lock.md" >&2
  exit 1
fi
export PATH="$tools/rust/bin:$tools/llvm/bin:$PATH"
export RUSTC="$tools/rust/bin/rustc"
mkdir -p "$out"
# cargo-build-sbf also generates an unrelated program keypair. Stage privately
# and publish only the binary and public metadata. Leave operator keys alone.
stage=$(mktemp -d "$out/.build.XXXXXXXX")
trap 'rm -f "$stage/foliocash-keypair.json" "$stage/foliocash.so" "$stage/build.json"; rmdir "$stage"' EXIT
cargo-build-sbf --manifest-path programs/foliocash/Cargo.toml --offline --no-rustup-override \
  --skip-tools-install --arch v3 --sbf-out-dir "$stage" -- --locked
test -s "$stage/foliocash.so"
digest=$(shasum -a 256 "$stage/foliocash.so" | cut -d " " -f1)
test "${#digest}" -eq 64
printf '{"sha256":"%s","bootstrapAuthority":"%s","fixture":%s}\n' \
  "$digest" "$FOLIOCASH_BOOTSTRAP_AUTHORITY" "$fixture_build" > "$stage/build.json"
mv "$stage/foliocash.so" "$out/foliocash.so"
mv "$stage/build.json" "$out/build.json"
printf '%s  %s\n' "$digest" "$out/foliocash.so"
