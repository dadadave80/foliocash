import { Database } from "bun:sqlite";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import {
  AddressSchema,
  ExecuteBatchParamsSchema,
  PositiveU64Schema,
  SignatureSchema,
  U64Schema,
} from "@foliocash/contracts";
import { SnapshotSchema, digest, type Snapshot } from "./gate-evidence";
import { requireGate, type GateCase, type GateInput } from "./gate-input";

const stored = z.strictObject({
  signature: SignatureSchema,
  fee: PositiveU64Schema,
  validity: z.strictObject({
    blockhash: AddressSchema,
    contextSlot: U64Schema,
    lastValidBlockHeight: U64Schema,
  }),
  pre: SnapshotSchema,
  params: ExecuteBatchParamsSchema,
});
export type Attempt = z.infer<typeof stored> & { bytes: Uint8Array };
export type Row = Attempt & {
  stage: "prepared" | "submitted" | "unknown" | "landed" | "verified";
  post: Snapshot | null;
};
type DbRow = {
  stage: Row["stage"];
  attempt: string;
  bytes: Uint8Array;
  post: string | null;
};

/** One immutable campaign per file. Only unsigned future legs can change. */
export class GateJournal {
  readonly #db: Database;
  readonly #budget: bigint;
  readonly #maxFee: bigint;
  constructor(path: string, input: GateInput, create: boolean) {
    this.#budget = BigInt(input.budgetLamports);
    this.#maxFee = BigInt(input.maxFeeLamports);
    requireGate(
      path.endsWith(".sqlite") &&
        ![
          process.env.DATABASE_PATH || ".local/worker.sqlite",
          process.env.FOLIOCASH_CLI_DB || ".local/cli.sqlite",
        ].some((p) => resolve(path) === resolve(p)),
      "Use a dedicated gate SQLite journal.",
    );
    if (!existsSync(path)) {
      requireGate(
        create,
        "No gate journal yet. Read-only checks cannot submit trades.",
      );
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "wx", 0o600));
    }
    const stat = lstatSync(path);
    requireGate(
      stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0,
      "Gate journal must be a private file.",
    );
    this.#db = new Database(path, { strict: true });
    const unrelated = this.#db
      .query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('gate_campaign','gate_attempts') LIMIT 1",
      )
      .get();
    if (unrelated) this.#db.close();
    requireGate(
      !unrelated,
      "Gate journal shares another application's database.",
    );
    this.#db.exec(`
   PRAGMA journal_mode=WAL;
   PRAGMA synchronous=FULL;
   PRAGMA busy_timeout=5000;
   CREATE TABLE IF NOT EXISTS gate_campaign(id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS gate_attempts(name TEXT PRIMARY KEY, signature TEXT UNIQUE NOT NULL,
    stage TEXT NOT NULL CHECK(stage IN ('prepared','submitted','unknown','landed','verified')),
    bytes BLOB NOT NULL, attempt TEXT NOT NULL, fee TEXT NOT NULL, post TEXT, evidence TEXT) STRICT;
  `);
    const hash = digest({ ...input, legs: undefined });
    if (create)
      this.#db
        .query("INSERT OR IGNORE INTO gate_campaign(id,hash) VALUES(1,?)")
        .run(hash);
    const row = this.#db
      .query<{ hash: string }, []>("SELECT hash FROM gate_campaign WHERE id=1")
      .get();
    if (row?.hash !== hash) this.#db.close();
    requireGate(
      row?.hash === hash,
      "The journal belongs to a different campaign. Restore its original approved identities and budget.",
    );
  }
  close() {
    this.#db.close();
  }
  get(c: GateCase): Row | null {
    const row = this.#db
      .query<
        DbRow,
        [string]
      >("SELECT stage,bytes,attempt,post FROM gate_attempts WHERE name=?")
      .get(c.name);
    if (!row) return null;
    return {
      ...stored.parse(JSON.parse(row.attempt)),
      stage: row.stage,
      bytes: new Uint8Array(row.bytes),
      post:
        row.post === null ? null : SnapshotSchema.parse(JSON.parse(row.post)),
    };
  }
  reserved() {
    return this.#db
      .query<{ fee: string }, []>("SELECT fee FROM gate_attempts")
      .all()
      .reduce((n, row) => n + BigInt(PositiveU64Schema.parse(row.fee)), 0n);
  }
  prepare(c: GateCase, a: Attempt, limit: bigint) {
    const { bytes, ...data } = a;
    const checked = stored.parse(data);
    this.#db
      .transaction(() => {
        requireGate(
          !this.get(c),
          "Attempt already exists. Reconcile its exact signature.",
        );
        requireGate(
          !this.#db
            .query(
              "SELECT 1 FROM gate_attempts WHERE stage<>'verified' LIMIT 1",
            )
            .get(),
          "Reconcile the existing signed probe first.",
        );
        requireGate(
          limit <= this.#budget &&
            BigInt(checked.fee) <= this.#maxFee &&
            this.reserved() + BigInt(checked.fee) <= limit,
          "Campaign budget cannot cover the next signed probe.",
        );
        this.#db
          .query(
            "INSERT INTO gate_attempts(name,signature,stage,bytes,attempt,fee) VALUES(?,?,'prepared',?,?,?)",
          )
          .run(
            c.name,
            checked.signature,
            bytes,
            JSON.stringify(checked),
            checked.fee,
          );
      })
      .immediate();
  }
  transition(signature: string, stage: "submitted" | "unknown") {
    const row = this.#db
      .query(
        "UPDATE gate_attempts SET stage=? WHERE signature=? AND stage NOT IN ('landed','verified')",
      )
      .run(stage, signature);
    requireGate(row.changes === 1, "Signed attempt already resolved.");
  }
  landed(signature: string, slot: string, fee: string, err: unknown) {
    const row = this.#db
      .query(
        "UPDATE gate_attempts SET stage='landed',evidence=? WHERE signature=? AND stage<>'verified'",
      )
      .run(JSON.stringify({ slot, fee, err }), signature);
    requireGate(row.changes === 1, "Signed attempt already resolved.");
  }
  verified(signature: string, post: Snapshot, evidence: unknown) {
    const row = this.#db
      .query(
        "UPDATE gate_attempts SET stage='verified',post=?,evidence=? WHERE signature=? AND stage='landed'",
      )
      .run(JSON.stringify(post), JSON.stringify(evidence), signature);
    requireGate(row.changes === 1, "Signed attempt already resolved.");
  }
}
