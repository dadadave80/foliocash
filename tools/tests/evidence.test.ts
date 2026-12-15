import { expect, test } from "bun:test";
import {
  bootstrapEvidence,
  browserEvidence,
  deploymentEvidence,
  cliEvidence,
  programEvidence,
  restoreEvidence,
  serviceEvidence,
  workerEvidence,
} from "../evidence/local";
import { verifyPlannerReport } from "../evidence/planner";
import { manifestHash } from "@foliocash/service-auth";
import { DEVNET_GENESIS_HASH, SYSTEM_PROGRAM } from "@foliocash/contracts";
import {
  createBenchmarks,
  digest,
  observePrices,
  parsePrices,
} from "@foliocash/planner";
import { marketFixture } from "../../packages/planner/tests/market";
import { rawResponse } from "../../packages/planner/tests/references";
import { recordCases } from "../record-planner-cases";
import program from "../../artifacts/program-local.json";
import service from "../../artifacts/service-local.json";
import browser from "../../artifacts/browser-local.json";
import worker from "../../artifacts/worker-local.json";
import bootstrap from "../../artifacts/bootstrap-local.json";
import deployment from "../../artifacts/deployment-local.json";
import cli from "../../artifacts/cli-local.json";
import restore from "../../artifacts/restore-local.json";

test("recorded browser sessions require the actual mode, closed browser, payout and complete recovery", () => {
  const { flows } = browserEvidence(browser);
  expect(flows.map((f) => f.ownerTransactions[0].bytes)).toEqual([933, 901]);
  type Browsers = typeof browser;
  const corrupt: ((b: Browsers) => void)[] = [
    (b) => (b.flows[1].genesis = DEVNET_GENESIS_HASH),
    (b) => (b.flows[1].genesis = b.flows[0].genesis),
    (b) => (b.flows[1].mandate.terms.mode = "patient"),
    (b) => (b.flows[0].mandate.recipient = b.flows[0].mandate.owner),
    (b) => (b.flows[0].mandate.recipient = b.flows[1].mandate.owner),
    (b) => (b.flows[0].mandate.recipientAta = b.flows[1].mandate.recipientAta),
    (b) => (b.flows[0].mandate.registryHash = "a".repeat(64)),
    (b) => (b.flows[1].mandate.planner = b.flows[1].mandate.owner),
    (b) => (b.flows[0].mandate.planner = b.flows[0].mandate.recipient),
    (b) => (b.flows[0].programHash = "b".repeat(64)),
    (b) => (b.flows[1].mandate.terms.floors[0].num = "8"),
    (b) => (b.flows[1].mandate.terms.caps[1] = "300000001"),
    (b) => (b.flows[1].mandate.terms.surplus = "7000001"),
    (b) => (b.flows[1].mandate.terms.target = "699999999"),
    (b) => (b.flows[0].ownerCashAfter = b.flows[0].receipt.raisedAfter),
    (b) => (b.flows[0].closedAt = b.flows[0].attemptCreatedAt + 1),
    (b) => (b.flows[0].closedAt = b.flows[0].attemptCreatedAt),
    (b) => (b.flows[0].attemptCreatedAt = b.flows[0].finalizedBy),
    (b) => (b.flows[1].restartAt = Date.parse(b.checkedAt) + 1),
    (b) => (b.flows[1].restartAt = b.flows[1].finalizedBy - 1),
    (b) => (b.flows[1].receipt.slot = b.flows[1].starter.slot),
    (b) => b.flows[0].ownerTransactions.shift(),
    (b) => b.flows[1].ownerTransactions.pop(),
    (b) =>
      (b.flows[1].ownerTransactions[2].signature =
        b.flows[0].starter.signature),
    (b) => (b.flows[0].holdingsAfter[1] = "499999999"),
    (b) => (b.flows[1].holdingsAfter[0] = "0"),
    (b) => {
      const f = b.flows[0];
      f.settlementBefore = "1";
      f.settlementAfter = "99748011";
    },
    (b) => {
      const f = b.flows[0];
      f.settlementAfter =
        f.receipt.raisedAfter =
        f.mandate.accounting.raised =
        f.receipt.legs[0].credit =
          "99748011";
    },
    (b) => (b.flows[0].mandate.accounting.sequence = "2"),
  ];
  for (const mutate of corrupt) {
    const bad = structuredClone(browser);
    mutate(bad);
    expect(() => browserEvidence(bad)).toThrow();
  }
});

