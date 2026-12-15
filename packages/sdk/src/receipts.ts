import {
  CPMM_AUTHORITY,
  CPMM_PROGRAM,
  ExecuteBatchParamsSchema,
  ExecutionReceiptSchema,
  SOURCE_INDICES,
  SignatureSchema,
  SourceIndexSchema,
  TOKEN_PROGRAM,
  U64Schema,
  distinct,
  encodeMandate,
  type ExecuteBatchParams,
  type ExecutionReceipt,
  type MandateView,
  type RegistryView,
  type RpcReader,
} from "@foliocash/contracts";
import { base58, base64 } from "@scure/base";
import { ComputeBudgetProgram, type VersionedMessage } from "@solana/web3.js";
import { deriveAta } from "./addresses";
import { buildExecuteBatchInstruction } from "./builders";
import { minimumReceipt } from "./decimals";
import { invariant } from "./errors";
import { verifyMandate, verifyMandateAccount, verifyRegistry } from "./reader";
import { record } from "./rpc";
import {
  decodeTransaction,
  readLookupTable,
  sameBytes,
  verifySignedTransaction,
} from "./transaction";

const MAGIC = new TextEncoder().encode("FLCRCP01");
const RAYDIUM_EXACT_IN = Uint8Array.of(143, 190, 90, 218, 196, 30, 51, 222);

export type ReceiptRequest = {
  signature: string;
  registry: RegistryView;
  /** Verified state before this attempt. Preserve this with the signed attempt. */
  mandate: MandateView;
  params: ExecuteBatchParams;
  transactionBytes?: Uint8Array;
  /** A relayer can require the landed debit to match only the bounded network fee. */
  feeLimit?: { payer: string; maxLamports: string };
  commitment?: "confirmed" | "finalized";
};
export interface ReceiptReader extends RpcReader {
  assertDevnet(): Promise<void>;
  request(method: string, params?: readonly unknown[]): Promise<unknown>;
}
export type ExecutionRecord = Omit<ExecutionReceipt, "signature" | "slot">;

function requireReceipt(value: unknown, message: string): asserts value {
  invariant(value, "INVALID_RECEIPT", message);
}

/** An unauthenticated binary record alone is never evidence of a committed execution. */
export function decodeExecutionRecord(data: Uint8Array): ExecutionRecord {
  const count = data[57];
  requireReceipt(
    sameBytes(data.subarray(0, 8), MAGIC) &&
      count >= 1 &&
      count <= 3 &&
      data.length === 58 + 17 * count &&
      data[56] <= 1,
    "Malformed execution record",
  );
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sequence = v.getBigUint64(40, true),
    raised = v.getBigUint64(48, true);
  const legs = Array.from({ length: count }, (_, i) => {
    const offset = 58 + i * 17;
    const debit = v.getBigUint64(offset + 1, true),
      credit = v.getBigUint64(offset + 9, true);
    requireReceipt(debit > 0n && credit > 0n, "Zero token effect");
    return {
      sourceIndex: SourceIndexSchema.parse(data[offset]),
      debit: debit.toString(),
      credit: credit.toString(),
    };
  });
  requireReceipt(
    new Set(legs.map((l) => l.sourceIndex)).size === count,
    "Duplicate source",
  );
  return {
    mandate: base58.encode(data.subarray(8, 40)),
    kind: data[56] === 0 ? "partial" : "complete",
    sequenceBefore: sequence.toString(),
    sequenceAfter: U64Schema.parse((sequence + 1n).toString()),
    raisedBefore: raised.toString(),
    raisedAfter: U64Schema.parse(
      legs.reduce((a, l) => a + BigInt(l.credit), raised).toString(),
    ),
    legs,
  };
}

