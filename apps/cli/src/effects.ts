import { isDeepStrictEqual } from "node:util";
import { ComputeBudgetProgram } from "@solana/web3.js";
import {
  PROGRAM_ERRORS,
  SOURCE_INDICES,
  TOKEN_PROGRAM,
  U64Schema,
  type MandateView,
} from "@foliocash/contracts";
import {
  decodeTransaction,
  deriveAta,
  encodeMandate,
  isStaleRejection,
  isTransactionFailure,
  readExecutionReceipt,
  readMandate,
  sameBytes,
  verifyMandate,
  verifyRollbackTokens,
  type SignatureStatus,
} from "@foliocash/sdk";
import { addressOf, instruction, type Action } from "./actions";
import { check, type CliRpc } from "./common";
import { costQuote, type Entry } from "./journal";

type EvidenceRpc = Pick<CliRpc, "assertDevnet" | "getAccount" | "request">;

function object(x: unknown) {
  check(
    x !== null && typeof x === "object" && !Array.isArray(x),
    "Missing transaction evidence.",
  );
  return x as Record<string, unknown>;
}

function transactionSnapshot(
  rpc: EvidenceRpc,
  entry: Entry,
  history: unknown,
  commitment: "confirmed" | "finalized",
): EvidenceRpc {
  return {
    assertDevnet: () => rpc.assertDevnet(),
    getAccount: (...args) => rpc.getAccount(...args),
    async request(method, params) {
      check(
        method === "getTransaction" &&
          params?.[0] === entry.signature &&
          object(params[1]).commitment === commitment &&
          object(params[1]).encoding === "base64",
        "Unexpected transaction evidence request.",
      );
      return history;
    },
  };
}

// A node can retain finalized transaction history after losing a signature
// status. Feed that exact response through the normal owner or SDK verifier.
export function finalizedObservation(
  rpc: CliRpc,
  entry: Entry,
  history: unknown,
) {
  const raw = object(history);
  const status: SignatureStatus = {
    slot: U64Schema.parse(raw.slot),
    confirmationStatus: "finalized",
    err: object(raw.meta).err,
  };
  return { rpc: transactionSnapshot(rpc, entry, history, "finalized"), status };
}

async function transactionMeta(
  rpc: EvidenceRpc,
  entry: Entry,
  status: SignatureStatus,
) {
  const raw = object(
    await rpc.request("getTransaction", [
      entry.signature,
      {
        commitment: status.confirmationStatus,
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      },
    ]),
  );
  const tx = raw.transaction;
  check(
    raw.slot === status.slot &&
      Array.isArray(tx) &&
      tx.length === 2 &&
      tx[1] === "base64" &&
      typeof tx[0] === "string" &&
      tx[0] === Buffer.from(entry.bytes).toString("base64"),
    "Signed transaction identity differs from chain.",
  );
  const message = decodeTransaction(entry.bytes).message;
  const feeError =
    entry.action.kind === "execute"
      ? "Unverified relayer fee or balance change."
      : "Unexpected fee or payer debit.";
  check(
    message.staticAccountKeys[0].toBase58() === entry.feePayer &&
      (message.version === "legacy" || entry.action.kind === "execute"),
    feeError,
  );
  const ix = instruction(entry.action),
    signed = message.compiledInstructions.at(-1);
  check(
    signed &&
      message.staticAccountKeys[signed.programIdIndex]?.toBase58() ===
        ix.programAddress &&
      sameBytes(signed.data, ix.data) &&
      signed.accountKeyIndexes.length === ix.accounts.length &&
      (message.version === 0 ||
        signed.accountKeyIndexes.every(
          (n, i) =>
            message.staticAccountKeys[n].toBase58() === ix.accounts[i].address,
        )),
    "Journal action differs from the signed instruction.",
  );
  const meta = object(raw.meta);
  check(
    isDeepStrictEqual(meta.err, status.err) &&
      (!("status" in meta) ||
        isDeepStrictEqual(
          meta.status,
          status.err === null ? { Ok: null } : { Err: status.err },
        )),
    "Transaction status differs from landed evidence.",
  );
  const count =
    message.staticAccountKeys.length +
    message.addressTableLookups.reduce(
      (n, t) => n + t.writableIndexes.length + t.readonlyIndexes.length,
      0,
    );
  check(
    meta.err === null ||
      isTransactionFailure(
        meta.err,
        message.compiledInstructions.length,
        count,
      ),
    "Missing or malformed transaction result.",
  );
  if (meta.err !== null) verifyRollbackTokens(message, meta, entry.action);
  check(
    Array.isArray(meta.preBalances) &&
      Array.isArray(meta.postBalances) &&
      meta.preBalances.length === count &&
      meta.postBalances.length === count,
    feeError,
  );
  const fee = BigInt(U64Schema.parse(meta.fee));
  const preBalances = meta.preBalances;
  const postBalances = meta.postBalances;
  const before = (i: number) => BigInt(U64Schema.parse(preBalances[i]));
  const after = (i: number) => BigInt(U64Schema.parse(postBalances[i]));
  const debit = before(0) - after(0);
  const maximum = BigInt(U64Schema.parse(entry.reservedLamports));
  const quote = costQuote(entry);
  check(fee === quote.fee && debit <= maximum, feeError);

  // Existing ATAs can disappear before landing and program addresses can
  // already hold donated lamports. Only a rent shortfall may be funded.
  const allowed = new Map<number, bigint>();
  const destination = (address: string, rent: bigint) => {
    const index = message.staticAccountKeys.findIndex(
      (key) => key.toBase58() === address,
    );
    check(
      index > 0 && !allowed.has(index),
      "Missing or duplicate deposit account.",
    );
    allowed.set(index, rent > before(index) ? rent : before(index));
  };
  const a = entry.action;
  if (status.err === null && a.kind === "create") {
    const mandate = addressOf(a);
    destination(mandate, quote.mandateRent);
    destination(
      deriveAta(a.intent.recipient, a.registry.settlementMint),
      quote.ataRent,
    );
    for (const i of SOURCE_INDICES)
      if (a.intent.terms.caps[i] !== "0")
        destination(
          deriveAta(mandate, a.registry.sources[i].mint),
          quote.ataRent,
        );
  }
  if (status.err === null && a.kind === "recover") {
    const mint = a.registry.sources[a.sourceIndex].mint;
    destination(deriveAta(a.mandate.owner, mint), quote.ataRent);
    if (a.closeEmpty) {
      const vault = deriveAta(a.mandate.address, mint);
      const index = message.staticAccountKeys.findIndex(
        (key) => key.toBase58() === vault,
      );
      check(index > 0 && !allowed.has(index), "Missing vault refund account.");
      allowed.set(index, 0n);
    }
  }
  let expected = fee;
  for (let i = 1; i < count; i++) {
    check(after(i) === (allowed.get(i) ?? before(i)), feeError);
    expected += after(i) - before(i);
  }
  check(debit === expected, feeError);
  return { raw, meta, message, fee, debit, maximum, before, after };
}

