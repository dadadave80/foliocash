import { createHash } from "node:crypto";
import { LaunchBudgetSchema } from "@foliocash/contracts";
import { z } from "zod";
import {
  BackupReceipt,
  HostingMeasurement,
  checkBudget,
  restoreCapacity,
  retainedBackupBytes,
} from "../check-budget";
import {
  EXPORT_KIND,
  exportJobDigest,
  journalDigest,
} from "../../apps/worker/src/release-export";
import { providerJson } from "./railway-policy";

const target = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .refine((s) => !/^0+$/.test(s));
const host = z.object({
  version: z.literal(1),
  provider: z.literal("Railway Free"),
  status: z.literal("verified"),
  monthlyUsageGateUsd: z.literal("4"),
  additionalInfrastructureSpendUsd: z.literal("0"),
  unverified: z.tuple([]),
  storageProbe: z.object({
    observedAt: z.iso.datetime({ precision: 3 }),
    status: z.literal("verified"),
    targetSha256: target,
    conditionalCreate: z.literal("verified"),
    conflictingWrite: z.literal("rejected"),
    originalReadBack: z.literal(true),
  }),
  volumePreparation: z.object({
    observedAt: z.iso.datetime({ precision: 3 }),
    targetSha256: target,
    providerIdMatched: z.literal(true),
    providerStopped: z.literal(true),
    providerStatus: z.literal("SUCCESS"),
    service: z.literal("worker"),
    receipt: z.object({
      status: z.literal("prepared_empty"),
      owner: z.literal("bun"),
      mode: z.literal("0700"),
      filesystem: z.enum(["ext4", "xfs", "btrfs", "zfs"]),
      installationTargetSha256: target,
      availableBytesBefore: z.string().regex(/^[1-9][0-9]{0,19}$/),
    }),
  }),
});

// A measured restore is useful only on the reviewed launch, bucket and volume.
// No account or credential details belong in the exported evidence.
export function verifiedHosting(
  input: unknown,
  budget: unknown,
  now = Date.now(),
) {
  const h = host.parse(input);
  const { measurement } = z.object({ measurement: z.unknown() }).parse(input);
  const gate = checkBudget(measurement, now);
  if (gate.status !== "verified") throw Error("HOSTING_BLOCKED");
  const m = HostingMeasurement.parse(measurement);
  const { backup } = m.recovery;
  const launchSha256 = launchDigest(budget);
  const prepared = h.volumePreparation;
  const readyAt = Math.max(
    Date.parse(prepared.observedAt),
    Date.parse(h.storageProbe.observedAt),
  );
  if (
    !Number.isFinite(readyAt) ||
    readyAt > Date.parse(m.windows[0].startedAt) ||
    readyAt > backup.lastBackupAt ||
    backup.launchSha256 !== launchSha256 ||
    backup.bucketTargetSha256 !== h.storageProbe.targetSha256 ||
    backup.installationTargetSha256 !== prepared.targetSha256 ||
    prepared.receipt.installationTargetSha256 !== prepared.targetSha256 ||
    m.projectedVolumePeakBytes >= BigInt(prepared.receipt.availableBytesBefore)
  )
    throw Error("HOSTING_TARGET_MISMATCH");
  return m;
}

const envelope = z.strictObject({
  kind: z.literal(EXPORT_KIND),
  releaseSha256: target,
  journalSha256: target,
  jobSha256: target,
  receipt: BackupReceipt,
});
export type PredeployEnvelope = z.infer<typeof envelope>;

function launchDigest(budget: unknown) {
  return createHash("sha256")
    .update(JSON.stringify(LaunchBudgetSchema.parse(budget)))
    .digest("hex");
}

type Settings = Record<string, string | undefined>;
function readExport(env: Settings, fingerprint: string, now: number) {
  const data = env.FOLIOCASH_PREDEPLOY_RECEIPT;
  if (!data || data.length > 2048) throw Error("PRE_DEPLOY_RECEIPT_REQUIRED");
  const evidence = envelope.parse(providerJson(data));
  const age = now - evidence.receipt.lastBackupAt;
  if (
    evidence.releaseSha256 !== fingerprint ||
    !Number.isSafeInteger(now) ||
    age < 0 ||
    age >= 86_400_000
  )
    throw Error("PRE_DEPLOY_EXPORT_MISMATCH");
  return evidence;
}

// Manual verification is also available before a measured service exists.
// This checks receipt provenance against reviewed inputs, never provider state.
export function checkExportBinding(
  input: unknown,
  budget: unknown,
  fingerprint: string,
  installationTargetSha256: string,
  env: Settings,
  now = Date.now(),
) {
  const { volumePreparation: volume, storageProbe: bucket } = host
    .omit({
      status: true,
      unverified: true,
    })
    .parse(input);
  const proof = readExport(env, fingerprint, now);
  const b = proof.receipt;
  if (
    b.lastBackupAt <
      Math.max(Date.parse(volume.observedAt), Date.parse(bucket.observedAt)) ||
    b.launchSha256 !== launchDigest(budget) ||
    b.installationTargetSha256 !== installationTargetSha256 ||
    installationTargetSha256 !== volume.targetSha256 ||
    installationTargetSha256 !== volume.receipt.installationTargetSha256 ||
    b.bucketTargetSha256 !== bucket.targetSha256 ||
    proof.journalSha256 !== journalDigest(env.DATABASE_PATH ?? "") ||
    proof.jobSha256 !==
      exportJobDigest(env.FOLIOCASH_EXPORT_DEPLOYMENT_ID ?? "", proof)
  )
    throw Error("EXPORT_BINDING_MISMATCH");
  return proof.jobSha256;
}

// The protected environment holds the independently reviewed, redacted
// worker receipt. Dispatch supplies just the archive hash and export time.
export function checkPredeployReceipt(
  m: z.infer<typeof HostingMeasurement>,
  env: Record<string, string | undefined>,
  now = Date.now(),
) {
  const evidence = readExport(env, m.deploymentFingerprint, now);
  const b = evidence.receipt;
  const expected = m.recovery.backup;
  if (
    b.lastBackupAt < Date.parse(m.measuredUntil) ||
    [
      expected.sha256,
      m.providerUsageSha256,
      m.recoveryEvidenceSha256,
      m.deploymentFingerprint,
    ].includes(b.sha256) ||
    b.sha256 !== env.PRE_DEPLOY_BACKUP_SHA256 ||
    b.backupUtc !== env.PRE_DEPLOY_BACKUP_UTC ||
    b.launchSha256 !== expected.launchSha256 ||
    b.installationTargetSha256 !== expected.installationTargetSha256 ||
    b.bucketTargetSha256 !== expected.bucketTargetSha256 ||
    retainedBackupBytes(b.bytes) > m.backupPeakBytes ||
    restoreCapacity(m, b.bytes) > m.projectedVolumePeakBytes
  )
    throw Error("PRE_DEPLOY_EXPORT_MISMATCH");
  return evidence;
}
