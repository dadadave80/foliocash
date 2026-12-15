import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";

const uint = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/)
  .transform(BigInt);
const sha = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .refine((v) => !/^0+$/.test(v));
const utc = z.iso.datetime({ precision: 3 }).refine((s) => {
  const t = Date.parse(s);
  return Number.isFinite(t) && new Date(t).toISOString() === s;
});
// FOLIOCB1 stores 28 header bytes and a 16-byte tag around a complete SQLite file.
const envelope = 44;
// Smallest compact schema across SQLite's supported page sizes, plus
// at least one shared memory table during WAL operation.
const minJournal = 20480n;
const minSidecars = 32768n;
const archiveBytes = z
  .int()
  .min(Number(minJournal) + envelope)
  .max(500_000_000)
  .refine((n) => n > envelope && (n - envelope) % 512 === 0);
export const BackupReceipt = z
  .strictObject({
    status: z.literal("saved"),
    lastBackupAt: z.int().positive(),
    sha256: sha,
    bytes: archiveBytes,
    offVolume: z.literal(true),
    backupUtc: utc,
    readbackVerified: z.literal(true),
    launchSha256: sha,
    installationTargetSha256: sha,
    bucketTargetSha256: sha,
  })
  .refine(
    (b) =>
      Date.parse(b.backupUtc) === b.lastBackupAt &&
      new Set([
        b.sha256,
        b.launchSha256,
        b.installationTargetSha256,
        b.bucketTargetSha256,
      ]).size === 4,
  );
const recovery = z.strictObject({
  backup: BackupReceipt,
  restore: z.strictObject({
    lastBackupAt: z.int().positive(),
    bytes: archiveBytes,
    archiveSha256: sha,
    requiresReconciliation: z.literal(true),
    launchSha256: sha,
    bucketTargetSha256: sha,
    installationTargetSha256: sha,
    restoredAt: utc,
  }),
  sidecarPeakBytes: z.string().regex(/^[1-9][0-9]{0,19}$/),
});
// Canonical field order matches the two production receipts. JSON formatting
// and field order imposed by an evidence collector must not change the digest.
export function recoveryEvidenceDigest(value: unknown) {
  return createHash("sha256")
    .update(JSON.stringify(recovery.parse(value)))
    .digest("hex");
}
const service = z.strictObject({
  state: z.enum(["awake", "asleep"]),
  averageRamBytes: uint,
  peakRamBytes: uint,
  averageCpuMicros: uint,
  egressBytes: uint,
});
const sample = z.strictObject({
  startedAt: utc,
  endedAt: utc,
  browserClosed: z.boolean(),
  seconds: uint,
  web: service,
  worker: service,
  averageVolumeBytes: uint,
  peakVolumeBytes: uint,
});
const checks = [
  "privateWorker",
  "privyOrigins",
  "authenticationBurst",
  "quoteBurst",
  "transactionBurst",
  "browserClosedProgress",
  "webSocketReconnect",
  "pendingReconciliation",
  "restartAndRedeploy",
  "singleVolumeRestore",
  "migrationRollback",
  "quotaAndFundingPause",
] as const;
export const HostingMeasurement = z.strictObject({
  source: z.literal("railway-production"),
  measuredUntil: utc,
  providerUsageSha256: sha,
  recoveryEvidenceSha256: sha,
  recovery,
  deploymentFingerprint: sha,
  plan: z.enum(["free", "trial", "other"]),
  recurringCreditMicrousd: uint,
  paidUsageDisabled: z.boolean(),
  browserClosedSeconds: uint,
  projectedVolumePeakBytes: uint,
  backupPeakBytes: uint,
  backupMonthlyMicrousd: uint,
  checks: z.record(z.enum(checks), z.boolean()),
  windows: z.array(sample).min(1).max(10000),
});

const GB = 1_000_000_000n;
const limit = GB / 2n;
const monthSeconds = 30n * 86_400n;
const gate = 4_000_000n;
const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;

// VACUUM INTO can compact a journal. Preserve the whole occupied volume,
// then make room for the new copy and its own WAL and shared memory.
export function restoreCapacity(
  m: z.infer<typeof HostingMeasurement>,
  bytes: number,
) {
  const incoming = BigInt(bytes - envelope);
  const retained = m.windows.reduce(
    (max, w) => (w.peakVolumeBytes > max ? w.peakVolumeBytes : max),
    incoming,
  );
  return retained + incoming + BigInt(m.recovery.sidecarPeakBytes);
}

