import type {
  MandateView,
  RegistryView,
  QuoteSnapshot,
  Triple,
  StoredReferenceObservation,
} from "@foliocash/contracts";

export type LaunchPrice = {
  referenceMint: string;
  priceUsdDecimal: string;
  rawPrice: string;
  providerUpdatedAt: number;
  fetchedAt: number;
  endpoint: string;
};
export type BenchmarkSource = {
  sourceMint: string;
  sourceDecimals: 6;
  referenceSymbol: string;
  referenceId: string;
  referenceDecimals: number;
  factorNum: string;
  factorDen: string;
  launch: LaunchPrice;
};
export type BenchmarkManifest = {
  version: 1;
  network: "devnet";
  referenceNetwork: "solana";
  scale: "1";
  mappingVersion: string;
  sources: Triple<BenchmarkSource>;
};
export type ReferenceSeries = Triple<StoredReferenceObservation>;

export type AccruedFees = { protocol: string; fund: string; creator: string };
export type PoolSnapshot = {
  sourceMint: string;
  settlementMint: string;
  pool: string;
  ammConfig: string;
  sourceTokenIndex: 0 | 1;
  sourceVault: string;
  settlementVault: string;
  observation: string;
  sourceBalance: string;
  settlementBalance: string;
  sourceAccrued: AccruedFees;
  settlementAccrued: AccruedFees;
  sourceReserve: string;
  settlementReserve: string;
  tradeFeeRate: string;
  protocolFeeRate: string;
  fundFeeRate: string;
  creatorFeeRate: string;
  creatorFeeShareRate: string;
  enableCreatorFee: boolean;
  feeOn: 0 | 1 | 2;
  openTime: string;
  status: number;
};
export type MarketSnapshot = {
  snapshot: QuoteSnapshot;
  registry: RegistryView;
  pools: Triple<PoolSnapshot>;
  references: ReferenceSeries;
  owner: string;
  balances: Triple<string>;
  mandate: MandateView | null;
  unixTimestamp: string;
};
export type SwapQuote = {
  amountIn: string;
  netOut: string;
  tradeFee: string;
  protocolFee: string;
  fundFee: string;
  creatorFee: string;
  creatorFeeSide: "source" | "settlement";
};
export type ResearchPanel = {
  referenceMint: string;
  network: "solana";
  poolsEndpoint: string;
  ohlcvEndpoint: string;
  fetchedAt: number;
  pools: Array<{
    pool: string;
    name: string;
    reserveUsd: string | null;
    volume24hUsd: string | null;
  }>;
  selectedPool: string;
  hourly: Array<{
    unixSeconds: number;
    open: string;
    high: string;
    low: string;
    close: string;
    volumeUsd: string;
  }>;
};