test("the retained browser report requires over ten minutes of stale inputs and a sustained pause before execution", () => {
  const report = browserEvidence(browser);
  const quick = structuredClone(report);
  delete quick.flows[0].outage;
  expect(() => browserEvidence(quick)).toThrow("outage rehearsal");
  // The shorter CI path still verifies finality, recipient and worker-independent recovery.
  expect(browserEvidence(quick, false).flows).toHaveLength(2);
  const initial = report.flows[0].outage!;
  for (const change of [
    { startedAt: report.flows[0].closedAt - 1 },
    { restoredAt: initial.startedAt + 600000 },
    { pausedAt: initial.restoredAt },
    { pausedAt: initial.restoredAt - 1 },
    { staleReads: [1, 2, 3].map((n) => initial.startedAt + n) },
    {
      pausedAt: initial.restoredAt - 1,
      staleReads: [3, 2, 1].map((n) => initial.restoredAt - n),
    },
    { staleReads: initial.staleReads.slice(0, 2) },
    { staleReads: [...initial.staleReads].reverse() },
    { observedHeartbeats: 0 },
    { maxHeartbeatAgeMs: 45001 },
    { signedOrReserved: "1" },
    { raised: "1" },
    { firstSlot: initial.lastSlot },
    { lastSlot: report.flows[0].receipt.slot },
    { restoredAt: report.flows[0].attemptCreatedAt + 1 },
  ]) {
    const bad = structuredClone(report);
    Object.assign(bad.flows[0].outage!, change);
    expect(() => browserEvidence(bad)).toThrow();
  }
});

test("operator evidence binds one transfer, the interrupted prefix, activation and the buffer refund", () => {
  const { upload } = deploymentEvidence(deployment);
  expect(upload.rows.length).toBe(72);
  expect(upload.transportAttempts).toBeGreaterThan(upload.submissions);
  expect(upload.transportAttempts).toBe(
    upload.rows.reduce((n, r) => n + r.attempts, 0),
  );
  expect(upload.rows[3].signature).toBe(upload.droppedThenDelivered);
  expect(upload.rows[3].attempts).toBeGreaterThanOrEqual(2);
  expect(upload.rows.map((r) => r.signature)).not.toContain(
    upload.expiredUndelivered,
  );
  expect(upload.rows.reduce((n, t) => n + t.signatures, 0)).toBe(74);
  expect(upload.rows.map((t) => t.bytes).reduce((a, b) => Math.max(a, b))).toBe(
    1232,
  );
  type Report = typeof deployment;
  const mutations: ((d: Report) => void)[] = [
    (d) => (d.genesis = DEVNET_GENESIS_HASH),
    (d) =>
      (d.scope = "Production deployment validated by a synthetic validator"),
    (d) => (d.funding.credits[1].address = SYSTEM_PROGRAM),
    (d) => (d.funding.credits[1].lamports = "720000001"),
    (d) => d.funding.submissions++,
    (d) => (d.funding.grantAfterLamports = "1"),
    (d) => d.upload.interruptedAfter.reverse(),
    (d) => d.upload.submissions++,
    (d) => d.upload.transportAttempts++,
    (d) => Reflect.deleteProperty(d.upload.rows[2], "attempts"),
    (d) => (d.upload.expiredUndelivered = d.upload.rows[2].signature),
    (d) => (d.upload.droppedThenDelivered = d.upload.rows[2].signature),
    ...[0, 1, 5].map((attempts) => (d: Report) => {
      d.upload.transportAttempts += attempts - d.upload.rows[3].attempts;
      d.upload.rows[3].attempts = attempts;
    }),
    (d) => {
      d.upload.transportAttempts -= d.upload.rows[2].attempts;
      d.upload.rows[2].attempts = 0;
    },
    (d) => (d.upload.programData = d.upload.roles.buffer),
    (d) => d.upload.programDataBytes++,
    (d) => (d.upload.rows[2].signature = d.funding.signature),
    (d) => (d.upload.rows[3].name = d.upload.rows[2].name),
    (d) => (d.upload.rows[5].slot = d.upload.rows[4].slot),
    (d) => (d.upload.rows[3].debitLamports = "5001"),
    (d) => d.upload.rows[6].bytes--,
    (d) => (d.upload.rows[0].bytes = 1),
    (d) => (d.upload.rows.at(-1)!.bytes = 1),
    (d) => d.upload.rows[0].signatures--,
    (d) => d.upload.rows.splice(4, 1),
    (d) => (d.upload.activationSlot = d.upload.rows[4].slot),
    (d) => {
      d.upload.bufferRent = String(BigInt(d.upload.bufferRent) + 1n);
      d.upload.rows[0].debitLamports = String(
        BigInt(d.upload.rows[0].debitLamports) + 1n,
      );
      const last = d.upload.rows.at(-1)!;
      last.debitLamports = String(BigInt(last.debitLamports) - 1n);
    },
    (d) =>
      (d.upload.observedDebitLamports = String(
        BigInt(d.upload.observedDebitLamports) + BigInt(d.upload.bufferRent),
      )),
    (d) => (d.upload.bufferClosed = false),
  ];
  for (const mutate of mutations) {
    const bad = structuredClone(deployment);
    mutate(bad);
    expect(() => deploymentEvidence(bad)).toThrow();
  }
});

