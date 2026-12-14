import { base64 } from "@scure/base";
import { verifySignedTransaction } from "@foliocash/sdk";
import { ensure, OwnerIssue, readUnsigned } from "../draft";
import { checkSelected, type Account } from "../session";
import { object, type BrowserRpc } from "./chain";
import { verifyStored, readEffect } from "./effects";
import {
  checkFunding,
  currentFunding,
  refreshFunding,
  type Refresh,
} from "./approval";
import {
  blocks,
  unresolved,
  type Entry,
  type Journal,
  type Update,
} from "./journal";
import { ownerOf, verifyPrompt, conflictKey, type Order } from "./orders";

const unknown = (entry: Entry): Update => ({
  stage: "unknown",
  slot: null,
  returned: null,
  submittedAt: entry.submittedAt,
});
function finalized(rpc: BrowserRpc, entry: Entry) {
  return rpc.request("getTransaction", [
    entry.signature,
    {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: 0,
    },
  ]);
}
async function fromHistory(rpc: BrowserRpc, entry: Entry, data: unknown) {
  const raw = object(data);
  return readEffect(
    rpc,
    entry,
    {
      slot: String(readUnsigned(raw.slot)),
      confirmationStatus: "finalized",
      err: object(raw.meta).err,
    },
    raw,
  );
}
export async function reconcile(
  rpc: BrowserRpc,
  journal: Journal,
  entry: Entry,
): Promise<Entry> {
  if (
    entry.stage === "finalized" ||
    entry.stage === "failed" ||
    entry.stage === "lapsed"
  )
    return entry;
  let change: Update;
  const prepared = entry.stage === "prepared" && entry.submittedAt === null;
  let observed = false;
  try {
    await rpc.assertDevnet();
    await verifyStored(rpc, entry);
    // Only an interrupted pre-broadcast write can lapse. Observe finalized
    // expiry first, then query history for this exact signed identity.
    const finalizedHeight = prepared
      ? readUnsigned(
          await rpc.request("getBlockHeight", [{ commitment: "finalized" }]),
        )
      : null;
    const status = await rpc.getSignatureStatus(entry.signature);
    observed = status !== null;
    if (status && status.confirmationStatus !== "processed") {
      change = await readEffect(rpc, entry, status);
    } else if (prepared && status) {
      change = unknown(entry);
    } else {
      if (
        finalizedHeight !== null &&
        finalizedHeight <= BigInt(entry.lastValidBlockHeight)
      )
        return entry;
      const tx = status ? null : await finalized(rpc, entry);
      if (tx !== null) {
        observed = true;
        change = await fromHistory(rpc, entry, tx);
      } else if (prepared && finalizedHeight !== null) {
        change = {
          stage: "lapsed",
          lapsedAtFinalizedHeight: String(finalizedHeight),
          slot: null,
          returned: null,
          submittedAt: null,
        };
      } else {
        if (entry.stage === "unknown") return entry;
        const height = readUnsigned(
          await rpc.request("getBlockHeight", [{ commitment: "confirmed" }]),
        );
        if (
          height <= BigInt(entry.lastValidBlockHeight) &&
          entry.stage !== "confirmed"
        )
          return entry;
        change = unknown(entry);
      }
    }
  } catch {
    if (prepared && !observed) return entry;
    change = unknown(entry);
  }
  return journal.update(entry, change);
}
async function broadcast(
  rpc: BrowserRpc,
  journal: Journal,
  account: Account,
  entry: Entry,
  refresh: Refresh,
  reviewed?: Order["reviewed"],
) {
  const bytes = await verifyStored(rpc, entry);
  checkSelected(account);
  const valid = async () => {
    const height = readUnsigned(
      await rpc.request("getBlockHeight", [{ commitment: "confirmed" }]),
    );
    ensure(
      height <= BigInt(entry.lastValidBlockHeight),
      entry.stage === "prepared"
        ? "This signature expired before broadcast. Check Wallet activity to confirm final expiry."
        : "This signature has expired without a verified outcome. Check devnet history before taking further action.",
    );
  };
  await valid();
  if (entry.action.kind === "create") {
    if (!reviewed || !currentFunding(reviewed)) {
      reviewed = await refresh(rpc, account, entry.action);
      await valid();
    }
    checkFunding(
      entry,
      reviewed,
      entry.waitingAcknowledged === true,
      entry.confirmedRecipient,
    );
  }
  checkSelected(account);
  const pending = await journal.update(entry, {
    stage: "submitted",
    submittedAt: Date.now(),
    slot: null,
    returned: null,
  });
  if (pending.stage !== "submitted") return pending;
  try {
    checkSelected(account);
    const signature = await rpc.send(bytes);
    ensure(
      signature === entry.signature,
      "Unexpected signature returned by devnet.",
    );
    return pending;
  } catch {
    return journal.update(pending, unknown(pending));
  }
}
export async function resend(
  rpc: BrowserRpc,
  journal: Journal,
  account: Account,
  entry: Entry,
  refresh: Refresh = refreshFunding,
) {
  checkSelected(account);
  ensure(
    account.address === entry.owner && unresolved(entry),
    "This signature is no longer pending under your wallet.",
  );
  await rpc.assertDevnet();
  const current = (await journal.list(account.address)).find(
    (e) => e.signature === entry.signature,
  );
  ensure(
    current && unresolved(current),
    "This signature is no longer pending.",
  );
  const status = await rpc.getSignatureStatus(entry.signature);
  if (status) return reconcile(rpc, journal, current);
  const tx = await finalized(rpc, current);
  if (tx !== null) {
    await verifyStored(rpc, current);
    return journal.update(current, await fromHistory(rpc, current, tx));
  }
  return broadcast(rpc, journal, account, current, refresh);
}
export async function submitOrder(
  rpc: BrowserRpc,
  journal: Journal,
  account: Account,
  order: Order,
  {
    acknowledged = false,
    confirmedRecipient,
    refresh = refreshFunding,
  }: {
    acknowledged?: boolean;
    confirmedRecipient?: string;
    refresh?: Refresh;
  } = {},
) {
  const { unsigned, reviewed, ...record } = order;
  const run = async () => {
    checkSelected(account);
    ensure(
      account.address === ownerOf(record.action),
      "Select the original wallet to continue.",
    );
    const rows = await journal.list(account.address);
    ensure(
      !blocks(rows, record.action),
      "A signature already exists for this action. Check Wallet activity in Mandates before proceeding.",
    );
    const expected = await verifyPrompt(rpc, order);
    checkSelected(account);
    if (record.action.kind === "create")
      checkFunding(record, reviewed, acknowledged, confirmedRecipient);
    let signed: Uint8Array;
    try {
      signed = await account.sign(new Uint8Array(unsigned));
    } catch {
      throw new OwnerIssue(
        "The wallet did not return a signature. Nothing was sent by FolioCash.",
      );
    }
    checkSelected(account);
    const signature = await verifySignedTransaction(signed, expected);
    const now = Date.now();
    const entry = await journal.record({
      ...record,
      ...(record.action.kind === "create" && confirmedRecipient
        ? { confirmedRecipient }
        : {}),
      ...(record.action.kind === "create" && acknowledged
        ? { waitingAcknowledged: true }
        : {}),
      owner: account.address,
      signature,
      signedBase64: base64.encode(signed),
      stage: "prepared",
      createdAt: now,
      updatedAt: now,
      submittedAt: null,
      slot: null,
      returned: null,
    });
    return broadcast(rpc, journal, account, entry, refresh, reviewed);
  };
  // Also prevent two tabs from prompting the same wallet concurrently.
  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request(
      "foliocash:" + account.address + ":" + conflictKey(record.action),
      { ifAvailable: true },
      async (lock) => {
        ensure(lock, "Another tab has this wallet request open.");
        return run();
      },
    );
  }
  return run();
}
