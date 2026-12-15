# Funding a devnet launch

**Operator funding, deployment and market setup finalized on devnet. Do not repeat these operations for this launch.** Follow the [current ledger](PROGRESS.md) before using any command below. Each live step needs a separate authorization. The infrastructure spending limit is US$0. Use dedicated test keys and free devnet funds only. Stop if any resource would cost money.

## Review the amounts first

Run `bun run devnet:bootstrap -- --dry-run` from the repository root. With no RPC set, the result uses the [recorded public devnet probe](../artifacts/public-devnet-probe.json). With `SOLANA_RPC_URL` set it checks genesis, reads rent and fees, and, when configured, shows current operator balances and the deployment estimate. Without a launch input the tool excludes missing relayer amounts and reports them as null.

The 15 December 2026 refreshed unsigned estimate uses fee configuration at slot 533262581, 50 claims, a 5,000,000-lamport relayer budget and a 10,000-lamport ceiling per attempt. All amounts in this table are lamports. Refresh the [rent quotes](https://solana.com/docs/rpc/http/getminimumbalanceforrentexemption) and simulated payer debits on the selected RPC.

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
4. On a new launch, run each preview independently. The funding preview requires empty destinations and unused deployment addresses. The funding preview and the before check exit nonzero on insufficient balances. The deployment quote and the market preview report insufficiency separately from the success of the measurement. None opens a signer. To price the actual upload, `getFeeForMessage` sends the unsigned messages, including public executable chunks, to the configured RPC.

```sh
bun run devnet:fund -- --dry-run
bun run devnet:program -- --before
bun run devnet:deploy -- --dry-run
bun run devnet:bootstrap -- --dry-run
```

## Measured deployment and finalized operator transfer

The 67,024-byte non-fixture build has SHA-256 `14aecf855fee81f78959f7542e172cc20e4a656a38b5aac84a15d50a3c310851`. At slot 533254553 the deployment payer held 350,000,000 lamports. The program, ProgramData, registry and buffer addresses were unused. No upload journal existed.

| Unsigned upload quote at slot 533254501 | Lamports |
| --- | ---: |
| Program and ProgramData rent | 173,454,575 |
| Temporary buffer rent | 173,011,675 |
| 72 transactions, including 70 writes, 74 signatures | 370,000 |
| Conservative gross reservation before any buffer refund | 346,836,250 |
| Required balance including retained system rent | 347,165,850 |

The largest transaction serialized to 1,232 bytes. The gross reservation intentionally counts the temporary buffer separately. The retained upgrade authority can replace the executable and remains a trust assumption.

The approved program activated at finalized slot 533262030. A separate audit authenticated 72 finalized messages, including the one replacement after a proven expiry. The retired write incurred no fee. The 67,024 bytes, upgrade authority, closed buffer and balances matched on both devnet endpoints. The verified gross amount was 346,836,250 against a 347,000,000-lamport cap. Activation returned 173,011,675 in buffer rent. The net debit was **173,824,575 lamports** including 370,000 in fees. The deployment payer retained 176,175,425.

The single funding transaction finalized at slot 533253924 on 15 December 2026. It credited 350,000,000 to the deployment payer, 720,000,000 to the bootstrap payer and 500,000,000 to the liquidity authority. The total debit was **1,570,005,000 lamports** including a 5,000-lamport fee. The test reserve retained 3,429,995,000. The original signed bytes, signature, fee, balance changes and subsequent account balances were checked against finalized history. These transfers provision the balances used above. Do not add them to the setup costs a second time.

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

Partial, failed and unknown results exit nonzero. Preserve unresolved signatures. Use a separately authorized `--resume` only with the original journal, hash, identities, fee schedule and limit. It can reconcile prior signatures, rebroadcast identical valid bytes and **sign the remaining upload steps**. While a submitted message has no observed status, the deployment operator can retry its exact signed bytes up to three times within validity. A timeout never permits a fresh signature.

#### Recover a proven-expired buffer write

After the uploader stops, run the read-only audit and retain the original private journal and sidecars. Review the exact pending signature, previous verified slot and debit, buffer prefix and remaining balance. The audit reports `unknown` if there is no receipt. This result alone cannot authorize replacement.

With explicit approval to replace the named write **and continue through activation**, set `EXPIRED_WRITE_SIGNATURE` to its recorded signature. Use the original hash and ceiling. The command permits one replacement per invocation, with up to three across the entire upload. It cannot replace an initialization, activation, failed step, prepared message or any bootstrap transaction.

```sh
bun run devnet:deploy -- --recover-write "$EXPIRED_WRITE_SIGNATURE" --sha256 "$REVIEWED_ELF_SHA256" --max-lamports 347000000
```

Both the configured RPC and the public devnet reader must report finalized height beyond expiry, invalidity at confirmed and finalized commitment, no transaction and no signature status after that height. Both must return the exact prior buffer prefix, zero tail, correct authority, unchanged payer balance, matching signature histories and unused launch targets. The public reader never receives signed transaction bytes. A stale or conflicting read stops recovery. Only the configured RPC receives the new transaction.

The original bytes, signature, validity, reservation, observations and replacement identity are archived with the new prepared row in one SQLite transaction. The audit checks the archive chain, signed messages, absence of the retired signatures, fees and payer continuity. The same gross cap and original fee schedule apply. Preserve the audit and rerun the executable readback before market setup.

### 3. Bootstrap the markets and registry

**This launch has completed.** The apply example below describes a fresh, separately authorized launch. For this deployment use the [read-only checks](#verified-market-setup).

After the executable readback, refresh the combined estimate. Compare the preview's `launchInputSha256` with the original funding receipt's `intent.launchInputSha256`. Review each role, funding amount, pool, fee, treasury and claim limit. Set `REVIEWED_LAUNCH_INPUT_SHA256` from the approved input digest. The transfer approval digest and ELF digest serve different purposes. The proposed limit below equals the quoted setup debit. A change requires review.

```sh
set -e
bun run devnet:bootstrap -- --dry-run
bun run devnet:bootstrap -- --apply --input-sha256 "$REVIEWED_LAUNCH_INPUT_SHA256" --max-lamports 1213492350
bun run devnet:verify-registry
```

The setup checks the pinned CPMM and selected markets, creates the metadata and supplies, measures capacity, prefunds both treasuries, revokes minting, freezes the [lookup table](https://solana.com/developers/guides/advanced/lookup-tables) and installs the registry. The private journal is `.local/bootstrap-<program>.sqlite`. Keep the deployment wallets dedicated. Missing launch evidence, an unexpected journal sequence or payer history, prior mint issuance or conflicting treasury use stops the affected step. During confirmation, a lost setup packet can be retried with identical signed bytes and fresh account checks. This cannot create a replacement identity. Reconcile original signatures on interruption. An authorized retry uses the same apply command, inputs, journal and limit. Never refill pools or replace a failed pool.

Read back `config/devnet.json`, `config/benchmarks.json`, `config/launch-budget.json` and the signed `artifacts/bootstrap-manifest.json`. Compare every role and finalized transaction with the approved launch. Keep grants and execution paused until the signed bundle, fresh data, [worker storage and recovery](worker-runbook.md), separately bounded test journeys and [hosting gate](deployment.md) are ready. Publication requires separate authorization.

## Verified market setup

On 15 December 2026 the [signed record](../artifacts/bootstrap-manifest.json) matched the [approved launch input](../config/launch-input.json) and all 21 finalized transactions. The bootstrap and liquidity signers spent **1,213,492,350 lamports** including 180,000 in network fees. This used the entire approved setup ceiling. They retained 3,297,975 and 3,209,675 respectively. Four six-decimal mints have immutable metadata and no remaining mint or freeze authority. Three Raydium pools, LP custody and the [fixed benchmark mapping](../config/benchmarks.json) passed verification.

The first table extension expired after 17 transactions. The operator authorized one replacement. Two endpoints agreed on finalized expiry, invalid blockhash, absent status, receipt and fee, prior history, unchanged payer, empty table and absent registry. The private journal retained the retired signed bytes. The replacement put 16 addresses in the table at slot 533268480 for 1,323,400 lamports. Seven additional addresses were added, the table was frozen and the [registry](https://explorer.solana.com/tx/4nkmuwU4XmvnfbuYppDY7tPEd5BcaLZ5M3vBF4bYCfVGxdti5sc8UuMpWjzhb14CjcySagfFCoV8V2dtvRUVzNmG?cluster=devnet) finalized at 533268736. The single recovery authorization is spent. The [recovery tool](../tools/bootstrap/recover-extension.ts) is restricted to a proven expired first extension. Ordinary resume cannot sign a replacement.

At slots 533269220 and 533269224, both readers matched the 23 addresses in order and the opening balances. The grant treasury held 649,101,500 lamports and 25,000 of each source, the relayer held 5,329,600 lamports and the test reserve had 5,000 of each source. The [budget](../config/launch-budget.json) protects 329,600 lamports for each fee wallet. None of the prefunding counts as a mandate receipt.

With the original private setup journal, operator pins and devnet read access, run these checks without signing.

```sh
REVIEWED_LAUNCH_INPUT_SHA256=249ef21ebdfe16885083858cb568a2f7eea151ffe25f917d3c656c8cbfa13ad8
bun run devnet:audit-bootstrap -- --input-sha256 "$REVIEWED_LAUNCH_INPUT_SHA256" --max-lamports 1213492350
bun run devnet:verify-registry
```

## Independent CLI fee payer

**[Finalized at devnet slot 533309802](https://explorer.solana.com/tx/611pzhrMFUDSQS2tirQDjhhkuvB3sZRmjM8kSFoL538YtbUPs83tapCadF1cQWKVv9YAjxrsAWxYuYx1NmU3txbc?cluster=devnet). Do not repeat.** The transfer credited 429,600 lamports to the dedicated payer `5ocX3RcFhvLVurFWWyDcsWrQeSstC9xjkXS67whqugmG`. Its protected rent is 329,600. The other 100,000 was spent on eight [enforcement probes](program-tests.md#guarded-devnet-probes) and two [independent CLI attempts](../examples/cli/README.md#independent-demo-and-negative-probe) at 10,000 each. Public devnet verified the 329,600 balance at the end of the CLI run. No fee allowance remains. Helius and public devnet matched the original signature, the System transfer and the reserve debit of 434,600 including a 5,000 fee. The grant treasury and worker relayer were uninvolved. The transfer authorizes no subsequent operation.

At slot 533306229 the unsigned simulation projected 3,429,560,400 lamports left from 3,429,995,000. The separate payer was empty. The proposal digest was `1097c0393e720af4351a624c0b107d03399d7ddb33b937a88ae880f055792a2f`. The same digest matched at 533309609. After finalization both endpoints matched the projected balances and the single payer history entry.

The [actual CLI journey](program-tests.md#separate-beneficiary-on-devnet) spent 3,632,125 lamports gross including both independent payer fees. The owner received 1,508,950 back in rent. These figures belong to the approved run only.

For the [small Patient example](../examples/cli/patient-small.example.json), the recorded setup allowance is 3,597,125 lamports. A 5,000-lamport cancellation and up to three recoveries at 759,475 each bring the owner's maximum to 5,880,550. With both independent payer attempts the total is 5,900,550. The minimum unreserved opening balances are 6,210,150 for the owner and 349,600 for the payer, including 329,600 rent per wallet. The two attempts are included in the funded 100,000-lamport payer allocation above. These estimates exclude the funding transaction and eight separate enforcement probes. Recheck fees, rent and balances before any authorization.

For a new launch only, set `PLANNER` and `RELAYER` to the reviewed public addresses of the separate CLI identities. With the launch pins and RPC settings in place, review the unsigned simulation. It needs no private keys. Check the destination, owner balance, original allocation, current mint authorities, unchanged fee schedule and `journalPresent` before proceeding.

```sh
bun run devnet:fund-cli -- --planner "$PLANNER" --relayer "$RELAYER" --dry-run
```

Only after separate approval of the exact proposal, use its `approvalSha256` as `APPROVED_FUNDING_SHA256`. Supply the reserve key via the private `OWNER_KEYPAIR_PATH` setting.

```sh
bun run devnet:fund-cli -- --planner "$PLANNER" --relayer "$RELAYER" \
  --apply --approval-sha256 "$APPROVED_FUNDING_SHA256" --max-lamports 434600
```

Keep the original private `.local/fund-cli-<program>.sqlite` journal and its WAL. For an interrupted transfer use `--resume` in place of `--apply` with the same arguments. Resume requires the original signature. Confirm both finalized balance changes and the exact fee before copying the signature to the probe input. Never start a fresh journal to resolve an uncertain result.
