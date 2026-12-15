import { deploymentId } from "../../apps/worker/src/db";
import { b as launch } from "../../apps/worker/tests/fixtures";
import {
  verifiedHosting,
  checkExportBinding,
  checkPredeployReceipt,
} from "../operations/hosting-evidence";
import { expect, test } from "bun:test";
import { checkBudget, recoveryEvidenceDigest } from "../check-budget";
import { createHash, randomUUID } from "node:crypto";
import { exportEnvelope } from "../../apps/worker/src/release-export";

const now = Date.parse("2026-12-14T00:00:00.000Z");
const at = (secondsBefore: number) =>
  new Date(now - secondsBefore * 1000).toISOString();
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Synthetic meter readings exercise the calculator only. No provider assertion.
function measured() {
  const service = {
    state: "awake",
    averageRamBytes: "100000000",
    peakRamBytes: "200000000",
    averageCpuMicros: "10000",
    egressBytes: "25000000",
  };
  const backup = {
    status: "saved",
    lastBackupAt: now - 300000,
    sha256: "4".repeat(64),
    bytes: 127020,
    offVolume: true,
    backupUtc: at(300),
    readbackVerified: true,
    launchSha256: "5".repeat(64),
    installationTargetSha256: "6".repeat(64),
    bucketTargetSha256: "7".repeat(64),
  };
  const recovery = {
    backup,
    restore: {
      lastBackupAt: backup.lastBackupAt,
      bytes: backup.bytes,
      archiveSha256: backup.sha256,
      requiresReconciliation: true,
      launchSha256: backup.launchSha256,
      bucketTargetSha256: backup.bucketTargetSha256,
      installationTargetSha256: backup.installationTargetSha256,
      restoredAt: at(180),
    },
    sidecarPeakBytes: "32768",
  };
  const window = (from: number, to: number, closed: boolean) => ({
    startedAt: at(from),
    endedAt: at(to),
    seconds: String(from - to),
    browserClosed: closed,
    web: { ...service },
    worker: { ...service },
    averageVolumeBytes: "100000000",
    peakVolumeBytes: "105000000",
  });
  return {
    source: "railway-production",
    measuredUntil: "2026-12-14T00:00:00.000Z",
    providerUsageSha256: "1".repeat(64),
    recoveryEvidenceSha256: hash(recovery),
    recovery,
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
    windows: [window(259200, 3600, false), window(3600, 0, true)],
  };
}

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
      seconds: "64800",
      endedAt: at(194400),
      web: { ...w.web, averageRamBytes: "200000000", egressBytes: "75000000" },
      worker: { ...w.worker, egressBytes: "75000000" },
    },
    { ...m.windows[1], startedAt: at(194400), seconds: "194400" },
  ];
  m.browserClosedSeconds = "194400";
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
  m.windows[0].worker.egressBytes = "25000001";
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
    { backupMonthlyMicrousd: "4499" },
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

