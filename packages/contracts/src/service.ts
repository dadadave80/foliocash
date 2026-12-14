import { z } from "zod";
import {
  AddressSchema,
  DevnetConfigSchema,
  MandateTermsSchema,
  CreateMandateParamsSchema,
  MandateViewSchema,
  FloorRatioSchema,
  U64Schema,
  PositiveU64Schema,
  I64Schema,
  triple,
  SourceIndexSchema,
} from "./domain";
import {
  AttemptStatusSchema,
  GrantStatusSchema,
  PlanningResultSchema,
  type PlanningResult,
  StoredReferenceObservationSchema,
  DecimalSchema,
  SignedDecimalSchema,
} from "./progress";

// Private web-to-worker calls require a service credential. Every owner-scoped
// endpoint also verifies the incoming bearer token and selected Solana wallet.
export const SERVICE_HEADER = "x-foliocash-service";
export const WALLET_HEADER = "x-foliocash-wallet";
export const CREATE_COMPUTE_LIMIT = 600_000;
// Operational threshold only. It is not a new signed term or an onchain floor.
export const MIN_UNATTENDED_RECEIPT = 1_000_000n;
export function routeState(result: PlanningResult) {
  if (!result.snapshot) return "blocked";
  const winner = result.candidates[0];
  if (result.feasibility === "feasible" && winner?.feasibility === "feasible") {
    if (
      BigInt(winner.quotedNet) < MIN_UNATTENDED_RECEIPT &&
      (result.searchTruncated || winner.searchTruncated)
    )
      return "blocked";
    return "quoted";
  }
  if (result.feasibility === "no_plan_found" && !result.searchTruncated)
    return "waiting";
  return "blocked";
}
const timestamp = z.int().nonnegative();
const note = z.string().trim().min(1).max(500);
export const HealthSchema = z.strictObject({
  ready: z.boolean(),
  reason: note.nullable(),
  heartbeatAt: timestamp,
  lastChainAt: timestamp.nullable(),
  lastReferenceAt: timestamp.nullable(),
  lastFillAt: timestamp.nullable(),
  grantService: z.enum(["available", "exhausted", "paused"]),
});
const references = triple(StoredReferenceObservationSchema);
export const PortfolioSchema = z
  .strictObject({
    owner: AddressSchema,
    config: DevnetConfigSchema,
    contextSlot: U64Schema,
    unixTimestamp: I64Schema,
    nativeLamports: U64Schema,
    balances: triple(U64Schema),
    settlement: U64Schema,
    mandates: z.array(MandateViewSchema),
    grant: GrantStatusSchema.nullable(),
    health: HealthSchema,
    references: references.nullable(),
    suggestedFloors: triple(FloorRatioSchema).nullable(),
    benchmarkValues: triple(DecimalSchema).nullable(),
  })
  .refine(
    (p) =>
      p.mandates.every(
        (m) =>
          m.owner === p.owner &&
          m.programAddress === p.config.registry.programAddress &&
          m.registryHash === p.config.registry.registryHash,
      ) &&
      (!p.grant ||
        (p.grant.owner === p.owner &&
          p.grant.registryHash === p.config.registry.registryHash)) &&
      (p.references === null) === (p.suggestedFloors === null) &&
      (p.references === null) === (p.benchmarkValues === null) &&
      (!p.references ||
        p.references.every(
          (r, i) => r.sourceMint === p.config.registry.sources[i].mint,
        )),
    "Wallet, registry or reference mismatch",
  );

