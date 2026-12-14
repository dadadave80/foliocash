/** Historical quote projections for the signed launch record. No signing,
 * transaction submission, invented wallet addresses or live trading state. */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  AddressSchema,
  HashSchema,
  I64Schema,
  LaunchBudgetSchema,
  MandateTermsSchema,
  SOURCE_INDICES,
  StoredReferenceObservationSchema,
  U64Schema,
  triple,
  type LaunchBudget,
  type MandateTerms,
  type RegistryView,
  type Triple,
} from "@foliocash/contracts";
import { verifyRegistry } from "@foliocash/sdk";
import {
  checkReferences,
  digest,
  isOpen,
  MAX_SNAPSHOT_AGE_MS,
  parseBenchmarks,
  rankProjection,
  reserve,
  suggestedFloor,
  validatePool,
  type PoolSnapshot,
  type ReferenceSeries,
  type SwapQuote,
} from "@foliocash/planner";

const fees = z.strictObject({
  protocol: U64Schema,
  fund: U64Schema,
  creator: U64Schema,
});
export const PoolEvidenceSchema = z.strictObject({
  pool: AddressSchema,
  ammConfig: AddressSchema,
  sourceMint: AddressSchema,
  settlementMint: AddressSchema,
  sourceTokenIndex: z.union([z.literal(0), z.literal(1)]),
  sourceVault: AddressSchema,
  settlementVault: AddressSchema,
  observation: AddressSchema,
  sourceBalance: U64Schema,
  settlementBalance: U64Schema,
  sourceAccrued: fees,
  settlementAccrued: fees,
  sourceReserve: U64Schema,
  settlementReserve: U64Schema,
  tradeFeeRate: U64Schema,
  protocolFeeRate: U64Schema,
  fundFeeRate: U64Schema,
  creatorFeeRate: U64Schema,
  creatorFeeShareRate: U64Schema,
  enableCreatorFee: z.boolean(),
  feeOn: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  openTime: U64Schema,
  status: z.int().min(0).max(255),
});
const initialSchema = z.strictObject({
  pools: triple(PoolEvidenceSchema),
  contextSlot: U64Schema,
  unixTimestamp: I64Schema,
  fetchedAt: z.int().positive(),
  accountDigest: HashSchema,
});
type InitialPools = z.infer<typeof initialSchema>;
type Launch = {
  registry: RegistryView;
  budget: LaunchBudget;
  benchmarks: unknown;
  initialPools: unknown;
};
type Observation = {
  references: ReferenceSeries;
  observedAt: number;
};
const add = (x: string, y: string) =>
  U64Schema.parse(String(BigInt(x) + BigInt(y)));

/** Gross vault deltas include the retained LP share. Only the earmarked fees
 * are excluded from the curve reserves, on the side where each one accrues. */
export function projectedPool(p: PoolSnapshot, q: SwapQuote): PoolSnapshot {
  const sourceBalance = add(p.sourceBalance, q.amountIn);
  const settlementBalance = U64Schema.parse(
    String(BigInt(p.settlementBalance) - BigInt(q.netOut)),
  );
  const sourceAccrued = {
    protocol: add(p.sourceAccrued.protocol, q.protocolFee),
    fund: add(p.sourceAccrued.fund, q.fundFee),
    creator: add(
      p.sourceAccrued.creator,
      q.creatorFeeSide === "source" ? q.creatorFee : "0",
    ),
  };
  const settlementAccrued = {
    ...p.settlementAccrued,
    creator: add(
      p.settlementAccrued.creator,
      q.creatorFeeSide === "settlement" ? q.creatorFee : "0",
    ),
  };
  return {
    ...p,
    sourceBalance,
    settlementBalance,
    sourceAccrued,
    settlementAccrued,
    sourceReserve: reserve(sourceBalance, sourceAccrued),
    settlementReserve: reserve(settlementBalance, settlementAccrued),
  };
}