type Measurement = ReturnType<typeof measured>;
const sleeping = {
  state: "asleep",
  averageRamBytes: "0",
  peakRamBytes: "0",
  averageCpuMicros: "0",
  egressBytes: "0",
};
function shortRun() {
  const m = measured();
  const [open, closed] = m.windows;
  Object.assign(open, {
    startedAt: at(1500),
    endedAt: at(900),
    seconds: "600",
  });
  Object.assign(closed, { startedAt: at(900), endedAt: at(0), seconds: "900" });
  for (const w of m.windows) {
    w.averageVolumeBytes = "200000";
    w.peakVolumeBytes = "200000";
    w.web.egressBytes = "100";
    w.worker.egressBytes = String(m.recovery.backup.bytes);
  }
  m.browserClosedSeconds = "900";
  return m;
}
test("production recovery digests accept reordered receipt fields and reject unmetered restoration", () => {
  const m = shortRun();
  const canonical = hash(m.recovery);
  expect(recoveryEvidenceDigest(m.recovery)).toBe(canonical);
  const unsorted = Object.fromEntries(
    Object.entries(m.recovery.restore).reverse(),
  );
  expect(
    recoveryEvidenceDigest({
      sidecarPeakBytes: m.recovery.sidecarPeakBytes,
      restore: unsorted,
      backup: m.recovery.backup,
    }),
  ).toBe(canonical);
  expect(() =>
    recoveryEvidenceDigest({ ...m.recovery, extra: "unreviewed" }),
  ).toThrow();
  m.windows[0].worker.egressBytes = "200000";
  m.windows[1].worker.egressBytes = "127019";
  expect(checkBudget(m, now).reasons).toContain("MISSING_BACKUP_EGRESS");
  m.windows[1].worker.egressBytes = "127020";
  expect(checkBudget(m, now).status).toBe("verified");
  m.recovery.backup.backupUtc = at(1000);
  m.recovery.backup.lastBackupAt = m.recovery.restore.lastBackupAt =
    now - 1000000;
  m.recovery.restore.restoredAt = at(900);
  m.windows[0].worker.egressBytes = "100";
  m.recoveryEvidenceSha256 = recoveryEvidenceDigest(m.recovery);
  expect(checkBudget(m, now).reasons).toContain("MISSING_BACKUP_EGRESS");
  m.recovery.restore.restoredAt = at(1000);
  m.recoveryEvidenceSha256 = recoveryEvidenceDigest(m.recovery);
  expect(checkBudget(m, now).reasons).toContain("RECOVERY_EVIDENCE");
  m.recovery.backup.backupUtc = at(1700);
  m.recovery.backup.lastBackupAt = m.recovery.restore.lastBackupAt =
    now - 1700000;
  m.recovery.restore.restoredAt = at(1600);
  m.recoveryEvidenceSha256 = recoveryEvidenceDigest(m.recovery);
  expect(checkBudget(m, now).reasons).toContain("RECOVERY_EVIDENCE");
});
test("elapsed time must be fresh, ordered, contiguous and anchored to the final reading", () => {
  const m = shortRun();
  expect(checkBudget(m, now).status).toBe("verified");
  const mutations: ((m: Measurement) => unknown)[] = [
    ({ windows }) => windows.push(windows[1]),
    ({ windows }) => windows.reverse(),
    ({ windows }) => (windows[0].startedAt = at(1501)),
    ({ windows }) =>
      Object.assign(windows[0], { startedAt: at(1501), endedAt: at(901) }),
    ({ windows }) =>
      Object.assign(windows[0], { startedAt: at(1499), endedAt: at(899) }),
    ({ windows }) =>
      Object.assign(windows[0], { seconds: "99999999999999999999" }),
    ({ windows }) =>
      Object.assign(windows[0], { startedAt: at(604801), seconds: "603901" }),
    ({ windows }) =>
      Object.assign(windows[0], { startedAt: at(900), seconds: "0" }),
    ({ windows }) => Object.assign(windows[0], { endedAt: at(1800) }),
    ({ windows }) =>
      Object.assign(windows[0], { startedAt: "2026-12-13T23:35:00.0001Z" }),
    (m) => (m.measuredUntil = at(1)),
    (m) => (m.measuredUntil = at(-1)),
  ];
  for (const mutate of mutations) {
    const m = shortRun();
    mutate(m);
    expect(checkBudget(m, now).status).toBe("blocked");
  }
  expect(checkBudget(m, Number.NaN).status).toBe("blocked");
});
test("duplicated cheap readings cannot dilute an over-budget period or extend browser closure", () => {
  const m = shortRun();
  const [high, low] = m.windows;
  for (const s of [high.web, high.worker])
    s.averageRamBytes = s.peakRamBytes = "425000000";
  expect(checkBudget(m, now).reasons).toContain("ABOVE_FOUR_DOLLARS");
  m.windows.push(low, low);
  m.browserClosedSeconds = "2700";
  expect(checkBudget(m, now).status).toBe("blocked");
  const n = shortRun();
  Object.assign(n.windows[1], { seconds: "301", startedAt: at(301) });
  Object.assign(n.windows[0], { seconds: "1199", endedAt: at(301) });
  n.windows.push(n.windows[1]);
  n.browserClosedSeconds = "602";
  expect(checkBudget(n, now).status).toBe("blocked");
});
test("only one continuous browser-closed interval with a working metered worker counts", () => {
  const m = shortRun();
  const open = m.windows[0],
    closed = m.windows[1];
  closed.web = { ...sleeping };
  expect(checkBudget(m, now).status).toBe("verified");
  m.windows = [
    open,
    { ...closed, endedAt: at(450), seconds: "450" },
    { ...closed, startedAt: at(450), seconds: "450" },
  ];
  expect(checkBudget(m, now).status).toBe("verified");
  m.windows = [
    open,
    { ...closed, endedAt: at(451), seconds: "449" },
    { ...open, startedAt: at(451), endedAt: at(450), seconds: "1" },
    { ...closed, startedAt: at(450), seconds: "450" },
  ];
  m.browserClosedSeconds = "899";
  expect(checkBudget(m, now).status).toBe("blocked");
  const mutations: ((m: Measurement) => unknown)[] = [
    (m) => (m.browserClosedSeconds = "601"),
    (m) => (m.windows[1].browserClosed = false),
    (m) => (m.windows[1].worker = { ...sleeping }),
    (m) => (m.windows[1].worker.averageCpuMicros = "0"),
    (m) => (m.windows[1].worker.egressBytes = "0"),
    (m) => (m.windows[1].worker.state = "asleep"),
    (m) => (m.windows[1].worker.state = "unavailable"),
    (m) => (m.windows[1].web = { ...sleeping, egressBytes: "1" }),
    (m) => (m.windows[1].web = { ...sleeping, averageCpuMicros: "1" }),
    (m) => (m.windows[1].web = { ...sleeping, peakRamBytes: "1" }),
    (m) =>
      Object.assign(m.windows[1].worker, {
        averageRamBytes: "0",
        peakRamBytes: "0",
      }),
    (m) => (m.windows[0].web = { ...sleeping }),
  ];
  for (const mutate of mutations) {
    const n = shortRun();
    mutate(n);
    expect(checkBudget(n, now).status).toBe("blocked");
  }
});
test("off-volume recovery matches the saved bytes, destination, restore hold, time and capacity", () => {
  const mutations: ((m: Measurement) => unknown)[] = [
    (m) => (m.recovery.backup.offVolume = false),
    (m) => (m.recovery.backup.readbackVerified = false),
    (m) => (m.recovery.backup.status = "current"),
    (m) => (m.recovery.backup.backupUtc = at(299)),
    (m) => (m.recovery.restore.archiveSha256 = "8".repeat(64)),
    (m) => (m.recovery.restore.launchSha256 = "9".repeat(64)),
    (m) => (m.recovery.restore.bucketTargetSha256 = "a".repeat(64)),
    (m) => (m.providerUsageSha256 = m.recovery.backup.sha256),
    (m) => (m.providerUsageSha256 = m.deploymentFingerprint),
    (m) => (m.backupPeakBytes = "127020"),
    (m) => (m.backupPeakBytes = String(8 * 127020 + 501 * 64 - 1)),
    (m) => m.recovery.restore.bytes++,
    (m) => m.recovery.restore.lastBackupAt++,
    (m) => (m.recovery.restore.requiresReconciliation = false),
    (m) => (m.recovery.restore.restoredAt = at(360)),
    (m) => (m.recovery.restore.restoredAt = at(-1)),
    (m) => (m.recovery.restore.installationTargetSha256 = "8".repeat(64)),
    (m) => (m.recovery.sidecarPeakBytes = "0"),
    (m) => (m.recovery.backup.bytes = m.recovery.restore.bytes = 1),
    (m) => (m.backupPeakBytes = "127019"),
    (m) => (m.projectedVolumePeakBytes = "359743"),
    (m) => (m.windows[1].peakVolumeBytes = "199999"),
    (m) => (m.windows[0].averageVolumeBytes = "1"),
    (m) => (m.recovery.backup.bytes = m.recovery.restore.bytes = 556),
    (m) => (m.recovery.sidecarPeakBytes = "1"),
    (m) => {
      for (const w of m.windows)
        w.peakVolumeBytes = w.averageVolumeBytes = "440000000";
      m.projectedVolumePeakBytes = "441000000";
      m.recovery.backup.bytes = m.recovery.restore.bytes = 149999660;
    },
    (m) => (m.providerUsageSha256 = hash(m.recovery)),
  ];
  for (const mutate of mutations) {
    const m = shortRun();
    mutate(m);
    m.recoveryEvidenceSha256 = hash(m.recovery);
    expect(checkBudget(m, now).status).toBe("blocked");
  }
  const m = shortRun();
  m.backupPeakBytes = String(8 * 127020 + 501 * 64);
  m.projectedVolumePeakBytes = "359744";
  expect(checkBudget(m, now).status).toBe("verified");
  m.recovery.sidecarPeakBytes = "32767";
  expect(checkBudget(m, now).status).toBe("blocked");
});

