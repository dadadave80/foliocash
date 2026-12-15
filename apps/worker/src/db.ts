import { Database } from "bun:sqlite";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import {
  LaunchBudgetSchema,
  type LaunchBudget,
  type StoredReferenceObservation,
  type QuoteSnapshot,
} from "@foliocash/contracts";

const initial = readFileSync(
  join(import.meta.dir, "../migrations/001_initial.sql"),
  "utf8",
);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const MIGRATION_DIGEST = digest(initial);
// A recorded migration can survive a dropped table, trigger or unique index.
// Compare the live definitions to SQLite's own rendering of the reviewed SQL.
function definitions(db: Database) {
  return JSON.stringify(
    db
      .query(
        "SELECT type,name,tbl_name,sql FROM main.sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name",
      )
      .all(),
  );
}
let expectedDefinitions: string | undefined;
function reviewedDefinitions() {
  if (expectedDefinitions === undefined) {
    const pristine = new Database(":memory:", { strict: true });
    try {
      pristine.exec(initial);
      expectedDefinitions = definitions(pristine);
    } finally {
      pristine.close();
    }
  }
  return expectedDefinitions;
}
export function verifySchema(db: Database) {
  const info = db
    .query<{ user_version: number }, []>("PRAGMA user_version")
    .get();
  const version = db
    .query<
      { version: number; digest: string },
      []
    >("SELECT version,digest FROM schema_migrations LIMIT 2")
    .all();
  if (
    info?.user_version !== 1 ||
    version.length !== 1 ||
    version[0].version !== 1 ||
    version[0].digest !== MIGRATION_DIGEST ||
    definitions(db) !== reviewedDefinitions()
  )
    throw Error("Worker schema does not match the reviewed migration");
}
export function verifyIntegrity(db: Database) {
  const row = db
    .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
    .get();
  if (
    row?.integrity_check !== "ok" ||
    db.query("PRAGMA foreign_key_check").get()
  )
    throw Error("Worker database failed consistency check");
  verifySchema(db);
}
export function deploymentId(budget: LaunchBudget) {
  return digest(JSON.stringify(LaunchBudgetSchema.parse(budget)));
}

// This launch already has a journal and a marker. Empty signing history on
// another volume cannot prove that a previously signed message never existed.
export const provisionedLaunch =
  "b8267ae6cbf6df2df2f4d0ca32b30ea5efb3fec4497887f329c373df71010862";
export const RETIRED = "handoffRetired";

export function checkDatabaseFile(file: string) {
  if (!file.endsWith(".sqlite"))
    throw Error("Select a worker .sqlite file on durable storage");
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o777) !== 0o600
  )
    throw Error("Use an owner-only SQLite volume");
  accessSync(file, constants.R_OK | constants.W_OK);
  accessSync(dirname(file), constants.X_OK | constants.W_OK);
  return stat;
}

/** Never silently recreate the journal on a missing volume. Only initial provisioning may create it. */
export function openDatabase(
  file: string,
  budget: LaunchBudget,
  mode: "initialize" | "resume" = "resume",
) {
  const identity = deploymentId(budget);
  if (!file.endsWith(".sqlite"))
    throw Error("Select a worker .sqlite file on durable storage");
  if (mode === "initialize") {
    if (identity === provisionedLaunch)
      throw Error("Launch already provisioned. Restore its original history.");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    closeSync(openSync(file, "wx", 0o600));
  }
  checkDatabaseFile(file);
  const db = new Database(file, {
    strict: true,
    readwrite: true,
    create: false,
  });
  try {
    db.exec(
      "PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=400;",
    );
    if (mode === "initialize") {
      db.transaction(() => {
        db.exec(initial);
        db.query("INSERT INTO schema_migrations VALUES (1,?,?)").run(
          MIGRATION_DIGEST,
          Date.now(),
        );
        db.query("INSERT INTO deployment VALUES (1,?)").run(identity);
      }).exclusive();
    }
    verifyIntegrity(db);
    if (
      db
        .query<
          { identity: string },
          []
        >("SELECT identity FROM deployment WHERE single=1")
        .get()?.identity !== identity
    )
      throw Error("Database belongs to another launch or budget");
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
export class EvidenceStore {
  constructor(readonly db: Database) {}
  checkpoint(name: string, value: unknown, now = Date.now()) {
    this.db
      .query(
        "INSERT INTO checkpoints VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      )
      .run(name, JSON.stringify(value), now);
  }
  read<T>(name: string): T | undefined {
    const row = this.db
      .query<
        { value: string },
        [string]
      >("SELECT value FROM checkpoints WHERE name=?")
      .get(name);
    return row ? (JSON.parse(row.value) as T) : undefined;
  }
  remember(
    snapshot: QuoteSnapshot,
    payload: unknown,
    refs: StoredReferenceObservation[],
  ) {
    this.db
      .transaction(() => {
        for (const ref of refs)
          this.db
            .query(
              "INSERT OR IGNORE INTO reference_observations VALUES (?,?,?)",
            )
            .run(ref.id, JSON.stringify(ref), ref.fetchedAt);
        this.db
          .query("INSERT OR IGNORE INTO snapshots VALUES (?,?,?)")
          .run(snapshot.id, JSON.stringify(payload), snapshot.fetchedAt);
      })
      .immediate();
  }
  note(category: string, detail: string, now = Date.now()) {
    if (
      !/^[a-z0-9_-]{1,32}$/.test(category) ||
      !/^[A-Z0-9_]{1,64}$/.test(detail)
    )
      throw Error("Log a diagnostic code only");
    this.db
      .query(
        "INSERT INTO diagnostics(observed_at,category,detail) VALUES (?,?,?)",
      )
      .run(now, category, detail);
  }
  prune(now = Date.now()) {
    this.db
      .transaction(() => {
        this.db
          .query("DELETE FROM diagnostics WHERE observed_at<?")
          .run(now - 86400000);
        this.db
          .query(
            "DELETE FROM checkpoints WHERE name LIKE 'activity:%' AND updated_at<?",
          )
          .run(now - 7 * 86400000);
        // Preserve submission identities and evidence for open attempts. Never
        // prune grant ownership or charges, even after the diagnostics expire.
        this.db
          .query(
            "DELETE FROM snapshots WHERE observed_at<? AND id NOT IN (SELECT json_extract(intent,'$.snapshot.id') FROM attempts WHERE live=1)",
          )
          .run(now - 7 * 86400000);
        this.db
          .query(
            "DELETE FROM reference_observations WHERE observed_at<? AND id NOT IN (SELECT value FROM attempts,json_each(intent,'$.snapshot.referenceObservationIds') WHERE live=1)",
          )
          .run(now - 7 * 86400000);
      })
      .immediate();
    this.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  }
}
