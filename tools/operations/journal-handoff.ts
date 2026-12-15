/** Transfer the unused journal exactly once. This module has no transaction
 * signer. A retired source stays retired through errors and interruptions. */
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import {
  idle,
  MAX_HANDOFF_BYTES,
  verifyTransferState,
} from "./handoff-archive";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { HashSchema, type LaunchBudget } from "@foliocash/contracts";
import {
  ATTEMPT_LEDGER,
  HANDOFF_ORIGIN,
  openingMarker,
  signingPosition,
} from "../../apps/worker/src/attempt-ledger";
import type { InspectableAttemptStore } from "../../apps/worker/src/attempt-store";
import {
  checkDatabaseFile,
  deploymentId,
  EvidenceStore,
  openDatabase,
  RETIRED,
} from "../../apps/worker/src/db";
import {
  decryptSnapshot,
  encryptSnapshot,
  writablePrivateDirectory,
  publishNew,
  readKey,
  SNAPSHOT_OVERHEAD_BYTES,
  syncFile,
} from "./backup";

export type Handoff = {
  budget: LaunchBudget;
  databasePath: string;
  keyPath: string;
  output: string;
  source: InspectableAttemptStore;
  target: InspectableAttemptStore;
  verifyOpening: () => Promise<{
    contextSlot: string;
    claims: string;
    attemptBudgetLamports: string;
  }>;
};
const retired = z
  .strictObject({
    approval: HashSchema,
    nonce: HashSchema,
    phase: z.enum(["locking", "fenced", "sealed", "exported"]),
    archiveSha256: HashSchema.nullable(),
  })
  .refine((s) => (s.phase === "exported") === (s.archiveSha256 !== null));
type Retirement = z.infer<typeof retired>;
const hash = (items: unknown[]) =>
  createHash("sha256").update(JSON.stringify(items)).digest("hex");
function requireState(ok: unknown, code: string): asserts ok {
  if (!ok) throw Error(code);
}
const held = (id: string) => ({ permanentlyRetired: id });

// Include committed WAL pages, exclude pages VACUUM will discard and reserve
// two more pages for the held checkpoints and their index. Recheck the exact
// ciphertext length before accepting any new or resumed export.
function checkTransferSize(db: Database) {
  const pages = db
    .query<
      { page_size: number; page_count: number; freelist_count: number },
      []
    >("SELECT page_size, page_count, freelist_count FROM pragma_page_size, pragma_page_count, pragma_freelist_count")
    .get();
  requireState(
    pages &&
      pages.page_size > 0 &&
      pages.page_count > pages.freelist_count &&
      (pages.page_count - pages.freelist_count + 2) * pages.page_size +
        SNAPSHOT_OVERHEAD_BYTES <=
        MAX_HANDOFF_BYTES,
    "HANDOFF_TOO_LARGE",
  );
}