function receiptFromLogs(logs: unknown, program: string): ExecutionRecord {
  requireReceipt(
    Array.isArray(logs) && logs.every((x) => typeof x === "string"),
    "Missing runtime logs",
  );
  const stack: string[] = [];
  let execution: ExecutionRecord | undefined,
    successful = false,
    swaps = 0;
  for (const line of logs as string[]) {
    const invoke =
      /^Program ([1-9A-HJ-NP-Za-km-z]+) invoke \[([1-9][0-9]*)\]$/.exec(line);
    if (invoke) {
      requireReceipt(
        invoke[2] === String(stack.length + 1),
        "Inconsistent invocation depth",
      );
      if (invoke[1] === program)
        requireReceipt(
          stack.length === 0 && !successful,
          "Ambiguous program execution",
        );
      if (stack.length === 1 && stack[0] === program) {
        requireReceipt(
          invoke[1] === CPMM_PROGRAM && execution === undefined,
          "Unexpected or post-receipt invocation",
        );
        swaps++;
      }
      stack.push(invoke[1]);
      continue;
    }
    const success = /^Program ([1-9A-HJ-NP-Za-km-z]+) success$/.exec(line);
    if (success) {
      requireReceipt(stack.pop() === success[1], "Unmatched program return");
      if (success[1] === program) {
        requireReceipt(
          execution && execution.legs.length === swaps,
          "Swap count differs from event",
        );
        successful = true;
      }
      continue;
    }
    requireReceipt(
      !/^Program \S+ failed:/.test(line) && !line.startsWith("Log truncated"),
      "Failed or incomplete execution logs",
    );
    if (!line.startsWith("Program data: ")) continue;
    const fields = line.slice("Program data: ".length).split(" ");
    for (const field of fields) {
      const data = base64.decode(field);
      if (!sameBytes(data.subarray(0, 8), MAGIC)) continue;
      requireReceipt(
        stack.length === 1 &&
          stack[0] === program &&
          fields.length === 1 &&
          !execution,
        "Ambiguous or unattributed receipt",
      );
      execution = decodeExecutionRecord(data);
    }
  }
  requireReceipt(
    execution && successful && stack.length === 0,
    "Missing successful FolioCash execution",
  );
  return execution;
}

async function resolvedKeys(
  rpc: RpcReader,
  message: VersionedMessage,
  registry: RegistryView,
  meta: Record<string, unknown>,
) {
  const keys = message.staticAccountKeys.map((k) => k.toBase58());
  if (message.version === 0 && message.addressTableLookups.length > 0) {
    const address = message.addressTableLookups[0].accountKey.toBase58();
    requireReceipt(
      message.addressTableLookups.length === 1 &&
        (!registry.clientMetadata?.lookupTableAddress ||
          address === registry.clientMetadata.lookupTableAddress),
      "Unexpected lookup table",
    );
    const table = await readLookupTable(rpc, address);
    const resolved = message.resolveAddressTableLookups([table]);
    const loaded = record(meta.loadedAddresses);
    for (const type of ["writable", "readonly"] as const) {
      const expected = resolved[type].map((k) => k.toBase58());
      const actual = loaded[type];
      requireReceipt(
        Array.isArray(actual) &&
          actual.length === expected.length &&
          actual.every((k, i) => k === expected[i]),
        "RPC lookup resolution mismatch",
      );
      keys.push(...expected);
    }
  } else if ("loadedAddresses" in meta) {
    const loaded = record(meta.loadedAddresses);
    requireReceipt(
      Array.isArray(loaded.writable) &&
        loaded.writable.length === 0 &&
        Array.isArray(loaded.readonly) &&
        loaded.readonly.length === 0,
      "Unexpected lookup accounts",
    );
  }
  requireReceipt(distinct(keys), "Transaction key alias");
  return keys;
}

