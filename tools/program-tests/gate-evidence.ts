import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import {
  AddressSchema,
  CPMM_PROGRAM,
  HashSchema,
  MandateViewSchema,
  SOURCE_INDICES,
  TOKEN_PROGRAM,
  U64Schema,
  type AccountRead,
  type MandateView,
  type RegistryView,
} from "@foliocash/contracts";
import {
  buildCreateAndFundInstruction,
  buildTransaction,
  decodeExecutionRecord,
  decodeTransaction,
  deriveAta,
  validateTokenAccount,
  verifyMandateAccount,
  verifySignedTransaction,
  type DevnetRpc,
  type SimulationResult,
} from "@foliocash/sdk";
import { requireGate, type GateCase } from "./gate-input";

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
): Promise<Snapshot> {
  const { groups, addresses } = tradingAccounts(m, r);
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(addresses, {
    commitment: "confirmed",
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
  slot: U64Schema,
  transaction: z.tuple([z.string().min(1), z.literal("base64")]),
  meta: z.looseObject({
    err: z.unknown(),
    fee: U64Schema,
    computeUnitsConsumed: U64Schema,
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
  return resultSchema.nullable().parse(
    await rpc.request("getTransaction", [
      signature,
      {
        commitment: "confirmed",
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      },
    ]),
  );
}

export function checkTrace(
  c: GateCase,
  program: string,
  err: unknown,
  logs: string[] | null,
) {
  requireGate(
    logs && !logs.some((l) => l.includes("Log truncated")),
    "Missing or truncated transaction log.",
  );
  const invoked = logs.indexOf("Program " + program + " invoke [1]");
  requireGate(invoked !== -1, "Expected a top-level FolioCash instruction.");
  const cpmm = "Program " + CPMM_PROGRAM;
  const successes = logs.filter((l) => l === cpmm + " success");
  const invocations = logs.filter((l) => l === cpmm + " invoke [2]");
  requireGate(
    successes.length === c.successCount &&
      invocations.length ===
        c.successCount + (c.name === "laterFailure" ? 1 : 0),
    "Incorrect Raydium invocation or success count.",
  );
  const records = logs
    .filter((l) => l.startsWith("Program data: "))
    .map((l) => Buffer.from(l.slice(14), "base64"))
    .filter((b) => b.subarray(0, 8).toString() === "FLCRCP01");
  if (c.error) {
    requireGate(
      equal(err, { InstructionError: ["2", { Custom: c.error }] }) &&
        records.length === 0,
      "Unexpected rejection or a receipt from a failed instruction.",
    );
    const failure =
      " failed: custom program error: 0x" + BigInt(c.error).toString(16);
    const outer = logs.indexOf("Program " + program + failure);
    requireGate(outer > invoked, "Missing FolioCash rejection.");
    const nested = logs.slice(invoked + 1, outer);
    if (c.successCount === 0)
      requireGate(
        !nested.some((l) => /^Program \S+ invoke/.test(l)),
        "Rejection followed an unexpected CPI.",
      );
    if (c.name === "laterFailure") {
      requireGate(
        nested.indexOf(cpmm + failure) > nested.indexOf(cpmm + " success") &&
          nested.indexOf(cpmm + " success") !== -1,
        "Expected a Raydium slippage failure after a successful swap.",
      );
    } else
      requireGate(
        !nested.some((l) => /^Program \S+ failed/.test(l)),
        "An inner program rejected the instruction.",
      );
  } else {
    requireGate(
      err === null &&
        logs.indexOf("Program " + program + " success") > invoked &&
        records.length === 1,
      "Expected successful execution with a single receipt.",
    );
    const e = decodeExecutionRecord(records[0]);
    requireGate(
      e.kind === c.kind && e.legs.length === c.successCount,
      "Unexpected execution receipt shape.",
    );
  }
}

export function checkSimulation(
  c: GateCase,
  program: string,
  s: SimulationResult,
) {
  checkTrace(c, program, s.err, s.logs);
  requireGate(
    s.unitsConsumed !== null && BigInt(s.unitsConsumed) <= 400000n,
    "Invalid compute estimate.",
  );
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
  const balances = z.array(
    z.object({
      accountIndex: U64Schema,
      mint: AddressSchema,
      owner: AddressSchema,
      programId: z.literal(TOKEN_PROGRAM),
      uiTokenAmount: z.object({ amount: U64Schema, decimals: z.literal("6") }),
    }),
  );
  const before = balances.parse(result.meta.preTokenBalances);
  const after = balances.parse(result.meta.postTokenBalances);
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
      "The confirmed setup did not transfer exactly the approved source caps.",
    );
  }
  requireGate(
    effect(recipient, r.settlementMint, false) === 0n,
    "The payout balance changed at setup.",
  );
  return { signature, mandate: m.address, ...measurements(raw, result) };
}
