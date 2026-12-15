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
import { BootstrapJournal, Operator, operatorKey } from "./bootstrap/journal";
import { LOADER_V3, programDataAddress } from "./bootstrap/loader";

const step = "fund-devnet";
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

async function plan(
  input: LaunchInput,
  env: Record<string, string | undefined>,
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
    ])
  )
    throw Error("Invalid funding roles");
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
  const build = {
    computeUnitLimit: intent.computeUnitLimit,
    priorityFeeMicroLamports: BigInt(intent.priorityFeeMicroLamports),
    instructions: transfers.map(({ address, lamports }) =>
      SystemProgram.transfer({
        fromPubkey: new PublicKey(payer),
        toPubkey: new PublicKey(address),
        lamports: BigInt(lamports),
      }),
    ),
  };
  return { intent, addresses, wallets, build, approvalSha256: sha(intent) };
}
type Plan = Awaited<ReturnType<typeof plan>>;

const opening = z.strictObject({
  contextSlot: PositiveU64Schema,
  payerLamports: U64Schema,
  retainedLamports: PositiveU64Schema,
  feeLamports: PositiveU64Schema,
});
type Opening = z.infer<typeof opening>;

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
  if (current.payerLamports !== final.payerLamports || fee + principal > cap)
    throw Error("Funding balance or fee changed");
  return opening.parse({
    ...final,
    feeLamports: String(fee),
    retainedLamports: rent,
  });
}

function costs(o: Opening) {
  const debit = principal + BigInt(o.feeLamports);
  const missing = debit + BigInt(o.retainedLamports) - BigInt(o.payerLamports);
  if (debit > cap) throw Error("Excess funding fee");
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
  intent: Plan["intent"],
  o: Opening,
  landed: { signature: string; slot: string },
) {
  const row = journal.get(step);
  if (
    !row ||
    row.state !== "finalized" ||
    row.cost !== costs(o).debitLamports ||
    row.signature !== landed.signature ||
    row.slot !== landed.slot ||
    BigInt(row.slot) < BigInt(o.contextSlot) ||
    (await verifySignedTransaction(row.bytes)) !== landed.signature
  )
    throw Error("Funding transaction unresolved");
  const tx = decodeTransaction(row.bytes);
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const { meta, transaction } = z
    .object({
      slot: z.literal(row.slot),
      transaction: z.tuple([z.string(), z.literal("base64")]),
      meta: z.object({
        err: z.null(),
        fee: z.literal(o.feeLamports),
        preBalances: z.array(U64Schema).length(keys.length),
        postBalances: z.array(U64Schema).length(keys.length),
      }),
    })
    .parse(
      await rpc.request("getTransaction", [
        row.signature,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ]),
    );
  if (transaction[0] !== Buffer.from(row.bytes).toString("base64"))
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
    slot: row.slot,
    debitLamports: row.cost,
    payerAfterLamports: after[0],
  };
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
  const p = await plan(input, env);
  const { intent, approvalSha256 } = p;
  const path = join(
    directory,
    "fund-devnet-" + input.programAddress + ".sqlite",
  );
  if (args.mode !== "dry-run" && args.approvalSha256 !== approvalSha256)
    throw Error("The funding approval does not match the launch");
  if (args.mode !== "dry-run" && existsSync(path) !== (args.mode === "resume"))
    throw Error("Funding journal state mismatch");
  const rpc = connect();
  await rpc.assertDevnet();
  let initial: Opening | undefined;
  if (args.mode !== "resume") {
    const { blockhash, contextSlot } = await rpc.getLatestBlockhash({
      commitment: "finalized",
    });
    const tx = buildTransaction({
      ...p.build,
      feePayer: intent.payer,
      blockhash,
    });
    initial = await observe(rpc, p, tx.message.serialize(), contextSlot);
    const cost = costs(initial);
    if (args.mode === "dry-run")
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
    if (!cost.funded) throw Error("Insufficient owner balance including rent");
  }

  const owner = await operatorKey(env.OWNER_KEYPAIR_PATH ?? "", intent.payer);
  const journal = new BootstrapJournal(path, intent, cap, args.mode);
  try {
    journal.checkSequence([step]);
    if (args.mode === "resume" && !journal.get(step))
      throw Error(
        "Missing prior funding signature. Review the original journal.",
      );
    const first = opening.parse(
      initial ? journal.freeze("opening", initial) : journal.value("opening"),
    );
    const cost = costs(first);
    if (!cost.funded) throw Error("Insufficient opening funds");
    const operator = new Operator(rpc, journal, owner);
    // Only inspect unfunded accounts when signing or sending. An already
    // landed signature must be reconciled from its original finalized effects.
    const landed = await operator.perform(
      step,
      p.build,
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
    );
    journal.checkSequence([step]);
    const effects = await readEffects(rpc, journal, intent, first, landed);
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
