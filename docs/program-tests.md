# Program custody and execution evidence

The [local transcript](../artifacts/program-local.json) contains 25 confirmed loopback transaction results, 22 passing Mollusk tests and a separate replay of the eight gate probes against a second isolated validator. Its signatures, pools, balances, keys and genesis are for local tests only. No FolioCash program, mint, pool, ALT or mandate was deployed to devnet by these tests.

## Compare the launch binary

With the [pinned toolchain](toolchain-lock.md) and locked Rust dependencies cached, use a clean checkout. This build uses the published bootstrap public key. It needs no operator settings or network access.

```sh
set -e
export FOLIOCASH_BOOTSTRAP_AUTHORITY
FOLIOCASH_BOOTSTRAP_AUTHORITY=$(bun --no-env-file -e 'import b from "./config/launch-budget.json"; console.log(b.bootstrapAuthority)')
bash tools/build-sbf.sh
bun --no-env-file -e '
import assert from "node:assert/strict";
import launch from "./artifacts/bootstrap-manifest.json";
import build from "./target/deploy/build.json";
const bytes = await Bun.file("target/deploy/foliocash.so").bytes();
const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
assert.equal(build.fixture, false);
assert.equal(build.bootstrapAuthority, process.env.FOLIOCASH_BOOTSTRAP_AUTHORITY);
assert.equal(bytes.length, launch.executable.bytes);
assert.equal(digest, build.sha256);
assert.equal(digest, launch.executable.sha256);
console.log(bytes.length, digest);'
```