function balances(
  rows: unknown,
  keys: string[],
  address: string,
  mint: string,
  owner: string,
  missingAllowed = false,
): bigint {
  const index = keys.indexOf(address);
  check(Array.isArray(rows) && index >= 0, "Missing token balance evidence.");
  const found = rows
    .map(object)
    .filter((r) => r.accountIndex === String(index));
  if (missingAllowed && !found.length) return 0n;
  check(
    found.length === 1 &&
      found[0].owner === owner &&
      found[0].programId === TOKEN_PROGRAM &&
      found[0].mint === mint,
    "Unexpected token balance binding.",
  );
  const quantity = object(found[0].uiTokenAmount);
  check(quantity.decimals === "6", "Unexpected token balance decimals.");
  return BigInt(U64Schema.parse(quantity.amount));
}

async function landedMandate(
  rpc: EvidenceRpc,
  action: Action,
  slot: string,
  commitment: "confirmed" | "finalized",
) {
  const latest = await readMandate(rpc, addressOf(action), {
    commitment,
    minContextSlot: slot,
  });
  check(latest, "Confirmed transaction has no matching mandate.");
  if (action.kind !== "cancel") verifyMandate(latest, action.registry);
  if (action.kind !== "create") {
    check(
      sameBytes(
        encodeMandate({ ...latest, accounting: action.mandate.accounting }),
        encodeMandate(action.mandate),
      ),
      "Unexpected onchain mandate terms.",
    );
  }
  return latest;
}

// The account read can include fills that raced the creation or cancellation.
// Each additional batch must have both a source debit and a cash credit.
function consistentAccounting(
  latest: MandateView,
  previous?: MandateView["accounting"],
) {
  const { accounting: a, terms } = latest;
  const later = BigInt(a.sequence) - BigInt(previous?.sequence ?? "0");
  const credits = BigInt(a.raised) - BigInt(previous?.raised ?? "0");
  const debits = a.spent.map(
    (v, i) => BigInt(v) - BigInt(previous?.spent[i] ?? "0"),
  );
  return later === 0n
    ? credits === 0n && debits.every((v) => v === 0n)
    : later > 0n &&
        (terms.mode === "patient" ||
          (a.lifecycle === "completed" && a.sequence === "1")) &&
        credits >= later &&
        debits.every((v) => v >= 0n) &&
        debits.reduce((sum, v) => sum + v, 0n) >= later;
}

