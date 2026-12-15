# FolioCash implementation ledger

**Local implementation verified at the scopes below. All nine [release gates](acceptance.md) remain blocked.** No devnet transaction was signed or submitted. No hosting, paid infrastructure, publication or submission took place. All times are UTC.

## What unblocks the next check

1. Enable Google and Solana wallet authentication in Privy and allow exactly `http://localhost:3000` for the local app. Email is enabled. The sign-in dialog loaded without the optional client ID. See [provider checks](preflight.md).
2. Fund only the dedicated test reserve through the [free devnet faucet](https://faucet.solana.com/). Leave the other addresses empty. The [unsigned funding preview](funding.md) needs 1,570,334,600 lamports including retained rent. Check finalized balances again. Operator transfers, deployment and bootstrap each require separate approval.
3. After a signed launch, configure the [worker and backup settings](worker-runbook.md) using the [template](../.env.example). Verify service limits and [recurring free hosting](deployment.md). The additional spending limit is US$0.

## Task status

| Task | Owner | Status | Evidence | Blocker | Next action |
| --- | --- | --- | --- | --- | --- |
| T00 preflight | Lead + provider review | blocked | [Read-only checks](preflight.md) passed for Helius, browser transport, CPMM and CoinGecko access | Privy, funding, worker storage and hosting | Repeat opening checks after configuration |
| T01 contracts | Lead | verified | [Toolchain and DTOs](toolchain-lock.md), frozen install, build, 7 Bun and 3 Rust wire tests | None locally | Keep shared vectors aligned |
| T02 core | Core + SDK review | verified | Debug and release tests, Clippy, 20,000 arithmetic cases and 1,500 traces | Assumes one authenticated policy throughout | Recheck T13 on core changes |
| T03 extraction | Proof | verified | [Probe](../artifacts/extraction-probe.json) at 8ca7cc1 passed two theorems, axiom audit and kernel replay | None locally | Maintain translated route |
| T04 markets | Lead + operations review | in review | 10 dedicated identities, [unsigned release](funding.md), [local upload](../artifacts/deployment-local.json) and [21 finalized local setup transactions](../artifacts/bootstrap-local.json) | Empty reserve and separate approvals | Verify the reserve before requesting a transfer |
| T05 custody | Program + SDK review | in review | 22 Mollusk tests, [25 confirmed validator transactions](../artifacts/program-local.json), reproducible SBF build, Clippy and formatting | Deployed identities | Verify binary and registry readback |
| T06 execution | Program + SDK review | in review | [Eight probes](../artifacts/program-local.json), six gate tests, [34 signed layouts](../artifacts/transaction-capacity.json) and two size rejections | Live pools and lookup table | Run the guarded devnet cases |
| T07 SDK | SDK + independent review | in review | 33 tests, 806 assertions, [example builds](../examples/sdk/README.md), verified transaction bytes, fees and receipts | Live identities | Replay against signed deployment |
| T08 references | Data + independent review | in review | 14 tests, 214 assertions, [sponsor-confirmed coverage](preflight.md) | Launch observation | Record fixed mappings and repeat coverage |
| T09 planner | Data + SDK review | in review | 36 tests, 3,092 assertions, seven local CPMM legs matched, 14 waiting scenarios reviewed, [stress cases](market-capacity.md) | Live benchmarks and registered pools | Record mixed, protected, shortfall and small Patient cases |
| T10 worker | Lead + independent review | in review | 48 tests, 1,349 assertions, [three hard stops](../artifacts/worker-local.json), [unattended service](../artifacts/service-local.json), [four restore runs](../artifacts/restore-local.json) | Remote retention, quota, restart and history | Verify opening balances and off-volume recovery |
| T11 app | Web + workflow review | in review | 24 client tests, 23 Chromium journeys, Privy outage test, [recipient review](../artifacts/demo/review-isolated.png) and [closed-browser receipts](../artifacts/browser-local.json) | Real wallets and funded services | Count prompts and verify both sign-in paths |
| T12 CLI | SDK + CLI review | in review | 37 tests, [14 finalized local transactions](../artifacts/cli-local.json), stale rejection 6110, dropped response, donation return and owner exit | Funded independent roles | Verify on signed launch |
| T13 proofs | Proof + program review | verified | [64 Lean statements](../artifacts/proof-status.json) on translated Rust at 6f216a3, 52 input hashes checked | Scoped to core, hosted CI pending | Recheck on proof input changes |
| T14 operations | Operations + independent review | in review | [Production images](../artifacts/hosting-gate.json), worker replacement, [loopback object storage](../tools/operations/storage-loopback.test.ts) and eight local validator suites | Recurring Free usage, remote restore and hosted CI | Measure approved deployment before opening |
| T15 acceptance | Lead + evidence review | in review | [37 indexed files and 332 source inputs](../artifacts/evidence-index.json) at d435f1a, 320 Bun tests with 10,817 assertions plus isolated storage | [G0–G8](../artifacts/acceptance.json) and publication permission | Verify live journeys and release records |

## Local verification on 15 December 2026

At 04:02 the combined suite across 47 files, typecheck, Actionlint, ShellCheck, formatting and diff checks passed. The separate storage test passed 38 assertions. The isolated launcher test exercised failure handling for that test and each of eight validator suites. The evidence checker returned `local_verified` locally and exited 1 in full release mode. The recurring budget check exited 1 with `MISSING_OR_INVALID_MEASUREMENT`.

The scan of 370 candidate files flagged no matches for 17 restricted values. The configured production build exposed the expected public app ID and no matching private values or test-only bindings in 236 static assets and 81 route outputs. At 04:12 a clean checkout at 4ecf079 passed the frozen offline install, typecheck, 320 Bun tests with 10,817 assertions, 12 Rust core and wire tests, the separate 38-assertion storage test, local evidence verification, the production build and all 237 relative links. The checkout had no operator settings or tracked changes. Chromium at 8187c4a passed four public and 19 isolated journeys plus the provider outage case. The app, worker and contracts were unchanged between these revisions. No marker from 54 synthetic private settings appeared in 236 assets or 74 prerendered payloads.

### Browser and worker

At 04:11 the clean checkout completed a second `bun --no-env-file run test:browser:validator -- --soak` on separate disposable ledgers. Both the short run and this extended run waited for setup finality, reproduced the payouts below and recovered every vault with the worker stopped. At the ten-minute mark the extended test reported seven stale reads, 62 observed heartbeats and zero signing positions used. The replay left the earlier transcript intact. The temporary verification checkout and private validator build were removed after the runs.

The [03:52 browser transcript](../artifacts/browser-local.json) used independent local ledgers, injected identities, test signers and synthetic reference prices. Each setup needed one test signing call. A different recipient required full-address confirmation. Patient credited that recipient 99.748010 Test USD while the owner’s existing cash stayed unchanged. Complete credited the owner 700.000000 in three atomic legs. Both finalized before Chromium reopened. The browser verified each receipt and the owner recovered all unsold holdings with the worker stopped.

Chromium stayed closed for 816.493 seconds in Patient and 24.134 seconds in Complete. During [605.168 seconds of stale prices](program-tests.md#browser-closure-and-owner-recovery), the scheduler made seven stale reads. The test observed 64 distinct heartbeats, zero signing positions and unchanged mandate state. Polling created the Patient attempt 196.102 seconds after restoration without a client request or WebSocket.

The approved relayer limit is 500 distinct signed executions, up to 10,000 lamports each and 5,000,000 total. Failed and expired signatures count. Identical retransmissions keep the same position. The 50 starter claims have a separate budget. Expiry before signing at position 500 left 499 signed identities. A fresh signature used the last position, and restart blocked a 501st. An interruption that leaves signing uncertain conservatively occupies the position. Only the worker that observed a definite unsigned expiry can reuse its marker after verified readback.

Two finalized local fills used positions 1 and 2. Each debited 10,000 lamports. The starter used no execution position. Both modes retransmitted identical bytes after a lost reply with no duplicate signature or attributed receipt. Two stale restores remained held. Review also reproduced rejection of competing markers, damaged schema, a read-only journal and fees or budgets one lamport above their ceilings.

### Reproduction limits

The eight validator suites passed sequentially from 03:33 to 03:41 in a clean checkout at 97cd1c0. A private [Agave 4.5.0 build](program-tests.md#reproduce) restricted all four TCP and sixteen UDP listeners to loopback in two probes. The Linux validator could not start under local Docker. The separate production image tests passed. Web and worker peaked at 100,261,888 and 73,019,392 bytes. The journal, schema and marker survived replacement. Test containers, network and volume were removed, then Docker Desktop stopped.

The isolated storage test uses an in-memory HTTP server and Bun’s native S3 client. It checked a conditional write collision, a 501-object listing, missing and truncated histories, encrypted readback and corruption rejection. A restored unresolved grant kept its identity and original bytes, with a single pending job and a reconciliation hold. No real remote storage was tested.

Re-extraction from the Rust crate used by the program, Lean 4.36.0 with warnings treated as errors, axiom audit and single-thread kernel replay passed. The [proof scope](verification.md) excludes raw account authentication, external programs, runtime and compiled binary. The web verifier suppresses the label on a correspondence, assumption or exclusion mismatch.

## Read-only integration and unsigned estimates

- At 03:18, Helius returned filtered results at slot 533204413 and acknowledged subscriptions at 533204422. Both configured worker transports used Helius. The browser separately made six successful public devnet reads. A duplicate subscription ID bug was fixed. At 03:49, `bun tools/probe-worker.ts --read-only` verified distinct acknowledgments of 1, 11, 11 and 1, a 7.389-second reconnect and all four sockets closing. No push from a deployed mandate was verified.
- The sponsor-issued Analyst key reported the plan as `Other`, with 500,000 monthly credits and 500 requests per minute. JUP, JTO and BONK prices were 17, 7 and 7 seconds old at 03:18. The earlier research check returned three pools and 24 hourly candles per asset. The configured Privy dialog preserved a 317.001 draft. No login or live wallet approval was tested.
- At 03:51, the funding preview at finalized slot 533212645 exited 1. All six balances were zero and the deployment addresses unused. The proposed transfer digest matched slot 533208555. The unsigned bootstrap estimate at slot 533208564 matched 1,213,492,350 lamports in combined setup debits. The 67,024-byte release upload estimate was 72 messages and 370,000 lamports in fees. At 04:06 the binary digest, three previews and ten public identity pins agreed. All ten key files passed path, ownership and mode checks without reading their contents. Two separate local rehearsals each finalized one transfer and 72 uploads. The recorded local net deployment debit was 469,202,560 lamports using fixture rent.
- Owner and alternate-recipient setups measured 899 and 931 bytes in legacy and 901 and 933 bytes in v0 locally. A full three-leg v0 execution measured 1,251 bytes without a lookup table and 634 bytes with one and the shared AMM configuration. Real wallet prompt counts and live transaction sizes remain open.

## Starting state

On 14 December 2026 at 20:42, the workspace contained the handoff without Git metadata, application source or the listed environment template. The comparison with the 38-entry handoff manifest matched 36 SHA-256 digests, including the instructions and original plan. T01 updated `docs/protocol-v1.md` and supplied the absent `.env.example`. Without operator settings the initial preflight recorded nine blocked checks and three manual reviews. The initial credential-free build served the draft, portfolio and evidence pages. The status, config and portfolio APIs returned 503 while unconfigured. Earlier local results and individual checkpoints remain in Git history.
