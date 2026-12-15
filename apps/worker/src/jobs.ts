import { z } from "zod";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  AddressSchema,
  AttemptStatusSchema,
  ExecuteBatchParamsSchema,
  GrantStatusSchema,
  MAX_EXECUTION_ATTEMPTS,
  HashSchema,
  ProgressSchema,
  MandateViewSchema,
  QuoteSnapshotSchema,
  U64Schema,
  PositiveU64Schema,
  ExecutionReceiptSchema,
  type AttemptStatus,
  type ExecutionReceipt,
  type GrantStatus,
  type LaunchBudget,
  type Progress,
  type Triple,
} from "@foliocash/contracts";
import { ServiceError, type Principal } from "@foliocash/service-auth";
import {
  decodeTransaction,
  verifyMandate,
  verifySignedTransaction,
  type LatestBlockhash,
} from "@foliocash/sdk";
import { EvidenceStore, openDatabase, RETIRED } from "./db";
import {
  ATTEMPT_LEDGER,
  AttemptLedger,
  attemptMessageKey,
  signingPosition,
} from "./attempt-ledger";
import type { AttemptStore } from "./attempt-store";
import { EXPORT_FENCE } from "./release-export";

const pin = HashSchema.refine((value) => !/^0+$/.test(value));
const exported = z.strictObject({
  state: z.literal("exported"),
  lastBackupAt: z.int().positive(),
  archiveSha256: pin,
  jobSha256: pin,
  journalSha256: pin,
  installationTargetSha256: pin,
  exporterSha256: pin,
  workerSha256: pin.optional(),
});

function exportHold() {
  return new ServiceError(
    503,
    "RESTORE_HOLD",
    "The journal requires a matching release export.",
    false,
  );
}

const IntentSchema = z.strictObject({
  mandate: MandateViewSchema,
  params: ExecuteBatchParamsSchema,
  snapshot: QuoteSnapshotSchema,
});
export type AttemptIntent = z.infer<typeof IntentSchema>;
export type Funding = { native: string; sources: Triple<string> };
export type Job = {
  id: string;
  kind: "grant" | "attempt";
  owner: string;
  reserved: string;
  charge: string;
  progress: Progress;
  bytes: Uint8Array | null;
  lastSendAt: number | null;
  intent: AttemptIntent | null;
  receipt: ExecutionReceipt | null;
};
type DbJob = {
  id: string;
  kind: "attempt" | "grant";
  owner: string;
  reserved: string;
  charge: string;
  progress: string;
  signature: string | null;
  signed_bytes: Uint8Array | null;
  last_send_at: number | null;
  intent: string | null;
  receipt: string | null;
};
type GrantRow = { id: string; user_hash: string; owner: string };
const select =
  "SELECT j.*,a.intent,a.receipt FROM jobs j LEFT JOIN attempts a ON a.id=j.id ";
