/** T06 local byte measurement. This command never opens an RPC connection. */
import { VersionedTransaction, type Keypair } from "@solana/web3.js";
import { type InstructionPlan } from "@foliocash/contracts";
import {
  MAX_TRANSACTION_BYTES,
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
      for (const version of ["legacy", "v0+lookup"] as const) {
        const msg = compileTransactionMessage({
          feePayer: signers[0].publicKey.toBase58(),
          blockhash,
          instructions: [ix],
          lookupTable: version === "legacy" ? undefined : table,
          computeUnitLimit: 1_400_000,
          priorityFeeMicroLamports: 0n,
        });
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
            ? msg.getAccountKeys({ addressLookupTableAccounts: [table] })
            : msg.getAccountKeys();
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
      "Local, synthetic v1 accounts with cryptographically verified Ed25519 signatures. No submission, simulation or live ALT read.",
    package: "@solana/web3.js 1.98.4",
    maxBytes: MAX_TRANSACTION_BYTES,
    computeUnitLimit: 1_400_000,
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
}