test("local history checks reject failed receipts, affected rollback state, a missing CPI or a different genesis", () => {
  programEvidence(program);
  for (const mutate of [
    (d: typeof program) => (d.genesis = DEVNET_GENESIS_HASH),
    (d: typeof program) => (d.validatorSha256 = "1".repeat(64)),
    (d: typeof program) => (d.gateSelfTest.validatorSha256 = "2".repeat(64)),
    (d: typeof program) =>
      Reflect.deleteProperty(d.gateSelfTest, "validatorSha256"),
    (d: typeof program) =>
      (d.program.toolchain.validatorSha256 = "0".repeat(64)),
    (d: typeof program) =>
      (d.program.toolchain.validator = "solana-test-validator 3.0.0"),
    (d: typeof program) => (d.program.bootstrapAuthority = d.genesis),
    (d: typeof program) => (d.rows[5].receiptVerified = false),
    (d: typeof program) =>
      (d.gateSelfTest.rows[2].postStateDigest = "9".repeat(64)),
    (d: typeof program) => (d.gateSelfTest.rows[3].successfulSwapCpis = 0),
    (d: typeof program) => (d.gateSelfTest.rows[4].successfulSwapCpis = 1),
    (d: typeof program) =>
      (d.gateSelfTest.rows[0].receipt!.raisedAfter = "99748011"),
    (d: typeof program) => d.gateSelfTest.rows[7].params.legs.pop(),
    (d: typeof program) =>
      (d.gateSelfTest.rows[7].signature = d.gateSelfTest.rows[6].signature),
    (d: typeof program) => d.rows.splice(4, 1),
  ]) {
    const bad = structuredClone(program);
    mutate(bad);
    expect(() => programEvidence(bad)).toThrow();
  }
});

test("reported measurements must match finalized accounting, authorization counts, funding and recovery", () => {
  serviceEvidence(service);
  bootstrapEvidence(bootstrap);
  workerEvidence(worker);
  cliEvidence(cli);
  restoreEvidence(restore);
  const cash = structuredClone(service);
  cash.flows[1].settlementAfter = cash.flows[1].receipt.raisedAfter;
  expect(() => serviceEvidence(cash)).toThrow();
  const prompt = structuredClone(service);
  prompt.flows[1].setup.authorizationCalls = 2;
  expect(() => serviceEvidence(prompt)).toThrow();
  const unknown = structuredClone(worker);
  unknown.starter.progress.stage = "unknown";
  expect(() => workerEvidence(unknown)).toThrow();
  const step = structuredClone(bootstrap);
  step.rows[2].cost = "1";
  expect(() => bootstrapEvidence(step)).toThrow();
  const pending = structuredClone(cli);
  pending.rows[1].finalized = false;
  expect(() => cliEvidence(pending)).toThrow();
  const donation = structuredClone(cli);
  donation.recovery.returned = "100000000";
  expect(() => cliEvidence(donation)).toThrow();
  const stale = structuredClone(restore);
  stale.snapshots[2].finalizedHeight = stale.snapshots[2].lastValidBlockHeight;
  expect(() => restoreEvidence(stale)).toThrow();
});

