import { base64, base58 } from "@scure/base";
import {
  AttemptStatusSchema,
  PlanResponseSchema,
  CREATE_COMPUTE_LIMIT,
  BuildResponseSchema,
  type CreateMandateParams,
  type MandateTerms,
  type PlanningResult,
} from "@foliocash/contracts";
import {
  buildCreateAndFundInstruction,
  buildTransaction,
} from "@foliocash/sdk";
import { three } from "../lib/format";
import { config, params, portfolio, blockhash, mandate, key } from "./fixtures";

export const active = mandate(config.registry, params);
export function snapshot(now = Date.now()) {
  return {
    id: "isolated",
    contextSlot: "100",
    accountDigest: "0".repeat(64),
    fetchedAt: now,
    registryHash: config.registry.registryHash,
    referenceObservationIds: three((i) => "observation-" + i),
  };
}

export type Route = "waiting" | "quoted" | "incomplete";
export function plan(
  terms: MandateTerms,
  route: Route = "waiting",
  now = Date.now(),
) {
  const references = portfolio(now).references!;
  const p: PlanningResult = {
    feasibility:
      route === "waiting"
        ? "no_plan_found"
        : route === "incomplete"
          ? "unknown"
          : "feasible",
    evaluated: 7,
    elapsedMs: 10,
    searchTruncated: route === "incomplete",
    snapshot: snapshot(now),
    candidates: [],
    reasons:
      route === "waiting"
        ? ["No matching route under the submitted floors."]
        : route === "incomplete"
          ? ["Search exhausted its time limit."]
          : [],
  };
  if (route !== "quoted")
    return PlanResponseSchema.parse({
      owner: params.owner,
      terms,
      result: p,
      references,
      details: [],
    });
  const sell = BigInt(terms.target) / 2n;
  const legs = ([0, 1] as const).map((i) => {
    const amount = String(i === 0 ? sell : BigInt(terms.target) - sell);
    return { sourceIndex: i, amountIn: amount, minOut: amount };
  });
  const shared = {
    id: "quoted-plan",
    requiredCash: terms.target,
    quotedNet: terms.target,
    benchmarkCostDecimal: "0",
  };
  p.candidates.push({
    ...shared,
    kind: "complete",
    legs,
    feasibility: "feasible",
    reasons: [],
    snapshotId: "isolated",
    searchTruncated: false,
    baseline: "search",
  });
  const details = [
    {
      ...shared,
      fees: legs.map((leg) => ({
        sourceIndex: leg.sourceIndex,
        amountIn: leg.amountIn,
        netOut: leg.minOut,
        tradeFee: "1000",
        protocolFee: "100",
        fundFee: "100",
        creatorFee: "0",
        creatorFeeSide: "source",
      })),
      exactCost: { num: "0", den: "1" },
      finalSurplus: "0",
      remainingCash: "0",
      remainingCaps: three((i) =>
        String(BigInt(terms.caps[i]) - BigInt(legs[i]?.amountIn ?? "0")),
      ),
      residualHoldings: three((i) =>
        String(500000000n - BigInt(legs[i]?.amountIn ?? "0")),
      ),
    },
  ];
  return PlanResponseSchema.parse({
    owner: params.owner,
    terms,
    result: p,
    references,
    details,
  });
}
export function funding(
  input: CreateMandateParams = params,
  route: Route = "waiting",
  now = Date.now(),
) {
  const tx = buildTransaction({
    version: 0,
    feePayer: input.owner,
    blockhash,
    instructions: [buildCreateAndFundInstruction(config.registry, input)],
    computeUnitLimit: CREATE_COMPUTE_LIMIT,
    priorityFeeMicroLamports: 0n,
  });
  const max =
    5000n +
    3000000n +
    2000000n * BigInt(1 + input.terms.caps.filter((c) => c !== "0").length);
  return BuildResponseSchema.parse({
    params: input,
    plan: plan(input.terms, route, now),
    mandate: mandate(config.registry, input).address,
    blockhash,
    lastValidBlockHeight: "250",
    contextSlot: "100",
    lookupTableAddress: null,
    feeLamports: "5000",
    estimatedDebitLamports: String(max - 2000000n),
    maximumDebitLamports: String(max),
    transactionBase64: base64.encode(tx.serialize()),
  });
}
export function partial(sequence: 0 | 1 = 0) {
  const before = String(sequence),
    after = String(sequence + 1),
    slot = sequence === 0 ? "91" : "92";
  const signature = base58.encode(new Uint8Array(64).fill(sequence + 2));
  const n = Date.now() - 5000;
  return AttemptStatusSchema.parse({
    expectedSequence: before,
    validUntilSlot: "100",
    kind: "partial",
    legs: [
      { sourceIndex: sequence, amountIn: "100000000", minOut: "95000000" },
    ],
    mandate: active.address,
    snapshot: snapshot(n),
    progress: {
      stage: "finalized",
      signature,
      blockhash: key("execution-" + sequence),
      lastValidBlockHeight: "105",
      createdAt: n,
      submittedAt: n + 100,
      updatedAt: n + 1000,
      slot,
    },
    receipt: {
      signature,
      slot,
      mandate: active.address,
      kind: "partial",
      sequenceBefore: before,
      sequenceAfter: after,
      raisedBefore: String(BigInt(before) * 99500000n),
      raisedAfter: String(BigInt(after) * 99500000n),
      legs: [{ sourceIndex: sequence, debit: "100000000", credit: "99500000" }],
    },
  });
}
