# How much cash could the starter basket raise?

A grant covers inventory and native fees. A manager’s cash outcome depends on the terms and the markets at execution. The [launch study](../tools/bootstrap/stress.ts) estimates how repeated sales could change those markets. It creates no wallets, signs nothing and supplies no balances to the app.

## Devnet launch projection

The [signed launch study](../artifacts/bootstrap-manifest.json) used actual devnet reserves at slot 533265247 and production observations from [CoinGecko](https://www.coingecko.com/en/api). The registry audit replayed both scenarios. With all three caps at 500, the model found 50 full goals totaling 37,500 Test USD. Restricting B to 200 yielded two goals totaling 1,500. At the third request the search returned `no_plan_found` without truncation. These counts are projections for fixed inputs. No starter claims or trades were required.

A [later snapshot](../artifacts/devnet/planner.json) at 533269051 showed a two-source 750 Test USD quote and a 650 quote with A protected. Different caps and prices change the comparison. The 50 funded claims describe available grant inventory, with no guarantee of a particular sale.

## Local results

These results use **synthetic prices and pool accounts** in the [test fixtures](../tools/tests/stress.test.ts). The three simulated pairs start with equal quantities on each side, respectively 5,000,000, 1,000,000 and 5,000 whole units. Each normalized reference starts at 1. The trading fee rate is 0.25% and creator fees are disabled in this example. Both scenarios begin from the same initial state.

| Source caps per wallet, A / B / C | Projected 750 Test USD goals | Total projected Test USD | Why the study stopped |
| --- | ---: | ---: | --- |
| 500 / 500 / 500 | 50 | 37,500 | Reached the fixture’s grant ceiling |
| 500 / 200 / 500 | 2 | 1,500 | At wallet three the bounded search found no qualifying complete plan |

The lower B cap requires a larger sale of shallow Test C at these prices. By the third request the observed sale boundaries fell short under the fixed floors. This example illustrates how a grant ceiling can exceed the market’s capacity for a given request.

Run `bun test ./tools/tests/stress.test.ts ./packages/planner/tests` from the repository root. A separate check replays seven legs from the [isolated validator](../artifacts/program-local.json), including input-side, output-side and disabled creator fees. It compares projected cash, vault balances, accrued fees and effective reserves to the recorded local program effects. No devnet transaction follows from this check.

## Reading a launch study

During authorized bootstrap, [the operator tool](../tools/bootstrap/index.ts) reads the registered devnet pools and fresh [CoinGecko](https://www.coingecko.com/en/api) production-token observations. It checks source order, fee and reserve consistency, open trading status and the fixed [benchmark mapping](data-semantics.md). The account read must be at most five seconds old and each provider update at most 120 seconds old at observation. The signed manifest binds `initialPools` and `capacity`, including the initial account digest, context slot, reference IDs, mint mappings, study time and grant ceiling.

Each projected wallet has 500 units of each source. The model uses one Complete-only batch aiming for 750 additional Test USD with at most 7.5 surplus, a one-hour expiry and fixed floors set at 95% of the observed normalized rates. The `allSources` scenario permits full sale of the grant. The `shallowPressure` scenario limits B to 200. These are study assumptions. Actual owners choose their own terms.

For each wallet, the same [bounded search](../packages/planner/src/search.ts) ranks complete plans. The study checks the winner against the terms and applies the [pinned CPMM quotes](../packages/planner/src/quote.ts) to private copies of the pools. Gross source balances rise by the input and settlement balances fall by the net output. The effective reserves exclude accrued protocol, fund and creator fees on the applicable side. The LP share stays in the pool. The next wallet sees those updated reserves, with no reset, refill or outside trading. Time, rates and reference prices stay fixed across this projection. Actual market conditions may change immediately.

`completedWallets` counts projected full goals. `steps` records evaluated allocation counts, quoted net cash, benchmark cost and fees for each successful projection. `stop` records the first wallet without a complete quote and the reason. At `no_plan_found` the unchanged markets and identical request would repeat the same bounded search. No global impossibility is inferred. `status` is `complete` when the study reached the grant limit or such a search finished, even when zero goals qualified. A timeout, truncated search or unavailable input cannot satisfy the study gate.

With the verified launch files and configured devnet RPC, `bun run devnet:verify-registry` checks the signed record and [replays the study](../tools/bootstrap/audit.ts) against the original inputs. Each search still has its two-second computation budget. Operators should use fresh live quotes for current market warnings. Native fee budgets, transaction capacity, actual proceeds and wallet behavior require separate checks.
