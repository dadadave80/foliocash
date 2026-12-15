/** The sole transferable archive is the unused, held snapshot with the
 * approved origin. Rotating backups and copies of the original are ineligible. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  writeFileSync,
  openSync,
  closeSync,
  readFileSync,
  constants,
  fstatSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { HashSchema, type LaunchBudget } from "@foliocash/contracts";
import {
  checkDatabaseFile,
  deploymentId,
  EvidenceStore,
  verifyIntegrity,
} from "../../apps/worker/src/db";
import {
  HANDOFF_ORIGIN,
  openingMarker,
  signingPosition,
} from "../../apps/worker/src/attempt-ledger";
import { attemptStore } from "../../apps/worker/src/attempt-store";
import { backupDestination } from "../backup-db";
import { decryptSnapshot, readKey } from "./backup";

function requireState(ok: unknown, code: string): asserts ok {
  if (!ok) throw Error(code);
}

export function idle(db: Database, identity: string) {
  verifyIntegrity(db);
  requireState(
    db
      .query("SELECT 1 FROM deployment WHERE single=1 AND identity=?")
      .get(identity),
    "WRONG_LAUNCH",
  );
  // Even unsent, expired or subsequently failed work disqualifies the move.
  for (const table of [
    "jobs",
    "attempts",
    "grants",
    "signed_identities",
    "unsent_expirations",
    "reference_observations",
    "snapshots",
    "diagnostics",
  ])
    requireState(
      !db.query("SELECT 1 FROM " + table + " LIMIT 1").get(),
      "JOURNAL_ALREADY_USED",
    );
}

export function verifyTransferState(
  db: Database,
  id: string,
  scope: string,
  approval: string,
) {
  idle(db, id);
  const store = new EvidenceStore(db);
  const origin = HashSchema.parse(store.read(HANDOFF_ORIGIN));
  const position = signingPosition(store);
  requireState(
    position.scope === scope &&
      position.high === 0 &&
      isDeepStrictEqual(store.read("restoreHold"), {
        handoff: HashSchema.parse(approval),
      }) &&
      db.query<{ n: number }, []>("SELECT count(*) AS n FROM checkpoints").get()
        ?.n === 3,
    "INVALID_ORIGINAL_HANDOFF",
  );
  return origin;
}

// A newly provisioned empty journal is small. Never buffer a general backup
// into memory or let an unexpected server response consume the volume.
export const MAX_HANDOFF_BYTES = 1_048_576;
export type Pins = { approvalSha256: string; archiveSha256: string };
export function transferPins(args: string[]): Pins {
  const [a, approvalSha256, b, archiveSha256, ...extra] = args;
  requireState(
    a === "--approval-sha256" && b === "--archive-sha256" && !extra.length,
    "INVALID_HANDOFF_ARGUMENTS",
  );
  return {
    approvalSha256: HashSchema.parse(approvalSha256),
    archiveSha256: HashSchema.parse(archiveSha256),
  };
}

// Re-check the particular file we authenticated, including across awaits for
// the off-volume marker. A path alone is not a binding to the decrypted bytes.
function pinHeldFile(
  file: string,
  id: string,
  scope: string,
  origin: string,
  sha: string,
) {
  const fingerprint = (path: string) => {
    const observed = checkDatabaseFile(path);
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const { dev, ino, size } = fstatSync(fd);
      requireState(
        dev === observed.dev &&
          ino === observed.ino &&
          size > 0 &&
          size <= MAX_HANDOFF_BYTES &&
          ["-wal", "-shm", "-journal"].every(
            (ext) => !lstatSync(path + ext, { throwIfNoEntry: false }),
          ),
        "HANDOFF_DATABASE_CHANGED",
      );
      const hash = createHash("sha256").update(readFileSync(fd)).digest("hex");
      return { dev, ino, size, hash };
    } finally {
      closeSync(fd);
    }
  };
  const pin = fingerprint(file);
  const db = new Database(file, { readonly: true, strict: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    idle(db, id);
    const store = new EvidenceStore(db);
    requireState(
      isDeepStrictEqual(signingPosition(store), { scope, high: 0 }) &&
        store.read(HANDOFF_ORIGIN) === origin &&
        store.read<{ archiveSha256: string }>("restoreHold")?.archiveSha256 ===
          sha &&
        db
          .query<{ n: number }, []>("SELECT count(*) AS n FROM checkpoints")
          .get()?.n === 3,
      "HANDOFF_NOT_HELD",
    );
  } finally {
    db.close();
  }
  return (path: string) =>
    requireState(
      isDeepStrictEqual(fingerprint(path), pin),
      "HANDOFF_DATABASE_CHANGED",
    );
}

export function transferTarget(
  env: Record<string, string | undefined>,
  budget: LaunchBudget,
  pins: Pins,
) {
  const id = deploymentId(budget);
  const store = attemptStore(env, id);
  const { client } = backupDestination(env);
  requireState(store.offVolume && client, "REMOTE_STORAGE_REQUIRED");
  const sha = HashSchema.parse(pins.archiveSha256);
  const approval = HashSchema.parse(pins.approvalSha256);
  const name = "foliocash/handoffs/v1/" + id + "/" + sha + ".fcb";
  function checkContent(bytes: Buffer) {
    requireState(
      bytes.length > 44 &&
        bytes.length <= MAX_HANDOFF_BYTES &&
        createHash("sha256").update(bytes).digest("hex") === sha,
      "HANDOFF_DIGEST_MISMATCH",
    );
  }
  async function download() {
    let response: Response | undefined;
    try {
      response = await fetch(
        client!.presign(name, { method: "GET", expiresIn: 60 }),
        {
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
          cache: "no-store",
          credentials: "omit",
        },
      );
      const n = response.headers.get("content-length");
      requireState(
        !response.redirected &&
          response.status === 200 &&
          !response.headers.has("x-amz-error-code") &&
          !response.headers.has("content-range") &&
          !response.headers.has("content-encoding") &&
          response.headers.get("x-amz-delete-marker") !== "true" &&
          n &&
          /^[1-9]\d{0,6}$/.test(n) &&
          Number(n) <= MAX_HANDOFF_BYTES &&
          response.body,
        "HANDOFF_RESPONSE",
      );
      const result = Buffer.alloc(Number(n)),
        stream = response.body.getReader();
      try {
        let used = 0;
        for (;;) {
          const { done, value } = await stream.read();
          if (done) break;
          requireState(used + value.length <= result.length, "HANDOFF_SIZE");
          result.set(value, used);
          used += value.length;
        }
        requireState(used === result.length, "HANDOFF_TRUNCATED");
      } finally {
        stream.releaseLock();
      }
      checkContent(result);
      return result;
    } catch {
      throw Error("HANDOFF_DOWNLOAD_FAILED");
    } finally {
      void response?.body?.cancel().catch(() => {});
    }
  }

  async function authenticate(bytes: Buffer, scratch: string) {
    checkContent(bytes);
    const archive = join(scratch, "incoming.fcb");
    const file = join(scratch, "held.sqlite");
    writeFileSync(archive, bytes, { flag: "wx", mode: 0o600 });
    const keyPath = env.FOLIOCASH_BACKUP_KEY_PATH ?? "";
    const key = readKey(keyPath);
    try {
      let origin: string | undefined;
      const result = await decryptSnapshot(
        archive,
        file,
        keyPath,
        budget,
        key,
        (db) => {
          origin = verifyTransferState(db, id, store.scope, approval);
        },
      );
      requireState(result.archiveSha256 === sha && origin, "HANDOFF_MISMATCH");
      const pinned = pinHeldFile(file, id, store.scope, origin, sha);
      const expected = openingMarker(key, store.scope, origin);
      requireState(
        (await store.get(0)) === expected && (await store.highest()) === 0,
        "HANDOFF_MARKER_CHANGED",
      );
      readKey(keyPath, key).fill(0);
      pinned(file);
      return { file, pinned };
    } finally {
      key.fill(0);
    }
  }
  return { client, name, checkContent, download, authenticate };
}
