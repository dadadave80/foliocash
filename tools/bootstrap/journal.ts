import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, relative } from "node:path";
import { Keypair } from "@solana/web3.js";
import { PositiveU64Schema, U64Schema } from "@foliocash/contracts";
import {
  buildTransaction,
  decodeTransaction,
  verifySignedTransaction,
  type SignatureStatus,
  type DevnetRpc,
  type TransactionInput,
} from "@foliocash/sdk";

type Row = {
  name: string;
  bytes: Uint8Array;
  signature: string;
  last_height: string;
  cost: string;
  state: string;
  slot: string | null;
};
export type BuildStep = Omit<TransactionInput, "feePayer" | "blockhash">;
export function operatorKey(path: string, expected: string) {
  if (!isAbsolute(path))
    throw Error("Set an absolute operator key path outside this project");
  const actual = realpathSync(path),
    stat = lstatSync(path);
  if (
    !relative(realpathSync("."), actual).startsWith("../") ||
    !stat.isFile() ||
    stat.uid !== process.getuid?.() ||
    stat.nlink !== 1 ||
    stat.size > 1024 ||
    (stat.mode & 0o077) !== 0
  )
    throw Error("Keep operator keys private outside the project");
  return Bun.file(actual)
    .json()
    .then((v) => {
      if (
        !Array.isArray(v) ||
        v.length !== 64 ||
        !v.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      )
        throw Error("Invalid key file");
      const k = Keypair.fromSecretKey(Uint8Array.from(v));
      if (k.publicKey.toBase58() !== expected)
        throw Error("Configured operator key mismatch");
      return k;
    });
}
function stableHash(x: unknown) {
  return createHash("sha256").update(JSON.stringify(x)).digest("hex");
}

/** One journal per program. Exact bytes and budget persist together before any send. */
export class BootstrapJournal {
  readonly db: Database;
  constructor(
    path: string,
    identity: unknown,
    readonly max: bigint,
  ) {
    PositiveU64Schema.parse(String(max));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (!existsSync(path)) closeSync(openSync(path, "wx", 0o600));
    const file = lstatSync(path);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.uid !== process.getuid?.() ||
      (file.mode & 0o077) !== 0
    )
      throw Error("Expected private bootstrap journal");
    this.db = new Database(path, { create: true, strict: true });
    if (
      this.db
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('meta','steps')",
        )
        .get()
    ) {
      this.db.close();
      throw Error("Unrecognized bootstrap database");
    }
    this.db
      .exec(`PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA busy_timeout=3000;
     CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY,value TEXT NOT NULL);
     CREATE TABLE IF NOT EXISTS steps (name TEXT PRIMARY KEY,bytes BLOB NOT NULL,signature TEXT NOT NULL UNIQUE,last_height TEXT NOT NULL,cost TEXT NOT NULL,state TEXT NOT NULL,slot TEXT);`);
    const id = stableHash({ identity, max: max.toString() });
    if (this.freeze("identity", id) !== id) {
      this.db.close();
      throw Error(
        "Bootstrap identity or debit limit changed. Reconcile the original journal.",
      );
    }
  }
  freeze<T>(name: string, input: T): T {
    this.db
      .query("INSERT OR IGNORE INTO meta VALUES (?,?)")
      .run(name, JSON.stringify(input));
    const row = this.db
      .query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?")
      .get(name)!;
    return JSON.parse(row.value) as T;
  }
  value<T>(name: string): T | undefined {
    const row = this.db
      .query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?")
      .get(name);
    return row ? (JSON.parse(row.value) as T) : undefined;
  }
  get(name: string) {
    return this.db
      .query<Row, [string]>("SELECT * FROM steps WHERE name=?")
      .get(name);
  }
  record(row: Omit<Row, "slot" | "state">) {
    this.db
      .transaction(() => {
        const rows = this.db.query<Row, []>("SELECT * FROM steps").all();
        if (rows.some((x) => x.state !== "finalized"))
          throw Error("Reconcile pending bootstrap step first");
        const total = rows.reduce(
          (s, x) => s + BigInt(PositiveU64Schema.parse(x.cost)),
          BigInt(PositiveU64Schema.parse(row.cost)),
        );
        if (total > this.max)
          throw Error("Bootstrap native debit limit reached");
        this.db
          .query("INSERT INTO steps VALUES (?,?,?,?,?,'prepared',NULL)")
          .run(row.name, row.bytes, row.signature, row.last_height, row.cost);
      })
      .immediate();
  }
  summary() {
    return this.db
      .query(
        "SELECT name,signature,last_height,cost,state,slot FROM steps ORDER BY rowid",
      )
      .all();
  }
  close() {
    this.db.close();
  }
}

