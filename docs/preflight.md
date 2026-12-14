# Launch readiness

14 December 2026. **Blocked for live integration.** All RPC activity in this report is read-only. [Public RPC sample](../artifacts/public-devnet-probe.json) and [unconfigured operator report](../artifacts/preflight.json) are distinct.

| Gate | Result | Evidence and next action |
| --- | --- | --- |
| Public devnet transport | passed | `bun tools/probe-rpc.ts --public-devnet` checked the full genesis hash, HTTP slot 533131397, WebSocket slot 533131403, and a confirmed transaction with metadata. Probe only. There is no automatic RPC fallback. |
| Raydium | passed for configuration read | CPMM executable and index 0 configuration read at slot 533131401. The pool creation fee was 150,000,000 lamports. Trade rate 2,500 per million, protocol 120,000 and fund 40,000 per million of fees. Creator fee configuration is 2,500 per million, share zero. Actual application and direction must be read from each pool. |
| Selected launch RPC | blocked | Set SOLANA_RPC_URL and SOLANA_WS_URL. Check account quotas separately. Public reachability says nothing about the intended service tier. |
| CoinGecko Analyst | blocked | Set server-only COINGECKO_PRO_API_KEY. Run `bun run data:check-live` and `bun run preflight` for three aggregate observations and [account usage](https://docs.coingecko.com/reference/api-usage). The web app requires visible CoinGecko attribution. |
| Privy | blocked | Configure the 25-character NEXT_PUBLIC_PRIVY_APP_ID expected by the pinned React provider, optional NEXT_PUBLIC_PRIVY_CLIENT_ID, NEXT_PUBLIC_SOLANA_CLUSTER=devnet, NEXT_PUBLIC_APP_URL and PRIVY_APP_SECRET. Check Google, email, external Solana wallet signup, domains, and free-tier use. A settings read alone cannot certify either wallet journey. |
| Worker and treasury | blocked | The runtime needs three private signer paths and the four validated launch files and two independent identity pins from .env.example, WORKER_SHARED_SECRET and private service/database configuration. Runtime keys must be distinct from the operator. The local check verifies signer permissions, key matches and backup settings separately. No treasury addresses or transfer history have been supplied. |
| Host | not_checked | Check the actual permanent [Railway Free](https://docs.railway.com/pricing/free-plan) account, outbound access, resource limits, storage/restore, monthly use and spending controls. No upgrade, trial capacity or alternative host assumed. |

Run `bun run preflight` from the workspace root with the appropriate settings in a private environment or ignored .env.local. It reads configuration, queries providers when configured and exits nonzero when a required integration fails. The output lists missing setting names. Never paste secrets into chat. Keep operator keys outside the project. A successful automated check leaves the explicit account reviews and release gates outstanding.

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

The relayer also needs its own protected rent balance in addition to its fee budget. Full opening coverage is a pre-launch check. Once funds have been used, use the persisted reservations and current balances to assess remaining capacity. The [funding guide](funding.md) separates setup, metadata, lookup table, pool deposits, deployment and relayer amounts. At the 67,024-byte local test size, the public program-account rent estimate was 173,454,575 lamports, plus a separate 173,011,675 temporary buffer estimate. Verify the exact release build and upload fees independently. Recheck each composed message before use. Refresh all rent and fee estimates at launch. Stop grants if the intended owner journey exceeds the 50,000,000 lamport grant cap, any reserve is insufficient or prior transmission is unresolved. Pool depth is independent of funded grant count.

The [budget example](../config/launch-budget.example.json) uses null for unmeasured terms and missing public identities. Runtime validation deliberately rejects it.
