import {
  SOURCE_INDICES,
  type CandidatePlan,
  type SourceIndex,
  type Triple,
} from "@foliocash/contracts";
import { zeroes, type Amounts } from "./score";

export type Label = NonNullable<CandidatePlan["baseline"]>;
export type Sellable = {
  cap: bigint;
  capacity: bigint;
  amountFor: (wanted: bigint) => bigint | null;
  output: (amount: bigint) => bigint;
};
export type Evaluate = (inputs: Amounts, label: Label, goal?: bigint) => void;
export function allocate(
  outputs: Amounts,
  legs: Triple<Sellable>,
): Amounts | null {
  const inputs = zeroes();
  for (const i of SOURCE_INDICES) {
    const input = legs[i].amountFor(outputs[i]);
    if (input === null) return null;
    inputs[i] = input;
  }
  return inputs;
}

function fill(
  goal: bigint,
  legs: Triple<Sellable>,
  order: readonly SourceIndex[],
  evaluate: Evaluate,
  label: Label,
) {
  const inputs = zeroes();
  let remaining = goal;
  for (const i of order) {
    if (remaining <= 0n) break;
    const l = legs[i],
      wanted = remaining < l.capacity ? remaining : l.capacity;
    const input = l.amountFor(wanted);
    if (input !== null && input > 0n) {
      inputs[i] = input;
      remaining -= l.output(input);
    }
  }
  if (remaining <= 0n) evaluate(inputs, label);
}

export function baselines(
  goal: bigint,
  legs: Triple<Sellable>,
  evaluate: Evaluate,
) {
  for (const i of SOURCE_INDICES) fill(goal, legs, [i], evaluate, "single");
  fill(goal, legs, SOURCE_INDICES, evaluate, "greedy");
  const weights = legs.map((l) => l.cap);
  const sum = weights.reduce((x, y) => x + y, 0n);
  if (!sum) return;
  const desired = weights.map((w) => (goal * w) / sum) as Amounts;
  // Assign the fractional remainder once, in a fixed order.
  const first = weights.findIndex((w) => w > 0n);
  desired[first] += goal - desired.reduce((x, y) => x + y, 0n);
  const inputs = allocate(desired, legs);
  if (inputs) evaluate(inputs, "proportional");
}

export function boundaries(
  goal: bigint,
  legs: Triple<Sellable>,
  evaluate: Evaluate,
) {
  // Fill to a cap or admissible floor edge before turning to another source,
  // including each ordered pair. A three-leg order can still stop after one.
  for (const i of SOURCE_INDICES)
    for (const j of SOURCE_INDICES) {
      if (i === j) continue;
      fill(goal, legs, [i, j, (3 - i - j) as SourceIndex], evaluate, "search");
    }
}
