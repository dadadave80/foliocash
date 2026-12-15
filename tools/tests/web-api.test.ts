import { test, expect } from "bun:test";
import {
  proofSummary,
  verification,
} from "../../apps/web/lib/server/verification";
import { handleWebRequest, workerUrl } from "../../apps/web/lib/server/handler";
import {
  SERVICE_HEADER,
  WALLET_HEADER,
  DEVNET_GENESIS_HASH,
} from "@foliocash/contracts";
import { registry, create } from "../../packages/sdk/tests/fixtures";
const shared = "a".repeat(48);
test("only the independently checked theorem and source inventory gets a historical proof label", async () => {
  const report = await Bun.file("artifacts/proof-status.json").json();
  const verified = await verification({}, process.cwd());
  expect(verified.theoremCount).toBe(64);
  expect(verified.sourceCommit).toBe(report.sourceCommit);
  expect(verified.upgradeAuthority).toBeNull();
  for (const override of [
    { status: "blocked" },
    { workingProofChanges: true },
    { route: "model" },
    { hashes: {} },
    { theorems: {} },
    { checks: [] },
    { assumptions: [...report.assumptions, "Additional trusted component"] },
    { exclusions: report.exclusions.slice(1) },
    { correspondence: { ...report.correspondence, features: ["extra"] } },
    { label: "Verified app" },
  ]) {
    expect(proofSummary({ ...report, ...override }).theoremCount).toBe(0);
  }
});
const origin = "http://localhost:3000";
const env = {
  NEXT_PUBLIC_SOLANA_CLUSTER: "devnet",
  NEXT_PUBLIC_APP_URL: origin,
  WORKER_SHARED_SECRET: shared,
  WORKER_INTERNAL_URL: "http://worker.railway.internal:4100",
  NEXT_PUBLIC_PRIVY_APP_ID: "test",
};
const config = {
  registry: registry(),
  genesisHash: DEVNET_GENESIS_HASH,
  planner: create.planner,
} as const;
const provider = {
  verify: async () => ({
    app_id: "test",
    issuer: "privy.io",
    expiration: Math.floor(Date.now() / 1000) + 10,
    session_id: "test",
    user_id: "privy:id",
  }),
  user: async () => ({
    id: "privy:id",
    is_guest: false,
    linked_accounts: [
      {
        type: "wallet",
        chain_type: "solana",
        address: create.owner,
        verified_at: 10,
      },
    ],
  }),
};
const req = (
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  new Request(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      origin,
      "content-type": "application/json",
      authorization: "Bearer xxx.yyy.zzz",
      [WALLET_HEADER]: create.owner,
      cookie: "sensitive",
      "x-extra": "hidden",
      ...headers,
    },
    body: JSON.stringify(body),
  });
test("owner recovery configuration remains available independently, without Privy or worker settings", async () => {
  const result = await handleWebRequest(req("/api/config"), {
    env: { NEXT_PUBLIC_SOLANA_CLUSTER: "devnet" },
    fetch: async () => {
      throw Error();
    },
    registry: async () => config,
  });
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual(config);
  expect(result.headers.get("cache-control")).toBe("no-store");
});
test("wallet-only builds serve the public registry and never forward worker requests", async () => {
  let forwarded = 0;
  const deps = {
    env: { ...env, NEXT_PUBLIC_WALLET_ONLY: "true" },
    provider,
    registry: async () => config,
    fetch: async () => {
      forwarded++;
      throw Error("Unexpected worker request");
    },
  };
  expect((await handleWebRequest(req("/api/config"), deps)).status).toBe(200);
  for (const request of [
    req("/api/status"),
    req("/api/portfolio"),
    req("/api/grants/starter", {}),
    req("/api/plans", {}),
    req("/api/mandates/build", {}),
  ]) {
    const result = await handleWebRequest(request, deps);
    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  }
  expect(forwarded).toBe(0);
});
test("only configured private destinations receive the minimal authenticated service request", async () => {
  for (const target of [
    "http://169.254.169.254",
    "http://example.org",
    "https://secret@worker",
    "https://worker/unexpected",
    "http://worker.railway.internal.example.org",
  ])
    expect(() => workerUrl(target)).toThrow();
  let forwarded: Request | undefined;
  const post = async (url: string, init: RequestInit) => {
    forwarded = new Request(url, init);
    return Response.json(
      {
        code: "CAPACITY_EXHAUSTED",
        message: "The starter allocation has been claimed.",
        retryable: false,
      },
      { status: 409 },
    );
  };
  const result = await handleWebRequest(req("/api/grants/starter", {}), {
    env,
    provider,
    fetch: post,
  });
  expect(result.status).toBe(409);
  expect(forwarded!.url).toBe(env.WORKER_INTERNAL_URL + "/api/grants/starter");
  expect(forwarded!.headers.get(SERVICE_HEADER)).toBe(shared);
  expect(forwarded!.headers.get("cookie")).toBeNull();
  expect(forwarded!.headers.get("x-extra")).toBeNull();
  expect(forwarded!.headers.get(WALLET_HEADER)).toBe(create.owner);
  expect(forwarded!.headers.get("authorization")).toBe("Bearer xxx.yyy.zzz");
  expect(await result.text()).not.toContain(shared);
});
test("cross-site, wallet substitution, extraneous fields and spoofed service headers fail before forwarding", async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    return Response.json({});
  };
  for (const r of [
    req("/api/grants/starter", { owner: create.owner }),
    req("/api/grants/starter", {}, { origin: "https://wrong.invalid" }),
    req("/api/portfolio", undefined, { [WALLET_HEADER]: create.planner }),
    req("/api/portfolio", undefined, { [SERVICE_HEADER]: shared }),
    req("/api/mandates/build", {
      params: { ...create, owner: create.recipient },
    }),
    req("/api/other"),
    req("/api/portfolio?cluster=mainnet"),
  ])
    expect(
      (await handleWebRequest(r, { env, provider, fetch })).status,
    ).toBeGreaterThanOrEqual(400);
  expect(calls).toBe(0);
});
test("unknown worker errors are redacted at the web boundary", async () => {
  const res = await handleWebRequest(req("/api/portfolio"), {
    env,
    provider,
    fetch: async () => Response.json({ private: shared }, { status: 500 }),
  });
  expect(res.status).toBe(503);
  expect(await res.text()).not.toContain(shared);
});
