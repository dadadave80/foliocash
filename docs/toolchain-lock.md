# T01 compatibility record

Recorded 14 December 2026 on Apple silicon. The manifests and lockfiles pin the tested combination. Initial checks ran in this workspace.

| Surface | Pinned versions and evidence |
| --- | --- |
| Host | Bun 1.4.5, Node 24.15.0, TypeScript 5.9.3 and Node types 24.10.1. A fresh directory with the six workspace manifests, root manifest, bunfig and bun.lock passed `bun install --frozen-lockfile --ignore-scripts`. Lifecycle scripts stay disabled. |
| App | Next 16.5.1, React/DOM 19.3.1, Privy React 3.53.1 and Node 0.43.0. Solana Kit 8.6.0 with memo/system 0.16.0 and token 0.18.0 follow [Privy's Solana installation](https://docs.privy.io/basics/react/installation). `bun run typecheck` and `NEXT_TELEMETRY_DISABLED=1 bun run build` passed on the minimal provider. The browser transport uses only the public devnet URLs. Signing requires a selected devnet wallet. Server RPC credentials stay private. Real login and signing remain live gates. |
| Pool/client | Raydium SDK v2 0.2.88-alpha, web3.js 1.98.4 and SPL Token 0.4.15. Bun imported the quote function, Privy node client and account derivation helpers. The SDK boundary uses neutral instructions. BigInt support falls back to pure JS with lifecycle scripts disabled. |
| Host Rust | 1.100.1, Pinocchio 0.12.0, token 0.8.0, system 0.7.1, ATA 0.6.0 and Mollusk/token fixtures 0.18.1. `cargo test --workspace --no-run` compiled the dependency set. Agave 4.5 caused mixed solana-message 5 and 6 types. Keep the 4.4 lock for Mollusk. The pinned token helper accepts Token-2022 as well as Tokenkeg, so each entry must enforce Tokenkeg explicitly. |
| Loader checks | The independent [host crate](../tools/loader-svm/Cargo.toml) locks Mollusk 0.18.1, Solana SVM 4.4.0 and Loader V3 interface 9.0.0 without changing the proof or program dependency graph. [Reproduction instructions](program-tests.md#reproduce) include its separate fetch step. |
| Program toolchain | Solana CLI 4.5.0, cargo-build-sbf 4.6.0 and platform-tools v1.58 (rustc 1.95.0-dev). Using its rustc and cargo, `cargo check --manifest-path programs/foliocash/Cargo.toml --lib --target sbpfv3-solana-solana --locked --offline` passed for the dependencies and codecs. T05 owns the actual executable hash, runtime and deployment. |
| Proof | Lean 4.36.0, Aeneas nightly-2026.12.14-b89ab1e, Charon 0.1.341, Rust nightly-2026-11-25, mathlib v4.36.0. See the [translated Rust probe](../artifacts/extraction-probe.json) and [install script](../tools/install-extraction.sh). Lean 4.22.0 was the pre-existing default and is unused. |
| Contract | `bun run test:contracts` ran seven Bun tests and three Rust tests against independently packed vectors. `bun test-vectors/wire/generate.ts` regenerates them without importing either codec. Synthetic addresses never belong in a deployment manifest. |

Install the builder with `cargo install cargo-build-sbf --version 4.6.0 --locked --root .tools`. Run `.tools/bin/cargo-build-sbf --install-only --no-rustup-override --tools-version v1.58` to avoid replacing existing Solana toolchain links. The original host's solana rustup link was broken.

Initial SHA-256 values

- bun.lock `2478751d78247e7193fdb53a736b74cf304b636f379033bcde0153d309585aff`
- Cargo.lock `1fd7cf7d013652748a8f42ee40861298ec82a79aac6f9fa1d2c6dbb8612552c8`
- test-vectors/wire/v1.json `625dc492d340783c2dea5b55efc139873c45a5998f31e59559d1fdcbe5b30181`

