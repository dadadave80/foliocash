# FolioCash data and planning

## What a number represents

| Value | Authority | Use |
| --- | --- | --- |
| Portfolio benchmark | CoinGecko aggregate USD prices, fixed launch mapping | Compare holdings, suggest a preapproval floor, rank same-goal candidate sales |
| Executable estimate | Registered devnet CPMM state and its current fees | Propose a signed exact input and minimum output |
| Additional cash raised | Successful FolioCash instruction, observed token-account deltas and matching committed state | Count newly received Test USD. Preexisting balances and unrelated transfers contribute zero. |

Display [Data provided by CoinGecko](https://www.coingecko.com/en/api) beside the portfolio, floor suggestions, comparisons and production research. Follow the [provider’s attribution guidance](https://www.coingecko.com/en/api/enterprise/data-license). Test tokens have no redemption value. The normalized benchmark neither backs a test mint nor predicts a devnet fill.

## Production references

The server batches these exact production addresses on the [aggregate token-price endpoint](https://docs.coingecko.com/reference/simple-token-price). The request uses USD, full precision and provider update seconds. Set `COINGECKO_PRO_API_KEY` only on the worker and authorized operator tools. The key travels in the HTTPS request header. The client rejects redirects and never exposes provider error bodies.

| Registered test source | CoinGecko ID | Production Solana reference | Production decimals |
| --- | --- | --- | --- |
| A | jupiter-exchange-solana | [JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN](https://www.coingecko.com/en/coins/jupiter) | 6 |
| B | jito-governance-token | [jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL](https://www.coingecko.com/en/coins/jito) | 9 |
| C | bonk | [DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263](https://www.coingecko.com/en/coins/bonk) | 5 |

All test mints have six decimals. The endpoint prices **one whole production token**, so multiplying by the production mint’s decimal scale would corrupt the benchmark. The precision metadata is retained separately. See the [Solana token list](https://github.com/Uniswap/default-token-list/blob/main/src/tokens/solana.json).

At launch, `createBenchmarks` accepts one fresh batch and stores each original numeric lexeme, normalized exact decimal, update time, fetch time, endpoint, source mint, production mint, symbol, ID, decimal conventions and reciprocal price as a reduced rational. `mappingVersion` is the SHA-256 of the canonicalized source records. At startup, `parseBenchmarks` recomputes those factors and that digest and checks the configured mint order. Launch observations are historical. Their age is checked at their original fetch time. Protect the reviewed manifest from replacement since a hash alone cannot authenticate its publisher.

A source amount `x` in minor units has benchmark value `x × p(now) / (10⁶ × p(launch))` in whole Test USD. The initial suggestion is 95% of the normalized rate. When a suggestion cannot be encoded directly as two u64 values, the helper chooses the largest denominator that accommodates an upward-rounded numerator. Excessive values fail closed. A manager can edit the proposal before authorizing it. Approved floors stay fixed.

The adapter uses `lossless-json` before conversion, including for scientific-notation price tokens. Canonical public decimal strings contain no exponents. The worker shares one 60-second request cache. Quotes and rankings require all three provider observation times within 120 seconds, including on a cache hit. Missing, invalid, zero, stale and future-dated inputs pause dependent work. A network error, malformed result or rate limit does not inject a default price. Retry delays apply to network failures and HTTP errors. A 429 respects the retry header and prevents new calls during the wait.

The optional production market panel uses a separate 15-minute cache. It shows up to three [top pools](https://docs.coingecko.com/reference/top-pools-contract-address), volume and liquidity, plus up to 24 [hourly candles](https://docs.coingecko.com/reference/pool-ohlcv-contract-address) for the specified reference token in the first pool. Candle times identify their intervals. Neither this series nor its refresh time replaces the aggregate valuation or its provider timestamp.

## Analyst access

Keep `COINGECKO_PRO_API_KEY` on the worker and authorized operator tools. Leave `COINGECKO_ACCESS_SOURCE` blank for an ordinary Analyst key. For this explicitly confirmed [Long Tail 2026 grant](https://superteam.fun/earn/listing/long-tail-trading-and-financial-markets-with-coingecko-data/), set it to `long-tail-2026`. The [account endpoint](https://docs.coingecko.com/reference/api-usage) labels the observed plan `Other`. Sponsor access requires the operator declaration, that label or Analyst, the matching 500,000 monthly credits and 500 requests per minute, and remaining credits within the monthly limit. An arbitrary `Other` response cannot establish eligibility. The local review cutoff is 31 December 2026 at 00:00 UTC. This conservative default requires renewed review at the start of the sponsor’s final calendar day.

The client checks quota before the first data request and refreshes the observation at least every 15 minutes during use. Each outgoing price, pool or candle request reserves one locally observed credit, even on error. Other processes may consume credits between reads. A failed quota check, exhausted allowance or expired sponsor window blocks new provider work. Preflight preserves the actual plan label and records the separate operator declaration. Review service-wide usage independently before opening grants.

## Reading executable state

`loadSnapshot` accepts an SDK RPC reader, verified registry, one coherent reference series, and either an owner address for an unfunded preview or a mandate address for execution. It checks the devnet genesis and reads Clock, deployment, registry, mints, ATAs, pools, config, reserve vaults and observations in one confirmed multi-account response. A missing wallet ATA represents zero balance. An unreadable RPC response or an invalid account cannot establish any balance. Existing mandate inventory is bounded by the lesser of the actual vault balance and remaining cap. Additional deposits leave the cap unchanged.

The snapshot records the context slot, chain time, account-content digest, authorized source order, raw reserves, accrued fees, fee settings and observation IDs. Digest checks detect accidental mixing across snapshots. They do not authenticate a third-party RPC. The quote window is five seconds, counting network latency. A permissionless snapshot helper does not sign. The worker must refresh state, rebuild the entire supported transaction, simulate it, recheck freshness and fixed authority, then sign. The attempt slot deadline is the observed slot plus 75. A successful simulation can still become stale.

The quote adapter invokes `CurveCalculator.swapBaseInput` from `@raydium-io/raydium-sdk-v2@0.2.88-alpha`. It verifies the direction from the underlying accounts and subtracts accrued protocol, fund and creator fees on both reserves. An input-side creator fee shares the trade fee ceiling operation, whereas an output-side fee reduces the gross receipt. All rates use a denominator of one million. Protocol and fund allocations come from the trading fee. The creator fee sharing rate does not change the swap output. The tests exercise both directions, disabled fees, rounding, reserve underflow and wrong-account rejection. See [Raydium math](https://docs.raydium.io/products/cpmm/math), the [pool state](https://github.com/raydium-io/raydium-cp-swap/blob/master/programs/cp-swap/src/states/pool.rs) and [exact-input implementation](https://github.com/raydium-io/raydium-cp-swap/blob/master/programs/cp-swap/src/instructions/swap_base_input.rs).

On 14 December 2026 a read-only public devnet check matched the chain Clock slot to RPC context slot `533111037`. Raydium config index 0, `5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy`, had a 236-byte account owned by the expected devnet CPMM program, PDA bump 253, trade rate 2500, protocol rate 120000, fund rate 40000, creator rate 2500 and creator share rate 0. The independent [public preflight sample](../artifacts/public-devnet-probe.json) recorded the same values at slot 533131401. The planner reads current accounts every time. Those checks establish neither a FolioCash pool deployment nor its eventual fee behavior.

## Comparing plans

A current response from an RPC can describe an old bank. The planner rejects a chain Clock more than 15 seconds from capture time in either direction. This implementation limit is separate from the five-second quote window. A read-only check at devnet slot `533124499` found zero whole seconds of difference on this host. The clock bound still assumes an honest RPC and a synchronized host.

An unfilled request can proceed to a waiting review in either mode only after a complete bounded search with healthy eligible markets. A closed permitted pool makes a no-result search unknown. A protected pool has no bearing on the decision. The owner must explicitly acknowledge that deposited inventory may sit unused until cancellation or expiry.

`plan(market, terms)` evaluates a preview. `plan(market)` consumes a funded mandate’s actual terms, cumulative receipts and spent quantities. A leg’s proposed `minOut` is the quoted net receipt. Each allocation is independently checked against caps, fixed floors, the target, stop-at-target behavior and maximum final surplus. A favorable price movement can exceed the ceiling, in which case execution must reject the attempt.

Candidates at the same required cash are ranked by the sum of the benchmark values sold minus the quoted net Test USD. The net quote includes trading fees. Native SOL fees are separate. Negative reference cost can reflect different production and devnet valuations. Exact ranking uses a common integer denominator. `explainCandidate` exposes the exact numerator and denominator, fees, surplus, shortfall and residual inventory. The display field preserves terminating decimals and truncates repeating ones after 36 significant fractional digits. Ties use fewer legs and then the input vector in source order. A tie is still a tie on cost.

The full-goal search includes each feasible single-source plan, fixed-order A/B/C greedy, proportional eligible holdings, cap and floor edges, a 32-step allocation grid with rotating integer residuals and local refinement. Binary inverse quotes share a per-snapshot cache. Input-vector duplicates retain all matching baseline labels. At most 2,048 distinct full vectors are evaluated. The response includes the top eight distinct evaluated vectors at the winning goal plus every feasible baseline at that goal.

Patient tries smaller goals only if no complete candidate was found. Half, quarter and eighth slices each have an eight-step grid and a 256-vector ceiling. A separate 256-vector phase probes the combined observed capacity, individual smaller sales, and same-goal comparisons. The largest feasible evaluated cash slice wins, then the lowest exact benchmark cost at that slice. Receipts below one whole Test USD remain visible but `chooseForExecution` declines automatic scheduling.

All phases share a two-second search budget. `no_plan_found` describes a finished bounded search. If time or a vector limit runs out, a retained candidate is labelled truncated and a search without a qualifying candidate is `unknown`. Neither result proves a global optimum or global infeasibility. Permission checks and the attempted Complete batch stay atomic.

## Observed devnet quotes

On 15 December 2026 at 07:36 UTC, the [recorded cases](../artifacts/devnet/planner.json) used registered reserves at slot 533269051. The three CoinGecko observations were 8, 8 and 19 seconds old at retrieval. The mixed 750 Test USD goal yielded nine candidates. Protecting A and capping B at 450 and C at 500 yielded eight candidates for 650. Rescoring with the [fixed launch observations](../config/benchmarks.json) changed the top set in both cases. With caps of 200 each, the bounded search found no qualifying Complete plan. A Patient request allowing only 60 of A returned a 59.849283 opportunity. No cash moved during this read. Historical replay checks the saved inputs and outputs. It cannot establish a current price or actual settlement.

## Reproduce the checks

- Run `bun run test:data` and `bun run test:planner` for isolated tests. Synthetic price responses and encoded accounts are test-only inputs.
- The planner suite replays the seven committed legs in [the isolated validator report](../artifacts/program-local.json). The pinned Raydium devnet program binary ran against synthetic genesis accounts on loopback. For disabled, input-side and output-side creator fees the SDK reproduced each cash credit, both vault deltas and all fee accruals. Failed batches contributed no credits. This evidence covers local quote arithmetic only. Live devnet comparison remains open.
- Run `bun run data:check-live` with the Analyst key. Add `-- --research` to check the independent production endpoints. On 15 December 2026 the [configured read](preflight.md) returned all three production references. The research check also read three pools and 24 hourly candles per reference. No launch benchmark or executable quote was inferred.
- Configure the four signed launch files and the independent `FOLIOCASH_BOOTSTRAP_AUTHORITY` and `FOLIOCASH_PROGRAM_ID` pins, `SOLANA_RPC_URL` and the Analyst key. Run `bun run evidence:planner -- --owner <dedicated-devnet-public-address>` against a funded devnet wallet. For the release record use the public address pinned as `FOLIOCASH_TEST_RESERVE_OWNER`. No signer is needed. The tool records the mixed, protected/shallow, complete shortfall and small Patient cases together. It re-scores the same displayed vectors using historical launch observations, preserves ties, and writes a timestamped report in `artifacts/planner-cases/`. It exits nonzero if a required scenario was unavailable or truncated. Keep reports internal pending review for data licensing and publication.
- Executable transaction capacity, actual fills, post-CPI rollback, restart and independent recovery have separate acceptance gates. A read-only case report does not certify them.
