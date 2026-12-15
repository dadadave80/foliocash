import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, openSync, closeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  PositiveU64Schema,
  SignatureSchema,
  U64Schema,
} from "@foliocash/contracts";
import type { LatestBlockhash } from "@foliocash/sdk";
import { operationId, type Action } from "./actions";
import { check } from "./common";

export type Prepared = {
  signature: string;
  bytes: Uint8Array;
  validity: LatestBlockhash;
  feePayer: string;
  reservedLamports: string;
  quote?: { fee: string; mandateRent: string; ataRent: string };
  action: Action;
};

/** Older fee-only reservations are exact. A combined ceiling cannot prove
 * what the owner authorized for fees separately from account deposits. */
export function costQuote(p: Prepared) {
  const create = p.action.kind === "create";
  const atas =
    p.action.kind === "create"
      ? 1 + p.action.intent.terms.caps.filter((cap) => cap !== "0").length
      : p.action.kind === "recover"
        ? 1
        : 0;
  check(
    p.quote || !atas,
    "Earlier CLI entry lacks a separate fee and rent quote. Keep its reservation and review the original signature.",
  );
  const fee = BigInt(
    PositiveU64Schema.parse(p.quote ? p.quote.fee : p.reservedLamports),
  );
  const mandateRent = BigInt(
    U64Schema.parse(p.quote ? p.quote.mandateRent : "0"),
  );
  const ataRent = BigInt(U64Schema.parse(p.quote ? p.quote.ataRent : "0"));
  check(
    (create ? mandateRent > 0n : mandateRent === 0n) &&
      (atas ? ataRent > 0n : ataRent === 0n) &&
      fee + mandateRent + BigInt(atas) * ataRent ===
        BigInt(PositiveU64Schema.parse(p.reservedLamports)),
    "Fee and rent quote differs from the signed transaction reservation.",
  );
  return { fee, mandateRent, ataRent };
}
export type Stage =
  | "prepared"
  | "submitted"
  | "unknown"
  | "confirmed"
  | "finalized"
  | "failed";
export type Entry = Prepared & {
  stage: Stage;
  firstBroadcastAt: number | null;
  slot: string | null;
  evidence: unknown;
};
type Row = {
  signature: string;
  bytes: Uint8Array;
  validity: string;
  feePayer: string;
  reservedLamports: string;
  quote: string | null;
  action: string;
  stage: Stage;
  firstBroadcastAt: number | null;
  slot: string | null;
  evidence: string | null;
};

