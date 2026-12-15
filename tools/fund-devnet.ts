/** One pre-deployment owner transfer. No faucet, deployment or treasury grants. */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import { z } from "zod";
import {
  AddressSchema,
  distinct,
  HashSchema,
  PositiveU64Schema,
  registryRoles,
  U64Schema,
} from "@foliocash/contracts";
import {
  buildTransaction,
  decodeTransaction,
  DevnetRpc,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { nativeBalance } from "../apps/worker/src/chain";
import { feeFor } from "./bootstrap/funding";
import {
  checkOperatorPins,
  identities,
  InputSchema,
  type LaunchInput,
} from "./bootstrap/input";
import {
  BootstrapJournal,
  Operator,
  operatorKey,
  type OperatorRow,
} from "./bootstrap/journal";
import { LOADER_V3, programDataAddress } from "./bootstrap/loader";

const limits = [
  ["upgradeAuthority", "350000000"],
  ["bootstrapAuthority", "720000000"],
  ["liquidityAuthority", "500000000"],
] as const;
const principal = limits.reduce((sum, [, n]) => sum + BigInt(n), 0n);
const cap = principal + 5000n;
const sha = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function fundingArgs(args: string[]) {
  const argv = args[0] === "--" ? args.slice(1) : args;
  return fundingMode(argv, cap);
}

export function fundingMode(argv: string[], cap: bigint) {
  if (argv.length === 1 && argv[0] === "--dry-run")
    return { mode: "dry-run" } as const;
  if (
    argv.length !== 5 ||
    (argv[0] !== "--apply" && argv[0] !== "--resume") ||
    argv[1] !== "--approval-sha256" ||
    argv[3] !== "--max-lamports" ||
    argv[4] !== String(cap)
  )
    throw Error("Expected the exact funding approval and debit limit");
  return {
    mode: argv[0] === "--apply" ? "initial" : "resume",
    approvalSha256: HashSchema.parse(argv[2]),
  } as const;
}

export async function fundingRoles(
  input: LaunchInput,
  env: Record<string, string | undefined>,
  additional: string[] = [],
) {
  checkOperatorPins(input, env);
  if (env.FOLIOCASH_LIQUIDITY_AUTHORITY !== input.liquidityAuthority)
    throw Error("Liquidity authority mismatch");
  const buffer = AddressSchema.parse(env.FOLIOCASH_BUFFER_ADDRESS);
  const { registry } = await identities(input);
  const payer = input.testReserveOwner;
  const transfers = limits.map(([role, lamports]) => ({
    role,
    address: input[role],
    lamports,
  }));
  const wallets = [
    payer,
    ...transfers.map((t) => t.address),
    input.grantTreasury,
    input.relayer,
  ];
  const addresses = [
    ...wallets,
    input.programAddress,
    programDataAddress(input.programAddress).toBase58(),
    registry.address,
    buffer,
  ];
  if (
    !PublicKey.isOnCurve(input.programAddress) ||
    !PublicKey.isOnCurve(buffer) ||
    !distinct([
      ...addresses,
      input.mintAuthority,
      input.planner,
      ...registryRoles(registry),
      ComputeBudgetProgram.programId.toBase58(),
      LOADER_V3.toBase58(),
      ...additional,
    ])
  )
    throw Error("Invalid funding roles");
  return { buffer, registry, addresses, wallets, payer, transfers };
}

async function plan(
  input: LaunchInput,
  env: Record<string, string | undefined>,
) {
  const { buffer, addresses, wallets, payer, transfers } = await fundingRoles(
    input,
    env,
  );
  const intent = {
    purpose: "foliocash-devnet-funding-v1",
    genesisHash: input.genesisHash,
    programAddress: input.programAddress,
    buffer,
    launchInputSha256: sha(input),
    payer,
    transfers,
    maxLamports: String(cap),
    computeUnitLimit: 1_400_000,
    priorityFeeMicroLamports: "0",
  };
  return { intent, addresses, wallets };
}
type TransferIntent = {
  programAddress: string;
  payer: string;
  transfers: { address: string; lamports: string }[];
  maxLamports: string;
  retainedLamports?: string;
  computeUnitLimit: number;
  priorityFeeMicroLamports: string;
};

function transferBuild(intent: TransferIntent) {
  return {
    computeUnitLimit: intent.computeUnitLimit,
    priorityFeeMicroLamports: BigInt(intent.priorityFeeMicroLamports),
    instructions: intent.transfers.map(({ address, lamports }) =>
      SystemProgram.transfer({
        fromPubkey: new PublicKey(intent.payer),
        toPubkey: new PublicKey(address),
        lamports: BigInt(lamports),
      }),
    ),
  };
}

const opening = z.strictObject({
  contextSlot: PositiveU64Schema,
  payerLamports: U64Schema,
  retainedLamports: PositiveU64Schema,
  feeLamports: PositiveU64Schema,
});
export type FundingOpening = z.infer<typeof opening>;
type Plan<T extends TransferIntent = TransferIntent> = {
  intent: T;
  addresses: string[];
  wallets: string[];
  inspect?: (
    rpc: DevnetRpc,
    first: FundingOpening,
    confirmedSlot: string,
  ) => Promise<void>;
  simulate?: (
    rpc: DevnetRpc,
    first: FundingOpening,
    bytes: Uint8Array,
    signed: boolean,
    slot?: string,
  ) => Promise<bigint>;
};

async function observe(
  rpc: DevnetRpc,
  p: Plan,
  message: Uint8Array,
  minContextSlot?: string,
) {
  await rpc.assertDevnet();
  const read = async (commitment: "finalized" | "confirmed", min?: string) => {
    const { accounts, contextSlot } = await rpc.getMultipleAccounts(
      p.addresses,
      {
        commitment,
        minContextSlot: min,
      },
    );
    if (
      accounts.length !== p.addresses.length ||
      accounts.slice(p.wallets.length).some(Boolean)
    )
      throw Error("Existing or unverified deployment");
    const balances = p.wallets.map((key, i) => nativeBalance(accounts[i], key));
    if (balances.slice(1).some((amount) => amount !== "0"))
      throw Error(
        "Funding destinations, grant treasury and relayer must be empty",
      );
    return { contextSlot, payerLamports: balances[0] };
  };
  const [final, fee, rent] = await Promise.all([
    read("finalized", minContextSlot),
    feeFor(rpc, message),
    rpc.request("getMinimumBalanceForRentExemption", [
      0,
      { commitment: "finalized" },
    ]),
  ]);
  const current = await read("confirmed", final.contextSlot);
  if (current.payerLamports !== final.payerLamports)
    throw Error("Funding balance or fee changed");
  const first = opening.parse({
    ...final,
    feeLamports: String(fee),
    retainedLamports: rent,
  });
  await p.inspect?.(rpc, first, current.contextSlot);
  return first;
}

function costs(o: FundingOpening, intent: TransferIntent) {
  if (
    intent.retainedLamports !== undefined &&
    intent.retainedLamports !== o.retainedLamports
  )
    throw Error("Funding rent changed");
  const principal = intent.transfers.reduce(
    (total, t) => total + BigInt(PositiveU64Schema.parse(t.lamports)),
    0n,
  );
  const debit = principal + BigInt(o.feeLamports);
  const missing = debit + BigInt(o.retainedLamports) - BigInt(o.payerLamports);
  if (debit > BigInt(intent.maxLamports)) throw Error("Excess funding fee");
  return {
    debitLamports: String(debit),
    shortfallLamports: String(missing > 0n ? missing : 0n),
    funded: missing <= 0n,
  };
}

/** The operator already checked signatures, message bytes and finality.
 * Verify exact destination credits and all native balance changes as well. */
async function readEffects(
  rpc: DevnetRpc,
  journal: BootstrapJournal,
  step: string,
  intent: TransferIntent,
  o: FundingOpening,
  landed: { signature: string; slot: string },
) {
  const row = journal.get(step);
  if (
    !row ||
    row.state !== "finalized" ||
    row.cost !== costs(o, intent).debitLamports ||
    row.signature !== landed.signature ||
    row.slot !== landed.slot ||
    BigInt(row.slot) < BigInt(o.contextSlot) ||
    (await verifySignedTransaction(row.bytes)) !== landed.signature
  )
    throw Error("Funding transaction unresolved");
  const receipt = await rpc.request("getTransaction", [
    row.signature,
    {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: 0,
    },
  ]);
  return verifyEffects(row, intent, o, receipt);
}

function verifyEffects(
  row: Readonly<Pick<OperatorRow, "signature" | "bytes" | "cost" | "slot">>,
  intent: TransferIntent,
  o: FundingOpening,
  receipt: unknown,
) {
  const tx = decodeTransaction(row.bytes);
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const { meta, transaction, slot } = z
    .object({
      slot: PositiveU64Schema,
      transaction: z.tuple([z.string(), z.literal("base64")]),
      meta: z.object({
        err: z.null(),
        status: z.strictObject({ Ok: z.null() }).optional(),
        fee: z.literal(o.feeLamports),
        preBalances: z.array(U64Schema).length(keys.length),
        postBalances: z.array(U64Schema).length(keys.length),
      }),
    })
    .parse(receipt);
  if (
    (row.slot !== null && row.slot !== slot) ||
    BigInt(slot) < BigInt(o.contextSlot) ||
    row.cost !== costs(o, intent).debitLamports ||
    transaction[0] !== Buffer.from(row.bytes).toString("base64")
  )
    throw Error("Finalized transaction changed");
  const { preBalances: before, postBalances: after } = meta;
  if (
    tx.signatures.length !== 1 ||
    keys[0] !== intent.payer ||
    before[0] !== o.payerLamports ||
    BigInt(before[0]) - BigInt(after[0]) !== BigInt(row.cost) ||
    BigInt(after[0]) < BigInt(o.retainedLamports)
  )
    throw Error("Unexpected finalized payer debit");
  const credits = new Map(intent.transfers.map((t) => [t.address, t.lamports]));
  for (const [i, key] of keys.entries()) {
    if (i === 0) continue;
    const amount = credits.get(key);
    if (
      amount ? before[i] !== "0" || after[i] !== amount : before[i] !== after[i]
    )
      throw Error("Unexpected finalized credit");
    credits.delete(key);
  }
  if (credits.size) throw Error("Missing finalized credit");
  return {
    signature: row.signature,
    slot,
    debitLamports: row.cost,
    payerAfterLamports: after[0],
  };
}

/** Independent replay for a consumer with the approved terms, without
 * trusting the funding journal or needing the original operator key. */
export async function replayFunding(
  intent: TransferIntent,
  signature: string,
  receipt: unknown,
) {
  const { slot, transaction, meta } = z
    .object({
      slot: PositiveU64Schema,
      transaction: z.tuple([z.string().min(1), z.literal("base64")]),
      meta: z.object({
        fee: PositiveU64Schema,
        preBalances: z.array(U64Schema).nonempty(),
      }),
    })
    .parse(receipt);
  const bytes = Buffer.from(transaction[0], "base64");
  const expected = buildTransaction({
    ...transferBuild(intent),
    feePayer: intent.payer,
    blockhash: decodeTransaction(bytes).message.recentBlockhash,
  });
  if (
    (await verifySignedTransaction(bytes, expected.message.serialize())) !==
    signature
  )
    throw Error("Unexpected funding transaction or signature");
  const opening: FundingOpening = {
    contextSlot: slot,
    payerLamports: meta.preBalances[0],
    feeLamports: meta.fee,
    retainedLamports: PositiveU64Schema.parse(intent.retainedLamports),
  };
  const cost = costs(opening, intent);
  if (!cost.funded) throw Error("Insufficient funding coverage");
  return verifyEffects(
    { signature, bytes, slot, cost: cost.debitLamports },
    intent,
    opening,
    receipt,
  );
}

export async function fundDevnet(
  argv: string[],
  env: Record<string, string | undefined>,
  directory = ".local",
) {
  return runFunding(
    argv,
    env,
    directory,
    () => new DevnetRpc(env.SOLANA_RPC_URL ?? ""),
  );
}

// Only the offline test harness supplies its own verified loopback connection.
// The CLI has no network override and accepts only a devnet RPC.
export async function runFunding(
  argv: string[],
  env: Record<string, string | undefined>,
  directory: string,
  connect: () => DevnetRpc,
) {
  const args = fundingArgs(argv);
  const input = InputSchema.parse(
    await Bun.file(
      env.FOLIOCASH_BOOTSTRAP_INPUT_PATH ?? "config/launch-input.json",
    ).json(),
  );
  return runFundingPlan(
    "fund-devnet",
    args,
    await plan(input, env),
    env,
    directory,
    connect,
  );
}

/** Shared one-time native transfers. The two commands use distinct journals
 * and derive instructions and debits directly from the approved intent. */
export async function runFundingPlan<T extends TransferIntent>(
  step: "fund-devnet" | "fund-cli",
  args: ReturnType<typeof fundingMode>,
  p: Plan<T>,
  env: Record<string, string | undefined>,
  directory: string,
  connect: () => DevnetRpc,
) {
  const { intent } = p;
  const approvalSha256 = sha(intent);
  const cap = BigInt(PositiveU64Schema.parse(intent.maxLamports));
  const build = transferBuild(intent);
  const path = join(directory, step + "-" + intent.programAddress + ".sqlite");
  if (args.mode !== "dry-run" && args.approvalSha256 !== approvalSha256)
    throw Error("The funding approval does not match the launch");
  if (args.mode !== "dry-run" && existsSync(path) !== (args.mode === "resume"))
    throw Error("Funding journal state mismatch");
  const rpc = connect();
  await rpc.assertDevnet();
  let initial: FundingOpening | undefined;
  if (args.mode !== "resume") {
    const { blockhash, contextSlot } = await rpc.getLatestBlockhash({
      commitment: "finalized",
    });
    const tx = buildTransaction({
      ...build,
      feePayer: intent.payer,
      blockhash,
    });
    initial = await observe(rpc, p, tx.message.serialize(), contextSlot);
    const cost = costs(initial, intent);
    if (args.mode === "dry-run") {
      if (cost.funded && p.simulate)
        await p.simulate(
          rpc,
          initial,
          tx.serialize(),
          false,
          initial.contextSlot,
        );
      return {
        mode: "dry-run",
        signed: false,
        submitted: false,
        journalPresent: existsSync(path),
        intent,
        approvalSha256,
        ...initial,
        ...cost,
        observedAt: new Date().toISOString(),
      } as const;
    }
    if (!cost.funded) throw Error("Insufficient owner balance including rent");
  }

  const owner = await operatorKey(env.OWNER_KEYPAIR_PATH ?? "", intent.payer);
  const journal = new BootstrapJournal(path, intent, cap, args.mode);
  try {
    journal.checkSequence([step]);
    const prior = journal.get(step);
    if (args.mode === "resume" && !prior)
      throw Error(
        "Missing prior funding signature. Review the original journal.",
      );
    const first = opening.parse(
      initial ? journal.freeze("opening", initial) : journal.value("opening"),
    );
    const cost = costs(first, intent);
    if (!cost.funded) throw Error("Insufficient opening funds");
    class FundingOperator extends Operator {
      override async simulateDebit(
        ...params: Parameters<Operator["simulateDebit"]>
      ) {
        const [bytes, , signed, slot] = params;
        return p.simulate
          ? p.simulate(rpc, first, bytes, signed, slot)
          : super.simulateDebit(...params);
      }
    }
    const operator = new FundingOperator(
      rpc,
      journal,
      owner,
      step === "fund-cli"
        ? async (row, receipt) => {
            // A failed transaction must still be recorded as failed by Operator.
            if ((receipt as { meta: { err: unknown } }).meta.err === null)
              verifyEffects(row, intent, first, receipt);
          }
        : undefined,
    );
    // Only inspect unfunded accounts when signing or sending. An already
    // landed signature must be reconciled from its original finalized effects.
    const landed = await operator.perform(
      step,
      build,
      [],
      async (debit, message) => {
        const latest = await observe(rpc, p, message, first.contextSlot);
        if (
          first.payerLamports !== latest.payerLamports ||
          first.retainedLamports !== latest.retainedLamports ||
          first.feeLamports !== latest.feeLamports ||
          String(debit) !== cost.debitLamports
        )
          throw Error(
            "Funding observation changed before signing or submission",
          );
      },
      step === "fund-cli" && prior
        ? { signature: prior.signature, minContextSlot: first.contextSlot }
        : undefined,
    );
    journal.checkSequence([step]);
    const effects = await readEffects(
      rpc,
      journal,
      step,
      intent,
      first,
      landed,
    );
    return {
      mode: args.mode,
      status: "finalized",
      intent,
      approvalSha256,
      feeLamports: first.feeLamports,
      ...effects,
      observedAt: new Date().toISOString(),
    } as const;
  } finally {
    journal.close();
  }
}

if (import.meta.main) {
  try {
    const result = await fundDevnet(process.argv.slice(2), process.env);
    console.log(JSON.stringify(result, null, 2));
    if (result.mode === "dry-run" && !result.funded) process.exitCode = 1;
  } catch {
    console.error(
      "Devnet funding blocked. Check the launch pins, exact approval and cap, owner funds, untouched destinations and private journal. Inspect the original identity before using --resume.",
    );
    process.exitCode = 1;
  }
}
