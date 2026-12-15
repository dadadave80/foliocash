import { base64 } from "@scure/base";
import {
  decodeInstruction,
  encodeMandate,
  SignatureSchema,
  U64Schema,
  type ExecuteBatchParams,
  type ExecutionReceipt,
  type MandateView,
  type RegistryView,
} from "@foliocash/contracts";
import { invariant } from "./errors";
import { verifyMandate, verifyMandateAccount } from "./reader";
import { readExecutionReceipt, type ReceiptReader } from "./receipts";
import { record } from "./rpc";
import { decodeTransaction, sameBytes } from "./transaction";

export const FINALIZED_SALES_WINDOW = 12;
function check(ok: unknown): asserts ok {
  invariant(
    ok,
    "INVALID_RECEIPT",
    "Incomplete or inconsistent finalized sale history",
  );
}

/**
 * A bounded, read-only path for owners who return without a planner.
 * Require a complete sequence from zero through the displayed mandate.
 * Never manufacture missing quotes, attempt timestamps or failed attempts.
 */
export async function readFinalizedSales(
  rpc: ReceiptReader,
  current: MandateView,
  registry: RegistryView,
): Promise<ExecutionReceipt[]> {
  const expected = verifyMandate(current, registry);
  await rpc.assertDevnet();
  const limit = FINALIZED_SALES_WINDOW;
  const commitment = "finalized";
  const account = await rpc.getAccount(expected.address, { commitment });
  check(account);
  const m = verifyMandateAccount(account, expected.address, registry);
  check(sameBytes(encodeMandate(m), encodeMandate(expected)));
  const count = BigInt(m.accounting.sequence);
  check(count <= BigInt(limit));
  if (count === 0n) {
    check(
      m.accounting.raised === "0" && m.accounting.spent.every((n) => n === "0"),
    );
    return [];
  }
  const entries = await rpc.request("getSignaturesForAddress", [
    m.address,
    { commitment, minContextSlot: BigInt(account.contextSlot), limit },
  ]);
  check(Array.isArray(entries) && entries.length <= limit);
  const candidates = new Map<
    string,
    {
      signature: string;
      slot: string;
      tx: unknown;
      params: ExecuteBatchParams;
    }
  >();
  const seen = new Set<string>();
  for (const entry of entries) {
    const row = record(entry);
    if (row.err !== null) continue;
    const signature = SignatureSchema.parse(row.signature);
    const slot = U64Schema.parse(row.slot);
    check(
      row.confirmationStatus === commitment &&
        !seen.has(signature) &&
        BigInt(slot) <= BigInt(account.contextSlot),
    );
    seen.add(signature);
    const tx = record(
      await rpc.request("getTransaction", [
        signature,
        { commitment, encoding: "base64", maxSupportedTransactionVersion: 0 },
      ]),
    );
    const raw = tx.transaction;
    check(
      tx.slot === slot &&
        record(tx.meta).err === null &&
        Array.isArray(raw) &&
        raw[1] === "base64" &&
        typeof raw[0] === "string" &&
        raw[0].length <= 1644,
    );
    const { message } = decodeTransaction(base64.decode(raw[0]));
    for (const ix of message.compiledInstructions) {
      if (
        message.staticAccountKeys[ix.programIdIndex]?.toBase58() !==
        registry.programAddress
      )
        continue;
      const decoded = decodeInstruction(ix.data);
      if (decoded.tag !== "execute") continue;
      // A transaction can mention this address while executing a different
      // mandate. Slot 2 in the v1 instruction is the writable mandate PDA.
      // Use this only to discard unrelated candidates. The receipt verifier
      // resolves every lookup and authenticates the actual account roles.
      const index = ix.accountKeyIndexes[2];
      const keys = message.staticAccountKeys;
      const writable =
        index >= keys.length
          ? record(record(tx.meta).loadedAddresses).writable
          : undefined;
      const address =
        keys[index]?.toBase58() ??
        (Array.isArray(writable) && writable[index - keys.length]);
      if (address !== m.address) continue;
      const { expectedSequence } = decoded.params;
      check(
        !candidates.has(expectedSequence) && BigInt(expectedSequence) < count,
      );
      candidates.set(expectedSequence, {
        signature,
        slot,
        tx,
        params: decoded.params,
      });
    }
    if (BigInt(candidates.size) === count) break;
  }
  check(BigInt(candidates.size) === count);
  // Same-slot transactions can be returned in either order. Only the
  // signed sequence, verified against each prior balance, orders fills.
  const prior: MandateView = {
    ...m,
    accounting: {
      lifecycle: "active",
      sequence: "0",
      raised: "0",
      spent: ["0", "0", "0"],
    },
  };
  const receipts: ExecutionReceipt[] = [];
  for (let i = 0n; i < count; i++) {
    const candidate = candidates.get(String(i));
    check(candidate);
    const { signature, slot, params, tx } = candidate;
    if (i > 0n) check(BigInt(slot) >= BigInt(receipts.at(-1)!.slot));
    // Reuse the exact finalized bytes and account snapshot. The receipt
    // reader authenticates the signatures, roles, CPIs and net token effects.
    const result = await readExecutionReceipt(
      {
        assertDevnet: () => rpc.assertDevnet(),
        getAccount: (address, options) =>
          address === m.address
            ? Promise.resolve(account)
            : rpc.getAccount(address, options),
        async request(method, args) {
          check(
            method === "getTransaction" &&
              args?.[0] === signature &&
              record(args[1]).commitment === commitment,
          );
          return tx;
        },
      },
      { signature, params, registry, mandate: prior, commitment },
    );
    check(result && result.slot === slot);
    const a = prior.accounting;
    for (const { sourceIndex, debit } of result.legs)
      a.spent[sourceIndex] = String(
        BigInt(a.spent[sourceIndex]) + BigInt(debit),
      );
    a.raised = result.raisedAfter;
    a.sequence = result.sequenceAfter;
    receipts.push(result);
  }
  check(
    prior.accounting.raised === m.accounting.raised &&
      prior.accounting.sequence === m.accounting.sequence &&
      prior.accounting.spent.every((n, i) => n === m.accounting.spent[i]),
  );
  return receipts;
}
