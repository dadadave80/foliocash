import { test, expect } from "bun:test";
import {
  benchmarkValue,
  checkReferences,
  CoinGeckoClient,
  createBenchmarks,
  observePrices,
  parseBenchmarks,
  parsePrices,
  PlannerError,
  REFERENCES,
  suggestedFloor,
  TOKEN_PRICE_ENDPOINT,
} from "../src";
import {
  NOW,
  rawResponse,
  series,
  sources,
  registry,
  allowance,
} from "./references";

const synthetic = await Bun.file(
  import.meta.dir + "/../../../test-vectors/data/reference.synthetic.json",
).text();
const text = synthetic.slice(
  synthetic.indexOf("{", synthetic.indexOf('"raw"')),
  synthetic.lastIndexOf("}"),
);
const priceBatch = parsePrices(text, NOW);
const mapping = createBenchmarks(sources, priceBatch, NOW);
test("preserves numeric lexemes, tiny prices, reference identities and whole-token scale", () => {
  expect(priceBatch[0].priceUsdDecimal).toBe("1.2345678901234567890123000");
  expect(priceBatch[2].priceUsdDecimal).toBe("0.000009000050003");
  expect(priceBatch[2].rawPrice).toBe("9.000050003e-6");
  expect(priceBatch[2].fetchedAt).toBe(NOW);
  expect(priceBatch[2].providerUpdatedAt).toBe(1700000002);
  expect(mapping.sources.map((s) => s.referenceDecimals)).toEqual([6, 9, 5]);
  expect(mapping.sources[0].factorNum.length).toBeGreaterThan(19);
  expect(mapping.sources[1].factorNum).toBe("2");
  expect(mapping.sources[1].factorDen).toBe("5");
  const observations = observePrices(mapping, priceBatch, NOW);
  for (const [i, obs] of observations.entries()) {
    expect(obs.sourceMint).toBe(sources[i]);
    expect(obs.referenceMint).toBe(REFERENCES[i].mint);
    expect(benchmarkValue("500000000", obs)).toBe("500");
    expect(benchmarkValue("18446744073709551615", obs)).toBe(
      "18446744073709.551615",
    );
    expect(suggestedFloor(obs)).toEqual({ num: "19", den: "20" });
  }
  expect(checkReferences(observations, sources, NOW)).toEqual(observations);
});
test("fixed launch factors survive price changes and reject rewritten provenance", () => {
  const now = NOW + 1_000_000;
  const current = parsePrices(rawResponse(["1", "5", "0.000002"], now), now);
  const reread = parseBenchmarks(JSON.parse(JSON.stringify(mapping)), sources);
  const obs = observePrices(reread, current, now);
  expect(benchmarkValue("1000000", obs[1])).toBe("2");
  expect(suggestedFloor(obs[1])).toEqual({ num: "19", den: "10" });
  expect(obs[1].factorNum).toBe(mapping.sources[1].factorNum);
  expect(() => createBenchmarks(sources, priceBatch, now)).toThrow(
    PlannerError,
  );
  expect(() => parseBenchmarks(reread, sources.slice().reverse())).toThrow(
    PlannerError,
  );
  expect(() =>
    createBenchmarks([sources[0], sources[0], sources[2]], priceBatch, NOW),
  ).toThrow(PlannerError);
  expect(() =>
    createBenchmarks(
      [sources[0], REFERENCES[0].mint, sources[2]],
      priceBatch,
      NOW,
    ),
  ).toThrow(PlannerError);
  for (const patch of [
    { factorDen: "3" },
    { referenceSymbol: "Wrong" },
    { referenceDecimals: 18 },
    { sourceMint: sources[2] },
    { launch: { ...reread.sources[0].launch, rawPrice: "0.00005" } },
  ]) {
    const m = structuredClone(reread);
    Object.assign(m.sources[0], patch);
    expect(() => parseBenchmarks(m)).toThrow(PlannerError);
  }
  const changed = structuredClone(obs);
  changed[1].priceUsdDecimal = "7";
  expect(() => checkReferences(changed, sources, now)).toThrow(PlannerError);
});
test("freshness cutoff is checked separately at launch, lookup and use", () => {
  const prices = parsePrices(rawResponse(), NOW + 120_000);
  expect(prices[0].providerUpdatedAt).toBe(NOW / 1000);
  expect(() => parsePrices(rawResponse(), NOW + 120_001)).toThrow(PlannerError);
  expect(() => parsePrices(rawResponse(), NOW - 1000)).toThrow(PlannerError);
  expect(() => checkReferences(series(), sources, NOW + 120_001)).toThrow(
    PlannerError,
  );
  expect(() => checkReferences(series(), sources, NOW - 1)).toThrow(
    PlannerError,
  );
  const wrong = series();
  wrong[2] = series(undefined, undefined, NOW + 1)[2];
  expect(() => checkReferences(wrong, sources, NOW + 2)).toThrow(PlannerError);
});
test("unknown, malformed, conflicting duplicate, zero and absent fields are unavailable", () => {
  for (const body of [
    "{}",
    "null",
    "{bad json",
    rawResponse(["1", "2"]),
    rawResponse(["-5", "2", "3"]),
    rawResponse(["0", "2", "3"]),
    rawResponse(["0.0e4", "2", "3"]),
    rawResponse(["null", "2", "3"]),
    rawResponse(["1e250", "2", "3"]),
    rawResponse().replace("last_updated_at", "other"),
    rawResponse().replace('"usd":1', '"usd":1,"usd":2'),
    rawResponse().replace(REFERENCES[0].mint, REFERENCES[0].mint.toLowerCase()),
  ])
    expect(() => parsePrices(body, NOW)).toThrow(PlannerError);
});
test("one batched request per refresh, concurrent callers, no cache mutation or stale fallback", async () => {
  let now = NOW,
    calls = 0;
  const cg = new CoinGeckoClient("fake-key", {
    now: () => now,
    fetch: async (url, options) => {
      if (url === "https://pro-api.coingecko.com/api/v3/key")
        return allowance();
      calls++;
      const u = new URL(url);
      expect(u.origin + u.pathname).toBe(TOKEN_PRICE_ENDPOINT);
      expect(u.searchParams.get("contract_addresses")).toBe(
        REFERENCES.map((r) => r.mint).join(","),
      );
      expect(u.searchParams.get("precision")).toBe("full");
      expect(u.searchParams.get("include_last_updated_at")).toBe("true");
      expect(u.searchParams.get("vs_currencies")).toBe("usd");
      expect(url.includes("fake-key")).toBe(false);
      expect(new Headers(options.headers).get("x-cg-pro-api-key")).toBe(
        "fake-key",
      );
      expect(options.redirect).toBe("error");
      return calls === 1
        ? new Response(text)
        : new Response("unavailable", { status: 503 });
    },
  });
  const [a, b] = await Promise.all([cg.prices(), cg.prices()]);
  expect(a).toEqual(b);
  a[0].priceUsdDecimal = "0";
  expect((await cg.prices())[0].priceUsdDecimal).toBe(
    priceBatch[0].priceUsdDecimal,
  );
  expect(calls).toBe(1);
  now += 60_000;
  await expect(cg.prices()).rejects.toThrow(PlannerError);
  await expect(cg.prices()).rejects.toThrow(PlannerError);
  expect(calls).toBe(2);
  expect(JSON.stringify(cg)).not.toContain("fake-key");
});
test("cache never stretches provider age and rate limits defer new reads", async () => {
  let now = NOW,
    calls = 0;
  const cg = new CoinGeckoClient("fake-key", {
    now: () => now,
    fetch: async (url) => {
      if (url === "https://pro-api.coingecko.com/api/v3/key")
        return allowance();
      calls++;
      if (calls === 1)
        return new Response(rawResponse(undefined, NOW - 110_000));
      if (calls === 2)
        return new Response("fake-key", {
          status: 429,
          headers: { "Retry-After": "61" },
        });
      return new Response(rawResponse(undefined, now));
    },
  });
  await cg.prices();
  now += 11_000;
  await expect(cg.prices()).rejects.toThrow(/stale/);
  now += 49_000;
  await expect(cg.prices()).rejects.toThrow(/rate limit/);
  now += 60_000;
  await expect(cg.prices()).rejects.toThrow(/quota/);
  expect(calls).toBe(2);
  now += 1000;
  expect((await cg.prices())[0].fetchedAt).toBe(now);
  expect(calls).toBe(3);
});
test("network, auth and oversized responses fail with sanitized errors", async () => {
  expect(() => new CoinGeckoClient("")).toThrow(/COINGECKO_PRO_API_KEY/);
  for (const mode of [401, 403, 500, "throw", "oversize"]) {
    const client = new CoinGeckoClient("fake-key", {
      fetch: async (url) => {
        if (url === "https://pro-api.coingecko.com/api/v3/key")
          return allowance();
        if (mode === "throw") throw Error("secret fake-key");
        if (mode === "oversize")
          return new Response("fake-key".repeat(100_000));
        return new Response("secret fake-key", { status: mode as number });
      },
    });
    const e = await client.prices().catch((err) => err);
    expect(e).toBeInstanceOf(PlannerError);
    expect(String(e)).not.toContain("fake-key");
  }
});
test("separate production pool and hourly endpoint use the exact reference without changing prices", async () => {
  const calls: string[] = [];
  const cg = new CoinGeckoClient("fake-key", {
    now: () => NOW,
    fetch: async (url) => {
      if (url === "https://pro-api.coingecko.com/api/v3/key")
        return allowance();
      calls.push(url);
      if (url.startsWith(TOKEN_PRICE_ENDPOINT)) return new Response(text);
      if (url.includes("/ohlcv/hour"))
        return new Response(
          '{"data":{"attributes":{"ohlcv_list":[[1700000000,1.25000000000000001,2,1,1.75,32]]}}}',
        );
      const pool = registry.sources[0].pool;
      return Response.json({
        data: [
          {
            attributes: {
              address: pool,
              name: "Production pair",
              volume_usd: { h24: "32.00" },
              reserve_in_usd: "400.01",
            },
            relationships: {
              base_token: { data: { id: "solana_" + REFERENCES[0].mint } },
              quote_token: { data: { id: "solana_" + REFERENCES[1].mint } },
            },
          },
        ],
      });
    },
  });
  const p = await cg.observations(mapping);
  const panel = await cg.research(0);
  expect(panel.hourly[0].open).toBe("1.25000000000000001");
  expect(panel.pools[0].reserveUsd).toBe("400.01");
  expect(calls[1]).toContain(
    "/onchain/networks/solana/tokens/" + REFERENCES[0].mint + "/pools",
  );
  expect(calls[2]).toContain("/pools/" + panel.selectedPool + "/ohlcv/hour");
  expect(calls[2]).toContain("token=" + REFERENCES[0].mint);
  await cg.research(0);
  expect(calls).toHaveLength(3);
  await expect(cg.research(2)).rejects.toThrow(PlannerError);
  expect(await cg.observations(mapping)).toEqual(p);
});