const quote = z.strictObject({
  sourceIndex: SourceIndexSchema,
  amountIn: PositiveU64Schema,
  netOut: PositiveU64Schema,
  tradeFee: U64Schema,
  protocolFee: U64Schema,
  fundFee: U64Schema,
  creatorFee: U64Schema,
  creatorFeeSide: z.enum(["source", "settlement"]),
});
const explanation = z.strictObject({
  id: note,
  requiredCash: PositiveU64Schema,
  quotedNet: PositiveU64Schema,
  fees: z.array(quote).min(1).max(3),
  benchmarkCostDecimal: SignedDecimalSchema,
  exactCost: z.strictObject({
    num: z.string().regex(/^(0|-?[1-9][0-9]*)$/),
    den: z.string().regex(/^[1-9][0-9]*$/),
  }),
  finalSurplus: U64Schema,
  remainingCash: U64Schema,
  residualHoldings: triple(U64Schema),
  remainingCaps: triple(U64Schema),
});
export const PlanRequestSchema = z.strictObject({ terms: MandateTermsSchema });
export const PlanResponseSchema = z
  .strictObject({
    owner: AddressSchema,
    terms: MandateTermsSchema,
    result: PlanningResultSchema,
    details: z.array(explanation),
    references,
  })
  .refine((p) => {
    const matches = p.result.candidates.filter(
      (c) => c.feasibility === "feasible",
    );
    return (
      matches.length === p.details.length &&
      matches.every(
        (c, i) =>
          c.id === p.details[i].id &&
          c.quotedNet === p.details[i].quotedNet &&
          c.benchmarkCostDecimal === p.details[i].benchmarkCostDecimal,
      )
    );
  }, "Inconsistent candidate evidence");

// Return an unsigned v0 transaction. The wallet reconstructs it independently
// using one CreateAndFund instruction, the declared compute limit and zero tip.
export const BuildRequestSchema = z.strictObject({
  params: CreateMandateParamsSchema,
});
export const BuildResponseSchema = z
  .strictObject({
    params: CreateMandateParamsSchema,
    mandate: AddressSchema,
    blockhash: AddressSchema,
    lastValidBlockHeight: U64Schema,
    contextSlot: U64Schema,
    transactionBase64: z.base64().max(1644),
    feeLamports: PositiveU64Schema,
    estimatedDebitLamports: PositiveU64Schema,
    maximumDebitLamports: PositiveU64Schema,
    lookupTableAddress: AddressSchema.nullable(),
    plan: PlanResponseSchema,
  })
  .refine(
    (b) =>
      b.params.owner === b.plan.owner &&
      JSON.stringify(b.params.terms) === JSON.stringify(b.plan.terms) &&
      BigInt(b.maximumDebitLamports) >= BigInt(b.estimatedDebitLamports) &&
      BigInt(b.estimatedDebitLamports) >= BigInt(b.feeLamports),
    "Build or fee estimate mismatch",
  );

export const MandateStatusSchema = z.strictObject({
  mandate: MandateViewSchema,
  contextSlot: U64Schema,
  unixTimestamp: I64Schema,
  vaults: triple(U64Schema.nullable()),
  health: HealthSchema,
  lastObservation: note.nullable(),
});
export const AttemptsResponseSchema = z
  .strictObject({
    mandate: AddressSchema,
    attempts: z.array(AttemptStatusSchema),
  })
  .refine(
    (x) => x.attempts.every((a) => a.mandate === x.mandate),
    "Attempt address mismatch",
  );
export const ResearchPanelSchema = z.strictObject({
  referenceMint: AddressSchema,
  network: z.literal("solana"),
  poolsEndpoint: z.url({
    protocol: /^https$/,
    hostname: /^pro-api\.coingecko\.com$/,
  }),
  ohlcvEndpoint: z.url({
    protocol: /^https$/,
    hostname: /^pro-api\.coingecko\.com$/,
  }),
  fetchedAt: timestamp,
  pools: z.array(
    z.strictObject({
      pool: AddressSchema,
      name: note,
      reserveUsd: DecimalSchema.nullable(),
      volume24hUsd: DecimalSchema.nullable(),
    }),
  ),
  selectedPool: AddressSchema,
  hourly: z.array(
    z.strictObject({
      unixSeconds: timestamp,
      open: DecimalSchema,
      high: DecimalSchema,
      low: DecimalSchema,
      close: DecimalSchema,
      volumeUsd: DecimalSchema,
    }),
  ),
});
export type Health = z.infer<typeof HealthSchema>;
export type Portfolio = z.infer<typeof PortfolioSchema>;
export type PlanResponse = z.infer<typeof PlanResponseSchema>;
export type BuildResponse = z.infer<typeof BuildResponseSchema>;
export type MandateStatus = z.infer<typeof MandateStatusSchema>;
export type AttemptsResponse = z.infer<typeof AttemptsResponseSchema>;
export type MarketResearch = z.infer<typeof ResearchPanelSchema>;
