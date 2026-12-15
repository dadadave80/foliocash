/** Devnet-only execution probes. Every positive trade is selected explicitly. */
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  AddressSchema,
  DEVNET_GENESIS_HASH,
  HashSchema,
  LegsSchema,
  PositiveU64Schema,
  SignatureSchema,
  U64_MAX,
  distinct,
  type ExecuteBatchParams,
  type MandateView,
} from "@foliocash/contracts";

export class Blocked extends Error {}
export function requireGate(
  value: unknown,
  explanation: string,
): asserts value {
  if (!value) throw new Blocked(explanation);
}
const funded = z.strictObject({
  address: AddressSchema,
  creation: SignatureSchema,
});
const legs = (count: number) => LegsSchema.refine((l) => l.length === count);
export const GateInput = z
  .strictObject({
    version: z.literal(1),
    genesisHash: z.literal(DEVNET_GENESIS_HASH),
    registryHash: HashSchema,
    programAddress: AddressSchema,
    owner: AddressSchema,
    planner: AddressSchema,
    relayer: AddressSchema,
    fundingSignature: SignatureSchema,
    budgetLamports: PositiveU64Schema,
    maxFeeLamports: PositiveU64Schema,
    mandates: z.strictObject({
      patient: funded,
      completeOnly: funded,
      prefix: funded,
    }),
    legs: z.strictObject({
      patientOne: legs(1),
      completeShortfall: legs(2),
      laterFailure: legs(2).refine((l) => l[1]?.minOut === String(U64_MAX)),
      modeRejected: legs(1),
      completeThree: legs(3),
      patientTwo: legs(2),
      completePrefix: legs(2),
    }),
  })
  .refine(
    (x) =>
      distinct([
        x.planner,
        x.relayer,
        x.owner,
        x.programAddress,
        ...Object.values(x.mandates).map((m) => m.address),
      ]) &&
      distinct([
        x.fundingSignature,
        ...Object.values(x.mandates).map((m) => m.creation),
      ]) &&
      PositiveU64Schema.safeParse(x.maxFeeLamports).success &&
      PositiveU64Schema.safeParse(x.budgetLamports).success &&
      BigInt(x.maxFeeLamports) <= BigInt(x.budgetLamports),
  );
export type GateInput = z.infer<typeof GateInput>;

/** Bind all signed and still unsigned legs, setup receipts and fee limits. */
export function campaignHash(input: GateInput) {
  return createHash("sha256")
    .update(JSON.stringify(GateInput.parse(input)))
    .digest("hex");
}

// successCount is the number of successful Raydium invocations, including the
// work later reverted by the two rollback probes.
export const cases = [
  {
    name: "patientOne",
    mandate: "patient",
    sequence: "0",
    kind: "partial",
    successCount: 1,
    error: null,
  },
  {
    name: "stale",
    mandate: "patient",
    sequence: "1",
    kind: "partial",
    successCount: 0,
    error: "6110",
  },
  {
    name: "completeShortfall",
    mandate: "patient",
    sequence: "1",
    kind: "complete",
    successCount: 2,
    error: "6128",
  },
  {
    name: "laterFailure",
    mandate: "patient",
    sequence: "1",
    kind: "partial",
    successCount: 1,
    error: "6005",
  },
  {
    name: "modeRejected",
    mandate: "completeOnly",
    sequence: "0",
    kind: "partial",
    successCount: 0,
    error: "6113",
  },
  {
    name: "completeThree",
    mandate: "completeOnly",
    sequence: "0",
    kind: "complete",
    successCount: 3,
    error: null,
  },
  {
    name: "patientTwo",
    mandate: "prefix",
    sequence: "0",
    kind: "partial",
    successCount: 2,
    error: null,
  },
  {
    name: "completePrefix",
    mandate: "prefix",
    sequence: "1",
    kind: "complete",
    successCount: 1,
    error: null,
  },
] as const;
export type GateCase = (typeof cases)[number];

export function checkMandate(
  input: GateInput,
  key: GateCase["mandate"],
  m: MandateView,
) {
  requireGate(
    m.owner === input.owner &&
      m.planner === input.planner &&
      m.recipient === m.owner &&
      m.registryHash === input.registryHash &&
      m.address === input.mandates[key].address &&
      m.programAddress === input.programAddress &&
      m.terms.mode === (key === "completeOnly" ? "complete_only" : "patient") &&
      m.terms.caps.every((c) => c !== "0"),
    "Expected a funded three-source mandate with owner payout, the approved planner and the correct mode.",
  );
}
export function paramsFor(
  input: GateInput,
  c: GateCase,
  m: MandateView,
  slot: string,
): ExecuteBatchParams {
  checkMandate(input, c.mandate, m);
  requireGate(
    m.accounting.lifecycle === "active" && m.accounting.sequence === c.sequence,
    "Unexpected mandate sequence or lifecycle. Reconcile earlier results before continuing.",
  );
  return {
    expectedSequence: c.name === "stale" ? "0" : c.sequence,
    validUntilSlot: String(BigInt(slot) + 75n),
    kind: c.kind,
    legs: input.legs[c.name === "stale" ? "patientOne" : c.name],
  };
}

export function options(args: string[]) {
  let values;
  try {
    values = parseArgs({
      args: args[0] === "--" ? args.slice(1) : args,
      strict: true,
      allowPositionals: false,
      options: {
        case: { type: "string" },
        apply: { type: "boolean" },
        "submit-negative-probes": { type: "boolean" },
        "budget-lamports": { type: "string" },
        "approval-sha256": { type: "string" },
        review: { type: "boolean" },
        rebroadcast: { type: "boolean" },
      },
    }).values;
  } catch {
    throw new Blocked(
      "Expected --case batch-gates and documented devnet gate options.",
    );
  }
  requireGate(values.case === "batch-gates", "Expected --case batch-gates.");
  if (values.apply) {
    requireGate(
      !values.review &&
        HashSchema.safeParse(values["approval-sha256"]).success &&
        values["submit-negative-probes"] &&
        PositiveU64Schema.safeParse(values["budget-lamports"]).success,
      "Applying the devnet probes requires the reviewed --approval-sha256, --submit-negative-probes and a positive --budget-lamports ceiling.",
    );
  } else
    requireGate(
      !values["submit-negative-probes"] &&
        !values.rebroadcast &&
        values["approval-sha256"] === undefined &&
        values["budget-lamports"] === undefined,
      "Submission options require --apply.",
    );
  return {
    review: !!values.review,
    approval: values["approval-sha256"],
    apply: !!values.apply,
    rebroadcast: !!values.rebroadcast,
    budget: BigInt(values["budget-lamports"] ?? "0"),
  };
}
export type Options = ReturnType<typeof options>;