function checkSignedInstruction(
  message: VersionedMessage,
  keys: string[],
  r: RegistryView,
  m: MandateView,
  p: ExecuteBatchParams,
) {
  const expected = buildExecuteBatchInstruction(r, m, p);
  const ixs = message.compiledInstructions;
  const index = ixs.findIndex(
    (ix) => keys[ix.programIdIndex] === r.programAddress,
  );
  requireReceipt(
    index >= 0 &&
      ixs.every(
        (ix, i) =>
          i === index ||
          keys[ix.programIdIndex] === ComputeBudgetProgram.programId.toBase58(),
      ),
    "Expected only compute budget and one FolioCash instruction",
  );
  const ix = ixs[index];
  requireReceipt(
    sameBytes(ix.data, expected.data) &&
      ix.accountKeyIndexes.length === expected.accounts.length &&
      ix.accountKeyIndexes.every((key, i) => {
        const expectedKey = expected.accounts[i];
        return (
          keys[key] === expectedKey.address &&
          (!expectedKey.signer || message.isAccountSigner(key)) &&
          (!expectedKey.writable || message.isAccountWritable(key))
        );
      }),
    "Signed instruction differs from the submitted attempt",
  );
  return index;
}

function checkEffects(
  event: ExecutionRecord,
  p: ExecuteBatchParams,
  m: MandateView,
) {
  requireReceipt(
    m.accounting.lifecycle === "active" &&
      event.mandate === m.address &&
      event.kind === p.kind &&
      (m.terms.mode === "patient" || p.kind === "complete") &&
      event.sequenceBefore === p.expectedSequence &&
      p.expectedSequence === m.accounting.sequence &&
      event.raisedBefore === m.accounting.raised &&
      event.legs.length <= p.legs.length,
    "Mismatched execution pre-state",
  );
  const target = BigInt(m.terms.target);
  let raised = BigInt(event.raisedBefore);
  const spent = m.accounting.spent.map((x) => BigInt(x));
  for (const [i, leg] of event.legs.entries()) {
    const s = leg.sourceIndex,
      signed = p.legs[i];
    requireReceipt(
      raised < target &&
        s === signed.sourceIndex &&
        leg.debit === signed.amountIn &&
        BigInt(leg.credit) >= BigInt(signed.minOut) &&
        BigInt(leg.credit) >=
          BigInt(minimumReceipt(leg.debit, m.terms.floors[s])),
      "Effects differ from the signed prefix or immutable floor",
    );
    raised += BigInt(leg.credit);
    spent[s] += BigInt(leg.debit);
    requireReceipt(spent[s] <= BigInt(m.terms.caps[s]), "Source cap exceeded");
  }
  requireReceipt(
    raised <= target + BigInt(m.terms.surplus) &&
      (raised >= target ||
        (event.kind === "partial" && event.legs.length === p.legs.length)),
    "Invalid final cash total",
  );
  return spent;
}

function checkTokenBalances(
  meta: Record<string, unknown>,
  keys: string[],
  r: RegistryView,
  m: MandateView,
  p: ExecuteBatchParams,
  e: ExecutionRecord,
) {
  const read = (
    rows: unknown,
    address: string,
    mint: string,
    authority: string,
  ) => {
    const idx = keys.indexOf(address);
    requireReceipt(
      Array.isArray(rows) && rows.length === 1 + 3 * p.legs.length && idx >= 0,
      "Missing transaction token balances",
    );
    const entries = rows
      .map(record)
      .filter((row) => row.accountIndex === String(idx));
    requireReceipt(
      entries.length === 1,
      "Missing or duplicate token account balance",
    );
    const row = entries[0],
      quant = record(row.uiTokenAmount);
    requireReceipt(
      row.mint === mint &&
        row.owner === authority &&
        row.programId === TOKEN_PROGRAM &&
        quant.decimals === "6",
      "Invalid transaction token binding",
    );
    return BigInt(U64Schema.parse(quant.amount));
  };
  const delta = (address: string, mint: string, authority: string) =>
    read(meta.postTokenBalances, address, mint, authority) -
    read(meta.preTokenBalances, address, mint, authority);
  requireReceipt(
    delta(m.recipientAta, r.settlementMint, m.recipient) ===
      BigInt(e.raisedAfter) - BigInt(e.raisedBefore),
    "Recorded cash differs from the recipient change",
  );
  for (const [i, leg] of p.legs.entries()) {
    const source = r.sources[leg.sourceIndex],
      effect = e.legs[i];
    const debit = effect ? BigInt(effect.debit) : 0n,
      credit = effect ? BigInt(effect.credit) : 0n;
    requireReceipt(
      delta(deriveAta(m.address, source.mint), source.mint, m.address) ===
        -debit &&
        delta(source.sourceVault, source.mint, CPMM_AUTHORITY) === debit &&
        delta(source.settlementVault, r.settlementMint, CPMM_AUTHORITY) ===
          -credit,
      "Execution leg differs from vault and pool balance changes",
    );
  }
}

