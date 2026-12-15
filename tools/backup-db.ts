import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { HashSchema, type LaunchBudget } from "@foliocash/contracts";
import { readLaunch } from "@foliocash/service-auth";
import {
  checkDatabaseFile,
  EvidenceStore,
  deploymentId,
  openDatabase,
  provisionedLaunch,
  RETIRED,
} from "../apps/worker/src/db";
import {
  signingPosition,
  verifyHandoffPosition,
} from "../apps/worker/src/attempt-ledger";
import {
  attemptStore,
  boundedBody,
  type InspectableAttemptStore,
} from "../apps/worker/src/attempt-store";
import { installationTarget, verifiedVolume } from "./operations/volume-target";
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
type Environment = Record<string, string | undefined>;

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

// Never discover credentials from generic AWS variables.
function bucketSettings(env: Environment) {
  const endpoint = env.FOLIOCASH_BACKUP_S3_ENDPOINT;
  const bucket = env.FOLIOCASH_BACKUP_S3_BUCKET;
  const accessKeyId = env.FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID;
  const secretAccessKey = env.FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY;
  if (!endpoint && !bucket && !accessKeyId && !secretAccessKey) return null;
  if (
    env.FOLIOCASH_BACKUP_DIR ||
    endpoint !== "https://t3.storageapi.dev" ||
    !bucket ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !accessKeyId ||
    !secretAccessKey
  )
    throw Error("Incomplete or ambiguous Railway backup settings");
  return { endpoint, bucket, accessKeyId, secretAccessKey };
}

