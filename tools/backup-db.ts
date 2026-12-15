import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { LaunchBudget } from "@foliocash/contracts";
import {
  EvidenceStore,
  deploymentId,
  openDatabase,
} from "../apps/worker/src/db";
import {
  cliArgs,
  digest,
  encryptSnapshot,
  launchBudget,
  privateDirectory,
  publishNew,
  readKey,
  syncFile,
  type Snapshot,
} from "./operations/backup";

type BackupInput = {
  databasePath: string;
  budget: LaunchBudget;
  env?: Record<string, string | undefined>;
  now?: number;
};
export type BackupResult = {
  status: "disabled" | "current" | "saved";
  lastBackupAt: number | null;
  sha256?: string;
  bytes?: number;
  offVolume: boolean;
};
type Receipt = {
  lastBackupAt: number;
  sha256: string;
  bytes: number;
  scope: string;
  offVolume: boolean;
};
const day = 86_400_000;
const active = new Set<string>();

// Explicit operator export. Repeated calls never overwrite the prior evidence.
export async function backupDatabase(input: Snapshot & { output: string }) {
  const dir = privateDirectory(dirname(input.output));
  if (!input.output.endsWith(".fcb")) throw Error("Use an .fcb archive");
  const temp = mkdtempSync(join(dir, ".folio-export-"));
  try {
    const sealed = join(temp, "archive");
    const receipt = await encryptSnapshot(input, sealed);
    publishNew(sealed, join(dir, basename(input.output)));
    return receipt;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Only a dedicated, explicitly configured Railway bucket is a candidate for
// off-volume recovery. Never discover credentials from generic AWS variables.
export function backupDestination(env: Record<string, string | undefined>) {
  const directory = env.FOLIOCASH_BACKUP_DIR;
  const endpoint = env.FOLIOCASH_BACKUP_S3_ENDPOINT;
  const bucket = env.FOLIOCASH_BACKUP_S3_BUCKET;
  const accessKeyId = env.FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID;
  const secretAccessKey = env.FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY;
  if (!endpoint && !bucket && !accessKeyId && !secretAccessKey) {
    if (!directory) throw Error("Backup destination required");
    const dir = privateDirectory(directory);
    return {
      target: dir,
      client: null,
      offVolume: false,
      scratch: dir,
      async save(file: string, name: string, sha256: string) {
        const target = join(dir, name);
        const stat = lstatSync(target, { throwIfNoEntry: false });
        if (
          stat &&
          (!stat.isFile() ||
            stat.nlink !== 1 ||
            stat.uid !== process.getuid?.() ||
            stat.mode & 0o077)
        )
          throw Error("Unsafe rotation slot");
        renameSync(file, target);
        syncFile(dir);
        if ((await digest(target)) !== sha256)
          throw Error("Backup readback failed");
      },
    };
  }
  if (
    directory ||
    endpoint !== "https://t3.storageapi.dev" ||
    !bucket ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !accessKeyId ||
    !secretAccessKey
  )
    throw Error("Incomplete or ambiguous Railway backup settings");
  const client = new Bun.S3Client({
    endpoint: "https://" + bucket + ".t3.storageapi.dev",
    region: "auto",
    virtualHostedStyle: true,
    accessKeyId,
    secretAccessKey,
    sessionToken: "",
    queueSize: 1,
    // Preserve uncertain results for explicit readback before another attempt.
    retry: 0,
  });
  return {
    target: bucket,
    client,
    offVolume: true,
    scratch: tmpdir(),
    async save(file: string, name: string, sha256: string) {
      const target = client.file("foliocash/" + name);
      await target.write(Bun.file(file));
      const hash = createHash("sha256");
      const reader = target.stream().getReader();
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          hash.update(part.value);
        }
      } finally {
        reader.releaseLock();
      }
      if (hash.digest("hex") !== sha256) throw Error("Backup readback failed");
    },
  };
}