// Some RPC nodes omit inner instructions. The signed message, invocation stack and every
// token delta above remain mandatory. If provided, the CPI trace must agree as well.
function checkInnerInstructions(
  meta: Record<string, unknown>,
  index: number,
  keys: string[],
  r: RegistryView,
  m: MandateView,
  p: ExecuteBatchParams,
  e: ExecutionRecord,
) {
  if (meta.innerInstructions == null) return;
  requireReceipt(
    Array.isArray(meta.innerInstructions),
    "Malformed inner instruction trace",
  );
  const group = meta.innerInstructions
    .map(record)
    .filter((g) => g.index === String(index));
  requireReceipt(
    group.length === 1 && Array.isArray(group[0].instructions),
    "Missing swap trace",
  );
  const cpmmIndex = String(keys.indexOf(CPMM_PROGRAM));
  const swaps = group[0].instructions
    .map(record)
    .filter((ix) => ix.programIdIndex === cpmmIndex);
  requireReceipt(
    swaps.length === e.legs.length,
    "Incorrect number of pool calls",
  );
  for (const [i, ix] of swaps.entries()) {
    const l = p.legs[i],
      s = r.sources[l.sourceIndex];
    const order = [
      m.address,
      CPMM_AUTHORITY,
      s.ammConfig,
      s.pool,
      deriveAta(m.address, s.mint),
      m.recipientAta,
      s.sourceVault,
      s.settlementVault,
      TOKEN_PROGRAM,
      TOKEN_PROGRAM,
      s.mint,
      r.settlementMint,
      s.observation,
    ];
    requireReceipt(
      (ix.stackHeight == null || ix.stackHeight === "2") &&
        Array.isArray(ix.accounts) &&
        ix.accounts.length === order.length &&
        ix.accounts.every((a, j) => a === String(keys.indexOf(order[j]))) &&
        typeof ix.data === "string",
      "Unexpected Raydium account order",
    );
    const data = base58.decode(ix.data);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    requireReceipt(
      data.length === 24 &&
        sameBytes(data.subarray(0, 8), RAYDIUM_EXACT_IN) &&
        view.getBigUint64(8, true).toString() === l.amountIn &&
        view.getBigUint64(16, true).toString() === l.minOut,
      "Raydium input or minimum changed",
    );
  }
}

