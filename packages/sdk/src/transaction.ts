import {
  AddressSchema,
  U64_MAX,
  type AccountRead,
  type InstructionPlan,
  type RpcReader,
} from "@foliocash/contracts";
import { base58 } from "@scure/base";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  PACKET_DATA_SIZE,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type VersionedMessage,
} from "@solana/web3.js";
import { Buffer } from "buffer";
import { checkAccountRead } from "./reader";
import { invariant, SdkError } from "./errors";

export const MAX_TRANSACTION_BYTES = PACKET_DATA_SIZE;

export function toWeb3Instruction(plan: InstructionPlan) {
  invariant(
    plan.data instanceof Uint8Array,
    "INVALID_ARGUMENT",
    "Expected binary instruction",
  );
  return new TransactionInstruction({
    programId: new PublicKey(AddressSchema.parse(plan.programAddress)),
    data: Buffer.from(plan.data),
    keys: plan.accounts.map(({ address, writable, signer }) => {
      invariant(
        typeof writable === "boolean" && typeof signer === "boolean",
        "INVALID_ARGUMENT",
        "Invalid privileges",
      );
      return {
        pubkey: new PublicKey(AddressSchema.parse(address)),
        isWritable: writable,
        isSigner: signer,
      };
    }),
  });
}

export function verifyLookupTableAccount(
  account: AccountRead,
  address: string,
  requiredAddresses: readonly string[] = [],
) {
  checkAccountRead(account, address);
  invariant(
    account.owner === AddressLookupTableProgram.programId.toBase58() &&
      !account.executable,
    "INVALID_ACCOUNT",
    "Invalid address lookup table owner",
  );
  const d = account.data;
  invariant(
    d.length >= 56 &&
      (d.length - 56) % 32 === 0 &&
      d.length <= 56 + 256 * 32 &&
      d[21] <= 1,
    "INVALID_ACCOUNT",
    "Malformed address lookup table",
  );
  const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const extendedAt = view.getBigUint64(12, true);
  invariant(
    view.getUint32(0, true) === 1 &&
      view.getBigUint64(4, true) === U64_MAX &&
      extendedAt < BigInt(account.contextSlot) &&
      extendedAt <= BigInt(Number.MAX_SAFE_INTEGER) &&
      d[20] <= (d.length - 56) / 32,
    "INVALID_ACCOUNT",
    "Lookup table deactivated or not yet usable",
  );
  const table = new AddressLookupTableAccount({
    key: new PublicKey(address),
    state: AddressLookupTableAccount.deserialize(d),
  });
  const keys = new Set(table.state.addresses.map((k) => k.toBase58()));
  invariant(
    table.isActive() &&
      keys.size === table.state.addresses.length &&
      requiredAddresses.every((k) => keys.has(k)),
    "INVALID_BINDING",
    "Missing or duplicate lookup table address",
  );
  return table;
}
export async function readLookupTable(
  rpc: RpcReader,
  address: string,
  requiredAddresses: readonly string[] = [],
) {
  const account = await rpc.getAccount(AddressSchema.parse(address), {
    commitment: "confirmed",
  });
  invariant(account, "INVALID_ACCOUNT", "Missing address lookup table");
  return verifyLookupTableAccount(account, address, requiredAddresses);
}

export type TransactionInput = {
  feePayer: string;
  blockhash: string;
  instructions: readonly (InstructionPlan | TransactionInstruction)[];
  computeUnitLimit?: number;
  priorityFeeMicroLamports?: bigint;
  lookupTable?: AddressLookupTableAccount;
  version?: "legacy" | 0;
};
const compactLength = (n: number) => (n < 128 ? 1 : n < 16384 ? 2 : 3);

/** Exact legacy/v0 length including every required signature, even for an oversized composition. */
export function transactionSize(message: VersionedMessage) {
  const signatures = message.header.numRequiredSignatures;
  const count = message.staticAccountKeys.length;
  const ix = message.compiledInstructions;
  let size =
    compactLength(signatures) +
    64 * signatures +
    3 +
    compactLength(count) +
    32 * count +
    32 +
    compactLength(ix.length);
  for (const { accountKeyIndexes: a, data: d } of ix)
    size +=
      1 +
      compactLength(a.length) +
      a.length +
      compactLength(d.length) +
      d.length;
  if (message.version === 0) {
    size += 1 + compactLength(message.addressTableLookups.length);
    for (const {
      writableIndexes: w,
      readonlyIndexes: r,
    } of message.addressTableLookups)
      size +=
        32 +
        compactLength(w.length) +
        w.length +
        compactLength(r.length) +
        r.length;
  }
  return size;
}