/** This local client owns a separate database, with no access to the worker journal. */
export class Journal {
  readonly #db: Database;
  constructor(path: string) {
    check(
      path.endsWith(".sqlite") &&
        resolve(path) !==
          resolve(process.env.DATABASE_PATH || ".local/worker.sqlite"),
      "Use a dedicated CLI .sqlite journal separate from the worker.",
    );
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (!existsSync(path)) closeSync(openSync(path, "wx", 0o600));
    const stat = lstatSync(path);
    check(
      stat.isFile() && (stat.mode & 0o077) === 0,
      "Use a private CLI database file with owner-only access.",
    );
    this.#db = new Database(path, { create: true, strict: true });
    const foreign = this.#db
      .query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name<>'cli_actions' LIMIT 1",
      )
      .get();
    if (foreign) this.#db.close();
    check(!foreign, "Select an empty or existing FolioCash CLI journal.");
    this.#db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS cli_actions (
        signature TEXT PRIMARY KEY, op TEXT NOT NULL, bytes BLOB NOT NULL, validity TEXT NOT NULL,
        feePayer TEXT NOT NULL, reservedLamports TEXT NOT NULL, action TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('prepared','submitted','unknown','confirmed','finalized','failed')),
        createdAt INTEGER NOT NULL, firstBroadcastAt INTEGER, slot TEXT, evidence TEXT, quote TEXT
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS cli_pending_op ON cli_actions(op)
        WHERE stage IN ('prepared','submitted','unknown');
    `);
    // Preserve outstanding identities and reservations. Never reconstruct a
    // historical quote from today's rent or fee schedule.
    this.#db
      .transaction(() => {
        if (
          !this.#db
            .query(
              "SELECT 1 FROM pragma_table_info('cli_actions') WHERE name='quote'",
            )
            .get()
        )
          this.#db.exec("ALTER TABLE cli_actions ADD COLUMN quote TEXT");
      })
      .immediate();
  }
  close() {
    this.#db.close();
  }
  pending() {
    return this.#db
      .query(
        "SELECT signature,op,feePayer,reservedLamports,stage,createdAt,firstBroadcastAt FROM cli_actions WHERE stage IN ('prepared','submitted','unknown') ORDER BY createdAt",
      )
      .all();
  }
  hasPendingMandate(address: string) {
    return !!this.#db
      .query(
        "SELECT 1 FROM cli_actions WHERE instr(op, '/' || ? || '/') > 0 AND stage IN ('prepared','submitted','unknown') LIMIT 1",
      )
      .get(address);
  }
  reservedFor(payer: string) {
    const rows = this.#db
      .query<
        { reservedLamports: string },
        [string]
      >("SELECT reservedLamports FROM cli_actions WHERE feePayer=? AND stage IN ('prepared','submitted','unknown')")
      .all(payer);
    return rows.reduce(
      (sum, row) => sum + BigInt(U64Schema.parse(row.reservedLamports)),
      0n,
    );
  }
  unresolved(action: Action) {
    return this.#db
      .query<
        { signature: string },
        [string]
      >("SELECT signature FROM cli_actions WHERE op=? AND stage IN ('prepared','submitted','unknown')")
      .get(operationId(action));
  }
  get(signature: string): Entry {
    const row = this.#db
      .query<Row, [string]>("SELECT * FROM cli_actions WHERE signature=?")
      .get(SignatureSchema.parse(signature));
    check(row, "No matching signed transaction in this CLI journal.");
    return {
      ...row,
      bytes: new Uint8Array(row.bytes),
      action: JSON.parse(row.action),
      quote: row.quote === null ? undefined : JSON.parse(row.quote),
      validity: JSON.parse(row.validity),
      evidence: row.evidence === null ? null : JSON.parse(row.evidence),
    };
  }
  prepare(p: Prepared, balance: bigint, requiredNow?: bigint) {
    costQuote(p);
    const insert = this.#db.transaction(() => {
      const maximum = BigInt(U64Schema.parse(p.reservedLamports));
      const liquid = requiredNow ?? maximum;
      check(
        liquid > 0n &&
          liquid <= maximum &&
          (liquid === maximum || p.action.kind === "recover"),
        "Invalid liquid fee requirement.",
      );
      const prior = this.unresolved(p.action);
      check(
        !prior,
        "Reconcile the existing transaction first. Signature " +
          prior?.signature,
      );
      const reserved = this.reservedFor(p.feePayer) + liquid;
      check(
        reserved <= balance,
        "Insufficient devnet SOL after pending reservations.",
      );
      this.#db
        .query(
          "INSERT INTO cli_actions(signature,op,bytes,validity,feePayer,reservedLamports,action,stage,createdAt,quote) VALUES(?,?,?,?,?,?,?,'prepared',?,?)",
        )
        .run(
          SignatureSchema.parse(p.signature),
          operationId(p.action),
          p.bytes,
          JSON.stringify(p.validity),
          p.feePayer,
          p.reservedLamports,
          JSON.stringify(p.action),
          Date.now(),
          p.quote ? JSON.stringify(p.quote) : null,
        );
    });
    insert.immediate();
  }
  broadcast(signature: string, validateFresh?: () => void) {
    this.#db
      .transaction(() => {
        const r = this.#db
          .query(
            "UPDATE cli_actions SET stage='submitted', firstBroadcastAt=COALESCE(firstBroadcastAt,?) WHERE signature=? AND stage IN ('prepared','submitted','unknown')",
          )
          .run(Date.now(), signature);
        check(r.changes === 1, "Transaction has already been resolved.");
        // Check inside the write lock. If the queue or writer was slow, roll
        // back the send marker and keep the exact never-sent identity.
        validateFresh?.();
      })
      .immediate();
  }
  unknown(signature: string) {
    this.#db
      .query(
        "UPDATE cli_actions SET stage='unknown',slot=NULL,evidence=NULL WHERE signature=? AND stage IN ('submitted','confirmed')",
      )
      .run(signature);
  }
  // A prepared identity may have been delivered outside this process. Persist
  // the observation even if another RPC later loses its status or history.
  observed(signature: string) {
    this.#db
      .query(
        "UPDATE cli_actions SET stage='unknown' WHERE signature=? AND stage='prepared'",
      )
      .run(signature);
  }
  expirePrepared(signature: string, finalizedHeight: string) {
    const height = BigInt(U64Schema.parse(finalizedHeight));
    this.#db
      .transaction(() => {
        const row = this.get(signature);
        check(
          row.stage === "prepared" &&
            row.firstBroadcastAt === null &&
            height > BigInt(U64Schema.parse(row.validity.lastValidBlockHeight)),
          "Only an expired, never-broadcast transaction can release its reservation.",
        );
        const updated = this.#db
          .query(
            "UPDATE cli_actions SET stage='failed',evidence=? WHERE signature=? AND stage='prepared' AND firstBroadcastAt IS NULL",
          )
          .run(
            JSON.stringify({ error: "UNSENT_EXPIRED", finalizedHeight }),
            signature,
          );
        check(
          updated.changes === 1,
          "The transaction changed during expiry checks.",
        );
      })
      .immediate();
  }
  resolve(
    signature: string,
    stage: "confirmed" | "finalized" | "failed",
    slot: string,
    evidence: unknown,
  ) {
    this.#db
      .query(
        "UPDATE cli_actions SET stage=?,slot=?,evidence=? WHERE signature=? AND stage IN ('prepared','submitted','unknown','confirmed')",
      )
      .run(stage, U64Schema.parse(slot), JSON.stringify(evidence), signature);
  }
}
