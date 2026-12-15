import { MAX_ATTEMPT_FEE_LAMPORTS, U64_MAX } from "@foliocash/contracts";
import { check } from "./common";

const positiveLamports = (value: bigint) =>
  typeof value === "bigint" && value > 0n && value <= U64_MAX;

export function demoBudget(
  nonzeroCaps: number,
  staleProbe: boolean,
  costs: {
    networkFee: bigint;
    recordRent: bigint;
    ataRent: bigint;
    walletRent: bigint;
  },
) {
  check(
    Number.isInteger(nonzeroCaps) && nonzeroCaps >= 1 && nonzeroCaps <= 3,
    "The Patient demo needs one to three nonzero source caps.",
  );
  check(typeof staleProbe === "boolean", "Invalid demo replay option.");
  const { networkFee, recordRent, ataRent, walletRent } = costs;
  check(
    [networkFee, recordRent, ataRent, walletRent].every(positiveLamports),
    "The demo needs valid positive fee and rent quotes.",
  );
  check(
    2n * networkFee <= MAX_ATTEMPT_FEE_LAMPORTS,
    "The quoted signature fee exceeds the demo execution fee limit.",
  );

  const creation =
    recordRent + (1n + BigInt(nonzeroCaps)) * ataRent + networkFee;
  // A donated or pre-created vault can need recovery even with a zero cap.
  // Reserve every destination deposit without relying on a closure refund.
  const owner = creation + networkFee + 3n * (ataRent + networkFee);
  const payer = MAX_ATTEMPT_FEE_LAMPORTS * (staleProbe ? 2n : 1n);
  const allowance = {
    owner,
    payer,
    total: owner + payer,
    ownerBalance: owner + walletRent,
    payerBalance: payer + walletRent,
  };
  check(
    Object.values(allowance).every(positiveLamports),
    "The demo costs exceed the supported lamport range.",
  );
  return allowance;
}

export function requireDemoBudget(
  allowance: ReturnType<typeof demoBudget>,
  remaining: bigint,
  ownerAvailable: bigint,
  payerAvailable: bigint,
): void {
  check(
    positiveLamports(remaining) && remaining >= allowance.total,
    "The full demo exceeds the remaining --budget-lamports limit.",
  );
  check(
    positiveLamports(ownerAvailable) &&
      ownerAvailable >= allowance.ownerBalance,
    "The owner needs more unreserved SOL for creation, cancellation, recovery and wallet rent.",
  );
  check(
    positiveLamports(payerAvailable) &&
      payerAvailable >= allowance.payerBalance,
    "The fee payer needs more unreserved SOL for demo fees and wallet rent.",
  );
}
