import { createHash } from "node:crypto";

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export const TOKEN_PRICE_ENDPOINT =
  "https://pro-api.coingecko.com/api/v3/simple/token_price/solana";
export const REFERENCES = [
  {
    symbol: "JUP",
    id: "jupiter-exchange-solana",
    mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    decimals: 6,
  },
  {
    symbol: "JTO",
    id: "jito-governance-token",
    mint: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL",
    decimals: 9,
  },
  {
    symbol: "BONK",
    id: "bonk",
    mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    decimals: 5,
  },
] as const;
export const PRICE_REFRESH_MS = 60_000;
export const MAX_REFERENCE_AGE_MS = 120_000;
export const MAX_SNAPSHOT_AGE_MS = 5_000;

/** Fixed text and codes prevent provider bodies or RPC credentials leaking through a route. */
export class PlannerError extends Error {
  constructor(
    public readonly code:
      | "REFERENCE_MISSING"
      | "REFERENCE_STALE"
      | "REFERENCE_INVALID"
      | "MAPPING_MISMATCH"
      | "RATE_LIMITED"
      | "PROVIDER_UNAVAILABLE"
      | "PROVIDER_CREDENTIALS"
      | "RESEARCH_UNAVAILABLE"
      | "MARKET_UNAVAILABLE"
      | "SNAPSHOT_STALE"
      | "SNAPSHOT_MISMATCH"
      | "POOL_INVALID"
      | "QUOTE_INVALID"
      | "DECIMAL_RANGE",
    message: string,
    public readonly retryAt?: number,
  ) {
    super(message);
    this.name = "PlannerError";
  }
}

export function requireFreshPrice(
  providerUpdatedAt: number,
  fetchedAt: number,
  now: number,
) {
  // The provider reports integer seconds. Keep local time in milliseconds.
  if (
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(fetchedAt) ||
    !Number.isSafeInteger(providerUpdatedAt) ||
    providerUpdatedAt <= 0 ||
    providerUpdatedAt > Math.floor(fetchedAt / 1000) ||
    fetchedAt > now ||
    now - providerUpdatedAt * 1000 > MAX_REFERENCE_AGE_MS
  ) {
    throw new PlannerError(
      "REFERENCE_STALE",
      "CoinGecko data is stale or has an invalid timestamp. Planning is paused.",
    );
  }
}
