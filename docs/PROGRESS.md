# FolioCash implementation ledger

Local workspace opened 14 Dec 2026 at 20:42 UTC. The handoff had no Git metadata or application source. The manifest's .env.example was absent. Original research and planning documents are preserved locally. No live mutations, hosting, publication or submission authorized by this ledger.

| Task | Owner | Status | Evidence | Blocker | Next action |
| --- | --- | --- | --- | --- | --- |
| T00 preflight | Lead | blocked | [Read-only preflight](preflight.md) matched devnet HTTP, WS, history, rent and CPMM. Empty settings exited 1. 2 ops tests passed | Analyst, operator RPC, Privy, funded roles and hosting | Rerun configured checks |
| T01 contracts | Lead | verified | [Compatibility record](toolchain-lock.md). Frozen install, typecheck, production provider build, SBF dependency check, 7 Bun and 3 Rust wire tests passed | Live integration separate | Consume shared types without forks |
| T02 core | Lead + SDK review | verified | Tests debug/release and Clippy passed, 20k arithmetic cases and 1,500 traces. Independent review and rerun of 12 core/wire tests passed | Caller must preserve the authenticated policy throughout | Track correspondence under T13 |
| T03 extraction | Lead | verified | [Extraction probe](../artifacts/extraction-probe.json) matched 8ca7cc1. Lean 4.36.0 --wfail build, 2 theorems, axiom audit and leanchecker passed | Remaining properties tracked under T13 | Continue translated route |
| T04 markets | Lead + Program review | in review | Bootstrap and authentication tests passed 13/13. Independent retest verified separate environment program and authority pins. Re-signed replacement bundles rejected | Devnet identities, supplies, funding and authorization | Verify serial 750-unit launch capacity and publish funding instructions locally |
| T05 custody | Program + SDK review | in review | 22 Mollusk tests, [25 validator transactions](../artifacts/program-local.json), independent source review and offline rerun passed | Deployed binary and registry readback | Verify authenticated release build |
| T06 execution | Program + SDK review | in review | [25 validator transactions and 8 probes](../artifacts/program-local.json). 6 gate tests. [Setup](../artifacts/transaction-capacity.json) 899 B same-owner and 931 B distinct recipient | Real launch markets and ALT | Run guarded execution probes on approved deployment |
| T07 SDK | SDK | in review | 23 tests and 684 assertions plus independent reproduction of all four local-validator receipts | Live registry and review | Use in CLI and worker |
| T08 references | Data | in review | 8 tests, 104 assertions. Missing live credential correctly failed | COINGECKO_PRO_API_KEY | Check actual coverage and quota |
| T09 planner | Data | in review | 26 planner/data tests and 2,944 assertions. Reproduced all 7 validator legs, accruals and vault deltas from pinned CPMM SDK | Real launch snapshots | Review sensitivity and evidence collection |
| T10 worker | Lead | in progress | [Local integration](../artifacts/worker-local.json) finalized a grant and both modes after 3 hard stops. All four vaults recovered offline from worker. Two-connection reservation tests passed | Live funds, RPC and operators | Check private API, automatic scheduler, stale states |
| T11 app | Web + lead API | in progress | 9 client tests/110 assertions, 4 API, 5 Privy verifier tests. Inspected planner at 1440 light, 390 dark. Both themes and signed-out draft | Live Privy paths and devnet | Check review, recovery and browser journeys |
| T12 CLI | SDK + lead | in review | 10 CLI tests incl 1-lamport budget shortfall on existing recipient ATA, reconciliation and recovery passed. CLI now reserves recreation rent | Funded separate identities | Verify independent client with live registry |
| T13 proofs | Proof + Program review | verified | [Translated Rust proof](../artifacts/proof-status.json) at 0bf3e12, clean proof inputs. 64 statements, 52 hashes, independent review, fresh single-thread kernel replay and audit passed | Local check, CI pending. No whole-program proof | Repeat on changes to reviewed inputs |
| T14 operations | Operations + lead | in progress | 9 operations tests and 100 assertions. Production web container /api/healthz 200. Encrypted restore preserves a durable reconciliation hold | Free-host eligibility and measured usage | Smoke-test both containers together |
| T15 acceptance | Lead | pending | — | Live and local gates | Audit against ACCEPTANCE_AND_DEMO.md |

Verified rows require reproduced evidence. Local harnesses never certify devnet. Open gates are release blockers even when local tests pass.
