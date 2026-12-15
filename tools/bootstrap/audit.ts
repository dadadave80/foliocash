import { createPrivateKey, sign } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import {
  AddressLookupTableProgram,
  PublicKey,
  SystemProgram,
  type Keypair,
  type AddressLookupTableAccount,
} from "@solana/web3.js";
import { z } from "zod";
import {
  LaunchBudgetSchema,
  U64Schema,
  PositiveU64Schema,
  SignatureSchema,
  registryRoles,
  type DevnetConfig,
  type LaunchBudget,
} from "@foliocash/contracts";
import {
  buildTransaction,
  buildInitializeRegistryInstruction,
  decodeTransaction,
  readLookupTable,
  verifySignedTransaction,
  type DevnetRpc,
} from "@foliocash/sdk";
import { parseBenchmarks } from "@foliocash/planner";
import { verifyCapacity } from "./stress";
import {
  attestationMessage,
  bindRuntime,
  manifestHash,
} from "@foliocash/service-auth";
import { identities, budgetFor, type LaunchInput } from "./input";
import { createMint, allocateSupply, revokeMint } from "./mints";
import { poolInstruction } from "./pools";
import { RESERVES, readFeeConfig } from "./funding";
import type { BuildStep } from "./journal";
import { setupEffects, setupReceipt } from "./receipt";
import { bootstrapStepNames } from "./bootstrap-guards";
import { verifyCpmm } from "../program-tests/gate-evidence";
import type { verifyExecutable, verifyLaunch } from "./registry";

