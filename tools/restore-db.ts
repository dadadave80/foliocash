import { Database } from "bun:sqlite";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { HashSchema, type LaunchBudget } from "@foliocash/contracts";
import { readLaunch } from "@foliocash/service-auth";
import { EXPORT_FENCE } from "../apps/worker/src/release-export";
import {
  checkDatabaseFile,
  deploymentId,
  EvidenceStore,
  RETIRED,
} from "../apps/worker/src/db";
import {
  HANDOFF_ORIGIN,
  openingMarker,
  signingPosition,
} from "../apps/worker/src/attempt-ledger";
import {
  attemptStore,
  type InspectableAttemptStore,
} from "../apps/worker/src/attempt-store";
import {
  productionBackupSettings,
  predeployScope,
  RECOVERED_EXPORT,
} from "./backup-db";
import {
  cliArgs,
  decryptSnapshot,
  digest,
  launchBudget,
  privateDirectory,
  publishNew,
  readKey,
  syncFile,
} from "./operations/backup";

const sidecars = ["-wal", "-shm", "-journal"];
function requireNoSidecars(file: string) {
  for (const suffix of sidecars) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false }))
      throw Error("Restore requires a new, unused database path");
  }
}
function requireUnused(file: string) {
  if (lstatSync(file, { throwIfNoEntry: false }))
    throw Error("Restore requires a new, unused database path");
  requireNoSidecars(file);
}