function reviewed() {
  const m = shortRun();
  m.recovery.restore.launchSha256 = m.recovery.backup.launchSha256 =
    deploymentId(launch);
  m.recoveryEvidenceSha256 = hash(m.recovery);
  const prep = m.recovery.restore.installationTargetSha256;
  return {
    version: 1,
    status: "verified",
    provider: "Railway Free",
    unverified: [] as string[],
    additionalInfrastructureSpendUsd: "0",
    monthlyUsageGateUsd: "4",
    measurement: m,
    storageProbe: {
      observedAt: at(2200),
      status: "verified",
      targetSha256: m.recovery.backup.bucketTargetSha256,
      conditionalCreate: "verified",
      conflictingWrite: "rejected",
      originalReadBack: true,
    },
    volumePreparation: {
      observedAt: at(1800),
      targetSha256: prep,
      providerStatus: "SUCCESS",
      providerIdMatched: true,
      providerStopped: true,
      service: "worker",
      receipt: {
        status: "prepared_empty",
        owner: "bun",
        mode: "0700",
        filesystem: "ext4",
        installationTargetSha256: prep,
        availableBytesBefore: "444080128",
      },
    },
  };
}
test("the protected release pins the actual launch, prepared storage and successful recovery", () => {
  const r = reviewed();
  expect(verifiedHosting(r, launch, now).recovery.backup.launchSha256).toBe(
    deploymentId(launch),
  );
  const mutations: ((r: ReturnType<typeof reviewed>) => unknown)[] = [
    (r) => (r.status = "blocked"),
    (r) => r.unverified.push("cost"),
    (r) => (r.storageProbe.targetSha256 = "1".repeat(64)),
    (r) => (r.storageProbe.originalReadBack = false),
    (r) => (r.volumePreparation.providerIdMatched = false),
    (r) => (r.volumePreparation.observedAt = at(1499)),
    (r) => (r.storageProbe.observedAt = at(1499)),
    (r) => (r.volumePreparation.receipt.owner = "root"),
    (r) => (r.volumePreparation.receipt.mode = "0777"),
    (r) => (r.volumePreparation.receipt.filesystem = "tmpfs"),
    (r) => (r.volumePreparation.targetSha256 = "2".repeat(64)),
    (r) =>
      (r.volumePreparation.receipt.installationTargetSha256 = "3".repeat(64)),
    (r) =>
      (r.volumePreparation.receipt.availableBytesBefore =
        r.measurement.projectedVolumePeakBytes),
    (r) => {
      r.measurement.recovery.backup.launchSha256 = "a".repeat(64);
      r.measurement.recoveryEvidenceSha256 = hash(r.measurement.recovery);
    },
  ];
  for (const mutate of mutations) {
    const bad = reviewed();
    mutate(bad);
    expect(() => verifiedHosting(bad, launch, now)).toThrow();
  }
});
test("first-start receipt verification needs a current export from this exact job, journal, build and prepared storage", () => {
  const r = reviewed();
  const host = {
    ...r,
    status: "blocked",
    unverified: ["production measurement"],
    measurement: null,
  };
  const path = "/data/worker/recovered.sqlite";
  const id = randomUUID();
  const release = r.measurement.deploymentFingerprint;
  const target = r.volumePreparation.targetSha256;
  const receipt = {
    ...r.measurement.recovery.backup,
    status: "saved",
    offVolume: true,
    readbackVerified: true,
  } as const;
  const proof = exportEnvelope(id, path, release, receipt);
  const env = {
    FOLIOCASH_PREDEPLOY_RECEIPT: JSON.stringify(proof),
    FOLIOCASH_EXPORT_DEPLOYMENT_ID: id,
    DATABASE_PATH: path,
  };
  const verify = (changed = {}, time = now, storage: unknown = host) =>
    checkExportBinding(
      storage,
      launch,
      release,
      target,
      { ...env, ...changed },
      time,
    );
  expect(verify()).toBe(proof.jobSha256);
  expect(() => verifiedHosting(host, launch, now)).toThrow();
  expect(() => verify({}, receipt.lastBackupAt - 1)).toThrow();
  expect(() => verify({}, receipt.lastBackupAt + 86400000)).toThrow();
  expect(() =>
    checkExportBinding(host, launch, release, "a".repeat(64), env, now),
  ).toThrow();
  for (const options of [
    { FOLIOCASH_EXPORT_DEPLOYMENT_ID: randomUUID() },
    { FOLIOCASH_EXPORT_DEPLOYMENT_ID: undefined },
    { DATABASE_PATH: "/data/worker/original.sqlite" },
    { DATABASE_PATH: undefined },
    ...[
      receipt,
      { ...proof, jobSha256: "2".repeat(64) },
      exportEnvelope(id, path, "c".repeat(64), receipt),
      ...[
        { bucketTargetSha256: "3".repeat(64) },
        { installationTargetSha256: "8".repeat(64) },
        { launchSha256: "a".repeat(64) },
        { readbackVerified: false },
        { offVolume: false },
        { bytes: 0 },
      ].map((patch) =>
        exportEnvelope(id, path, release, { ...receipt, ...patch }),
      ),
    ].map((x) => ({ FOLIOCASH_PREDEPLOY_RECEIPT: JSON.stringify(x) })),
  ])
    expect(() => verify(options)).toThrow();
  for (const storage of [
    { ...host, storageProbe: { ...host.storageProbe, observedAt: at(0) } },
    { ...host, storageProbe: { ...host.storageProbe, status: "pending" } },
    {
      ...host,
      volumePreparation: { ...host.volumePreparation, providerStopped: false },
    },
    {
      ...host,
      volumePreparation: {
        ...host.volumePreparation,
        targetSha256: "9".repeat(64),
      },
    },
  ])
    expect(() => verify({}, now, storage)).toThrow();
});

