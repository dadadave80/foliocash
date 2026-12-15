# FolioCash

[![FolioCash CI on main](https://github.com/dadadave80/foliocash/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/dadadave80/foliocash/actions/workflows/ci.yml)
[![Solana devnet](https://img.shields.io/badge/Solana-devnet-6542B4?logo=solana&logoColor=white)](#how-solana-is-used)
[![Data by CoinGecko API](https://img.shields.io/badge/Data-CoinGecko_API-397325)](#how-coingecko-api-is-used)
[![Lean 4 accounting core proofs](https://img.shields.io/badge/Lean_4-accounting_core-086154)](docs/verification.md)

[Open FolioCash](https://foliocash.up.railway.app) · [Try a cash target](https://foliocash.up.railway.app/planner) · [See the 100 Test USD receipt](https://foliocash.up.railway.app/#receipt) · [Inspect the evidence](https://foliocash.up.railway.app/evidence)

**How do you raise $100 from several tokens without watching prices all day?** Tell FolioCash how much you need, which tokens it can sell and the lowest price you'll accept. Approve those limits once. The planner can complete a sale while you're away. You can cancel an open request and recover unsold tokens yourself.

Open the [planner](https://foliocash.up.railway.app/planner) and choose **Sign in** to view devnet SOL, FolioCash test tokens and existing mandates. You can save a draft and inspect the completed sale without signing in. Starter packs, quotes, funding and automatic sales are paused on the hosted site. Test tokens have no cash value.

<a href="https://foliocash.up.railway.app/#receipt">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="artifacts/demo/home-dark.png">
    <img src="artifacts/demo/home-light.png" width="1440" alt="Open the FolioCash sale receipt. Three swaps paid 39.899505, 39.898009 and 20.202486 Test USD to one wallet.">
  </picture>
</a>

## Demo video

[Watch the 3-minute demo](https://youtu.be/bmLxsw3YlFE)

## How CoinGecko API is used

[Data by CoinGecko API](https://www.coingecko.com/en/api). The worker calls the API server-side with the Analyst key in the `x-cg-pro-api-key` header. The key never reaches the browser.

| Endpoint | What it drives |
| --- | --- |
| `/simple/token_price/solana` for the JUP, JTO and BONK mints, with `precision=full` and `include_last_updated_at=true` | The planner values each holding and suggests a minimum rate of 95% of its benchmark. The owner can edit that rate before signing it as an onchain floor. For the same cash goal, the planner ranks plans by the benchmark value of tokens sold minus the quoted net Test USD. The worker caches prices for 60 seconds. Planning pauses if any provider price is older than 120 seconds. |
| `/onchain/networks/solana/tokens/{mint}/pools` | The "Production pools" panel shows up to three mainnet pools per reference token in the order CoinGecko returns them. It lists reserves and 24-hour volume when available. |
| `/onchain/networks/solana/pools/{pool}/ohlcv/hour` | The same panel shows up to 24 hourly candles for the first pool in the list. |
| `/key` | The client checks remaining monthly credits. It reserves one credit before each price, pool or candle request and blocks further data requests when the checked allowance runs out. |

The worker parses prices as exact decimal strings and keeps each observation's provider timestamp and endpoint. Each devnet test token tracks one production token's USD price relative to its [launch price](config/benchmarks.json). See the [API client](packages/planner/src/data/coingecko.ts), [benchmark calculation](packages/planner/src/data/reference.ts), [freshness checks](packages/planner/src/data/provenance.ts) and [ranking formula](packages/planner/src/score.ts).

## How Solana is used

- **A custom program on devnet.** FolioCash uses Pinocchio for [`FcVxh9fYcPxBZGogMw5FBBnenWLThpjrsskZNc6BmLEF`](https://explorer.solana.com/address/FcVxh9fYcPxBZGogMw5FBBnenWLThpjrsskZNc6BmLEF?cluster=devnet). Its five [instructions](programs/foliocash/src/entrypoint.rs) are initialize registry, create, execute, cancel and recover.
- **One owner signature** creates a mandate at a program-derived address (PDA). It fixes the cash target, surplus limit, expiry, mode, per-token sale caps and minimum rates, recipient and planner. The same transaction moves up to three types of tokens into vaults the PDA owns.
- **Sales by cross-program invocation (CPI).** Only the designated planner can authorize `execute`. The program signs for the mandate PDA to swap through up to three registered Raydium CPMM pools. Proceeds go straight to the recipient's token account.
- **Limits enforced onchain.** The program checks the sequence number and slot deadline before swapping. It measures each vault debit and recipient credit to enforce the sale cap, minimum rate and surplus ceiling. It stops at the target. In Complete mode a shortfall reverts the whole transaction.
- **Owner exit without the service.** Only the owner can cancel or recover. After cancellation, completion or expiry, the owner can [recover unsold tokens](examples/cli/README.md#cancel-and-recover-independently) with the owner signer, trusted program address and a devnet RPC endpoint.
- **Versioned transactions** use an address lookup table so a three-token sale [fits in one transaction](artifacts/transaction-capacity.json).
- **Wallets** include Privy embedded wallets (email or Google), Phantom and Solflare.

## Screenshots

| Draft | Holdings | Approval |
| --- | --- | --- |
| ![Cash draft](artifacts/demo/draft-desktop.png) | ![Holdings](artifacts/demo/holdings-isolated.png) | ![Approval review](artifacts/demo/review-isolated.png) |

The holdings and approval captures come from an isolated browser test with simulated services and a test wallet.

## One approval, 100 Test USD received

In the [wallet demo](#try-the-wallet-demo), the owner funded three vaults with one signature. The planner sold 40 Test A, 40 Test B and 20.360116 Test C. The wallet reached its target 44 seconds after funding. The owner could recover the unused 19.639884 Test C. This sale used a local app and worker with real Solana devnet transactions.

**Both modes have executed on devnet.** The [deployment](docs/funding.md#measured-deployment-and-finalized-operator-transfer) and [market setup](artifacts/bootstrap-manifest.json) support three Raydium pools. [Four earlier sales and four expected rejections](docs/program-tests.md#finalized-devnet-execution) include an atomic three-source Complete and two rollbacks. The [independent CLI](docs/program-tests.md#separate-beneficiary-on-devnet) also paid a separate beneficiary. All eleven vaults in those earlier journeys closed.

In a [second run](#inspect-a-completed-run), the same wallet received **50 more Test USD** with one approval at funding. The three swaps settled together. The owner could take back 9.756283 unsold Test C.

[GitHub Actions](https://github.com/dadadave80/foliocash/actions/workflows/ci.yml) checks the application, isolated validator, Lean proofs and production images. Other wallet paths, a live sale with the browser closed, hosted operation and a recording remain open in [acceptance](docs/acceptance.md). See [current progress](docs/PROGRESS.md).

[Desktop draft](artifacts/demo/draft-desktop.png) · [Mobile draft](artifacts/demo/draft-mobile.png) · [Holdings in an isolated browser test](artifacts/demo/holdings-isolated.png) · [Approval in an isolated browser test](artifacts/demo/review-isolated.png)

The two signed-in previews use simulated services and a test wallet. They illustrate the review flow only.

**[Verify the 27 public actions](docs/program-tests.md#replay-the-public-transactions)** after installing dependencies. Set `SOLANA_RPC_URL` to `https://api.devnet.solana.com` for a credential-free check or supply a private HTTPS devnet endpoint with transaction history. Run `bun --no-env-file run evidence:devnet -- --read-only`. The verifier checks finalized signatures and balances and rereads the four terminal mandates. Allow about two minutes on the shared endpoint. No wallet, worker or local journal is needed. You can also [rebuild the program offline](docs/program-tests.md#compare-the-launch-binary) with the pinned toolchain.

## Try the draft

Use a full Git checkout with Bun 1.4.5 and Node 24.15.0. The [compatibility record](docs/toolchain-lock.md) also lists the Rust, Solana and Lean versions. Run commands from the repository root.

```sh
bun install --frozen-lockfile --ignore-scripts
export NEXT_PUBLIC_SOLANA_CLUSTER=devnet
export NEXT_PUBLIC_APP_URL=http://localhost:3000
export NEXT_TELEMETRY_DISABLED=1
bun run build
bun run start -- --hostname 127.0.0.1 --port 3000
```

Open [the local planner](http://localhost:3000/planner). Enter a cash target, choose a mode and check the expiry and surplus. Change the appearance or follow the evidence link. Use `bun run dev -- --hostname 127.0.0.1` during development. A missing deployment leaves authorization paused. If sign-in stalls, you can still save the draft and reload. On reconnect, the cash terms edited in that tab replace an older request. Sale limits remain tied to the wallet and market. A new draft starts with your own wallet as recipient.

## Try the wallet demo

The live walkthrough needs configured Privy sign-in and an active devnet worker. For a local session, keep the computer awake while the browser is closed. The [single-wallet demo](tools/demo/run.ts) has a lifetime allowance of one starter pack and three signed execution attempts. Each authorized window lasts at most an hour and accepts one funded mandate. Saving a draft leaves your wallet unchanged.

1. **Sign in** and select a wallet you control. Choose **Claim starter assets** if needed. The starter pack includes Test A, B and C and devnet SOL. It adds zero Test USD.
2. For a first run, try **100 Test USD**, **Complete only** and **15 minutes**. Set **Max sale** in each of the three holdings to **40**. This deposits 40 A, 40 B and 40 C. Set **Max surplus** in the cash request to **1**. This allows a final receipt of up to 101 Test USD. Check the minimum rates and recipient.
3. Choose **Compare plans** and **Review mandate**. Check the estimated sale, deposits, minimum rates, recipient, surplus and expiry. For this walkthrough, proceed only if the quote covers the target. If prices expire, choose **Refresh review** to keep the same limits and deadline. If the deadline passes, choose **Set a new deadline** and compare again. Neither action signs anything. Select **Approve and fund** once and check the transaction in your wallet.
4. Wait for **Funding confirmed**, then close the browser. The local demo waits at least 30 seconds after detecting the funded mandate before trying the sale. Prices can change and a sale is never guaranteed.
5. Return with the same wallet. Under **Mandates**, select **View receipts and vaults** on the paid request. **View sale receipts** takes you to the amounts sold and the net Test USD credited. Use **Verify receipt on devnet** to check a listed sale. **Wallet activity** shows your own funding transaction separately.
6. **Completed** means the recipient already received the proceeds. No claim or cancellation is needed. Under **Owner recovery**, you can return unsold tokens and close empty vaults. Each vault takes a separate owner signature. Recovery also works after cancellation or expiry.

If the worker stops, the planner page can still read finalized wallet balances from devnet. **Check sales directly on devnet** can reconstruct recent finalized sales. Your wallet balance may include other funds or reflect later spending. The mandate counts only its own sales.

### Test a second cash target

Use this example only during an authorized follow-up session. Sign in to the [local planner](http://localhost:3000/planner) with the same account and wallet that received the starter pack. Leave the first completed mandate in place. No second pack is needed.

| Field | Value |
| --- | --- |
| Max sale | 20 each of Test A, B and C |
| Minimum rates | Review each 95% suggestion before accepting it |
| Additional cash target | 50 Test USD |
| Mode and time limit | Complete only, 15 minutes |
| Max surplus | 0.5 Test USD |
| Cash recipient | My wallet |

Choose **Compare plans**. If the draft still asks for 100, change the **Additional cash target** to 50 and compare again. The previous 100 is already in your wallet. A new request for 100 asks FolioCash to raise another 100.

Look for a **50 Test USD full goal** quote, then choose **Review mandate**. Check all three 20-token deposits, the minimum rates, the recipient and the deadline. If the comparison shows a shortfall or asks you to wait, leave the request unsigned for this walkthrough.

Choose **Approve and fund** once. Wait for **Funding confirmed** before closing the browser. Reopen [Mandates](http://localhost:3000/portfolio) after a minute or two and select the **50 Test USD target**. If the sale completed, the receipt should show 50 to 50.5 Test USD. A wallet starting at 100 should then hold 150 to 150.5, assuming no other transfers. If the result is still pending, check the existing mandate before taking any further action.

The one-time follow-up requires a finalized first sale using one attempt. It retains the original fee history and permits at most two more attempts at 10,000 lamports each. Failed or expired signatures count toward that limit.

### Inspect a completed run

In the [wallet demo on 15 December](docs/PROGRESS.md#local-verification-on-15-december-2026), a Patient mandate reached 100 Test USD in one automatic sale, 44 seconds after funding. It used one 901-byte setup transaction with one owner signature. The three swaps credited 39.899505, 39.898009 and 20.202486 Test USD. The owner could recover the unused 19.639884 Test C separately. Patient permits a full fill when prices allow one.

In a second run, the owner asked for **50 more Test USD** in Complete only mode. The owner reported one wallet approval at funding. The three swaps settled together 43 seconds later. The wallet went from 100 to 150 Test USD, with no claim step. Browser closure before this sale was not demonstrated.

| Token | Approved limit | Sold | Unsold at completion | Net Test USD |
| --- | ---: | ---: | ---: | ---: |
| Test A | 20 | 20 | 0 | 19.949513 |
| Test B | 20 | 20 | 0 | 19.947809 |
| Test C | 20 | 10.243717 | 9.756283 | 10.102678 |

To inspect a completed sale, choose **Verify receipt on devnet**. **Recover** returns any unsold tokens to your wallet. **Close empty vault** returns the remaining account deposit. Neither action changes the sale receipt.

To rehearse without a live wallet, follow the [isolated validator setup](docs/program-tests.md#reproduce) and run `bun --no-env-file tools/browser-loopback.ts --wallet-demo`. Chromium signs through a test adapter, closes before the first attempt, reconnects, checks the exact recipient credit, stops the service and rechecks the sale before recovery. This test cannot establish a real wallet’s prompt count.

## How a mandate works

| Mode | What can commit |
| --- | --- |
| Patient | One or more qualifying sales may raise part of the target. A later failed attempt leaves previously received cash intact. |
| Complete | One transaction must cover the entire remaining target within the surplus limit. A shortfall rolls back every swap in that attempt. A failed transaction can cost a network fee. |

1. Sign in with email or Google for an embedded Solana wallet. To use an existing wallet, open FolioCash in a browser with Phantom or Solflare installed and select **Sign in → Continue with a wallet**. Returning users may need to reconnect a linked wallet. The optional starter grant supplies devnet SOL and three test holdings. It contributes zero to raised cash.
2. Compare proposals for the same cash requirement. Protect a source by setting its sale cap to zero. A completed search on healthy markets may find no qualifying sale. In either mode the owner can explicitly agree to wait with assets deposited until cancellation or expiry. Missing or stale inputs block approval.
3. By default, proceeds go to your operating wallet. To pay someone else, choose **Another wallet**, enter their Solana wallet address and confirm the full address on the separate approval screen. The recipient is fixed at funding. Only the owner can recover unsold assets. The planner can submit qualifying batches while the browser is closed. It cannot change the terms. A new policy requires a new mandate.
4. The Pinocchio program checks every declared account, executes directly against the registered Raydium CPMM pools and measures actual source debits and new credits to the fixed settlement account. It stops at target and enforces the approved ceiling. Prior cash, gifts and unrelated transfers never count.
5. Compare [receipts and remaining inventory](docs/integrator-guide.md). After cancellation, completion or expiry, recover actual remaining balances, including excess deposits. [Owner recovery](examples/cli/README.md#cancel-and-recover-independently) requires the owner signer, trusted program ID and working devnet RPC. Retain access to the original wallet.

**One authorization per mandate.** In [local Chromium tests](artifacts/browser-local.json), one signing call funded each mandate. A Patient setup paying a different recipient used 933 bytes. Complete paying the owner used 901 bytes. Both finalized sales while the browser was closed. The owner recovered the remaining assets while the worker was offline. These tests used disposable wallets and injected sign-in. The [signed capacity matrix](artifacts/transaction-capacity.json) also shows both v0 setups fit the 1,232-byte packet limit with three positive caps. Three-source execution needs a verified lookup table in the tested composition. On devnet, the CLI measured 899 bytes paying the owner and 931 paying another wallet. The three-leg Complete used 634 bytes with a frozen lookup table. These results do not establish Privy prompt counts.

## Where the numbers come from

[Data by CoinGecko API](https://www.coingecko.com/en/api). The Analyst integration reads production JUP, JTO and BONK prices, normalizes each against its fixed launch observation, and retains exact decimals and provider times. These references inform valuation, preapproval floor suggestions and candidate ranking. They cannot change signed floors. Current devnet reserves and fees determine estimated swap outputs. Only a successful transaction with verified effects establishes proceeds.

The [search and data guide](docs/data-semantics.md) explains equal-goal comparisons, baselines, truncation and the unattended receipt minimum. A bounded search gives no guarantee of best execution. [Pool capacity](docs/market-capacity.md) and starter grant budgets are separate limits.

## Configure in stages

Use [the template](.env.example) as a list of settings. Copy only what each process needs into an ignored root `.env.local` or a private service environment. Keep secrets out of the browser, Git, command arguments and recording. Rebuild the web app when public build settings change.

| Stage | Required work |
| --- | --- |
| Read-only access | Set `COINGECKO_PRO_API_KEY`, `SOLANA_RPC_URL`, `SOLANA_WS_URL`, `NEXT_PUBLIC_PRIVY_APP_ID`, optional `NEXT_PUBLIC_PRIVY_CLIENT_ID`, `NEXT_PUBLIC_SOLANA_CLUSTER`, `NEXT_PUBLIC_APP_URL` and `PRIVY_APP_SECRET`. For confirmed sponsor keys only, set the [Analyst access source](docs/data-semantics.md#analyst-access). Enable Google, email, Solana wallets and the exact app origin. Run `bun run data:check-live` and `bun run preflight`. [Check each result](docs/preflight.md). |
| Program and markets | Verify the [existing deployment and registry](docs/funding.md#verified-market-setup). Funding, upload and market setup have already finalized. The deployment and bootstrap audits check finalized history without signing. Fixture binaries and example configs are ineligible. |
| Worker and web | Verify the signed launch files and independent identity pins. Configure the [persistent Bun worker](docs/worker-runbook.md) with its private SQLite database, encrypted backups, private service authentication and separate planner, relayer and grant keys. Enabling the configured worker permits spending within its approved budgets. |
| Operations | [GitHub Actions and hosting](docs/deployment.md) require independent approvals, a tested persistent volume and an eligible recurring free allowance. Additional infrastructure spending is US$0. Public release and submission are separate decisions. |

## Verify locally

Use a full-history checkout without credentials. The proof source check needs the original Git commits and fails in a source archive or shallow clone. The following checks use the pinned Rust toolchain, cached or downloadable dependencies, and test-only inputs. The browser suite requires Chromium. On Linux install its OS dependencies as described in [CI](.github/workflows/ci.yml).

```sh
set -e
bun run typecheck
for suite in contracts core sdk data planner auth cli worker gates ops journeys
do
  bun run "test:$suite"
done
bun run build
bunx --no-install playwright install chromium
FOLIOCASH_TEST_PRODUCTION=1 bun run test:browser
bun run test:wallet-offline
bun run evidence:check -- --local
```

The wallet outage test builds a temporary copy of the app with the Privy SDK, a synthetic public app ID and unique markers for private settings. It checks for markers in browser outputs and tests drafting and recovery instructions with external browser requests blocked. The local evidence checker validates [indexed evidence](artifacts/evidence-index.json), source history, proof inputs and signed size measurements. The full `bun run evidence:check` exits nonzero while any release requirement is missing. See [how to reproduce validator tests safely](docs/program-tests.md#reproduce), [regenerate Lean proofs](docs/verification.md#reproduction) and [check the production containers](docs/deployment.md#verify-locally).

**Lean-checked properties of the translated Rust accounting core.** Charon and Aeneas translated the Rust crate called by the program. The [proof report](artifacts/proof-status.json) lists 64 checked statements including lemmas and examples. Its scope excludes account authentication, external programs, Solana runtime behavior and the deployed binary. The upgrade authority and signed deployment remain trust assumptions.

## Build another client

Read the [integrator guide](docs/integrator-guide.md), [SDK walkthrough](examples/sdk/README.md), [independent CLI](examples/cli/README.md) and [v1 protocol](docs/protocol-v1.md). The reusable code is in [contracts](packages/contracts/), [SDK](packages/sdk/), [planner](packages/planner/), [Rust core](crates/mandate-core/) and [onchain program](programs/foliocash/). The [Next app](apps/web/), [worker](apps/worker/) and [CLI](apps/cli/) consume those interfaces.

The [demo script](docs/demo-script.md) identifies the evidence required for a recording. The [release manifest](artifacts/release-manifest.json) carries the actual release state.

## Community

[Get help](docs/SUPPORT.md) · [Report a bug](https://github.com/dadadave80/foliocash/issues/new?template=bug_report.md) · [Request a feature](https://github.com/dadadave80/foliocash/issues/new?template=feature_request.md) · [Contribute](docs/CONTRIBUTING.md) · [Code of conduct](docs/CODE_OF_CONDUCT.md)

If you suspect a vulnerability, follow the [security policy](docs/SECURITY.md) and [report it privately](https://github.com/dadadave80/foliocash/security/advisories/new). Keep credentials and signed transaction bytes out of public issues and pull requests.
