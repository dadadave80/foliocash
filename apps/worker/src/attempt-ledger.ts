import { createHash, createHmac } from "node:crypto";
import { Database } from "bun:sqlite";
import { z } from "zod";
import {
  HashSchema,
  MAX_EXECUTION_ATTEMPTS,
  type LaunchBudget,
} from "@foliocash/contracts";
import {
  checkDatabaseFile,
  deploymentId,
  EvidenceStore,
  provisionedLaunch,
  RETIRED,
  verifyIntegrity,
} from "./db";
import type { Jobs } from "./jobs";
import type { AttemptStore } from "./attempt-store";

// A SQLite snapshot and the finalized chain can both omit an expired, never
// broadcast signature. Count each entry into signing independently, before
// releasing the private key to the signer. No wallet data leaves the worker.
const limit = Number(MAX_EXECUTION_ATTEMPTS);
const state = z.strictObject({
  scope: HashSchema,
  high: z.int().min(0).max(limit),
});
export const ATTEMPT_LEDGER = "attemptLedger";
export const HANDOFF_ORIGIN = "handoffOrigin";
export function attemptMessageKey(message: Uint8Array) {
  return (
    "attempt-message:" + createHash("sha256").update(message).digest("hex")
  );
}
export function signingPosition(jobs: EvidenceStore) {
  return state.parse(jobs.read(ATTEMPT_LEDGER));
}

function signingKey(key: Uint8Array, scope: string, origin?: unknown) {
  if (key.length !== 32) throw Error("A private backup key is required");
  const hmac = createHmac("sha256", key).update(
    "FolioCash:attempts:v1:" + HashSchema.parse(scope),
  );
  // Only a handoff copy has this binding. A target already initialized
  // with the same key cannot be mistaken for an interrupted transfer.
  if (origin !== undefined) hmac.update(":handoff:" + HashSchema.parse(origin));
  return hmac.digest();
}

function marker(key: Buffer, index: number) {
  return createHmac("sha256", key)
    .update("index:" + index)
    .digest("hex");
}

export function openingMarker(key: Uint8Array, scope: string, origin?: string) {
  const derived = signingKey(key, scope, origin);
  try {
    return marker(derived, 0);
  } finally {
    derived.fill(0);
  }
}

// Read-only authentication. A release export may consume retained positions
// before snapshotting. Its final check at PUT still requires exact equality.
export async function verifiedMarkerHigh(
  journal: EvidenceStore,
  key: Uint8Array,
  remote: Pick<AttemptStore, "scope" | "highest" | "get">,
  mode: "exact" | "catch-up",
) {
  const { scope, high } = signingPosition(journal);
  const origin = HashSchema.parse(journal.read(HANDOFF_ORIGIN));
  if (scope !== remote.scope) throw Error("Attempt store changed");
  const derived = signingKey(key, scope, origin);
  try {
    const latest = await remote.highest();
    if (
      !Number.isSafeInteger(latest) ||
      latest < high ||
      latest > limit ||
      (mode === "exact" && latest !== high) ||
      (await remote.get(0)) !== marker(derived, 0) ||
      (high > 0 && (await remote.get(high)) !== marker(derived, high))
    )
      throw Error("Signing marker history missing or changed");
    for (let index = high + 1; index <= latest; index++) {
      if ((await remote.get(index)) !== marker(derived, index))
        throw Error("Signing marker history missing or changed");
    }
    return latest;
  } finally {
    derived.fill(0);
  }
}