type Projection = ReturnType<typeof rankProjection>;
function run(
  observed: Observation & {
    registry: RegistryView;
    budget: LaunchBudget;
    initial: InitialPools;
  },
  terms: MandateTerms,
  budgetMs?: number,
) {
  const { references, registry, budget, initial, observedAt } = observed;
  const pools = [...initial.pools] as Triple<PoolSnapshot>;
  const steps: Array<
    { wallet: string; evaluated: number } & NonNullable<Projection["quote"]>
  > = [];
  const projectedSourceDebits: Triple<string> = ["0", "0", "0"];
  let projectedNet = "0",
    stop: (Omit<Projection, "quote"> & { wallet: string }) | null = null;
  for (let n = 1n; n <= BigInt(budget.claimLimit); n++) {
    const wallet = String(n);
    const { quote, ...result } = rankProjection(
      {
        registry,
        pools,
        references,
        // Restrict inventory to one proposed treasury grant. No real manager
        // balance is inferred from this hypothetical allocation.
        owner: budget.grantTreasury,
        balances: budget.sourceAmounts,
        unixTimestamp: initial.unixTimestamp,
        snapshot: {
          contextSlot: initial.contextSlot,
          fetchedAt: initial.fetchedAt,
          accountDigest: initial.accountDigest,
          registryHash: registry.registryHash,
          referenceObservationIds: references.map((r) => r.id),
        },
      },
      terms,
      observedAt,
      budgetMs,
    );
    if (!quote) {
      // Further identical wallets face the same unchanged pools.
      stop = { wallet, ...result };
      break;
    }
    steps.push({ wallet, evaluated: result.evaluated, ...quote });
    for (const fee of quote.fees) {
      const i = fee.sourceIndex;
      pools[i] = projectedPool(pools[i], fee);
      projectedSourceDebits[i] = add(projectedSourceDebits[i], fee.amountIn);
    }
    projectedNet = add(projectedNet, quote.quotedNet);
  }
  return {
    terms,
    completedWallets: String(steps.length),
    projectedNet,
    projectedSourceDebits,
    projectedPools: pools,
    steps,
    stop,
  };
}

/** Hold observed time, reference rates and fee configuration fixed. The live
 * caller obtains all inputs first, then supplies the actual observation time.
 * A tighter test budget can only make the study fail its completeness gate. */
export function studyCapacity(input: Launch & Observation, budgetMs?: number) {
  const registry = verifyRegistry(input.registry);
  const budget = LaunchBudgetSchema.parse(input.budget);
  const initial = initialSchema.parse(input.initialPools);
  const observedAt = z.int().positive().parse(input.observedAt);
  if (
    budget.registryHash !== registry.registryHash ||
    initial.fetchedAt > observedAt ||
    observedAt - initial.fetchedAt > MAX_SNAPSHOT_AGE_MS
  )
    throw Error(
      "Capacity study requires a matching budget and recent pool snapshot.",
    );
  const mints = registry.sources.map((s) => s.mint);
  const mapping = parseBenchmarks(input.benchmarks, mints);
  const references = checkReferences(input.references, mints, observedAt);
  for (const i of SOURCE_INDICES) {
    const ref = references[i],
      base = mapping.sources[i],
      p = initial.pools[i],
      s = registry.sources[i];
    if (
      ref.mappingVersion !== mapping.mappingVersion ||
      ref.factorNum !== base.factorNum ||
      ref.factorDen !== base.factorDen ||
      ref.providerUpdatedAt < base.launch.providerUpdatedAt ||
      ref.fetchedAt < base.launch.fetchedAt
    )
      throw Error(
        "Capacity study reference differs from the fixed launch mapping.",
      );
    validatePool(p);
    if (
      p.sourceMint !== s.mint ||
      p.settlementMint !== registry.settlementMint ||
      p.sourceTokenIndex !== s.sourceTokenIndex ||
      p.pool !== s.pool ||
      p.sourceVault !== s.sourceVault ||
      p.settlementVault !== s.settlementVault ||
      p.ammConfig !== s.ammConfig ||
      p.observation !== s.observation ||
      !isOpen(p, initial.unixTimestamp)
    )
      throw Error("Capacity study requires the three open registered pools.");
  }
  const observed = { registry, budget, initial, observedAt, references };
  const terms = MandateTermsSchema.parse({
    mode: "complete_only",
    target: "750000000",
    surplus: "7500000",
    expiresAtUnixSeconds: String(BigInt(initial.unixTimestamp) + 3600n),
    caps: budget.sourceAmounts,
    floors: references.map(suggestedFloor),
  });
  const scenarios = {
    allSources: run(observed, terms, budgetMs),
    shallowPressure: run(
      observed,
      MandateTermsSchema.parse({
        ...terms,
        caps: [terms.caps[0], "200000000", terms.caps[2]],
      }),
      budgetMs,
    ),
  };
  const complete = Object.values(scenarios).every(
    ({ stop }) =>
      !stop || (!stop.searchTruncated && stop.feasibility === "no_plan_found"),
  );
  return {
    version: 1,
    kind: "fee_aware_serial_projection",
    status: complete ? "complete" : "incomplete",
    registryHash: registry.registryHash,
    mappingVersion: mapping.mappingVersion,
    claimLimit: budget.claimLimit,
    sourceAmounts: budget.sourceAmounts,
    observedAt,
    initialPoolsHash: digest(initial),
    references,
    scenarios,
  } as const;
}

/** Verify the enclosing launch signature separately. Recompute every selected
 * quote and every projected state transition at its original observation time. */
export function verifyCapacity(report: unknown, launch: Launch) {
  const observation = z
    .object({
      observedAt: z.int().positive(),
      references: triple(StoredReferenceObservationSchema),
      status: z.literal("complete"),
    })
    .parse(report);
  const replay = studyCapacity({ ...launch, ...observation });
  if (!isDeepStrictEqual(replay, report))
    throw Error("Capacity evidence differs from deterministic quote replay.");
  return replay;
}