test("dispatch parameters alone cannot attest to the latest backup or to another deployment", () => {
  const r = reviewed();
  const m = verifiedHosting(r, launch, now);
  const receipt = {
    ...r.measurement.recovery.backup,
    lastBackupAt: now,
    backupUtc: at(0),
    sha256: "8".repeat(64),
  };
  const id = randomUUID();
  const proof = exportEnvelope(
    id,
    "/data/worker/journal.sqlite",
    m.deploymentFingerprint,
    {
      ...receipt,
      status: "saved",
      offVolume: true,
      readbackVerified: true,
    } as const,
  );
  const env = {
    PRE_DEPLOY_BACKUP_SHA256: receipt.sha256,
    PRE_DEPLOY_BACKUP_UTC: receipt.backupUtc,
    FOLIOCASH_PREDEPLOY_RECEIPT: JSON.stringify(proof),
  };
  expect(checkPredeployReceipt(m, env, now)).toEqual(proof);
  for (const override of [
    { FOLIOCASH_PREDEPLOY_RECEIPT: undefined },
    ...[
      receipt,
      { ...proof, extra: true },
      { ...proof, kind: "measurement" },
      { ...proof, releaseSha256: "5".repeat(64) },
      { ...proof, jobSha256: "0".repeat(64) },
      { ...proof, journalSha256: null },
    ].map((x) => ({ FOLIOCASH_PREDEPLOY_RECEIPT: JSON.stringify(x) })),
    {
      FOLIOCASH_PREDEPLOY_RECEIPT: JSON.stringify(proof).replace(
        '"offVolume":true',
        '"offVolume":false,"offVolume":true',
      ),
    },
    { PRE_DEPLOY_BACKUP_SHA256: "4".repeat(64) },
    { PRE_DEPLOY_BACKUP_UTC: at(59) },
    ...[
      { installationTargetSha256: "c".repeat(64) },
      { bucketTargetSha256: "d".repeat(64) },
      { launchSha256: "e".repeat(64) },
      { offVolume: false },
      { readbackVerified: false },
      { bytes: 300000 * 512 + 44 },
      { bytes: 80000 * 512 + 44 },
      { sha256: m.providerUsageSha256 },
      { status: "current" },
      { bytes: 1 },
      { sha256: r.measurement.recovery.backup.sha256 },
      { backupUtc: at(200), lastBackupAt: now - 200000 },
      { backupUtc: at(1), lastBackupAt: now - 1000 },
    ].map((fields) => {
      const x = { ...receipt, ...fields };
      return {
        PRE_DEPLOY_BACKUP_SHA256: x.sha256,
        PRE_DEPLOY_BACKUP_UTC: x.backupUtc,
        FOLIOCASH_PREDEPLOY_RECEIPT: JSON.stringify({ ...proof, receipt: x }),
      };
    }),
  ])
    expect(() =>
      checkPredeployReceipt(m, { ...env, ...override }, now),
    ).toThrow();
  for (const t of [now + 86400000, receipt.lastBackupAt - 1, Number.NaN])
    expect(() => checkPredeployReceipt(m, env, t)).toThrow();
  expect(() =>
    checkPredeployReceipt(m, env, receipt.lastBackupAt + 86399999),
  ).not.toThrow();
});