export class Operator {
  constructor(
    readonly rpc: DevnetRpc,
    readonly journal: BootstrapJournal,
    readonly payer: Keypair,
  ) {}
  private async simulateDebit(
    bytes: Uint8Array,
    signers: Keypair[],
    sigVerify: boolean,
    minContextSlot?: string,
  ) {
    const keys = signers.map((k) => k.publicKey.toBase58());
    const before = await this.rpc.getMultipleAccounts(keys, {
      commitment: "confirmed",
      minContextSlot,
    });
    const simulation = await this.rpc.simulate(bytes, {
      accounts: keys,
      sigVerify,
      minContextSlot: before.contextSlot,
    });
    if (
      simulation.err !== null ||
      simulation.accounts?.length !== keys.length ||
      before.accounts.length !== keys.length
    )
      throw Error("Bootstrap simulation failed");
    const after = await this.rpc.getMultipleAccounts(keys, {
      commitment: "confirmed",
      minContextSlot: simulation.contextSlot,
    });
    let debit = 0n;
    for (const [i, account] of before.accounts.entries()) {
      const prior = BigInt(account?.lamports ?? "0"),
        post = BigInt(simulation.accounts[i]?.lamports ?? "0");
      if (prior !== BigInt(after.accounts[i]?.lamports ?? "0"))
        throw Error("Signer balance changed during simulation");
      if (prior > post) debit += prior - post;
    }
    if (!debit) throw Error("No fee observed in simulation");
    return debit;
  }
  private async finalized(row: Row, status: SignatureStatus | null) {
    if (status && status.confirmationStatus !== "finalized") return null;
    const landed = (await this.rpc.request("getTransaction", [
      row.signature,
      {
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      },
    ])) as {
      slot: string;
      meta: { err: unknown; preBalances: string[]; postBalances: string[] };
      transaction: [string, string];
    } | null;
    if (landed === null && !status && row.state !== "finalized") return null;
    if (
      !landed ||
      !PositiveU64Schema.safeParse(landed.slot).success ||
      (row.slot !== null && landed.slot !== row.slot) ||
      (status &&
        (landed.slot !== status.slot ||
          (status.err === null) !== (landed.meta?.err === null))) ||
      landed.meta?.err === undefined ||
      !Array.isArray(landed.transaction) ||
      landed.transaction.length !== 2 ||
      landed.transaction[1] !== "base64" ||
      landed.transaction[0] !== Buffer.from(row.bytes).toString("base64")
    )
      throw Error("Unverified finalized transaction");
    const cost = signerCost(row.bytes, landed.meta);
    if (cost > BigInt(row.cost))
      throw Error(
        "Landed debit exceeded the reservation. Stop for operator review.",
      );
    const ok = landed.meta.err === null;
    if (row.state === "finalized" && !ok)
      throw Error("Conflicting finalized history");
    this.journal.db
      .query("UPDATE steps SET state=?,slot=? WHERE name=? AND signature=?")
      .run(ok ? "finalized" : "failed", landed.slot, row.name, row.signature);
    if (!ok) throw Error("Finalized bootstrap failure");
    return { signature: row.signature, slot: landed.slot };
  }
  async perform(name: string, input: BuildStep, extra: Keypair[] = []) {
    await this.rpc.assertDevnet();
    const signers = [this.payer, ...extra],
      feePayer = this.payer.publicKey.toBase58();
    const compose = (blockhash: string) =>
      buildTransaction({
        computeUnitLimit: 1_400_000,
        priorityFeeMicroLamports: 0n,
        ...input,
        feePayer,
        blockhash,
      });
    let row = this.journal.get(name);
    if (!row) {
      const { blockhash, lastValidBlockHeight, contextSlot } =
        await this.rpc.getLatestBlockhash();
      const tx = compose(blockhash);
      const debit = await this.simulateDebit(
        tx.serialize(),
        signers,
        false,
        contextSlot,
      );
      tx.sign(signers);
      const bytes = tx.serialize(),
        signature = await verifySignedTransaction(bytes);
      this.journal.record({
        name,
        bytes,
        signature,
        last_height: lastValidBlockHeight,
        cost: String(debit),
      });
      row = this.journal.get(name)!;
    }
    const { bytes, signature } = row;
    const expected = compose(
      decodeTransaction(bytes).message.recentBlockhash,
    ).message.serialize();
    if ((await verifySignedTransaction(bytes, expected)) !== signature)
      throw Error("Stored transaction mismatch");
    if (row.state === "failed")
      throw Error(
        "Previous bootstrap transaction failed. Review before continuing.",
      );
    if (row.state === "finalized") return (await this.finalized(row, null))!;
    if (row.state !== "prepared" && row.state !== "submitted")
      throw Error("Unknown bootstrap state");
    const observed = await this.rpc.getSignatureStatus(signature);
    if (observed || row.state === "submitted") {
      const landed = await this.finalized(row, observed);
      if (landed) return landed;
    }
    if (!observed) {
      const height = U64Schema.parse(
        await this.rpc.request("getBlockHeight", [{ commitment: "confirmed" }]),
      );
      if (BigInt(height) > BigInt(row.last_height))
        throw Error(
          "Expired, unresolved bootstrap signature. Reconcile the original identity.",
        );
      if ((await this.simulateDebit(bytes, signers, true)) > BigInt(row.cost))
        throw Error("Current signed simulation exceeds reservation");
      const changed = this.journal.db
        .query(
          "UPDATE steps SET state='submitted' WHERE name=? AND signature=? AND state IN ('prepared','submitted')",
        )
        .run(name, signature);
      if (changed.changes !== 1)
        throw Error("Another operator changed this step");
      try {
        await this.rpc.send(bytes);
      } catch {
        /* Reconcile the original signature on a transport error. */
      }
    }
    const until = Date.now() + 90000;
    do {
      const status = await this.rpc.getSignatureStatus(signature);
      const result = await this.finalized(row, status);
      if (result) return result;
      await Bun.sleep(1300);
    } while (Date.now() < until);
    throw Error(
      "Outcome unknown. Rerun with the same journal and settings to reconcile.",
    );
  }
}

export function signerCost(
  bytes: Uint8Array,
  meta: { preBalances: string[]; postBalances: string[] },
) {
  const count = decodeTransaction(bytes).message.header.numRequiredSignatures;
  let total = 0n;
  for (let i = 0; i < count; i++) {
    const debit =
      BigInt(U64Schema.parse(meta.preBalances[i])) -
      BigInt(U64Schema.parse(meta.postBalances[i]));
    if (debit > 0n) total += debit;
  }
  if (!total) throw Error("No actual transaction fee");
  return total;
}
