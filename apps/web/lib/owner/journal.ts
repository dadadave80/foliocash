import { z } from "zod";
import {
  SignatureSchema,
  U64Schema,
  AddressSchema,
} from "@foliocash/contracts";
import { ensure } from "../draft";
import {
  addressOf,
  conflictKey,
  ownerOf,
  TermsOfSendSchema,
  type Action,
} from "./orders";

export const EntrySchema = TermsOfSendSchema.extend({
  owner: AddressSchema,
  signature: SignatureSchema,
  signedBase64: z.base64().max(1644),
  waitingAcknowledged: z.literal(true).optional(),
  confirmedRecipient: AddressSchema.optional(),
  createdAt: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
  submittedAt: z.int().nonnegative().nullable(),
  stage: z.enum([
    "prepared",
    "submitted",
    "confirmed",
    "finalized",
    "failed",
    "unknown",
    "lapsed",
  ]),
  lapsedAtFinalizedHeight: U64Schema.optional(),
  slot: U64Schema.nullable(),
  returned: U64Schema.nullable(),
}).refine(
  (e) =>
    e.owner === ownerOf(e.action) &&
    (!e.waitingAcknowledged || e.action.kind === "create") &&
    (e.action.kind === "create" && e.action.params.recipient !== e.owner
      ? e.confirmedRecipient === e.action.params.recipient
      : e.confirmedRecipient === undefined) &&
    e.updatedAt >= e.createdAt &&
    (e.stage === "finalized" ||
      e.stage === "confirmed" ||
      e.stage === "failed") ===
      (e.slot !== null) &&
    (e.stage !== "submitted" || e.submittedAt !== null) &&
    (e.stage !== "prepared" || e.submittedAt === null) &&
    (e.stage === "lapsed"
      ? e.submittedAt === null &&
        e.lapsedAtFinalizedHeight !== undefined &&
        BigInt(e.lapsedAtFinalizedHeight) > BigInt(e.lastValidBlockHeight)
      : e.lapsedAtFinalizedHeight === undefined) &&
    (e.returned === null ||
      ((e.stage === "confirmed" || e.stage === "finalized") &&
        e.action.kind === "recover")),
);
export type Entry = z.infer<typeof EntrySchema>;
export type Update = Pick<
  Entry,
  "stage" | "slot" | "returned" | "submittedAt" | "lapsedAtFinalizedHeight"
>;

export function unresolved(e: Entry) {
  return (
    e.stage === "prepared" || e.stage === "submitted" || e.stage === "unknown"
  );
}
export function blocks(entries: Entry[], action: Action) {
  return entries.some(
    (e) =>
      e.owner === ownerOf(action) &&
      conflictKey(e.action) === conflictKey(action) &&
      (unresolved(e) ||
        (addressOf(e.action) === addressOf(action) &&
          (e.stage === "confirmed" || e.stage === "finalized") &&
          action.kind === "create")),
  );
}
export function move(entry: Entry, update: Update) {
  if (
    entry.stage === "finalized" ||
    entry.stage === "failed" ||
    entry.stage === "lapsed"
  )
    return entry;
  // A concurrent tab can start a send between the final RPC read and this
  // transaction. Never release the reservation after that durable transition.
  if (
    update.stage === "lapsed" &&
    (entry.stage !== "prepared" || entry.submittedAt !== null)
  )
    return entry;
  if (
    entry.stage === "confirmed" &&
    (update.stage === "submitted" || update.stage === "prepared")
  )
    return entry;
  if (entry.stage !== "prepared" && update.stage === "prepared") return entry;
  // A status update must never replace the approved action or its rent quote,
  // even if a caller supplies more fields than the Update type declares.
  return EntrySchema.parse({
    ...entry,
    stage: update.stage,
    slot: update.slot,
    returned: update.returned,
    ...(update.lapsedAtFinalizedHeight === undefined
      ? {}
      : { lapsedAtFinalizedHeight: update.lapsedAtFinalizedHeight }),
    submittedAt: entry.submittedAt ?? update.submittedAt,
    updatedAt: Math.max(Date.now(), entry.updatedAt),
  });
}
export type Journal = {
  list: (owner: string) => Promise<Entry[]>;
  record: (entry: Entry) => Promise<Entry>;
  update: (entry: Entry, change: Update) => Promise<Entry>;
};

// No fetch or wallet awaits are allowed inside an IndexedDB transaction.
// The promise resolves only after commit. A quota or storage failure therefore
// prevents sending any newly signed transaction.
const storeName = "owner-sends";
export class BrowserJournal implements Journal {
  constructor(private readonly dbName = "foliocash-devnet-v1") {}
  private open() {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(storeName, {
          keyPath: "signature",
        });
        store.createIndex("owner", "owner");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(Error("Storage unavailable"));
    });
  }
  private async operation<T>(
    owner: string,
    mode: IDBTransactionMode,
    fn: (rows: Entry[], store: IDBObjectStore) => T,
  ) {
    const db = await this.open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName, mode, { durability: "strict" });
        const store = tx.objectStore(storeName);
        const request = store.index("owner").getAll(owner);
        let result: T;
        tx.oncomplete = () => resolve(result);
        tx.onabort = () =>
          reject(tx.error ?? Error("Interrupted wallet journal transaction"));
        request.onsuccess = () => {
          try {
            result = fn(
              request.result.map((e) => EntrySchema.parse(e)),
              store,
            );
          } catch (error) {
            tx.abort();
            reject(error);
          }
        };
      });
    } finally {
      db.close();
    }
  }
  list(owner: string) {
    return this.operation(owner, "readonly", (rows) =>
      rows.sort((a, b) => b.createdAt - a.createdAt),
    );
  }
  record(input: Entry) {
    const entry = EntrySchema.parse(input);
    return this.operation(entry.owner, "readwrite", (rows, store) => {
      ensure(
        entry.stage === "prepared" && !blocks(rows, entry.action),
        "This action already has a signature. Check its progress in Portfolio.",
      );
      store.add(entry);
      return entry;
    });
  }
  update(entry: Entry, change: Update) {
    return this.operation(entry.owner, "readwrite", (rows, store) => {
      const previous = rows.find((e) => e.signature === entry.signature);
      ensure(
        previous &&
          previous.signedBase64 === entry.signedBase64 &&
          previous.waitingAcknowledged === entry.waitingAcknowledged &&
          previous.confirmedRecipient === entry.confirmedRecipient &&
          previous.blockhash === entry.blockhash &&
          previous.lastValidBlockHeight === entry.lastValidBlockHeight &&
          previous.maximumDebitLamports === entry.maximumDebitLamports &&
          previous.feeLamports === entry.feeLamports &&
          previous.contextSlot === entry.contextSlot &&
          JSON.stringify(previous.action) === JSON.stringify(entry.action),
        "The stored transaction has changed. Check its signature before continuing.",
      );
      if (change.stage === "submitted" && unresolved(previous)) {
        ensure(
          previous.stage === entry.stage &&
            previous.submittedAt === entry.submittedAt &&
            previous.updatedAt === entry.updatedAt,
          "Another tab changed this transaction. Refresh Wallet activity.",
        );
      }
      const next = move(previous, change);
      store.put(next);
      return next;
    });
  }
}