/** Returns null while the requested commitment is unavailable. Refuse unverified or failed transaction logs. */
export async function readExecutionReceipt(
  rpc: ReceiptReader,
  request: ReceiptRequest,
): Promise<ExecutionReceipt | null> {
  const signature = SignatureSchema.parse(request.signature),
    commitment = request.commitment ?? "confirmed";
  requireReceipt(
    commitment === "confirmed" || commitment === "finalized",
    "Unsafe commitment",
  );
  const r = verifyRegistry(request.registry),
    m = verifyMandate(request.mandate, r),
    p = ExecuteBatchParamsSchema.parse(request.params);
  const expectedBytes =
    request.transactionBytes && new Uint8Array(request.transactionBytes);
  await rpc.assertDevnet();
  const result = await rpc.request("getTransaction", [
    signature,
    { commitment, encoding: "base64", maxSupportedTransactionVersion: 0 },
  ]);
  if (result === null) return null;
  const txResult = record(result),
    meta = record(txResult.meta);
  const slot = U64Schema.parse(txResult.slot);
  if ("status" in meta) {
    const status = record(meta.status);
    requireReceipt(
      Object.keys(status).length === 1 && status.Ok === null,
      "Conflicting execution status",
    );
  }
  requireReceipt(
    meta.err === null && BigInt(slot) <= BigInt(p.validUntilSlot),
    "Failed or expired transaction",
  );
  const raw = txResult.transaction;
  requireReceipt(
    Array.isArray(raw) &&
      raw.length === 2 &&
      typeof raw[0] === "string" &&
      raw[1] === "base64",
    "Missing signed transaction",
  );
  const bytes = base64.decode(raw[0]);
  requireReceipt(
    (!expectedBytes || sameBytes(expectedBytes, bytes)) &&
      (await verifySignedTransaction(bytes)) === signature,
    "Unexpected signed transaction",
  );
  const message = decodeTransaction(bytes).message;
  if (request.feeLimit) {
    const { payer, maxLamports } = request.feeLimit;
    const fee = BigInt(U64Schema.parse(meta.fee));
    const count =
      message.staticAccountKeys.length +
      message.addressTableLookups.reduce(
        (n, t) => n + t.writableIndexes.length + t.readonlyIndexes.length,
        0,
      );
    const before = meta.preBalances,
      after = meta.postBalances;
    requireReceipt(
      message.staticAccountKeys[0].toBase58() === payer &&
        fee > 0n &&
        fee <= BigInt(U64Schema.parse(maxLamports)) &&
        Array.isArray(before) &&
        Array.isArray(after) &&
        before.length === count &&
        after.length === count &&
        before.every(
          (amount, i) =>
            BigInt(U64Schema.parse(amount)) -
              BigInt(U64Schema.parse(after[i])) ===
            (i === 0 ? fee : 0n),
        ),
      "Unverified relayer fee or balance change",
    );
  }
  const keys = await resolvedKeys(rpc, message, r, meta);
  const index = checkSignedInstruction(message, keys, r, m, p);
  const e = receiptFromLogs(meta.logMessages, r.programAddress);
  const spent = checkEffects(e, p, m);
  checkTokenBalances(meta, keys, r, m, p, e);
  checkInnerInstructions(meta, index, keys, r, m, p, e);
  const final = await rpc.getAccount(m.address, {
    commitment,
    minContextSlot: slot,
  });
  requireReceipt(
    final && BigInt(U64Schema.parse(final.contextSlot)) >= BigInt(slot),
    "Missing or stale post-execution mandate",
  );
  const latest = verifyMandateAccount(final, m.address, r);
  requireReceipt(
    sameBytes(
      encodeMandate({ ...latest, accounting: m.accounting }),
      encodeMandate(m),
    ),
    "Mandate terms changed",
  );
  const a = latest.accounting;
  // A later read can include other fills, but each additional finalized
  // batch must debit at least one source unit and credit at least one cash unit.
  const later = BigInt(a.sequence) - BigInt(e.sequenceAfter);
  const debits = SOURCE_INDICES.map((i) => BigInt(a.spent[i]) - spent[i]);
  const credits = BigInt(a.raised) - BigInt(e.raisedAfter);
  requireReceipt(
    later === 0n
      ? credits === 0n && debits.every((v) => v === 0n)
      : later > 0n &&
          BigInt(e.raisedAfter) < BigInt(m.terms.target) &&
          credits >= later &&
          debits.every((v) => v >= 0n) &&
          debits.reduce((sum, v) => sum + v, 0n) >= later,
    "Onchain accounting does not include this execution",
  );
  return ExecutionReceiptSchema.parse({ ...e, signature, slot });
}
