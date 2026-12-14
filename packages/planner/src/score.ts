import { type ReferenceObservation, type Triple } from "@foliocash/contracts";
import { benchmarkRate } from "./data/reference";
import { displayDecimal, gcd } from "./data/decimal";

export type Amounts = Triple<bigint>;
export const zeroes = (): Amounts => [0n, 0n, 0n];

export function scoreBasis(references: Triple<ReferenceObservation>) {
  const rates = references.map(benchmarkRate);
  // All candidates share this denominator. An exact integer comparison works even
  // when the three launch reciprocals have non-terminating decimal expansions.
  const scale = rates.reduce((a, r) => (a / gcd(a, r.den)) * r.den, 1n);
  const weights = rates.map((r) => r.num * (scale / r.den));
  const den = scale * 1_000_000n;
  return {
    cost: (inputs: Amounts, net: bigint) =>
      inputs[0] * weights[0] +
      inputs[1] * weights[1] +
      inputs[2] * weights[2] -
      net * scale,
    display: (num: bigint) => displayDecimal({ num, den }),
    denominator: den,
  };
}
