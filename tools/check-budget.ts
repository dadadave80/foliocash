import { readFileSync } from "node:fs";
import { z } from "zod";

const uint = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/)
  .transform(BigInt);
const sha = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .refine((v) => !/^0+$/.test(v));
const service = z.strictObject({
  averageRamBytes: uint,
  peakRamBytes: uint,
  averageCpuMicros: uint,
  egressBytes: uint,
});
const sample = z.strictObject({
  seconds: uint,
  web: service,
  worker: service,
  averageVolumeBytes: uint,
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
  measuredUntil: z.iso.datetime(),
  providerUsageSha256: sha,
  recoveryEvidenceSha256: sha,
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
  const age = now - Date.parse(m.measuredUntil);
  if (!Number.isFinite(age) || age < 0 || age > 7 * 86_400_000)
    reasons.add("MEASUREMENT_AGE");
  for (const name of checks) if (!m.checks[name]) reasons.add(name);
  let duration = 0n,
    ram = 0n,
    cpu = 0n,
    egress = 0n,
    volume = 0n;
  for (const w of m.windows) {
    if (
      w.seconds === 0n ||
      w.averageVolumeBytes === 0n ||
      w.averageVolumeBytes > m.projectedVolumePeakBytes
    )
      reasons.add("INVALID_WINDOW");
    duration += w.seconds;
    volume += w.averageVolumeBytes * w.seconds;
    for (const name of ["web", "worker"] as const) {
      const s = w[name];
      if (s.peakRamBytes < s.averageRamBytes || s.averageCpuMicros > 1_000_000n)
        reasons.add("INVALID_SERVICE_SAMPLE");
      if (s.peakRamBytes >= limit) reasons.add(name + "_RAM_LIMIT");
      ram += s.averageRamBytes * w.seconds;
      cpu += s.averageCpuMicros * w.seconds;
      egress += s.egressBytes;
    }
  }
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
  if (m.browserClosedSeconds <= 600n || m.browserClosedSeconds > duration)
    reasons.add("BROWSER_CLOSED_SOAK");
  if (m.projectedVolumePeakBytes >= limit) reasons.add("VOLUME_LIMIT");
  if (m.backupPeakBytes === 0n || m.backupPeakBytes > 10n * GB)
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
      "Unable to check a hosting measurement. Use --input <hosting-gate.json>.",
    );
    process.exitCode = 1;
  }
}
