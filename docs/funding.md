# Funding a devnet launch

**No live deployment or funding has been performed.** This guide separates the read-only checks from the commands that require a new, explicit devnet authorization. The infrastructure spending limit is US$0. Use dedicated test keys and free devnet funds only. Stop if any resource would cost money.

## Review the amounts first

Run `bun run devnet:bootstrap -- --dry-run` from the repository root. With no RPC set, the result uses the [recorded public devnet probe](../artifacts/public-devnet-probe.json). With `SOLANA_RPC_URL` set it checks genesis, reads rent and fees, and, when configured, shows current operator balances and the deployment estimate. Without a launch input the tool excludes missing relayer amounts and reports them as null.

The 15 December 2026 unsigned estimate uses slot 533186461, 50 claims, a 5,000,000-lamport relayer budget and a 10,000-lamport ceiling per attempt. All amounts in this table are lamports. Refresh the [rent quotes](https://solana.com/docs/rpc/http/getminimumbalanceforrentexemption) and simulated payer debits on the selected RPC.

| Item | Calculation or included costs | Estimate |
| --- | --- | ---: |
| One owner lifecycle | Mandate, three vaults, recipient ATA, three recovery ATAs and five base fees | 6,635,025 |
| One native grant | 1.5 times lifecycle, rounded up | 9,952,538 |
| Claim overhead | Up to four ATAs and one fee | 3,022,900 |
| Spendable grant budget | 50 × 12,975,438 | 648,771,900 |
| Native transfer to grant treasury | Spendable budget plus rent for a zero-data account | 649,101,500 |
| Native transfer to relayer | Fee budget plus retained rent | 5,329,600 |
| Bootstrap before metadata and fees | Includes both transfers above, mint and token accounts, registry and frozen lookup table | 668,951,525 |
| Four metadata accounts | Each 607 bytes and a [creation fee](https://www.metaplex.com/docs/protocol-fees) | 47,570,500 |
| Signatures | 36 × 5,000 | 180,000 |
| **Total bootstrap signer debit** | Includes both transfers, metadata and signatures | **716,702,025** |
| **Liquidity signer debit** | Three 150,000,000 pool fees and pool, observation, LP and token account costs | **496,790,325** |
| **Combined setup debit** | Bound for the 21 launch transactions, before any fee changes | **1,213,492,350** |

Keep an additional 329,600 with **each** of the bootstrap and liquidity signers at these rates. A grant treasury and relayer must start unused and unfunded. The tool includes their retained rent once and reserves it from runtime spending. The two-signature rate was 10,000 lamports. The launch input and signed budget enforce both relayer ceilings. Up to 500 distinct signed executions count toward the attempt limit, including failures and expired signatures. Retrying identical signed bytes uses no new position. An interruption that leaves signing uncertain conservatively reserves the position. See [worker recovery](worker-runbook.md#pending-signatures). The owner and independent CLI/gate operator need separate balances for their transactions. Do not subtract possible future rent refunds. A successful grant cannot guarantee a fill.

All four classic SPL assets have six decimals. The starter amount is 500 of each source per grant. These whole-token figures use the [example input](../config/launch-input.example.json) with a separate 5,000 per source for execution tests.

| Asset | Opening pool inventory | Grant inventory | Test reserve | Initial supply |
| --- | ---: | ---: | ---: | ---: |
| FCTA | 5,000,000 | 25,000 | 5,000 | 5,030,000 |
| FCTB | 1,000,000 | 25,000 | 5,000 | 1,030,000 |
| FCTC | 5,000 | 25,000 | 5,000 | 35,000 |
| FCTUSD | 6,005,000 across the three pools | 0 | 0 | 6,005,000 |

The [operator rehearsal](program-tests.md#interrupted-upload) interrupted and resumed a fixture upload. It verified one finalized transfer, 72 finalized upload messages, the buffer refund and the executable. A separate test payer covered the higher local rent.

The [local market rehearsal](../artifacts/bootstrap-local.json) used ephemeral identities, isolated ledger costs, synthetic fee configuration and price inputs. It verified all 21 finalized messages, payer debits, authority revocations and subsequent audit after a burn. The public probe and rehearsal reflect different rent schedules. Neither authorizes a launch. Review [market capacity](market-capacity.md) independently.

## Prepare a release without signing

Use a full checkout and the [operator settings](../.env.example). Run commands from the root. Private Bun settings belong in the ignored root `.env.local` with mode 0600 or in an isolated operator environment. Never paste credentials into chat. The web and worker services must use separate, restricted environments.

1. Check [preflight](preflight.md), including the genesis hash, filtered RPC reads, the WebSocket, Analyst entitlement and coverage. Only a confirmed sponsor key uses `COINGECKO_ACCESS_SOURCE=long-tail-2026`.
2. Generate ten independent dedicated devnet identities outside Git. Protect the directory with mode 0700 and each file with 0600. Match public keys with an independently reviewed list.

| Purpose | Private path setting | Independent public pin or binding |
| --- | --- | --- |
| Program | `PROGRAM_KEYPAIR` | `FOLIOCASH_PROGRAM_ID` |
| Temporary buffer | `BUFFER_KEYPAIR` | `FOLIOCASH_BUFFER_ADDRESS` |
| Deployment payer and upgrade authority | `UPGRADE_KEYPAIR` | `FOLIOCASH_UPGRADE_AUTHORITY` |
| Bootstrap payer | `BOOTSTRAP_KEYPAIR_PATH` | `FOLIOCASH_BOOTSTRAP_AUTHORITY` embedded at build |
| Liquidity authority | `LIQUIDITY_AUTHORITY_KEYPAIR_PATH` | `FOLIOCASH_LIQUIDITY_AUTHORITY` |
| Test reserve and proposed funding payer | `OWNER_KEYPAIR_PATH` | `FOLIOCASH_TEST_RESERVE_OWNER` |
| Mint authority | `MINT_AUTHORITY_KEYPAIR_PATH` | Reviewed launch input, revoked after allocation |
| Worker roles | `PLANNER_KEYPAIR_PATH`, `RELAYER_KEYPAIR_PATH`, `GRANT_TREASURY_KEYPAIR_PATH` | Reviewed input and authenticated launch budget |

3. Build with `bun run build:sbf`. Inspect `target/deploy/build.json` and compare `shasum -a 256 target/deploy/foliocash.so`. Copy the public fields in [the input example](../config/launch-input.example.json) to the file selected by `FOLIOCASH_BOOTSTRAP_INPUT_PATH`. Use canonical integer strings, the exact program digest, reviewed public roles and the approved CPMM config index. Keep the proposed input private until reviewed for inclusion in the release.
4. Run each preview independently. The funding preview and the before check exit nonzero on insufficient balances. The deployment quote and the market preview report insufficiency separately from the success of the measurement. None opens a signer. To price the actual upload, `getFeeForMessage` sends the unsigned messages, including public executable chunks, to the configured RPC.

```sh
bun run devnet:fund -- --dry-run
bun run devnet:program -- --before
bun run devnet:deploy -- --dry-run
bun run devnet:bootstrap -- --dry-run
```

## Measured deployment and proposed transfer

The 67,024-byte non-fixture build has SHA-256 `14aecf855fee81f78959f7542e172cc20e4a656a38b5aac84a15d50a3c310851`. The read at slot 533186447 matched the binary and found unused program, ProgramData and registry addresses. At 533186543 the buffer was also empty, there was no previous upload journal, and the deployment payer held zero.

| Unsigned upload quote at slot 533186493 | Lamports |
| --- | ---: |
| Program and ProgramData rent | 173,454,575 |
| Temporary buffer rent | 173,011,675 |
| 72 transactions, including 70 writes, 74 signatures | 370,000 |
| Conservative gross reservation before any buffer refund | 346,836,250 |
| Required balance including retained system rent | 347,165,850 |

The largest transaction serialized to 1,232 bytes. The gross reservation intentionally counts the temporary buffer separately. The loader normally reclaims these lamports during activation. The actual payer debit must be checked in finalized history. The retained upgrade authority can replace the executable and remains a trust assumption.

The proposed single funding transaction directs 350,000,000 to the deployment payer, 720,000,000 to the bootstrap payer and 500,000,000 to the liquidity authority. The quoted fee was 5,000. Maximum debit is **1,570,005,000 lamports**. At finalized slot 533186437 the test reserve held zero and needed at least **1,570,334,600** including retained rent. These transfers provision the balances used above. Do not add them to the setup costs a second time.

The operator may use the [free devnet faucet](https://faucet.solana.com/) for the dedicated test reserve only. Confirm the finalized balance before proceeding. Leave program, buffer, grant treasury and relayer unused. Supplying a balance does not authorize any transfer or deployment.

## Separate approvals and recovery

The steps below change devnet state. Each requires its own explicit approval. Refresh previews immediately beforehand, compare the reviewed inputs and check current balances. A digest identifies reviewed terms and confers no permission. Keep all private journals and their SQLite sidecars. Do not discard an old journal to bypass a failed or uncertain operation.

### 1. Fund the three operator wallets

Use the reviewed `approvalSha256` from the unsigned funding preview. Verify all three recipients, fees, genesis, launch input, empty program addresses and the original payer. The command rejects a different split or debit ceiling.

```sh
bun run devnet:fund -- --apply --approval-sha256 "$REVIEWED_FUNDING_SHA256" --max-lamports 1570005000
```

Verify finalized bytes and pre/post balances. The private journal is `.local/fund-devnet-<program>.sqlite`. An authorized `--resume` in place of `--apply` can only reconcile or resubmit the same recorded signature. Missing signatures, unresolved expiry and conflicting effects need manual review.

### 2. Deploy the reviewed executable

The proposed gross limit is **347,000,000** lamports, with retained rent outside the limit. Set `REVIEWED_ELF_SHA256` to the specifically approved digest. Before signing, verify the dry-run checks again, including the buffer and the full working balance.

```sh
set -e
bun run devnet:program -- --before
bun run devnet:deploy -- --apply --sha256 "$REVIEWED_ELF_SHA256" --max-lamports 347000000
bun run devnet:program -- --after
```

The [initial deployment](https://solana.com/docs/programs/deploying) builds a new buffer, writes the ELF in order, then creates the program at exactly that length. It checks every finalized message, fee, balance change and buffer prefix before continuing. No upgrade command is included.

The following check opens `.local/deploy-<program>.sqlite` read-only, without signer paths or fresh rent and fee quotes. It reconstructs signed messages and compares finalized history. Complete history also requires a drained buffer, matching activation slot, exact ProgramData, upgrade authority and binary.

```sh
bun run devnet:deploy -- --audit --sha256 "$REVIEWED_ELF_SHA256" --max-lamports 347000000
```

Partial, failed and unknown results exit nonzero. Preserve unresolved signatures. Use a separately authorized `--resume` only with the original journal, hash, identities, fee schedule and limit. It can reconcile prior signatures, rebroadcast identical valid bytes and **sign the remaining upload steps**. Never create new signatures to replace an unresolved or expired identity.

### 3. Bootstrap the markets and registry

After the executable readback, refresh the combined estimate. The proposed limit below equals the quoted setup debit. A change requires review.

```sh
set -e
bun run devnet:bootstrap -- --dry-run
bun run devnet:bootstrap -- --apply --max-lamports 1213492350
bun run devnet:verify-registry
```

The setup checks the pinned CPMM and selected markets, creates the metadata and supplies, measures capacity, prefunds both treasuries, revokes minting, freezes the [lookup table](https://solana.com/developers/guides/advanced/lookup-tables) and installs the registry. The private journal is `.local/bootstrap-<program>.sqlite`. Reconcile original signatures on interruption. An authorized retry uses the same apply command, inputs, journal and limit. Never refill pools or replace a failed pool.

Read back `config/devnet.json`, `config/benchmarks.json`, `config/launch-budget.json` and the signed `artifacts/bootstrap-manifest.json`. Compare every role and finalized transaction with the approved launch. Keep grants and execution paused until the signed bundle, fresh data, [worker storage and recovery](worker-runbook.md), separately bounded test journeys and [hosting gate](deployment.md) are ready. Publication requires separate authorization.
