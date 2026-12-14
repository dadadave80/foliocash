# Funding a devnet launch

**No live deployment or funding has been performed.** This guide separates the read-only checks from the commands that require a new, explicit devnet authorization. The infrastructure spending limit is US$0. Use dedicated test keys and existing devnet funds. Stop if any resource would cost money.

## Review the amounts first

Run `bun run devnet:bootstrap -- --dry-run` from the repository root. With no RPC set, the result uses the [recorded public devnet probe](../artifacts/public-devnet-probe.json). With `SOLANA_RPC_URL` set it checks genesis, reads rent and fees, and, when configured, shows current operator balances and the deployment estimate. A missing relayer budget is shown as null and excluded from totals. It must be chosen before launch.

The sample below uses the 14 December 2026 observation at slot 533131403, 50 claims and an as-yet unapproved relayer budget **R** in lamports. All amounts in this table are lamports. Refresh the [rent quotes](https://solana.com/docs/rpc/http/getminimumbalanceforrentexemption) and simulated payer debits on the selected RPC.

| Item | Calculation or included costs | Estimate |
| --- | --- | ---: |
| One owner lifecycle | Mandate, three vaults, recipient ATA, three recovery ATAs and five base fees | 6,635,025 |
| One native grant | 1.5 times lifecycle, rounded up | 9,952,538 |
| Claim overhead | Up to four ATAs and one fee | 3,022,900 |
| Spendable grant budget | 50 × 12,975,438 | 648,771,900 |
| Native transfer to grant treasury | Spendable budget plus rent for a zero-data account | 649,101,500 |
| Native transfer to relayer | Fee budget plus retained rent | R + 329,600 |
| Bootstrap before metadata and fees | Includes both transfers above, mint and token accounts, registry and frozen lookup table | 663,951,525 + R |
| Four metadata accounts | Each 607 bytes and a [creation fee](https://www.metaplex.com/docs/protocol-fees) | 47,570,500 |
| Signatures | 36 × 5,000 | 180,000 |
| **Total bootstrap signer debit** | Includes both transfers, metadata and signatures | **711,702,025 + R** |
| **Liquidity signer debit** | Three 150,000,000 pool fees and pool, observation, LP and token account costs | **496,790,325** |
| **Combined setup debit** | Bound for the 21 launch transactions, before any fee changes | **1,208,492,350 + R** |

Keep an additional 329,600 with **each** of the bootstrap and liquidity signers at these rates. A grant treasury and relayer must start unused and unfunded. The tool includes their retained rent once and reserves it from runtime spending. Set a finite per-attempt limit covering at least two base signatures, no higher than R. The owner and independent CLI/gate operator need separate balances for their transactions. Do not subtract possible future rent refunds. A successful grant cannot guarantee a fill.

All four classic SPL assets have six decimals. The starter amount is 500 of each source per grant. These whole-token figures use the [example input](../config/launch-input.example.json) with a separate 5,000 per source for execution tests.

| Asset | Opening pool inventory | Grant inventory | Test reserve | Initial supply |
| --- | ---: | ---: | ---: | ---: |
| FCTA | 5,000,000 | 25,000 | 5,000 | 5,030,000 |
| FCTB | 1,000,000 | 25,000 | 5,000 | 1,030,000 |
| FCTC | 5,000 | 25,000 | 5,000 | 35,000 |
| FCTUSD | 6,005,000 across the three pools | 0 | 0 | 6,005,000 |

The [local rehearsal](../artifacts/bootstrap-local.json) used ephemeral identities, isolated ledger costs, synthetic fee configuration and price inputs. It verified all 21 finalized messages, payer debits, authority revocations and subsequent audit after a burn. The public probe and rehearsal reflect different rent schedules. Neither authorizes a launch. Review [market capacity](market-capacity.md) independently.

## Prepare a release without signing

1. Configure `SOLANA_RPC_URL`, `SOLANA_WS_URL` and `COINGECKO_PRO_API_KEY` privately for the approved devnet endpoint and Analyst account. Check access and quota with `bun run data:check-live` and [preflight](preflight.md). Do not share secrets in chat or log provider URLs.
2. Use separate devnet-only program, buffer, upgrade, bootstrap, mint, liquidity, grant treasury, relayer, planner and test-reserve identities. Hold private keys outside the checkout with owner-only permissions. Use a separate private Solana CLI configuration, `DEVNET_CONFIG`, with the same devnet endpoint. Set local file path variables `PROGRAM_KEYPAIR`, `BUFFER_KEYPAIR` and `UPGRADE_KEYPAIR` for the operator shell only. Verify their public keys, including the buffer, before any signing.
3. Set the public pins `FOLIOCASH_PROGRAM_ID`, `FOLIOCASH_BOOTSTRAP_AUTHORITY`, `FOLIOCASH_UPGRADE_AUTHORITY` and `FOLIOCASH_TEST_RESERVE_OWNER` from the independently reviewed identities. Build with `bun run build:sbf`. Inspect `target/deploy/build.json` and compare `shasum -a 256 target/deploy/foliocash.so`. A test-only build is rejected.
4. Populate the public fields in a new copy of `config/launch-input.example.json` at `FOLIOCASH_BOOTSTRAP_INPUT_PATH` (default `config/launch-input.json`). Use decimal strings for lamports and minor units, the release hash, all public roles and the approved CPMM config index. Set the operator-only absolute paths `BOOTSTRAP_KEYPAIR_PATH`, `MINT_AUTHORITY_KEYPAIR_PATH` and `LIQUIDITY_AUTHORITY_KEYPAIR_PATH`. Exclude keys from the web, worker and release files.
5. Run the following read-only checks. A shell variable used in a shell command must be exported in that shell. Values loaded by Bun from a private file only reach Bun and its children.

```bash
set -euo pipefail
test "$(solana --config "$DEVNET_CONFIG" genesis-hash)" = EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG
test "$(solana-keygen pubkey "$PROGRAM_KEYPAIR")" = "$FOLIOCASH_PROGRAM_ID"
test "$(solana-keygen pubkey "$UPGRADE_KEYPAIR")" = "$FOLIOCASH_UPGRADE_AUTHORITY"
bun run devnet:program -- --before
bun run devnet:bootstrap -- --dry-run
```

The first program inspection requires unused program, ProgramData and registry addresses. It reports the loader rent for the exact file length and the payer balance. As a size example only, the 67,024-byte test build would have required 173,454,575 for program accounts and 173,011,675 for a temporary buffer, or 346,466,250 before retained rent and upload fees. Upload and deployment costs require a **separate** reviewed limit. Limit the dedicated fee payer's available balance accordingly. Review the exact program hash, all identities, authority risk, caps, funding source, actual provider quotas and zero-cost constraints before requesting approval.

## Only after explicit approval for this exact launch

For an initial [program deployment](https://solana.com/docs/programs/deploying) with the checked CLI, repeat the genesis and key checks in the same shell. Keep the program and buffer files for reconciliation. An uncertain upload requires checking the program, buffer, signatures and balance first. Never start a new deployment simply because a response was lost.

```bash
set -euo pipefail
test "$(solana --config "$DEVNET_CONFIG" genesis-hash)" = EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG
test "$(solana-keygen pubkey "$PROGRAM_KEYPAIR")" = "$FOLIOCASH_PROGRAM_ID"
test "$(solana-keygen pubkey "$UPGRADE_KEYPAIR")" = "$FOLIOCASH_UPGRADE_AUTHORITY"
bun run devnet:program -- --before
solana --config "$DEVNET_CONFIG" program deploy --use-rpc --commitment finalized \
  --max-sign-attempts 1 --with-compute-unit-price 0 \
  --keypair "$UPGRADE_KEYPAIR" --fee-payer "$UPGRADE_KEYPAIR" \
  --upgrade-authority "$UPGRADE_KEYPAIR" --program-id "$PROGRAM_KEYPAIR" \
  --buffer "$BUFFER_KEYPAIR" --max-len "$(wc -c < target/deploy/foliocash.so | tr -d ' ')" \
  target/deploy/foliocash.so
bun run devnet:program -- --after
```

The final read checks the upgradeable loader, ProgramData, upgrade authority and exact executable bytes at finalized commitment. The retained upgrade authority is a trust assumption. Preserve the finalized deployment signature and inspect its actual debit. Verify the approved setup budget again before signing the market transactions.

```bash
set -euo pipefail
bun run devnet:bootstrap -- --dry-run
bun run devnet:bootstrap -- --apply --max-lamports "$APPROVED_BOOTSTRAP_LIMIT"
bun run devnet:verify-registry
```

Use the reviewed combined limit in lamports. The tool checks selected markets and the pinned CPMM, creates metadata and supplies, measures capacity, prefunds both treasuries, revokes minting, freezes the [lookup table](https://solana.com/developers/guides/advanced/lookup-tables) and installs the registry. Preserve the private `.local/bootstrap-<program>.sqlite` journal and sidecars. On interruption, reconcile original signatures and resume only with the same inputs and limit. Never refill, replace a failed pool or create a new journal to get past a failure.

Read back `config/devnet.json`, `config/benchmarks.json`, `config/launch-budget.json` and the signed `artifacts/bootstrap-manifest.json`. Compare every role and final transaction to the approved release. Keep grants and execution paused until the signed bundle, fresh data, [worker storage and recovery](worker-runbook.md), separately bounded test journeys and [hosting gate](deployment.md) are ready. Publication requires separate authorization.
