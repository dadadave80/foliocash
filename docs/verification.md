# Verification of mandate accounting

The [machine-readable report](../artifacts/proof-status.json) is the authority for the last checked inputs. A passing run uses the label **Lean-checked properties of the translated Rust accounting core.** The report records the Git source revision, SHA-256 of each input, tool versions, theorem types by hash, transitive axiom lists, scope, checks and any CI run URL. A local run has a null CI link. Check `workingProofChanges` and the hashes before associating an uncommitted local run with a published revision.

## What was checked

[Charon and Aeneas](../artifacts/extraction-probe.json) translated the exact [no-std Rust crate](../crates/mandate-core/src/lib.rs) used by the program. The two [generated files](../proofs/FolioCash/Generated) are reproduced from Rust on each check. Extraction omits derived Debug formatting, including a formatter unsupported by the original probe. The path uses no selected Cargo features, proof-only Rust code or hand-written substitute transitions.

The terms, arithmetic and state relations below apply to the generated functions. The outer Aeneas `ok` means the computation returned. The inner Rust `Ok` accepts the operation, and `Err` rejects it. [Totality proofs](../proofs/FolioCash/Properties/Total.lean) establish that the translated operations return a Rust result, including for out-of-range indices or counters. The [characterization theorems](../proofs/FolioCash/Properties/Characterization.lean) establish both directions between successful results and the stated conditions.

| Claim | Entry points for review |
| --- | --- |
| Policy validity includes a positive target, representable target plus surplus, at least one spendable source, and all three canonical floor rules. The validation loop checks each relevant slot and terminates. | [termsExact](../proofs/FolioCash/Properties/Terms.lean), [validatePolicyExact](../proofs/FolioCash/Properties/Total.lean) |
| The floor comparison rejects a zero denominator and compares the two widened products exactly. The maximum product fits u128. A successful checked u64 sum is the ordinary natural-number sum. | [productExact, floorExact, checkedAddExact, ceilingOverflow](../proofs/FolioCash/Properties/Floors.lean) |
| An attempt needs an active, still-short mandate, matching sequence, valid mode and 1–3 legs. Chain time must be strictly before expiry. The last valid slot is inclusive. The start copies the old ledger unchanged and clears the mask and count. | [beginGuards, rejectInvalidStart, rejectExpired, rejectStale](../proofs/FolioCash/Properties/Lifecycle.lean), [startExact](../proofs/FolioCash/Properties/Characterization.lean) |
| Every accepted leg adds its entire positive observed debit to exactly one slot and adds its positive observed credit to raised cash. Source, authorized input, minimum output, fixed rational floor, cap, target plus surplus and the unused source bit are enforced. Counter advancement is exact. | [LegEffect, acceptedLeg, preservesBounds, rejectProtected](../proofs/FolioCash/Properties/Leg.lean), [legExact](../proofs/FolioCash/Properties/Characterization.lean) |
| The loop predicate stops at target, and the inner guard independently rejects further selling. Complete cannot finalize a shortfall. Below target, all declared legs must have run. Successful finalization increments sequence exactly once and leaves spent and raised untouched. | [stopAtTarget](../proofs/FolioCash/Spec.lean), [rejectAfterTarget](../proofs/FolioCash/Properties/Leg.lean), [successfulFinalization, completeShortfall, sequenceOverflow](../proofs/FolioCash/Properties/Modes.lean) |
| For every accepted prefix, the source indices are distinct and raised and spent equal the previous values plus the per-leg sums. For a committed batch, a shortfall implies Patient and Partial, and the same header cannot replay. Any number of successful batches preserves bounds, exact sums and one sequence increment per batch from a bounded starting ledger. | [Applied, Committed, acceptedPrefix, committedBatch, historyExact](../proofs/FolioCash/Properties/Trace.lean) |
| Cancellation preserves raised, spent and sequence. The recovery predicate allows terminal or expired mandates. | [cancelExact, recoveryGate](../proofs/FolioCash/Properties/Lifecycle.lean) |

`Applied` records only executed legs. `Committed` means a successful core transition using one policy throughout. No transaction finality, rollback or token transfer follows from that word. The history statement assumes a bounded starting ledger, which may have nonzero starting amounts. It adds exactly the observed effects supplied by the caller.

[Eight checked examples](../proofs/FolioCash/Properties/Examples.lean) use the same integer basket as [Rust boundary tests](../crates/mandate-core/tests/transitions.rs). They include a Patient receipt of 2 from 3, a two-leg Complete success at 100, Complete failure at 99, an early stop at 105, cap 151 against 150, floor 99 against 100, surplus 106 against 105, slot 900 versus 899, time equal to expiry, stale sequence, protected and invalid indices, and cancellation at maximum sequence. They are synthetic examples. [Rust properties](../crates/mandate-core/tests/properties.rs) add 20,000 arithmetic samples and 1,500 traces of up to 80 steps from [recorded seeds](../test-vectors/core/boundaries.json). These regressions exercise real Rust. The proof correspondence comes from regeneration and source review.

