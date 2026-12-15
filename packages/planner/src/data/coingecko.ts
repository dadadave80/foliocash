import {
  AddressSchema,
  SOURCE_INDICES,
  SourceIndexSchema,
  type SourceIndex,
  type Triple,
} from "@foliocash/contracts";
import { parse } from "lossless-json";
import { z } from "zod";
import type { BenchmarkManifest, LaunchPrice, ResearchPanel } from "../types";
import { plainDecimal } from "./decimal";
import {
  PRICE_REFRESH_MS,
  REFERENCES,
  PlannerError,
  TOKEN_PRICE_ENDPOINT,
  requireFreshPrice,
} from "./provenance";
import { observePrices } from "./reference";
import { analystQuota, isSponsoredAccess, type AnalystQuota } from "./access";

const query = new URLSearchParams({
  contract_addresses: REFERENCES.map((r) => r.mint).join(","),
  vs_currencies: "usd",
  include_last_updated_at: "true",
  precision: "full",
});
const PRICE_URL = TOKEN_PRICE_ENDPOINT + "?" + query;
const USAGE_URL = "https://pro-api.coingecko.com/api/v3/key";
const POOLS_ROOT =
  "https://pro-api.coingecko.com/api/v3/onchain/networks/solana";
const RESEARCH_REFRESH_MS = 15 * 60_000;
const QUOTA_REFRESH_MS = 15 * 60_000;
const maxResponseBytes = 512 * 1024;

function parseJson(text: string): unknown {
  try {
    return parse(text, null, {
      parseNumber: (token) => token,
      onDuplicateKey() {
        throw Error("duplicate property");
      },
    });
  } catch {
    throw new PlannerError("REFERENCE_INVALID", "Invalid CoinGecko response.");
  }
}
function seconds(token: string): number {
  if (!/^[1-9]\d{0,11}$/.test(token))
    throw new PlannerError("REFERENCE_INVALID", "Missing provider timestamp.");
  return Number(token);
}

/** Aggregate prices are read straight from response text, never response.json(). */
export function parsePrices(
  text: string,
  fetchedAt = Date.now(),
): Triple<LaunchPrice> {
  const raw = z.record(z.string(), z.unknown()).safeParse(parseJson(text));
  if (!raw.success)
    throw new PlannerError(
      "REFERENCE_INVALID",
      "Unexpected CoinGecko response.",
    );
  return REFERENCES.map(({ mint }) => {
    const price = z
      .object({ usd: z.string(), last_updated_at: z.string() })
      .safeParse(raw.data[mint]);
    if (!price.success)
      throw new PlannerError(
        "REFERENCE_MISSING",
        "CoinGecko omitted a required price or timestamp.",
      );
    const rawPrice = price.data.usd,
      priceUsdDecimal = plainDecimal(rawPrice);
    if (!/[1-9]/.test(priceUsdDecimal))
      throw new PlannerError(
        "REFERENCE_INVALID",
        "CoinGecko returned a zero price.",
      );
    const providerUpdatedAt = seconds(price.data.last_updated_at);
    requireFreshPrice(providerUpdatedAt, fetchedAt, fetchedAt);
    return {
      referenceMint: mint,
      priceUsdDecimal,
      rawPrice,
      providerUpdatedAt,
      fetchedAt,
      endpoint: TOKEN_PRICE_ENDPOINT,
    };
  }) as Triple<LaunchPrice>;
}

const tokenRelation = z.object({ data: z.object({ id: z.string() }) });
const poolsResponse = z.object({
  data: z
    .array(
      z.object({
        attributes: z.object({
          address: AddressSchema,
          name: z.string().min(1).max(200),
          reserve_in_usd: z.string().nullish(),
          volume_usd: z.object({ h24: z.string().nullish() }).nullish(),
        }),
        relationships: z.object({
          base_token: tokenRelation,
          quote_token: tokenRelation,
        }),
      }),
    )
    .min(1),
});
const candleResponse = z.object({
  data: z.object({
    attributes: z.object({
      ohlcv_list: z
        .array(
          z.tuple([
            z.string(),
            z.string(),
            z.string(),
            z.string(),
            z.string(),
            z.string(),
          ]),
        )
        .max(24),
    }),
  }),
});

export interface CoinGeckoOptions {
  fetch?: (url: string, options: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  now?: () => number;
  accessSource?: string;
}

async function readBounded(response: Response) {
  const reader = response.body?.getReader();
  if (!reader)
    throw new PlannerError("REFERENCE_INVALID", "Empty CoinGecko response.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "",
    size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return body + decoder.decode();
    size += value.byteLength;
    if (size > maxResponseBytes) {
      await reader.cancel();
      throw new PlannerError(
        "REFERENCE_INVALID",
        "Oversized CoinGecko response.",
      );
    }
    body += decoder.decode(value, { stream: true });
  }
}

/** One server-side instance per worker. Cached price batches preserve source timestamps. */
export class CoinGeckoClient {
  readonly #key: string;
  readonly #fetch: NonNullable<CoinGeckoOptions["fetch"]>;
  readonly #now: () => number;
  readonly #timeout: number;
  readonly #accessSource: string | undefined;
  #usage?: { checkedAt: number; remaining: bigint };
  #usageRequest?: Promise<AnalystQuota>;
  #priceCache?: Triple<LaunchPrice>;
  #inFlight?: Promise<Triple<LaunchPrice>>;
  readonly #panels = new Map<SourceIndex, ResearchPanel>();
  readonly #panelRequests = new Map<SourceIndex, Promise<ResearchPanel>>();
  #quotaRetry = 0;
  readonly #backoff = new Map<string, { count: number; until: number }>();