// Opening coverage is checked with the worker stopped. Never initialize,
// resume or repair a missing journal from a read-only provider check.
export async function inspectUnusedJournal(
  file: string,
  budget: LaunchBudget,
  store: AttemptStore,
  key: Uint8Array,
) {
  const original = checkDatabaseFile(file);
  const db = new Database(file, { readonly: true, strict: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    const saved = new EvidenceStore(db);
    const version = () =>
      db.query<{ data_version: number }, []>("PRAGMA data_version").get()!
        .data_version;
    const before = version();
    verifyIntegrity(db);
    const { scope, high } = signingPosition(saved);
    if (
      !db
        .query("SELECT 1 FROM deployment WHERE single=1 AND identity=?")
        .get(deploymentId(budget)) ||
      db.query("SELECT 1 FROM jobs LIMIT 1").get() ||
      saved.read(RETIRED) !== undefined ||
      saved.read("restoreHold") !== undefined ||
      high !== 0 ||
      scope !== store.scope
    )
      throw Error("Expected unused worker journal for this launch");
    const derived = signingKey(key, scope, saved.read(HANDOFF_ORIGIN));
    try {
      if (
        (await store.get(0)) !== marker(derived, 0) ||
        (await store.highest()) !== 0 ||
        version() !== before
      )
        throw Error("Signing history missing, used or changed");
      const current = checkDatabaseFile(file);
      if (original.dev !== current.dev || original.ino !== current.ino)
        throw Error("Opening journal replaced");
    } finally {
      derived.fill(0);
    }
  } finally {
    db.close();
  }
}

export class AttemptLedger {
  #ready = false;
  // Only the process that created an unissued marker can know for certain
  // the signer was never called. A restart counts every retained marker.
  #unused: number | null = null;
  get ready() {
    return this.#ready;
  }
  private constructor(
    private readonly jobs: Jobs,
    private readonly store: AttemptStore,
    private readonly key: Buffer,
  ) {}
  private marker(index: number) {
    return marker(this.key, index);
  }
  private async read(index: number) {
    const stored = await this.store.get(index);
    if (stored === null) return false;
    if (stored !== this.marker(index))
      throw Error("Wrong launch or signing marker");
    return true;
  }
  static async connect(
    jobs: Jobs,
    store: AttemptStore,
    key: Uint8Array,
    mode: "initialize" | "resume",
  ) {
    jobs.assertWritable();
    const scope = HashSchema.parse(store.scope);
    const origin = jobs.read(HANDOFF_ORIGIN);
    // A local volume and its witness directory could be rolled back
    // together. This launch must never start on those two old copies.
    if (
      deploymentId(jobs.budget) === provisionedLaunch &&
      (!("offVolume" in store) ||
        store.offVolume !== true ||
        !HashSchema.safeParse(origin).success)
    )
      throw Error("This launch requires its off-volume handoff");
    if (mode === "initialize" && origin !== undefined)
      throw Error("A transferred journal requires its original marker");
    const derived = signingKey(key, scope, origin);
    const ledger = new AttemptLedger(jobs, store, derived);
    let high = 0;
    if (mode === "initialize") {
      if (
        jobs.read(ATTEMPT_LEDGER) !== undefined ||
        jobs.usage("attempt").count > 0n ||
        !(await store.create(0, ledger.marker(0)))
      )
        throw Error("Attempt history exists");
      // Verify create-if-absent semantics on this actual destination. A store
      // that silently overwrites the sentinel cannot protect against reuse.
      if (await store.create(0, ledger.marker(-1)))
        throw Error("Conditional create unavailable");
    } else {
      const saved = signingPosition(jobs);
      if (saved.scope !== scope) throw Error("Attempt store changed");
      high = saved.high;
    }
    // Never stop at the first missing slot in an older archive. A later
    // marker beyond a gap proves that the storage history is incomplete.
    const latest = await store.highest();
    if (
      !Number.isSafeInteger(latest) ||
      latest < high ||
      latest > limit ||
      !(await ledger.read(0)) ||
      (high > 0 && !(await ledger.read(high)))
    )
      throw Error("Missing signing history");
    // Each marker must exist before the worker can reserve the next one.
    // A stale archive catches up without reissuing a prior signing position.
    while (high < latest) {
      if (!(await ledger.read(++high))) throw Error("Missing signing marker");
    }
    if (mode === "initialize" && high !== 0)
      throw Error("Unrecognized signing history");
    jobs.db
      .transaction(() => {
        jobs.assertWritable();
        const current = jobs.read(ATTEMPT_LEDGER);
        if (
          jobs.read(HANDOFF_ORIGIN) !== origin ||
          (current && signingPosition(jobs).high > high) ||
          jobs.usage("attempt").signed > BigInt(high)
        )
          throw Error("Inconsistent signing count");
        jobs.checkpoint(ATTEMPT_LEDGER, { scope, high });
      })
      .immediate();
    ledger.#ready = true;
    return ledger;
  }
  /** Any uncertain external write disables new signing until a fresh read on restart. */
  async sign(
    id: string,
    message: Uint8Array,
    checkFresh: () => void,
    sign: () => void,
  ) {
    if (!this.#ready) throw Error("Signing count needs reconciliation");
    const { scope, high } = signingPosition(this.jobs);
    if (scope !== this.store.scope || high >= limit)
      throw Error("Signing limit unavailable");
    const name = "attempt-permit:" + id;
    const identity = attemptMessageKey(message);
    const verify = () => {
      this.jobs.assertWritable();
      const job = this.jobs.get(id);
      const saved = signingPosition(this.jobs);
      if (
        job.kind !== "attempt" ||
        job.progress.stage !== "created" ||
        this.jobs.read(name) !== undefined ||
        this.jobs.read(identity) !== undefined ||
        saved.high !== high ||
        saved.scope !== scope
      )
        throw Error("Signing reservation changed");
    };
    verify();
    this.#ready = false;
    const next = high + 1;
    const unused = this.#unused;
    this.#unused = null;
    if (
      (unused !== null && unused !== next) ||
      (unused === null &&
        !(await this.store.create(next, this.marker(next)))) ||
      !(await this.read(next))
    )
      throw Error("Signing marker requires reconciliation");
    const stale = this.jobs.db
      .transaction(() => {
        verify();
        // Storage and the SQLite writer lock can both outlast the quote.
        // There is no asynchronous step between this check and signing.
        try {
          checkFresh();
        } catch (error) {
          return { error };
        }
        this.jobs.checkpoint(name, next);
        this.jobs.checkpoint(identity, id);
        this.jobs.checkpoint(ATTEMPT_LEDGER, { scope, high: next });
        sign();
        return null;
      })
      .immediate();
    if (stale) {
      this.#unused = next;
      this.#ready = true;
      throw stale.error;
    }
    this.#ready = true;
  }
  close() {
    this.#ready = false;
    this.key.fill(0);
  }
}