## Program correspondence

The [program Cargo dependency](../programs/foliocash/Cargo.toml) and [wire crate](../crates/mandate-wire/Cargo.toml) import the same local mandate-core crate. The proof checker pins their source and the program wrapper. This part is a source inspection.

1. The [decoder](../crates/mandate-wire/src/lib.rs) limits declared counts, signed leg sizes, indices, repeated sources and zero input. The [entrypoint](../programs/foliocash/src/entrypoint.rs) checks exact account count. Its single Execute arm passes only the declared slice to the processor.
2. [Creation](../programs/foliocash/src/processor/create.rs) calls `validate_policy` with the chain clock, verifies actual deposits and initializes raised, spent and sequence to zero. [Mandate decoding and storage](../crates/mandate-wire/src/state.rs) validate the same terms and accounting. Existing recipient cash and excess vault inventory never initialize an accounting total.
3. [Execute](../programs/foliocash/src/processor/execute.rs) checks the recorded planner and calls `begin` once with the stored policy, accounting, signed header and clock. Group checks precede swaps. Each iteration checks `may_execute_next`. The processor reads the source and recipient before and after the [signed exact-input CPI](../programs/foliocash/src/adapters/raydium_cpmm.rs), propagates failure and uses checked differences. `apply_leg` consumes those observations with the signed leg. Only the successful return of `finalize` reaches `store`. Receipt logging occurs after storage.
4. [Cancellation](../programs/foliocash/src/processor/cancel.rs) requires the owner and stores the result of `cancel`. [Recovery](../programs/foliocash/src/processor/recover.rs) checks the owner and `recovery_allowed`, transfers residual inventory separately and never credits mandate proceeds.

The proofs assume valid authentication, immutable terms throughout the attempt, correct signed inputs and chain time, and observed balance deltas taken from the right accounts. They do not establish provenance of those observations, custody or recovery conservation, DEX correctness, atomic rollback, compiler or SBF correspondence, deployment security or whole-application correctness. The trusted boundary includes Rust normalization, translation and Aeneas models of fixed-width scalars, arrays, control flow, Rust results and loops. Review [runtime evidence](../artifacts/program-local.json) separately.

## Reproduction

Use the [pinned workspace](toolchain-lock.md), Git, Rustup, elan, gh, tar and shasum. Run from the repository root. The setup stages download public toolchain and package assets. The check itself uses the pinned local tools and offline Cargo.

```sh
bun install --frozen-lockfile --ignore-scripts
cargo fetch --locked
bash tools/install-extraction.sh
bun run proof:check
```

The [check script](../tools/check-proof-status.ts) rejects drift in the core, wrapper, generated code, proof files, pins and regressions. It checks binary identities against the pinned archive and verifies each Git dependency in the Lake lock. It runs the nine Rust tests, [regeneration and diff](../tools/extract-core.sh), `lake --wfail build`, the explicit [axiom audit](../proofs/FolioCash/AxiomAudit.lean) and a fresh kernel replay. The audit matches all 64 public theorem statements and their transitive dependencies. This count includes supporting lemmas and examples. It permits only `propext`, `Classical.choice` and `Quot.sound`. In-memory negative checks remove a report, inject an unapproved axiom, alter a conclusion and change independent source hashes. Each altered case must fail.

The release command uses `LEAN_NUM_THREADS=1 lake env leanchecker --verbose --fresh FolioCash.AxiomAudit` from `proofs`. The fresh import graph replay starts in an empty environment. It uses Lean's own kernel. One earlier parallel multi-module invocation exited 139 on the development Mac. The single-graph fresh replay completed successfully with the imported dependencies included.

The `reviewed` group digests use SHA-256 over compact JSON maps of sorted repository paths to SHA-256 digests. `checkedTypes` uses the ordered JSON map of theorem names to normalized elaborated statement hashes and axiom arrays. Review changed Rust, generated definitions, theorem predicates, call sites and audit output before updating the corresponding pins. The report uses **Verification in progress.** until all required checks pass. A pass must match the input hashes at the point it is cited.

The [web verifier](../apps/web/lib/server/verification.ts) also pins a digest over the source inventory, reviewed groups, elaborated type digest, theorem records, ordered check names, correspondence, assumptions and exclusions. Changes to those fields suppress the historical proof label. The check time, run duration and host can change across fresh replays. The release check separately matches the source revision and file contents.
