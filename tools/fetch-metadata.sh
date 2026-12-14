#!/usr/bin/env bash
# Pinned Metaplex executable for the isolated bootstrap validator only.
set -euo pipefail
cd "$(dirname "$0")/.."
rpc=https://api.devnet.solana.com
id=metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s
expected=bb0842f6d5740eabe8f9fb3b723b9ecd89cadf9f48ef9ad6a9dc6cfa8a9658e4
dir="$PWD/.tools/program-data"
mkdir -p "$dir"
tmp=$(mktemp -d "$dir/fetch-metadata.XXXXXXXX")
trap 'rm -f "$tmp/metadata.so"; rmdir "$tmp"' EXIT
devnet_read() {
  solana --config "$tmp/isolated.yml" --url "$rpc" "$@"
}
if [[ "$(devnet_read genesis-hash)" != EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG ]]; then
  echo "Unexpected devnet genesis hash" >&2
  exit 1
fi
devnet_read account --commitment finalized --output json "$id" | python3 -c '
import json, sys
value = json.load(sys.stdin)
account = value["account"]
if value["pubkey"] != sys.argv[1] or account["executable"] is not True or account["owner"] != "BPFLoaderUpgradeab1e11111111111111111111111":
    raise SystemExit("Unexpected Metaplex program identity or executable owner")
' "$id"
devnet_read program dump --commitment finalized "$id" "$tmp/metadata.so"
if [[ "$(shasum -a 256 "$tmp/metadata.so" | cut -d " " -f1)" != "$expected" ]]; then
  echo "Devnet Metaplex binary changed. Review metadata behavior before updating the pin." >&2
  exit 1
fi
mv "$tmp/metadata.so" "$dir/metaplex-devnet.so"
echo "Verified Metaplex $id SHA-256 $expected"