// A signed replay may expire after simulation. Require a complete top-level
// FolioCash rejection trace for either outcome, with no competing CPI error.
function probeFailureCode(
  meta: Record<string, unknown>,
  program: string,
  index: number,
) {
  const error = "Incomplete or contradictory replay rejection evidence.";
  const detail = object(meta.err).InstructionError;
  check(Array.isArray(detail) && detail[0] === String(index), error);
  const code = object(detail[1]).Custom;
  check(typeof code === "string" && Object.hasOwn(PROGRAM_ERRORS, code), error);
  const { logMessages: logs, innerInstructions } = meta;
  check(
    Array.isArray(logs) &&
      logs.every(
        (line) => typeof line === "string" && !line.includes("Log truncated"),
      ) &&
      (innerInstructions == null ||
        (Array.isArray(innerInstructions) && innerInstructions.length === 0)),
    error,
  );
  const budget = "Program " + ComputeBudgetProgram.programId.toBase58();
  let cursor = 0;
  while (logs[cursor] === budget + " invoke [1]") {
    check(
      cursor < 2 * index && logs[cursor + 1] === budget + " success",
      error,
    );
    cursor += 2;
  }
  const frame = "Program " + program;
  check(
    logs[cursor] === frame + " invoke [1]" &&
      logs.at(-1) ===
        frame +
          " failed: custom program error: 0x" +
          BigInt(code).toString(16) &&
      logs
        .slice(cursor + 1, -1)
        .every(
          (line) =>
            line.startsWith("Program log: ") ||
            (line.startsWith(frame + " consumed ") &&
              /^Program \S+ consumed \d+ of \d+ compute units$/.test(line)),
        ),
    error,
  );
  return code;
}

