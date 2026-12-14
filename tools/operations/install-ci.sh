#!/usr/bin/env bash
# Install only into a disposable Linux CI runner. Never use a developer's global toolchain.
set -euo pipefail
[[ "${RUNNER_OS:-}" == Linux && "${RUNNER_ARCH:-}" == X64 && "${GITHUB_ACTIONS:-}" == true ]]
: "${RUNNER_TEMP:?}" "${GITHUB_PATH:?}"
stage=$(mktemp -d "$RUNNER_TEMP/foliocash.XXXXXXXX")
mkdir -p .tools/bin
echo "$PWD/.tools/bin" >> "$GITHUB_PATH"
export PATH="$PWD/.tools/bin:$PATH"

download() {
  local url="$1" hash="$2" file="$3"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' "$url" --output "$file"
  printf '%s  %s\n' "$hash" "$file" | sha256sum --check
}

case "${1:-}" in
  rust)
    rustup toolchain install 1.100.1 --profile minimal --component rustfmt,clippy
    rustc --version | grep '^rustc 1\.100\.1 '
    cargo fetch --locked
    ;;
  program)
    # These are the same SBF components used by tools/build-sbf.sh. The CPI
    # program is a separate pinned public download, never a wallet operation.
    download https://static.crates.io/crates/cargo-build-sbf/cargo-build-sbf-4.6.0.crate \
      7699013848ea2373e7fc49846096d37c12b1efbfaffffb3724a2642d713fe08c "$stage/sbf.tar.gz"
    tar xzf "$stage/sbf.tar.gz" -C "$stage"
    cargo install --locked --path "$stage/cargo-build-sbf-4.6.0" --root "$PWD/.tools"
    download https://github.com/anza-xyz/platform-tools/releases/download/v1.58/platform-tools-linux-x86_64.tar.bz2 \
      7b82eb420b5aebd1e5590db0ae25c523eca06724d4238ae02139690535636c37 "$stage/platform.tar.bz2"
    tools="$HOME/.cache/solana/v1.58/platform-tools"
    mkdir -p "$tools"
    tar xjf "$stage/platform.tar.bz2" -C "$tools"
    "$tools/rust/bin/rustc" --version | grep '^rustc 1\.95\.0-dev '
    download https://github.com/anza-xyz/agave/releases/download/v4.5.0/solana-release-x86_64-unknown-linux-gnu.tar.bz2 \
      cac2dbc6ac279d0742baa5750d6ce09fded5fbac18409afce862ff97b56ceb5f "$stage/solana.tar.bz2"
    tar xjf "$stage/solana.tar.bz2" -C "$stage"
    "$stage/solana-release/bin/solana" --version | grep '^solana-cli 4\.5\.0 '
    echo "$stage/solana-release/bin" >> "$GITHUB_PATH"
    ;;
  extraction)
    download https://github.com/cli/cli/releases/download/v2.107.0/gh_2.107.0_linux_amd64.tar.gz \
      3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270 "$stage/gh.tar.gz"
    tar xzf "$stage/gh.tar.gz" -C "$stage"
    install -m755 "$stage/gh_2.107.0_linux_amd64/bin/gh" .tools/bin/gh
    gh --version | grep '^gh version 2\.107\.0 '
    download https://github.com/leanprover/elan/releases/download/v4.5.0/elan-x86_64-unknown-linux-gnu.tar.gz \
      797beeb1244d07a6887942f85b32b5c03339c5a69adbb24ffa6ca747eb6bd5e4 "$stage/elan.tar.gz"
    tar xzf "$stage/elan.tar.gz" -C "$stage"
    "$stage/elan-init" -y --no-modify-path --default-toolchain none
    echo "$HOME/.elan/bin" >> "$GITHUB_PATH"
    # The repository installer verifies this archive again. Fetch it here so
    # untrusted proof scripts never receive a GitHub API token.
    download https://github.com/AeneasVerif/aeneas/releases/download/nightly-2026.12.14-b89ab1e/aeneas-linux-x86_64.tar.gz \
      c7f37e5b603cc3c8051f91eb0f2a2a52fc3980d58c838622ea7bc2ef25108061 .tools/aeneas-linux-x86_64.tar.gz
    ;;
  lint)
    download https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz \
      8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8 "$stage/lint.tar.gz"
    tar xzf "$stage/lint.tar.gz" -C "$stage" actionlint
    "$stage/actionlint" .github/workflows/*.yml
    for file in tools/operations/*.sh; do bash -n "$file"; done
    ;;
  railway)
    download https://github.com/railwayapp/cli/releases/download/v5.81.1/railway-v5.81.1-x86_64-unknown-linux-gnu.tar.gz \
      2f880cbbea05a199949ae07381f471f0bfcae5600533a7c56011cf7a6bef6ee0 "$stage/railway.tar.gz"
    tar xzf "$stage/railway.tar.gz" -C "$stage" railway
    install -m755 "$stage/railway" .tools/bin/railway
    railway --version | grep '5\.81\.1'
    ;;
  *) echo 'Expected rust, program, extraction, lint or railway.' >&2; exit 2 ;;
esac