test("replay binds every case, candidate, rank, snapshot, provider time and fixed launch factor", async () => {
  const now = Date.now();
  const m = await marketFixture({ now }).load();
  const t0 = parsePrices(rawResponse(undefined, now - 60_000), now - 60_000);
  const mapping = createBenchmarks(
    m.registry.sources.map((s) => s.mint),
    t0,
    now - 60_000,
  );
  const launch = observePrices(mapping, t0, now - 60_000);
  const report = { version: 1 };
  const cases = recordCases(m, launch);
  const input = {
    scope:
      "Read-only Solana devnet and CoinGecko quotes. No simulated, submitted or confirmed trades.",
    checkedAt: new Date().toISOString(),
    genesisHash: DEVNET_GENESIS_HASH,
    registry: m.registry.address,
    program: m.registry.programAddress,
    attestedReportHash: manifestHash(report),
    ownerDigest: digest(m.owner),
    balances: m.balances,
    snapshot: m.snapshot,
    unixTimestamp: m.unixTimestamp,
    pools: m.pools,
    mapping,
    references: m.references,
    cases,
    status: "observed",
    executionAndRecovery: "not_checked",
  };
  const replay = (v: unknown) =>
    verifyPlannerReport(v, m.registry, mapping, report, m.owner);
  replay(JSON.parse(JSON.stringify(input)));
  for (const change of [
    (x: typeof input) => (x.references[0].providerUpdatedAt -= 125),
    (x: typeof input) => (x.references[0].factorNum = "9"),
    (x: typeof input) => (x.pools[0].sourceReserve = "2"),
    (x: typeof input) => (x.cases[0].result.candidates[0].quotedNet = "1000"),
    (x: typeof input) => (x.cases[0].sensitivity.topSetChanged = true),
    (x: typeof input) => (x.cases[2].terms.surplus = "0"),
    (x: typeof input) => x.cases.pop(),
    (x: typeof input) => (x.cases[1].result.searchTruncated = true),
    (x: typeof input) =>
      (x.cases[1].result.candidates[0].legs[0].amountIn = "1"),
    (x: typeof input) => (x.attestedReportHash = "0".repeat(64)),
  ]) {
    const changed = structuredClone(input);
    change(changed);
    expect(() => replay(changed)).toThrow();
  }
});

// Mutate individual fields in copies, preserving every other captured value.
function rejectChanges<T>(
  original: T,
  verify: (value: unknown) => unknown,
  changes: ((d: T) => void)[],
) {
  verify(original);
  for (const change of changes) {
    const bad = structuredClone(original);
    change(bad);
    expect(() => verify(bad)).toThrow();
  }
}
test("worker and service journeys require the right receipt, owner action order and returned inventory", () => {
  rejectChanges(worker, workerEvidence, [
    (d) => (d.relayer.limit = "501"),
    (d) => (d.relayer.budgetLamports = "5000001"),
    (d) => (d.relayer.perAttemptLamports = "10001"),
    (d) => (d.attempts[0].position = 2),
    (d) => (d.attempts[1].feeLamports = "10001"),
    (d) => (d.attempts[1].relayerAfter = d.attempts[0].relayerAfter),
    (d) => {
      d.attempts[0].receipt.kind = "complete";
      d.attempts[1].receipt.kind = "partial";
    },
    (d) => {
      d.attempts[1].receipt.sequenceBefore = "1";
      d.attempts[1].receipt.sequenceAfter = "2";
    },
    (d) => (d.attempts[0].receipt.legs[0].debit = "100000001"),
    (d) => (d.attempts[0].receipt.legs[0].sourceIndex = 1),
    (d) => (d.attempts[1].receipt.mandate = d.attempts[0].receipt.mandate),
    (d) => (d.ownerTransactions[5].signatures = 2),
    (d) => Object.assign(d.ownerTransactions[6], { expectedError: "6010" }),
    (d) => (d.ownerTransactions[6].successfulSwapCpis = 1),
    (d) => (d.ownerTransactions[7].name = "recover-patient-1"),
    (d) => (d.ownerTransactions[8].bytes = 1),
    (d) => (d.ownerTransactions[10].localSlot = "1"),
  ]);
  rejectChanges(service, serviceEvidence, [
    (d) =>
      d.ownerTransactions.forEach((row) => {
        if (row.kind === "recover") row.kind = "missed";
      }),
    (d) => (d.ownerTransactions[0].bytes = 400),
    (d) => (d.ownerTransactions[1].kind = "recover"),
    (d) => (d.ownerTransactions[2].returned = "7"),
    (d) => (d.ownerTransactions[4].returned = "0"),
    (d) => (d.ownerTransactions[6].returned = "195592720"),
    (d) => (d.flows[1].setup.lookupTables = 1),
    (d) => (d.flows[0].receipt.slot = "1"),
    (d) => (d.flows[1].receipt.legs[0].debit = "300000001"),
  ]);
});

