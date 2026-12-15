# FolioCash implementation ledger

**Four devnet mandates reached a terminal state and all eleven funded vaults closed.** Both modes produced receipts, four enforcement probes reverted as expected, and an independent client paid a separate beneficiary. The worker remains stopped and its budget unused. The Railway Free project has empty services and storage. No grants, app upload, paid infrastructure, publication or submission. All nine [package gates](acceptance.md) remain open for release verification. All times are UTC.

## What unblocks the next check

1. Preserve the completed [funding, deployment and market journals](funding.md). Do not repeat these operations.
2. Preserve the [independent payer history](funding.md#independent-cli-fee-payer). The full 100,000-lamport fee allocation is spent. Recheck [the signed transactions](program-tests.md#finalized-devnet-execution) with read-only commands.
3. Preserve the unused [worker journal and encrypted backup](worker-runbook.md). Verify the [empty Railway target](deployment.md) with the scoped CLI and check bucket access read-only. A live handoff, uploads, grants and worker startup need separate approval. Additional spending remains US$0.

## Task status

| Task | Owner | Status | Evidence | Blocker | Next action |
| --- | --- | --- | --- | --- | --- |
| T00 preflight | Lead + provider review | blocked | [Nine automated checks](preflight.md) passed at 10:05 including launch, opening balances, marker, unused journal and signer bindings | Three manual checks | Verify provider allowances, host and deployment costs |
| T01 contracts | Lead | verified | [Toolchain and DTOs](toolchain-lock.md), frozen install, build, 7 Bun and 3 Rust wire tests | None locally | Keep shared vectors aligned |
| T02 core | Core + SDK review | verified | Debug and release tests, Clippy, 20,000 arithmetic cases and 1,500 traces | Assumes one authenticated policy throughout | Recheck T13 on core changes |
| T03 extraction | Proof | verified | [Probe](../artifacts/extraction-probe.json) at 8ca7cc1 passed two theorems, axiom audit and kernel replay | None locally | Maintain translated route |
| T04 markets | Lead + operations review | verified | [72 deployment receipts](funding.md), [21 devnet setup receipts](../artifacts/bootstrap-manifest.json), registry at 533268736, independent history and balance checks | No blocker for setup | Preserve the signed launch and journals |
| T05 custody | Program + SDK review | verified | 22 Mollusk cases, [25 validator transactions](../artifacts/program-local.json), [four finalized setups, two cancellations and eleven vault closures](program-tests.md#finalized-devnet-execution) | None for the observed custody paths | Retain account digests and terminal records |
| T06 execution | Program + SDK review | verified | [Eight finalized probes](../artifacts/devnet/execution.json), [34 measured layouts](../artifacts/transaction-capacity.json), 634-byte atomic Complete, rollback after one and two swaps and a distinct payout owner | Capacity scoped to the tested compositions | Reread at release without resending |
| T07 SDK | SDK + independent review | verified | 42 tests with 945 assertions, [example builds](../examples/sdk/README.md), five live receipts matched signed messages and token effects | No SDK blocker | Recheck both clients on interface changes |
| T08 references | Data + independent review | verified | 14 tests, 214 assertions, [sponsor coverage](preflight.md), [fixed production mappings](../config/benchmarks.json) and a subsequent live read | Freshness required at each use | Retain the launch factors and recheck quota |
| T09 planner | Data + SDK review | verified | 39 planner tests, [four devnet cases](../artifacts/devnet/planner.json), all seven historical net credits matched, four rejected attempts credited zero, [33 comparison tests](../tools/tests/observed-fills.test.ts) | Wallet-time freshness remains part of G5 | Repeat quote versus receipt checks on both app journeys |
| T10 worker | Lead + independent review | in review | 68 tests including [discovery and outage checks](worker-runbook.md#discovery-and-provider-usage) and 19 restore audit cases, [three hard stops](../artifacts/worker-local.json), [unattended service](../artifacts/service-local.json), [four restore runs](../artifacts/restore-local.json) | Remote retention and live restart | Preserve the verified unused journal and test off-volume recovery |
| T11 app | Web + workflow review | in review | [Three unsigned devnet setups](../artifacts/devnet/setup.json), 31 client tests, 23 Chromium journeys, three production outage and chooser checks, [recipient review](../artifacts/demo/review-isolated.png) and [closed-browser receipts](../artifacts/browser-local.json) | Real wallets and a running service | Count prompts and verify both sign-in paths |
| T12 CLI | SDK + CLI review | verified | [Six finalized actions](program-tests.md#separate-beneficiary-on-devnet), independent planner and payout, fresh stale-sequence rejection, both vaults closed, [interruption tests](../artifacts/cli-local.json) | No remaining execution fee allowance | Use the read-only verifier |
| T13 proofs | Proof + program review | verified | [64 Lean statements](../artifacts/proof-status.json) on translated Rust at 6f216a3, 52 input hashes checked | Scoped to core, hosted CI pending | Recheck on proof input changes |
| T14 operations | Operations + independent review | in review | [Local containers and provider inventory](../artifacts/hosting-gate.json), three fresh restart and restore rehearsals, [loopback storage](../tools/operations/storage-loopback.test.ts) and private Free resources | No provider runtime measurement, remote recovery or hosted CI | Verify empty bucket and review the unused journal handoff |
| T15 acceptance | Lead + evidence review | in review | [48 indexed files and 392 source inputs](../artifacts/evidence-index.json) at c2c2e18, 599 Bun tests with 15,978 assertions plus five isolated storage tests | [G0–G8](../artifacts/acceptance.json) and publication permission | Verify real wallet journeys and release records |

## Local verification on 15 December 2026

At 11:23 the package check validated 48 files and 392 source inputs at c2c2e18. Release verification remained blocked at G0–G8. The first attempt caught a stripped executable hash at the historical comparison boundary. The fix passes the full original record into the comparison. TypeScript and 60 focused tests with 995 assertions passed on the fix. Before it, 599 main tests passed in 67 files with 15,978 assertions. The five independent loopback tests used 288 assertions. No Git remote is configured. No hosted CI ran.

At 11:20 the [container test](../artifacts/hosting-gate.json) passed against both newly built production images. A worker without a mount refused installation. The package omitted local staging and retirement tools. Web and worker health, denied private access, paused readiness, the public draft and persistence through replacement all passed. Peak startup RAM was 98,897,920 bytes for web and 76,140,544 for worker. All temporary services and test volumes were removed. Docker Desktop was stopped again. The budget checker returned `MISSING_OR_INVALID_MEASUREMENT`. Actionlint 1.7.12 and ShellCheck 0.12.0 passed. No representative provider sample exists.

At 11:11 a second readback using the revised custody verifier confirmed the same 21 finalized transactions. The independent demo reread all six actions and 2,992,488 minor units at the separate beneficiary. Storage review identified ephemeral and shadow mounts, database replacement during network reads and a crash between creating and removing a hard link. The installer now checks the host, mount, inode, content, hold and sidecars. The [runbook](worker-runbook.md#retired-source-and-held-destination) covers interrupted publication. Independent review rechecked the changes. There has been no transfer of the actual journal.

At 10:45 source 0e6bbb9 passed TypeScript, scoped formatting, 529 local tests in 61 files and the separate encrypted storage suite (3 tests, 94 assertions). The [standalone verifier](../tools/verify-cli-journey.ts) reread the six actual devnet transactions with the launch fee and rent schedule. Independent review prompted checks for token rows lacking lamports, missing donations, fee and rent shifts and ambiguous storage errors. The local index validated 47 records and 375 inputs. The release command returned blocked for all nine gates. The candidate scan found zero matches to restricted settings and zero broken links.

At 10:22 source c88c9ac passed type checking, scoped formatting and 514 tests in 60 files with 14,462 assertions. The local evidence check passed with 45 records and 373 source files. The release check remained blocked at G0–G8. The [fresh validator runs](../artifacts/program-local.json) verified 22 Mollusk cases, 25 transactions, eight synthetic and eight copied-market probes. A stale journal failed before a signer read, including when the apparent balance hid the omitted fee. Independent review found that funding needed full receipt verification and three negative sends needed pacing. The runner now authenticates the entire funding message and effects, the planner approval and the matching slot. It protects rent and two separate CLI fees, checks remaining slots before signing and rechecks time before dispatch.

At 10:12 a new clone of e765616 with full Git history passed the offline frozen install (476 packages), TypeScript, 506 tests with 14,330 assertions, production build and 23 Chromium tests in 28.1 seconds. The clone had no operator environment or connected accounts.

At 10:09 the [evidence inventory](../artifacts/evidence-index.json) passed local checks for 45 files and 371 source inputs at 9409f0b. The full check exited 1 and reported all nine release gates blocked. A scan of 413 candidate files found none of the 22 restricted settings. All 306 local Markdown links resolved.

At 09:59 TypeScript, scoped formatting and 506 Bun tests across 59 files passed with 14,330 assertions. Independent review checked the CLI readiness guard, fee reserves and owner exits. The demo checks partial feasibility before funding and again before signing a sale. A definitive failure permits owner exit under the demo budget and leaves the demo incomplete. An uncertain outcome pauses for reconciliation.

From 09:55 to 09:58 the isolated [program and CLI tests](program-tests.md) passed with 22 Mollusk cases, 25 validator transactions, eight synthetic and eight copied-market probes, then a separate small Patient sale. The normal 14-transaction run included a dropped response and stale rejection. In the interrupted run the planner, payer and pricing settings were removed after funding. Four owner transactions canceled and recovered the mandate without any sale. The owner received all 3 Test A and 3 Test B back.

At 09:52 both flows in the [extended browser test](../artifacts/browser-local.json) passed on new ledgers. Chromium was closed for 816.137 and 53.433 seconds. During the 605.576-second synthetic price outage the scheduler observed seven stale prices, 68 distinct heartbeats, no signing positions and unchanged mandate state. A scheduled check created the Patient attempt 194.925 seconds after restoration. Finalized credits were 99.748010 and 700 Test USD. Both owners recovered all vaults with the worker stopped.

At 09:39 a clean full-history clone of 8a06dc8 installed 476 packages offline. TypeScript, 468 tests in 57 files with 13,976 assertions, the production build and all 23 Chromium tests passed. A preceding archive without Git history failed the proof provenance test. That test requires the original source commits. The local evidence check passed for 45 files and 366 source inputs. The release check exited 1 with G0 through G8 open.

At 09:37 the [production image test](../artifacts/hosting-gate.json) verified both services, private authentication, paused readiness and the signing marker after container replacement. Startup and probes peaked at 106,627,072 bytes for web and 68,300,800 for the worker. No containers remained running and Docker Desktop returned to its previous stopped state. Hosted usage remains unmeasured.

At 09:36 the isolated short browser run had finalized both the Patient and Complete payments after browser closure. Vault recovery succeeded in both cases with the worker stopped. The worker, service and four encrypted restore cases also passed on disposable validators.

At 09:31 the focused SDK, worker and planner suites passed 145 tests with 6,605 assertions and TypeScript passed. Independent review exercised older-slot funding, overlapping direct reads, partial subscription acknowledgments, a lagging HTTP endpoint, reconnect, paused maintenance and stale grouped snapshots. Two simulated active hours each made 240 scheduled reads. Full discovery ran 15 times with an acknowledged socket and 60 times without it. Per the two-minute decision rule, I used a one-minute outage interval for finding new mandates and retained the 15-second active cadence. These [usage estimates](worker-runbook.md#discovery-and-provider-usage) do not establish actual provider headroom.

At 09:15 the owner confirmed the deliberate wallet choice for returning users. The existing opt-in connection behavior is retained.

At 09:08 the local verification of source 39c50f7 passed for 45 evidence files and 363 source inputs. The full release check exited 1 with G0 through G8 blocked. The combined suite passed 450 tests across 55 files with 12,900 assertions. After linking the local replay to G2, all 32 focused evidence tests passed. TypeScript, scoped formatting, 286 local links and whitespace passed. No configured secret matched across 405 candidate files.

At 09:07 the baseline and both journal runs exited successfully on three new ledgers. The [baseline transcript](../artifacts/program-local.json) covers 22 Mollusk tests, 25 validator operations, eight journal cases and 53 source hashes. The [isolated launch replay](../artifacts/launch-rehearsal-local.json) matched all eight small cases using the reviewed binary. The four successes credited 16.032922 Test USD before the separate CLI exercise. Thirteen owner operations cost 31,231,880 local lamports gross and returned 18,353,520 from vault closures. The separate payer covered eight attempts and two CLI operations and retained its local rent. Live costs and funded mandate results remain unverified.

Independent review reproduced the gross, net, cash and recovered source amounts and found two omissions in the evidence checks. Exact lookup order and cross-transaction chronology now have regression coverage. The 23 copy and replay tests passed with 126 assertions.

At 08:55 the [extended local browser check](program-tests.md) passed in both modes. During 605.574 seconds of stale prices, seven reads and 62 observed heartbeats produced zero reservations. Scheduled polling resumed without Chromium, credited 99.748010 Test USD in Patient and a separate Complete run credited 700.000000. All six vaults were recovered after stopping the private service. Both identities and prices were supplied by the test.

At 08:51 local evidence validation passed for a400ef0 with 44 indexed files and 357 source inputs. The full release command correctly exited 1 with G0 through G8 open. An isolated source export with no local configuration installed 476 packages from the frozen offline cache. TypeScript, the production Next.js build and all 23 Chromium journeys passed. Lifecycle scripts were disabled. This export test did not check history-dependent proof provenance.

At 08:47 the full Bun suite passed 427 tests across 53 files with 12,774 assertions. TypeScript, scoped Prettier and diff checks passed. The candidate scan found no matches across 398 files and 20 protected settings. All 280 local Markdown references resolved. Six earlier CLI funding fixtures had described a landing five slots newer than the reporting bank. The fixtures now return coherent slots for actual successes and explicit malformed responses that must remain unresolved.

At 08:45 with the configured public Privy app, Chromium showed email and Google and offered both Phantom and Solflare after two keyless test adapters announced themselves. No adapter method ran before wallet selection. The default disables automatic external connection, so returning users may need to reconnect. All three isolated production settings, service outage and wallet chooser checks passed. The test scanned 236 assets and 74 prerendered payloads for 54 synthetic private settings. No personal login, external wallet connection, embedded wallet creation or real wallet prompt was tested.

From 08:34 to 08:39 the isolated CLI, worker, restore, service and Chromium suites passed. They included 14 CLI finalizations, two closed-browser flows and four encrypted restore cases. Independent replay reproduced and then confirmed fixes for foreign token rows, substituted lookup entries and incomplete or undercharged grant records. These observations used fresh temporary ledgers and do not advance live execution gates.

At 08:34 the SDK, CLI, worker and restore suites passed 154 tests with 3,237 assertions. TypeScript passed. Regression tests first reproduced false acceptance of an unrelated token account, a substituted lookup address, truncated balance lists and an undercharged claim. Verification now binds failure metadata to the signed accounts, requires a fee-only rollback and checks grant costs, deposits and replay protections before a restored journal can leave quarantine. A pre-signing fee quote lacks an independent journal witness until the signature is reserved. This was isolated testing without a live worker.

At 08:31 `bun run devnet:price-probes` projected 16.032922 Test USD at confirmed pool slot 533282767. The [small examples](program-tests.md#read-only-sizing) use targets of 10, 10 and 4 with fixed 19/20 floors and 1% surplus. These are implementation defaults for sizing only. Three offline tests checked 39 assertions, including rollback, a skipped leg and rejection on changed prices. No signature, submission, approval or new cash resulted.

At 08:16 the production build with the signed public configuration passed the offline browser checks at 390 and 1,440 pixels. The Complete draft survived reload, recovery remained accessible with the worker offline and the downloaded launch configuration matched the verified source. External requests were blocked. Through 08:21 four disposable validator suites exercised owner recovery with the service stopped, both execution modes and encrypted restore. Privy login and wallet prompts remain unverified.

At 08:13 the local evidence check verified 44 files and 353 source inputs at 8d724b9. The complete release check exited 1 with all nine gates blocked. After adding per-account rent checks, all seven export tests passed with 108 assertions. A repeat scan covered 394 files, 20 restricted values and 278 relative links, with no matches or broken links.

At 08:09 the combined run passed 392 tests across 52 files with 11,977 assertions. TypeScript, scoped formatting and diff checks passed. The scan found no matches for 20 restricted settings in 394 candidate files. All 271 relative links in 17 tracked Markdown files resolved.

At 08:04–08:08 the [program](../artifacts/program-local.json), [deployment](../artifacts/deployment-local.json) and [CLI](../artifacts/cli-local.json) transcripts were refreshed on isolated disposable validators. The 22 Mollusk cases, 25 program transactions and eight enforcement probes passed. The combined run refused a stale SQLite snapshot after a fee-only rejection, recovered nine vaults, paid a different CLI beneficiary and rechecked all eight probes without signers. The deployment rerun verified a dropped write, its one replacement and 72 finalized receipts. The CLI reconciled all 14 signatures. All these signatures were local.

Independent review identified the need to bind all fee and deposit effects, preserve legacy unsent expiry without allowing replay and put signing markers outside individual worktrees. The CLI, SDK and gate tests cover those corrections. [CLI funding](funding.md#independent-cli-fee-payer) is a proposal with no live debit. The worker journal and separate CLI identities still need permission.

At 07:35 the suite passed 344 tests across 50 files with 11,507 assertions. TypeScript, formatting and diff checks passed. At 07:41 local verification passed at b553d7c. The full release check exited 1 with all nine gates blocked. No matches for 20 restricted settings were found across 386 candidate files.

The combined suite, typecheck, formatting and diff checks passed again with the signed files present. The independent deployment rehearsal used a disposable ledger with the revised expiry checks and sampled only loopback sockets. It passed the interrupted transfer and upload checks, a proven expired write, recovery and all 72 receipt checks with a fixture debit of 469,202,560 lamports.

At 07:13 the evidence checker verified the local package at 1227d5e and the full release check exited 1 with G0 through G8 blocked. The scan of 373 candidate files matched none of 20 restricted settings. All 247 local links in 17 tracked Markdown files resolved.

At 07:01 and 07:07 the combined suite passed 334 tests across 48 files with 11,230 assertions. The separate storage test could not bind a listener inside the sandbox. Its loopback run passed all 38 assertions with synthetic settings. At 07:03 TypeScript passed for both revised validator suites. The temporary Agave build for these reruns used the [same loopback restrictions](program-tests.md#reproduce) and SHA-256 `9989750b06ec4bc077c099cc248b380c4d0115116588407b1290efcd165a231a`. Each validator's socket sample showed four TCP listeners and 18 UDP sockets, all on 127.0.0.1. The original tracked transcripts retain their own validator digest.

At 07:04 the deployment rehearsal discarded a signed write before the local validator saw it, waited past finalized expiry, checked refusal on ordinary resume and verified the bounded replacement using two clients to one disposable ledger. The audit authenticated 72 finalized messages, 67,024 fixture bytes, buffer closure, authority and a 469,202,560-lamport fixture debit. At 07:05 the bootstrap rehearsal reconciled a lost mint reply, retried identical supply bytes after a dropped packet, verified 21 finalized transactions and reconstructed a 2,428,106,760-lamport debit under local rent. It also checked revoked authorities, capacity and a subsequent burn. These are local measurements.

At 04:02 the combined suite across 47 files, typecheck, Actionlint, ShellCheck, formatting and diff checks passed. The separate storage test passed 38 assertions. The isolated launcher test exercised failure handling for that test and each of eight validator suites. The evidence checker returned `local_verified` locally and exited 1 in full release mode. The recurring budget check exited 1 with `MISSING_OR_INVALID_MEASUREMENT`.

The scan of 370 candidate files flagged no matches for 17 restricted values. The configured production build exposed the expected public app ID and no matching private values or test-only bindings in 236 static assets and 81 route outputs. At 04:12 a clean checkout at 4ecf079 passed the frozen offline install, typecheck, 320 Bun tests with 10,817 assertions, 12 Rust core and wire tests, the separate 38-assertion storage test, local evidence verification, the production build and all 237 relative links. The checkout had no operator settings or tracked changes. Chromium at 8187c4a passed four public and 19 isolated journeys plus the provider outage case. The app, worker and contracts were unchanged between these revisions. No marker from 54 synthetic private settings appeared in 236 assets or 74 prerendered payloads.

### Browser and worker

At 04:11 the clean checkout completed a second `bun --no-env-file run test:browser:validator -- --soak` on separate disposable ledgers. Both the short run and this extended run waited for setup finality, reproduced the payouts below and recovered every vault with the worker stopped. At the ten-minute mark the extended test reported seven stale reads, 62 observed heartbeats and zero signing positions used. The replay left the earlier transcript intact. The temporary verification checkout and private validator build were removed after the runs.

The 03:52 browser run used independent local ledgers, injected identities, test signers and synthetic reference prices. Each setup needed one test signing call. A different recipient required full-address confirmation. Patient credited that recipient 99.748010 Test USD while the owner’s existing cash stayed unchanged. Complete credited the owner 700.000000 in three atomic legs. Both finalized before Chromium reopened. The browser verified each receipt and the owner recovered all unsold holdings with the worker stopped.

Chromium stayed closed for 816.493 seconds in Patient and 24.134 seconds in Complete. During 605.168 seconds of stale prices in that run, the scheduler made seven stale reads. The test observed 64 distinct heartbeats, zero signing positions and unchanged mandate state. Polling created the Patient attempt 196.102 seconds after restoration without a client request or WebSocket.

The approved relayer limit is 500 distinct signed executions, up to 10,000 lamports each and 5,000,000 total. Failed and expired signatures count. Identical retransmissions keep the same position. The 50 starter claims have a separate budget. Expiry before signing at position 500 left 499 signed identities. A fresh signature used the last position, and restart blocked a 501st. An interruption that leaves signing uncertain conservatively occupies the position. Only the worker that observed a definite unsigned expiry can reuse its marker after verified readback.

Two finalized local fills used positions 1 and 2. Each debited 10,000 lamports. The starter used no execution position. Both modes retransmitted identical bytes after a lost reply with no duplicate signature or attributed receipt. Two stale restores remained held. Review also reproduced rejection of competing markers, damaged schema, a read-only journal and fees or budgets one lamport above their ceilings.

### Reproduction limits

The eight validator suites passed sequentially from 03:33 to 03:41 in a clean checkout at 97cd1c0. A private [Agave 4.5.0 build](program-tests.md#reproduce) restricted all four TCP and sixteen UDP listeners to loopback in two probes. The Linux validator could not start under local Docker. The separate production image tests passed. Web and worker peaked at 100,261,888 and 73,019,392 bytes. The journal, schema and marker survived replacement. Test containers, network and volume were removed, then Docker Desktop stopped.

The isolated storage test uses an in-memory HTTP server and Bun’s native S3 client. It checked a conditional write collision, a 501-object listing, missing and truncated histories, encrypted readback and corruption rejection. A restored unresolved grant kept its identity and original bytes, with a single pending job and a reconciliation hold. No real remote storage was tested.

Re-extraction from the Rust crate used by the program, Lean 4.36.0 with warnings treated as errors, axiom audit and single-thread kernel replay passed. The [proof scope](verification.md) excludes raw account authentication, external programs, runtime and compiled binary. The web verifier suppresses the label on a correspondence, assumption or exclusion mismatch.

## Devnet and provider evidence

### 15 December 2026 at 11:09 UTC

`bun --env-file=.env.local tools/verify-owner-exits.ts` reread all 21 finalized devnet transactions for the three [execution probes and owner exits](program-tests.md#finalized-devnet-execution). Thirteen owner messages cost 11,595,850 lamports gross and recovered 6,790,275 in rent. The independent payer spent 80,000 on eight executions. Offline replay matched the signed launch to all seven realized leg outputs. Projected, received and final cash were each 16,032,922 minor units. No new authorizations, signatures or submissions.

The Railway CLI 5.81.1 archive matched its published SHA-256. The empty-service preview and production replacement checks share region, command and duplicate key validation. Review found that an in-flight old deployment, duplicate JSON fields and conflicting project endpoint summaries could be accepted. The revised release requires consistent running deployments before either replacement. All 50 checks across the two Railway suites and the historical comparison passed with 610 assertions. TypeScript passed.

### 15 December 2026 at 11:05 UTC

Railway reported a single Free workspace, no existing projects, no paid plan and US$0 billed. Following explicit resource-only approval, the private FolioCash project was created with PR deploys off. The first response showed that changes were still applying. A second inventory confirmed two empty services with one replica configured each, one live 500 MB worker volume at `/data`, and a live private bucket. No code or variables were uploaded. A separate read found no pending changes, active deployments, HTTP domains or TCP proxies for either service. The US$0 bill is for idle infrastructure. Recurring allowance, ongoing activity, storage operations, outbound access, measured costs and recovery still need checks. The owner-only local profile is ignored by Git.

At 10:58–11:01 the isolated S3 suite passed 4 tests and 109 assertions. The conditional marker creation recovered from a simulated lost acknowledgement. The three validator rehearsals for worker restart, held archive recovery and service finality all exited successfully. Stale grant and relayer backups stayed held. One simulated sign-in led to an actual local validator grant and both modes reached finality. The real devnet journal remained unused.

### 15 December 2026 from 10:35 UTC

The independent [CLI journey](program-tests.md#separate-beneficiary-on-devnet) under intent digest `b17b1a0d2c95e0365cfa04b88f05f13aad5176281b3ccc89ed40a2a1932b5d9b` finalized at slots 533313999–533314116. One 931-byte owner setup funded A and B. The [sale](https://explorer.solana.com/tx/3qg7Vdf61tJH8izLyhrXinYEJcMuznVwfKQCuczQTuh8DFYnVxwc3JNnw6dtbayWL6bY3pmbYpXBgD3VyeQGMMen?cluster=devnet) paid a different wallet 2.992488 Test USD for 3 A. Error 6110 stopped a fresh replay. Owner cancellation and two returns recovered the full remaining 3 B. Public devnet matched the six journal transactions byte for byte, both final wallet balances and zero surviving vaults at slots 533314443–444. Gross spending was 3,632,125 of 5,900,550 lamports. The worker and its budgets were unused. At 10:41 the standalone no-send verifier reproduced the receipt, rejection, exact costs and refunds.

### 15 December 2026 from 10:26 UTC

[Eight probes](program-tests.md#finalized-devnet-execution) finalized at slots 533311655–533311878. Four successes credited 16.032922 new Test USD. All four expected failures charged fees only. The independent payer spent exactly 80,000 lamports. Public devnet matched all signatures at slot 533312009. One cancellation and nine returns closed the original vaults through slot 533312526, returning 1.175 A, 2.7 B and 2.15 C plus 6,790,275 lamports of rent. The owner spent 11,595,850 of 19,905,075 gross. Read-only audits at slots 533312578 and 533314197 reproduced the eight outcomes after recovery, including after the separate CLI journey.

### 15 December 2026 from 10:24 UTC

The three owner setups under digest `29db53ac42bf006dc0951b83a26c92cc868a45af3a5efee131fc5cd23e5bd3a8` finalized on devnet. Each measured 899 bytes with one owner signature and a 5,000-lamport fee. Both endpoints verified the signed message, token movements and zero initial receipts. The owner spent 11,545,850 lamports in total. The approved gross limit of 19,905,075 includes up to three cancellations and nine recoveries. The independent eight-case approval `5fbe48c81469ba658bd4da2c8e47d326cdeec6a952a5cf20406da3fd686fbaa5` permits no more than 80,000 lamports in fees. Each signature requires a verified finalized result.

| Setup | Finalized slot | Caps A / B / C | Cost including fee in lamports |
| --- | ---: | --- | ---: |
| [Patient 10](https://explorer.solana.com/tx/FEUe9xuk7Mr5EACMQ4VCWhLGsEsdoSPN8DHGRCHGRwa2XdDg7t9GDUw6MRtzsGMLTLeG9WRG8C4vDSSjkSoPQvV?cluster=devnet) | 533311049 | 3 / 2 / 2 | 4,351,600 |
| [Complete 10](https://explorer.solana.com/tx/NhzzhLPXVfW9wJwuhgY72L7dytHte3XUUzkmKfhatm38XuwiwwbL6PBwydCGAmx2yi4NsDnvahszaWm5gs7Qmyk?cluster=devnet) | 533311108 | 4.1 / 4.1 / 2.1 | 3,597,125 |
| [Patient 4](https://explorer.solana.com/tx/537Gt658pcrnCjg8cFCnRk1CY7PvpD8rFtq5oas4i66GkakQUzCdZFQArY6V6Qjv1TeAJHFy3RuUtyJUMKwLUnES?cluster=devnet) | 533311165 | 2.1 / 1.6 / 1.1 | 3,597,125 |

### 15 December 2026 at 10:20 UTC

The [one approved CLI transfer](https://explorer.solana.com/tx/611pzhrMFUDSQS2tirQDjhhkuvB3sZRmjM8kSFoL538YtbUPs83tapCadF1cQWKVv9YAjxrsAWxYuYx1NmU3txbc?cluster=devnet) finalized at slot 533309802. The original hash and amounts matched a fresh simulation at 533309609. Helius at 533309945 and public devnet at 533309953 independently verified the signature, decoded transfer, 5,000 fee, 434,600 gross debit, 3,429,560,400 reserve balance and 429,600 payer balance in lamports. Each reported just the funding entry. The grant treasury and worker payer were untouched. The funding approval is consumed.

### 15 December 2026 at 10:10 UTC

Confirmed devnet pool slot 533307461 reproduced all eight [manual projections](program-tests.md#read-only-sizing). Three independent owner-as-recipient CLI setup simulations each used 899 bytes and a 4,351,600-lamport gross allowance. The small Patient case paid a separate beneficiary in its unsigned terms, used 931 bytes and reserved 3,597,125 lamports in the estimate. Each had one signature slot with a 5,000-lamport fee. No CLI or probe journal was created, no wallet was prompted and nothing was signed or submitted.

### 15 December 2026 from 10:02 UTC

The authorized private worker journal was initialized once. Its opening marker and launch digest matched. A 127,020-byte encrypted local backup passed authenticated decryption and a disposable restore with zero jobs and signing positions, valid SQLite integrity and a restore hold. The original journal remained unused. At 10:05 [nine preflight checks](../artifacts/preflight.json) passed, including full payer coverage at slot 533306359. Off-volume recovery and the three manual checks remain open. The worker was never started.

The three independent CLI identities were checked against the launch roles. At slot 533306229 the unsigned simulation projected a 429,600-lamport transfer and a 5,000-lamport fee from a 3,429,995,000-lamport reserve. No funding journal, signature or submission was created. No CLI planner, beneficiary or fee payer has authority over app grants.

### 15 December 2026 at 09:50 UTC

The independent CLI read 5,000 of each source from the reserve and three CoinGecko references. At slot 533302435 the [small Patient example](../examples/cli/patient-small.example.json) quoted 2.992498 on 3 Test A and 1.007502 on 1.010030 Test B for a total of 4 Test USD. Test C was protected. The partial demonstration would select only the first leg. This historical observation expired. No creation, signature, sale or journal was involved.

### 15 December 2026 from 09:25 UTC

The read-only [subscription check](preflight.md) received 1, 11, 11 and 1 acknowledgments and reconnected in 2,742 ms. At 09:32 devnet discovery at slots 533298047 and 533298049 read the same public balances, with 25,000 of each source and 649,101,500 lamports in the treasury and 5,329,600 lamports at the relayer. The designated planner had no active mandates. These reads opened no signing journal and started no live service.

### 15 December 2026 at 08:56 UTC

A read-only capture verified the signed launch and read 19 public accounts together at finalized slot 533289113. The private account dump has SHA-256 `b58df4106fb800dcc7e8e0d85f7c6eb09a55edff7ef8f96679db70c842ed587b`. Its raw bytes stay out of Git. The copy supports the local rehearsal only. No wallet was opened and no devnet transaction was signed.

### 15 December 2026 at 08:12 UTC

The [repeat measurements](../artifacts/devnet/setup.json) checked per-account rent as well as the total. The simulated record received 1,328,700 lamports and each new token account received 754,475. The protected vault received zero. All follow-up reads matched through 533277913. The disposable gate and program validator runs passed again with the stricter code. The 49 program input hashes match the refreshed test report.

### 15 December 2026 at 08:04 UTC

Three [unsigned v0 setup simulations](program-tests.md#unsigned-devnet-setup) against the signed launch each used 901 bytes with one empty signature slot. Patient and Complete both required a simulated 4,351,600 lamports. Protecting the first source kept that holding intact, created no vault for it and reduced the debit to 3,597,125 lamports. All nine readbacks per case matched through slot 533276056. No signature, prompt, trade, approval or submission occurred.

### 15 December 2026 from 07:34 UTC

Both readers rechecked expiry before a single [replacement extension](https://explorer.solana.com/tx/5Wova8sXn6XXtTQudHQxAR5fHkjPBNiTtfRCJLKzjrG5g8Xp3vPqek3adKVeGwQJb9Mz6CfJraZYdDUFe9oxrBZ4?cluster=devnet) finalized at 533268480 for 1,323,400 lamports. The retired signature had no receipt or fee. The subsequent seven addresses, freeze and [registry initialization](https://explorer.solana.com/tx/4nkmuwU4XmvnfbuYppDY7tPEd5BcaLZ5M3vBF4bYCfVGxdti5sc8UuMpWjzhb14CjcySagfFCoV8V2dtvRUVzNmG?cluster=devnet) finalized. Both devnet readers at 533269220 and 533269224 agreed on all 21 signatures, 23 frozen table addresses and opening balances. The registry and history audits verified a combined 1,213,492,350-lamport debit including 180,000 in fees, exactly the approved cap.

At 07:36 the [planner report](../artifacts/devnet/planner.json) captured four observed cases at slot 533269051. Historical replay verified the mixed and protected quotes of 750 and 650 Test USD, a Complete shortfall and a 59.849283 Patient opportunity. No sales were submitted. At 07:37 the [preflight](../artifacts/preflight.json) matched the signed launch and balances for 50 claims and the separate relayer. It exited 1 with no journal initialized.

### 15 December 2026 from 07:15 UTC

All four unsigned mint simulations produced six-decimal mints with zero initial supply, immutable metadata, and the expected debit of 12,443,375 lamports each. Both payer balances and all 39 empty destinations were unchanged. The operator approved only the 21-step market setup with a combined limit of 1,213,492,350 lamports. At slot 533264896 a fresh check matched the original funding input, amounts, fee terms, payer histories, executable and unused addresses.

The first 17 steps finalized through lookup table creation at 533265402. The original first extension remained prepared. Its exact signature had no known status at confirmed height 520271003. The ordinary continuation stopped without a new signature. The underlying initial interruption was not identifiable from the redacted output. At 07:24 both readers found finalized heights 520271371 and 520271383 past the recorded 520271027 limit. They independently reported an invalid blockhash, no receipt or status, all 17 prior transactions, the same empty table, no registry and 7,656,850 lamports left with the payer. An unsigned simulation at 533265935 added 16 entries for 1,323,400 lamports including a 5,000 fee. The stricter 07:30 history check matched 1,209,133,475 spent including 160,000 in fees.

The operator approved exactly one replacement of the prepared first extension after expiry proof, testing and independent review. The private journal snapshot passed integrity and equality checks. At 07:33 all 67 focused tests passed with 1,708 assertions. TypeScript, formatting and the 380-file secret scan passed. The revised loopback rehearsal rejected an ordinary retry after expiry, inconsistent payer, table or registry state and a second replacement. It audited all 21 finalized receipts and a subsequent burn. This used two clients to one disposable ledger and different rent. The second independent review found no remaining blocker to the single scoped recovery in 14192b1.

### 15 December 2026 from 07:08 UTC

The deployment finalized at slot 533262030. The read-only audit at 07:10 verified all 72 finalized transactions and the single expired predecessor. The after check matched all 67,024 bytes of the [approved executable](funding.md#measured-deployment-and-finalized-operator-transfer) and the dedicated upgrade authority. The refreshed market preview read the fee configuration at 533262581. Its launch digest matched the original funding intent and the total remained 1,213,492,350 lamports.

At 07:11 the [preflight](../artifacts/preflight.json) passed six checks. It exited 1 because funding coverage, worker settings and signer checks all require the signed launch. The backup check verified only local configuration. The database was absent and the backup directory empty. The three manual reviews remain open.

At 07:12 the configured and public endpoints at finalized slots 533262953 and 533262961 agreed on all 73 funding and deployment signatures, the executable, authority, closed buffer and 17 unused launch accounts. Both measured program rent of 173,454,575 lamports, 370,000 in fees, a conservative gross cost of 346,836,250 against 347,000,000 approved, and a net debit of 173,824,575. The deployment payer held 176,175,425. The original reserve, bootstrap payer and liquidity payer remained at 3,429,995,000, 720,000,000 and 500,000,000. Both fee wallets were empty.

### 15 December 2026 from 07:04 UTC

Five approved settings were added to the ignored local environment without changing existing settings. Checks passed for the private service secret, loopback URL, unused SQLite path, separate owner-only 32-byte backup key and empty private backup directory outside Git. No worker started and no live journal was initialized. A local backup directory cannot satisfy the off-volume release gate.

The upload stopped after 62 finalized transactions with no pending row. The precise cause was unavailable from the redacted error. The separate read-only audit verified all 62 messages and one archived signature, with a cumulative debit of 173,326,675 lamports. At slot 533261339 the payer held 176,673,325 and the buffer matched exactly 58,560 bytes. Both address histories agreed. An unsigned simulation at 533261351 produced 59,520 matching bytes at 5,000 lamports. The same deployment resumed at the first unsigned step.

### 15 December 2026 from 06:55 UTC

The refreshed [readiness report](../artifacts/preflight.json) passed RPC, rent and fees, Analyst coverage, quota and Privy. JUP, JTO and BONK prices were 21, 14 and 14 seconds old. The command exited 1 because launch evidence, worker signers, private worker configuration and backup storage were unavailable.

The recovery review found stale update, archive integrity and finality ordering issues. The operator now compares the active signature and state, checks the digest of archived writes and uses the post-expiry slot on replay and audit. A second review found no outstanding high-impact issue for this recovery. The funding, deployment and bootstrap suites passed 57 tests with 1,431 assertions. TypeScript passed. The loader test verified all 72 instruction groups, exact fixture bytes and five negative cases on each of two rent schedules.

Before recovery a private SQLite snapshot passed integrity and row comparisons for the original ten steps. Both devnet readers checked expiry and absence again. The replacement write at offset 7,680 finalized at slot 533259203 with one archived predecessor. By 06:59 the journal reported 30 finalized transactions. Activation and a separate final audit were pending at that point.

An independent review of the later market setup identified missing input binding and repeat issuance risks with a stale journal. The bootstrap now requires the funding intent's launch input digest, a valid journal prefix and matching payer history. It rechecks unissued mints, unused treasury destinations and original evidence.

### 15 December 2026 from 06:34 UTC

At 06:34 the authenticated Privy settings matched the app and exact local origin. Email, Google, Solana wallet authentication and external wallet signup were enabled. The public client returned the same methods. The app-level default for embedded Solana creation was off. [FolioCash](../apps/web/components/PrivySession.tsx) requests [creation for users without wallets](https://docs.privy.io/basics/react/advanced/automatic-wallet-creation) in the login modal. At 06:41 a clean browser showed Google and email. Registering a keyless, non-signing Wallet Standard fixture also exposed “Continue with a wallet”. No login, wallet connection, wallet creation or prompt count was tested.

The funding suite passed 18 tests and 121 assertions. Ten dedicated key paths and public pins matched the reviewed launch input. The fresh unsigned preview at finalized slot 533253819 matched the approved terms. One authorized 365-byte transfer finalized at 533253924. A separate history read verified one signature and identical bytes in the sole journal entry. The reserve fell from 5,000,000,000 to 3,429,995,000 lamports including the 5,000-lamport fee. At slot 533254705 the deployment, bootstrap and liquidity authorities held 350,000,000, 720,000,000 and 500,000,000 lamports. The grant treasury and relayer remained empty. Receipts and journals stay in private local storage.

The unsigned upload quote at slot 533254553 found unused accounts, no deployment journal and 350,000,000 lamports available against 347,165,850 required including retained rent. The operator authorized only the reviewed 67,024-byte executable with a 347,000,000-lamport gross cap. The deployment and bootstrap suites passed 25 tests with 897 assertions. The before check passed at slot 533255053.

At 06:43 the operator stopped on write 7,680. A read-only audit verified 9 finalized messages debiting 173,061,675 lamports and returned unknown for the next signature. At 06:44 the configured and public devnet endpoints independently reported finalized heights 520261665 and 520261677, past the last valid height 520261138. Both returned an invalid blockhash, no status or transaction, matching histories and 176,938,325 remaining. Both confirmed the first 7,680 bytes, a zero tail and no executable. The operator explicitly approved continuing the same deployment with up to three proven-expired replacement writes. Each requires both checks, no fee, an unchanged buffer, a preserved journal, tests and independent review.

### 15 December 2026 at 06:08 UTC

The Privy settings API matched the configured app and the exact origin `http://localhost:3000`. Email and external wallet signup were enabled. Embedded wallet creation was limited to users without wallets. Both the authenticated settings and the public configuration received by a fresh Chromium profile reported `google_oauth=false` and `solana_wallet_auth=false`. A Google button was visible. No sign-in, wallet connection or settings edit was attempted.

The funding dry run read 5,000,000,000 lamports at finalized slot 533247067. All three recipients, the grant treasury and relayer had zero balances. The program, ProgramData, registry and buffer were unused. The operator identities and approval digest matched the prior preview. No funding journal existed.

The 365-byte, one-signer simulation at slot 533247073 used an empty signature slot and disabled signature verification. It projected payments of 350,000,000, 720,000,000 and 500,000,000 lamports to the deployment, bootstrap and liquidity authorities. The quoted fee was 5,000 lamports. The debit limit is 1,570,005,000, leaving 3,429,995,000 lamports at that quote. An independent read at slot 533247074 confirmed unchanged balances. No transaction was signed or broadcast.

### Earlier observations on 15 December 2026

- At 03:18, Helius returned filtered results at slot 533204413 and acknowledged subscriptions at 533204422. Both configured worker transports used Helius. The browser separately made six successful public devnet reads. A duplicate subscription ID bug was fixed. At 03:49, `bun tools/probe-worker.ts --read-only` verified distinct acknowledgments of 1, 11, 11 and 1, a 7.389-second reconnect and all four sockets closing. No push from a deployed mandate was verified.
- The sponsor-issued Analyst key reported the plan as `Other`, with 500,000 monthly credits and 500 requests per minute. JUP, JTO and BONK prices were 17, 7 and 7 seconds old at 03:18. The earlier research check returned three pools and 24 hourly candles per asset. The configured Privy dialog preserved a 317.001 draft. No login or live wallet approval was tested.
- At 03:51, the funding preview at finalized slot 533212645 exited 1. All six balances were zero and the deployment addresses unused. The proposed transfer digest matched slot 533208555. The unsigned bootstrap estimate at slot 533208564 matched 1,213,492,350 lamports in combined setup debits. The 67,024-byte release upload estimate was 72 messages and 370,000 lamports in fees. At 04:06 the binary digest, three previews and ten public identity pins agreed. All ten key files passed path, ownership and mode checks without reading their contents. Two separate local rehearsals each finalized one transfer and 72 uploads. The recorded local net deployment debit was 469,202,560 lamports using fixture rent.
- Owner and alternate-recipient setups measured 899 and 931 bytes in legacy and 901 and 933 bytes in v0 locally. A full three-leg v0 execution measured 1,251 bytes without a lookup table and 634 bytes with one and the shared AMM configuration. Real wallet prompt counts and live transaction sizes remain open.

## Starting state

On 14 December 2026 at 20:42, the workspace contained the handoff without Git metadata, application source or the listed environment template. The comparison with the 38-entry handoff manifest matched 36 SHA-256 digests, including the instructions and original plan. T01 updated `docs/protocol-v1.md` and supplied the absent `.env.example`. Without operator settings the initial preflight recorded nine blocked checks and three manual reviews. The initial credential-free build served the draft, portfolio and evidence pages. The status, config and portfolio APIs returned 503 while unconfigured. Earlier local results and individual checkpoints remain in Git history.
