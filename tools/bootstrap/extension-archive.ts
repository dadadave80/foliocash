import { isDeepStrictEqual } from "node:util";
import { nativeBalance } from "../../apps/worker/src/chain";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  PositiveU64Schema as positive,
  SignatureSchema,
  AddressSchema,
} from "@foliocash/contracts";
import {
  decodeTransaction,
  verifySignedTransaction,
  verifyLookupTableAccount,
  type DevnetRpc,
} from "@foliocash/sdk";
import type { BootstrapJournal, OperatorRow } from "./journal";
import { absent } from "./expiry";

export const extensionName = "lookup-extend-0";
const recordKey = "expired-first-extension";
const digestKey = "expired-first-extension-digest";
const observed = z.strictObject({
  slot: positive,
  height: positive,
  blockhashSlot: positive,
  confirmedSlot: positive,
  accountsSlot: positive,
  statusSlot: positive,
  payerLamports: positive,
  tableLamports: positive,
});
const schema = z.strictObject({
  name: z.literal(extensionName),
  table: AddressSchema,
  state: z.literal("prepared"),
  slot: z.null(),
  signature: SignatureSchema,
  last_height: positive,
  cost: positive,
  bytes: z.base64().max(1644),
  configured: observed,
  publicDevnet: observed,
  replacement: SignatureSchema,
  replacementHeight: positive,
  replacementContextSlot: positive,
});
type Archive = z.infer<typeof schema>;
const digest = (value: Archive) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function readExtensionArchive(journal: BootstrapJournal) {
  const value = journal.value(recordKey),
    hash = journal.value(digestKey);
  if (value === undefined && hash === undefined) return undefined;
  const record = schema.parse(value);
  if (digest(record) !== hash) throw Error("Damaged extension archive");
  return record;
}

// Both rows and the replacement transaction are written under the same lock.
export function archiveExtension(journal: BootstrapJournal, input: Archive) {
  const record = schema.parse(input);
  const insert = journal.db.query("INSERT INTO meta(key,value) VALUES (?,?)");
  insert.run(recordKey, JSON.stringify(record));
  insert.run(digestKey, JSON.stringify(digest(record)));
}

export async function verifyExtensionArchive(
  rpc: Pick<DevnetRpc, "request">,
  archive: Archive | undefined,
  rows: OperatorRow[],
) {
  if (!archive) return;
  const created = rows.find((r) => r.name === "lookup-create"),
    active = rows.find((r) => r.name === extensionName);
  if (
    !active ||
    !created?.slot ||
    created.state !== "finalized" ||
    active.signature !== archive.replacement ||
    active.last_height !== archive.replacementHeight ||
    active.cost !== archive.cost ||
    rows.some((r) => r.signature === archive.signature) ||
    archive.configured.payerLamports !== archive.publicDevnet.payerLamports ||
    archive.configured.tableLamports !== archive.publicDevnet.tableLamports ||
    BigInt(archive.last_height) < BigInt(created.last_height)
  )
    throw Error("Unbound first extension archive");
  let min = 0n;
  for (const o of [archive.configured, archive.publicDevnet]) {
    if (
      BigInt(o.height) <= BigInt(archive.last_height) ||
      BigInt(o.height) >= BigInt(active.last_height) ||
      BigInt(o.slot) <= BigInt(created.slot) ||
      [o.blockhashSlot, o.confirmedSlot, o.statusSlot, o.accountsSlot].some(
        (s) => BigInt(s) < BigInt(o.slot),
      ) ||
      BigInt(archive.replacementContextSlot) < BigInt(o.accountsSlot) ||
      (active.slot &&
        (BigInt(active.slot) <= BigInt(o.accountsSlot) ||
          BigInt(active.slot) < BigInt(archive.replacementContextSlot)))
    )
      throw Error("Invalid lookup extension expiry evidence");
    if (BigInt(o.accountsSlot) > min) min = BigInt(o.accountsSlot);
  }
  const oldBytes = Buffer.from(archive.bytes, "base64"),
    replacement = decodeTransaction(active.bytes).message;
  const ix = replacement.compiledInstructions.at(-1);
  if (
    !ix ||
    replacement.staticAccountKeys[ix.accountKeyIndexes[0]]?.toBase58() !==
      archive.table
  )
    throw Error("Archived table differs from extension");
  const oldHash = decodeTransaction(oldBytes).message.recentBlockhash;
  if (
    oldHash === replacement.recentBlockhash ||
    (await verifySignedTransaction(active.bytes)) !== active.signature
  )
    throw Error("Invalid replacement identity");
  // The history audit independently reconstructs the active instruction. Only
  // the recent blockhash can differ from the retired message.
  replacement.recentBlockhash = oldHash;
  if (
    (await verifySignedTransaction(oldBytes, replacement.serialize())) !==
    archive.signature
  )
    throw Error("Invalid retired extension");
  await absent(rpc, archive.signature, String(min));
  return {
    name: extensionName,
    signature: archive.signature,
    replacement: active.signature,
  };
}

export function extensionBarrier(a: Archive) {
  return BigInt(a.configured.accountsSlot) > BigInt(a.publicDevnet.accountsSlot)
    ? a.configured.accountsSlot
    : a.publicDevnet.accountsSlot;
}
export function requireReplacementSlot(a: Archive, slot: unknown) {
  if (
    BigInt(positive.parse(slot)) <= BigInt(extensionBarrier(a)) ||
    BigInt(positive.parse(slot)) < BigInt(a.replacementContextSlot)
  )
    throw Error("Replacement receipt predates expiry checks");
}

/** During recovery the authority remains the only payer and the registry
 * must still be absent. A retry must observe the exact same empty table. */
export async function checkTableState(
  rpc: Pick<DevnetRpc, "getMultipleAccounts">,
  terms: {
    authority: string;
    table: string;
    registry: string;
    payerLamports: string;
    tableLamports: string;
  },
  minContextSlot: string,
  commitment: "confirmed" | "finalized",
  expected: string[] = [],
) {
  const { authority, table, registry, payerLamports, tableLamports } = terms;
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(
    [table, authority, registry],
    { commitment, minContextSlot },
  );
  const [account, payer, registryAccount] = accounts;
  if (
    BigInt(contextSlot) < BigInt(minContextSlot) ||
    accounts.length !== 3 ||
    !account ||
    account.contextSlot !== contextSlot ||
    payer?.contextSlot !== contextSlot ||
    registryAccount !== null ||
    account.data.length !== 56 + 32 * expected.length ||
    account.lamports !== tableLamports ||
    nativeBalance(payer, authority) !== payerLamports
  )
    throw Error("Unexpected payer, registry or table balance");
  const lookup = verifyLookupTableAccount(account, table, expected);
  if (
    lookup.state.authority?.toBase58() !== authority ||
    !isDeepStrictEqual(
      lookup.state.addresses.map((k) => k.toBase58()),
      expected,
    )
  )
    throw Error("Lookup authority or ordered contents changed");
  return contextSlot;
}
