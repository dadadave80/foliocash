import { z } from "zod";
import {
  SystemInstruction,
  TransactionInstruction,
  type VersionedMessage,
} from "@solana/web3.js";
import { PositiveU64Schema, U64Schema } from "@foliocash/contracts";
import type { BuildStep } from "./journal";

const transactionError = z.union([
  z.null(),
  z.string().min(1),
  z.record(z.string(), z.unknown()),
]);
export const setupReceipt = z.object({
  slot: PositiveU64Schema,
  transaction: z.tuple([z.base64(), z.literal("base64")]),
  meta: z.object({
    err: transactionError,
    fee: PositiveU64Schema,
    preBalances: z.array(U64Schema),
    postBalances: z.array(U64Schema),
  }),
});

type Effects = z.infer<typeof setupReceipt>["meta"];

function checkPrefund(
  message: VersionedMessage,
  plan: BuildStep,
  { preBalances, postBalances }: Effects,
  principal: bigint,
) {
  const credited = new Set<number>();
  for (const ix of plan.instructions) {
    if (!(ix instanceof TransactionInstruction))
      throw Error("Expected native funding instructions");
    const { fromPubkey, toPubkey, lamports } =
      SystemInstruction.decodeTransfer(ix);
    const index = message.staticAccountKeys.findIndex((k) =>
      k.equals(toPubkey),
    );
    if (
      !fromPubkey.equals(message.staticAccountKeys[0]) ||
      index <= 0 ||
      credited.has(index) ||
      lamports <= 0n ||
      preBalances[index] !== "0" ||
      postBalances[index] !== String(lamports)
    )
      throw Error("Unexpected setup fee-wallet credit");
    principal -= lamports;
    credited.add(index);
  }
  if (credited.size !== 2 || principal !== 0n)
    throw Error("Unexpected setup prefund amount");
}

/** Check effects only after authenticating the exact message and all signatures.
 * Keep the last observed balance for each signer across the ordered receipts. */
export function setupEffects(baseFee: string) {
  const perSignature = BigInt(PositiveU64Schema.parse(baseFee));
  const balances = new Map<string, string>();
  return (
    row: { name: string; cost: string },
    message: VersionedMessage,
    plan: BuildStep,
    meta: Effects,
  ) => {
    const { preBalances: before, postBalances: after } = meta;
    const count = message.header.numRequiredSignatures;
    const length =
      message.staticAccountKeys.length +
      message.addressTableLookups.reduce(
        (n, t) => n + t.writableIndexes.length + t.readonlyIndexes.length,
        0,
      );
    const fee = BigInt(meta.fee);
    const reserved = BigInt(PositiveU64Schema.parse(row.cost));
    if (
      before.length !== length ||
      after.length !== length ||
      fee !== perSignature * BigInt(count) ||
      fee > reserved
    )
      throw Error("Conflicting setup receipt fee or balance count");

    const delta = before.map((amount, i) => BigInt(amount) - BigInt(after[i]));
    const debit = meta.err === null ? reserved : fee;
    const principal = debit - fee;
    if (meta.err !== null) {
      if (delta.some((amount, i) => amount !== (i === 0 ? fee : 0n)))
        throw Error("Rejected transaction changed balances beyond its fee");
    } else {
      const pool = row.name.startsWith("pool-");
      if (
        (pool && (count !== 2 || principal === 0n)) ||
        delta[0] !== (pool ? fee : debit) ||
        delta
          .slice(1, count)
          .some((amount) => amount !== (pool ? principal : 0n)) ||
        delta
          .slice(count)
          .some(
            (amount, i) =>
              amount > 0n ||
              (amount !== 0n && !message.isAccountWritable(i + count)),
          ) ||
        delta.reduce((sum, amount) => sum + amount, 0n) !== fee ||
        ((row.name.startsWith("revoke-") || row.name === "lookup-freeze") &&
          principal !== 0n)
      )
        throw Error("Conflicting setup receipt native effects");
      if (row.name === "prefund") checkPrefund(message, plan, meta, principal);
    }
    for (let i = 0; i < count; i++) {
      const key = message.staticAccountKeys[i].toBase58();
      if (balances.has(key) && balances.get(key) !== before[i])
        throw Error("Setup signer balance discontinuity");
      balances.set(key, after[i]);
    }
    return { fee, debit };
  };
}
