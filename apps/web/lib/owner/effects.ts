import {
  SOURCE_INDICES,
  TOKEN_PROGRAM,
  type MandateView,
} from "@foliocash/contracts";
import { base64 } from "@scure/base";
import {
  decodeTransaction,
  deriveAta,
  encodeMandate,
  verifyMandate,
  readMandate,
  sameBytes,
  verifySignedTransaction,
  type SignatureStatus,
} from "@foliocash/sdk";
import { ensure, readUnsigned } from "../draft";
import { object, type BrowserRpc } from "./chain";
import { addressOf, compose, type Action } from "./orders";
import type { Entry, Update } from "./journal";

export async function verifyStored(rpc: BrowserRpc, entry: Entry) {
  const original = await compose(rpc, entry.action, entry.blockhash);
  const bytes = base64.decode(entry.signedBase64);
  const signature = await verifySignedTransaction(
    bytes,
    original.message.serialize(),
  );
  ensure(
    signature === entry.signature,
    "The stored signature does not match the reviewed transaction.",
  );
  return bytes;
}
function token(
  rows: unknown,
  index: number,
  mint: string,
  owner: string,
  allowMissing = false,
) {
  ensure(
    Array.isArray(rows) && index >= 0,
    "The transaction is missing token balances.",
  );
  const found = rows
    .map(object)
    .filter((r) => r.accountIndex === String(index));
  if (!found.length && allowMissing) return 0n;
  ensure(
    found.length === 1 &&
      found[0].programId === TOKEN_PROGRAM &&
      found[0].owner === owner &&
      found[0].mint === mint,
    "Could not verify the token account in this transaction.",
  );
  return readUnsigned(object(found[0].uiTokenAmount).amount);
}
function checkTerms(action: Action, latest: MandateView) {
  const expected =
    action.kind === "create"
      ? { ...latest, ...action.params }
      : { ...action.mandate, accounting: latest.accounting };
  if (action.kind === "create") verifyMandate(latest, action.config.registry);
  if (action.kind === "recover") verifyMandate(latest, action.registry);
  ensure(
    sameBytes(encodeMandate(expected), encodeMandate(latest)),
    "The confirmed mandate differs from the approval.",
  );
}
function checkMovement(
  action: Action,
  latest: MandateView,
  meta: Record<string, unknown>,
  keys: string[],
) {
  checkTerms(action, latest);
  if (action.kind === "cancel") {
    ensure(
      latest.accounting.lifecycle === "cancelled",
      "The cancellation could not be verified on devnet.",
    );
    return null;
  }
  const registry =
    action.kind === "create" ? action.config.registry : action.registry;
  for (const i of SOURCE_INDICES) {
    if (action.kind === "recover" && action.index !== i) continue;
    const mint = registry.sources[i].mint;
    const from = keys.indexOf(deriveAta(latest.owner, mint));
    const to = keys.indexOf(deriveAta(latest.address, mint));
    const debit =
      token(meta.preTokenBalances, from, mint, latest.owner, true) -
      token(meta.postTokenBalances, from, mint, latest.owner, true);
    const before = token(
      meta.preTokenBalances,
      to,
      mint,
      latest.address,
      action.kind === "create",
    );
    const after = token(
      meta.postTokenBalances,
      to,
      mint,
      latest.address,
      action.kind === "recover" || action.params.terms.caps[i] === "0",
    );
    if (action.kind === "create") {
      const cap = BigInt(action.params.terms.caps[i]);
      ensure(
        debit === cap && after - before === cap,
        "Could not verify the approved vault deposits.",
      );
    } else {
      ensure(
        -debit === before &&
          after === 0n &&
          Array.isArray(meta.postBalances) &&
          readUnsigned(meta.postBalances[to]) === 0n,
        "The full vault return or account closure could not be verified.",
      );
      return String(before);
    }
  }
  return null;
}
export async function readEffect(
  rpc: BrowserRpc,
  entry: Entry,
  status: SignatureStatus,
  history?: unknown,
): Promise<Update> {
  const commitment = status.confirmationStatus;
  ensure(
    commitment === "confirmed" || commitment === "finalized",
    "Waiting for confirmation.",
  );
  const raw = object(
    history ??
      (await rpc.request("getTransaction", [
        entry.signature,
        { commitment, encoding: "base64", maxSupportedTransactionVersion: 0 },
      ])),
  );
  const meta = object(raw.meta);
  ensure(
    raw.slot === status.slot &&
      readUnsigned(raw.slot) >= BigInt(entry.contextSlot) &&
      Array.isArray(raw.transaction) &&
      raw.transaction.length === 2 &&
      raw.transaction[1] === "base64" &&
      raw.transaction[0] === entry.signedBase64,
    "This transaction has not been matched to the stored signature.",
  );
  const { submittedAt } = entry;
  const fee = readUnsigned(meta.fee);
  ensure(
    meta.err !== undefined &&
      fee === BigInt(entry.feeLamports) &&
      Array.isArray(meta.preBalances) &&
      Array.isArray(meta.postBalances),
    "The observed fee or balances were unexpected.",
  );
  const debit =
    readUnsigned(meta.preBalances[0]) - readUnsigned(meta.postBalances[0]);
  ensure(
    debit <= BigInt(entry.maximumDebitLamports) &&
      (status.err !== null || entry.action.kind === "cancel"
        ? debit === fee
        : entry.action.kind === "recover" || debit >= fee),
    "The wallet balance change could not be verified.",
  );
  if (status.err !== null) {
    ensure(
      commitment === "finalized" && meta.err !== null && meta.err !== undefined,
      "Waiting for a definite rejection.",
    );
    return { stage: "failed", slot: status.slot, returned: null, submittedAt };
  }
  ensure(meta.err === null, "The observed fee or result was unexpected.");
  const tx = decodeTransaction(base64.decode(entry.signedBase64));
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  if (tx.message.addressTableLookups.length) {
    const { writable, readonly } = object(meta.loadedAddresses);
    ensure(
      Array.isArray(writable) && Array.isArray(readonly),
      "Missing lookup table data.",
    );
    keys.push(...writable, ...readonly);
  }
  const latest = await readMandate(rpc, addressOf(entry.action), {
    commitment,
    minContextSlot: status.slot,
  });
  ensure(latest, "The signed transaction has no matching mandate yet.");
  const returned = checkMovement(entry.action, latest, meta, keys);
  return { stage: commitment, slot: status.slot, returned, submittedAt };
}
