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

function object(x: unknown) {
  check(
    x !== null && typeof x === "object" && !Array.isArray(x),
    "Missing transaction evidence.",
  );
  return x as Record<string, unknown>;
}

async function transactionMeta(
  rpc: CliRpc,
  entry: Entry,
  status: SignatureStatus,
) {
  const raw = object(
    await rpc.request("getTransaction", [
      entry.signature,
      {
        commitment: "confirmed",
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      },
    ]),
  );
  const tx = raw.transaction;
  check(
    raw.slot === status.slot &&
      Array.isArray(tx) &&
      tx[1] === "base64" &&
      typeof tx[0] === "string" &&
      tx[0] === Buffer.from(entry.bytes).toString("base64"),
    "Signed transaction identity differs from chain.",
  );
  const message = decodeTransaction(entry.bytes).message;
  check(
    message.version === "legacy",
    "Owner and diagnostic commands require legacy transactions.",
  );
  const ix = instruction(entry.action),
    signed = message.compiledInstructions.at(-1);
  check(
    signed &&
      message.staticAccountKeys[signed.programIdIndex]?.toBase58() ===
        ix.programAddress &&
      sameBytes(signed.data, ix.data) &&
      signed.accountKeyIndexes.length === ix.accounts.length &&
      signed.accountKeyIndexes.every(
        (n, i) =>
          message.staticAccountKeys[n].toBase58() === ix.accounts[i].address,
      ),
    "Journal action differs from the signed instruction.",
  );
  return { meta: object(raw.meta), message };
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
  return BigInt(U64Schema.parse(object(found[0].uiTokenAmount).amount));
}

async function landedMandate(rpc: CliRpc, action: Action, slot: string) {
  const latest = await readMandate(rpc, addressOf(action), {
    commitment: "confirmed",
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
  rpc: CliRpc,
  entry: Entry,
  status: SignatureStatus,
): Promise<Record<string, unknown>> {
  const action = entry.action;
  check(
    status.confirmationStatus === "confirmed" ||
      status.confirmationStatus === "finalized",
    "Confirmation is pending.",
  );
  if (action.kind === "execute") {
    const receipt = await readExecutionReceipt(rpc, {
      signature: entry.signature,
      registry: action.registry,
      mandate: action.mandate,
      params: action.params,
      transactionBytes: entry.bytes,
      commitment: status.confirmationStatus,
    });
    check(receipt?.slot === status.slot, "Receipt is pending or ambiguous.");
    return { receipt };
  }
  const { meta, message } = await transactionMeta(rpc, entry, status);
  const latest = await landedMandate(rpc, action, status.slot);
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
    check(
      Array.isArray(meta.preTokenBalances) &&
        Array.isArray(meta.postTokenBalances) &&
        JSON.stringify(meta.preTokenBalances) ===
          JSON.stringify(meta.postTokenBalances),
      "Token balances differ after the stale-sequence probe.",
    );
    return {
      expectedRejection: "StaleSequence",
      customCode: 6110,
      feesLamports: U64Schema.parse(meta.fee),
    };
  }
  check(meta.err === null && status.err === null, "Transaction failed.");
  if (action.kind === "cancel") {
    check(
      latest.accounting.lifecycle === "cancelled",
      "Cancellation did not commit.",
    );
    return {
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
  if (action.closeEmpty)
    check(
      (await rpc.getAccount(vault, {
        commitment: "confirmed",
        minContextSlot: status.slot,
      })) === null,
      "Vault exists after the requested close. Check for later transfers.",
    );
  return {
    sourceIndex: action.sourceIndex,
    returned: String(returned),
    destination,
    closed: action.closeEmpty,
  };
}