export async function confirmEffects(
  rpc: EvidenceRpc,
  entry: Entry,
  status: SignatureStatus,
): Promise<Record<string, unknown>> {
  const action = entry.action;
  check(
    BigInt(U64Schema.parse(status.slot)) >=
      BigInt(U64Schema.parse(entry.validity.contextSlot)),
    "Transaction predates the signed blockhash context.",
  );
  check(
    status.confirmationStatus === "confirmed" ||
      status.confirmationStatus === "finalized",
    "Confirmation is pending.",
  );
  if (status.err !== null)
    check(
      status.confirmationStatus === "finalized",
      "Rejection is provisional.",
    );
  const { raw, meta, message, fee, debit, maximum, before, after } =
    await transactionMeta(rpc, entry, status);
  if (action.kind === "execute" && status.err === null) {
    const receipt = await readExecutionReceipt(
      transactionSnapshot(rpc, entry, raw, status.confirmationStatus),
      {
        signature: entry.signature,
        registry: action.registry,
        mandate: action.mandate,
        params: action.params,
        transactionBytes: entry.bytes,
        feeLimit: {
          payer: entry.feePayer,
          maxLamports: entry.reservedLamports,
        },
        commitment: status.confirmationStatus,
      },
    );
    check(receipt?.slot === status.slot, "Receipt is pending or ambiguous.");
    return { receipt };
  }
  const feesLamports = String(fee);
  if (status.err !== null && action.kind !== "stale-probe") {
    return {
      error: "TRANSACTION_REJECTED",
      transactionError: status.err,
      feesLamports,
    };
  }
  const latest = await landedMandate(
    rpc,
    action,
    status.slot,
    status.confirmationStatus,
  );
  const keys = message.staticAccountKeys.map((k) => k.toBase58());
  if (action.kind === "stale-probe") {
    const index = message.compiledInstructions.length - 1;
    const code = probeFailureCode(meta, latest.programAddress, index);
    check(
      latest.accounting.lifecycle === "active" &&
        BigInt(latest.accounting.sequence) >
          BigInt(action.params.expectedSequence) &&
        sameBytes(encodeMandate(latest), encodeMandate(action.mandate)),
      "Mandate changed during the stale-sequence probe. Review the transaction manually.",
    );
    const unchanged = (address: string, mint: string, owner: string) => {
      check(
        balances(meta.preTokenBalances, keys, address, mint, owner) ===
          balances(meta.postTokenBalances, keys, address, mint, owner),
        "Token balances differ after the stale-sequence probe.",
      );
    };
    const r = action.registry;
    unchanged(latest.recipientAta, r.settlementMint, latest.recipient);
    for (const { sourceIndex } of action.params.legs) {
      const s = r.sources[sourceIndex];
      unchanged(deriveAta(latest.address, s.mint), s.mint, latest.address);
      unchanged(s.sourceVault, s.mint, r.cpmmAuthority);
      unchanged(s.settlementVault, r.settlementMint, r.cpmmAuthority);
    }
    if (code !== "6110")
      return {
        error: "TRANSACTION_REJECTED",
        transactionError: status.err,
        feesLamports,
      };
    check(
      isStaleRejection(
        latest.programAddress,
        index,
        meta.err,
        meta.logMessages,
      ),
      "Expected an onchain stale sequence rejection.",
    );
    return {
      expectedRejection: "StaleSequence",
      transactionError: status.err,
      customCode: 6110,
      feesLamports,
    };
  }
  check(
    action.kind !== "execute" && meta.err === null && status.err === null,
    "Transaction failed.",
  );
  if (action.kind === "cancel") {
    check(
      latest.accounting.lifecycle === "cancelled" &&
        consistentAccounting(latest, action.mandate.accounting),
      "Cancellation did not commit.",
    );
    return {
      feesLamports,
      lifecycle: "cancelled",
      raised: latest.accounting.raised,
      sequence: latest.accounting.sequence,
    };
  }
  if (action.kind === "create") {
    const intent = action.intent;
    const expected: MandateView = { ...latest, ...intent };
    check(
      sameBytes(encodeMandate(expected), encodeMandate(latest)) &&
        consistentAccounting(latest),
      "Confirmed mandate differs from the approval.",
    );
    const unchanged = (
      address: string,
      mint: string,
      owner: string,
      optional = false,
    ) =>
      balances(meta.preTokenBalances, keys, address, mint, owner, true) ===
      balances(meta.postTokenBalances, keys, address, mint, owner, optional);
    check(
      unchanged(
        latest.recipientAta,
        action.registry.settlementMint,
        intent.recipient,
      ),
      "Creation changed the recipient's existing settlement cash.",
    );
    for (const i of SOURCE_INDICES) {
      const cap = BigInt(intent.terms.caps[i]);
      const mint = action.registry.sources[i].mint;
      const source = deriveAta(intent.owner, mint),
        vault = deriveAta(latest.address, mint);
      if (cap === 0n) {
        check(
          unchanged(source, mint, intent.owner, true) &&
            unchanged(vault, mint, latest.address, true),
          "Creation changed a protected holding.",
        );
        continue;
      }
      const debit =
        balances(meta.preTokenBalances, keys, source, mint, intent.owner) -
        balances(meta.postTokenBalances, keys, source, mint, intent.owner);
      const deposit =
        balances(meta.postTokenBalances, keys, vault, mint, latest.address) -
        balances(
          meta.preTokenBalances,
          keys,
          vault,
          mint,
          latest.address,
          true,
        );
      check(
        debit === cap && deposit === cap,
        "Creation did not fund the exact approved cap.",
      );
    }
    return {
      feesLamports,
      fundedCaps: intent.terms.caps,
      planner: intent.planner,
      recipient: intent.recipient,
    };
  }
  const mint = action.registry.sources[action.sourceIndex].mint;
  const vault = deriveAta(latest.address, mint),
    destination = deriveAta(latest.owner, mint);
  const amount = balances(
    meta.preTokenBalances,
    keys,
    vault,
    mint,
    latest.address,
  );
  const remaining = balances(
    meta.postTokenBalances,
    keys,
    vault,
    mint,
    latest.address,
    action.closeEmpty,
  );
  const returned =
    balances(meta.postTokenBalances, keys, destination, mint, latest.owner) -
    balances(
      meta.preTokenBalances,
      keys,
      destination,
      mint,
      latest.owner,
      true,
    );
  // Recovery can occur after expiry while the record is still active. The
  // owner may also cancel before our later read. landedMandate already
  // checked all immutable terms. No other accounting change is admissible.
  const prior = action.mandate.accounting;
  const recovered =
    prior.lifecycle === "active" && latest.accounting.lifecycle === "cancelled"
      ? { ...prior, lifecycle: "cancelled" }
      : prior;
  check(
    amount === returned &&
      remaining === 0n &&
      isDeepStrictEqual(latest.accounting, recovered),
    "Owner recovery failed balance or historical-accounting reconciliation.",
  );
  // Use the balances of this transaction, even if a vault was recreated later.
  const sourceIndex = keys.indexOf(vault);
  const destinationIndex = keys.indexOf(destination);
  const refund = action.closeEmpty ? before(sourceIndex) : 0n;
  const deposit = after(destinationIndex) - before(destinationIndex);
  check(
    before(sourceIndex) > 0n &&
      after(sourceIndex) === before(sourceIndex) - refund &&
      after(destinationIndex) > 0n &&
      deposit >= 0n &&
      fee + deposit <= maximum &&
      debit === fee + deposit - refund,
    "Unexpected account deposit or vault rent refund.",
  );
  return {
    feesLamports,
    destinationDepositLamports: String(deposit),
    vaultRefundLamports: String(refund),
    sourceIndex: action.sourceIndex,
    returned: String(returned),
    destination,
    closed: action.closeEmpty,
  };
}
