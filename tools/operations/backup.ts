import { Database } from "bun:sqlite";
import {
  accessSync,
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { pipeline } from "node:stream/promises";
import { LaunchBudgetSchema, type LaunchBudget } from "@foliocash/contracts";
import {
  deploymentId,
  EvidenceStore,
  verifyIntegrity,
} from "../../apps/worker/src/db";

// A versioned envelope. The header, timestamp and launch identity are authenticated.
// The random nonce is independent even for two snapshots within the same millisecond.
const magic = Buffer.from("FOLIOCB1");
const headerSize = magic.length + 8 + 12;
const tagSize = 16;
export const SNAPSHOT_OVERHEAD_BYTES = headerSize + tagSize;
const maxBytes = 500_000_000;
const root = realpathSync(resolve(import.meta.dir, "../.."));

export function outsideRepository(path: string) {
  const real = realpathSync(path);
  if (!isAbsolute(path) || real === root || real.startsWith(root + sep))
    throw Error("Use absolute backup paths outside the checkout");
  return real;
}

function assertPrivate(stat: ReturnType<typeof lstatSync>) {
  if (
    !stat ||
    !stat.isFile() ||
    Number(stat.mode) & 0o077 ||
    stat.uid !== process.getuid?.()
  )
    throw Error("Expected a private file belonging to the worker");
}

export function privateDirectory(path: string) {
  const dir = outsideRepository(path),
    stat = lstatSync(path);
  if (
    !stat.isDirectory() ||
    stat.mode & 0o077 ||
    stat.uid !== process.getuid?.()
  )
    throw Error("Use an owner-only backup directory");
  return dir;
}

// Preflight without creating a probe file. Check mode bits even when the
// process can bypass them, then ask the filesystem about effective access.
export function writablePrivateDirectory(path: string) {
  const dir = privateDirectory(path);
  const required = constants.R_OK | constants.W_OK | constants.X_OK;
  try {
    if ((lstatSync(dir).mode & 0o700) !== 0o700) throw Error();
    accessSync(dir, required);
  } catch {
    throw Error("DIRECTORY_NOT_WRITABLE");
  }
  return dir;
}

export function readKey(path: string, expected?: Uint8Array) {
  outsideRepository(path);
  const fd = openSync(
    path,
    constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    assertPrivate(stat);
    if (stat.size !== 32 || stat.nlink !== 1)
      throw Error("Use a dedicated 32-byte raw backup key");
    const key = readFileSync(fd);
    if (key.length !== 32 || (expected && !key.equals(expected))) {
      key.fill(0);
      throw Error("Backup key changed");
    }
    return key;
  } finally {
    closeSync(fd);
  }
}

export function launchBudget() {
  return LaunchBudgetSchema.parse(
    JSON.parse(
      readFileSync(
        process.env.FOLIOCASH_LAUNCH_BUDGET_PATH || "config/launch-budget.json",
        "utf8",
      ),
    ),
  );
}

export function syncFile(file: string) {
  const fd = openSync(file, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Use an atomic hard link on the destination filesystem. Never replace an existing
// database, key, or operator export, even when two invocations race.
export function publishNew(file: string, destination: string) {
  syncFile(file);
  linkSync(file, destination);
  syncFile(dirname(destination));
}

function validate(db: Database, budget: LaunchBudget) {
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000");
  verifyIntegrity(db);
  if (
    db
      .query<
        { identity: string },
        []
      >("SELECT identity FROM deployment WHERE single=1")
      .get()?.identity !== deploymentId(budget)
  )
    throw Error("Database belongs to another launch or budget");
}

function verifyStandalone(
  file: string,
  budget: LaunchBudget,
  archiveSha256?: string,
  inspectBeforeHold?: (db: Database) => void,
) {
  const db = new Database(file, {
    create: false,
    readwrite: true,
    strict: true,
  });
  try {
    // Publish exactly one standalone file. Require rollback journalling and
    // synchronous commits so no hold or signed identity remains in a sidecar.
    if (
      db.query<{ journal_mode: string }, []>("PRAGMA journal_mode=DELETE").get()
        ?.journal_mode !== "delete"
    )
      throw Error("Cannot checkpoint backup file");
    db.exec("PRAGMA synchronous=FULL");
    validate(db, budget);
    if (archiveSha256) {
      // A transfer needs to verify the authenticated original quarantine
      // before the ordinary restore replaces it with the archive-bound hold.
      inspectBeforeHold?.(db);
      new EvidenceStore(db).checkpoint("restoreHold", {
        restoredAt: Date.now(),
        archiveSha256,
      });
      verifyIntegrity(db);
    }
  } finally {
    db.close();
  }
}

export async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export type Snapshot = {
  databasePath: string;
  budget: LaunchBudget;
  keyPath: string;
  now?: number;
};

export async function encryptSnapshot(
  input: Snapshot,
  archive: string,
  expectedKey?: Uint8Array,
) {
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0)
    throw Error("Invalid snapshot time");
  assertPrivate(lstatSync(input.databasePath));
  const key = readKey(input.keyPath, expectedKey);
  const temp = mkdtempSync(join(tmpdir(), "folio-snapshot-"));
  try {
    const snapshot = join(temp, "worker.sqlite");
    const db = new Database(input.databasePath, {
      readonly: true,
      strict: true,
    });
    try {
      validate(db, input.budget);
      // VACUUM INTO includes committed WAL pages. A copy of the main file can lose
      // reservations even while SQLite reports that the database is healthy.
      db.query("VACUUM INTO ?").run(snapshot);
    } finally {
      db.close();
    }
    verifyStandalone(snapshot, input.budget);
    if (lstatSync(snapshot).size + SNAPSHOT_OVERHEAD_BYTES > maxBytes)
      throw Error("Snapshot exceeds volume budget");
    const header = Buffer.alloc(headerSize);
    magic.copy(header);
    header.writeBigUInt64BE(BigInt(now), magic.length);
    randomBytes(12).copy(header, magic.length + 8);
    const cipher = createCipheriv("aes-256-gcm", key, header.subarray(-12));
    cipher.setAAD(
      Buffer.concat([header, Buffer.from(deploymentId(input.budget), "hex")]),
    );
    const out = createWriteStream(archive, { flags: "wx", mode: 0o600 });
    await pipeline(
      createReadStream(snapshot),
      async function* (source) {
        yield header;
        for await (const chunk of source) yield cipher.update(chunk as Buffer);
        yield cipher.final();
        yield cipher.getAuthTag();
      },
      out,
    );
    syncFile(archive);
    return {
      lastBackupAt: now,
      sha256: await digest(archive),
      bytes: lstatSync(archive).size,
    };
  } finally {
    key.fill(0);
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function decryptSnapshot(
  archive: string,
  file: string,
  keyPath: string,
  budget: LaunchBudget,
  expectedKey?: Uint8Array,
  inspectBeforeHold?: (
    db: Database,
    authenticated: Readonly<{
      lastBackupAt: number;
      bytes: number;
      archiveSha256: string;
    }>,
  ) => void,
) {
  const key = readKey(keyPath, expectedKey);
  const fd = openSync(
    archive,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size <= headerSize + tagSize ||
      stat.size > maxBytes
    )
      throw Error("Invalid archive size");
    const header = Buffer.alloc(headerSize),
      tag = Buffer.alloc(tagSize);
    if (
      readSync(fd, header, 0, headerSize, 0) !== headerSize ||
      !header.subarray(0, magic.length).equals(magic) ||
      readSync(fd, tag, 0, tagSize, stat.size - tagSize) !== tagSize
    )
      throw Error("Invalid backup envelope");
    const cipher = createDecipheriv("aes-256-gcm", key, header.subarray(-12));
    cipher.setAAD(
      Buffer.concat([header, Buffer.from(deploymentId(budget), "hex")]),
    );
    cipher.setAuthTag(tag);
    const hash = createHash("sha256").update(header);
    // Unauthenticated plaintext stays in a private scratch directory. SQLite
    // never opens it until the full authentication tag has been verified.
    await pipeline(
      createReadStream(archive, {
        fd,
        autoClose: false,
        start: headerSize,
        end: stat.size - tagSize - 1,
      }),
      async function* (source) {
        for await (const chunk of source) {
          hash.update(chunk as Buffer);
          yield chunk as Buffer;
        }
      },
      cipher,
      createWriteStream(file, { flags: "wx", mode: 0o600 }),
    );
    const archiveSha256 = hash.update(tag).digest("hex");
    const receipt = Object.freeze({
      lastBackupAt: Number(header.readBigUInt64BE(magic.length)),
      bytes: stat.size,
      archiveSha256,
    });
    verifyStandalone(file, budget, archiveSha256, (db) =>
      inspectBeforeHold?.(db, receipt),
    );
    return receipt;
  } finally {
    key.fill(0);
    closeSync(fd);
  }
}

export function cliArgs() {
  const args = process.argv.slice(2);
  return args[0] === "--" ? args.slice(1) : args;
}
