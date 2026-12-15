import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import {
  AddressSchema,
  DEVNET_GENESIS_HASH,
  HashSchema,
  PositiveU64Schema as positive,
  U64Schema as u64,
  triple,
  ownerGrant,
  type LaunchBudget,
} from "@foliocash/contracts";
import {
  AnalystQuotaSchema,
  checkQuotaPeriod,
  REFERENCES,
  TOKEN_PRICE_ENDPOINT,
  requireFreshPrice,
} from "@foliocash/planner";
import { ensure } from "./files";
import { deploymentId } from "../../apps/worker/src/db";

const keys = [
  "rpc",
  "rent_and_fees",
  "analyst",
  "analyst_quota",
  "privy",
  "deployment_and_funds",
  "worker_settings",
  "worker_signers",
  "backup_settings",
  "rpc_and_privy_allowances",
  "hosting",
  "deployment_cost",
];
const yes = z.literal(true);
const time = z.int().positive();
const address = AddressSchema;
const hash = HashSchema;
const provider = z.strictObject({
  referenceMint: address,
  providerUpdatedAt: time,
  fetchedAt: time,
  endpoint: z.literal(TOKEN_PRICE_ENDPOINT),
});
const feeConfig = z.strictObject({
  address,
  feeAccount: address,
  contextSlot: positive,
  index: z.int().min(0).max(65535),
  createPoolFee: u64,
  tradeFeeRate: u64,
  protocolFeeRate: u64,
  fundFeeRate: u64,
  creatorFeeRate: u64,
  creatorFeeShareRate: u64,
});
const costs = z.strictObject({
  contextSlot: positive,
  baseFee: positive,
  mint: positive,
  ata: positive,
  mandate: positive,
  registry: positive,
  pool: positive,
  observation: positive,
  alt: positive,
  walletRent: positive,
  metadataRent: positive,
  lifecycleLamports: positive,
  grantLamports: positive,
  grantFeeAndRentLamports: positive,
});
const signals = [
  z
    .strictObject({
      at: z.iso.datetime(),
      genesisHash: z.literal(DEVNET_GENESIS_HASH),
      slot: positive,
      wsSlot: positive,
      transactionRead: yes,
      workerReads: z.strictObject({
        configSlot: positive,
        programAccountsSlot: positive,
        filteredRead: yes,
        programSubscription: yes,
        accountSubscription: yes,
      }),
    })
    .refine(
      (r) =>
        BigInt(r.slot) <= BigInt(r.workerReads.configSlot) &&
        BigInt(r.workerReads.configSlot) <=
          BigInt(r.workerReads.programAccountsSlot),
    ),
  z.strictObject({ costs, config: feeConfig }),
  z.strictObject({
    provider: z.literal("CoinGecko"),
    coverage: triple(provider),
  }),
  AnalystQuotaSchema,
  z.strictObject({
    origin: z.string().url(),
    email: yes,
    google: yes,
    solana: yes,
    embeddedSetting: z.enum(["off", "users-without-wallets"]),
  }),
  z.strictObject({
    registry: address,
    registryHash: hash,
    mappingVersion: hash,
    launchSignatureVerified: yes,
    funds: z.strictObject({
      contextSlot: positive,
      grantTreasury: address,
      relayer: address,
      sourceBalances: triple(positive),
      nativeLamports: positive,
      relayerLamports: positive,
      minimumRetainedPerWallet: positive,
      remainingClaimCapacityByBalance: positive,
      fullyFunded: yes,
    }),
  }),
  z.strictObject({
    privateService: yes,
    privateDatabaseFile: yes,
    deploymentId: hash,
    schemaAndLaunch: yes,
    attemptHistory: z.literal("unused"),
  }),
  z.strictObject({ keyMatch: yes }),
  z.strictObject({
    offVolume: z.boolean(),
    writeReadback: z.literal("not_checked"),
  }),
] as const;
const opening = z.tuple(signals);

type Binding = {
  origin: string;
  registry: string;
  mappingVersion: string;
  verifiedAt: string;
  feeConfig: unknown;
  budget: LaunchBudget;
  firstGrantSlot: string;
  reviewedAt: string;
};

