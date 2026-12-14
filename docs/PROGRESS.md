# FolioCash implementation ledger

Local workspace opened 14 Dec 2026 at 20:42 UTC. The handoff had no Git metadata or application source. The manifest's .env.example was absent. Original research and planning documents are preserved locally. No live mutations, hosting, publication or submission authorized by this ledger.

| Task | Owner | Status | Evidence | Blocker | Next action |
| --- | --- | --- | --- | --- | --- |
| T00 preflight | Lead | blocked | [Read-only preflight](preflight.md) matched devnet HTTP, WS, history, rent and CPMM. Empty settings exited 1. 2 ops tests passed | Analyst, operator RPC, Privy, funded roles and hosting | Rerun configured checks |
| T01 contracts | Lead | verified | [Compatibility record](toolchain-lock.md). Frozen install, typecheck, production provider build, SBF dependency check, 7 Bun and 3 Rust wire tests passed | Live integration separate | Consume shared types without forks |
| T02 core | Lead | in review | 9 Rust tests debug and release, 20k arithmetic cases, 1,500 traces. Clippy and autofixer passed. Source 8ca7cc1 extracted | Independent review underway | Address findings and audit correspondence |
| T03 extraction | Lead | verified | [Extraction probe](../artifacts/extraction-probe.json) matched 8ca7cc1. Lean 4.36.0 --wfail build, 2 theorems, axiom audit and leanchecker passed | Remaining properties tracked under T13 | Continue translated route |
| T04 markets | Lead | in progress | Dry run passed using [recorded public fees](../artifacts/public-devnet-probe.json). Typecheck passed. No live mints or claims | Deployment, accounts, budgets and authorization | Test bootstrap journal, authority and readback |
| T05 custody | Program | in review | 20 local SBF tests incl recovery, authentication and execution. [Validator results](../artifacts/program-local.json) | Live deployment and independent review | Add adversarial token cases |
| T06 execution | Program | in progress | [25 local signed transactions](../artifacts/program-local.json) incl 931-byte setup, 2 CPI rollback, 1 CPI then DEX failure. [Size matrix](../artifacts/transaction-capacity.json) | Live pools and ALT | Add guarded devnet runner |
| T07 SDK | SDK | in review | 23 tests and 684 assertions plus independent reproduction of all four local-validator receipts | Live registry and review | Use in CLI and worker |
| T08 references | Data | in review | 8 tests, 104 assertions. Missing live credential correctly failed | COINGECKO_PRO_API_KEY | Check actual coverage and quota |
| T09 planner | Data | in review | 26 planner/data tests and 2,944 assertions. Reproduced all 7 validator legs, accruals and vault deltas from pinned CPMM SDK | Real launch snapshots | Review sensitivity and evidence collection |
| T10 worker | Worker | pending | — | T07–09 | Verify durable attempts and grants |
| T11 app | Web | pending | — | T07–10 | Verify wallet, review and recovery |
| T12 CLI | SDK | in progress | 9 local CLI tests and 82 assertions incl timeout and restart, exact-byte retry, cancellation and recovery | Funded live identities | Review CLI and run guarded demo |
| T13 proofs | Proof | pending | — | T03 | Check claims, assumptions and source correspondence |
| T14 operations | Lead | pending | — | Live host eligibility | CI, backup and resource checks |
| T15 acceptance | Lead | pending | — | Live and local gates | Audit against ACCEPTANCE_AND_DEMO.md |

Verified rows require reproduced evidence. Local harnesses never certify devnet. Open gates are release blockers even when local tests pass.