type SourceInputs = Omit<Handoff, "verifyOpening" | "target"> & {
  target: Pick<InspectableAttemptStore, "scope" | "offVolume">;
};
function frozenInputs(o: SourceInputs, key: Buffer) {
  const id = deploymentId(o.budget);
  requireState(
    !o.source.offVolume &&
      o.target.offVolume &&
      o.source.scope !== o.target.scope,
    "INVALID_STORAGE_DIRECTION",
  );
  const source = HashSchema.parse(o.source.scope),
    target = HashSchema.parse(o.target.scope);
  const file = resolve(o.databasePath);
  const old = checkDatabaseFile(file);
  const original = realpathSync(file);
  requireState(
    isAbsolute(o.output) &&
      o.output.endsWith(".fcb") &&
      resolve(o.output) === o.output,
    "INVALID_EXPORT_PATH",
  );
  const parent = writablePrivateDirectory(dirname(o.output));
  const output = join(parent, basename(o.output));
  const dir = lstatSync(parent);
  const sentinel = openingMarker(key, source);
  const unchanged = () => {
    // Also runs synchronously inside the first retirement transaction.
    requireState(o.source.checkLocalWriteAccess, "LOCAL_STORE_REQUIRED");
    o.source.checkLocalWriteAccess();
    readKey(o.keyPath, key).fill(0);
    const now = checkDatabaseFile(file),
      current = lstatSync(writablePrivateDirectory(dirname(o.output)));
    requireState(
      realpathSync(file) === original &&
        now.dev === old.dev &&
        now.ino === old.ino &&
        dir.dev === current.dev &&
        dir.ino === current.ino &&
        o.source.scope === source &&
        o.target.scope === target,
      "LOCATION_CHANGED",
    );
  };
  function inspect(store: EvidenceStore) {
    unchanged();
    const db = store.db;
    idle(db, id);
    const pos = signingPosition(store);
    requireState(
      pos.scope === source && pos.high === 0,
      "OPENING_POSITION_CHANGED",
    );
    const checkpoints = db
      .query<
        { name: string; value: string; updated_at: number },
        []
      >("SELECT name,value,updated_at FROM checkpoints ORDER BY name")
      .all();
    const originalRows = checkpoints.filter(
      (row) => row.name !== RETIRED && row.name !== "restoreHold",
    );
    requireState(
      originalRows.every((row) =>
        [ATTEMPT_LEDGER, "predeploy_backup"].includes(row.name),
      ),
      "UNEXPECTED_CHECKPOINT",
    );
    // Keep filesystem paths and the authentication marker out of all reports.
    const approval = hash([
      "foliocash-journal-handoff:1",
      id,
      source,
      target,
      original,
      old.dev,
      old.ino,
      output,
      dir.dev,
      dir.ino,
      sentinel,
      originalRows,
    ]);
    const status = retired.optional().parse(store.read(RETIRED));
    if (!status) checkTransferSize(db);
    requireState(
      (!status || status.approval === approval) &&
        isDeepStrictEqual(
          store.read("restoreHold"),
          status ? held(approval) : undefined,
        ),
      "DIFFERENT_HANDOFF_OR_HOLD",
    );
    return { approval, status };
  }
  return {
    id,
    source,
    target,
    file,
    parent,
    output,
    sentinel,
    inspect,
    unchanged,
  };
}

