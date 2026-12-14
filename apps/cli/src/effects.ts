import { isDeepStrictEqual } from "node:util";
import {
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
  readExecutionReceipt,
  readMandate,
  sameBytes,
  verifyMandate,
  type SignatureStatus,
} from "@foliocash/sdk";
import { addressOf, instruction, type Action } from "./actions";
import { check, type CliRpc } from "./common";
import type { Entry } from "./journal";

type EvidenceRpc = Pick<CliRpc, "assertDevnet" | "getAccount" | "request">;

function object(x: unknown) {
  check(
    x !== null && typeof x === "object" && !Array.isArray(x),
    "Missing transaction evidence.",
  );
  return x as Record<string, unknown>;
}

// A node can retain finalized transaction history after losing a signature
// status. Feed that exact response through the normal owner or SDK verifier.
export function finalizedObservation(
  rpc: CliRpc,
  entry: Entry,
  history: unknown,
) {
  const raw = object(history);
  const meta = object(raw.meta);
  const err = meta.err;
  if ("status" in meta)
    check(
      isDeepStrictEqual(
        meta.status,
        err === null ? { Ok: null } : { Err: err },
      ),
      "Conflicting transaction outcome in finalized history.",
    );
  const status: SignatureStatus = {
    slot: U64Schema.parse(raw.slot),
    confirmationStatus: "finalized",
    err,
  };
  const snapshot: EvidenceRpc = {
    assertDevnet: () => rpc.assertDevnet(),
    getAccount: (...args) => rpc.getAccount(...args),
    async request(method, params) {
      check(
        method === "getTransaction" &&
          params?.[0] === entry.signature &&
          object(params[1]).commitment === "finalized" &&
          object(params[1]).encoding === "base64",
        "Unexpected transaction evidence request.",
      );
      return history;
    },
  };
  return { rpc: snapshot, status };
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
  check(
    message.staticAccountKeys[0].toBase58() === entry.feePayer &&
      (message.version === "legacy" || entry.action.kind === "execute"),
    "Unexpected payer or transaction version.",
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
    isDeepStrictEqual(meta.err, status.err),
    "Transaction status differs from landed evidence.",
  );
  check(
    Array.isArray(meta.preBalances) && Array.isArray(meta.postBalances),
    "Missing native balance evidence.",
  );
  const fee = BigInt(U64Schema.parse(meta.fee));
  const preBalances = meta.preBalances;
  const postBalances = meta.postBalances;
  const before = (i: number) => BigInt(U64Schema.parse(preBalances[i]));
  const after = (i: number) => BigInt(U64Schema.parse(postBalances[i]));
  const debit = before(0) - after(0);
  const maximum = BigInt(U64Schema.parse(entry.reservedLamports));
  check(
    fee > 0n && fee <= maximum && debit <= maximum,
    "Unexpected fee or payer debit.",
  );
  if (status.err !== null || entry.action.kind === "cancel")
    check(debit === fee, "Unexpected payer debit beyond the transaction fee.");
  if (status.err === null && entry.action.kind === "create")
    check(debit >= fee, "Unexpected payer credit on creation.");
  return { meta, message, fee, debit, maximum, before, after };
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
  if (status.err !== null) {
    const variant =
      typeof status.err === "string"
        ? status.err
        : Object.keys(object(status.err));
    check(
      (typeof variant === "string" || variant.length === 1) &&
        /^[A-Z][a-zA-Z0-9]*$/.test(
          typeof variant === "string" ? variant : variant[0],
        ),
      "Missing or malformed transaction result.",
    );
  }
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
  if (action.kind === "execute" && status.err === null) {
    const receipt = await readExecutionReceipt(rpc, {
      signature: entry.signature,
      registry: action.registry,
      mandate: action.mandate,
      params: action.params,
      transactionBytes: entry.bytes,
      feeLimit: { payer: entry.feePayer, maxLamports: entry.reservedLamports },
      commitment: status.confirmationStatus,
    });
    check(receipt?.slot === status.slot, "Receipt is pending or ambiguous.");
    return { receipt };
  }
  const { meta, message, fee, debit, maximum, before, after } =
    await transactionMeta(rpc, entry, status);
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
    check(
      status.err !== null &&
        isStaleRejection(
          latest.programAddress,
          message.compiledInstructions.length - 1,
          meta.err,
          meta.logMessages,
        ),
      "Expected an onchain stale sequence rejection.",
    );
    check(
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
      latest.accounting.lifecycle === "cancelled",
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
      sameBytes(encodeMandate(expected), encodeMandate(latest)),
      "Confirmed mandate differs from the approval.",
    );
    for (const i of SOURCE_INDICES) {
      const cap = BigInt(intent.terms.caps[i]);
      if (cap === 0n) continue;
      const mint = action.registry.sources[i].mint;
      const source = deriveAta(intent.owner, mint),
        vault = deriveAta(latest.address, mint);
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
  check(
    amount === returned &&
      remaining === 0n &&
      sameBytes(encodeMandate(latest), encodeMandate(action.mandate)),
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
