# Contributing to FolioCash

Start with a small change. You could clarify a setup step, add a boundary test that reproduces a bug or make the approval screen more accessible. Please follow the [code of conduct](CODE_OF_CONDUCT.md).

Check [existing issues](https://github.com/dadadave80/foliocash/issues) before [reporting a bug](https://github.com/dadadave80/foliocash/issues/new?template=bug_report.md) or [proposing a feature](https://github.com/dadadave80/foliocash/issues/new?template=feature_request.md). For security concerns, follow the [private reporting process](SECURITY.md).

## Set up a local checkout

Fork the repository and clone your fork with full Git history. The evidence check needs the original source and proof commits. Use the versions in the [toolchain record](toolchain-lock.md). Install dependencies and check the types from the repository root.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
```

Follow [Try the draft](../README.md#try-the-draft) to work on the interface without a wallet or API key. Use synthetic data in tests. Leave live workers, deployments, provider requests and wallet transactions to separately authorized operators.

## Choose checks for your change

| Area | Where to start | Local checks |
| --- | --- | --- |
| Interface and wallet journeys | [Web app](../apps/web/) | `bun run test:journeys` and the [browser setup](../README.md#verify-locally) |
| Prices, pools and sale plans | [Data and ranking](data-semantics.md) | `bun run test:data` and `bun run test:planner` |
| Shared formats and clients | [Protocol](protocol-v1.md) and [integrator guide](integrator-guide.md) | `bun run test:contracts`, `bun run test:sdk` and `bun run test:cli` |
| Worker and service access | [Worker runbook](worker-runbook.md) | `bun run test:worker` and `bun run test:auth` |
| Accounting and program behavior | [Program tests](program-tests.md#reproduce) and [proofs](verification.md#reproduction) | `bun run test:core` and the relevant isolated validator and proof checks |

For changes to custody, account roles or accounting, describe the proposed behavior before changing the protocol. Cover both **Patient** and **Complete only**. Test what happens at the exact limit, one unit beyond it and after an earlier swap succeeds but a later one fails. Preserve independent owner recovery.

Keep token amounts as canonical integer strings in JSON. Use exact arithmetic for prices and signed limits. Distinguish a CoinGecko benchmark, a pool quote and a confirmed receipt in the UI, tests and documentation.

## Check documentation and evidence

For a documentation change, follow the links in the rendered Markdown and verify every result against its source. Label simulated captures. If you edited the README or another [indexed file](../artifacts/evidence-index.json), run both commands in order.

```sh
bun run evidence:index
bun run evidence:check -- --local
```

Review the generated diff and include the matching index change with the documentation. New community guides are outside the fixed inventory. Check their links separately.

If source changes trigger `SOURCE_CHANGED_SINCE_REVIEW`, report it in the pull request. A maintainer must review the new revision before updating the source pin. Leave gate statuses, proof reports and historical results intact.

## Open a pull request

Use a descriptive branch such as `docs/clarify-recovery` or `fix/quote-expiry`. Keep the diff focused and fill in the [pull request template](pull_request_template.md). List the checks you ran, their results and any limits on what they demonstrate. For interface changes, include a redacted capture when useful. Keep credentials, wallet backups and signed transaction bytes out of the diff and attachments.