export function backupDestination(env: Environment) {
  const remote = bucketSettings(env);
  if (!remote) {
    const directory = env.FOLIOCASH_BACKUP_DIR;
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
  const { bucket, accessKeyId, secretAccessKey } = remote;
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

const pin = HashSchema.refine((v) => !/^0+$/.test(v));
export function productionBackupArgs(args: string[]) {
  const [command, targetFlag, target, previousFlag, previous, ...extra] = args;
  if (
    command !== "--pre-deploy" ||
    targetFlag !== "--target-sha256" ||
    previousFlag !== "--previous-sha256" ||
    extra.length
  )
    throw Error("Invalid production backup arguments");
  return {
    targetSha256: pin.parse(target),
    previousSha256: previous === "none" ? previous : pin.parse(previous),
  };
}

// The pre-deployment receipt identifies this one launch, worker mount and
// bucket. It carries neither the private marker nor the provider identifiers.
export function productionBackupSettings(
  env: Environment,
  budget: LaunchBudget,
  mounts: string,
  uid: number | undefined,
  approvedTarget?: string,
) {
  const launchSha256 = deploymentId(budget);
  const database = env.DATABASE_PATH ?? "";
  const key = env.FOLIOCASH_BACKUP_KEY_PATH ?? "";
  const remote = bucketSettings(env);
  if (
    uid === undefined ||
    !Number.isSafeInteger(uid) ||
    uid <= 0 ||
    launchSha256 !== provisionedLaunch ||
    (env.NEXT_PUBLIC_SOLANA_CLUSTER !== undefined &&
      env.NEXT_PUBLIC_SOLANA_CLUSTER !== "devnet") ||
    dirname(database) !== "/data/worker" ||
    resolve(database) !== database ||
    !database.endsWith(".sqlite") ||
    !isAbsolute(key) ||
    env.FOLIOCASH_BACKUP_KEY_B64 ||
    !remote ||
    !/^[!-~]+$/.test(remote.accessKeyId) ||
    !/^[!-~]+$/.test(remote.secretAccessKey)
  )
    throw Error("Private launch backup settings required");
  const installationTargetSha256 = installationTarget(
    env.RAILWAY_PROJECT_ID ?? "",
    env.RAILWAY_ENVIRONMENT_ID ?? "",
    env.RAILWAY_SERVICE_ID ?? "",
    env.RAILWAY_VOLUME_NAME ?? "",
    env.RAILWAY_VOLUME_ID ?? "",
  );
  const mount = verifiedVolume(
    env,
    mounts,
    approvedTarget ?? installationTargetSha256,
  );
  const bucketTargetSha256 = createHash("sha256")
    .update(
      JSON.stringify([
        "FolioCash:storage-target:v1",
        remote.endpoint,
        remote.bucket,
      ]),
    )
    .digest("hex");
  return { mount, launchSha256, installationTargetSha256, bucketTargetSha256 };
}

type Previous = Pick<Receipt, "bytes" | "sha256">;
// Bind a production predecessor to the verified key, volume and bucket. This
// record alone never permits replacement. The remote GET and ETag must agree.
export function predeployScope(
  key: Buffer,
  target: ReturnType<typeof productionBackupSettings>,
) {
  return createHash("sha256")
    .update(key)
    .update("FolioCash:predeploy:v1:")
    .update(target.launchSha256)
    .update(target.installationTargetSha256)
    .update(target.bucketTargetSha256)
    .digest("hex");
}
export const RECOVERED_EXPORT = "recoveredExport";
// Keep every unresolved hash until a successful readback. An earlier slow
// PUT may win between a later predecessor GET and its conditional request.
const pendingName = (hash: string) => "pendingExport:" + pin.parse(hash);
function predecessor(
  journal: EvidenceStore,
  scope: string,
  approved: string,
  now: number,
) {
  const confirmed = journal.read<Receipt>("predeploy_backup");
  const pending =
    approved === "none"
      ? undefined
      : journal.read<Receipt>(pendingName(approved));
  const restored = journal.read<Receipt>(RECOVERED_EXPORT);
  const audit = journal.read<{
    status: string;
    archiveSha256: string;
    checkedAt: number;
  }>("restoreReview");
  if (
    journal.read("restoreHold") !== undefined ||
    journal.read("restoreQuarantine") !== undefined ||
    journal.read(RETIRED) !== undefined
  )
    throw Error("Backup held");
  if (approved === "none" && confirmed === undefined) return;
  let previous = confirmed;
  if (pending && pending.sha256 === approved) previous = pending;
  if (
    restored &&
    restored.sha256 === approved &&
    audit?.status === "reconciled" &&
    audit.archiveSha256 === approved &&
    Number.isSafeInteger(audit.checkedAt) &&
    audit.checkedAt >= restored.lastBackupAt &&
    audit.checkedAt <= now
  )
    previous = restored;
  if (
    !previous ||
    !pin.safeParse(approved).success ||
    previous.sha256 !== approved ||
    previous.scope !== scope ||
    previous.offVolume !== true ||
    !Number.isSafeInteger(previous.bytes) ||
    previous.bytes <= 44 ||
    previous.bytes > 500_000_000 ||
    !Number.isSafeInteger(previous.lastBackupAt) ||
    previous.lastBackupAt <= 0 ||
    previous.lastBackupAt >= now ||
    (confirmed && previous.lastBackupAt < confirmed.lastBackupAt)
  )
    throw Error("Previous backup requires reconciliation");
  return previous;
}

// Invoked only after the previous ciphertext has matched, immediately before
// PUT. Preserve both possibilities if a successful response never arrives.
export function preparePredeploy(
  journal: EvidenceStore,
  scope: string,
  approved: string,
  next: Pick<Receipt, "bytes" | "sha256" | "lastBackupAt">,
  guard: () => void,
) {
  journal.db
    .transaction(() => {
      guard();
      const prior = predecessor(journal, scope, approved, next.lastBackupAt);
      if (prior)
        journal.checkpoint("predeploy_backup", prior, prior.lastBackupAt);
      journal.checkpoint(
        "pendingExport:latest",
        next.sha256,
        next.lastBackupAt,
      );
      journal.checkpoint(
        pendingName(next.sha256),
        { ...next, scope, offVolume: true },
        next.lastBackupAt,
      );
    })
    .immediate();
}
export function confirmPredeploy(
  journal: EvidenceStore,
  scope: string,
  next: Pick<Receipt, "bytes" | "sha256" | "lastBackupAt">,
  guard: () => void,
) {
  journal.db
    .transaction(() => {
      guard();
      const pending = journal.read<Receipt>(pendingName(next.sha256));
      if (
        !pending ||
        journal.read("pendingExport:latest") !== next.sha256 ||
        pending.sha256 !== next.sha256 ||
        pending.scope !== scope ||
        pending.bytes !== next.bytes ||
        pending.lastBackupAt !== next.lastBackupAt ||
        pending.offVolume !== true
      )
        throw Error("Predeploy intent changed");
      journal.checkpoint("predeploy_backup", pending, next.lastBackupAt);
      journal.db
        .query(
          "DELETE FROM checkpoints WHERE name GLOB 'pendingExport:*' OR name=?",
        )
        .run(RECOVERED_EXPORT);
    })
    .immediate();
}
export function previousPredeploy(
  journal: EvidenceStore,
  scope: string,
  approved: string,
  now: number,
): Previous | undefined {
  const previous = predecessor(journal, scope, approved, now);
  if (previous) return { bytes: previous.bytes, sha256: previous.sha256 };
}

function requireBackupJournal(
  journal: EvidenceStore,
  remote: Pick<InspectableAttemptStore, "offVolume" | "scope">,
) {
  if (
    !remote.offVolume ||
    journal.read(RETIRED) !== undefined ||
    journal.read("restoreHold") !== undefined ||
    journal.read("restoreQuarantine") !== undefined ||
    signingPosition(journal).scope !== remote.scope
  )
    throw Error("Backup journal is held or bound to another destination");
}

export async function verifyBackupMarker(
  journal: EvidenceStore,
  key: Uint8Array,
  remote: Pick<
    InspectableAttemptStore,
    "offVolume" | "scope" | "highest" | "get"
  >,
) {
  requireBackupJournal(journal, remote);
  await verifyHandoffPosition(journal, key, remote);
}

// One conditional PUT and a complete readback. A replacement also requires
// a GET of the authorized predecessor. No ambiguous result is retried.
export async function savePredeployArchive(
  client: Pick<Bun.S3Client, "presign">,
  file: string,
  archive: Pick<Receipt, "lastBackupAt" | "sha256" | "bytes">,
  target: ReturnType<typeof productionBackupSettings>,
  send: (
    url: string,
    init: RequestInit & { decompress: false },
  ) => Promise<Response> = fetch,
  checkSource?: () => void,
  predecessor?: Previous,
  verifySigning?: () => Promise<void>,
) {
  const { lastBackupAt, sha256, bytes } = archive;
  const previous = predecessor === undefined ? undefined : { ...predecessor };
  const { launchSha256, installationTargetSha256, bucketTargetSha256 } = target;
  const name = "foliocash/worker-" + launchSha256 + "-predeploy.fcb";
  const backupUtc = new Date(lastBackupAt).toISOString();
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const original = fstatSync(fd, { bigint: true });
    const unchanged = () => {
      const current = lstatSync(file, { bigint: true });
      if (
        !current.isFile() ||
        current.uid !== BigInt(process.getuid!()) ||
        current.nlink !== 1n ||
        current.mode & 0o077n ||
        current.dev !== original.dev ||
        current.ino !== original.ino ||
        current.size !== BigInt(bytes) ||
        current.ctimeNs !== original.ctimeNs ||
        current.mtimeNs !== original.mtimeNs
      )
        throw Error("Invalid backup archive");
    };
    unchanged();
    if (
      launchSha256 !== provisionedLaunch ||
      !HashSchema.safeParse(installationTargetSha256).success ||
      !HashSchema.safeParse(bucketTargetSha256).success ||
      !HashSchema.safeParse(sha256).success ||
      !Number.isSafeInteger(lastBackupAt) ||
      lastBackupAt < 0 ||
      bytes <= 44 ||
      bytes > 500_000_000 ||
      !Number.isSafeInteger(bytes) ||
      (previous !== undefined &&
        (!verifySigning ||
          !checkSource ||
          !pin.safeParse(previous.sha256).success ||
          previous.sha256 === sha256 ||
          !Number.isSafeInteger(previous.bytes) ||
          previous.bytes <= 44 ||
          previous.bytes > 500_000_000))
    )
      throw Error("Invalid backup archive");
    // Hash and send the same open file description. A replaced path cannot
    // cause an unrelated file to overwrite the only pre-deployment slot.
    const digestBefore = createHash("sha256");
    const buf = Buffer.alloc(65536);
    for (let pos = 0; pos < bytes; ) {
      const length = readSync(
        fd,
        buf,
        0,
        Math.min(bytes - pos, buf.length),
        pos,
      );
      if (!length) throw Error("Invalid backup archive");
      digestBefore.update(buf.subarray(0, length));
      pos += length;
    }
    if (digestBefore.digest("hex") !== sha256)
      throw Error("Invalid backup archive");
    const body = Bun.file(fd);
    let etag: string | null = null;
    for (const stage of ["previous", "upload", "readback"] as const) {
      if (stage === "previous" && !previous) continue;
      const method = stage === "upload" ? "PUT" : "GET";
      let response: Response | undefined;
      try {
        if (method === "PUT") {
          if (previous && !etag) throw Error();
          await verifySigning?.();
        }
        const url = client.presign(name, { method, expiresIn: 300 });
        if (method === "PUT") checkSource?.();
        unchanged();
        response = await send(url, {
          method,
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          decompress: false,
          signal: AbortSignal.timeout(300_000),
          ...(method === "PUT"
            ? {
                body,
                headers: etag ? { "If-Match": etag } : { "If-None-Match": "*" },
              }
            : {}),
        });
        const marker = response.headers.get("x-amz-delete-marker");
        if (
          response.redirected ||
          response.headers.has("x-amz-error-code") ||
          (marker !== null && marker !== "false")
        )
          throw Error();
        if (method === "PUT") {
          if (![200, 201, 204].includes(response.status)) throw Error();
          await boundedBody(response, 0);
          continue;
        }
        const expected = stage === "previous" ? previous! : { sha256, bytes };
        if (
          response.status !== 200 ||
          !response.body ||
          response.headers.has("content-range") ||
          response.headers.has("content-encoding") ||
          response.headers.get("content-length") !== String(expected.bytes)
        )
          throw Error();
        if (stage === "previous") {
          etag = response.headers.get("etag");
          // Only a single strong, quoted entity tag can authorize replacement.
          if (!etag || !/^"[!#-~]{1,512}"$/.test(etag)) throw Error();
        }
        const hash = createHash("sha256");
        let count = 0;
        const reader = response.body.getReader();
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            count += chunk.value.byteLength;
            if (count > expected.bytes) throw Error();
            hash.update(chunk.value);
          }
        } finally {
          reader.releaseLock();
        }
        if (count !== expected.bytes || hash.digest("hex") !== expected.sha256)
          throw Error();
      } catch {
        throw Error("Encrypted backup write or readback unverified");
      } finally {
        void response?.body?.cancel().catch(() => {});
      }
    }
    unchanged();
    return {
      status: "saved" as const,
      lastBackupAt,
      sha256,
      bytes,
      offVolume: true,
      backupUtc,
      readbackVerified: true,
      launchSha256,
      installationTargetSha256,
      bucketTargetSha256,
    };
  } finally {
    closeSync(fd);
  }
}