// Seven daily slots and one pre-deployment slot, plus the opening marker and
// all 500 reserved identities. Rehearsals and object overhead add to this floor.
export function retainedBackupBytes(bytes: number) {
  return 8n * BigInt(bytes) + 501n * 64n;
}

// Meter actual, non-overlapping time windows. Egress is the delta over each
// window, including bucket uploads. RAM and CPU are time-weighted averages.
export function checkBudget(input: unknown, now = Date.now()) {
  const parsed = HostingMeasurement.safeParse(input);
  if (!parsed.success)
    return {
      status: "blocked" as const,
      reasons: ["MISSING_OR_INVALID_MEASUREMENT"],
    };
  const m = parsed.data;
  const reasons = new Set<string>();
  if (
    m.plan !== "free" ||
    !m.paidUsageDisabled ||
    m.recurringCreditMicrousd < 5_000_000n
  )
    reasons.add("PERMANENT_FREE_PLAN_UNVERIFIED");
  const end = Date.parse(m.measuredUntil);
  const oldest = now - 7 * 86_400_000;
  if (!Number.isSafeInteger(now) || end > now || end < oldest)
    reasons.add("MEASUREMENT_AGE");
  const { backup, restore } = m.recovery;
  const { restoredAt } = restore;
  const recoveryDigest = recoveryEvidenceDigest(m.recovery);
  if (
    recoveryDigest !== m.recoveryEvidenceSha256 ||
    new Set([
      m.providerUsageSha256,
      recoveryDigest,
      m.deploymentFingerprint,
      backup.launchSha256,
      backup.installationTargetSha256,
      backup.bucketTargetSha256,
      backup.sha256,
    ]).size !== 7 ||
    backup.lastBackupAt < oldest ||
    backup.lastBackupAt < Date.parse(m.windows[0].startedAt) ||
    backup.lastBackupAt >= Date.parse(restoredAt) ||
    Date.parse(restoredAt) > end ||
    backup.installationTargetSha256 !== restore.installationTargetSha256 ||
    backup.launchSha256 !== restore.launchSha256 ||
    backup.bucketTargetSha256 !== restore.bucketTargetSha256 ||
    restore.lastBackupAt !== backup.lastBackupAt ||
    restore.archiveSha256 !== backup.sha256 ||
    restore.bytes !== backup.bytes
  )
    reasons.add("RECOVERY_EVIDENCE");
  if (
    BigInt(m.recovery.sidecarPeakBytes) < minSidecars ||
    m.projectedVolumePeakBytes < restoreCapacity(m, backup.bytes)
  )
    reasons.add("RESTORE_CAPACITY");
  for (const name of checks) if (!m.checks[name]) reasons.add(name);
  let duration = 0n,
    ram = 0n,
    cpu = 0n,
    egress = 0n,
    volume = 0n;
  let priorEnd: number | undefined,
    closedSeconds = 0n,
    closedEgress = 0n,
    exportTraffic = 0n;
  let closureEnded = false,
    observedForeground = false;
  for (const w of m.windows) {
    const start = Date.parse(w.startedAt),
      stop = Date.parse(w.endedAt);
    if (
      start < oldest ||
      stop > end ||
      (priorEnd !== undefined && start !== priorEnd) ||
      BigInt(stop - start) !== w.seconds * 1000n
    )
      reasons.add("INVALID_WINDOW");
    priorEnd = stop;
    // The timestamp precedes encryption. The subsequent upload can extend
    // into another interval, but it must have ended by the restore.
    if (stop > backup.lastBackupAt && start < Date.parse(restoredAt))
      exportTraffic += w.worker.egressBytes;
    if (
      w.seconds === 0n ||
      w.averageVolumeBytes < minJournal ||
      w.averageVolumeBytes > w.peakVolumeBytes ||
      w.peakVolumeBytes > m.projectedVolumePeakBytes
    )
      reasons.add("INVALID_WINDOW");
    duration += w.seconds;
    volume += w.averageVolumeBytes * w.seconds;
    for (const name of ["web", "worker"] as const) {
      const s = w[name];
      if (
        s.state === "asleep"
          ? s.averageRamBytes !== 0n ||
            s.peakRamBytes !== 0n ||
            s.averageCpuMicros !== 0n ||
            s.egressBytes !== 0n
          : s.averageRamBytes === 0n
      )
        reasons.add("INVALID_SERVICE_SAMPLE");
      if (s.peakRamBytes < s.averageRamBytes || s.averageCpuMicros > 1_000_000n)
        reasons.add("INVALID_SERVICE_SAMPLE");
      if (s.peakRamBytes >= limit) reasons.add(name + "_RAM_LIMIT");
      ram += s.averageRamBytes * w.seconds;
      cpu += s.averageCpuMicros * w.seconds;
      egress += s.egressBytes;
    }
    if (w.browserClosed) {
      if (
        closureEnded ||
        w.worker.state !== "awake" ||
        w.worker.averageCpuMicros === 0n
      )
        reasons.add("BROWSER_CLOSED_SOAK");
      closedSeconds += w.seconds;
      closedEgress += w.worker.egressBytes;
    } else {
      if (closedSeconds > 0n) closureEnded = true;
      if (
        w.web.state === "awake" &&
        w.worker.state === "awake" &&
        w.web.averageCpuMicros > 0n &&
        w.worker.averageCpuMicros > 0n &&
        w.web.egressBytes > 0n
      )
        observedForeground = true;
    }
  }
  if (priorEnd !== end) reasons.add("INVALID_WINDOW");
  if (exportTraffic < BigInt(backup.bytes))
    reasons.add("MISSING_BACKUP_EGRESS");
  if (!observedForeground) reasons.add("MISSING_FOREGROUND_USAGE");
  for (const name of ["web", "worker"] as const) {
    if (
      !m.windows.some(
        (w) => w[name].averageCpuMicros > 0n && w[name].averageRamBytes > 0n,
      ) ||
      !m.windows.some((w) => w[name].egressBytes > 0n)
    )
      reasons.add(name + "_MISSING_USAGE");
  }
  if (duration === 0n)
    return { status: "blocked" as const, reasons: [...reasons] };
  if (
    closedSeconds <= 600n ||
    closedSeconds !== m.browserClosedSeconds ||
    closedEgress === 0n
  )
    reasons.add("BROWSER_CLOSED_SOAK");
  if (m.projectedVolumePeakBytes >= limit) reasons.add("VOLUME_LIMIT");
  if (
    m.backupPeakBytes < retainedBackupBytes(backup.bytes) ||
    m.backupPeakBytes > 10n * GB ||
    m.backupMonthlyMicrousd * GB < 15_000n * m.backupPeakBytes
  )
    reasons.add("BACKUP_CAPACITY");
  // One common denominator avoids rounding a fraction of a cent down across
  // the release threshold. Report the ceiling in millionths of one US dollar.
  const d = duration * GB;
  const cost =
    10_000_000n * ram +
    20_000_000n * cpu * (GB / 1_000_000n) +
    50_000n * egress * monthSeconds +
    150_000n * volume +
    m.backupMonthlyMicrousd * d;
  if (cost > gate * d) reasons.add("ABOVE_FOUR_DOLLARS");
  return {
    status: reasons.size ? ("blocked" as const) : ("verified" as const),
    reasons: [...reasons],
    deploymentFingerprint: m.deploymentFingerprint,
    measuredSeconds: duration.toString(),
    projectedMonthlyMicrousd: ceil(cost, d).toString(),
    limitMicrousd: gate.toString(),
  };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--") args.shift();
    if (args.length === 2 && args[0] === "--recovery-digest") {
      const digest = recoveryEvidenceDigest(
        JSON.parse(readFileSync(args[1], "utf8")),
      );
      console.log(digest);
      process.exit(0);
    }
    if (args.length && (args.length !== 2 || args[0] !== "--input"))
      throw Error();
    const evidence = JSON.parse(
      readFileSync(args[1] ?? "artifacts/hosting-gate.json", "utf8"),
    );
    const result = checkBudget(evidence?.measurement);
    console.log(JSON.stringify(result));
    if (result.status !== "verified") process.exitCode = 1;
  } catch {
    console.error(
      "Unable to check a hosting measurement. Use --input <hosting-gate.json> or --recovery-digest <recovery.json>.",
    );
    process.exitCode = 1;
  }
}
