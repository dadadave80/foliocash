import { createHash } from "node:crypto";
import { z } from "zod";
import { HashSchema } from "@foliocash/contracts";

const pin = HashSchema.refine((s) => !/^0+$/.test(s));
const hash = (fields: unknown[]) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");

export type ExportReceipt = {
  status: "saved";
  lastBackupAt: number;
  backupUtc: string;
  sha256: string;
  bytes: number;
  offVolume: boolean;
  readbackVerified: boolean;
  launchSha256: string;
  installationTargetSha256: string;
  bucketTargetSha256: string;
};

type Environment = Record<string, string | undefined>;
export function requiresExport(env: Environment) {
  return (
    env.NODE_ENV === "production" ||
    env.RAILWAY_SERVICE_ID !== undefined ||
    env.RAILWAY_DEPLOYMENT_ID !== undefined ||
    env.FOLIOCASH_RESUME_EXPORT_SHA256 !== undefined
  );
}

export function missingExportPin(env: Environment) {
  return (
    requiresExport(env) &&
    !pin.safeParse(env.FOLIOCASH_RESUME_EXPORT_SHA256).success
  );
}

export const EXPORT_FENCE = "releaseExport";
export const EXPORT_KIND = "foliocash-predeploy-v1";
export function journalDigest(path: string) {
  if (!/^\/data\/worker\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.sqlite$/.test(path))
    throw Error("Invalid release journal");
  return hash(["FolioCash:journal:v1", path]);
}

export function deploymentDigest(id: string) {
  return hash(["FolioCash:deployment:v1", z.uuid().lowercase().parse(id)]);
}

export type ExportBinding = {
  releaseSha256: string;
  journalSha256: string;
  receipt: ExportReceipt;
};
// Project only the reviewed fields. JSON property order is not significant.
// A protected receipt is required. This digest identifies a job, not a signature.
export function exportJobDigest(id: string, binding: ExportBinding) {
  const b = binding.receipt;
  return hash([
    EXPORT_KIND,
    deploymentDigest(id),
    pin.parse(binding.releaseSha256),
    pin.parse(binding.journalSha256),
    b.status,
    b.lastBackupAt,
    b.backupUtc,
    b.sha256,
    b.bytes,
    b.offVolume,
    b.readbackVerified,
    b.launchSha256,
    b.installationTargetSha256,
    b.bucketTargetSha256,
  ]);
}

export function exportEnvelope<T extends ExportReceipt>(
  id: string,
  path: string,
  releaseSha256: string,
  receipt: T,
) {
  const binding = {
    releaseSha256,
    journalSha256: journalDigest(path),
    receipt,
  };
  return {
    kind: EXPORT_KIND,
    jobSha256: exportJobDigest(id, binding),
    ...binding,
  } as const;
}