export function compileTransactionMessage(
  input: TransactionInput,
): VersionedMessage {
  const {
    feePayer,
    blockhash,
    lookupTable,
    computeUnitLimit,
    priorityFeeMicroLamports,
  } = input;
  invariant(
    input.instructions.length > 0,
    "INVALID_ARGUMENT",
    "An instruction is required",
  );
  const instructions: TransactionInstruction[] = [];
  if (computeUnitLimit !== undefined) {
    invariant(
      Number.isSafeInteger(computeUnitLimit) &&
        computeUnitLimit >= 1 &&
        computeUnitLimit <= 1_400_000,
      "INVALID_ARGUMENT",
      "Invalid compute unit limit",
    );
    instructions.push(
      ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }),
    );
  }
  if (priorityFeeMicroLamports !== undefined) {
    invariant(
      typeof priorityFeeMicroLamports === "bigint" &&
        priorityFeeMicroLamports >= 0n &&
        priorityFeeMicroLamports <= U64_MAX,
      "INVALID_ARGUMENT",
      "Invalid compute unit price",
    );
    instructions.push(
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: priorityFeeMicroLamports,
      }),
    );
  }
  for (const ix of input.instructions)
    instructions.push("programAddress" in ix ? toWeb3Instruction(ix) : ix);
  const tx = new TransactionMessage({
    payerKey: new PublicKey(AddressSchema.parse(feePayer)),
    recentBlockhash: AddressSchema.parse(blockhash),
    instructions,
  });
  const version = input.version ?? (lookupTable ? 0 : "legacy");
  invariant(
    version === 0 || version === "legacy",
    "INVALID_ARGUMENT",
    "Unsupported transaction version",
  );
  invariant(
    !lookupTable || (version === 0 && lookupTable.isActive()),
    "INVALID_ARGUMENT",
    "Invalid table or version",
  );
  return version === 0
    ? tx.compileToV0Message(lookupTable ? [lookupTable] : [])
    : tx.compileToLegacyMessage();
}

/** Returns an unsigned message. Signing and broadcasting remain explicit caller actions. */
export function buildTransaction(
  input: TransactionInput,
): VersionedTransaction {
  const message = compileTransactionMessage(input);
  const bytes = transactionSize(message);
  invariant(
    bytes <= MAX_TRANSACTION_BYTES,
    "CAPACITY_EXCEEDED",
    "Transaction requires " + bytes + " bytes, limit " + MAX_TRANSACTION_BYTES,
  );
  const tx = new VersionedTransaction(message);
  invariant(
    tx.serialize().length === bytes,
    "INVALID_ARGUMENT",
    "Transaction serialization mismatch",
  );
  return tx;
}

export function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export function decodeTransaction(bytes: Uint8Array) {
  invariant(
    bytes instanceof Uint8Array &&
      bytes.length > 0 &&
      bytes.length <= MAX_TRANSACTION_BYTES,
    "CAPACITY_EXCEEDED",
    "Invalid transaction size",
  );
  try {
    const tx = VersionedTransaction.deserialize(bytes);
    invariant(
      tx.signatures.length > 0 &&
        tx.signatures.length <= tx.message.staticAccountKeys.length &&
        transactionSize(tx.message) === bytes.length &&
        sameBytes(tx.serialize(), bytes),
      "BAD_SIGNATURE",
      "Noncanonical transaction",
    );
    return tx;
  } catch {
    throw new SdkError("BAD_SIGNATURE", "Invalid transaction encoding");
  }
}

/** Reject wallet modifications, absent signatures or a wrong fee payer before persisting a transaction. */
export async function verifySignedTransaction(
  bytes: Uint8Array,
  expectedMessage?: Uint8Array,
): Promise<string> {
  const tx = decodeTransaction(bytes);
  const message = new Uint8Array(tx.message.serialize());
  if (expectedMessage)
    invariant(
      sameBytes(message, expectedMessage),
      "BAD_SIGNATURE",
      "Wallet changed the reviewed message",
    );
  for (const [i, signature] of tx.signatures.entries()) {
    const raw = new Uint8Array(tx.message.staticAccountKeys[i].toBytes());
    const key = await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    invariant(
      await crypto.subtle.verify(
        { name: "Ed25519" },
        key,
        new Uint8Array(signature),
        message,
      ),
      "BAD_SIGNATURE",
      "Missing or incorrect signature",
    );
  }
  return base58.encode(tx.signatures[0]);
}