test("CLI evidence binds the setup and every transaction to the authorized roles, mode and funding", () => {
  rejectChanges(cli, cliEvidence, [
    (d) => (d.rows[0].evidence.planner = d.appPlanner),
    (d) => (d.rows[0].evidence.recipient = d.owner),
    (d) => (d.rows[0].evidence.fundedCaps![0] = "400000000"),
    (d) => (d.rows[1].successfulSwapCpis = 0),
    (d) => (d.rows[2].evidence.transactionError!.InstructionError[0] = "1"),
    (d) => (d.rows[3].evidence.sequence = "2"),
    (d) => (d.rows[6].stage = "failed"),
    (d) => (d.rows[7].action = "recover"),
    (d) => (d.rows[7].lookupTables = 0),
    (d) => (d.rows[7].evidence.receipt!.kind = "partial"),
    (d) => (d.rows[7].payerDebitLamports = "10001"),
    (d) => (d.rows[7].slot = "33"),
    (d) => (d.rows[8].mandate = d.rows[0].mandate),
    (d) => (d.rows[9].evidence.sourceIndex = 2),
    (d) => (d.rows[10].evidence.returned = "0"),
    (d) => (d.rows[10].evidence.closed = false),
    (d) => (d.rows[10].evidence.destination = d.recipient),
    (d) => (d.rows[10].evidence.vaultRefundLamports = "2039279"),
    (d) => (d.rows[11].evidence.recipient = d.owner),
    (d) => (d.rows[12].evidence.raised = "7"),
    (d) => (d.rows[13].evidence.returned = "100000000"),
    (d) => (d.rows[13].evidence.destination = d.owner),
    (d) => (d.recovery.donationSignature = d.rows[0].signature),
    (d) => (d.flows[0].floors[0].num = "0"),
    (d) => (d.flows[0].caps[2] = "1"),
    (d) => (d.flows[1].lifecycle = "cancelled"),
    (d) => (d.flows[1].surplus = "7500001"),
    (d) => (d.flows[1].target = "600000000"),
    (d) => {
      d.journalRestart.reconciled = d.rows[1].signature;
      d.journalRestart.lostReply = d.rows[1].signature;
    },
  ]);
});

test("setup, revoked supply, pool identity, LP custody and treasury must agree with the isolated launch", () => {
  rejectChanges(program, programEvidence, [
    (d) => (d.rows[4].bytes = 899),
    (d) => (d.rows[4].signatures = 2),
    (d) => (d.rows[10].name = "cancel"),
    (d) => (d.gateSelfTest.setup[0].bytes = 931),
  ]);
  rejectChanges(bootstrap, bootstrapEvidence, [
    (d) => d.mints.pop(),
    (d) => Object.assign(d.mints[0], { mintAuthority: d.treasury.relayer }),
    (d) => Object.assign(d.mints[1], { freezeAuthority: d.treasury.relayer }),
    (d) => (d.mints[3].supply = "1"),
    (d) => (d.mints[0].metadata = d.mints[1].metadata),
    (d) => (d.initialPools[1].settlementReserve = "1"),
    (d) => (d.initialPools[2].pool = d.initialPools[0].pool),
    (d) => (d.lps[1].lpOwner = d.treasury.relayer),
    (d) => (d.lps[2].amount = "1"),
    (d) => (d.registryHash = "3".repeat(64)),
    (d) => (d.treasury.sourceBalances[0] = "1"),
    (d) => (d.treasury.nativeLamports = "1"),
    (d) => (d.rows[2].feeLamports = "1"),
    (d) => (d.rows[3].slot = "1"),
    (d) => (d.funding.metadataCosts[1].bytes = 606),
    (d) => (d.holderBurn.supplyAfter = d.mints[0].supply),
    (d) => (d.holderBurn.mint = d.mints[1].address),
  ]);
});