export const costsSchema = z.strictObject({
  contextSlot: U64Schema,
  baseFee: PositiveU64Schema,
  mint: PositiveU64Schema,
  ata: PositiveU64Schema,
  mandate: PositiveU64Schema,
  registry: PositiveU64Schema,
  pool: PositiveU64Schema,
  observation: PositiveU64Schema,
  alt: PositiveU64Schema,
  walletRent: PositiveU64Schema,
  metadataRent: PositiveU64Schema,
  lifecycleLamports: PositiveU64Schema,
  grantLamports: PositiveU64Schema,
  grantFeeAndRentLamports: PositiveU64Schema,
});
const transactionSchema = z.strictObject({
  name: z.string(),
  signature: SignatureSchema,
  last_height: PositiveU64Schema,
  cost: PositiveU64Schema,
  state: z.literal("finalized"),
  slot: PositiveU64Schema,
});
type Costs = z.infer<typeof costsSchema>;
export function attest<T extends object>(report: T, operator: Keypair) {
  const raw = Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    operator.secretKey.slice(0, 32),
  ]);
  try {
    const key = createPrivateKey({ key: raw, format: "der", type: "pkcs8" });
    return {
      ...report,
      attestation: sign(null, attestationMessage(report), key).toString(
        "base64",
      ),
    };
  } finally {
    raw.fill(0);
  }
}
export function verifyTerms(
  x: LaunchInput,
  config: DevnetConfig,
  costs: Costs,
  b: LaunchBudget,
) {
  const expected = budgetFor(x, config.registry, costs);
  if (
    !equal(b, expected) ||
    x.programAddress !== config.registry.programAddress ||
    config.planner !== b.planner
  )
    throw Error("Original authorities, limits or funding terms differ");
}
export function prefund(x: LaunchInput, b: LaunchBudget, walletRent: string) {
  const fromPubkey = new PublicKey(x.bootstrapAuthority);
  const retained = BigInt(PositiveU64Schema.parse(walletRent));
  return [
    [x.grantTreasury, b.grantBudgetLamports],
    [x.relayer, b.relayerBudgetLamports],
  ].map(([address, amount]) =>
    SystemProgram.transfer({
      fromPubkey,
      toPubkey: new PublicKey(address),
      lamports: BigInt(U64Schema.parse(String(BigInt(amount) + retained))),
    }),
  );
}
export function splitSupply(
  x: LaunchInput,
  allocation: ReturnType<typeof import("./input").allocations>,
  i: number,
) {
  const a = allocation.sources[i],
    owner = new PublicKey(x.liquidityAuthority);
  return a
    ? [
        { owner, amount: a.reserve },
        { owner: new PublicKey(x.grantTreasury), amount: a.grants },
        { owner: new PublicKey(x.testReserveOwner), amount: a.testReserve },
      ]
    : [{ owner, amount: allocation.settlement.supply }];
}
/** Derive only the steps possible before the table address and final contents are known. */
export async function expectedPrefix(
  x: LaunchInput,
  config: DevnetConfig,
  costs: Costs,
  b: LaunchBudget,
  slot?: string,
) {
  verifyTerms(x, config, costs, b);
  const { assets, markets, allocation, registry } = await identities(x);
  const issuer = new PublicKey(x.mintAuthority),
    authority = new PublicKey(x.bootstrapAuthority);
  const steps = new Map<string, BuildStep>();
  for (const [i, a] of assets.entries()) {
    steps.set("mint-" + i, {
      instructions: createMint(authority, issuer, a, costs.mint),
    });
    steps.set("supply-" + i, {
      instructions: allocateSupply(
        authority,
        issuer,
        a.mint,
        splitSupply(x, allocation, i),
      ),
    });
  }
  for (const [i, m] of markets.entries())
    steps.set("pool-" + i, {
      instructions: [
        poolInstruction(m, new PublicKey(x.liquidityAuthority), RESERVES[i]),
      ],
    });
  steps.set("prefund", { instructions: prefund(x, b, costs.walletRent) });
  for (const [i, a] of assets.entries())
    steps.set("revoke-" + i, { instructions: [revokeMint(a.mint, issuer)] });
  if (slot === undefined) return { steps };
  const [create, lookupTable] = AddressLookupTableProgram.createLookupTable({
    authority,
    payer: authority,
    recentSlot: BigInt(PositiveU64Schema.parse(slot)),
  });
  const keys = [registry.address, ...registryRoles(registry)];
  steps.set("lookup-create", { instructions: [create] });
  for (let i = 0; i < keys.length; i += 16)
    steps.set("lookup-extend-" + i, {
      instructions: [
        AddressLookupTableProgram.extendLookupTable({
          authority,
          payer: authority,
          lookupTable,
          addresses: keys.slice(i, i + 16).map((k) => new PublicKey(k)),
        }),
      ],
    });
  steps.set("lookup-freeze", {
    instructions: [
      AddressLookupTableProgram.freezeLookupTable({ authority, lookupTable }),
    ],
  });
  return { steps, lookupTable, keys };
}
/** Regenerate every instruction from public inputs, without requiring a private bootstrap journal. */
export async function expectedSteps(
  x: LaunchInput,
  config: DevnetConfig,
  costs: Costs,
  b: LaunchBudget,
  slot: string,
  table: AddressLookupTableAccount,
) {
  const { steps, lookupTable, keys } = await expectedPrefix(
    x,
    config,
    costs,
    b,
    slot,
  );
  if (
    !lookupTable?.equals(table.key) ||
    table.key.toBase58() !==
      config.registry.clientMetadata?.lookupTableAddress ||
    table.state.authority ||
    !equal(
      keys,
      table.state.addresses.map((a) => a.toBase58()),
    )
  )
    throw Error("Lookup-table address or order mismatch");
  steps.set("registry", {
    instructions: [
      buildInitializeRegistryInstruction(config.registry, x.bootstrapAuthority),
    ],
    lookupTable: table,
  });
  return steps;
}
export async function verifySteps(
  rpc: Pick<DevnetRpc, "request">,
  authority: string,
  steps: Map<string, BuildStep>,
  rows: unknown,
  max: string,
) {
  const transactions = z.array(transactionSchema).parse(rows);
  if (
    !equal([...steps.keys()], bootstrapStepNames()) ||
    !equal(
      [...steps.keys()],
      transactions.map((t) => t.name),
    ) ||
    new Set(transactions.map((t) => t.signature)).size !== steps.size ||
    transactions.reduce((sum, t) => sum + BigInt(t.cost), 0n) >
      BigInt(PositiveU64Schema.parse(max))
  )
    throw Error("Missing, duplicate, reordered or over-budget setup");
  // The freeze has exactly one signer and no native effect besides its fee.
  // auditLaunch also checks this against the original base fee observation.
  const effects = setupEffects(
    transactions.find((t) => t.name === "lookup-freeze")!.cost,
  );
  let slot = 0n;
  for (const row of transactions) {
    const observed = setupReceipt.parse(
      await rpc.request("getTransaction", [
        row.signature,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ]),
    );
    const bytes = Buffer.from(observed.transaction[0], "base64"),
      blockhash = decodeTransaction(bytes).message.recentBlockhash;
    const plan = steps.get(row.name)!;
    const expected = buildTransaction({
      ...plan,
      feePayer: authority,
      blockhash,
      priorityFeeMicroLamports: 0n,
      computeUnitLimit: 1_400_000,
    });
    if (
      (await verifySignedTransaction(bytes, expected.message.serialize())) !==
        row.signature ||
      observed.slot !== row.slot ||
      BigInt(row.slot) <= slot ||
      observed.meta.err !== null
    )
      throw Error("Finalized setup transaction mismatch");
    effects(row, expected.message, plan, observed.meta);
    slot = BigInt(row.slot);
  }
  return transactions.length;
}
export async function auditLaunch(
  rpc: DevnetRpc,
  x: LaunchInput,
  config: DevnetConfig,
  executable: Awaited<ReturnType<typeof verifyExecutable>>,
  verified: Awaited<ReturnType<typeof verifyLaunch>>,
  manifest: unknown,
  rawBudget: unknown,
  rawBenchmarks: unknown,
) {
  await rpc.assertDevnet();
  const budget = LaunchBudgetSchema.parse(rawBudget);
  const mapping = parseBenchmarks(
    rawBenchmarks,
    config.registry.sources.map((s) => s.mint),
  );
  const report = bindRuntime(manifest, config, budget, mapping, x);
  verifyCapacity(report.capacity, {
    registry: config.registry,
    budget,
    benchmarks: mapping,
    initialPools: report.initialPools,
  });
  const costs = costsSchema.parse(report.costs);
  const transactions = z.array(transactionSchema).parse(report.transactions);
  if (
    transactions.find((r) => r.name === "lookup-freeze")?.cost !== costs.baseFee
  )
    throw Error("Setup fee observation differs from signed launch");
  const { contextSlot: _, ...cpmm } = await verifyCpmm(rpc);
  const { contextSlot: __, ...rates } = await readFeeConfig(
    rpc,
    x.ammConfigIndex,
  );
  const initial = z
    .object({
      pools: z
        .array(
          z.object({
            sourceReserve: U64Schema,
            settlementReserve: U64Schema,
            pool: z.string(),
          }),
        )
        .length(3),
    })
    .parse(report.initialPools);
  const { allocation } = await identities(x);
  if (
    !equal(report.executable, executable) ||
    !equal(report.cpmm, cpmm) ||
    report.inputHash !== manifestHash(x) ||
    report.genesisHash !== x.genesisHash ||
    !equal(
      {
        ...rates,
        contextSlot: (report.feeConfig as { contextSlot: string }).contextSlot,
      },
      report.feeConfig,
    ) ||
    !equal(report.allocation, allocation) ||
    !equal(
      report.mints,
      verified.mints.map((m, i) => ({
        ...m,
        supply: (allocation.sources[i] ?? allocation.settlement).supply,
      })),
    ) ||
    !equal(report.lps, verified.lps) ||
    report.lookupTable !== verified.lookupTable ||
    !initial.pools.every(
      (p, i) =>
        p.sourceReserve === RESERVES[i] &&
        p.settlementReserve === RESERVES[i] &&
        p.pool === config.registry.sources[i].pool,
    )
  )
    throw Error("Launch executable, treasury or market record mismatch");
  const table = await readLookupTable(rpc, verified.lookupTable, [
    verified.registry,
    ...registryRoles(config.registry),
  ]);
  const steps = await expectedSteps(
    x,
    config,
    costs,
    budget,
    PositiveU64Schema.parse(report.lookupSlot),
    table,
  );
  const finalized = await verifySteps(
    rpc,
    x.bootstrapAuthority,
    steps,
    report.transactions,
    PositiveU64Schema.parse(report.budgetLimit),
  );
  return { mappingVersion: mapping.mappingVersion, finalized, cpmm };
}
export async function auditFiles(
  rpc: DevnetRpc,
  x: LaunchInput,
  config: DevnetConfig,
  executable: Awaited<ReturnType<typeof verifyExecutable>>,
  verified: Awaited<ReturnType<typeof verifyLaunch>>,
) {
  return auditLaunch(
    rpc,
    x,
    config,
    executable,
    verified,
    await Bun.file(
      process.env.FOLIOCASH_MANIFEST_PATH ??
        "artifacts/bootstrap-manifest.json",
    ).json(),
    await Bun.file(
      process.env.FOLIOCASH_LAUNCH_BUDGET_PATH ?? "config/launch-budget.json",
    ).json(),
    await Bun.file(
      process.env.FOLIOCASH_BENCHMARKS_PATH ?? "config/benchmarks.json",
    ).json(),
  );
}
