import { z } from "zod";
import { PublicKey } from "@solana/web3.js";
import { manifestHash } from "@foliocash/service-auth";
import {
  AddressSchema,
  HashSchema,
  PositiveU64Schema,
  U64Schema,
  CLAIM_LIMIT,
  relayerLimits,
  STARTER_AMOUNTS,
  DEVNET_GENESIS_HASH,
  CPMM_AUTHORITY,
  CPMM_PROGRAM,
  TOKEN_PROGRAM,
  ATA_PROGRAM,
  RegistryPayloadSchema,
  registryPayloadHash,
  distinct,
  registryRoles,
  type RegistryView,
  type Triple,
  LaunchBudgetSchema,
  SourceIndexSchema,
} from "@foliocash/contracts";
import { registryPda, verifyRegistry } from "@foliocash/sdk";
import { deriveMint } from "./mints";
import { poolBinding } from "./pools";
import { feeConfig, RESERVES, type resources } from "./funding";

const signer = AddressSchema.refine((k) => {
  try {
    return PublicKey.isOnCurve(k);
  } catch {
    return false;
  }
}, "Expected a signer address");
export const InputSchema = z
  .strictObject({
    genesisHash: z.literal(DEVNET_GENESIS_HASH),
    programAddress: AddressSchema,
    programSha256: HashSchema,
    upgradeAuthority: signer,
    bootstrapAuthority: signer,
    mintAuthority: signer,
    liquidityAuthority: signer,
    grantTreasury: signer,
    relayer: signer,
    planner: signer,
    testReserveOwner: signer,
    claimLimit: PositiveU64Schema,
    testReservePerSource: PositiveU64Schema,
    ...relayerLimits,
    ammConfigIndex: z.int().min(0).max(65535),
  })
  .refine((x) => {
    try {
      return (
        BigInt(x.claimLimit) <= CLAIM_LIMIT &&
        BigInt(x.relayerBudgetLamports) >= BigInt(x.maxAttemptFeeLamports) &&
        distinct([x.programAddress, ...authorities(x)])
      );
    } catch {
      return false;
    }
  }, "Invalid or overlapping launch roles");
export type LaunchInput = z.infer<typeof InputSchema>;

// Funding hashes the strict schema output. Parsing here also canonicalizes the
// key order when the public input was saved by another JSON writer.
export const launchInputSha256 = (input: LaunchInput) =>
  manifestHash(InputSchema.parse(input));

export function reviewedLaunchInput(input: LaunchInput, sha256: string) {
  const parsed = InputSchema.parse(input);
  if (manifestHash(parsed) !== HashSchema.parse(sha256))
    throw Error("Bootstrap input differs from the reviewed funding intent");
  return parsed;
}

