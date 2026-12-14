import { expect, test } from "bun:test";
import { checkBudget } from "../check-budget";

// Synthetic meter readings exercise the calculator only. No provider assertion.
function measured() {
  const service = {
    averageRamBytes: "100000000",
    peakRamBytes: "200000000",
    averageCpuMicros: "10000",
    egressBytes: "500000000",
  };
  return {
    source: "railway-production",
    measuredUntil: "2026-12-14T00:00:00.000Z",
    providerUsageSha256: "1".repeat(64),
    recoveryEvidenceSha256: "2".repeat(64),
    deploymentFingerprint: "3".repeat(64),
    plan: "free",
    recurringCreditMicrousd: "5000000",
    paidUsageDisabled: true,
    browserClosedSeconds: "3600",
    projectedVolumePeakBytes: "200000000",
    backupPeakBytes: "300000000",
    backupMonthlyMicrousd: "100000",
    checks: {
      privateWorker: true,
      privyOrigins: true,
      authenticationBurst: true,
      quoteBurst: true,
      transactionBurst: true,
      browserClosedProgress: true,
      webSocketReconnect: true,
      pendingReconciliation: true,
      restartAndRedeploy: true,
      singleVolumeRestore: true,
      migrationRollback: true,
      quotaAndFundingPause: true,
    },
    windows: [
      {
        seconds: "2592000",
        web: { ...service },
        worker: { ...service },
        averageVolumeBytes: "100000000",
      },
    ],
  };
}
const now = Date.parse("2026-12-14T00:00:00.000Z");

test("monthly projection weights irregular time windows, egress, volume and backup charges exactly", () => {
  const m = measured();
  expect(checkBudget(m, now)).toMatchObject({
    status: "verified",
    projectedMonthlyMicrousd: "2565000",
  });
  const w = m.windows[0];
  m.windows = [
    {
      ...w,
      seconds: "648000",
      web: { ...w.web, averageRamBytes: "200000000" },
    },
    { ...w, seconds: "1944000" },
  ];
  // Extra 25 MB time-weighted RAM and 1 GB combined egress.
  expect(checkBudget(m, now)).toMatchObject({
    status: "verified",
    projectedMonthlyMicrousd: "2865000",
  });
});

test("four dollars is inclusive, a single extra egress byte fails before display rounding", () => {
  const m = measured();
  m.backupMonthlyMicrousd = "1535000";
  expect(checkBudget(m, now)).toMatchObject({
    status: "verified",
    projectedMonthlyMicrousd: "4000000",
  });
  m.windows[0].worker.egressBytes = "500000001";
  expect(checkBudget(m, now)).toMatchObject({
    status: "blocked",
    projectedMonthlyMicrousd: "4000001",
    reasons: ["ABOVE_FOUR_DOLLARS"],
  });
});

test("a trial, paid overage, missing recovery evidence, short soak, stale or over-limit measurements fail", () => {
  const m = measured();
  const blocked = (input: unknown, at = now) =>
    expect(checkBudget(input, at).status).toBe("blocked");
  for (const override of [
    { plan: "trial" },
    { paidUsageDisabled: false },
    { recurringCreditMicrousd: "4999999" },
    { browserClosedSeconds: "600" },
    { checks: { ...m.checks, singleVolumeRestore: false } },
    { checks: { ...m.checks, privyOrigins: false } },
    { projectedVolumePeakBytes: "500000000" },
    { backupPeakBytes: "10000000001" },
    { source: "local-docker" },
    { providerUsageSha256: null },
    { backupMonthlyMicrousd: 1 },
    { backupMonthlyMicrousd: "1.5" },
    { windows: [] },
  ])
    blocked({ ...m, ...override });
  blocked(m, now + 7 * 86_400_000 + 1);
  blocked(m, now - 1);
  blocked(null);
  m.windows[0].worker.peakRamBytes = "500000000";
  blocked(m);
  m.windows[0].worker.peakRamBytes = "499999999";
  expect(checkBudget(m, now).status).toBe("verified");
});
