/** T06 local byte measurement. This command never opens an RPC connection. */
import { VersionedTransaction, type Keypair } from "@solana/web3.js";
import {
  CREATE_COMPUTE_LIMIT,
  type InstructionPlan,
} from "@foliocash/contracts";
import {
  MAX_TRANSACTION_BYTES,
  SdkError,
  type TransactionInput,
  buildTransaction,
  buildCreateAndFundInstruction,
  buildExecuteBatchInstruction,
  buildInitializeRegistryInstruction,
  compileTransactionMessage,
  transactionSize,
  verifySignedTransaction,
} from "@foliocash/sdk";
import {
  owner,
  payer,
  bootstrap,
  planner,
  registry,
  mandate,
  create,
  blockhash,
  execute,
  lookup,
} from "../packages/sdk/tests/fixtures";

async function verifyAll(tx: VersionedTransaction) {
  const payload = new Uint8Array(tx.message.serialize());
  for (const [i, sig] of tx.signatures.entries()) {
    const key = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(tx.message.staticAccountKeys[i].toBytes()),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    if (
      !(await crypto.subtle.verify(
        { name: "Ed25519" },
        key,
        new Uint8Array(sig),
        payload,
      ))
    )
      throw Error("Signature failed local verification");
  }
}

export async function measureCapacity() {
  const rows = [];
  const rejectedBeforeSigning = [];
  for (const separateConfigs of [false, true]) {
    const r = registry(separateConfigs);
    const table = lookup(r);
    const m = mandate(r);
    const cases: Array<[string, InstructionPlan, Keypair[]]> = [
      [
        "create-owner-recipient",
        buildCreateAndFundInstruction(r, {
          ...create,
          recipient: create.owner,
        }),
        [owner],
      ],
      [
        "create-different-recipient",
        buildCreateAndFundInstruction(r, create),
        [owner],
      ],
      [
        "initialize",
        buildInitializeRegistryInstruction(r, bootstrap.publicKey.toBase58()),
        [bootstrap],
      ],
      ...[1, 2, 3].map((n): [string, InstructionPlan, Keypair[]] => [
        "execute-" + n,
        buildExecuteBatchInstruction(r, m, execute(n)),
        [payer, planner],
      ]),
    ];
    for (const [action, ix, signers] of cases) {
      const computeUnitLimit = action.startsWith("create-")
        ? CREATE_COMPUTE_LIMIT
        : 1_400_000;
      for (const version of ["legacy", "v0", "v0+lookup"] as const) {
        const withLookup = version === "v0+lookup";
        const input: TransactionInput = {
          feePayer: signers[0].publicKey.toBase58(),
          blockhash,
          instructions: [ix],
          version: version === "legacy" ? "legacy" : 0,
          lookupTable: withLookup ? table : undefined,
          computeUnitLimit,
          priorityFeeMicroLamports: 0n,
        };
        const msg = compileTransactionMessage(input);
        // web3.js v0 serialization itself has a packet-sized message buffer.
        // Reject these two oversized initializer messages before invoking a signer.
        if (version === "v0" && action === "initialize") {
          const requiredBytes = transactionSize(msg);
          if (requiredBytes <= MAX_TRANSACTION_BYTES)
            throw Error("Recheck newly viable bootstrap message");
          try {
            buildTransaction(input);
            throw Error("Oversized uncompressed bootstrap accepted");
          } catch (error) {
            if (
              !(error instanceof SdkError) ||
              error.code !== "CAPACITY_EXCEEDED"
            )
              throw error;
            rejectedBeforeSigning.push({
              action,
              version,
              ammConfigs: separateConfigs ? 3 : 1,
              requiredBytes,
              error: error.code,
            });
          }
          continue;
        }
        const tx = new VersionedTransaction(msg);
        tx.sign(signers);
        const bytes = tx.serialize();
        if (bytes.length !== transactionSize(msg))
          throw Error("Computed size differs from signed serialization");
        await verifyAll(tx);
        const fits = bytes.length <= MAX_TRANSACTION_BYTES;
        if (fits) await verifySignedTransaction(bytes, msg.serialize());
        const resolved =
          msg.version === 0
            ? msg.getAccountKeys({
                addressLookupTableAccounts: withLookup ? [table] : [],
              })
            : msg.getAccountKeys();
        if (
          msg.version !== (version === "legacy" ? "legacy" : 0) ||
          Boolean(resolved.length - msg.staticAccountKeys.length) !== withLookup
        )
          throw Error("Transaction format differs from requested composition");
        const compiled = msg.compiledInstructions.at(-1)!;
        if (
          compiled.accountKeyIndexes.length !== ix.accounts.length ||
          !compiled.accountKeyIndexes.every(
            (index, i) =>
              resolved.get(index)?.toBase58() === ix.accounts[i].address,
          )
        )
          throw Error("Resolved account order changed");
        rows.push({
          action,
          version,
          computeUnitLimit,
          ammConfigs: separateConfigs ? 3 : 1,
          instructionCount: msg.compiledInstructions.length,
          folioCashAccountPositions: ix.accounts.length,
          staticKeys: msg.staticAccountKeys.length,
          resolvedKeys: resolved.length,
          lookupKeys: resolved.length - msg.staticAccountKeys.length,
          signatures: tx.signatures.length,
          bytes: bytes.length,
          remainingBytes: MAX_TRANSACTION_BYTES - bytes.length,
          fits,
        });
      }
    }
  }
  return {
    scope:
      "Local synthetic accounts. Every row includes verified Ed25519 signatures. Rejections before signing are separately listed by computed size. No submission, simulation or live ALT read.",
    package: "@solana/web3.js 1.98.4",
    maxBytes: MAX_TRANSACTION_BYTES,
    priorityFeeMicroLamports: "0",
    setup:
      "All three caps positive. The mandate program creates the source and payout ATAs by CPI. No other setup instructions are assumed.",
    lookup:
      "Synthetic active table verified from serialized data, containing only shared protocol and registry keys. Recheck actual table before signing.",
    execution:
      "Separate relayer and planner. One ExecuteBatch. No splitting across transactions.",
    live: {
      walletPrompts: "not_checked",
      computeConsumed: "not_checked",
      registryAndPools: "not_checked",
      landing: "not_checked",
    },
    rejectedBeforeSigning,
    rows,
  };
}

if (import.meta.main) {
  const result = await measureCapacity();
  await Bun.write(
    new URL("../artifacts/transaction-capacity.json", import.meta.url),
    JSON.stringify(result, null, 2) + "\n",
  );
  console.table(result.rows);
  console.table(result.rejectedBeforeSigning);
}
