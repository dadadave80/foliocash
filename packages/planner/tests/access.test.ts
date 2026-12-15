import { test, expect } from "bun:test";
import {
  AnalystQuotaSchema,
  analystQuota,
  checkQuotaPeriod,
  CoinGeckoClient,
  PlannerError,
  SPONSOR_REVIEW_AT,
} from "../src";
import { rawResponse } from "./references";

const source = "long-tail-2026";
const sponsored = {
  plan: "Other",
  rate_limit_request_per_minute: "500",
  monthly_call_credit: "500000",
  current_remaining_monthly_calls: "499000",
};
const now = Date.parse("2026-12-15T01:15:00Z");
const endpoint = "https://pro-api.coingecko.com/api/v3/key";
const attested = {
  ...sponsored,
  accessSource: "operator-confirmed-long-tail-2026",
};
test("preserve a confirmed sponsor label and strip untrusted provider fields", () => {
  const raw = {
    ...sponsored,
    api_key: "never-echo",
    account: "never-echo",
    accessSource: "unauthorized",
  };
  const quota = analystQuota(raw, source, now);
  expect(quota).toEqual(attested);
  expect(JSON.stringify(quota)).not.toContain("never-echo");
  const direct = {
    ...sponsored,
    plan: "ANALYST",
    rate_limit_request_per_minute: "30",
  };
  expect(
    analystQuota({ ...direct, accessSource: attested.accessSource }, "", now),
  ).toEqual(direct);
  expect(analystQuota({ ...sponsored, plan: "Analyst" }, source, now)).toEqual({
    ...attested,
    plan: "Analyst",
  });
  for (const marker of [
    undefined,
    "",
    "long-tail",
    "operator-confirmed-long-tail-2026",
    " long-tail-2026",
  ])
    expect(() => analystQuota(attested, marker, now)).toThrow(PlannerError);
  expect(() => analystQuota(direct, "typo", now)).toThrow(PlannerError);
  expect(() => checkQuotaPeriod(quota, SPONSOR_REVIEW_AT - 1)).not.toThrow();
  expect(() => checkQuotaPeriod(quota, SPONSOR_REVIEW_AT)).toThrow(
    PlannerError,
  );
  expect(() => checkQuotaPeriod(direct, SPONSOR_REVIEW_AT)).not.toThrow();
});
test("both evidence and provider parsing bound unsigned credit counts and exact sponsor terms", () => {
  for (const patch of [
    { plan: "Basic" },
    { plan: "other" },
    { rate_limit_request_per_minute: "499" },
    { rate_limit_request_per_minute: "501" },
    { monthly_call_credit: "500001" },
    { current_remaining_monthly_calls: "500001" },
    { current_remaining_monthly_calls: "0" },
    { current_remaining_monthly_calls: "007" },
    { current_remaining_monthly_calls: 1 },
  ]) {
    expect(() => analystQuota({ ...sponsored, ...patch }, source, now)).toThrow(
      PlannerError,
    );
    expect(
      AnalystQuotaSchema.safeParse({ ...attested, ...patch }).success,
    ).toBe(false);
  }
  expect(
    AnalystQuotaSchema.safeParse({ ...attested, user: "private" }).success,
  ).toBe(false);
  expect(
    AnalystQuotaSchema.safeParse({ ...attested, accessSource: source }).success,
  ).toBe(false);
  const direct = {
    ...sponsored,
    plan: "Analyst",
    monthly_call_credit: "9007199254740992",
  };
  for (const amount of [
    "9007199254740993",
    "0",
    "-1",
    "1.0",
    "NaN",
    "1e4",
    "18446744073709551616",
  ]) {
    const row = { ...direct, current_remaining_monthly_calls: amount };
    expect(AnalystQuotaSchema.safeParse(row).success).toBe(false);
    expect(() => analystQuota(row, undefined, now)).toThrow(PlannerError);
  }
  expect(
    AnalystQuotaSchema.safeParse({
      ...direct,
      current_remaining_monthly_calls: "9007199254740992",
    }).success,
  ).toBe(true);
});

