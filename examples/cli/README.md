# Independent devnet client

The CLI uses the public SDK and the planner package. It never calls the FolioCash website or worker. Normal commands read or simulate. Signing requires `--network devnet --apply --budget-lamports N`. The CLI checks signed transaction identity, fees and effects before reporting a confirmed or finalized result. It waits for finality before recording an onchain rejection.

## Local settings

Use the root environment template. Set only the settings needed for a command. Keep keys and paid-provider credentials outside source control.

| Setting | Used by |
| --- | --- |
| `SOLANA_RPC_URL` | HTTPS devnet RPC for every chain command |
| `FOLIOCASH_REGISTRY_PATH` | Trusted public deployment manifest for creation and execution. Status, cancel and recover can take a trusted `--program` address instead. |
| `OWNER_KEYPAIR_PATH` | Owner signature for creation, cancellation and recovery |
| `CLI_PLANNER_KEYPAIR_PATH` | Independent planner signature for execution and the optional replay probe |
| `CLI_RELAYER_KEYPAIR_PATH` | Independent execution fee payer. Its public address must equal `--fee-payer`. |
| `COINGECKO_PRO_API_KEY`, `FOLIOCASH_BENCHMARKS_PATH` | Fresh CoinGecko reference prices and fixed benchmarks for execution and the demo readiness check. For a confirmed sponsor account, also set [the access source](../../docs/data-semantics.md#analyst-access) |
| `FOLIOCASH_CLI_DB` | Optional private journal path. Defaults to `.local/cli.sqlite`. Keep it separate from the worker's database. |

Use dedicated devnet keypair files owned by the local operator with mode 0600. A CLI file signer controls its own wallet. An embedded-wallet owner should use the same public SDK with its wallet signer. The CLI never requests credentials in chat.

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

To demonstrate partial progress, add `--partial-prefix` to the Patient execution command. This intentionally authorizes only the first qualifying leg of the selected plan. It refuses Complete-only terms or a first quoted credit that already reaches target. A favorable actual receipt can still complete the mandate.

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

Older creation and recovery rows may lack the original fee breakdown. The CLI refuses to send those bytes again. A never-sent preparation can expire only after the checks above. Submitted or previously observed signatures without that breakdown stay reserved for review against the original evidence. Do not erase the journal or guess a past fee from current rent.

## Independent demo and negative probe

With a fresh Patient intent and a first qualifying leg below target, run the sequence instead of the individual creation and trading commands.

```sh
bun run cli -- demo --network devnet --intent .local/intent.json --fee-payer "$RELAYER" \
  --apply --budget-lamports "$BUDGET" --submit-stale-probe --close-empty
```

The demo funds, executes one Patient prefix, optionally submits a fresh signed transaction with the previous sequence, cancels an active mandate and recovers remaining vaults. Without `--apply` only the creation can be simulated before funding. With `--submit-stale-probe` the client requires the finalized original receipt, a finalized active mandate with an advanced sequence and a signed simulation that fails with FolioCash error 6110 before attempting the diagnostic transaction. This expected rejection can incur a fee. The [dedicated fee payer](../../docs/funding.md#independent-cli-fee-payer) is separate from the automated worker. Rejection evidence requires the actual failed transaction, unchanged accounting and unchanged token balances. To probe separately, use `stale-probe --signature "$PREVIOUS_EXECUTION" --fee-payer "$RELAYER"` with the same devnet, apply, budget and probe flags.

If a step becomes unavailable, inspect `pending` and the printed mandate address. Owner recovery remains available independently. Never infer successful execution from a submitted signature. The local checks `bun test ./apps/cli/tests` and `bun run test:sdk` use isolated fixtures. Devnet demonstration still requires genuine launch accounts, provider settings, finite funds and confirmed evidence.