  static fromEnvironment(env: Record<string, string | undefined>) {
    return new CoinGeckoClient(env.COINGECKO_PRO_API_KEY ?? "", {
      accessSource: env.COINGECKO_ACCESS_SOURCE,
    });
  }

  constructor(apiKey: string, options: CoinGeckoOptions = {}) {
    if (typeof apiKey !== "string" || !apiKey.trim() || /\s/.test(apiKey))
      throw new PlannerError(
        "PROVIDER_CREDENTIALS",
        "Set COINGECKO_PRO_API_KEY in the server environment.",
      );
    this.#key = apiKey;
    this.#accessSource = options.accessSource;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#timeout = options.timeoutMs ?? 6000;
    if (
      !Number.isInteger(this.#timeout) ||
      this.#timeout < 1 ||
      this.#timeout > 30_000
    )
      throw new RangeError(
        "CoinGecko timeout must be between 1 and 30000 milliseconds.",
      );
  }

  /** Read the provider's current allowance without returning private account fields. */
  async usage(): Promise<AnalystQuota> {
    isSponsoredAccess(this.#accessSource, this.#now());
    if (!this.#usageRequest) {
      this.#usage = undefined;
      this.#usageRequest = this.#read(USAGE_URL, "usage")
        .then((body) => {
          const checkedAt = this.#now();
          let record: AnalystQuota;
          try {
            record = analystQuota(
              parseJson(body),
              this.#accessSource,
              checkedAt,
            );
          } catch (error) {
            this.#quotaRetry = Math.max(
              this.#quotaRetry,
              checkedAt + PRICE_REFRESH_MS,
            );
            throw error;
          }
          this.#usage = {
            checkedAt,
            remaining: BigInt(record.current_remaining_monthly_calls),
          };
          return record;
        })
        .finally(() => {
          this.#usageRequest = undefined;
        });
    }
    const record = await this.#usageRequest;
    isSponsoredAccess(this.#accessSource, this.#now());
    return structuredClone(record);
  }

  /** Even a positive allowance may have been spent during the readiness check. */
  requireCredit(): void {
    this.#checkedCredit();
  }

  #checkedCredit() {
    isSponsoredAccess(this.#accessSource, this.#now());
    if (!this.#usage || this.#usage.remaining < 1n)
      throw new PlannerError(
        "RATE_LIMITED",
        "No remaining CoinGecko credits in the checked allowance.",
      );
    return this.#usage;
  }

  // Recheck the allowance on first access and at least
  // every 15 minutes of use. Debit before fetch, including failures. Other
  // clients can also consume this account's quota between observations.
  async #reserveCredit(now: number) {
    if (
      !this.#usage ||
      now < this.#usage.checkedAt ||
      now - this.#usage.checkedAt >= QUOTA_REFRESH_MS
    )
      await this.usage();
    this.#checkedCredit().remaining--;
  }

  async #read(url: string, group: string) {
    const now = this.#now(),
      failure = this.#backoff.get(group);
    if (this.#quotaRetry > now)
      throw new PlannerError(
        "RATE_LIMITED",
        "CoinGecko quota temporarily unavailable.",
        this.#quotaRetry,
      );
    if (failure && failure.until > now)
      throw new PlannerError(
        "PROVIDER_UNAVAILABLE",
        "CoinGecko request in backoff.",
        failure.until,
      );
    if (url !== USAGE_URL) await this.#reserveCredit(now);
    try {
      const response = await this.#fetch(url, {
        headers: { "x-cg-pro-api-key": this.#key, accept: "application/json" },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(this.#timeout),
      });
      if (response.status === 429) {
        const retry = response.headers.get("retry-after")?.trim() ?? "";
        const received = this.#now();
        const when = /^\d{1,7}$/.test(retry)
          ? received + Number(retry) * 1000
          : Date.parse(retry);
        this.#quotaRetry = Math.max(
          this.#quotaRetry,
          Number.isFinite(when)
            ? Math.max(when, received + 1_000)
            : received + PRICE_REFRESH_MS,
        );
        throw new PlannerError(
          "RATE_LIMITED",
          "CoinGecko rate limit reached.",
          this.#quotaRetry,
        );
      }
      if (response.status === 401 || response.status === 403)
        throw new PlannerError(
          "PROVIDER_CREDENTIALS",
          "Check the CoinGecko Analyst account and endpoint access.",
        );
      if (!response.ok) throw Error();
      const body = await readBounded(response);
      isSponsoredAccess(this.#accessSource, this.#now());
      this.#backoff.delete(group);
      return body;
    } catch (error) {
      if (error instanceof PlannerError && error.code === "RATE_LIMITED")
        throw error;
      const count = Math.min((failure?.count ?? 0) + 1, 7);
      const until = this.#now() + Math.min(60_000, 1000 * 2 ** (count - 1));
      this.#backoff.set(group, { count, until });
      if (error instanceof PlannerError) throw error;
      throw new PlannerError(
        "PROVIDER_UNAVAILABLE",
        "CoinGecko request failed or timed out.",
        until,
      );
    }
  }

