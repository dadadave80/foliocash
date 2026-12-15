import { auditFiles, auditLaunch, attest, splitSupply, prefund } from "./audit";
import { manifestHash } from "@foliocash/service-auth";
import { studyCapacity, verifyCapacity } from "./stress";
import { verifyCpmm } from "../program-tests/gate-evidence";
import { existsSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { PublicKey } from "@solana/web3.js";
import {
  HashSchema,
  PositiveU64Schema,
  MAX_EXECUTION_ATTEMPTS,
  STARTER_AMOUNTS,
  DevnetConfigSchema,
  type DevnetConfig,
} from "@foliocash/contracts";
import {
  DevnetRpc,
  deriveAta,
  validateMint,
  validateTokenAccount,
} from "@foliocash/sdk";
import {
  CoinGeckoClient,
  createBenchmarks,
  parseBenchmarks,
  loadPools,
} from "@foliocash/planner";
import {
  allocations,
  checkOperatorPins,
  budgetFor,
  identities,
  InputSchema,
  launchInputSha256,
  reviewedLaunchInput,
  type LaunchInput,
} from "./input";
import {
  balance,
  programRent,
  resources,
  readFeeConfig,
  treasuryCoverage,
  RESERVES,
} from "./funding";
import {
  createMint,
  allocateSupply,
  revokeMint,
  verifyMetadata,
} from "./mints";
import { poolInstruction } from "./pools";
import { BootstrapJournal, operatorKey } from "./journal";
import { BootstrapOperator, requireLaunchEvidence } from "./bootstrap-guards";
import {
  installRegistry,
  lookupSlot,
  verifyExecutable,
  verifyLaunch,
} from "./registry";
import previous from "../../artifacts/public-devnet-probe.json";

const env = process.env;
const inputPath =
  env.FOLIOCASH_BOOTSTRAP_INPUT_PATH ?? "config/launch-input.json";
const paths = {
  registry: env.FOLIOCASH_REGISTRY_PATH ?? "config/devnet.json",
  budget: env.FOLIOCASH_LAUNCH_BUDGET_PATH ?? "config/launch-budget.json",
  benchmarks: env.FOLIOCASH_BENCHMARKS_PATH ?? "config/benchmarks.json",
  evidence: env.FOLIOCASH_MANIFEST_PATH ?? "artifacts/bootstrap-manifest.json",
};
const elf = "target/deploy/foliocash.so";
const journalPath = (x: LaunchInput) =>
  ".local/bootstrap-" + x.programAddress + ".sqlite";
function writeOnce(path: string, object: unknown) {
  const data = JSON.stringify(object, null, 2) + "\n";
  if (existsSync(path)) {
    if (readFileSync(path, "utf8") !== data)
      throw Error("Launch file already exists with different contents");
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data, { flag: "wx", mode: 0o600 });
}

const usage =
  "Expected --dry-run or --apply --input-sha256 HEX --max-lamports N";
export function parseArgs(args: string[]) {
  const argv = args[0] === "--" ? args.slice(1) : args;
  if (argv.length === 1 && argv[0] === "--dry-run")
    return { apply: false as const };
  if (
    argv.length === 5 &&
    argv[0] === "--apply" &&
    argv[1] === "--input-sha256" &&
    argv[3] === "--max-lamports"
  )
    return {
      apply: true as const,
      inputSha256: HashSchema.parse(argv[2]),
      max: BigInt(PositiveU64Schema.parse(argv[4])),
    };
  throw Error(usage);
}
export async function preview(x?: LaunchInput, rpc?: DevnetRpc) {
  const proposed = x ?? {
    claimLimit: "50",
    testReservePerSource: "5000000000",
  };
  const allocation = allocations(proposed);
  const cost = rpc ? await resources(rpc) : previous.costs;
  const fee = rpc
    ? await readFeeConfig(rpc, x?.ammConfigIndex)
    : previous.feeConfig;
  const creator =
    3n *
    (BigInt(fee.createPoolFee) +
      BigInt(cost.pool) +
      BigInt(cost.observation) +
      3n * BigInt(cost.ata) +
      BigInt(cost.mint));
  const grants =
    BigInt(proposed.claimLimit) *
    (BigInt(cost.grantLamports) + BigInt(cost.grantFeeAndRentLamports));
  const retained = BigInt(cost.walletRent);
  const executionFee = BigInt(cost.baseFee) * 2n;
  const possible =
    x && BigInt(x.maxAttemptFeeLamports) >= executionFee
      ? BigInt(x.relayerBudgetLamports) / executionFee
      : 0n;
  // Verified in the isolated validator, including per-signer wallet deltas.
  // Recheck each real transaction by simulation before signing it.
  const metadata = 4n * (BigInt(cost.metadataRent) + 10_000_000n);
  const signatureFees = 36n * BigInt(cost.baseFee);
  const bootstrap =
    4n * BigInt(cost.mint) +
    10n * BigInt(cost.ata) +
    BigInt(cost.registry) +
    BigInt(cost.alt) +
    grants +
    2n * retained +
    BigInt(x?.relayerBudgetLamports ?? "0");
  const ids = x ? await identities(x) : null;
  const deployment =
    rpc && existsSync(elf) ? await programRent(rpc, Bun.file(elf).size) : null;
  return {
    mode: "dry-run",
    network: "devnet",
    signed: false,
    submitted: false,
    launchInputSha256: x ? launchInputSha256(x) : null,
    measurement: rpc
      ? "Current read-only RPC estimate"
      : "Recorded public probe " +
        previous.checkedAt +
        " only. Set SOLANA_RPC_URL to refresh.",
    operatorInput: x ? "parsed" : "missing config/launch-input.json",
    roles: x ?? [
      "bootstrapAuthority",
      "upgradeAuthority",
      "mintAuthority",
      "liquidityAuthority",
      "grantTreasury",
      "relayer",
      "planner",
      "testReserveOwner",
    ],
    registry: ids?.registry ?? null,
    lookupTable:
      "Create, extend, freeze and verify before registry initialization",
    claimLimit: proposed.claimLimit,
    starterSourceAmounts: STARTER_AMOUNTS,
    allocation,
    cost,
    fee,
    estimates: {
      grantTreasury: String(grants + retained),
      spendableGrantLimit: String(grants),
      relayer: x ? String(BigInt(x.relayerBudgetLamports) + retained) : null,
      relayerAttempts: x
        ? {
            feeAtObservedRate: String(executionFee),
            feeCap: x.maxAttemptFeeLamports,
            spendingCap: x.relayerBudgetLamports,
            signingLimit: String(MAX_EXECUTION_ATTEMPTS),
            capacityAtObservedRate: String(
              possible < MAX_EXECUTION_ATTEMPTS
                ? possible
                : MAX_EXECUTION_ATTEMPTS,
            ),
          }
        : null,
      retainedPerPayer: String(retained),
      liquidityAuthority: String(creator),
      bootstrapBeforeMetadataAndFees: String(bootstrap),
      metadataRentAndCreateFees: String(metadata),
      signatureFees: String(signatureFees),
      bootstrapAuthority: String(bootstrap + metadata + signatureFees),
      combinedDebit: String(bootstrap + metadata + signatureFees + creator),
      deployment,
      exclusions: [
        "Network and metadata fees can change. The upload and deployment budget is separate.",
        "Allow both funding signers to retain minimum wallet rent after setup.",
        ...(x ? [] : ["Relayer amount requires operator input"]),
        "Current account balances must be verified before applying",
      ],
    },
    balances:
      x && rpc
        ? {
            bootstrap: String(await balance(rpc, x.bootstrapAuthority)),
            liquidity: String(await balance(rpc, x.liquidityAuthority)),
            upgradeAuthority: String(await balance(rpc, x.upgradeAuthority)),
            relayer: String(await balance(rpc, x.relayer)),
            grantTreasury: String(await balance(rpc, x.grantTreasury)),
          }
        : null,
    readyForDeployment: false,
  };
}
export async function launch(
  input: LaunchInput,
  max: bigint,
  rpc: DevnetRpc,
  inputSha256: string,
) {
  const x = reviewedLaunchInput(input, inputSha256);
  checkOperatorPins(x, env);
  await rpc.assertDevnet();
  const executable = await verifyExecutable(
    rpc,
    x,
    await Bun.file(elf).bytes(),
  );
  const { allocation, registry, markets, assets } = await identities(x);
  const config: DevnetConfig = {
    genesisHash: x.genesisHash,
    registry,
    planner: x.planner,
  };
  const pub = new PublicKey(x.liquidityAuthority);
  if (existsSync(paths.evidence)) {
    const existing = DevnetConfigSchema.parse(
      await Bun.file(paths.registry).json(),
    );
    const verified = await verifyLaunch(rpc, x, existing);
    await auditFiles(rpc, x, existing, executable, verified);
    return { status: "existing launch verified", registry: registry.address };
  }
  const dbPath = journalPath(x);
  if (!existsSync(dbPath)) {
    if (Object.values(paths).some(existsSync))
      throw Error("Refusing to replace existing launch files");
    const { accounts } = await rpc.getMultipleAccounts([
      registry.address,
      ...assets.map((a) => a.mint.toBase58()),
      ...markets.map((m) => m.entry.pool),
    ]);
    if (accounts.some(Boolean))
      throw Error("Unjournaled launch identities already present");
  }
  const { contextSlot: cpmmRead, ...cpmm } = await verifyCpmm(rpc);
  const payer = await operatorKey(
    env.BOOTSTRAP_KEYPAIR_PATH ?? "",
    x.bootstrapAuthority,
  );
  const mintSigner = await operatorKey(
    env.MINT_AUTHORITY_KEYPAIR_PATH ?? "",
    x.mintAuthority,
  );
  const creator = await operatorKey(
    env.LIQUIDITY_AUTHORITY_KEYPAIR_PATH ?? "",
    x.liquidityAuthority,
  );
  const journal = new BootstrapJournal(dbPath, x, max);
  try {
    const op = new BootstrapOperator(rpc, journal, payer, x);
    requireLaunchEvidence(journal);
    const liveCosts = await resources(rpc),
      costs = journal.freeze("costs", liveCosts);
    const fee = await readFeeConfig(rpc, x.ammConfigIndex);
    const rates = ({ contextSlot, ...rest }: typeof fee) => rest;
    const firstFee = journal.freeze("feeConfig", fee);
    if (
      JSON.stringify(rates(firstFee)) !== JSON.stringify(rates(fee)) ||
      BigInt(liveCosts.lifecycleLamports) > BigInt(costs.lifecycleLamports) ||
      BigInt(liveCosts.grantFeeAndRentLamports) >
        BigInt(costs.grantFeeAndRentLamports) ||
      liveCosts.mint !== costs.mint ||
      liveCosts.metadataRent !== costs.metadataRent ||
      liveCosts.walletRent !== costs.walletRent
    )
      throw Error("Funding terms changed. Review before continuing.");
    const budget = budgetFor(x, registry, costs);
    if (!journal.get("mint-0")) {
      const { estimates, balances } = await preview(x, rpc);
      if (
        !balances ||
        balances.relayer !== "0" ||
        balances.grantTreasury !== "0"
      )
        throw Error("A fresh launch needs unused fee-payer accounts");
      for (const address of [x.relayer, x.grantTreasury]) {
        const history = await rpc.request("getSignaturesForAddress", [
          address,
          { commitment: "confirmed", limit: 1 },
        ]);
        if (!Array.isArray(history) || history.length)
          throw Error("Unexpected fee payer history");
      }
      if (
        BigInt(estimates.combinedDebit) > max ||
        BigInt(balances.bootstrap) <
          BigInt(estimates.bootstrapAuthority) + BigInt(costs.walletRent) ||
        BigInt(balances.liquidity) <
          BigInt(estimates.liquidityAuthority) + BigInt(costs.walletRent)
      )
        throw Error("Insufficient budget or devnet funds");
    }
    const sourceMints = registry.sources.map((s) => s.mint);
    const benchmarks = parseBenchmarks(
      journal.value("benchmarks") ??
        journal.freeze(
          "benchmarks",
          createBenchmarks(
            sourceMints,
            await CoinGeckoClient.fromEnvironment(env).prices(),
          ),
        ),
      sourceMints,
    );
    for (const [i, asset] of assets.entries()) {
      await op.perform(
        "mint-" + i,
        {
          instructions: createMint(
            payer.publicKey,
            mintSigner.publicKey,
            asset,
            costs.mint,
          ),
        },
        [mintSigner],
      );
      const a = allocation.sources[i];
      const split = splitSupply(x, allocation, i);
      await op.perform(
        "supply-" + i,
        {
          instructions: allocateSupply(
            payer.publicKey,
            mintSigner.publicKey,
            asset.mint,
            split,
          ),
        },
        [mintSigner],
      );
      const keys = split.map((s) =>
        deriveAta(s.owner.toBase58(), asset.mint.toBase58()),
      );
      const {
        accounts: [mint, meta, ...allocated],
      } = await rpc.getMultipleAccounts(
        [asset.mint.toBase58(), asset.metadata.toBase58(), ...keys],
        { commitment: "finalized" },
      );
      if (!mint) throw Error("Missing new mint");
      const state = validateMint(mint, asset.mint.toBase58());
      if (
        state.supply !== (a ?? allocation.settlement).supply ||
        (state.mintAuthority !== x.mintAuthority &&
          !(state.mintAuthority === null && journal.get("revoke-" + i)))
      )
        throw Error("Unexpected supply or authority");
      verifyMetadata(asset, meta, x.mintAuthority);
      if (!journal.get("pool-0")) {
        for (const [j, owner] of split.entries()) {
          const account = allocated[j];
          if (
            !account ||
            validateTokenAccount(account, {
              address: keys[j],
              authority: owner.owner.toBase58(),
              mint: asset.mint.toBase58(),
            }).amount !== owner.amount
          )
            throw Error("Initial allocation mismatch");
        }
      }
    }
    for (const [i, market] of markets.entries()) {
      if (
        manifestHash(rates(firstFee)) !==
        manifestHash(rates(await readFeeConfig(rpc, x.ammConfigIndex)))
      )
        throw Error("Fee terms changed before pool creation");
      await op.perform(
        "pool-" + i,
        { instructions: [poolInstruction(market, pub, RESERVES[i])] },
        [creator],
      );
    }
    const studyKey = "launchCapacity";
    let study = journal.value<{ initialPools: unknown; capacity: unknown }>(
      studyKey,
    );
    if (!study) {
      const [references, pools] = await Promise.all([
        CoinGeckoClient.fromEnvironment(env).observations(benchmarks),
        loadPools(rpc, registry),
      ]);
      if (
        !pools.pools.every(
          (v, i) =>
            v.sourceReserve === RESERVES[i] &&
            v.settlementReserve === RESERVES[i],
        )
      )
        throw Error("Initial pool reserve drift. No automatic refill.");
      const capacity = studyCapacity({
        registry,
        budget,
        benchmarks,
        initialPools: pools,
        references,
        observedAt: Date.now(),
      });
      if (capacity.status !== "complete")
        throw Error(
          "Incomplete launch capacity study. No new grants authorized.",
        );
      study = journal.freeze(studyKey, { initialPools: pools, capacity });
    }
    verifyCapacity(study.capacity, {
      registry,
      budget,
      benchmarks,
      initialPools: study.initialPools,
    });
    await op.perform("prefund", {
      instructions: prefund(x, budget, costs.walletRent),
    });
    const treasury = await treasuryCoverage(rpc, config, budget);
    if (!treasury.fullyFunded) throw Error("Funding readback failed");
    for (const [i, asset] of assets.entries()) {
      await op.perform(
        "revoke-" + i,
        { instructions: [revokeMint(asset.mint, mintSigner.publicKey)] },
        [mintSigner],
      );
    }
    const deployed = await installRegistry(op, registry, x.planner);
    const verified = await verifyLaunch(rpc, x, deployed, "initial");
    const report = attest(
      {
        inputHash: launchInputSha256(x),
        benchmarkHash: manifestHash(benchmarks),
        configHash: manifestHash(deployed),
        budgetHash: manifestHash(budget),
        cpmm,
        cpmmRead,
        costs,
        lookupSlot: lookupSlot(journal.get("lookup-create")!.bytes),
        verifiedAt: new Date().toISOString(),
        genesisHash: x.genesisHash,
        executable,
        ...verified,
        allocation,
        feeConfig: firstFee,
        initialPools: study.initialPools,
        capacity: study.capacity,
        treasury,
        transactions: journal.summary(),
        budgetLimit: String(max),
      },
      payer,
    );
    await auditLaunch(
      rpc,
      x,
      deployed,
      executable,
      verified,
      report,
      budget,
      benchmarks,
    );
    writeOnce(paths.benchmarks, benchmarks);
    writeOnce(paths.budget, budget);
    writeOnce(paths.registry, deployed);
    writeOnce(paths.evidence, report);
    return {
      status: "finalized and verified",
      registry: deployed.registry.address,
      registryHash: verified.registryHash,
    };
  } finally {
    journal.close();
  }
}
if (import.meta.main) {
  let stage = usage;
  try {
    const args = parseArgs(process.argv.slice(2));
    stage = "Check the strict public launch input and devnet RPC configuration";
    const x = existsSync(inputPath)
      ? InputSchema.parse(await Bun.file(inputPath).json())
      : undefined;
    const rpc = env.SOLANA_RPC_URL
      ? new DevnetRpc(env.SOLANA_RPC_URL)
      : undefined;
    if (!args.apply)
      console.log(JSON.stringify(await preview(x, rpc), null, 2));
    else {
      if (!x || !rpc) throw Error();
      stage =
        "Launch stopped. Check the reviewed funding input hash, authorities, deployment and pending journal entries before resuming with the same identities";
      console.log(
        JSON.stringify(await launch(x, args.max, rpc, args.inputSha256)),
      );
    }
  } catch (e) {
    console.error(stage + ".");
    process.exitCode = 1;
  }
}