export function checkPreflight(raw: unknown, live: boolean, binding?: Binding) {
  const { gates, checkedAt } = z
    .object({
      checkedAt: z.iso.datetime(),
      gates: z.array(
        z.object({
          gate: z.string(),
          status: z.enum(["passed", "blocked", "not_checked"]),
          evidence: z.unknown().optional(),
          action: z.string().optional(),
        }),
      ),
    })
    .parse(raw);
  ensure(
    isDeepStrictEqual(
      gates.map((r) => r.gate),
      keys,
    ),
    "INCOMPLETE_PREFLIGHT",
  );
  ensure(Date.parse(checkedAt) <= Date.now(), "FUTURE_PREFLIGHT");
  for (const [i, row] of gates.entries()) {
    if (i >= 9) ensure(row.status === "not_checked", "MANUAL_PREFLIGHT_CHECK");
    else if (live) ensure(row.status === "passed", "PREFLIGHT_BLOCKED");
    if (row.status === "passed") {
      if (row.gate === "analyst_quota")
        checkQuotaPeriod(
          AnalystQuotaSchema.parse(row.evidence),
          Date.parse(checkedAt),
        );
      else signals[i].parse(row.evidence);
    } else ensure(row.action, "MISSING_GATE_ACTION");
  }
  if (!live) return;
  const [rpc, pricing, analyst, quota, privy, launch, journal, , backup] =
    opening.parse(gates.slice(0, 9).map((g) => g.evidence));
  const at = Date.parse(checkedAt);
  const lag = BigInt(rpc.wsSlot) - BigInt(rpc.slot);
  ensure(
    lag >= -100n && lag <= 200n && Date.parse(rpc.at) <= at,
    "INCONSISTENT_RPC",
  );
  checkQuotaPeriod(quota, Date.now());
  for (const [i, r] of analyst.coverage.entries()) {
    ensure(
      r.referenceMint === REFERENCES[i].mint &&
        r.fetchedAt === analyst.coverage[0].fetchedAt &&
        r.fetchedAt >= Date.parse(rpc.at),
      "REFERENCE_COVERAGE",
    );
    requireFreshPrice(r.providerUpdatedAt, r.fetchedAt, at);
  }
  const c = pricing.costs;
  const base = BigInt(c.baseFee);
  ensure(
    BigInt(c.lifecycleLamports) ===
      BigInt(c.mandate) + 7n * BigInt(c.ata) + 5n * base &&
      ownerGrant(c.lifecycleLamports) === c.grantLamports &&
      BigInt(c.grantFeeAndRentLamports) === 4n * BigInt(c.ata) + base,
    "OPENING_COSTS",
  );
  ensure(backup.offVolume, "OFF_VOLUME_REQUIRED");
  if (!binding) return;
  const b = binding.budget,
    funds = launch.funds;
  const fee = feeConfig.parse(binding.feeConfig);
  ensure(
    Date.parse(binding.verifiedAt) <= Date.parse(rpc.at) &&
      at <= Date.parse(binding.reviewedAt) &&
      BigInt(funds.contextSlot) < BigInt(binding.firstGrantSlot),
    "OPENING_OBSERVATION_ORDER",
  );
  ensure(
    privy.origin === binding.origin &&
      journal.deploymentId === deploymentId(b) &&
      launch.registry === binding.registry &&
      launch.registryHash === b.registryHash &&
      launch.mappingVersion === binding.mappingVersion &&
      funds.grantTreasury === b.grantTreasury &&
      funds.relayer === b.relayer &&
      isDeepStrictEqual(
        { ...pricing.config, contextSlot: fee.contextSlot },
        fee,
      ),
    "OPENING_LAUNCH_BINDING",
  );
  const rent = BigInt(c.walletRent);
  ensure(
    BigInt(c.lifecycleLamports) <= BigInt(b.lifecycleLamports) &&
      BigInt(c.grantFeeAndRentLamports) <= BigInt(b.grantFeeAndRentLamports) &&
      2n * base <= BigInt(b.maxAttemptFeeLamports) &&
      funds.remainingClaimCapacityByBalance === b.claimLimit &&
      funds.minimumRetainedPerWallet === c.walletRent &&
      BigInt(funds.nativeLamports) >= BigInt(b.grantBudgetLamports) + rent &&
      BigInt(funds.relayerLamports) >= BigInt(b.relayerBudgetLamports) + rent &&
      funds.sourceBalances.every(
        (n, i) => BigInt(n) >= BigInt(b.sourceBudgets[i]),
      ),
    "OPENING_COVERAGE",
  );
}