// Restore while stopped. Never swap a live journal, start a worker or make a
// submission. Activity since the authenticated snapshot needs separate review.
export async function restoreDatabase({
  archive,
  destination,
  keyPath,
  budget,
}: {
  archive: string;
  destination: string;
  keyPath: string;
  budget: LaunchBudget;
}) {
  if (
    !isAbsolute(destination) ||
    !destination.endsWith(".sqlite") ||
    !isAbsolute(archive)
  )
    throw Error("Use absolute paths and a new SQLite destination");
  const parent = privateDirectory(dirname(destination));
  requireUnused(destination);
  const temp = mkdtempSync(join(parent, ".folio-restore-"));
  try {
    const file = join(temp, "recovered.sqlite");
    const result = await decryptSnapshot(archive, file, keyPath, budget);
    requireUnused(destination);
    publishNew(file, destination);
    return result;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

type Environment = Record<string, string | undefined>;
type Target = ReturnType<typeof productionBackupSettings>;
type Marker = Pick<InspectableAttemptStore, "scope" | "offVolume" | "get">;
const pin = HashSchema.refine((s) => !/^0+$/.test(s));

export function productionRestoreArgs(args: string[]) {
  const [a, archive, d, destination, h, hash, t, target, ...extra] = args;
  if (
    a !== "--archive" ||
    d !== "--destination" ||
    h !== "--archive-sha256" ||
    t !== "--target-sha256" ||
    extra.length ||
    !archive ||
    resolve(archive) !== archive ||
    !archive.endsWith(".fcb") ||
    archive.startsWith("/data/") ||
    !/^\/data\/worker\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.sqlite$/.test(destination)
  )
    throw Error("Invalid production restore arguments");
  return {
    archive,
    destination,
    archiveSha256: pin.parse(hash),
    targetSha256: pin.parse(target),
  };
}
type Request = ReturnType<typeof productionRestoreArgs>;

export function productionRestoreSettings(
  input: Request,
  env: Environment,
  budget: LaunchBudget,
  mounts: string,
  uid: number | undefined,
) {
  const target = productionBackupSettings(env, budget, mounts, uid);
  const key = env.FOLIOCASH_BACKUP_KEY_PATH!;
  if (
    target.installationTargetSha256 !== input.targetSha256 ||
    env.DATABASE_PATH === input.destination ||
    key === input.archive ||
    resolve(key) !== key ||
    key.startsWith("/data/") ||
    Object.keys(env).some(
      (name) =>
        env[name] &&
        (name.endsWith("_KEYPAIR_PATH") || /^FOLIOCASH_.*_KEY_B64$/.test(name)),
    )
  )
    throw Error(
      "A stopped, signer-free worker on the approved volume is required",
    );
  return target;
}

function directoryId(path: string) {
  if (privateDirectory(path) !== path)
    throw Error("Restore directory must be canonical");
  const { dev, ino } = lstatSync(path, { bigint: true });
  return { dev, ino };
}

function privateFile(path: string) {
  const info = lstatSync(path, { bigint: true });
  if (
    !info.isFile() ||
    info.nlink !== 1n ||
    (info.mode & 0o077n) !== 0n ||
    Number(info.uid) !== process.getuid?.() ||
    realpathSync(path) !== path
  )
    throw Error("Expected a private, independent restore file");
  const { dev, ino, size, mtimeNs, ctimeNs } = info;
  return { dev, ino, size, mtimeNs, ctimeNs };
}

// A missing or damaged original can be the reason for a restore. Do not
// open it with SQLite, which could recover a hot journal or create sidecars.
function originalFiles(path: string) {
  return ["", ...sidecars].map((suffix) => {
    const file = lstatSync(path + suffix, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!file) return null;
    if (!file.isFile() || file.nlink !== 1n)
      throw Error("Unsafe original journal path");
    const { dev, ino, size, mtimeNs, ctimeNs } = file;
    return { dev, ino, size, mtimeNs, ctimeNs };
  });
}

// The caller binds the paths to the signed launch and the actual mount.
// Only the opening marker is read. Reconciliation of later history belongs
// to the separate audit, never to this command.
export async function restoreOnVolume(
  input: Request & { original: string },
  budget: LaunchBudget,
  keyPath: string,
  markers: Marker,
  guard: () => Target,
) {
  const { archive, destination, archiveSha256, targetSha256, original } = input;
  const target = guard();
  if (
    original === destination ||
    dirname(original) !== dirname(destination) ||
    !markers.offVolume ||
    target.launchSha256 !== deploymentId(budget) ||
    target.installationTargetSha256 !== pin.parse(targetSha256) ||
    !pin.safeParse(archiveSha256).success
  )
    throw Error("Unexpected restore target");
  const parent = dirname(destination);
  const owner = directoryId(parent);
  const prior = originalFiles(original);
  const archiveDir = directoryId(dirname(archive));
  const sealed = privateFile(archive);
  const keyFile = privateFile(keyPath);
  const stats = statfsSync(parent, { bigint: true });
  if (
    sealed.size <= 44n ||
    sealed.size > 500_000_000n ||
    stats.bavail * stats.bsize < sealed.size - 44n + 32_768n
  )
    throw Error("Invalid archive or insufficient recovery space");
  requireUnused(destination);
  const scratch = mkdtempSync(join(parent, ".folio-restore-"));
  const tempId = directoryId(scratch);
  const file = join(scratch, "held.sqlite");
  function sameDirectories() {
    if (
      !isDeepStrictEqual(owner, directoryId(parent)) ||
      !isDeepStrictEqual(tempId, directoryId(scratch))
    )
      throw Error("Restore directory changed");
  }
  function unchanged(key: Uint8Array) {
    sameDirectories();
    if (
      !isDeepStrictEqual(target, guard()) ||
      !isDeepStrictEqual(prior, originalFiles(original)) ||
      !isDeepStrictEqual(archiveDir, directoryId(dirname(archive))) ||
      !isDeepStrictEqual(sealed, privateFile(archive)) ||
      !isDeepStrictEqual(keyFile, privateFile(keyPath))
    )
      throw Error("Restore inputs changed");
    readKey(keyPath, key).fill(0);
  }
  let key: Buffer | undefined;
  try {
    key = readKey(keyPath);
    let origin: string | undefined;
    const exportScope = predeployScope(key, target);
    const result = await decryptSnapshot(
      archive,
      file,
      keyPath,
      budget,
      key,
      (db, authenticated) => {
        const source = new EvidenceStore(db);
        if (
          source.read(RETIRED) !== undefined ||
          source.read("restoreHold") !== undefined ||
          source.read("restoreQuarantine") !== undefined ||
          signingPosition(source).scope !== markers.scope
        )
          throw Error("Journal is retired, held or from another bucket");
        origin = pin.parse(source.read(HANDOFF_ORIGIN));
        if (
          authenticated.archiveSha256 !== archiveSha256 ||
          authenticated.bytes !== Number(sealed.size)
        )
          throw Error("Archive identity mismatch");
        // The snapshot predates its own export checkpoint. This candidate
        // requires a successful chain audit and a matching remote slot.
        // Never inherit a deployment's permission to sign from an archive.
        // Even the very first export was snapshotted before its own fence.
        source.checkpoint(EXPORT_FENCE, { state: "restored", archiveSha256 });
        source.checkpoint(RECOVERED_EXPORT, {
          scope: exportScope,
          sha256: authenticated.archiveSha256,
          bytes: authenticated.bytes,
          lastBackupAt: authenticated.lastBackupAt,
          offVolume: true,
        });
      },
    );
    if (
      !origin ||
      result.archiveSha256 !== archiveSha256 ||
      result.bytes !== Number(sealed.size)
    )
      throw Error("Archive identity mismatch");
    unchanged(key);
    requireUnused(destination);
    requireNoSidecars(file);
    const held = privateFile(file);
    checkDatabaseFile(file);
    const db = new Database(file, { readonly: true, strict: true });
    let restoredAt: string;
    try {
      db.exec("PRAGMA trusted_schema=OFF");
      const hold = new EvidenceStore(db).read<{
        archiveSha256: string;
        restoredAt: number;
      }>("restoreHold");
      if (
        hold?.archiveSha256 !== archiveSha256 ||
        !Number.isSafeInteger(hold.restoredAt) ||
        !Number.isSafeInteger(result.lastBackupAt) ||
        result.lastBackupAt <= 0 ||
        result.lastBackupAt > hold.restoredAt ||
        hold.restoredAt > Date.now()
      )
        throw Error("Archive hold or clock mismatch");
      restoredAt = new Date(hold.restoredAt).toISOString();
    } finally {
      db.close();
    }
    function assertHeld(key: Uint8Array) {
      unchanged(key);
      requireUnused(destination);
      requireNoSidecars(file);
      if (!isDeepStrictEqual(held, privateFile(file)))
        throw Error("Recovered journal changed");
    }
    const fingerprint = await digest(file);
    assertHeld(key);
    const marker = openingMarker(key, markers.scope, origin);
    if ((await markers.get(0)) !== marker)
      throw Error("Opening marker mismatch");
    assertHeld(key);
    if ((await digest(file)) !== fingerprint)
      throw Error("Recovered journal changed");
    assertHeld(key);
    publishNew(file, destination);
    unlinkSync(file);
    syncFile(scratch);
    unchanged(key);
    requireNoSidecars(destination);
    checkDatabaseFile(destination);
    const published = privateFile(destination);
    if (
      published.dev !== held.dev ||
      published.ino !== held.ino ||
      published.size !== held.size ||
      published.mtimeNs !== held.mtimeNs
    )
      throw Error("Published journal changed");
    return {
      ...result,
      requiresReconciliation: true as const,
      launchSha256: target.launchSha256,
      bucketTargetSha256: target.bucketTargetSha256,
      installationTargetSha256: target.installationTargetSha256,
      restoredAt,
    };
  } finally {
    key?.fill(0);
    sameDirectories();
    rmSync(scratch, { recursive: true, force: true });
    syncFile(parent);
  }
}

async function productionRestore(args: string[], env: Environment) {
  const input = productionRestoreArgs(args);
  const { budget } = await readLaunch(env, process.cwd());
  const guard = () =>
    productionRestoreSettings(
      input,
      env,
      budget,
      readFileSync("/proc/self/mountinfo", "utf8"),
      process.getuid?.(),
    );
  const target = guard();
  return restoreOnVolume(
    { ...input, original: env.DATABASE_PATH! },
    budget,
    env.FOLIOCASH_BACKUP_KEY_PATH!,
    attemptStore(env, target.launchSha256),
    guard,
  );
}

if (import.meta.main) {
  try {
    process.umask(0o077);
    const args = cliArgs();
    if (
      process.env.NODE_ENV === "production" ||
      Object.keys(process.env).some(
        (name) => name.startsWith("RAILWAY_") && process.env[name],
      )
    ) {
      console.log(
        JSON.stringify(await productionRestore(args, { ...process.env })),
      );
    } else {
      const [a, archive, d, destination, ...rest] = args;
      if (a !== "--archive" || d !== "--destination" || rest.length)
        throw Error();
      const result = await restoreDatabase({
        archive,
        destination,
        budget: launchBudget(),
        keyPath: process.env.FOLIOCASH_BACKUP_KEY_PATH ?? "",
      });
      console.log(JSON.stringify({ ...result, requiresReconciliation: true }));
    }
  } catch {
    console.error(
      "Restore unconfirmed. Keep signing stopped and inspect the archive, launch, volume, key and unused destination. Production also requires --archive-sha256 and --target-sha256.",
    );
    process.exitCode = 1;
  }
}