const exhausted = (): never => {
  throw new ServiceError(
    409,
    "CAPACITY_EXHAUSTED",
    "The reserved starter supply is exhausted. No additional tokens were issued.",
  );
};
const conflict = (): never => {
  throw new ServiceError(
    409,
    "CLAIM_LIMIT",
    "This account or wallet already has a starter allocation.",
  );
};
function read(row: DbJob): Job {
  const progress = ProgressSchema.parse(JSON.parse(row.progress));
  if (
    ("signature" in progress ? (progress.signature ?? null) : null) !==
    row.signature
  )
    throw Error("Stored signature mismatch");
  return {
    id: row.id,
    kind: row.kind,
    owner: row.owner,
    reserved: U64Schema.parse(row.reserved),
    charge: U64Schema.parse(row.charge),
    progress,
    bytes: row.signed_bytes,
    lastSendAt: row.last_send_at,
    intent: row.intent ? IntentSchema.parse(JSON.parse(row.intent)) : null,
    receipt: row.receipt
      ? ExecutionReceiptSchema.parse(JSON.parse(row.receipt))
      : null,
  };
}
const pending = "('created','prepared','submitted','unknown','confirmed')";
export class Jobs extends EvidenceStore {
  #ledger?: AttemptLedger;
  #resumed?: z.infer<typeof exported>;
  async connectAttempts(
    store: AttemptStore,
    key: Uint8Array,
    mode: "initialize" | "resume",
  ) {
    if (this.#ledger) throw Error("Already tracking signing history");
    this.#ledger = await AttemptLedger.connect(this, store, key, mode);
  }
  hasAttemptMessage(message: Uint8Array, blockhash: string) {
    if (this.read(attemptMessageKey(message)) !== undefined) return true;
    // Also recognize immutable signed rows from a journal predating the
    // digest checkpoints. Equality includes every byte of the blockhash.
    const prior = this.db
      .query<
        { bytes: Uint8Array },
        [string]
      >("SELECT bytes FROM signed_identities s JOIN jobs j ON j.id=s.job_id WHERE j.kind='attempt' AND s.blockhash=?")
      .all(blockhash);
    return prior.some((row) =>
      Buffer.from(message).equals(
        decodeTransaction(row.bytes).message.serialize(),
      ),
    );
  }
  // The release exporter also takes an immediate writer lock. A new pause
  // cannot be committed between this check and the treasury signature.
  signGrant(id: string, owner: string, sign: () => Uint8Array) {
    return this.db
      .transaction(() => {
        this.assertWritable();
        const j = this.get(id);
        if (
          j.kind !== "grant" ||
          j.owner !== owner ||
          j.progress.stage !== "created"
        )
          throw Error("Grant reservation changed");
        return sign();
      })
      .immediate();
  }
  async signAttempt(
    id: string,
    message: Uint8Array,
    checkFresh: () => void,
    sign: () => void,
  ) {
    if (!this.#ledger) throw Error("Signing history is offline");
    await this.#ledger.sign(id, message, checkFresh, sign);
  }
  constructor(
    file: string,
    readonly budget: LaunchBudget,
    mode: "initialize" | "resume" = "resume",
  ) {
    super(openDatabase(file, budget, mode));
  }
  close() {
    this.#ledger?.close();
    this.db.close();
  }
  #checkHolds() {
    if (this.read(RETIRED) !== undefined)
      throw new ServiceError(
        503,
        "RESTORE_HOLD",
        "This journal was permanently retired.",
        false,
      );
    if (
      this.read("restoreHold") !== undefined ||
      this.read("restoreQuarantine") !== undefined
    )
      throw new ServiceError(
        503,
        "RESTORE_HOLD",
        "The restored journal requires reconciliation.",
        false,
      );
  }
  #checkArchive(fence: z.infer<typeof exported>) {
    const saved = this.read<{
      sha256: string;
      offVolume: boolean;
      lastBackupAt: number;
    }>("predeploy_backup");
    if (
      saved?.sha256 !== fence.archiveSha256 ||
      saved.lastBackupAt !== fence.lastBackupAt ||
      saved.offVolume !== true ||
      this.read("pendingExport:latest") !== undefined
    )
      throw exportHold();
  }
  // Only the first matching deployment can claim this export. Restarting
  // even that deployment requires the same explicit pin on each process.
  resumeExport(
    jobSha256: string,
    journalSha256: string,
    workerSha256: string,
    verifyTarget: (expected: string) => void,
  ) {
    if (this.#resumed || this.#ledger) throw exportHold();
    this.#resumed = this.db
      .transaction(() => {
        this.#checkHolds();
        const result = exported.safeParse(this.read(EXPORT_FENCE));
        if (!result.success) throw exportHold();
        const fence = result.data;
        if (
          !pin.safeParse(workerSha256).success ||
          fence.jobSha256 !== jobSha256 ||
          fence.journalSha256 !== journalSha256 ||
          fence.exporterSha256 === workerSha256 ||
          (fence.workerSha256 !== undefined &&
            fence.workerSha256 !== workerSha256)
        )
          throw exportHold();
        this.#checkArchive(fence);
        verifyTarget(fence.installationTargetSha256);
        const bound = { ...fence, workerSha256 };
        if (!fence.workerSha256) {
          // A queued deployment can outlive the export approval. Recheck
          // under the claim lock, without expiring a running deployment.
          const age = Date.now() - fence.lastBackupAt;
          if (!Number.isSafeInteger(age) || age < 0 || age >= 86_400_000)
            throw exportHold();
          this.checkpoint(EXPORT_FENCE, bound);
        }
        return bound;
      })
      .immediate();
  }
  assertWritable() {
    this.#checkHolds();
    // Re-read at every signing gate. A new export revokes the old writer
    // immediately, including while it is reserving a remote attempt marker.
    if (!isDeepStrictEqual(this.read(EXPORT_FENCE), this.#resumed))
      throw exportHold();
    if (this.#resumed) this.#checkArchive(this.#resumed);
  }
  get(id: string): Job {
    const row = this.db.query<DbJob, [string]>(select + "WHERE j.id=?").get(id);
    if (!row) throw Error("Missing job");
    return read(row);
  }
  pending(limit = 64) {
    return this.db
      .query<DbJob, [number]>(
        select +
          "WHERE j.stage IN " +
          pending +
          " ORDER BY j.updated_at,j.rowid LIMIT ?",
      )
      .all(limit)
      .map(read);
  }
  /** Rotate every inspected row even if its provider is unavailable. */
  rotate(id: string, now = Date.now()) {
    this.db
      .query(
        "UPDATE jobs SET updated_at=max(updated_at,?) WHERE id=? AND stage IN " +
          pending,
      )
      .run(now, id);
  }
  usage(kind: "grant" | "attempt") {
    const rows = this.db
      .query<
        { id: string; charge: string; stage: string; signature: string | null },
        [string]
      >("SELECT id,charge,stage,signature FROM jobs WHERE kind=?")
      .all(kind);
    let total = 0n,
      held = 0n,
      count = 0n,
      signed = 0n,
      awaiting = 0n;
    for (const row of rows) {
      const n = BigInt(U64Schema.parse(row.charge));
      total += n;
      if (row.signature !== null) signed++;
      else if (
        row.stage === "created" &&
        this.read("attempt-permit:" + row.id) === undefined
      )
        awaiting++;
      if (
        row.stage !== "finalized" &&
        row.stage !== "failed" &&
        row.stage !== "confirmed"
      ) {
        held += n;
        count++;
      }
    }
    const high =
      kind === "attempt" && this.read(ATTEMPT_LEDGER) !== undefined
        ? BigInt(signingPosition(this).high)
        : 0n;
    return {
      total,
      held,
      outstanding: count,
      count: BigInt(rows.length),
      signed,
      signedOrReserved: (signed > high ? signed : high) + awaiting,
    };
  }
  canReserveAttempt(fee: bigint, available: string) {
    if (this.read(ATTEMPT_LEDGER) !== undefined && !this.#ledger?.ready)
      return false;
    const used = this.usage("attempt");
    return (
      fee > 0n &&
      fee <= BigInt(this.budget.maxAttemptFeeLamports) &&
      used.signedOrReserved < MAX_EXECUTION_ATTEMPTS &&
      used.total + fee <= BigInt(this.budget.relayerBudgetLamports) &&
      used.held + fee <= BigInt(U64Schema.parse(available))
    );
  }
  grantCapacity(funds: Funding) {
    const b = this.budget,
      used = this.usage("grant");
    const cost = BigInt(b.grantLamports) + BigInt(b.grantFeeAndRentLamports);
    const limits = [
      BigInt(b.claimLimit) - used.count,
      (BigInt(b.grantBudgetLamports) - used.total) / cost,
      (BigInt(U64Schema.parse(funds.native)) - used.held) / cost,
    ];
    for (const [i, t] of b.sourceAmounts.entries()) {
      limits.push(BigInt(b.sourceBudgets[i]) / BigInt(t) - used.count);
      limits.push(
        BigInt(U64Schema.parse(funds.sources[i])) / BigInt(t) -
          used.outstanding,
      );
    }
    const n = limits.reduce((a, v) => (v < a ? v : a));
    return n > 0n ? n : 0n;
  }
  private reserve(
    kind: "grant" | "attempt",
    owner: string,
    cost: bigint,
    now: number,
  ) {
    this.assertWritable();
    const id = randomUUID(),
      p = ProgressSchema.parse({
        stage: "created",
        createdAt: now,
        updatedAt: now,
      });
    this.db
      .query(
        "INSERT INTO jobs(id,kind,owner,reserved,charge,stage,progress,created_at,updated_at) VALUES(?,?,?,?,?,'created',?,?,?)",
      )
      .run(
        id,
        kind,
        AddressSchema.parse(owner),
        String(cost),
        String(cost),
        JSON.stringify(p),
        now,
        now,
      );
    return id;
  }
  grantFor(p: Principal, id?: string): GrantStatus | null {
    const row = this.db
      .query<
        GrantRow,
        [string, string]
      >("SELECT id,user_hash,owner FROM grants WHERE user_hash=? AND owner=?")
      .get(p.userHash, p.owner);
    if (!row || (id && id !== row.id)) return null;
    return this.grant(row.id);
  }
  grant(id: string): GrantStatus {
    const j = this.get(id),
      b = this.budget;
    if (j.kind !== "grant") throw Error("Expected starter grant");
    return GrantStatusSchema.parse({
      idempotencyKey: id,
      owner: j.owner,
      registryHash: b.registryHash,
      sourceAmounts: b.sourceAmounts,
      lamports: b.grantLamports,
      progress: j.progress,
    });
  }
  reserveGrant(p: Principal, funds: Funding, now = Date.now()) {
    return this.db
      .transaction(() => {
        const { userHash, owner } = p,
          b = this.budget;
        HashSchema.parse(userHash);
        AddressSchema.parse(owner);
        const same = this.db
          .query<
            GrantRow,
            [string, string, string]
          >("SELECT id,user_hash,owner FROM grants WHERE registry_hash=? AND (user_hash=? OR owner=?)")
          .all(b.registryHash, userHash, owner);
        if (same.length) {
          if (
            same.length !== 1 ||
            same[0].user_hash !== userHash ||
            same[0].owner !== owner
          )
            conflict();
          return this.get(same[0].id);
        }
        if (this.grantCapacity(funds) < 1n) exhausted();
        const id = this.reserve(
          "grant",
          owner,
          BigInt(b.grantLamports) + BigInt(b.grantFeeAndRentLamports),
          now,
        );
        this.db
          .query("INSERT INTO grants VALUES (?,?,?,?,?,?,?,?)")
          .run(
            id,
            b.registryHash,
            userHash,
            owner,
            ...b.sourceAmounts,
            b.grantLamports,
          );
        return this.get(id);
      })
      .immediate();
  }
  busy(mandate: string) {
    return !!this.db
      .query("SELECT id FROM attempts WHERE mandate=? AND live=1")
      .get(mandate);
  }
  reserveAttempt(
    input: AttemptIntent,
    fee: string,
    available: string,
    now = Date.now(),
  ) {
    const intent = IntentSchema.parse(input),
      m = verifyMandate(intent.mandate),
      b = this.budget;
    const n = BigInt(PositiveU64Schema.parse(fee));
    if (
      m.planner !== b.planner ||
      m.registryHash !== b.registryHash ||
      intent.snapshot.registryHash !== m.registryHash ||
      m.accounting.lifecycle !== "active" ||
      m.accounting.sequence !== intent.params.expectedSequence ||
      (m.terms.mode === "complete_only" && intent.params.kind !== "complete") ||
      intent.snapshot.referenceObservationIds.length !== 3
    )
      throw Error("Unqualified planner attempt");
    return this.db
      .transaction(() => {
        // Count the pending signature in this same write transaction.
        if (!this.canReserveAttempt(n, available))
          throw new ServiceError(
            409,
            "RELAYER_EXHAUSTED",
            "The execution fee or attempt budget is unavailable.",
          );
        if (
          this.busy(m.address) ||
          this.db
            .query(
              "SELECT id FROM attempts WHERE mandate=? AND sequence=? AND accepted=1",
            )
            .get(m.address, m.accounting.sequence)
        )
          throw Error("Attempt already pending or committed");
        const id = this.reserve("attempt", m.owner, n, now);
        this.db
          .query("INSERT INTO attempts VALUES (?,?,?,?,NULL,1,0)")
          .run(id, m.address, m.accounting.sequence, JSON.stringify(intent));
        return this.get(id);
      })
      .immediate();
  }
  attempts(mandate: string) {
    return this.db
      .query<DbJob, [string]>(
        select + "WHERE a.mandate=? ORDER BY j.rowid DESC",
      )
      .all(mandate)
      .map((r) => this.asAttempt(read(r)));
  }
  private asAttempt(job: Job): AttemptStatus {
    if (!job.intent) throw Error("Attempt intent missing");
    const { params, snapshot, mandate } = job.intent;
    return AttemptStatusSchema.parse({
      ...params,
      mandate: mandate.address,
      snapshot,
      progress: job.progress,
      receipt: job.receipt,
    });
  }
  private set(
    job: Job,
    progress: Progress,
    charge = job.charge,
    receipt: ExecutionReceipt | null = null,
  ) {
    const p = ProgressSchema.parse(progress);
    if (job.kind === "attempt")
      this.asAttempt({ ...job, progress: p, receipt });
    const accepted = p.stage === "confirmed" || p.stage === "finalized";
    const active = p.stage !== "failed" && p.stage !== "finalized";
    const bytes = job.bytes,
      signature = "signature" in p ? (p.signature ?? null) : null;
    const result = this.db
      .query(
        "UPDATE jobs SET stage=?,progress=?,charge=?,updated_at=?,signature=?,signed_bytes=?,last_send_at=? WHERE id=? AND stage=? AND progress=?",
      )
      .run(
        p.stage,
        JSON.stringify(p),
        charge,
        p.updatedAt,
        signature,
        bytes,
        job.lastSendAt,
        job.id,
        job.progress.stage,
        JSON.stringify(job.progress),
      );
    if (result.changes !== 1) throw Error("Job changed during reconciliation");
    if (job.kind === "attempt")
      this.db
        .query("UPDATE attempts SET live=?,accepted=?,receipt=? WHERE id=?")
        .run(
          active ? 1 : 0,
          accepted ? 1 : 0,
          receipt ? JSON.stringify(receipt) : null,
          job.id,
        );
    return this.get(job.id);
  }
  async prepare(
    id: string,
    bytes: Uint8Array,
    validity: LatestBlockhash,
    expectedMessage: Uint8Array,
    now = Date.now(),
  ) {
    const raw = Uint8Array.from(bytes),
      tx = decodeTransaction(raw);
    const signature = await verifySignedTransaction(raw, expectedMessage);
    if (tx.message.recentBlockhash !== validity.blockhash)
      throw Error("Invalid transaction lifetime");
    return this.db
      .transaction(() => {
        this.assertWritable();
        const job = this.get(id),
          p = job.progress;
        if (p.stage !== "created")
          throw Error("Job already has a signed identity");
        if (
          job.kind === "attempt" &&
          this.read(ATTEMPT_LEDGER) !== undefined &&
          (!this.#ledger?.ready ||
            this.read("attempt-permit:" + job.id) === undefined ||
            this.read(attemptMessageKey(tx.message.serialize())) !== job.id)
        )
          throw Error("Unreserved attempt signature");
        const signer = (i: number) =>
          tx.message.staticAccountKeys[i]?.toBase58();
        if (
          job.kind === "grant"
            ? signer(0) !== this.budget.grantTreasury ||
              tx.signatures.length !== 1
            : signer(0) !== this.budget.relayer ||
              signer(1) !== this.budget.planner ||
              tx.signatures.length !== 2
        )
          throw Error("Unexpected job signer");
        this.db
          .query("INSERT INTO signed_identities VALUES (?,?,?,?,?,?,?)")
          .run(
            signature,
            id,
            raw,
            validity.blockhash,
            U64Schema.parse(validity.lastValidBlockHeight),
            job.reserved,
            now,
          );
        return this.set(
          { ...job, bytes: raw },
          {
            ...p,
            stage: "prepared",
            updatedAt: Math.max(now, p.updatedAt),
            blockhash: validity.blockhash,
            lastValidBlockHeight: validity.lastValidBlockHeight,
            signature,
          },
        );
      })
      .immediate();
  }
  submitted(id: string, now = Date.now(), expectedSignature?: string) {
    return this.db
      .transaction(() => {
        this.assertWritable();
        const j = this.get(id),
          p = j.progress;
        if (
          p.stage !== "prepared" &&
          p.stage !== "submitted" &&
          p.stage !== "unknown"
        )
          throw Error("Cannot broadcast this job");
        if (
          expectedSignature !== undefined &&
          p.signature !== expectedSignature
        )
          throw Error("Signed identity changed");
        const t = Math.max(now, p.updatedAt);
        return this.set(
          { ...j, lastSendAt: t },
          {
            stage: "submitted",
            createdAt: p.createdAt,
            updatedAt: t,
            submittedAt: p.stage === "prepared" ? t : p.submittedAt,
            signature: p.signature,
            blockhash: p.blockhash,
            lastValidBlockHeight: p.lastValidBlockHeight,
          },
        );
      })
      .immediate();
  }
  renewUnsentGrant(
    id: string,
    signature: string,
    finalizedHeight: string,
    now = Date.now(),
  ) {
    return this.db
      .transaction(() => {
        this.assertWritable();
        const job = this.get(id),
          p = job.progress;
        if (
          job.kind !== "grant" ||
          p.stage !== "prepared" ||
          job.lastSendAt !== null ||
          p.signature !== signature ||
          BigInt(U64Schema.parse(finalizedHeight)) <=
            BigInt(p.lastValidBlockHeight)
        )
          throw Error(
            "A grant can renew only after an unsent identity expired",
          );
        this.db
          .query("INSERT INTO unsent_expirations VALUES(?,?,?)")
          .run(signature, finalizedHeight, now);
        return this.set(
          { ...job, bytes: null },
          {
            stage: "created",
            createdAt: p.createdAt,
            updatedAt: Math.max(now, p.updatedAt),
          },
        );
      })
      .immediate();
  }
  unknown(id: string, now = Date.now()) {
    return this.db
      .transaction(() => {
        const j = this.get(id),
          p = j.progress;
        if (
          p.stage !== "submitted" &&
          p.stage !== "unknown" &&
          p.stage !== "confirmed"
        )
          return j;
        return this.set(j, {
          submittedAt: p.submittedAt,
          createdAt: p.createdAt,
          signature: p.signature,
          blockhash: p.blockhash,
          lastValidBlockHeight: p.lastValidBlockHeight,
          stage: "unknown",
          updatedAt: Math.max(now, p.updatedAt),
          error: {
            code: "OUTCOME_UNKNOWN",
            message: "The original signature is awaiting reconciliation.",
            retryable: false,
          },
        });
      })
      .immediate();
  }
  expireUnsent(id: string, now = Date.now()) {
    return this.db
      .transaction(() => {
        const j = this.get(id),
          p = j.progress;
        if (
          j.kind !== "attempt" ||
          p.stage !== "prepared" ||
          j.lastSendAt !== null
        )
          throw Error("A submitted signature needs chain reconciliation");
        return this.set(
          j,
          {
            stage: "failed",
            signature: p.signature,
            createdAt: p.createdAt,
            updatedAt: Math.max(now, p.updatedAt),
            error: {
              code: "UNSENT_EXPIRED",
              message:
                "The prepared transaction expired or became stale before broadcast.",
              retryable: false,
            },
          },
          "0",
        );
      })
      .immediate();
  }
  fail(
    id: string,
    code: "UNSIGNED_STALE" | "CHAIN_REJECTION" | "UNSIGNED_PAUSED",
    slot?: string,
    now = Date.now(),
  ) {
    return this.db
      .transaction(() => {
        const j = this.get(id),
          p = j.progress;
        if (
          p.stage === "finalized" ||
          p.stage === "failed" ||
          p.stage === "prepared" ||
          (code === "CHAIN_REJECTION"
            ? p.stage === "created" || !slot
            : p.stage !== "created" || !!slot)
        )
          throw Error("Unresolved signed identities must remain reserved");
        const signed =
          p.stage === "created"
            ? {}
            : { signature: p.signature, submittedAt: p.submittedAt, slot };
        return this.set(
          j,
          {
            stage: "failed",
            createdAt: p.createdAt,
            updatedAt: Math.max(now, p.updatedAt),
            ...signed,
            error: {
              code,
              message:
                code === "CHAIN_REJECTION"
                  ? "The transaction failed on chain. No fill was recorded."
                  : "The request changed before signing. No transaction was sent.",
              retryable: false,
            },
          },
          p.stage === "created" ? "0" : j.charge,
        );
      })
      .immediate();
  }
  land(
    id: string,
    stage: "confirmed" | "finalized",
    slot: string,
    receipt: ExecutionReceipt | null,
    now = Date.now(),
  ) {
    return this.db
      .transaction(() => {
        const j = this.get(id),
          p = j.progress;
        if (
          p.stage !== "submitted" &&
          p.stage !== "unknown" &&
          p.stage !== "confirmed"
        )
          throw Error("Job is not pending confirmation");
        if ((j.kind === "grant") !== (receipt === null))
          throw Error("Receipt type mismatch");
        if (
          p.stage === "confirmed" &&
          (slot !== p.slot ||
            JSON.stringify(receipt) !== JSON.stringify(j.receipt))
        )
          throw Error("Inconsistent finality evidence");
        const t = Math.max(now, p.updatedAt);
        const landed = this.set(
          j,
          {
            stage,
            slot,
            createdAt: p.createdAt,
            updatedAt: t,
            submittedAt: p.submittedAt,
            signature: p.signature,
            blockhash: p.blockhash,
            lastValidBlockHeight: p.lastValidBlockHeight,
          },
          j.charge,
          receipt,
        );
        if (j.kind === "attempt" && p.stage !== "confirmed")
          this.checkpoint("lastFillAt", t, t);
        return landed;
      })
      .immediate();
  }
}
