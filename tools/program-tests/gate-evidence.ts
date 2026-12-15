import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import {
  AddressSchema,
  CPMM_PROGRAM,
  HashSchema,
  MandateViewSchema,
  PositiveU64Schema,
  SOURCE_INDICES,
  U64Schema,
  type AccountRead,
  type MandateView,
  type RegistryView,
} from "@foliocash/contracts";
import {
  buildCreateAndFundInstruction,
  buildTransaction,
  decodeTransaction,
  deriveAta,
  validateTokenAccount,
  verifyMandateAccount,
  verifySignedTransaction,
  type DevnetRpc,
} from "@foliocash/sdk";
import { requireGate } from "./gate-input";
import { tokenBalances } from "./gate-effects";
export {
  checkExecutionEffects,
  checkSimulation,
  checkTrace,
} from "./gate-effects";

const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
export const CPMM_SHA256 =
  "30a9273dda17d7b3513889af1dab1185d9facc4756a6edf36c42f30ba228d8d1";
/** Compare finalized upgradeable-loader bytes with the executable tested locally. */
export async function verifyCpmm(
  rpc: Pick<DevnetRpc, "assertDevnet" | "getAccount">,
) {
  await rpc.assertDevnet();
  const program = await rpc.getAccount(CPMM_PROGRAM, {
    commitment: "finalized",
  });
  const [key] = PublicKey.findProgramAddressSync(
    [new PublicKey(CPMM_PROGRAM).toBuffer()],
    new PublicKey(loader),
  );
  requireGate(
    program?.executable &&
      program.owner === loader &&
      program.data.length === 36 &&
      Buffer.from(program.data).readUInt32LE(0) === 2 &&
      key.equals(new PublicKey(program.data.slice(4))),
    "Unverified devnet CPMM executable.",
  );
  const data = await rpc.getAccount(key.toBase58(), {
    commitment: "finalized",
    minContextSlot: program.contextSlot,
  });
  requireGate(
    data && !data.executable && data.owner === loader && data.data.length > 45,
    "Missing devnet CPMM program data.",
  );
  const raw = Buffer.from(data.data);
  const sha256 = createHash("sha256").update(raw.subarray(45)).digest("hex");
  requireGate(
    raw.readUInt32LE(0) === 3 && raw[12] <= 1 && sha256 === CPMM_SHA256,
    "Raydium's deployed binary differs from the reviewed SVM pin. Recheck the adapter and fee model.",
  );
  return {
    program: CPMM_PROGRAM,
    programData: key.toBase58(),
    deployedAtSlot: raw.readBigUInt64LE(4).toString(),
    upgradeAuthority:
      raw[12] === 1 ? new PublicKey(raw.subarray(13, 45)).toBase58() : null,
    sha256,
    contextSlot: data.contextSlot,
  };
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export const SnapshotSchema = z.strictObject({
  slot: U64Schema,
  mandate: MandateViewSchema,
  accounts: z.record(AddressSchema, HashSchema),
});
export type Snapshot = z.infer<typeof SnapshotSchema>;

export function tradingAccounts(m: MandateView, r: RegistryView) {
  const groups = r.sources.map((s) => [
    deriveAta(m.address, s.mint),
    s.pool,
    s.sourceVault,
    s.settlementVault,
    s.observation,
    s.ammConfig,
  ]);
  return {
    groups,
    addresses: [...new Set([m.address, m.recipientAta, ...groups.flat()])],
  };
}
export async function capture(
  rpc: Pick<DevnetRpc, "getMultipleAccounts">,
  m: MandateView,
  r: RegistryView,
  minContextSlot?: string,
  commitment: "confirmed" | "finalized" = "confirmed",
): Promise<Snapshot> {
  const { groups, addresses } = tradingAccounts(m, r);
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(addresses, {
    commitment,
    minContextSlot,
  });
  const present = new Map<string, AccountRead>();
  const hashes: Record<string, string> = {};
  addresses.forEach((address, i) => {
    const a = accounts[i];
    requireGate(
      a && a.address === address && a.contextSlot === contextSlot,
      "Incomplete trading account snapshot.",
    );
    present.set(address, a);
    hashes[address] = digest([
      a.address,
      a.owner,
      a.lamports,
      a.executable,
      Buffer.from(a.data).toString("base64"),
    ]);
  });
  const mandate = verifyMandateAccount(present.get(m.address)!, m.address, r);
  requireGate(
    equal({ ...mandate, accounting: m.accounting }, m),
    "Mandate terms drifted.",
  );
  validateTokenAccount(present.get(m.recipientAta)!, {
    address: m.recipientAta,
    mint: r.settlementMint,
    authority: m.recipient,
  });
  for (const i of SOURCE_INDICES) {
    const [vault, pool, src, cash, obs, config] = groups[i];
    validateTokenAccount(present.get(vault)!, {
      address: vault,
      mint: r.sources[i].mint,
      authority: m.address,
    });
    validateTokenAccount(present.get(src)!, {
      address: src,
      mint: r.sources[i].mint,
      authority: r.cpmmAuthority,
    });
    validateTokenAccount(present.get(cash)!, {
      address: cash,
      mint: r.settlementMint,
      authority: r.cpmmAuthority,
    });
    for (const address of [pool, obs, config]) {
      const a = present.get(address)!;
      requireGate(
        !a.executable && a.owner === CPMM_PROGRAM,
        "Incorrect market account owner.",
      );
    }
  }
  return { slot: contextSlot, mandate, accounts: hashes };
}

export const resultSchema = z.looseObject({
  slot: PositiveU64Schema,
  transaction: z.tuple([z.string().min(1), z.literal("base64")]),
  meta: z.looseObject({
    err: z.unknown(),
    fee: PositiveU64Schema,
    computeUnitsConsumed: PositiveU64Schema,
    logMessages: z.array(z.string()),
    preBalances: z.array(U64Schema).nonempty(),
    postBalances: z.array(U64Schema).nonempty(),
    preTokenBalances: z.array(z.unknown()),
    postTokenBalances: z.array(z.unknown()),
  }),
});
export type Confirmed = z.infer<typeof resultSchema>;
export async function resultFor(
  rpc: Pick<DevnetRpc, "request">,
  signature: string,
) {
  const result = resultSchema.nullable().parse(
    await rpc.request("getTransaction", [
      signature,
      {
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      },
    ]),
  );
  if (!result) return null;
  const { meta, transaction } = result;
  requireGate(
    Buffer.from(transaction[0], "base64").toString("base64") ===
      transaction[0] &&
      BigInt(meta.computeUnitsConsumed) <= 400000n &&
      meta.err !== undefined &&
      (meta.status === undefined ||
        equal(
          meta.status,
          meta.err === null ? { Ok: null } : { Err: meta.err },
        )),
    "Noncanonical transaction bytes, conflicting status or invalid gate compute usage.",
  );
  return result;
}

export function checkRollback(
  meta: Confirmed["meta"],
  before: Snapshot,
  after: Snapshot,
) {
  requireGate(
    equal(before.accounts, after.accounts) &&
      equal(before.mandate, after.mandate),
    "Trading state changed. A concurrent pool update or a failed rollback prevents this gate from passing.",
  );
  requireGate(
    meta.preTokenBalances.length > 0 &&
      equal(meta.preTokenBalances, meta.postTokenBalances) &&
      equal(meta.preBalances.slice(1), meta.postBalances.slice(1)) &&
      BigInt(meta.preBalances[0]) - BigInt(meta.postBalances[0]) ===
        BigInt(meta.fee),
    "Failed transaction altered token or non-fee balances.",
  );
}

export function measurements(raw: Uint8Array, result: Confirmed) {
  const tx = decodeTransaction(raw);
  const keys =
    tx.message.staticAccountKeys.length +
    tx.message.addressTableLookups.reduce(
      (n, t) => n + t.readonlyIndexes.length + t.writableIndexes.length,
      0,
    );
  requireGate(
    result.meta.preBalances.length === keys &&
      result.meta.postBalances.length === keys,
    "Account count mismatch in the transaction evidence.",
  );
  return {
    slot: result.slot,
    bytes: raw.length,
    signatures: tx.signatures.length,
    accountCount: keys,
    lookupTable: tx.message.addressTableLookups.length > 0,
    feeLamports: result.meta.fee,
    computeUnits: result.meta.computeUnitsConsumed,
  };
}

export async function checkCreation(
  rpc: Pick<DevnetRpc, "request">,
  r: RegistryView,
  m: MandateView,
  signature: string,
) {
  const result = await resultFor(rpc, signature);
  requireGate(
    result && result.meta.err === null,
    "Missing or rejected creation transaction.",
  );
  const raw = Buffer.from(result.transaction[0], "base64"),
    msg = decodeTransaction(raw).message;
  const { owner, recipient, planner, nonceHex, terms } = m;
  const ix = buildCreateAndFundInstruction(r, {
    owner,
    recipient,
    planner,
    nonceHex,
    terms,
  });
  const expected = buildTransaction({
    instructions: [ix],
    feePayer: owner,
    blockhash: msg.recentBlockhash,
    computeUnitLimit: 400000,
    priorityFeeMicroLamports: 0n,
  });
  requireGate(
    ix.accounts[4].address === m.address &&
      (await verifySignedTransaction(raw, expected.message.serialize())) ===
        signature,
    "Setup must be the exact owner-signed CLI create-and-fund message.",
  );
  const before = tokenBalances.parse(result.meta.preTokenBalances);
  const after = tokenBalances.parse(result.meta.postTokenBalances);
  requireGate(
    after.length === 7 &&
      new Set(before.map((row) => row.accountIndex)).size === before.length &&
      before.every((row) =>
        after.some((other) => row.accountIndex === other.accountIndex),
      ),
    "Unexpected setup token account set.",
  );
  const effect = (authority: string, mint: string, requiredBefore: boolean) => {
    const address = deriveAta(authority, mint);
    const index = msg.staticAccountKeys.findIndex(
      (k) => k.toBase58() === address,
    );
    requireGate(index >= 0, "Missing setup token account.");
    const value = (list: typeof before, required: boolean) => {
      const matches = list.filter((x) => x.accountIndex === String(index));
      if (!matches.length && !required) return 0n;
      const [row] = matches;
      requireGate(
        matches.length === 1 && row.owner === authority && row.mint === mint,
        "Missing or ambiguous setup token balance.",
      );
      return BigInt(row.uiTokenAmount.amount);
    };
    return value(after, true) - value(before, requiredBefore);
  };
  for (const i of SOURCE_INDICES) {
    const cap = BigInt(terms.caps[i]),
      mint = r.sources[i].mint;
    requireGate(
      effect(owner, mint, true) === -cap &&
        effect(m.address, mint, false) === cap,
      "The finalized setup did not transfer exactly the approved source caps.",
    );
  }
  requireGate(
    effect(recipient, r.settlementMint, false) === 0n,
    "The payout balance changed at setup.",
  );
  return { signature, mandate: m.address, ...measurements(raw, result) };
}
