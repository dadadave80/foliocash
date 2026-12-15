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
import {
  PositiveU64Schema,
  U64Schema,
  SignatureSchema,
} from "@foliocash/contracts";
import {
  buildTransaction,
  decodeTransaction,
  verifySignedTransaction,
  type SignatureStatus,
  type DevnetRpc,
  type TransactionInput,
} from "@foliocash/sdk";

export type OperatorRow = {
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
    mode?: "initial" | "resume" | "audit",
  ) {
    PositiveU64Schema.parse(String(max));
    const audit = mode === "audit";
    const resume = audit || mode === "resume" || (!mode && existsSync(path));
    if (!resume) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const dir = lstatSync(dirname(path));
    if (
      !dir.isDirectory() ||
      dir.uid !== process.getuid?.() ||
      (dir.mode & 0o077) !== 0
    )
      throw Error("Expected private journal directory");
    if (!resume) closeSync(openSync(path, "wx", 0o600));
    const file = lstatSync(path);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.uid !== process.getuid?.() ||
      (file.mode & 0o077) !== 0
    )
      throw Error("Expected private bootstrap journal");
    this.db = new Database(
      path,
      audit
        ? { readonly: true, create: false, strict: true }
        : { readwrite: true, create: false, strict: true },
    );
    try {
      const id = stableHash({ identity, max: max.toString() });
      if (resume) {
        const tables = this.db
          .query<
            { name: string },
            []
          >("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
          .all();
        if (
          tables.map((t) => t.name).join(",") !== "meta,steps" ||
          this.db
            .query(
              "SELECT 1 FROM sqlite_master WHERE type IN ('trigger','view')",
            )
            .get() ||
          this.value("identity") !== id
        )
          throw Error(
            "Bootstrap identity or debit limit changed. Reconcile the original journal.",
          );
      }
      if (audit) return;
      this.db.exec(
        "PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA busy_timeout=3000;",
      );
      if (!resume)
        this.db
          .transaction(() => {
            this.db
              .exec(`CREATE TABLE meta (key TEXT PRIMARY KEY,value TEXT NOT NULL);
          CREATE TABLE steps (name TEXT PRIMARY KEY,bytes BLOB NOT NULL,signature TEXT NOT NULL UNIQUE,last_height TEXT NOT NULL,cost TEXT NOT NULL,state TEXT NOT NULL,slot TEXT);`);
            this.freeze("identity", id);
          })
          .immediate();
    } catch (error) {
      this.db.close();
      throw error;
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
      .query<OperatorRow, [string]>("SELECT * FROM steps WHERE name=?")
      .get(name);
  }
  checkSequence(expected: string[], inspectFailure = false) {
    const rows = this.summary();
    let sum = 0n;
    for (const [i, row] of rows.entries()) {
      const finalized = row.state === "finalized";
      const failed =
        inspectFailure && row.state === "failed" && i === rows.length - 1;
      if (
        row.name !== expected[i] ||
        !(
          finalized ||
          failed ||
          (i === rows.length - 1 &&
            (row.state === "submitted" || row.state === "prepared"))
        ) ||
        (finalized || failed
          ? !PositiveU64Schema.safeParse(row.slot).success
          : row.slot !== null) ||
        !SignatureSchema.safeParse(row.signature).success ||
        !PositiveU64Schema.safeParse(row.last_height).success
      )
        throw Error("Unexpected operator journal sequence");
      sum += BigInt(PositiveU64Schema.parse(row.cost));
    }
    if (sum > this.max) throw Error("Bootstrap native debit limit reached");
  }
  checkBudget(debit: bigint) {
    const rows = this.summary();
    if (rows.some((x) => x.state !== "finalized"))
      throw Error("Reconcile pending bootstrap step first");
    if (
      debit <= 0n ||
      rows.reduce(
        (s, x) => s + BigInt(PositiveU64Schema.parse(x.cost)),
        debit,
      ) > this.max
    )
      throw Error("Bootstrap native debit limit reached");
  }
  record(row: Omit<OperatorRow, "slot" | "state">) {
    this.db
      .transaction(() => {
        this.checkBudget(BigInt(PositiveU64Schema.parse(row.cost)));
        this.db
          .query("INSERT INTO steps VALUES (?,?,?,?,?,'prepared',NULL)")
          .run(row.name, row.bytes, row.signature, row.last_height, row.cost);
      })
      .immediate();
  }
  summary() {
    return this.db
      .query<
        Omit<OperatorRow, "bytes">,
        []
      >("SELECT name,signature,last_height,cost,state,slot FROM steps ORDER BY rowid")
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
    private readonly checkReceipt?: (
      row: Readonly<OperatorRow>,
      landed: unknown,
    ) => Promise<void>,
    private readonly retryIdenticalBytes = false,
  ) {}
  async simulateDebit(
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
  private async finalized(row: OperatorRow, status: SignatureStatus | null) {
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
    await this.checkReceipt?.(row, landed);
    const cost = signerCost(row.bytes, landed.meta);
    if (cost > BigInt(row.cost))
      throw Error(
        "Landed debit exceeded the reservation. Stop for operator review.",
      );
    const ok = landed.meta.err === null;
    if (row.state === "finalized" && !ok)
      throw Error("Conflicting finalized history");
    const changed = this.journal.db
      .query(
        "UPDATE steps SET state=?,slot=? WHERE name=? AND signature=? AND state=? AND slot IS ?",
      )
      .run(
        ok ? "finalized" : "failed",
        landed.slot,
        row.name,
        row.signature,
        row.state,
        row.slot,
      );
    if (changed.changes !== 1)
      throw Error("Operator signature or state changed");
    if (!ok) throw Error("Finalized bootstrap failure");
    return { signature: row.signature, slot: landed.slot };
  }
  async perform(
    name: string,
    input: BuildStep,
    extra: Keypair[] = [],
    beforeSigningOrBroadcast?: (
      debit: bigint,
      message: Uint8Array,
    ) => Promise<void>,
    recorded?: { signature: string; minContextSlot: string },
  ) {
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
    if (recorded && row?.signature !== recorded.signature)
      throw Error("Expected existing prepared identity");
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
      this.journal.checkBudget(debit);
      await beforeSigningOrBroadcast?.(debit, tx.message.serialize());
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
      await beforeSigningOrBroadcast?.(
        BigInt(PositiveU64Schema.parse(row.cost)),
        expected,
      );
      const signedDebit = await this.simulateDebit(
        bytes,
        signers,
        true,
        recorded?.minContextSlot,
      );
      if (
        signedDebit > BigInt(row.cost) ||
        (beforeSigningOrBroadcast && signedDebit !== BigInt(row.cost))
      )
        throw Error("Current signed simulation exceeds reservation");
      const changed = this.journal.db
        .query(
          "UPDATE steps SET state='submitted' WHERE name=? AND signature=? AND state=? AND slot IS NULL",
        )
        .run(name, signature, row.state);
      if (changed.changes !== 1)
        throw Error("Another operator changed this step");
      row.state = "submitted";
      try {
        await this.rpc.send(bytes);
      } catch {
        /* Reconcile the original signature on a transport error. */
      }
    }
    const until = Date.now() + 90000;
    // An upload RPC may drop a packet even after returning its signature.
    // The durable identity never changes. Stop retries on any observation.
    let retries = this.retryIdenticalBytes && !observed ? 3 : 0;
    let retryAfter = Date.now() + 4000;
    do {
      const status = await this.rpc.getSignatureStatus(signature);
      const result = await this.finalized(row, status);
      if (result) return result;
      if (status) retries = 0;
      if (retries && Date.now() >= retryAfter && beforeSigningOrBroadcast) {
        const height = U64Schema.parse(
          await this.rpc.request("getBlockHeight", [
            { commitment: "confirmed" },
          ]),
        );
        if (BigInt(height) > BigInt(row.last_height)) retries = 0;
        else {
          const current = this.journal.get(name);
          if (
            current?.state !== "submitted" ||
            current.signature !== signature ||
            current.cost !== row.cost ||
            current.last_height !== row.last_height ||
            !Buffer.from(current.bytes).equals(bytes)
          )
            throw Error("Operator identity changed during confirmation");
          await beforeSigningOrBroadcast(BigInt(row.cost), expected);
          try {
            await this.rpc.send(bytes);
          } catch {
            // Keep reconciling the same signature until the deadline.
          }
          retries--;
          retryAfter = Date.now() + 4000;
        }
      }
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
