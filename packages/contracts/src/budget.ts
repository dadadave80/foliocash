import { z } from "zod";
import {
  AddressSchema,
  DEVNET_GENESIS_HASH,
  HashSchema,
  PositiveU64Schema,
  U64Schema,
  triple,
  distinct,
} from "./domain";

export const STARTER_AMOUNTS = ["500000000", "500000000", "500000000"] as const;
export const CLAIM_LIMIT = 50n;
// One deployment's unattended execution ceiling is independent of fee changes.
export const MAX_EXECUTION_ATTEMPTS = 500n;
export const MAX_ATTEMPT_FEE_LAMPORTS = 10_000n;
export const MAX_RELAYER_BUDGET_LAMPORTS = 5_000_000n;
export const relayerLimits = {
  relayerBudgetLamports: PositiveU64Schema.pipe(
    z
      .string()
      .refine(
        (n) => BigInt(n) <= MAX_RELAYER_BUDGET_LAMPORTS,
        "Relayer budget exceeds 0.005 devnet SOL",
      ),
  ),
  maxAttemptFeeLamports: PositiveU64Schema.pipe(
    z
      .string()
      .refine(
        (n) => BigInt(n) <= MAX_ATTEMPT_FEE_LAMPORTS,
        "Execution fee cap exceeds 10,000 lamports",
      ),
  ),
};
export const OWNER_GRANT_CAP = 50_000_000n;
export function ownerGrant(lifecycleLamports: string) {
  const amount =
    (3n * BigInt(PositiveU64Schema.parse(lifecycleLamports)) + 1n) / 2n;
  if (amount > OWNER_GRANT_CAP)
    throw Error("Owner lifecycle exceeds the 0.05 SOL grant gate");
  return amount.toString();
}

export const LaunchBudgetSchema = z
  .strictObject({
    version: z.literal(1),
    genesisHash: z.literal(DEVNET_GENESIS_HASH),
    registryHash: HashSchema,
    planner: AddressSchema,
    relayer: AddressSchema,
    grantTreasury: AddressSchema,
    bootstrapAuthority: AddressSchema,
    mintAuthority: AddressSchema,
    liquidityAuthority: AddressSchema,
    upgradeAuthority: AddressSchema,
    claimLimit: PositiveU64Schema,
    sourceAmounts: triple(PositiveU64Schema),
    lifecycleLamports: PositiveU64Schema,
    grantLamports: PositiveU64Schema,
    grantFeeAndRentLamports: PositiveU64Schema,
    ...relayerLimits,
    grantBudgetLamports: PositiveU64Schema,
    sourceBudgets: triple(U64Schema),
  })
  .refine((b) => {
    try {
      return (
        distinct([
          b.planner,
          b.relayer,
          b.grantTreasury,
          b.bootstrapAuthority,
          b.mintAuthority,
          b.liquidityAuthority,
          b.upgradeAuthority,
        ]) &&
        BigInt(b.claimLimit) <= CLAIM_LIMIT &&
        ownerGrant(b.lifecycleLamports) === b.grantLamports &&
        BigInt(b.maxAttemptFeeLamports) <= BigInt(b.relayerBudgetLamports) &&
        BigInt(b.grantBudgetLamports) >=
          (BigInt(b.grantLamports) + BigInt(b.grantFeeAndRentLamports)) *
            BigInt(b.claimLimit) &&
        b.sourceAmounts.every(
          (n, i) =>
            n === STARTER_AMOUNTS[i] &&
            BigInt(b.sourceBudgets[i]) >= BigInt(n) * BigInt(b.claimLimit),
        )
      );
    } catch {
      return false;
    }
  }, "Unsafe authority separation or insufficient grant and relayer budgets");
export type LaunchBudget = z.infer<typeof LaunchBudgetSchema>;