const present = (file: string) => lstatSync(file, { throwIfNoEntry: false });
function readSource(x: ReturnType<typeof frozenInputs>) {
  const db = new Database(x.file, { readonly: true, strict: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    return x.inspect(new EvidenceStore(db));
  } finally {
    db.close();
  }
}

function material(key: Buffer, status: Retirement) {
  const derive = (kind: string) =>
    createHmac("sha256", key)
      .update(
        "FolioCash:journal-handoff:v1:" +
          kind +
          ":" +
          status.approval +
          ":" +
          status.nonce,
      )
      .digest("hex");
  return {
    fence: derive("retire"),
    origin: derive("destination"),
    conflict: derive("collision"),
  };
}

async function checkFence(o: Handoff, sentinel: string, fence: string) {
  requireState(
    (await o.source.get(0)) === sentinel &&
      (await o.source.get(1)) === fence &&
      (await o.source.highest()) === 1,
    "SOURCE_NOT_RETIRED",
  );
}
async function checkTarget(o: Handoff, marker: string) {
  requireState(
    (await o.target.get(0)) === marker && (await o.target.highest()) === 0,
    "UNRECOGNIZED_DESTINATION",
  );
}

type Source = ReturnType<typeof frozenInputs>;
async function inspectSource(o: SourceInputs, x: Source, approved?: string) {
  const { approval, status } = readSource(x);
  requireState(
    approved === undefined ? !status : HashSchema.parse(approved) === approval,
    "REVIEW_REQUIRED",
  );
  if (!status) {
    requireState(!present(x.output), "EXPORT_EXISTS");
    requireState(
      (await o.source.get(0)) === x.sentinel &&
        (await o.source.highest()) === 0,
      "SOURCE_NOT_UNUSED",
    );
  }
  return { approval, status };
}

// Recover the digest from the exact local inputs if a report was lost.
// The target exposes no I/O methods here. Only precheck can check readiness.
export async function localHandoffFingerprint(o: SourceInputs) {
  const key = readKey(o.keyPath);
  try {
    const x = frozenInputs(o, key);
    const original = await inspectSource(o, x);
    requireState(isDeepStrictEqual(readSource(x), original), "SOURCE_CHANGED");
    return {
      status: "local_fingerprint",
      fingerprintSha256: original.approval,
      destination: "not_checked",
      openingBalances: "not_checked",
    } as const;
  } finally {
    key.fill(0);
  }
}

async function precheck(o: Handoff, x: Source, approved?: string) {
  const initial = await inspectSource(o, x, approved);
  const balances = await o.verifyOpening();
  // Check the destination after RPC latency, then re-read the local key,
  // source markers, file identities and journal before entering retirement.
  // Once retired, resume only with the original fence and target nonce.
  if (!initial.status)
    requireState(await o.target.isEmpty(), "DESTINATION_NOT_EMPTY");
  const current = await inspectSource(o, x, approved);
  requireState(
    isDeepStrictEqual(current, initial) &&
      isDeepStrictEqual(readSource(x), initial),
    "SOURCE_CHANGED",
  );
  return { ...initial, balances };
}

export async function reviewHandoff(o: Handoff) {
  const key = readKey(o.keyPath);
  try {
    const x = frozenInputs(o, key);
    const { approval, balances } = await precheck(o, x);
    return {
      status: "review_only",
      deployment: x.id,
      sourceScope: x.source,
      targetScope: x.target,
      approvalSha256: approval,
      ...balances,
    };
  } finally {
    key.fill(0);
  }
}

function advance(
  store: EvidenceStore,
  x: Source,
  approval: string,
  prior: Retirement | undefined,
  next: Retirement,
) {
  return store.db
    .transaction(() => {
      const current = x.inspect(store);
      requireState(
        current.approval === approval &&
          isDeepStrictEqual(current.status, prior),
        "CONCURRENT_HANDOFF",
      );
      if (!prior) {
        requireState(!present(x.output), "EXPORT_EXISTS");
        store.checkpoint("restoreHold", held(approval));
      }
      store.checkpoint(RETIRED, retired.parse(next));
      return next;
    })
    .immediate();
}

// Only a sealed, held copy may change scope. Never amend or clear the hold,
// rotation history or source ledger on the original database.
function makeCopy(
  o: Handoff,
  x: Source,
  source: EvidenceStore,
  file: string,
  status: Retirement,
  origin: string,
) {
  requireState(
    status.phase === "sealed" &&
      isDeepStrictEqual(x.inspect(source).status, status),
    "SOURCE_CHANGED",
  );
  source.db.query("VACUUM INTO ?").run(file);
  chmodSync(file, 0o600);
  const db = openDatabase(file, o.budget);
  try {
    const copy = new EvidenceStore(db);
    db.transaction(() => {
      requireState(
        isDeepStrictEqual(x.inspect(copy).status, status),
        "COPY_MISMATCH",
      );
      db.query("DELETE FROM checkpoints WHERE name IN (?,?)").run(
        RETIRED,
        "predeploy_backup",
      );
      copy.checkpoint(ATTEMPT_LEDGER, { scope: x.target, high: 0 });
      copy.checkpoint(HANDOFF_ORIGIN, origin);
      copy.checkpoint("restoreHold", { handoff: status.approval });
    }).immediate();
  } finally {
    db.close();
  }
}

async function verifyArchive(
  o: Handoff,
  x: Source,
  archive: string,
  key: Buffer,
  temp: string,
  origin: string,
  approval: string,
) {
  const info = present(archive);
  requireState(
    info !== undefined &&
      info.isFile() &&
      info.nlink === 1 &&
      info.uid === process.getuid?.() &&
      !(info.mode & 0o077),
    "UNSAFE_EXPORT",
  );
  requireState(info.size <= MAX_HANDOFF_BYTES, "HANDOFF_TOO_LARGE");
  const file = join(temp, "readback.sqlite");
  const restored = await decryptSnapshot(
    archive,
    file,
    o.keyPath,
    o.budget,
    key,
    (database) => verifyTransferState(database, x.id, x.target, approval),
  );
  const db = openDatabase(file, o.budget);
  try {
    idle(db, x.id);
    const copy = new EvidenceStore(db);
    const state = signingPosition(copy);
    requireState(
      state.scope === x.target &&
        state.high === 0 &&
        copy.read(HANDOFF_ORIGIN) === origin &&
        copy.read<{ archiveSha256: string }>("restoreHold")?.archiveSha256 ===
          restored.archiveSha256 &&
        db
          .query<{ n: number }, []>("SELECT count(*) AS n FROM checkpoints")
          .get()?.n === 3,
      "ARCHIVE_NOT_HELD",
    );
    return { ...restored, ino: info.ino, dev: info.dev };
  } finally {
    db.close();
  }
}

// There must be no await between this final identity/content check and
// committing the export receipt. Read through the same descriptor we inspect.
function checkFile(
  file: string,
  verified: Awaited<ReturnType<typeof verifyArchive>>,
) {
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = fstatSync(fd);
    requireState(
      info.isFile() &&
        info.dev === verified.dev &&
        info.ino === verified.ino &&
        info.uid === process.getuid?.() &&
        !(info.mode & 0o077) &&
        info.nlink === 1 &&
        info.size === verified.bytes,
      "EXPORT_CHANGED",
    );
    const digest = createHash("sha256"),
      buf = Buffer.alloc(65536);
    let remaining = info.size;
    while (remaining > 0) {
      const n = readSync(fd, buf, 0, Math.min(remaining, buf.length), null);
      requireState(n > 0, "EXPORT_CHANGED");
      digest.update(buf.subarray(0, n));
      remaining -= n;
    }
    const after = lstatSync(file);
    requireState(
      digest.digest("hex") === verified.archiveSha256 &&
        after.ino === info.ino &&
        after.dev === info.dev &&
        after.size === info.size &&
        after.ctimeMs === info.ctimeMs,
      "EXPORT_CHANGED",
    );
  } finally {
    closeSync(fd);
  }
}