A clean public checkout at [0702839](https://github.com/dadadave80/foliocash/commit/0702839357f3a661e2b082e7ffbc3c00722e9b1d) reproduced all 67,024 bytes with SHA-256 `14aecf855fee81f78959f7542e172cc20e4a656a38b5aac84a15d50a3c310851`. This compares the recorded launch with a local build. Use the [deployment audit](funding.md#measured-deployment-and-finalized-operator-transfer) to check the current executable on devnet.

## Reproduce

Install the [pinned toolchain](toolchain-lock.md), including Agave CLI and test validator 4.5.0. Run from the repository root. The fetch scripts make read-only finalized requests to public devnet. They check the genesis hash, executable identity and loader, then pin the binary hashes before installation. For offline use, stage both verified binaries under `.tools/program-data/` as `raydium-devnet.so` and `metaplex-devnet.so`. The program harness also accepts `FOLIOCASH_CPMM_ELF` pointing to an already verified copy of the same Raydium binary. The full bootstrap suite uses the two fixed paths.

```sh
bun install --frozen-lockfile --ignore-scripts
cargo fetch --locked
cargo fetch --locked --manifest-path tools/loader-svm/Cargo.toml
bash tools/fetch-cpmm.sh
bash tools/fetch-metadata.sh
bun test ./tools/program-tests
bun run test:program -- lifecycle accounts recovery
bun run test:program -- execution rollback capacity
cargo clippy --locked --offline -p foliocash --all-targets --no-deps -- -D warnings
mkdir -p .tools/program-data
bun run test:program > .tools/program-data/tests.log 2>&1
bun run test:loader
```

The [standalone loader test](../tools/test-loader.ts) uses the fixture produced by the program build and the TypeScript deployment builder. The [host harness](../tools/loader-svm/src/main.rs) checks 74 System and Loader instructions against the canonical Rust helpers in 72 groups, checks 144 compute budget directives separately, and executes the instruction groups in Mollusk. It compares the 70 write prefixes, final executable bytes, authority, account identities, payer rent and drained buffer. Both rent models (6,960 and 2,575 lamports per byte) rejected the out-of-bounds write, insufficient maximum length, wrong authority, invalid executable and replayed creation with unchanged state. This offline test does not measure signing, network fees or live activation.

**Isolate the network before starting a validator.** The clients use 127.0.0.1 and reject live devnet genesis. Agave 4.5.0 still binds [RPC and WebSocket listeners](https://github.com/anza-xyz/agave/blob/v4.5.0/test-validator/src/lib.rs#L1157-L1167) and the [faucet](https://github.com/anza-xyz/agave/blob/v4.5.0/validator/src/bin/solana-test-validator.rs#L202) to wildcard addresses. The CLI flag `--bind-address 127.0.0.1` alone cannot ensure host isolation.

Both raw launchers use the [validator preflight](../tools/program-tests/validator-binary.ts). It resolves and hashes the executable, then runs that absolute path. Except for the specific loopback-bound macOS build documented below, the host must expose a single loopback interface (`lo` or `lo0`) with internal IPv4 127.0.0.1 and optionally ::1. This snapshot can catch an accidental launch on a connected host. Keep the surrounding namespace or VM disconnected for the entire run. Assembly checks the digests from the two program runs against the selected toolchain. The package also requires the deployment run to match.

The [CI wrapper](../tools/operations/isolated-validator.sh) is restricted to a disposable [GitHub-hosted Linux x64 runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners). After the build and downloads succeed, run `bash tools/operations/isolated-validator.sh`. It uses system tools to create [temporary network and PID namespaces](https://man7.org/linux/man-pages/man1/unshare.1.html), bring up loopback and [drop privileges](https://man7.org/linux/man-pages/man1/setpriv.1.html) before executing tests. It checks for a new network namespace with only loopback up, the active IPv4 address, nonzero UID and GID, empty capabilities and a ban on acquiring new privileges. It runs the [storage test](../tools/operations/storage-loopback.test.ts) in its own process before starting the eight validator suites. The validator runs cover the default transaction path, gate probes, deployment, bootstrap, worker, services, browser, CLI and restore in order. A failed check or missing tool stops the run. Namespace isolation protects the listeners and does not isolate the checkout from the rest of the filesystem.

For manual testing, prepare a disposable VM with compatible native tools, dependencies and verified fixtures. Before disconnecting it, [install Chromium locally](https://playwright.dev/docs/browsers#hermetic-install) with `PLAYWRIGHT_BROWSERS_PATH=0 bunx --no-install playwright install --with-deps chromium` and keep `PLAYWRIGHT_BROWSERS_PATH=0` set for the tests. Disconnect its network adapters before starting the tests. The [Linux CI run on 3ba2d73](https://github.com/dadadave80/foliocash/actions/runs/49559022569/job/152593306228) passed the isolation checks, storage tests and all eight validator suites.

The 15 December 2026 Mac transcripts used a private temporary build of [Agave v4.5.0](https://github.com/anza-xyz/agave/tree/v4.5.0) with disposable identities, local ledgers, an empty home and no runtime settings from the operator. Only the test validator and its clients were changed. In the archived sources, `Ipv4Addr::LOCALHOST` replaced `Ipv4Addr::UNSPECIFIED` for RPC, pubsub, the faucet and both [QUIC](https://github.com/anza-xyz/agave/blob/v4.5.0/quic-client/src/nonblocking/quic_client.rs#L89) and [UDP](https://github.com/anza-xyz/agave/blob/v4.5.0/udp-client/src/lib.rs#L70) client bindings. The test binary also asserted the CLI bind address was IPv4 loopback before choosing its advertised address. The first attempt with only server changes failed the socket check and stopped. After both client changes, two `lsof` samples saw all four TCP listen addresses and all sixteen UDP bind addresses on 127.0.0.1, including RPC, pubsub and the faucet. The genesis differed from devnet. These samples do not establish OS-level isolation or a hosted CI result.

The tag archive’s SHA-256 was `bb8ff00a9cc702dac30d3bad968624257a15adfd4e0bd40907900bc6300d75d6`. Rust 1.100.1 built the temporary executable with `cargo build --locked --offline --release --no-default-features --manifest-path validator/Cargo.toml --bin solana-test-validator`, release optimization level 1, no LTO, debug info or incremental compilation, three jobs, system OpenSSL 3, libclang 22 and protoc. The refreshed program and deployment runs used a second build with the same binding restrictions and SHA-256 `9989750b06ec4bc077c099cc248b380c4d0115116588407b1290efcd165a231a`. A sample during the combined run showed four TCP listeners and eighteen UDP sockets, all bound to loopback. Compare the actual executable digest in both the program and upload reports. The release program used a separate SBF toolchain.

The [pinned Agave Linux release](https://github.com/anza-xyz/agave/releases/expanded_assets/v4.5.0) targets x86-64. On 14 December 2026 an isolated local Docker Desktop probe on Apple silicon confirmed the Linux AMD64 binary versions, then failed twice before RPC startup. The guest reported `io_uring NOT supported: Function not implemented (os error 38)`. [Agave asserts support](https://github.com/anza-xyz/agave/blob/v4.5.0/fs/src/dirs.rs#L8-L29) and [Docker's default seccomp profile](https://docs.docker.com/engine/security/seccomp/) restricts the required calls. No validator test passed inside Docker. Keep security controls in place. A separate Linux runner executed the validator in its own network namespace. The separate application images do not run a validator.

Run the raw validator commands below **only inside an isolated environment** after the full program test passes. They generate the inputs for the program transcript.

```sh
bun --no-env-file tools/program-tests/validator.ts > .tools/program-data/validator.json &&
bun --no-env-file tools/program-tests/validator.ts --gate-selftest > .tools/program-data/gate.json &&
bun --no-env-file tools/program-tests/evidence.ts > .tools/program-data/evidence.json
```

The program test and these three commands must all succeed before refreshing the tracked transcript. Each validator uses a temporary ledger, synthetic genesis and fresh owner, planner and relayer. A deterministic test-only bootstrap key matches the fixture build. No cluster or signing configuration is accepted. Optional `--sdk-fixtures` returns the successful receipt inputs, including public account bytes and signed test transactions, for local SDK regression work. Check the local SDK and planner tests separately.

## Browser closure and owner recovery

Run `bun --no-env-file run test:browser:validator` for the short test inside the isolated environment. Append `-- --soak` to exercise scheduled recovery after stale data. Only the extended run with `-- --soak --record` can refresh the [local browser transcript](../artifacts/browser-local.json). Each mode uses a fresh ledger and a new Chromium profile. The test supplies a disposable wallet, injected identity and synthetic reference observations. Browser requests reach the application handlers and the private SQLite worker on loopback. The test RPC verifies the disposable genesis and rejects devnet.

In Patient, the owner confirmed a different recipient and protected B and C. One 933-byte v0 setup funded A. With Chromium closed, a single swap credited 99.748010 Test USD to the recipient and left owner cash unchanged. In Complete, one 901-byte v0 setup funded all three sources. A single three-leg batch credited 700.000000 Test USD to the owner. In both cases the worker started the attempt after browser shutdown and finalized before reopening. The restored browser verified the original funding and receipt links. After the private service stopped, the owner cancelled Patient and recovered all remaining inventory from both mandates. Real Privy sign-in and wallet prompts require a separate live check.

In the extended Patient run, Chromium was closed for 816.137 seconds. The test supplied stale reference prices for 605.576 seconds. The first observed pause preceded restoration by 595.168 seconds. The scheduler made 7 stale reads, the test observed 68 distinct heartbeats, and no execution position was reserved or signed. The mandate remained unchanged from local slot 95 through 2197. With no WebSocket, browser or API wake-up, scheduled polling created the attempt 194.925 seconds after fresh prices returned. These measurements cover a local validator and a synthetic provider outage. They do not establish hosted availability.

## Independent client recovery

In an isolated validator environment, `bun --no-env-file run test:cli:validator` runs two independent ledgers. The first removes the market access, planner key and fee payer key immediately after confirmed funding. The demo must report incomplete, cancel using the pinned program and return the full 3 A and 3 B deposits. Four owner transactions finalized with no sale, fee payer debit or unresolved entry. The second ledger verifies 14 [CLI transactions](../artifacts/cli-local.json), including partial and Complete fills, a finalized 6110 rejection, a lost response and recovery of donated tokens.

A separate [copied-market rehearsal](#isolated-rehearsal-with-copied-markets) used the small Patient terms after all eight manual cases. With synthetic references the independent planner sold 2.841335 Test A for 2.834220 Test USD, protected C, verified the stale rejection and returned all unsold inventory. This result is specific to the local ledger and its altered reserves.

## Interrupted upload

In the isolated test environment, run `bun --no-env-file run test:deployment:validator` after the full fixture build. Append `-- --record` to replace the [local deployment transcript](../artifacts/deployment-local.json) after a successful run. The harness accepts no signer or cluster parameters. The funding transaction pays three disposable recipients. It checks the original signature on resume, counts every send and verifies that the grant treasury and relayer remain untouched. A different fixture authority pays local validator rent for the upload.

The harness interrupts reconciliation when the first write's finalized receipt arrives, before the journal records it. A read-only audit recovers the first two receipts. The operator obtains a new quote and resumes the journal. The final audit compares every signed message with the expected instruction, finalized transaction bytes, fee, balance effects and strictly increasing slots. It checks the original signature sequence, activation slot, upgrade authority, drained buffer, exact ProgramData length and all executable bytes. The report retains only public test metadata. The ledger and journal are ephemeral. The checks on the saved report can establish internal consistency but cannot requery a discarded ledger.

Two independent faults exercise different recovery rules.

1. The harness stops after discarding the original `write-960`. It waits for finalized expiry, verifies that ordinary resume cannot replace the write and tests [explicit write recovery](funding.md#recover-a-proven-expired-buffer-write). Two clients read the same disposable validator in this test. Live recovery requires two devnet endpoints. The report identifies the unlanded original separately in `expiredUndelivered`.
2. The harness acknowledges the first `write-1920` packet without delivering it. The existing operator must send exactly the same signed bytes again while the signature is unobserved and valid. Each call must match the submitted journal row. The harness rejects a changed packet, an out-of-order replay, a resend after a status observation or a fifth attempt. The `droppedThenDelivered` signature must have a single finalized receipt.

For the 72 finalized identities, `submissions` counts distinct transactions and `transportAttempts` totals their per-row send calls. Both counts exclude the separately archived expired identity. The [latest rehearsal](PROGRESS.md#local-verification-on-15-december-2026) refreshed the local deployment report.

The 15:39 UTC run on 15 December finalized one funding transaction and 72 upload transactions, including 70 writes. There were 73 transport attempts for these uploads. The 72 receipts charged for 74 signatures. The largest transaction was 1,232 bytes and total upload fees were 370,000 lamports. The local program accounts cost 468,832,560 lamports. The 467,635,440-lamport buffer returned at deployment, leaving a net debit of 469,202,560. Use [current devnet estimates](funding.md#measured-deployment-and-finalized-operator-transfer) for launch decisions.

## Build boundary

`bash tools/build-sbf.sh --test-only` uses platform-tools v1.58, cargo-build-sbf 4.6.0, a separate Cargo target and the public fixture identity. The measured 67,024-byte SBF artifact has SHA-256 `5fd40907f344740c5c22ed3bbc49b850f159fc4926662244dbf5e62d03e010bb`. The ordinary `bun run build:sbf` requires a dedicated **public** `FOLIOCASH_BOOTSTRAP_AUTHORITY` set in the shell. Both missing and fixture identity were tested and rejected. It writes `target/deploy/foliocash.so` plus a digest, bootstrap public key and fixture flag in `target/deploy/build.json`. This sidecar is a consistency check. The operator must still review the authority, binary and deployment. Building cannot authorize deployment.

The adapter binds [Raydium's exact-input account order](https://github.com/raydium-io/raydium-cp-swap/blob/3d69122790e97cd6aff24e8ba95940793773f58c/programs/cp-swap/src/instructions/swap_base_input.rs) and [packed PoolState layout](https://github.com/raydium-io/raydium-cp-swap/blob/3d69122790e97cd6aff24e8ba95940793773f58c/programs/cp-swap/src/states/pool.rs) to the fixed devnet program. The executable used by both harnesses was downloaded from devnet, SHA-256 `30a9273dda17d7b3513889af1dab1185d9facc4756a6edf36c42f30ba228d8d1`. The script stops if this binary changes. Review the new deployment, account layouts, fees, invocation permissions and quote correspondence before updating the pin. A hash check does not establish source equivalence.

## Observations

| Check | Observed local result |
| --- | --- |
| Creation and funding | Single 931-byte signed transaction including compute budget, distinct recipient, three funded source ATAs and payout ATA creation |
| One, two and three declared legs | 512, 573 and 634 bytes using a separately created lookup table and distinct planner and relayer signatures |
| Patient credit | 100000000 minor units debited, 99748010 credited directly to a beneficiary unrelated to the PDA |
| Complete-only | Planner-authorized Partial rejected with 6113 before Raydium. A single three-leg Complete credited 299220139, 298860655 and 154508488 |
| Early stop | After two Patient legs a two-leg Complete needed only its first leg. The second source and pool were untouched |
| Stale sequence | Fresh signed transaction with old sequence rejected with 6110 |
| Atomic shortfall | Two successful Raydium calls followed by FolioCash 6128. All trading state matched its prior digest |
| Late DEX failure | One successful swap followed by a Raydium 6005 slippage failure, identified by the failing program. All trading state matched its prior digest |
| Owner exit | Cancellation and nine independent recoveries across three mandates. Each source was returned and closed while mandate accounting remained unchanged |

On each execution, coherent reads cover the mandate, payout, shared configuration, all three source ATAs, pools, observations and six reserves. The SHA-256 digest includes every address, owner, lamport amount, executable flag and complete account data. The fee payer is excluded because a failed transaction may still charge a fee. A positive receipt requires signed byte identity, a confirmed transaction, SDK checks on logs and inner instructions, and matching state and token differences. The synthetic fee cases cover disabled, input-side and output-side creator fees. The observed order and amounts are available in `rows[].observedLegs`. Compute varies with PDA bumps and account state.

Mollusk separately exercises forged owners and aliases, donation and recipient-spending attribution, protected assets, expiry, overflow, one-unit bounds, pre-funded PDAs, authority and mode checks, and transfer and close failures. An intentionally inconsistent supply fixture verifies the program rejects a bad balance effect even when the token executable reports success. Two compute-limited tests interrupt real token instructions and check the failure site. Failed Mollusk instructions return the harness's prestate. The independent validator comparisons establish local transaction rollback.

The Solana program autofixer requested no additional calls for the 13 program modules and seven test files. Synthetic wrong-owner and Token-2022 substitutions were explicitly classified as negative-test setup. Advisory fixture arithmetic and unwraps occur in the host harness. This check does not replace independent review, live evidence or the separate core proof.

## Unsigned devnet setup

With the signed launch files, independent identity pins and read-only devnet RPC settings, run `bun run devnet:measure-setup`. No wallet key or running worker is needed. The command checks the launch, builds the browser's v0 setup message with one empty signature slot and simulates it without signature verification. It compares the resulting mandate, cash account, source accounts, vaults, deposits and payer fee, then reads all nine addresses again. The fixed 19/20 floors are measurement inputs. This run does not check quote feasibility.

| [15 December observations](../artifacts/devnet/setup.json) | Simulation slot | Bytes | Compute units | Simulated debit including fee |
| --- | --- | --- | --- | --- |
| Patient, all three sources | 533277901 | 901 | 127,098 | 4,351,600 lamports |
| Complete only, all three | 533277907 | 901 | 122,601 | 4,351,600 lamports |
| Patient, first source protected | 533277912 | 901 | 101,741 | 3,597,125 lamports |

All three simulations designated the owner as payout recipient and credited no cash. Each needed a new settlement account, used no lookup table and included a 5,000-lamport fee. Each simulated record received 1,328,700 lamports and each new token account received 754,475. The protected source balance stayed unchanged and its vault remained absent. All three simulated mandates began with zero proceeds. Follow-up reads through slot 533277913 matched the original accounts. No transaction was signed or submitted. The evidence checker reproduces the layout and verifies the recorded terms and deposits against the signed launch. Wallet prompt counts and finalization still require a real wallet journey. An optional `--recipient` argument measures a separate eligible wallet. Save that observation separately. The checked report binds the original owner payout.

## Guarded devnet probes

### Finalized devnet execution

On 15 December 2026, all [eight approved probes](../artifacts/devnet/execution.json) finalized. Four paid the reserve wallet. Four reverted with the expected error, unchanged account digests and no receipt. Each attempt used two signatures and cost 10,000 lamports. The 634-byte Complete transaction used the frozen address table. The others used legacy messages.

| Transaction | Slot | Bytes | Accounts | Compute units | Successful swaps | Test USD credited or error code |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [Patient A](https://explorer.solana.com/tx/3yg8nSab9Xb6Ezn6pJjEyGVQadu6G4sq2WijkJVvdcakReGRUZx3WRa7h4f9d621KCJnAg8sMWFasKpQSE2jYDoD?cluster=devnet) | 533311655 | 817 | 18 | 38823 | 1 | 1.994999 |
| [Replay](https://explorer.solana.com/tx/4NupUQLvhwXSpYcRwGgRwZujyV1ANzYNg3ZRNRb2eB79WWN3YHxGZdo1BsS1ZBYmQFSxPjJmsVQMUt7RJEZQXHgC?cluster=devnet) | 533311688 | 817 | 18 | 2946 | 0 | 6110 |
| [Complete shortfall](https://explorer.solana.com/tx/kgc9HnULYnn21ZB6KgnoBpQVnjy8d9xkQTshJrKpBu8RnfBjrUnafS7u7fKGrGKmnwN3WuKw8XL2udfn8U5SmxR?cluster=devnet) | 533311717 | 1033 | 24 | 68078 | 2 | 6128 |
| [Later swap failure](https://explorer.solana.com/tx/51z5gaBoY9o4FcP59W98cvAj5Yp3ovgCeYPEyyb9CYWGS7tFeutE77BQpiwG7SiFaJ5soiAZnvUgubbP7mrdn7ZD?cluster=devnet) | 533311748 | 1033 | 24 | 64719 | 1 | 6005 |
| [Partial in Complete mode](https://explorer.solana.com/tx/SRA2rXPzNRzqFH7n4hfd5BnFLd81gqfzZjrrgbcQmyvRpotfTDUimx4kbUXLMgHorEamBpfydNFT3bRE5FLpVBH?cluster=devnet) | 533311780 | 817 | 18 | 4461 | 0 | 6113 |
| [Complete A + B + C](https://explorer.solana.com/tx/2A1Xtqj51cfDz1GTWz2CJzMBRvXSRDppW7RVS43tdqFGLd9pwA9eXP4f15xVQCuparu54LVoSPc2JC6QTXgW42pL?cluster=devnet) | 533311811 | 634 | 30 | 101925 | 3 | 10.024016 |
| [Patient B + C](https://explorer.solana.com/tx/qZD3XGohwG9KT77TqZu3ZV8rKRahViK4XtxCBwB1XCjNMm3hPkqU3GbwQRKKffPAHRo5pF6angEJoWFakt5pK8t?cluster=devnet) | 533311844 | 1033 | 24 | 75234 | 2 | 1.993976 |
| [Stop after A](https://explorer.solana.com/tx/5DHYdhnDPna1vQFAd4jb9REUTz9URgW7TKnAuvVztFx9AZAhzEP9Nmbbp9XAk4hzqHXGqefkzWzwySP7pSaeRVas?cluster=devnet) | 533311878 | 1033 | 24 | 44908 | 1 | 2.019931 |

The first failure used a fresh blockhash and a prior sequence. Two swaps succeeded before the program rejected the shortfall. In the other rollback test, the second swap failed in Raydium. The mode check rejected the partial before any swap. The last sale stopped when A brought the prior 1.993976 to 4.013907, within the 4.04 limit. B remained untouched during that transaction. Across all three mandates the owner sold 8.025 A, 5 B and 3.05 C and received 16.032922 new Test USD.

The owner [cancelled the still-active Patient mandate](https://explorer.solana.com/tx/4AxgLm6TqgDPoL4hMRDM9oK3kpUMw14ap256iA11JGowipWojUXVLehB5raVVDe8FBxdYLHCJbhcufBMm2h7xsSQ?cluster=devnet) and closed all nine vaults without a planner signature or worker. The table links to the individual returns. The two completed mandates needed no cancellation.

| Mandate | A returned | B returned | C returned |
| --- | ---: | ---: | ---: |
| Patient 10 | [1 A](https://explorer.solana.com/tx/veFzUL6tmFfzSyt3XECrpXz3zfZcaRWKm1gvYeGg8uLRjkA8bhMpds4K7e7eXrH99mxuaNpjyjVxQK3ie1RSV5F?cluster=devnet) | [2 B](https://explorer.solana.com/tx/28XR5qA7R8U53rySy1N5q1STZ7z4SyNKo4y8NfE7faQoTndqJRFZYpFkx9Hsn2JncjiP782AKWMYWzZuCHQHuTiW?cluster=devnet) | [2 C](https://explorer.solana.com/tx/3uvYx5ZDni87uZUq5ioPssE5yKCeBNH9akC7zN4bgRBtcnPmbibw4yERay3wZkMhSLrHn4oouBZZebgUe9bjvKye?cluster=devnet) |
| Complete 10 | [0.1 A](https://explorer.solana.com/tx/ct5UYjyvRoxwr4j5ARkMwGHaeYgSjqAMUHNWqX1DhWEVM7wsuUgxqojGeTJdCrdBfgg6NHu1BNs6LhYiX59HEMh?cluster=devnet) | [0.1 B](https://explorer.solana.com/tx/4bC34Mx7dW7sqkZ6hUBnH8kYCG4LPUin68Qh45D1H7wjMcFgoeTpCKyzSpnRLqBUt1nnozNg3PKj9VKjK7gLxM3X?cluster=devnet) | [0.05 C](https://explorer.solana.com/tx/4r81YLG18ck4VbmfGNdUS68D2uR2bXG4ctBNthW8xFKvkvB4wvSQdijgi7yE6LN9Zu6SnPNFsjoWy3eeZQonQ8vd?cluster=devnet) |
| Patient 4 | [0.075 A](https://explorer.solana.com/tx/1v4Py2oqWsQk2PngwnBuEzru7SCnf7itUm6XUydjqEruSTMAMokxjVkTozvRHLkVFmGJLiv2Ww5DNDHk7726mUa?cluster=devnet) | [0.6 B](https://explorer.solana.com/tx/41XxnYPiRFawNhiBo2WQygYpfAydmEBewko9pBEcJKy9AudZwpT3u6bhhXfHEW4oEC9tyG3rijfSoESNVizzy1uB?cluster=devnet) | [0.1 C](https://explorer.solana.com/tx/2wPPJi7kcYpns6Zut6K5sWp7TRdx1zz5PD7LHej7fK9u8siZb9RUTbrcYzjRunMGW4eLz22dtxbscCtuDdCtzVYR?cluster=devnet) |

The owner spent 11,595,850 lamports gross including 65,000 in fees for three setups and ten owner exits. Vault closures returned 6,790,275 lamports. The net owner cost was 4,805,575. This excludes the independent payer's 80,000 in fees. Public devnet matched the exits at slot 533312721. A second audit at 533314197 replayed the original transactions after the [independent client run](#separate-beneficiary-on-devnet).

Recheck [the owner record](../artifacts/devnet/owner-exits.json) with `bun run devnet:verify-custody` and the three read-only settings below. The [verifier](../tools/verify-owner-exits.ts) reconstructed all 21 transactions against the approved campaign and signed launch. It checked the frozen lookup table, exact signed messages, rollback logs, per-account lamport and token effects, three terminal records and nine absent vaults. Two devnet endpoints agreed on the terminal records through slot 533319820.

The [quote comparison](../tools/evidence/observed-fills.ts) replays the fixed probes from the [copied market](../artifacts/launch-rehearsal-local.json). It reproduced all seven per-leg net credits, four receipts, four reverted attempts, the skipped leg and the inventory returned at closure. The projected, credited and terminal totals each equal 16,032,922 minor units. This tests the adapter on historical pool states. It supplies no evidence of quote freshness at web approval or of an optimal allocation.

### Separate beneficiary on devnet

The [six-action record](../artifacts/devnet/cli.json) links one 931-byte, one-signature owner setup to a different beneficiary. The owner funded 3 A, 3 B and zero C. The fixed target was 4 Test USD, surplus 0.04 and active floors 0.95. Both web and worker were offline. The CLI used an independent planner and fee payer.

| Transaction | Slot | Bytes | Compute units | Result |
| --- | ---: | ---: | ---: | --- |
| [Create and fund](https://explorer.solana.com/tx/43diuo2EyEwAEcUf22w94MpvGcR2ixpYLuhfbCXdgXjKyWFpaE4ptNNjm3FsjGjzaZZgLKVR5BycDZpQa9oXQoM?cluster=devnet) | 533313999 | 931 | 95838 | Zero proceeds |
| [Patient sale](https://explorer.solana.com/tx/3qg7Vdf61tJH8izLyhrXinYEJcMuznVwfKQCuczQTuh8DFYnVxwc3JNnw6dtbayWL6bY3pmbYpXBgD3VyeQGMMen?cluster=devnet) | 533314019 | 817 | 40652 | 3 A sold for 2.992488 Test USD |
| [Stale replay](https://explorer.solana.com/tx/25yLvFAPuxqukG3eCmV5xKhV951nMhXNoVkFC1eqYvD9t33SJr4qrU6vNu9F7geQyNq7XVDn1iB7b5b9Qia2ETbm?cluster=devnet) | 533314050 | 817 | 4454 | 6110, fee only |
| [Cancel](https://explorer.solana.com/tx/4XbAuc97s4dcd1BGxPxSxwgPVwMf88S3K4PALTwhZkMxoijd96EmpG4PmkYyLZ8d9mE2vA5pPcgAa1uafaQitSni?cluster=devnet) | 533314072 | 257 | 4117 | Owner signature |
| [Close A](https://explorer.solana.com/tx/2fsRpLmaKva9ZHZ8875Mmf3WdD3YGRzRiX8d3YEzEN9g36NJvCp5htPpoYhimUxSVFdyEY68bcuw9VFHPSqqEkju?cluster=devnet) | 533314096 | 490 | 17076 | No remaining A |
| [Return B and close](https://explorer.solana.com/tx/2BAEte3pSADwq5xVVGKNpMkfm2zcoG86ZuTZtfUgfQ4sn3HH8QEc3Dk8w9W4mGbWeSQeb2WHG5EqvjCqsxVukGjt?cluster=devnet) | 533314116 | 490 | 16887 | 3 B returned |

The beneficiary's Test USD balance rose from zero to 2.992488. Owner cash stayed at 16.032922 and C stayed at 4,996.95. No C vault existed. Two independent reads verified all six signed messages and the terminal state. Owner debits were 3,612,125 lamports before 1,508,950 in returned vault rent. Another 20,000 paid for the sale and replay. Gross spending of 3,632,125 was within the 5,900,550 authorization. The independent payer has only its 329,600-lamport rent reserve left.

With `SOLANA_RPC_URL`, `FOLIOCASH_PROGRAM_ID` and `FOLIOCASH_BOOTSTRAP_AUTHORITY` set, run `bun run devnet:verify-cli` from the repository root. The command uses finalized devnet history and the signed launch files. It checks the approved intent, all six signatures, token effects, exact fees and deposits, cancellation and rent returns. It needs neither a private key nor the original journal. If the RPC cannot retrieve historical records, verification fails. The web prompt count requires a separate observation.

### Replay the public transactions

From a checkout with the frozen Bun dependencies, use an HTTPS Solana devnet endpoint with historical transaction access. The [replay command](../tools/evidence/devnet-replay.ts) needs only `SOLANA_RPC_URL` in its process environment. If you use a file, keep that single setting in a private file outside the repository.

For a check without credentials, set `SOLANA_RPC_URL` to [the public devnet endpoint](https://solana.com/docs/references/clusters) at `https://api.devnet.solana.com`. The replay spaces requests to that endpoint by 1.1 seconds. At slot 533392273 the paced check used 80 reads, including one transaction read and one status read per signature. Allow about two minutes. Shared capacity and historical availability can change. HTTP 429 stops the command with `RPC_RATE_LIMITED`. Wait before starting a fresh replay. The tool never retries automatically or switches endpoints.

```sh
bun --no-env-file run evidence:devnet -- --read-only
# Alternatively load the single setting from a private profile
bun --env-file=/private/path/devnet.env tools/evidence/devnet-replay.ts --read-only
```

The verifier checks the signed launch against the repository pins and reads 27 distinct finalized transactions. It checks the fixed case signatures, exact fees, failure origin, effects, spent caps, and amounts returned to the owner. In these particular histories every source returned exactly its unspent cap. The [fixed-history check](../tools/evidence/fixed-vaults.ts) applies only to those records. Independent recovery on a new mandate can still return donated excess.

It then reads both program deployments, the registry, lookup table, mints, all four mandates and the twelve possible vault addresses at one finalized slot. The documented command at slot 533393257 agreed with the independent paced readback at slot 533392273. The eleven funded vaults were closed and the protected source had no vault. Four probe receipts credited 16,032,922 minor units across seven legs. The separate CLI sale credited 2,992,488 to another recipient. Rejected attempts contributed zero.

A stale or incomplete endpoint, a changed executable, a recreated vault or a disagreement between signed history and current state blocks this check. It trusts the checkout and RPC for the reported chain state. It uses no signing key and cannot establish a wallet prompt count, a hosted release or a whole-program proof.

### Read-only sizing

`bun run devnet:price-probes` verifies the launch pins and reads the reserve and the three CPMM pools without a signer. It projects the eight fixed cases in order, including Raydium fees. The calculation discards the effects of a rejected batch and stops a successful Complete at its first qualifying prefix. An unavailable pool, stale snapshot, changed outcome or insufficient inventory stops the estimate. The command never adjusts a leg to rescue the target.

At 08:31 UTC on 15 December, reserve slot 533282764 showed 5,000 units of each source. The following amounts use confirmed pool slot 533282767. Each row is a separate one-hour example with a 19/20 floor on every source and 1% surplus. All three pay the test reserve owner.

| Example | Mode | Target in Test USD | Caps A / B / C | Projected proceeds in Test USD |
| --- | --- | ---: | --- | ---: |
| First Partial and three refusals | Patient | 10 | 3 / 2 / 2 | 1.994999 |
| Refused Partial then three-leg Complete | Complete only | 10 | 4.1 / 4.1 / 2.1 | 10.024016 |
| Two-leg Partial then Complete on the first leg | Patient | 4 | 2.1 / 1.6 / 1.1 | 4.013907 |

The examples would lock 9.2 A, 7.7 B and 5.2 C. At the observed prices they would sell 8.025 A, 5 B and 3.05 C for 16.032922 Test USD. With the launch base fee of 5,000 lamports and observed deposits, the gross owner allowance is 19,895,075 lamports. It covers three setups at 4,351,600 each, one cancellation and nine recoveries at 759,475 each. This reserves every possible account deposit without relying on a refund. The eight execution attempts have a separate 80,000-lamport ceiling. The additional CLI payment, its stale probe and fee-payer funding are outside this estimate.

At 10:10 UTC confirmed slot 533307461 reproduced the same projection. Three separate unsigned CLI `create` simulations used 899 bytes and one signature slot each, with 118,098, 133,101 and 137,598 compute units in table order. A fourth [small Patient example](../examples/cli/patient-small.example.json) paying another beneficiary used 931 bytes, 103,338 compute units and a gross allowance of 3,597,125 lamports. Each message included a 5,000-lamport fee. No signatures, submissions or wallet prompts were involved.

This calculation uses manual enforcement examples. It neither ranks a benchmark portfolio nor establishes that a trade, failure or recovery took place. Recheck the amounts before requesting authorization. Resolve each relative duration to an absolute expiry once and review the precise signed terms and fee limits before proceeding.

### Isolated rehearsal with copied markets

The [local transcript](../artifacts/launch-rehearsal-local.json) starts from 19 public accounts read at finalized devnet slot 533289113. It uses the reviewed FolioCash binary and pinned Raydium executable, a separate local genesis and synthetic actors. No operator balance or key was imported. The frozen lookup table retains the same 23 addresses in the same order. The test changes only its last extension slot to zero so the table can activate on the new ledger. Token supplies in the copy do not describe the synthetic inventory.

Eight local executions matched the projection, including zero committed credit after the two-swap shortfall, the later swap failure and both early rejections. The three-leg Complete transaction fit in 634 bytes with the frozen lookup table. Each of the three CLI setups used one owner signature and 899 bytes. These are local legacy setup messages. The unsigned web measurements above use v0.

| Isolated result | Measured value |
| --- | ---: |
| Cash credited before the separate CLI exercise | 16.032922 Test USD |
| Returned inventory after nine vault closures | 1.175 A, 2.7 B, 2.15 C |
| Owner gross including 13 fees | 31,231,880 lamports |
| Refunded vault deposits | 18,353,520 lamports |
| Net owner cost excluding separate payer funding | 12,878,360 lamports |
| Dedicated payer funding plus separate fee | 990,880 + 5,000 lamports |
| Payer balance after eight cases and two CLI attempts | 890,880 lamports |

The local validator charged higher deposits than devnet. Use current devnet reads for any funding decision. The rehearsal validates local effects and does not count as a devnet fill, grant or wallet prompt.

To reproduce, first run the read-only capture with the signed launch and independently pinned operator identities. Write the output to a new private file. The capture needs the devnet RPC and public pins only. It never needs a signing key. Keep the raw base64 dump outside version control and evidence exports.

```sh
umask 077
set -C
bun run devnet:capture-rehearsal > .tools/program-data/launch-market-v1.json
shasum -a 256 .tools/program-data/launch-market-v1.json
```

Transfer only the public copy, matching source and dependencies, reviewed program at `target/deploy/foliocash.so` and pinned Raydium ELF to the isolated environment described above. Verify the digest against the capture. Run `bun --no-env-file run test:launch:validator "$REVIEWED_COPY_SHA256"` with the approved digest. The [replay checker](../tools/evidence/rehearsal.ts) reconstructs projected sales from the recorded local market and checks them against the ordered receipts, owner balances and fees. Local test identities and slots will vary.

### Execution and independent verification

The second loopback run uses the gate journal, signed simulations, transaction checks and role bindings for three separately funded mandates. It substitutes a local RPC adapter and ephemeral keypairs, never reads production keys and requires a non-devnet genesis. It reopened SQLite before every probe, reconciled a deliberately dropped acknowledgement after a history interruption and rejected an altered signed input. The test rejected an old SQLite snapshot after a fee-only failure. It cancelled the open mandate, recovered all nine vaults and ran a separate CLI payment and stale-sequence refusal. A final audit verified all eight original outcomes without signer access. Owner-as-recipient setup used 899 bytes and one signature. The two-signature execution messages used 817 bytes for one source and 1,033 for two without a table. Three used 634 bytes with a table. The local 80,000-lamport reservation covered eight test fees. These values are observations of this configuration. The Mac validator printed different source suffixes on consecutive version reads. The transcript records its stable CLI version and executable SHA-256.

The [live runner](../tools/devnet-execution-gates.ts) requires a reviewed deployment and the matching production binary and sidecar. It verifies the genesis, both executable hashes, upgrade authorities, manifest, mints, pools, LP custody and frozen lookup table. A read-only public devnet check at finalized slot `533117521` matched the Raydium binary above, deployed at slot `515685818`. Its program data address was `3KvTa2fYhMxMZNfHho5oX34yLQLwRauoU2JScBkugvXF` and upgrade authority was `DRayw6sn9fCvbhx5ZLtAVGAgAk6qAAX7UT7urzkXTeM5`. This check covers the external executable alone. Set these entries from [the environment template](../.env.example) privately.

| Setting | Purpose |
| --- | --- |
| `SOLANA_RPC_URL` | HTTPS devnet endpoint with confirmed history and token balance metadata |
| `FOLIOCASH_BOOTSTRAP_INPUT_PATH`, `FOLIOCASH_REGISTRY_PATH` | Reviewed operator input and actual deployment manifest |
| `FOLIOCASH_PROGRAM_ID`, `FOLIOCASH_BOOTSTRAP_AUTHORITY` | Program address and bootstrap signer, pinned independently of the launch files |
| `FOLIOCASH_UPGRADE_AUTHORITY`, `FOLIOCASH_TEST_RESERVE_OWNER` | Independently reviewed upgrade authority and owner of the finite inventory used by the three mandates |
| `FOLIOCASH_LIQUIDITY_AUTHORITY`, `FOLIOCASH_BUFFER_ADDRESS` | Independent public pins to keep the retired buffer and liquidity roles out of CLI signing |
| `FOLIOCASH_CLI_FUNDING_SHA256` | Approved proposal digest from [fee payer funding](funding.md#independent-cli-fee-payer), pinned independently of the campaign input |
| `FOLIOCASH_GATE_INPUT_PATH` | Public identities, one fee funding signature, three setup signatures, ordered leg amounts, minimums and cumulative and per-attempt devnet fee limits |
| `FOLIOCASH_GATE_DB` | Dedicated private SQLite path, separate from the CLI, worker and bootstrap journals |
| `CLI_PLANNER_KEYPAIR_PATH`, `CLI_RELAYER_KEYPAIR_PATH` | Separate dedicated devnet signers for an approved apply run. An ordinary audit reads neither key |

Use the [sanitized input example](../tools/program-tests/devnet-gates.example.json) for field names. The angle-bracket placeholders intentionally fail validation. The amounts illustrate the local harness. Obtain a fresh read of the actual pools, choose authorized quantities and conservative minimum receipts, and review the exact fees and immutable terms before funding. The test reserve owner must be the recipient, and the dedicated gate planner and payer must be different from the launch authorities and worker roles. The runner needs no owner key.

After eligibility and authorization, use the [independent CLI](../examples/cli/README.md) to prepare and fund three mandates, each with its own nonce and all three source caps positive. Only this creation step needs `OWNER_KEYPAIR_PATH`. Record the [dedicated funding signature](funding.md#independent-cli-fee-payer) as `fundingSignature` and each actual mandate address and finalized creation signature in the input. Use the same test reserve owner and gate planner for all three. The runner verifies the exact signed CLI message, every owner debit and vault credit and an unchanged payout at setup.

| Input | Intended coverage |
| --- | --- |
| `patient` | One Partial below target, a fresh old-sequence probe, a two-leg Complete below target and a later DEX failure with the second minimum set to u64 maximum |
| `completeOnly` | A correctly signed Partial rejection before swaps, followed by one atomic three-leg Complete |
| `prefix` | Two real Partial legs below target and a two-leg Complete whose first leg alone reaches the remaining goal within surplus |

The three mandates keep completion on one from disabling another case. Allow enough caps and time for the full sequence. A different receipt, changed pool or missing history can block the evidence even if the program behaved correctly. In particular a market improvement between simulation and execution can make an expected shortfall succeed or trigger early completion. Approve only trades that would be acceptable if they committed.

Review the complete input offline. This prints the normalized terms and `approvalSha256`. It needs only the input file and does no chain checks. The digest covers the identities, all four prior signatures, every leg and both fee limits.

```sh
bun run test:devnet -- --case batch-gates --review
```

An audit checks finalized receipts and may reconcile an existing entry in the private journal. It cannot broadcast. It exits nonzero for missing inputs, unresolved results or mismatches.

```sh
bun run test:devnet -- --case batch-gates
```

The following command is reserved for an explicitly approved devnet run. It can move approved test inventory and charge devnet fees for deliberate failures. Set `APPROVED_GATE_SHA256` to the explicitly approved digest. The proposed eight attempts reserve at most 10,000 lamports each. `BUDGET` is a cumulative lamport limit including earlier attempts in this journal. It cannot exceed the approved file limit.

```sh
bun run test:devnet -- --case batch-gates --apply --submit-negative-probes \
  --approval-sha256 "$APPROVED_GATE_SHA256" --budget-lamports "$BUDGET"
```

Preserve the private journal, its WAL and the owner-only signing markers under `~/.config/foliocash/gate-signing/`. An exclusive marker is written before signing each case, even across checkouts. A missing journal with an existing marker requires investigation. The runner compares both confirmed and finalized payer history with the original funding and verified sequence before each new signature and broadcast. Each attempt stores the signed bytes, signature, intent, source snapshot, recent blockhash, validity and fee reservation before broadcast. The runner requires unsigned and signed simulations and checks the final failure domain, actual token balances, fee-only lamport differences on rollback, account hashes and SDK receipt attribution. An acknowledgement alone cannot pass a case.

After an interruption, run the audit first. A separate approved invocation with the same apply flags plus `--rebroadcast` can resend only an existing, valid, unchanged signed attempt with no visible status. It cannot sign the next case. An expired or ambiguous identity stays blocked for operator reconciliation. Never discard a journal to replay a transaction. All parameters including future legs are immutable for a journal. After owner authorization use the CLI to cancel the active Patient mandate and recover each remaining balance after the probes, even if a case failed. Repeat the audit after recovery. Once all probes have finalized, the checker also allows a separately approved one-leg CLI Patient sale on another mandate with a different beneficiary and its optional matching stale rejection. It rejects unrelated payer activity.

## Open gates

The recorded devnet runs establish the tested transaction layouts, genuine PDA sales, rejection paths and owner recovery. Actual Privy prompts, closed-browser execution by the live worker and release-time checks of the reviewed deployment remain open. Do not re-fund these mandates or repeat the signed probes.
