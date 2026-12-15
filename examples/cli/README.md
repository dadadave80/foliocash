# Independent devnet client

The CLI uses the public SDK and the planner package. It never calls the FolioCash website or worker. Normal commands read or simulate. Signing requires `--network devnet --apply --budget-lamports N`. The CLI checks signed transaction identity, fees and effects before reporting a confirmed or finalized result. It waits for finality before recording an onchain rejection.

## Local settings

Use the root environment template. Set only the settings needed for a command. Keep keys and paid-provider credentials outside source control.

| Setting | Used by |
| --- | --- |
| `SOLANA_RPC_URL` | HTTPS devnet RPC for every chain command |
| `FOLIOCASH_REGISTRY_PATH` | Trusted public deployment manifest for quotes, creation and execution. Status, cancel and recover can take a trusted `--program` address instead. |
| `OWNER_KEYPAIR_PATH` | Owner signature for creation, cancellation and recovery |
| `CLI_PLANNER_KEYPAIR_PATH` | Independent planner signature for execution and the optional replay probe |
| `CLI_RELAYER_KEYPAIR_PATH` | Independent execution fee payer. Its public address must equal `--fee-payer`. |
| `FOLIOCASH_CLI_BENEFICIARY` | Optional public address to pass explicitly as `--recipient "$FOLIOCASH_CLI_BENEFICIARY"` when preparing a mandate. No beneficiary key is needed. |
| `COINGECKO_PRO_API_KEY`, `FOLIOCASH_BENCHMARKS_PATH` | Fresh CoinGecko reference prices and fixed benchmarks for quotes, execution and the demo readiness check. For a confirmed sponsor account, also set [the access source](../../docs/data-semantics.md#analyst-access) |
| `FOLIOCASH_CLI_DB` | Optional private journal path. Defaults to `.local/cli.sqlite`. Keep it separate from the worker's database. |

Use dedicated devnet keypair files owned by the local operator with mode 0600. A CLI file signer controls its own wallet. An embedded-wallet owner should use the same public SDK with its wallet signer. The CLI never requests credentials in chat.

## Quote without a signer

Use the public operating wallet address in `OWNER`. The quote command reads the deployed registry, wallet inventory, devnet pools and CoinGecko references. It needs no keypair, journal or planner address. It rejects signing flags.

```sh
bun run cli -- quote --network devnet --owner "$OWNER" \
  --terms examples/cli/patient-small.example.json
```

The [small Patient example](patient-small.example.json) targets 4 additional Test USD. It permits at most 0.04 surplus and 3 units each of A and B at fixed floors of 0.95, and protects C. The result includes observed accounts, provider times, the comparison and the current `firstSale` for a partial demonstration. A null first sale can mean the first leg would finish the mandate. Inspect the full comparison for the reason. A quote expires and never authorizes a sale. Preparation resolves the duration again against the chain clock.

## Prepare, inspect and fund

Run from the repository root after `bun install --frozen-lockfile --ignore-scripts`. Set the shell variables `OWNER`, `PLANNER`, `RELAYER`, `PROGRAM` and `BUDGET` to actual public addresses and a finite integer lamport ceiling for this run. Use a planner different from the app's automated worker. Obtain actual devnet source inventory, enough native SOL for rent and fees, and a funded relayer before broadcasting.

```sh
mkdir -p .local
bun run cli -- prepare --network devnet --owner "$OWNER" --planner "$PLANNER" \
  --terms examples/cli/mandate.example.json > .local/intent.json
bun run cli -- create --network devnet --intent .local/intent.json
```

The example requests 750 additional Test USD with a 7.5 unit surplus allowance, permits 500 of each source and fixes each floor at 19/20. These are editable examples in six-decimal minor units. They do not imply current feasibility. `prepare` resolves the one-hour duration from chain Clock and generates one nonce. Pass `--recipient` to choose another beneficiary before approval. Protect a source by setting its cap to `"0"` and floor to `{"num":"0","den":"1"}`. Use `"complete_only"` for all-or-nothing execution. Review the exact generated intent and simulated funding before signing, including the approved planner and recipient.

```sh
bun run cli -- create --network devnet --intent .local/intent.json --apply --budget-lamports "$BUDGET"
```

Save the printed mandate address as `MANDATE`. The same intent cannot be funded twice. Avoid creating a new nonce to retry an uncertain submission.

## Read and execute

```sh
bun run cli -- status --network devnet --program "$PROGRAM" --mandate "$MANDATE"
bun run cli -- execute --network devnet --mandate "$MANDATE" --fee-payer "$RELAYER"
bun run cli -- execute --network devnet --mandate "$MANDATE" --fee-payer "$RELAYER" \
  --apply --budget-lamports "$BUDGET"
```

The planner refreshes chain accounts and CoinGecko observations for each new request, then simulates the full composition. A feasible candidate remains conditional until landing. A three-source execution requires a suitable verified lookup table under this client. Status reports current recipient cash separately from the program's cumulative new receipts. A missing token account is represented as null.

To demonstrate partial progress, add `--partial-prefix` to the Patient execution command. This intentionally authorizes only the first qualifying leg of the selected plan. It requires Patient terms and at least one Test USD on the first leg alone, strictly below the remaining cash target. A favorable actual receipt can still complete the mandate.

## Cancel and recover independently

Only the owner signer, a trusted deployed program address and an available devnet RPC are needed. Cancellation races with existing submissions. A trade that commits first remains part of the receipt.

```sh
bun run cli -- cancel --network devnet --program "$PROGRAM" --mandate "$MANDATE" \
  --apply --budget-lamports "$BUDGET"
bun run cli -- recover --network devnet --program "$PROGRAM" --mandate "$MANDATE" \
  --source all --close-empty --apply --budget-lamports "$BUDGET"
```

Skip cancellation when already completed, cancelled or expired. Recover accepts `--source 0`, `1`, `2` or `all`. Each source uses its own owner transaction. Actual vault balances, including donated tokens, return to the owner. Omit `--close-empty` to retain empty vaults. The terminal mandate record remains.

Run recovery without `--apply` and its budget flag to simulate first. Each result shows the full fee and account deposit ceiling in `reservedLamports` and the immediate SOL requirement in `details.requiredBalanceLamports`. If the owner's destination token account already exists, validates and simulation succeeds, recovery can proceed with just the network fee available after earlier reservations. The explicit budget must still cover possible account recreation. If that account closes before landing, the transaction may fail and consume a fee. Successful recovery reports the actual destination deposit and vault rent returned to the owner.

## Interrupted commands

```sh
bun run cli -- pending --network devnet
bun run cli -- reconcile --network devnet --signature "$SIGNATURE"
```

The journal records the signed bytes, signature, separate fee and rent quotes, total reservation, blockhash lifetime, action and pre-state before broadcast. Restart with the same journal. Run `reconcile` with the original signature to check a confirmed result for finality. A provisional error, missing history or inconsistent signature, slot or fee evidence leaves a submitted transaction unresolved. An explicit `--rebroadcast --apply --budget-lamports "$BUDGET"` on reconcile can resend the same valid bytes when no status is visible. Receipt verification checks the exact fee and payer debit, all other native account changes, source and vault deltas, and the unchanged settlement account on creation. Only a sale can increase recorded proceeds.

After the finalized block height passes the validity limit, plain `reconcile` can release an expired preparation only if the journal has never recorded a broadcast or chain observation and both status and finalized history are absent. The journal retains the signed bytes and records `UNSENT_EXPIRED` without a landing slot. Submitted or previously observed identities stay reserved until reconciled, including after expiry. A missing result never triggers automatic replacement. An unresolved execution cannot block an owner cancellation.

If the first dispatch of a demo creation or priced execution was blocked, `reconcile --rebroadcast` cannot deliver that never-sent transaction. The original price and account checks cannot be reconstructed from a signature. Reconcile it after expiry before reviewing a new action. A genuine prior broadcast remains eligible for an explicit identical-byte retry while valid.

Older creation and recovery rows may lack the original fee breakdown. The CLI refuses to send those bytes again. A never-sent preparation can expire only after the checks above. Submitted or previously observed signatures without that breakdown stay reserved for review against the original evidence. Do not erase the journal or guess a past fee from current rent.

## Independent demo and negative probe

The [recorded devnet journey](../../docs/program-tests.md#separate-beneficiary-on-devnet) has already finalized. For a read-only check from the repository root, set the HTTPS `SOLANA_RPC_URL` and the independently checked public `FOLIOCASH_PROGRAM_ID` and `FOLIOCASH_BOOTSTRAP_AUTHORITY`, then run `bun run devnet:verify-cli`. It reads [six transaction references](../../artifacts/devnet/cli.json) and the signed launch. The remaining 329,600 lamports in that payer are reserved for rent. The following instructions describe a separate, newly authorized run.

Use a fresh Patient intent with an independent planner and fee payer. Both must differ from the app planner. To demonstrate a separate beneficiary, include `--recipient "$BENEFICIARY"` in `prepare` and check the full recipient address in the unsigned intent. Use the same terms file for quoting and preparation. The normal `create` command remains available independently.

The demo checks the owner’s inventory and market before funding, then refreshes from the funded vaults at or after the creation slot. The first sale must clear the one-unit minimum and leave the mandate active in simulation. The CLI rechecks freshness after simulation, before signing and after the final RPC queue wait. A qualifying preview cannot guarantee execution after funding.

Budget for creation, one cancellation and three possible recoveries, including all associated account deposits without subtracting refunds. Allow 10,000 lamports for the sale and another 10,000 for an optional stale probe. Keep rent for both wallets outside the allowance. At the [observed launch rates](../../docs/funding.md#independent-cli-fee-payer), the small example with the probe needs a combined ceiling of 5,900,550 lamports. Confirm the actual rates and obtain authorization before using `--apply`. Without it `demo` simulates only creation and needs no price provider.

```sh
bun run cli -- demo --network devnet --intent .local/intent.json --fee-payer "$RELAYER" \
  --apply --budget-lamports "$BUDGET" --submit-stale-probe --close-empty
```

A successful run funds, sells one Patient prefix, optionally tests the previous sequence, cancels if active and recovers the unsold inventory. The [dedicated fee payer](../../docs/funding.md#independent-cli-fee-payer) pays for the sale and optional failure. The negative probe requires a finalized receipt, an advanced active mandate, signed simulation and an actual finalized rejection with error 6110, unchanged balances apart from the fee, and no swap. Another verified rejection, including expiry, does not prove stale sequence. To test separately, use `stale-probe --signature "$PREVIOUS_EXECUTION" --fee-payer "$RELAYER"` with the same devnet, apply, budget and probe flags.

If the sale becomes unavailable or definitively fails after funding, the demo attempts cancellation and recovery within the approved budget. It still exits incomplete. If an unexpected fill completes the mandate, the demo skips the probe and cancellation and proceeds to recovery. A missing return or even one minor unit short requires review. Extra returned inventory never counts as proceeds.

If a signature is unresolved, the demo pauses. Inspect `pending`, reconcile the original signature and check the mandate before proceeding. The independent owner commands above remain available. The offline tests and [validator rehearsals](../../docs/program-tests.md#independent-client-recovery) use isolated fixtures. Devnet demonstration needs separately authorized transactions and verified receipts.