  async prices(): Promise<Triple<LaunchPrice>> {
    const now = this.#now(),
      cached = this.#priceCache;
    isSponsoredAccess(this.#accessSource, now);
    if (
      cached &&
      now >= cached[0].fetchedAt &&
      now - cached[0].fetchedAt < PRICE_REFRESH_MS
    ) {
      for (const row of cached)
        requireFreshPrice(row.providerUpdatedAt, row.fetchedAt, now);
      return structuredClone(cached);
    }
    if (!this.#inFlight) {
      this.#inFlight = this.#read(PRICE_URL, "prices")
        .then((text) => {
          const prices = parsePrices(text, this.#now());
          this.#priceCache = prices;
          return prices;
        })
        .finally(() => {
          this.#inFlight = undefined;
        });
    }
    return structuredClone(await this.#inFlight);
  }

  async observations(manifest: BenchmarkManifest) {
    return observePrices(manifest, await this.prices(), this.#now());
  }

  async research(index: SourceIndex): Promise<ResearchPanel> {
    SourceIndexSchema.parse(index);
    const cached = this.#panels.get(index),
      now = this.#now();
    isSponsoredAccess(this.#accessSource, now);
    if (
      cached &&
      now >= cached.fetchedAt &&
      now - cached.fetchedAt < RESEARCH_REFRESH_MS
    )
      return structuredClone(cached);
    let pending = this.#panelRequests.get(index);
    if (!pending) {
      pending = this.#research(index)
        .then((panel) => {
          this.#panels.set(index, panel);
          return panel;
        })
        .finally(() => this.#panelRequests.delete(index));
      this.#panelRequests.set(index, pending);
    }
    return structuredClone(await pending);
  }

  async #research(index: SourceIndex): Promise<ResearchPanel> {
    const referenceMint = REFERENCES[index].mint;
    const poolsEndpoint = POOLS_ROOT + "/tokens/" + referenceMint + "/pools";
    const group = "research:" + index;
    try {
      const raw = poolsResponse.parse(
        parseJson(await this.#read(poolsEndpoint, group)),
      );
      const pools = raw.data
        .slice(0, 3)
        .map(({ attributes: a, relationships: r }) => {
          if (
            ![r.base_token.data.id, r.quote_token.data.id].includes(
              "solana_" + referenceMint,
            )
          )
            throw Error();
          return {
            pool: a.address,
            name: a.name,
            reserveUsd:
              a.reserve_in_usd == null ? null : plainDecimal(a.reserve_in_usd),
            volume24hUsd:
              a.volume_usd?.h24 == null ? null : plainDecimal(a.volume_usd.h24),
          };
        });
      const selectedPool = pools[0].pool;
      const ohlcvEndpoint =
        POOLS_ROOT + "/pools/" + selectedPool + "/ohlcv/hour";
      const url =
        ohlcvEndpoint +
        "?aggregate=1&limit=24&currency=usd&token=" +
        referenceMint;
      const candles = candleResponse.parse(
        parseJson(await this.#read(url, group)),
      );
      const hourly = candles.data.attributes.ohlcv_list.map(
        ([t, o, h, l, c, v]) => ({
          unixSeconds: seconds(t),
          open: plainDecimal(o),
          high: plainDecimal(h),
          low: plainDecimal(l),
          close: plainDecimal(c),
          volumeUsd: plainDecimal(v),
        }),
      );
      return {
        network: "solana",
        referenceMint,
        poolsEndpoint,
        ohlcvEndpoint,
        fetchedAt: this.#now(),
        pools,
        selectedPool,
        hourly,
      };
    } catch (e) {
      if (
        e instanceof PlannerError &&
        [
          "PROVIDER_CREDENTIALS",
          "PROVIDER_UNAVAILABLE",
          "RATE_LIMITED",
        ].includes(e.code)
      )
        throw e;
      throw new PlannerError(
        "RESEARCH_UNAVAILABLE",
        "Production pool research is unavailable.",
      );
    }
  }
}

export async function checkCoverage(client: CoinGeckoClient) {
  const prices = await client.prices();
  return SOURCE_INDICES.map((i) => ({
    symbol: REFERENCES[i].symbol,
    ...prices[i],
  }));
}
