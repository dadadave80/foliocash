/** Isolated synthetic observations for deterministic browser tests only. */
import {
  DEVNET_GENESIS_HASH,
  PortfolioSchema,
  type DevnetConfig,
  type Portfolio,
  type CreateMandateParams,
} from "@foliocash/contracts";
import {
  account,
  blockhash,
  create,
  key,
  mandate,
  owner,
  registry,
} from "../../../packages/sdk/tests/fixtures";
import { three, assets } from "../lib/format";

export { account, blockhash, key, mandate, owner, registry };
export const otherWallet = create.recipient;
export const params: CreateMandateParams = {
  ...create,
  recipient: create.owner,
};
export const config: DevnetConfig = {
  registry: registry(),
  planner: params.planner,
  genesisHash: DEVNET_GENESIS_HASH,
};
export function portfolio(now = Date.now()): Portfolio {
  const references = three((i) => ({
    id: "observation-" + String(i),
    mappingVersion: "local-test",
    sourceMint: config.registry.sources[i].mint,
    referenceMint: assets[i].referenceMint,
    priceUsdDecimal: "2.5",
    factorNum: "2",
    factorDen: "5",
    providerUpdatedAt: Math.floor(now / 1000) - 1,
    fetchedAt: now,
    endpoint: "https://pro-api.coingecko.com/api/v3/simple/token_price/solana",
  }));
  return PortfolioSchema.parse({
    owner: params.owner,
    config,
    contextSlot: "100",
    unixTimestamp: "1800000000",
    nativeLamports: "1000000000",
    balances: params.terms.caps,
    settlement: "42000000",
    health: {
      ready: true,
      reason: null,
      heartbeatAt: now,
      lastChainAt: now,
      lastReferenceAt: now,
      lastFillAt: null,
      grantService: "available",
    },
    references,
    suggestedFloors: params.terms.floors,
    benchmarkValues: ["500", "500", "500"],
    mandates: [],
    grant: null,
  });
}
