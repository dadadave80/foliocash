/** One owner transfer to a fresh CLI fee payer, independent of worker funds. */
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import {
  AddressSchema,
  PositiveU64Schema,
  TOKEN_PROGRAM,
} from "@foliocash/contracts";
import { DevnetRpc, validateMint, verifyDeployment } from "@foliocash/sdk";
import { manifestHash, readLaunch } from "@foliocash/service-auth";
import { nativeBalance, rent } from "../apps/worker/src/chain";
import { verifyProgram } from "../apps/worker/src/launch";
import { costsSchema, verifyTerms } from "./bootstrap/audit";
import { identities, InputSchema, launchInputSha256 } from "./bootstrap/input";
import { checkSupply } from "./bootstrap/registry";
import {
  fundingMode,
  fundingRoles,
  replayFunding,
  runFundingPlan,
  type FundingOpening,
} from "./fund-devnet";

const retained = 329_600n;
const budget = 100_000n;
const transfer = retained + budget;
const maxFee = 5_000n;
const cap = transfer + maxFee;

export function cliFundingArgs(args: string[]) {
  const argv = args[0] === "--" ? args.slice(1) : args;
  if (argv[0] !== "--planner" || argv[2] !== "--relayer")
    throw Error("Expected separate CLI planner and relayer addresses");
  const planner = AddressSchema.parse(argv[1]);
  const relayer = AddressSchema.parse(argv[3]);
  if (
    planner === relayer ||
    !PublicKey.isOnCurve(planner) ||
    !PublicKey.isOnCurve(relayer)
  )
    throw Error("Invalid CLI signer identities");
  return { planner, relayer, ...fundingMode(argv.slice(4), cap) };
}

async function unused(
  rpc: DevnetRpc,
  relayer: string,
  commitment: "finalized" | "confirmed",
  slot: string,
) {
  const rows = await rpc.request("getSignaturesForAddress", [
    relayer,
    { commitment, minContextSlot: BigInt(slot), limit: 1 },
  ]);
  if (!Array.isArray(rows) || rows.length)
    throw Error("CLI fee payer history is missing or nonempty");
}

