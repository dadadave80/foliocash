# Launch readiness

15 December 2026 at 07:37 UTC. **Eight automatic checks passed, one is blocked and three require manual review.** The [configured operator report](../artifacts/preflight.json) contains read-only observations. The [public RPC sample](../artifacts/public-devnet-probe.json) is an earlier, independent measurement. Neither certifies a deployment.

| Gate | Result | Evidence and next action |
| --- | --- | --- |
| Public devnet transport | passed | `bun tools/probe-rpc.ts --public-devnet` checked the full genesis hash, HTTP slot 533131397, WebSocket slot 533131403, and a confirmed transaction with metadata. Probe only. There is no automatic RPC fallback. |
| Browser transport | passed for reads | At 03:02 UTC Chromium used the owner client at `http://localhost:3000` to make six successful cross-origin HTTP requests to public devnet. Genesis, latest blockhash, clock and CPMM at slot 533200612, history, status and metadata for an unrelated finalized transaction matched. A public WebSocket reported slot 533200621. No login or signed write occurred. |
| Raydium | passed for configuration read | CPMM executable and index 0 configuration read at slot 533269309. The pool creation fee was 150,000,000 lamports. Trade rate 2,500 per million, protocol 120,000 and fund 40,000 per million of fees. Creator fee configuration is 2,500 per million, share zero. Actual application and direction must be read from each pool. |
| Selected launch RPC | passed for required reads | Helius devnet HTTP at slot 533269288 returned confirmed transaction metadata and a filtered program scan at 533269291. The configured Helius devnet WebSocket at slot 533269299 acknowledged slot, program and account subscriptions. The previous Alchemy Free endpoint rejected the filtered scan. There is one configured HTTP endpoint. Check actual account allowances before running services. |
| Worker subscription cycle | passed for acknowledgments | At 03:49 UTC, after verifying devnet genesis and reading HTTP slot 533212115, the worker received one idle acknowledgment, 11 active, 11 on reconnect and one back at idle. Reconnecting took 7,389 ms. All four sockets reached `CLOSED`. No push from a deployed mandate was available. |
| CoinGecko Analyst | passed for current access | The operator confirmed [Long Tail sponsor access](https://superteam.fun/earn/listing/long-tail-trading-and-financial-markets-with-coingecko-data/). The [usage endpoint](https://docs.coingecko.com/reference/api-usage) returned `Other`, 500,000 monthly credits, 500 requests per minute and positive remaining credit. The three reference prices were 30, 16 and 19 seconds old. The separate research check returned three pools and 24 hourly candles for each asset. Use [sponsor settings](data-semantics.md#analyst-access) only for confirmed recipients. |
| Privy | passed for local settings | The authenticated settings and public browser configuration agree. Email, Google, external signup and Solana authentication are enabled. The local origin is `http://localhost:3000`. The [client](../apps/web/components/PrivySession.tsx) requests a Solana wallet for users without wallets even though the dashboard default is off. No [optional client ID](https://docs.privy.io/basics/get-started/dashboard/app-clients) was set. A keyless browser fixture exposed the wallet option. Verify live login, wallet creation, prompts and the final HTTPS origin separately. |
| Worker and treasury | blocked | The [signed launch](../artifacts/bootstrap-manifest.json), independent signer bindings and balances for 50 starter claims and the separate relayer passed at 533269340. The private SQLite journal and first signing marker are uninitialized. Check [recovery](worker-runbook.md) before enabling the service. |
| Host | not_checked | Check the actual permanent [Railway Free](https://docs.railway.com/pricing/free-plan) account, outbound access, resource limits, storage/restore, monthly use and spending controls. No upgrade, trial capacity or alternative host assumed. |

After preparing the private launch input and public pins, run `bun tools/probe-worker.ts --read-only` from the repository root. The [operator probe](../tools/probe-worker.ts) uses `SOLANA_RPC_URL` to verify devnet and `SOLANA_WS_URL` for the actual worker subscriptions. It opens four short-lived connections, including a forced disconnect and automatic reconnect. It requires distinct subscription IDs and verifies shutdown. The proposed pool accounts may still be empty. Acknowledgments cannot establish event delivery or remaining quota.

The local worker needs `WORKER_SHARED_SECRET` on both server processes, `WORKER_INTERNAL_URL=http://127.0.0.1:4100` for local access, `DATABASE_PATH` for the initialized SQLite file, `FOLIOCASH_BACKUP_KEY_PATH` for an owner-only 32-byte key outside Git and `FOLIOCASH_BACKUP_DIR` for isolated local recovery tests. A production deployment also needs an independently verified off-volume backup. See [the service-specific settings](deployment.md) and [the template](../.env.example). Do not give web or worker processes the operator environment.

Run `bun run preflight` from the workspace root with the appropriate settings in a private environment or ignored .env.local. It reads configuration, queries providers when configured and exits nonzero when a required integration fails. The opening check is for an unused deployment with all signers stopped. It verifies the SQLite objects against the reviewed migration and binds the unused signing history to the launch budget digest. The output lists missing setting names. Never paste secrets into chat. Keep operator keys outside the project. A successful automated check leaves the explicit account reviews and release gates outstanding.

## Funding measurement

At public slot 533131403 the quoted base fee was 5,000 lamports for a one-signature read-only message. Rent estimates for 82/165/388/821 bytes were 540,750 / 754,475 / 1,328,700 / 2,443,675 lamports respectively. The conservative owner estimate includes the mandate, three source vaults, a recipient ATA, three recreated recovery ATAs and five one-signature fees. No later rent refunds reduce this estimate.

| Line | Lamports |
| --- | ---: |
| Owner lifecycle estimate | 6,635,025 |
| Rounded-up 1.5× native grant | 9,952,538 |
| Grant transaction and up to four ATAs | 3,022,900 |
| Spendable grant budget for 50 claims | 648,771,900 |
| Protected system rent per fee payer | 329,600 |
| Total prefund for the grant treasury | 649,101,500 |
| Three pool creation fees alone | 450,000,000 |

The relayer also needs its own protected rent balance in addition to its fee budget. Full opening coverage is a pre-launch check. Once funds have been used, use the persisted reservations and current balances to assess remaining capacity. The [funding guide](funding.md) separates setup, metadata, lookup table, pool deposits, deployment and relayer amounts. The 67,024-byte release used 173,454,575 lamports for program accounts, a 173,011,675 temporary buffer and 370,000 in fees. The finalized net deployment debit after the buffer refund was 173,824,575 lamports. Recheck each composed message before use. Refresh all rent and fee estimates at launch. Stop grants if the intended owner journey exceeds the 50,000,000 lamport grant cap, any reserve is insufficient or prior transmission is unresolved. Pool depth is independent of funded grant count.

The [budget example](../config/launch-budget.example.json) uses null for unmeasured terms and missing public identities. Runtime validation deliberately rejects it.
