# FolioCash implementation ledger

Local workspace opened 14 Dec 2026 at 20:42 UTC. The handoff had no Git metadata or application source. The manifest's .env.example was absent. Original research and planning documents are preserved locally. No live mutations, hosting, publication or submission authorized by this ledger.

| Task | Owner | Status | Evidence | Blocker | Next action |
| --- | --- | --- | --- | --- | --- |
| T00 preflight | Lead | blocked | Public devnet getGenesisHash matched the full protocol value at 20:53 UTC. No operator settings supplied | Provider access, devnet resources, host eligibility | Add read-only capability and budget checks |
| T01 contracts | Lead | verified | [Compatibility record](toolchain-lock.md). Frozen install, typecheck, production provider build, SBF dependency check, 7 Bun and 3 Rust wire tests passed | Live integration separate | Consume shared types without forks |
| T02 core | Lead | in progress | Types and error codes fixed in Rust | — | Test pure transitions |
| T03 extraction | Proof | pending | Charon, Aeneas and opam absent from PATH | T02 source | Probe actual crate with pinned tools |
| T04 markets | Lead | pending | — | Live prerequisites | Guarded dry run and readback |
| T05 custody | Program | pending | — | T01–02 | Exercise vault lifecycle locally |
| T06 execution | Program | pending | — | T05, markets | Test actual effects, rollback and capacity |
| T07 SDK | SDK | pending | — | T01 | Check all five builders and readers |
| T08 references | Data | pending | — | T01, live key | Test exact parsing and provider age |
| T09 planner | Data | pending | — | T07–08 | Compare fee-aware plans |
| T10 worker | Worker | pending | — | T07–09 | Verify durable attempts and grants |
| T11 app | Web | pending | — | T07–10 | Verify wallet, review and recovery |
| T12 CLI | SDK | pending | — | T07 | Exercise public SDK independently |
| T13 proofs | Proof | pending | — | T03 | Check claims, assumptions and source correspondence |
| T14 operations | Lead | pending | — | Live host eligibility | CI, backup and resource checks |
| T15 acceptance | Lead | pending | — | Live and local gates | Audit against ACCEPTANCE_AND_DEMO.md |

Verified rows require reproduced evidence. Local harnesses never certify devnet. Open gates are release blockers even when local tests pass.