function authorities(x: {
  upgradeAuthority: string;
  bootstrapAuthority: string;
  mintAuthority: string;
  liquidityAuthority: string;
  grantTreasury: string;
  relayer: string;
  planner: string;
  testReserveOwner: string;
}) {
  return [
    x.upgradeAuthority,
    x.bootstrapAuthority,
    x.mintAuthority,
    x.liquidityAuthority,
    x.grantTreasury,
    x.relayer,
    x.planner,
    x.testReserveOwner,
  ];
}
export function allocations(
  x: Pick<LaunchInput, "claimLimit" | "testReservePerSource">,
) {
  const n = BigInt(PositiveU64Schema.parse(x.claimLimit));
  if (n > CLAIM_LIMIT) throw Error("Claim limit above 50");
  const test = BigInt(PositiveU64Schema.parse(x.testReservePerSource));
  const sources = RESERVES.map((reserve, i) => {
    const grants = BigInt(STARTER_AMOUNTS[i]) * n;
    return {
      reserve,
      grants: String(grants),
      testReserve: String(test),
      supply: U64Schema.parse(String(BigInt(reserve) + test + grants)),
    };
  });
  return {
    sources,
    settlement: {
      supply: String(RESERVES.reduce((s, r) => s + BigInt(r), 0n)),
    },
  };
}
export async function identities(input: LaunchInput) {
  const x = InputSchema.parse(input),
    mintAuthority = new PublicKey(x.mintAuthority);
  const assets = await Promise.all(
    [0, 1, 2, 3].map((i) => deriveMint(x.programAddress, mintAuthority, i)),
  );
  const config = new PublicKey(feeConfig(x.ammConfigIndex));
  const markets = assets
    .slice(0, 3)
    .map((a) => poolBinding(a.mint, assets[3].mint, config));
  const payload = RegistryPayloadSchema.parse({
    version: 1,
    network: "devnet",
    tokenProgram: TOKEN_PROGRAM,
    associatedTokenProgram: ATA_PROGRAM,
    cpmmProgram: CPMM_PROGRAM,
    cpmmAuthority: CPMM_AUTHORITY,
    settlementMint: assets[3].mint.toBase58(),
    settlementDecimals: 6,
    sources: markets.map((m) => m.entry),
  });
  const registry: RegistryView = verifyRegistry({
    ...payload,
    programAddress: x.programAddress,
    ...registryPda(x.programAddress),
    registryHash: registryPayloadHash(payload),
  });
  if (
    !distinct([
      ...registryRoles(registry),
      registry.address,
      registry.programAddress,
      ...authorities(x),
    ])
  )
    throw Error("Launch authority alias");
  return { assets, markets, registry, allocation: allocations(x) };
}
export function budgetFor(
  input: LaunchInput,
  registry: RegistryView,
  costs: Awaited<ReturnType<typeof resources>>,
) {
  const {
    planner,
    relayer,
    grantTreasury,
    bootstrapAuthority,
    mintAuthority,
    liquidityAuthority,
    upgradeAuthority,
    claimLimit,
    relayerBudgetLamports,
    maxAttemptFeeLamports,
  } = input;
  const { lifecycleLamports, grantLamports, grantFeeAndRentLamports } = costs;
  // Reserve rents are outside both spending limits. Check transfer overflow
  // before any setup transaction can be signed.
  const reserve = BigInt(PositiveU64Schema.parse(costs.walletRent));
  U64Schema.parse(String(BigInt(relayerBudgetLamports) + reserve));
  const grants =
    (BigInt(grantLamports) + BigInt(grantFeeAndRentLamports)) *
    BigInt(claimLimit);
  U64Schema.parse(String(grants + reserve));
  if (BigInt(maxAttemptFeeLamports) < BigInt(costs.baseFee) * 2n)
    throw Error("Relayer limit below two-signature fee");
  return LaunchBudgetSchema.parse({
    version: 1,
    genesisHash: DEVNET_GENESIS_HASH,
    registryHash: registry.registryHash,
    planner,
    relayer,
    grantTreasury,
    bootstrapAuthority,
    mintAuthority,
    liquidityAuthority,
    upgradeAuthority,
    claimLimit,
    sourceAmounts: STARTER_AMOUNTS,
    lifecycleLamports,
    grantLamports,
    grantFeeAndRentLamports,
    relayerBudgetLamports,
    maxAttemptFeeLamports,
    grantBudgetLamports: String(grants),
    sourceBudgets: STARTER_AMOUNTS.map((a) =>
      String(BigInt(a) * BigInt(claimLimit)),
    ),
  });
}

export function checkOperatorPins(
  x: LaunchInput,
  env: Record<string, string | undefined>,
) {
  if (
    x.genesisHash !== DEVNET_GENESIS_HASH ||
    env.FOLIOCASH_BOOTSTRAP_AUTHORITY !== x.bootstrapAuthority ||
    env.FOLIOCASH_PROGRAM_ID !== x.programAddress ||
    env.FOLIOCASH_TEST_RESERVE_OWNER !== x.testReserveOwner ||
    env.FOLIOCASH_UPGRADE_AUTHORITY !== x.upgradeAuthority
  )
    throw Error("Operator identities mismatch");
}
