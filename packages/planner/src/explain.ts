import {
  MIN_UNATTENDED_RECEIPT,
  type CandidatePlan,
  type MandateTerms,
  type SourceIndex,
  type Triple,
  type PlanningResult,
  CandidatePlanSchema,
  MandateTermsSchema,
  PlanningResultSchema,
} from "@foliocash/contracts";
import { PlannerError, digest, MAX_SNAPSHOT_AGE_MS } from "./data/provenance";
import { quote } from "./quote";
import { scoreBasis, zeroes } from "./score";
import type { MarketSnapshot } from "./types";

export { MIN_UNATTENDED_RECEIPT };

export function chooseForExecution(
  result: PlanningResult,
): CandidatePlan | null {
  const r = PlanningResultSchema.parse(result);
  if (
    r.feasibility !== "feasible" ||
    !r.snapshot ||
    r.snapshot.referenceObservationIds.length !== 3
  )
    return null;
  const age = Date.now() - r.snapshot.fetchedAt;
  if (age < 0 || age > MAX_SNAPSHOT_AGE_MS) return null;
  const winner = r.candidates[0];
  return winner &&
    winner.feasibility === "feasible" &&
    BigInt(winner.quotedNet) >= MIN_UNATTENDED_RECEIPT
    ? winner
    : null;
}

/** Derive the fee, balance and exact score evidence used in the comparison.
 * Rendering a historical comparison does not authorize it for execution. */
export function explainCandidate(
  m: MarketSnapshot,
  candidate: CandidatePlan,
  terms?: MandateTerms,
) {
  const c = CandidatePlanSchema.parse(candidate);
  const t = MandateTermsSchema.parse(m.mandate?.terms ?? terms);
  const mismatch = (): never => {
    throw new PlannerError(
      "SNAPSHOT_MISMATCH",
      "Candidate differs from the requested snapshot or terms.",
    );
  };
  if (
    c.snapshotId !== m.snapshot.id ||
    c.feasibility !== "feasible" ||
    (terms && digest(MandateTermsSchema.parse(terms)) !== digest(t))
  )
    mismatch();
  const raised = BigInt(m.mandate?.accounting.raised ?? "0");
  const target = BigInt(t.target),
    caps = t.caps.map(
      (x, i) => BigInt(x) - BigInt(m.mandate?.accounting.spent[i] ?? "0"),
    );
  const balances = m.balances.map(BigInt),
    inputs = zeroes();
  let net = 0n;
  const fees = c.legs.map((l) => {
    const i: SourceIndex = l.sourceIndex;
    const q = quote(m.pools[i], l.amountIn);
    inputs[i] = BigInt(l.amountIn);
    if (
      raised + net >= target ||
      inputs[i] > caps[i] ||
      inputs[i] > balances[i] ||
      q.netOut !== l.minOut ||
      BigInt(q.netOut) * BigInt(t.floors[i].den) <
        inputs[i] * BigInt(t.floors[i].num)
    )
      mismatch();
    net += BigInt(q.netOut);
    return { sourceIndex: i, ...q };
  });
  const basis = scoreBasis(m.references),
    cost = basis.cost(inputs, net);
  if (
    c.id !==
      digest([m.snapshot.id, digest(t), c.requiredCash, inputs.join(",")]) ||
    String(net) !== c.quotedNet ||
    raised + net > target + BigInt(t.surplus) ||
    net < BigInt(c.requiredCash) ||
    basis.display(cost) !== c.benchmarkCostDecimal ||
    (c.kind === "complete" && raised + net < target) ||
    (c.kind === "complete" && BigInt(c.requiredCash) !== target - raised) ||
    (c.kind === "partial" &&
      (t.mode === "complete_only" || raised + net >= target))
  )
    mismatch();
  const remaining = target - raised - net;
  return {
    requiredCash: c.requiredCash,
    quotedNet: c.quotedNet,
    fees,
    benchmarkCostDecimal: c.benchmarkCostDecimal,
    exactCost: { num: String(cost), den: String(basis.denominator) },
    finalSurplus: String(remaining < 0n ? -remaining : 0n),
    remainingCash: String(remaining > 0n ? remaining : 0n),
    residualHoldings: balances.map((x, i) =>
      String(x - inputs[i]),
    ) as Triple<string>,
    remainingCaps: caps.map((x, i) => String(x - inputs[i])) as Triple<string>,
  };
}