test("a 200 reply with unusable access blocks data, suppresses repeated reads and never echoes the response", async () => {
  for (const [accessSource, patch] of [
    [undefined, {}],
    [source, { plan: "Demo" }],
    [source, { current_remaining_monthly_calls: "0" }],
  ] as const) {
    let clock = now;
    const calls: string[] = [];
    const client = new CoinGeckoClient("private-test-key", {
      accessSource,
      now: () => clock,
      fetch: async (url, init) => {
        calls.push(url);
        expect(init.redirect).toBe("error");
        expect(new Headers(init.headers).get("x-cg-pro-api-key")).toBe(
          "private-test-key",
        );
        return Response.json({
          ...attested,
          ...patch,
          account: "private-test-key",
        });
      },
    });
    const err = await client.prices().catch((e) => e);
    expect(err).toBeInstanceOf(PlannerError);
    expect(String(err)).not.toContain("private-test-key");
    await expect(client.usage()).rejects.toThrow("quota");
    await expect(client.research(0)).rejects.toThrow("quota");
    expect(calls).toEqual([endpoint]);
    clock += 60000;
    await expect(client.prices()).rejects.toThrow("Analyst");
    expect(calls).toEqual([endpoint, endpoint]);
  }
});
test("direct and sponsor access share one usage read, reserve before fetch, and pause on the last credit", async () => {
  for (const accessSource of [undefined, source]) {
    let clock = now;
    const calls: string[] = [];
    const client = new CoinGeckoClient("fixture", {
      accessSource,
      now: () => clock,
      fetch: async (url) => {
        calls.push(url);
        if (url === endpoint)
          return Response.json({
            plan: accessSource ? "Other" : "Analyst",
            rate_limit_request_per_minute: 500,
            monthly_call_credit: 500000,
            current_remaining_monthly_calls: 1,
          });
        return new Response(rawResponse(undefined, clock));
      },
    });
    await Promise.all([client.prices(), client.prices(), client.usage()]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe(endpoint);
    expect(client.requireCredit.bind(client)).toThrow("remaining");
    await expect(client.research(2)).rejects.toThrow("remaining");
    clock += 60000;
    await expect(client.prices()).rejects.toThrow("remaining");
    expect(calls).toHaveLength(2);
    clock = now + 900000;
    await client.prices();
    expect(calls.filter((s) => s === endpoint)).toHaveLength(2);
  }
});
test("concurrent reads cannot reuse a credit when a provider request fails", async () => {
  const calls: string[] = [];
  const client = new CoinGeckoClient("test", {
    accessSource: source,
    now: () => now,
    fetch: async (url) => {
      calls.push(url);
      if (url === endpoint)
        return Response.json({
          ...sponsored,
          current_remaining_monthly_calls: "1",
        });
      return new Response("unavailable", { status: 503 });
    },
  });
  const rows = await Promise.allSettled([
    client.prices(),
    client.research(0),
    client.research(1),
    client.research(2),
  ]);
  expect(calls).toHaveLength(2);
  expect(rows.every((r) => r.status === "rejected")).toBe(true);
  expect(() => client.requireCredit()).toThrow(PlannerError);
});
test("the sponsor review cutoff applies before fetch, across requests and on cached results", async () => {
  for (const when of ["before", "address", "price", "cache"]) {
    let clock = SPONSOR_REVIEW_AT - (when === "before" ? 0 : 500);
    const calls: string[] = [];
    const client = new CoinGeckoClient("test", {
      accessSource: source,
      now: () => clock,
      fetch: async (url) => {
        calls.push(url);
        if (url === endpoint) {
          if (when === "address") clock = SPONSOR_REVIEW_AT;
          return Response.json(sponsored);
        }
        if (when === "price") clock = SPONSOR_REVIEW_AT;
        return new Response(rawResponse(undefined, clock));
      },
    });
    if (when === "cache") {
      await client.prices();
      clock = SPONSOR_REVIEW_AT;
    }
    await expect(client.prices()).rejects.toThrow("COINGECKO_ACCESS_SOURCE");
    await expect(client.research(1)).rejects.toThrow("COINGECKO_ACCESS_SOURCE");
    expect(calls).toHaveLength(
      when === "before" ? 0 : when === "address" ? 1 : 2,
    );
  }
});
