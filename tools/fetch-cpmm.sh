#!/usr/bin/env bash
# Explicit read-only fetch of the sole external SVM test dependency.
set -euo pipefail
cd "$(dirname "$0")/.."
rpc=https://api.devnet.solana.com
id=DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb
expected=30a9273dda17d7b3513889af1dab1185d9facc4756a6edf36c42f30ba228d8d1
if [[ "$(solana -u "$rpc" genesis-hash)" != EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG ]]; then
  echo "Unexpected devnet genesis hash" >&2
  exit 1
fi
solana -u "$rpc" account --commitment finalized --output json "$id" | python3 -c '
import json, sys
value = json.load(sys.stdin)
account = value["account"]
if value["pubkey"] != sys.argv[1] or account["executable"] is not True or account["owner"] != "BPFLoaderUpgradeab1e11111111111111111111111":
    raise SystemExit("Unexpected CPMM program identity or executable owner")
' "$id"
dir="$PWD/.tools/program-data"
mkdir -p "$dir"
tmp=$(mktemp -d "$dir/fetch.XXXXXXXX")
trap 'rm -f "$tmp/cpmm.so"; rmdir "$tmp"' EXIT
solana -u "$rpc" program dump --commitment finalized "$id" "$tmp/cpmm.so"
if [[ "$(shasum -a 256 "$tmp/cpmm.so" | cut -d " " -f1)" != "$expected" ]]; then
  echo "Devnet CPMM binary changed. Check the deployed program and fee semantics before updating the pin." >&2
  exit 1
fi
mv "$tmp/cpmm.so" "$dir/raydium-devnet.so"
echo "Verified CPMM $id SHA-256 $expected"