// Read-only validation. A successful configuration check cannot attest to remote storage.
export function checkBackupSettings(env: Record<string, string | undefined>) {
  const key = readKey(env.FOLIOCASH_BACKUP_KEY_PATH ?? "");
  key.fill(0);
  const target = backupDestination(env);
  if (env.NODE_ENV === "production" && !target.offVolume)
    throw Error("Production requires verified off-volume backups");
  return { offVolume: target.offVolume, writeReadback: "not_checked" };
}

// The single worker calls this during active operation. A checkpoint is recorded
// only after reading back the complete encrypted object and verifying its digest.
export async function backupIfDue(input: BackupInput): Promise<BackupResult> {
  return rotate(input, "daily");
}

async function rotate(
  input: BackupInput,
  trigger: "daily" | "predeploy",
): Promise<BackupResult> {
  const env = input.env ?? process.env;
  if (
    !Object.entries(env).some(
      ([k, v]) => k.startsWith("FOLIOCASH_BACKUP_") && v,
    )
  )
    return { status: "disabled", lastBackupAt: null, offVolume: false };
  const keyPath = env.FOLIOCASH_BACKUP_KEY_PATH;
  if (!keyPath) throw Error("Backup key required");
  const dest = backupDestination(env);
  const key = readKey(keyPath);
  const scope = createHash("sha256")
    .update(key)
    .update(dest.target)
    .digest("hex");
  key.fill(0);
  const now = input.now ?? Date.now();
  const databasePath = resolve(input.databasePath);
  if (active.has(databasePath)) throw Error("Backup already in progress");
  active.add(databasePath);
  try {
    const db = openDatabase(databasePath, input.budget);
    try {
      const store = new EvidenceStore(db);
      if (store.read("restoreHold") !== undefined)
        throw Error("Restore reconciliation required before rotating backups");
      const previous = store.read<Receipt>("daily_backup");
      if (trigger === "daily" && previous?.scope === scope) {
        if (
          !Number.isSafeInteger(previous.lastBackupAt) ||
          now < previous.lastBackupAt
        )
          throw Error("Invalid backup clock");
        if (now - previous.lastBackupAt < day)
          return {
            status: "current",
            lastBackupAt: previous.lastBackupAt,
            sha256: previous.sha256,
            bytes: previous.bytes,
            offVolume: dest.offVolume,
          };
      }
      const temp = mkdtempSync(join(dest.scratch, ".folio-seal-"));
      try {
        const file = join(temp, "daily.fcb");
        const result = await encryptSnapshot({ ...input, keyPath, now }, file);
        const slot =
          trigger === "daily" ? Math.floor(now / day) % 7 : "predeploy";
        const name =
          "worker-" + deploymentId(input.budget) + "-" + slot + ".fcb";
        await dest.save(file, name, result.sha256);
        store.checkpoint(
          trigger + "_backup",
          { ...result, scope, offVolume: dest.offVolume },
          now,
        );
        return { status: "saved", ...result, offVolume: dest.offVolume };
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  } finally {
    active.delete(databasePath);
  }
}

if (import.meta.main) {
  try {
    const [flag, output, ...rest] = cliArgs();
    const options = {
      databasePath: process.env.DATABASE_PATH ?? "",
      budget: launchBudget(),
      keyPath: process.env.FOLIOCASH_BACKUP_KEY_PATH ?? "",
    };
    if (flag === "--pre-deploy" && output === undefined && !rest.length) {
      const result = await rotate(options, "predeploy");
      if (result.status !== "saved" || result.lastBackupAt === null)
        throw Error();
      console.log(
        JSON.stringify({
          ...result,
          backupUtc: new Date(result.lastBackupAt).toISOString(),
        }),
      );
    } else {
      if (flag !== "--output" || !output || rest.length) throw Error();
      console.log(JSON.stringify(await backupDatabase({ ...options, output })));
    }
  } catch {
    console.error(
      "Backup failed. Check launch identity, private key, database and --pre-deploy destination or unused --output /absolute/path/worker.fcb.",
    );
    process.exitCode = 1;
  }
}