test("a larger predeploy backup must fit on the already occupied volume alongside the previous database", () => {
  const r = reviewed();
  for (const w of r.measurement.windows)
    w.peakVolumeBytes = w.averageVolumeBytes = "440000000";
  r.measurement.projectedVolumePeakBytes = "441000000";
  r.measurement.backupPeakBytes = "1500000000";
  const m = verifiedHosting(r, launch, now);
  const receipt = {
    ...r.measurement.recovery.backup,
    lastBackupAt: now,
    backupUtc: at(0),
    sha256: "a".repeat(64),
  };
  const checkSize = (bytes: number) =>
    checkPredeployReceipt(
      m,
      {
        PRE_DEPLOY_BACKUP_SHA256: receipt.sha256,
        PRE_DEPLOY_BACKUP_UTC: receipt.backupUtc,
        FOLIOCASH_PREDEPLOY_RECEIPT: JSON.stringify(
          exportEnvelope(
            randomUUID(),
            "/data/worker/journal.sqlite",
            m.deploymentFingerprint,
            { ...receipt, status: "saved", bytes },
          ),
        ),
      },
      now,
    );
  const fits = Math.floor((1_000_000 - 32768) / 512) * 512 + 44;
  expect(() => checkSize(fits)).not.toThrow();
  expect(() => checkSize(fits + 512)).toThrow("PRE_DEPLOY_EXPORT_MISMATCH");
  expect(() => checkSize(149999660)).toThrow("PRE_DEPLOY_EXPORT_MISMATCH");
});
