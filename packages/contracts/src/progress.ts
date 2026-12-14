import { z } from "zod";
import {
  AddressSchema,
  HashSchema,
  SignatureSchema,
  U64Schema,
  PositiveU64Schema,
  triple,
  SourceIndexSchema,
  ExecutionKindSchema,
  ExecuteBatchParamsSchema,
  LegsSchema,
} from "./domain";
const id = z.string().min(1).max(256);
const time = z.int().nonnegative();
const reason = z.string().min(1).max(500);
const factor = z.string().regex(/^[1-9][0-9]{0,127}$/);
export const DecimalSchema = z
  .string()
  .max(512)
  .regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/);
export const SignedDecimalSchema = z
  .string()
  .max(512)
  .regex(/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/)
  .refine((x) => !/^-0(\.0+)?$/.test(x));
export const ReferenceObservationSchema = z.strictObject({
  mappingVersion: id,
  sourceMint: AddressSchema,
  referenceMint: AddressSchema,
  priceUsdDecimal: DecimalSchema.refine((p) => /[1-9]/.test(p)),
  factorNum: factor,
  factorDen: factor,
  providerUpdatedAt: time,
  fetchedAt: time,
  endpoint: z
    .string()
    .max(512)
    .regex(/^https:\/\/[^?#@\s]+$/),
});
export const StoredReferenceObservationSchema =
  ReferenceObservationSchema.extend({ id });
export const QuoteSnapshotSchema = z.strictObject({
  id,
  contextSlot: U64Schema,
  accountDigest: HashSchema,
  fetchedAt: time,
  registryHash: HashSchema,
  referenceObservationIds: z
    .array(id)
    .max(3)
    .refine((ids) => ids.length === new Set(ids).size),
});
export const FeasibilitySchema = z.enum([
  "feasible",
  "constraint_violation",
  "no_plan_found",
  "unknown",
]);
export const CandidatePlanSchema = z
  .strictObject({
    id,
    requiredCash: PositiveU64Schema,
    kind: ExecutionKindSchema,
    legs: LegsSchema,
    quotedNet: U64Schema,
    benchmarkCostDecimal: SignedDecimalSchema,
    feasibility: FeasibilitySchema,
    reasons: z.array(reason),
    snapshotId: id,
    searchTruncated: z.boolean(),
    baseline: z
      .enum(["single", "greedy", "proportional", "search", "ladder"])
      .optional(),
  })
  .refine(
    (c) =>
      c.feasibility !== "feasible" ||
      (validAmounts([c.quotedNet, c.requiredCash]) &&
        BigInt(c.quotedNet) >= BigInt(c.requiredCash)),
    "Shortfall",
  );
export const PlanningResultSchema = z
  .strictObject({
    feasibility: FeasibilitySchema,
    candidates: z.array(CandidatePlanSchema),
    reasons: z.array(reason),
    snapshot: QuoteSnapshotSchema.nullable(),
    evaluated: z.int().nonnegative(),
    elapsedMs: time,
    searchTruncated: z.boolean(),
  })
  .refine(
    (r) =>
      r.candidates.every((c) => c.snapshotId === r.snapshot?.id) &&
      (r.feasibility === "feasible"
        ? r.candidates.some((c) => c.feasibility === "feasible")
        : r.reasons.length > 0 &&
          !r.candidates.some((c) => c.feasibility === "feasible")) &&
      (!r.searchTruncated ||
        r.feasibility === "unknown" ||
        r.feasibility === "feasible"),
    "Inconsistent search result",
  );
function validAmounts(xs: string[]) {
  return xs.every((x) => U64Schema.safeParse(x).success);
}
export const ApiErrorSchema = z.strictObject({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),
  message: reason,
  retryable: z.boolean(),
});
const base = { createdAt: time, updatedAt: time };
const prepared = {
  ...base,
  signature: SignatureSchema,
  blockhash: AddressSchema,
  lastValidBlockHeight: U64Schema,
};
const broadcast = { ...prepared, submittedAt: time };
const landed = { ...broadcast, slot: U64Schema };
export const ProgressSchema = z
  .discriminatedUnion("stage", [
    z.strictObject({ ...base, stage: z.literal("created") }),
    z.strictObject({ ...prepared, stage: z.literal("prepared") }),
    z.strictObject({ ...broadcast, stage: z.literal("submitted") }),
    z.strictObject({ ...landed, stage: z.literal("confirmed") }),
    z.strictObject({ ...landed, stage: z.literal("finalized") }),
    z.strictObject({
      ...broadcast,
      stage: z.literal("unknown"),
      error: ApiErrorSchema.extend({
        code: z.literal("OUTCOME_UNKNOWN"),
        retryable: z.literal(false),
      }),
    }),
    z.strictObject({
      ...base,
      stage: z.literal("failed"),
      error: ApiErrorSchema.refine((e) => e.code !== "OUTCOME_UNKNOWN"),
      signature: SignatureSchema.optional(),
      submittedAt: time.optional(),
      slot: U64Schema.optional(),
    }),
  ])
  .refine(
    (p) =>
      p.updatedAt >= p.createdAt &&
      (!("submittedAt" in p) ||
        p.submittedAt === undefined ||
        (!!p.signature &&
          p.submittedAt >= p.createdAt &&
          p.submittedAt <= p.updatedAt)) &&
      (p.stage !== "failed" ||
        p.slot === undefined ||
        p.submittedAt !== undefined),
    "Invalid transaction chronology",
  );
export const GrantStatusSchema = z.strictObject({
  idempotencyKey: id,
  owner: AddressSchema,
  registryHash: HashSchema,
  sourceAmounts: triple(PositiveU64Schema),
  lamports: PositiveU64Schema,
  progress: ProgressSchema,
});
export const ReceiptLegSchema = z.strictObject({
  sourceIndex: SourceIndexSchema,
  debit: PositiveU64Schema,
  credit: PositiveU64Schema,
});
export const ExecutionReceiptSchema = z
  .strictObject({
    signature: SignatureSchema,
    slot: U64Schema,
    mandate: AddressSchema,
    kind: ExecutionKindSchema,
    sequenceBefore: U64Schema,
    sequenceAfter: U64Schema,
    raisedBefore: U64Schema,
    raisedAfter: PositiveU64Schema,
    legs: z.array(ReceiptLegSchema).min(1).max(3),
  })
  .refine(
    (r) =>
      validAmounts([
        r.sequenceBefore,
        r.sequenceAfter,
        r.raisedBefore,
        r.raisedAfter,
        ...r.legs.map((l) => l.credit),
      ]) &&
      new Set(r.legs.map((l) => l.sourceIndex)).size === r.legs.length &&
      BigInt(r.sequenceBefore) + 1n === BigInt(r.sequenceAfter) &&
      r.legs.reduce(
        (sum, l) => sum + BigInt(l.credit),
        BigInt(r.raisedBefore),
      ) === BigInt(r.raisedAfter),
    "Invalid receipt accounting",
  );
export const AttemptStatusSchema = z
  .strictObject({
    ...ExecuteBatchParamsSchema.shape,
    mandate: AddressSchema,
    snapshot: QuoteSnapshotSchema,
    progress: ProgressSchema,
    receipt: ExecutionReceiptSchema.nullable(),
  })
  .refine((a) => {
    const r = a.receipt,
      p = a.progress;
    if (p.stage !== "confirmed" && p.stage !== "finalized") return r === null;
    return (
      r !== null &&
      r.signature === p.signature &&
      r.slot === p.slot &&
      r.mandate === a.mandate &&
      r.kind === a.kind &&
      r.sequenceBefore === a.expectedSequence &&
      r.legs.every((l, i) => {
        const signed = a.legs[i];
        return (
          signed &&
          signed.sourceIndex === l.sourceIndex &&
          signed.amountIn === l.debit &&
          validAmounts([l.credit, signed.minOut]) &&
          BigInt(l.credit) >= BigInt(signed.minOut)
        );
      })
    );
  }, "Receipt does not match a confirmed attempt");
export type ReferenceObservation = z.infer<typeof ReferenceObservationSchema>;
export type StoredReferenceObservation = z.infer<
  typeof StoredReferenceObservationSchema
>;
export type QuoteSnapshot = z.infer<typeof QuoteSnapshotSchema>;
export type Feasibility = z.infer<typeof FeasibilitySchema>;
export type CandidatePlan = z.infer<typeof CandidatePlanSchema>;
export type PlanningResult = z.infer<typeof PlanningResultSchema>;
export type ApiError = z.infer<typeof ApiErrorSchema>;
export type Progress = z.infer<typeof ProgressSchema>;
export type GrantStatus = z.infer<typeof GrantStatusSchema>;
export type ExecutionReceipt = z.infer<typeof ExecutionReceiptSchema>;
export type AttemptStatus = z.infer<typeof AttemptStatusSchema>;