export async function applyHandoff(o: Handoff, approval: string) {
  const key = readKey(o.keyPath);
  try {
    const x = frozenInputs(o, key);
    const { status: prior } = await precheck(o, x, approval);
    const db = openDatabase(x.file, o.budget);
    try {
      const store = new EvidenceStore(db);
      // The immediate transaction also serializes against grant reservations.
      let state =
        prior ??
        advance(store, x, approval, undefined, {
          approval,
          nonce: randomBytes(32).toString("hex"),
          phase: "locking",
          archiveSha256: null,
        });
      const { origin, fence, conflict } = material(key, state);
      const marker = openingMarker(key, x.target, origin);
      if (state.phase === "locking") {
        // Consume the old first slot with a value an ordinary signer cannot
        // accept. Even a restored pre-transfer snapshot must stop on it.
        if ((await o.source.get(1)) === null) await o.source.create(1, fence);
        await checkFence(o, x.sentinel, fence);
        state = advance(store, x, approval, state, {
          ...state,
          phase: "fenced",
        });
      }
      await checkFence(o, x.sentinel, fence);
      if (state.phase === "fenced") {
        // If an ACK was lost, only this transfer's random origin can match.
        if (await o.target.isEmpty()) {
          requireState(await o.target.create(0, marker), "DESTINATION_RACE");
        }
        await checkTarget(o, marker);
        requireState(
          !(await o.target.create(0, conflict)),
          "CONDITIONAL_CREATE_UNAVAILABLE",
        );
        await checkTarget(o, marker);
        state = advance(store, x, approval, state, {
          ...state,
          phase: "sealed",
        });
      }
      // Never re-create either marker after the archive could have escaped.
      await checkTarget(o, marker);
      const temp = mkdtempSync(join(x.parent, ".folio-handoff-"));
      try {
        const existing = present(x.output);
        const archive = existing ? x.output : join(temp, "sealed.fcb");
        if (!existing) {
          requireState(state.phase === "sealed", "MISSING_ORIGINAL_EXPORT");
          const file = join(temp, "bound.sqlite");
          makeCopy(o, x, store, file, state, origin);
          await encryptSnapshot(
            {
              databasePath: file,
              keyPath: o.keyPath,
              budget: o.budget,
            },
            archive,
            key,
          );
        }
        const recovered = await verifyArchive(
          o,
          x,
          archive,
          key,
          temp,
          origin,
          approval,
        );
        await checkFence(o, x.sentinel, fence);
        await checkTarget(o, marker);
        readKey(o.keyPath, key).fill(0);
        requireState(
          isDeepStrictEqual(x.inspect(store).status, state),
          "SOURCE_CHANGED",
        );
        if (!existing) {
          checkFile(archive, recovered);
          publishNew(archive, x.output);
          unlinkSync(archive);
          syncFile(temp);
        }
        checkFile(x.output, recovered);
        if (state.phase === "sealed")
          state = advance(store, x, approval, state, {
            ...state,
            phase: "exported",
            archiveSha256: recovered.archiveSha256,
          });
        requireState(
          recovered.archiveSha256 === state.archiveSha256 &&
            isDeepStrictEqual(x.inspect(store).status, state),
          "EXPORT_CHANGED",
        );
        checkFile(x.output, recovered);
        return {
          status: "retired_and_exported",
          approvalSha256: approval,
          deployment: x.id,
          targetScope: x.target,
          archiveSha256: state.archiveSha256,
          bytes: recovered.bytes,
          requiresRestoreAudit: true,
        };
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  } finally {
    key.fill(0);
  }
}
