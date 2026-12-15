import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  AddressSchema,
  ExecuteBatchParamsSchema,
  PositiveU64Schema,
  SignatureSchema,
  U64Schema,
} from "@foliocash/contracts";
import { SnapshotSchema, type Snapshot } from "./gate-evidence";
import {
  cases,
  campaignHash,
  requireGate,
  type GateCase,
  type GateInput,
} from "./gate-input";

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
  name: string;
  signature: string;
  fee: string;
  stage: Row["stage"];
  attempt: string;
  bytes: Uint8Array;
  post: string | null;
};

// Independent of the SQLite path. Only one process can acquire this permanent
// position. An interruption after acquisition and before SQLite persistence
// must stop for reconciliation, even when the signature never landed.
export function claimSigningPosition(
  root: string,
  input: GateInput,
  c: GateCase,
  message: Uint8Array,
  fee: string,
) {
  const hash = campaignHash(input);
  requireGate(
    cases.includes(c) &&
      BigInt(PositiveU64Schema.parse(fee)) <= BigInt(input.maxFeeLamports),
    "Invalid case signing position.",
  );
  mkdirSync(root, { mode: 0o700, recursive: true });
  const info = lstatSync(root);
  requireGate(
    info.isDirectory() &&
      info.uid === process.getuid?.() &&
      (info.mode & 0o077) === 0 &&
      realpathSync(root) === resolve(root),
    "Use a private gate marker directory.",
  );
  const path = resolve(root, input.relayer + "-" + c.name + ".json");
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(
      fd,
      JSON.stringify({
        campaign: hash,
        name: c.name,
        fee,
        message: Buffer.from(message).toString("base64"),
      }) + "\n",
    );
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dir = openSync(root, "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

export function checkContinuity(
  pre: Snapshot,
  c: GateCase,
  prefix: ReturnType<GateJournal["prefix"]>,
) {
  const prior = prefix.slice(0, cases.indexOf(c));
  const previous = prior.findLast((row, i) => cases[i].mandate === c.mandate);
  const expected = previous?.attempt.post?.mandate.accounting ?? {
    lifecycle: "active",
    sequence: "0",
    raised: "0",
    spent: ["0", "0", "0"],
  };
  requireGate(
    prior.length === cases.indexOf(c) &&
      prior.every(
        (row) =>
          row.attempt.stage === "verified" &&
          row.attempt.post &&
          BigInt(row.attempt.post.slot) <= BigInt(pre.slot),
      ) &&
      isDeepStrictEqual(pre.mandate.accounting, expected),
    "Probe pre-state does not follow the prior verified accounting and slots.",
  );
}

/** One immutable campaign per private file, including all future probes. */
export class GateJournal {
  readonly #db: Database;
  readonly #budget: bigint;
  readonly #maxFee: bigint;
  readonly #hash: string;
  constructor(path: string, input: GateInput, create: boolean) {
    this.#hash = campaignHash(input);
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
    const fresh = !existsSync(path);
    if (fresh) {
      requireGate(
        create,
        "No gate journal yet. Read-only checks cannot submit trades.",
      );
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "wx", 0o600));
    }
    const stat = lstatSync(path);
    requireGate(
      stat.isFile() &&
        stat.uid === process.getuid?.() &&
        stat.nlink === 1 &&
        (stat.mode & 0o077) === 0,
      "Gate journal must be a private file.",
    );
    this.#db = new Database(path, {
      strict: true,
      create: false,
      readwrite: true,
    });
    try {
      this.#db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;");
      if (fresh) {
        this.#db.exec("PRAGMA journal_mode=WAL;");
        this.#db
          .transaction(() => {
            this.#db.exec(`
   CREATE TABLE gate_campaign(id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL) STRICT;
   CREATE TABLE gate_attempts(name TEXT PRIMARY KEY, signature TEXT UNIQUE NOT NULL,
    stage TEXT NOT NULL CHECK(stage IN ('prepared','submitted','unknown','landed','verified')),
    bytes BLOB NOT NULL, attempt TEXT NOT NULL, fee TEXT NOT NULL, post TEXT, evidence TEXT) STRICT;
  `);
            this.#db
              .query("INSERT INTO gate_campaign(id,hash) VALUES(1,?)")
              .run(this.#hash);
          })
          .immediate();
      }
      const tables = this.#db
        .query<
          { name: string },
          []
        >("SELECT name FROM sqlite_master WHERE type IN ('table','trigger','view') ORDER BY name")
        .all();
      requireGate(
        tables.map((r) => r.name).join(",") === "gate_attempts,gate_campaign",
        "Restore the original, separate gate database.",
      );
      this.reserved();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }
  assertInput(input: GateInput) {
    requireGate(
      campaignHash(input) === this.#hash,
      "A signed gate input changed. Restore the full approved campaign.",
    );
  }
  close() {
    this.#db.close();
  }
  get(c: GateCase): Row | null {
    return this.prefix().find((row) => row.name === c.name)?.attempt ?? null;
  }
  prefix(): { name: string; attempt: Row }[] {
    const campaign = this.#db
      .query<{ hash: string }, []>("SELECT hash FROM gate_campaign WHERE id=1")
      .get();
    requireGate(
      campaign?.hash === this.#hash,
      "Journal differs from the full reviewed campaign.",
    );
    const rows = this.#db
      .query<
        DbRow,
        []
      >("SELECT name,signature,fee,stage,bytes,attempt,post FROM gate_attempts ORDER BY rowid")
      .all();
    let reserved = 0n;
    return rows.map((row, i) => {
      const attempt = stored.parse(JSON.parse(row.attempt));
      const fee = BigInt(attempt.fee);
      reserved += fee;
      requireGate(
        row.name === cases[i]?.name &&
          row.signature === attempt.signature &&
          row.fee === attempt.fee &&
          (i === rows.length - 1 || row.stage === "verified") &&
          (row.stage === "verified") === (row.post !== null) &&
          fee <= this.#maxFee &&
          reserved <= this.#budget,
        "Invalid gate journal sequence, signature or fee reservation.",
      );
      return {
        name: row.name,
        attempt: {
          ...attempt,
          stage: row.stage,
          bytes: new Uint8Array(row.bytes),
          post:
            row.post === null
              ? null
              : SnapshotSchema.parse(JSON.parse(row.post)),
        },
      };
    });
  }
  reserved() {
    return this.prefix().reduce((n, row) => n + BigInt(row.attempt.fee), 0n);
  }
  prepare(c: GateCase, a: Attempt, limit: bigint) {
    const { bytes, ...data } = a;
    const checked = stored.parse(data);
    this.#db
      .transaction(() => {
        requireGate(
          cases[this.prefix().length]?.name === c.name,
          "Expected the next probe in the reviewed sequence.",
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