async function productionPredeploy(
  env: Environment,
  approval: ReturnType<typeof productionBackupArgs>,
) {
  const { budget } = await readLaunch(env, process.cwd());
  const mounts = () => readFileSync("/proc/self/mountinfo", "utf8");
  const target = productionBackupSettings(
    env,
    budget,
    mounts(),
    process.getuid?.(),
    approval.targetSha256,
  );
  const databasePath = env.DATABASE_PATH!;
  const keyPath = env.FOLIOCASH_BACKUP_KEY_PATH!;
  const dir = dirname(databasePath);
  if (
    privateDirectory(dir) !== dir ||
    realpathSync(keyPath).startsWith("/data/")
  )
    throw Error("Private worker directory and independent key required");
  const prior = checkDatabaseFile(databasePath);
  const destination = backupDestination(env);
  if (!destination.client) throw Error("Off-volume storage required");
  const markers = attemptStore(env, target.launchSha256);
  const db = openDatabase(databasePath, budget);
  try {
    const journal = new EvidenceStore(db);
    requireBackupJournal(journal, markers);
    const version = () =>
      db.query<{ data_version: number }, []>("PRAGMA data_version").get()!
        .data_version;
    const before = version();
    const key = readKey(keyPath);
    try {
      function unchanged() {
        const current = checkDatabaseFile(databasePath);
        if (
          verifiedVolume(env, mounts(), target.installationTargetSha256) !==
            target.mount ||
          privateDirectory(dir) !== dir ||
          current.dev !== prior.dev ||
          current.ino !== prior.ino ||
          version() !== before
        )
          throw Error("Worker volume or journal changed");
        readKey(keyPath, key).fill(0);
      }
      const scope = predeployScope(key, target);
      const now = Date.now();
      const previous = previousPredeploy(
        journal,
        scope,
        approval.previousSha256,
        now,
      );
      unchanged();
      const temp = mkdtempSync(join(destination.scratch, ".folio-seal-"));
      try {
        const file = join(temp, "predeploy.fcb");
        const result = await encryptSnapshot(
          { databasePath, budget, keyPath, now },
          file,
          key,
        );
        unchanged();
        const receipt = await savePredeployArchive(
          destination.client,
          file,
          result,
          target,
          fetch,
          () =>
            preparePredeploy(
              journal,
              scope,
              approval.previousSha256,
              result,
              unchanged,
            ),
          previous,
          () => verifyBackupMarker(journal, key, markers),
        );
        confirmPredeploy(journal, scope, result, unchanged);
        return receipt;
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    } finally {
      key.fill(0);
    }
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    const args = cliArgs();
    if (
      process.env.NODE_ENV === "production" ||
      process.env.RAILWAY_SERVICE_ID ||
      process.env.RAILWAY_DEPLOYMENT_ID
    ) {
      if (process.env.NODE_ENV !== "production") throw Error();
      process.umask(0o077);
      console.log(
        JSON.stringify(
          await productionPredeploy(
            { ...process.env },
            productionBackupArgs(args),
          ),
        ),
      );
    } else {
      const [flag, output, ...rest] = args;
      const options = {
        databasePath: process.env.DATABASE_PATH ?? "",
        budget: launchBudget(),
        keyPath: process.env.FOLIOCASH_BACKUP_KEY_PATH ?? "",
      };
      if (flag === "--pre-deploy" && args.length === 1) {
        // A workstation profile can also contain bucket settings. Never use
        // those to replace a protected worker export outside the mounted job.
        if (bucketSettings(process.env)) throw Error();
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
        console.log(
          JSON.stringify(await backupDatabase({ ...options, output })),
        );
      }
    }
  } catch {
    console.error(
      "Backup unconfirmed. Check the launch, private key, journal and destination. For production verify the reviewed target and previous slot before any retry.",
    );
    process.exitCode = 1;
  }
}