async function plan(
  { planner, relayer }: ReturnType<typeof cliFundingArgs>,
  env: Record<string, string | undefined>,
) {
  const input = InputSchema.parse(
    await Bun.file(
      env.FOLIOCASH_BOOTSTRAP_INPUT_PATH ?? "config/launch-input.json",
    ).json(),
  );
  const {
    config,
    report,
    budget: limits,
  } = await readLaunch(env, process.cwd());
  const table = AddressSchema.parse(
    config.registry.clientMetadata?.lookupTableAddress,
  );
  const { registry, buffer, payer } = await fundingRoles(input, env, [
    planner,
    relayer,
    table,
  ]);
  const costs = costsSchema.parse(report.costs);
  verifyTerms(input, config, costs, limits);
  const { assets, allocation } = await identities(input);
  const mints = assets.map((asset, i) => ({
    address: asset.mint.toBase58(),
    decimals: 6,
    supply: (allocation.sources[i] ?? allocation.settlement).supply,
    mintAuthority: null,
    freezeAuthority: null,
    metadata: asset.metadata.toBase58(),
    name: asset.name,
    symbol: asset.symbol,
  }));
  if (
    config.registry.tokenProgram !== TOKEN_PROGRAM ||
    !isDeepStrictEqual(report.allocation, allocation) ||
    !isDeepStrictEqual(report.mints, mints)
  )
    throw Error(
      "CLI mint identities or supplies differ from the signed launch",
    );
  const inputHash = launchInputSha256(input);
  if (
    report.inputHash !== inputHash ||
    report.genesisHash !== input.genesisHash ||
    report.lookupTable !== table ||
    config.registry.registryHash !== registry.registryHash ||
    config.registry.address !== registry.address ||
    costs.walletRent !== String(retained)
  )
    throw Error("CLI funding differs from the signed launch");
  const executable = z
    .object({
      address: z.literal(input.programAddress),
      programData: AddressSchema,
      upgradeAuthority: z.literal(input.upgradeAuthority),
      bytes: z.int().min(64),
      sha256: z.literal(input.programSha256),
      slot: PositiveU64Schema,
    })
    .parse(report.executable);

  const intent = {
    purpose: "foliocash-cli-funding-v1",
    genesisHash: input.genesisHash,
    programAddress: input.programAddress,
    registryHash: registry.registryHash,
    buffer,
    launchInputSha256: inputHash,
    attestedReportHash: manifestHash(report),
    payer,
    planner,
    relayer,
    retainedLamports: String(retained),
    executionBudgetLamports: String(budget),
    transfers: [
      { role: "cliRelayer", address: relayer, lamports: String(transfer) },
    ],
    maxFeeLamports: String(maxFee),
    maxLamports: String(cap),
    computeUnitLimit: 1_400_000,
    priorityFeeMicroLamports: "0",
  };
  const wallets = [payer, relayer];
  async function inspect(
    rpc: DevnetRpc,
    first: FundingOpening,
    confirmedSlot: string,
  ) {
    const [currentRent, observed] = await Promise.all([
      rent(rpc, 0),
      rpc.getMultipleAccounts(
        mints.map((m) => m.address),
        {
          commitment: "finalized",
          minContextSlot: first.contextSlot,
        },
      ),
      unused(rpc, relayer, "finalized", first.contextSlot),
      unused(rpc, relayer, "confirmed", confirmedSlot),
      verifyDeployment(rpc, config),
      verifyProgram(rpc, executable),
    ]);
    if (currentRent !== retained) throw Error("CLI wallet rent changed");
    mints.forEach((mint, i) => {
      const account = observed.accounts[i];
      if (!account) throw Error("Missing finalized CLI mint");
      checkSupply(validateMint(account, mint.address), mint.supply, "running");
    });
  }

  // Request both accounts for the exact unsigned and signed bytes. Confirm
  // both stayed unchanged on chain while the simulation ran.
  async function simulate(
    rpc: DevnetRpc,
    first: FundingOpening,
    bytes: Uint8Array,
    signed: boolean,
    slot = first.contextSlot,
  ) {
    const stable = async (minContextSlot: string) => {
      const { accounts, contextSlot } = await rpc.getMultipleAccounts(wallets, {
        commitment: "confirmed",
        minContextSlot,
      });
      if (
        nativeBalance(accounts[0], payer) !== first.payerLamports ||
        nativeBalance(accounts[1], relayer) !== "0"
      )
        throw Error("Funding accounts changed during simulation");
      return contextSlot;
    };
    const min =
      BigInt(slot) > BigInt(first.contextSlot) ? slot : first.contextSlot;
    const result = await rpc.simulate(bytes, {
      minContextSlot: await stable(min),
      accounts: wallets,
      sigVerify: signed,
    });
    const debit = transfer + BigInt(first.feeLamports);
    if (
      result.err !== null ||
      result.accounts?.length !== 2 ||
      nativeBalance(result.accounts[0], payer) !==
        String(BigInt(first.payerLamports) - debit) ||
      nativeBalance(result.accounts[1], relayer) !== String(transfer)
    )
      throw Error("Unexpected CLI funding simulation");
    await stable(result.contextSlot);
    return debit;
  }

  return { intent, addresses: wallets, wallets, inspect, simulate };
}

/** Replay the exact single transfer and the independently pinned off-chain
 * proposal. Only the proposal commits to the distinct planner identity. */
export async function verifyCliFunding(
  rpc: Pick<DevnetRpc, "request">,
  env: Record<string, string | undefined>,
  {
    planner,
    relayer,
    owner,
    fundingSignature,
  }: {
    planner: string;
    relayer: string;
    owner: string;
    fundingSignature: string;
  },
) {
  const { intent } = await plan(
    cliFundingArgs(["--planner", planner, "--relayer", relayer, "--dry-run"]),
    env,
  );
  const approved = createHash("sha256")
    .update(JSON.stringify(intent))
    .digest("hex");
  if (intent.payer !== owner || env.FOLIOCASH_CLI_FUNDING_SHA256 !== approved)
    throw Error("CLI funding approval mismatch");
  const receipt = await rpc.request("getTransaction", [
    fundingSignature,
    {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: 0,
    },
  ]);
  const { slot } = await replayFunding(intent, fundingSignature, receipt);
  return { slot, credit: String(transfer), retained: String(retained) };
}

export async function fundCli(
  argv: string[],
  env: Record<string, string | undefined>,
  directory = ".local",
) {
  const args = cliFundingArgs(argv);
  return runFundingPlan(
    "fund-cli",
    args,
    await plan(args, env),
    env,
    directory,
    () => new DevnetRpc(env.SOLANA_RPC_URL ?? ""),
  );
}

if (import.meta.main) {
  try {
    const result = await fundCli(process.argv.slice(2), process.env);
    console.log(JSON.stringify(result, null, 2));
    if (result.mode === "dry-run" && !result.funded) process.exitCode = 1;
  } catch {
    console.error(
      "CLI funding blocked. Check the signed launch, dedicated public addresses, empty fee payer, rent, fee and exact approval. Reconcile only the original private journal with --resume.",
    );
    process.exitCode = 1;
  }
}
