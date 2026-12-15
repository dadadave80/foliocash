# Release acceptance

**Devnet program verified. Market launch and release remain blocked.** The [release manifest](../artifacts/release-manifest.json) records the reviewed source revision and local fixture binary. Its deployment and URL fields stay empty until the complete release passes. The [operator record](funding.md#measured-deployment-and-finalized-operator-transfer) covers the separate devnet binary and its finalized deployment. [Gate records](../artifacts/acceptance.json) distinguish the observations below from missing evidence. The [index](../artifacts/evidence-index.json) covers the reviewed package. [Data provided by CoinGecko](https://www.coingecko.com/en/api).

## Current evidence

| Gate | Verified observations | Evidence required to clear it |
| --- | --- | --- |
| G0 · Access and budget | [Configured devnet reads and sponsor coverage](preflight.md), [finalized operator funding and deployment](funding.md), [interrupted local upload](../artifacts/deployment-local.json) and [21 finalized local market setup transactions](../artifacts/bootstrap-local.json) | Final Privy origin and login, eligible free accounts, signed market launch and full opening balances |
| G1 · Real execution | [PDA swap to another beneficiary](program-tests.md#observations) on an isolated validator | Registered pools and a finalized devnet sale from dedicated custody to a different owner |
| G2 · Atomic capacity | [Signed size matrix](../artifacts/transaction-capacity.json). One, two and three declared legs measured 512, 573 and 634 bytes with a lookup table in the validator path | Recheck the complete signed compositions, compute and lookups against the actual launch. Never split Complete |
| G3 · One authorization | [Service rehearsal](../artifacts/service-local.json) with a test signer. One 901-byte v0 setup per mode. [Chromium on local validators](../artifacts/browser-local.json) used 933 bytes for a confirmed alternate recipient and 901 bytes for the owner. [Offline browser checks](../apps/web/tests/browser/offline.wallet.ts) cover draft availability with Privy unreachable | Record actual wallet interactions, bytes, signers, vault funding and subsequent fills with no further owner prompt |
| G4 · Enforcement | [Program transcript](../artifacts/program-local.json), one-unit boundaries, early stop, account rejection, stale sequence and rollback after successful swaps | Finalized positive and negative probes, durable Patient progress, successful Complete, attribution, cancellation and independent recovery |
| G5 · Planner | [Seven local quote matches and exact scoring](data-semantics.md#reproduce-the-checks) | Live observations, normalized production references, same-goal cases, reserves, fees and sensitivity with honest search coverage |
| G6 · Operations | [Two unattended fills and offline worker recovery](program-tests.md#browser-closure-and-owner-recovery), [process interruption and exact fees](../artifacts/worker-local.json), [encrypted restore](../artifacts/restore-local.json) and [local container replacement](../artifacts/hosting-gate.json) | Closed-browser live progress, reconnect, unresolved submission, restart, redeploy, off-volume restoration and measured recurring free operation |
| G7 · Reuse and proof | [Independent CLI run](../artifacts/cli-local.json) and [Lean-checked properties of the translated Rust accounting core](verification.md) | Finalized independent client journey on devnet and required hosted verification checks on the reviewed inputs |
| G8 · Submission | [Setup](../README.md), [four previews](../artifacts/demo/), [walkthrough](demo-script.md) and evidence checker | Separately authorized public repository, working app, CI, reviewed devnet video no longer than three minutes, attribution and independent public access |

Local balances and signatures are in synthetic ledgers. Local evidence checks validate internal consistency, source hashes and the actual signed size matrix. They cannot reproduce the originating wallet experience or establish the identity of an operator. Worker reports omit individual returned amounts. Service and worker receipt legs alone cannot establish CPI counts. The program transcript and each live transaction need separate inspection. The isolated Linux validator CI job remains unverified. See [the environment limitation](program-tests.md#reproduce).

## Check the current package

Use a full-history checkout of the reviewed branch. A shallow source archive cannot verify proof provenance. Follow the [root setup](../README.md#verify-locally) first.

```sh
bun run evidence:check -- --local
bun run evidence:check
```

The first command should print `local_verified` and `liveReadback: not_checked`. The second should exit 1 with G0 through G8 blocked in this handoff. A validation error, missing file or unexpected success needs investigation. Do not rewrite the index to hide a discrepancy. A fresh proof run produces a new time-stamped report. Compare and review it in a separate checkout before replacing the attested report.

## Collect live evidence after authorization

1. **Prepare and fund only approved resources.** Follow [preflight](preflight.md), [funding](funding.md) and [operations](deployment.md). Record the approved limits, public identities, actual finalized fees and upgrade authority. Keep `FOLIOCASH_BUFFER_ADDRESS` independently pinned. Verify every upload step with the read-only deployment audit and check the exact activation signature and executable bytes. Keep private keys, private URLs, raw provider responses, wallets' personal data, SQLite files and signed transaction bytes out of exports. Verify publication rights for any redistributed market observations.
2. **Pin the bundle.** The five files are `config/launch-input.json`, `config/devnet.json`, `config/benchmarks.json`, `config/launch-budget.json` and `artifacts/bootstrap-manifest.json`. Commit the reviewed source and bundle locally first. A launch input alone is allowed during preparation. Any further launch artifact requires the entire bundle. Pin the resulting source commit in the release manifest, retaining blocked status and null deployment and URLs. Regenerate and review the index on this source. A subsequent evidence-only commit can run standalone CI and the approved protected workflows.
3. **Capture opening coverage.** Initialize the new journal and its signing marker once as described in the [runbook](worker-runbook.md). Keep all signers stopped throughout the [one-off opening check](deployment.md#check-coverage-before-granting). Run it on the actual approved service with the independent pins, three dedicated signer files, backup key, destination and database configured. Preserve its successful JSON output as `artifacts/preflight.json` after review. The first nine rows must pass. The final three require manual verification and retain their `not_checked` automation label. The operator must separately confirm available quotas, full fee and storage coverage, actual deployment cost and off-volume write/readback.
4. **Record real planner cases.** Before consuming the test reserve, run `bun run evidence:planner -- --owner "$FOLIOCASH_TEST_RESERVE_OWNER"`. Review the timestamped file under ignored `artifacts/planner-cases/`. Require `observed` for the mixed sale, protected/shallow sale, Complete shortfall and small Patient opportunity. Review reference times, actual reserves, exact fees, proposed inputs, quoted net receipts and displayed reasons. Preserve unchanged winners and ties. Copy the reviewed report to `artifacts/devnet/planner.json`. A truncated search or unavailable case keeps the gate open.
5. **Check actual transactions.** Follow [guarded execution probes](program-tests.md#guarded-devnet-probes) with dedicated test mandates and a separately approved finite budget. Afterwards run the no-send `bun run test:devnet -- --case batch-gates` against the original private journal. Keep the verified JSON as `artifacts/devnet/execution.json`. Retain the release binary and its sidecar, the original input, journal and four public role pins for the final audit. Verify pre/post digests, failure origin, signatures, fees, compute and finalized history. A successfully submitted negative probe still needs its expected failed transaction and unchanged trading effects.
6. **Exercise the app and CLI.** Sign in with fresh Google, email and external Solana identities. Check the chosen wallet, no forced unused wallet, identity reset on switching, real finite starter claim and duplicate protection. Protect a positive holding, compare candidates, verify waiting consent and stale-data rejection. Review every immutable field. Test the default operating wallet and another eligible wallet. Check the full address, separate confirmation, and credited settlement account. Verify only the original owner can recover the unused balances. Record setup signatures, actual prompt counts and paid costs. Close the browser for more than ten minutes and demonstrate progress. Verify partial cash and cancellation for Patient, one successful atomic Complete, all remaining inventory returns, and the [independent CLI](../examples/cli/README.md) with different beneficiary, planner and relayer. Rehearse owner exit while pricing, app, planner and DEX services are unavailable. Preserve successful receipts and failed-attempt evidence separately.
7. **Check hosted operation and presentation.** Exercise the [measured release controls](deployment.md#measure-the-release), including private services, spending safeguards, restart, restore, storage and free-plan usage. Require no paid overage. Record the actual demonstration following the [script](demo-script.md). Inspect every frame and exported file for private information. Open public links without privileged access only after public exposure is authorized.

## Assemble a candidate

The [journey schema](../tools/evidence/journey.ts) is strict. Save `artifacts/devnet/journeys.json` with version 1, `genesisHash`, `programAddress`, `registryHash` and the three paths below. Use base58 signatures and decimal strings for slots, lamports and token amounts.

| Path | Required observations |
| --- | --- |
| All | Mandate address, setup signature and slot with numeric serialized bytes and one signature, ordered `fills` as SDK execution receipts, cancellation reference or null, and each recovery signature, slot, source index and returned amount. Request empty vault closure |
| `patient` | Starter grant signature and slot, a partial fill leaving a shortfall, then owner cancellation |
| `completeOnly` | Starter grant reference, one Complete receipt and null cancellation. The same wallet may refer to its original grant in both app journeys |
| `cli` | Independent relayer and `maxAttemptFeeLamports`. Use the independent planner and differently owned recipient. Include recovery using `--close-empty` |

When an app journey pays a different wallet, set `confirmedRecipient` on that journey to the full wallet address confirmed before funding. Omit it for payment to the owner. The checker matches this address to the funded mandate. A reviewer must observe the confirmation itself.

At least one app creation must preserve an unchanged positive owner token balance under cap zero. Match every submitted fill to its pre-state and observed effects. The [live checker](../tools/evidence/live.ts) requires actual finalized history for these records and replays the no-send execution audit. It cannot infer which UI originated a signature or how long a browser was closed.

Use the [manifest and acceptance schemas](../tools/evidence/report.ts). The package has two states. Keep the blocked state throughout preparation and record partial progress in [the ledger](PROGRESS.md). For a fully evidenced candidate only, set `ready_for_review`, record the verified deployment, exact public URLs and full source revision, and supply all nine verified rows with `gateReferences(id, true)` and no remaining items. Use a standalone successful [CI workflow](../.github/workflows/ci.yml) run URL on the same source. The video needs a public HTTPS path without a query or private access token. A human must check its duration, content and availability.

Populate `artifacts/devnet/review.json` from the strict review schema in the live checker. Record the actual review time, source and registry, observed sign-in and approval behavior, operations, attribution, video length and independent review. Include SHA-256 digests of the exact journey, execution, planner, hosting, preflight and release files. Never prefill observations or copy a successful status. Review and stage all approved public records **before** regenerating the inventory.

```sh
bun run evidence:index
bun run evidence:check -- --local
bun run evidence:check
```

For the full readback supply the same devnet RPC, `FOLIOCASH_GATE_INPUT_PATH`, `FOLIOCASH_GATE_DB`, the four [operator pins](funding.md#prepare-a-release-without-signing) and the protected target identifiers and public web settings listed in [release controls](deployment.md#release-controls). The final checker requires the actual release ELF, a full Git history including the CI revision, the private audit journal, and the reviewed deployment fingerprint. It reads history, public GitHub run and job data, app configuration, proof metadata and live readiness. An idle worker may have stale observations. If readiness is paused, investigate the reported reason. For an idle service, refresh a signed-in portfolio and allow a new healthy observation before repeating the check. No signing or deployment permission follows from this command.

A passing check returns `ready_for_human_review`. Final human review and explicit release or submission authorization are still required.
