import { test, expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { providerPayload } from "../operations/stage-provider-check";
import { installationTarget } from "../operations/volume-target";
import { probeHost, providerInput } from "../operations/probe-host";
import { rawResponse } from "../../packages/planner/tests/references";
import { REFERENCES } from "../../packages/planner/src/data/provenance";
import config from "../../config/devnet.json";
import budget from "../../config/launch-budget.json";
import manifest from "../../artifacts/bootstrap-manifest.json";

const mount = "42 32 8:0 / /data rw,nosuid,nodev - ext4 /dev/sda1 rw,relatime";
const sha = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const env = {
  NODE_ENV: "production",
  RAILWAY_SERVICE_NAME: "worker",
  RAILWAY_PROJECT_ID: randomUUID(),
  RAILWAY_SERVICE_ID: randomUUID(),
  RAILWAY_ENVIRONMENT_ID: randomUUID(),
  RAILWAY_VOLUME_MOUNT_PATH: "/data",
  RAILWAY_VOLUME_NAME: "worker-data",
  RAILWAY_VOLUME_ID: randomUUID(),
  RAILWAY_DEPLOYMENT_ID: randomUUID(),
  RAILWAY_BETA_ENABLE_RUNTIME_V2: "1",
  RAILWAY_ENVIRONMENT: "production",
  RAILWAY_ENVIRONMENT_NAME: "production",
  FOLIOCASH_BACKUP_S3_ENDPOINT: "https://t3.storageapi.dev",
  FOLIOCASH_BACKUP_S3_BUCKET: "sample-test-bucket",
  FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "synthetic-unused",
  FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "synthetic-secret",
  SOLANA_RPC_URL: "https://devnet.helius-rpc.com/?api-key=synthetic-helius",
  SOLANA_WS_URL: "wss://devnet.helius-rpc.com/?api-key=synthetic-helius",
  COINGECKO_PRO_API_KEY: "synthetic-key",
};
const target = installationTarget(
  env.RAILWAY_PROJECT_ID,
  env.RAILWAY_ENVIRONMENT_ID,
  env.RAILWAY_SERVICE_ID,
  env.RAILWAY_VOLUME_NAME,
  env.RAILWAY_VOLUME_ID,
);
const bucket = sha(
  JSON.stringify([
    "FolioCash:storage-target:v1",
    env.FOLIOCASH_BACKUP_S3_ENDPOINT,
    env.FOLIOCASH_BACKUP_S3_BUCKET,
  ]),
);
const registry = manifest.transactions.find((row) => row.name === "registry")!;
const data = providerInput.parse({
  registry: config.registry,
  transaction: {
    signature: registry.signature,
    slot: registry.slot,
    planner: config.planner,
  },
  accessSource: "long-tail-2026",
});
const input = JSON.stringify(data);
const pins = {
  FOLIOCASH_PROGRAM_ID: config.registry.programAddress,
  FOLIOCASH_BOOTSTRAP_AUTHORITY: budget.bootstrapAuthority,
};
const now = Date.parse("2026-12-15T13:00:00.000Z");
const quota = {
  plan: "Other",
  rate_limit_request_per_minute: 500,
  monthly_call_credit: 500000,
  current_remaining_monthly_calls: 51,
  privateProviderField: "synthetic-provider-field",
};

function setup() {
  const calls: string[] = [];
  const settings = { ...env };
  const replies = [
    Response.json(quota),
    new Response(rawResponse(undefined, now)),
  ];
  const params: Parameters<typeof probeHost>[0] = {
    env: settings,
    input,
    args: [target, bucket, sha(input)],
    mounts: mount,
    uid: 1000,
    now: () => now,
    rpc: async (http, ws, registry, tx) => {
      calls.push("rpc");
      expect(http).toBe(env.SOLANA_RPC_URL);
      expect(ws).toBe(env.SOLANA_WS_URL);
      expect(registry).toEqual(data.registry);
      expect(tx).toEqual(data.transaction);
      expect(
        Object.keys(settings).every(
          (k) => k === "NODE_ENV" || k.startsWith("RAILWAY_"),
        ),
      ).toBeTrue();
      return {
        registrySlot: tx.slot,
        scanSlot: tx.slot,
        wsSlot: tx.slot,
        historySlot: tx.slot,
        subscriptions: 12,
        plannerScanEmpty: true,
      };
    },
    send: async (url, init) => {
      calls.push(url);
      expect(init.redirect).toBe("error");
      expect(init.credentials).toBe("omit");
      expect(init.method).toBeUndefined();
      expect(init.body).toBeUndefined();
      expect(new Headers(init.headers).get("x-cg-pro-api-key")).toBe(
        env.COINGECKO_PRO_API_KEY,
      );
      return replies.shift()!;
    },
  };
  return { calls, params, replies };
}

test("the signed public input is the only launch material in a pinned, non-root, three-file stage", async () => {
  const { receipt, payload } = await providerPayload([target, bucket], {
    ...pins,
    ...env,
    FOLIOCASH_REGISTRY_PATH: "ignored",
  });
  expect([...payload.keys()]).toEqual([
    "Dockerfile",
    "probe.json",
    "probe.mjs",
  ]);
  expect(payload.get("probe.json")!.toString()).toBe(input);
  expect(receipt.inputSha256).toBe(sha(input));
  expect(receipt.codeSha256).toBe(sha(payload.get("probe.mjs")!));
  expect(receipt.deploymentAuthorized).toBeFalse();
  const recipe = payload.get("Dockerfile")!.toString();
  expect(recipe).toMatch(
    /^FROM oven\/bun:\d+\.\d+\.\d+-slim@sha256:[a-f0-9]{64}\n/,
  );
  expect(recipe).toContain(
    "USER bun\nENTRYPOINT " +
      JSON.stringify([
        "bun",
        "--no-env-file",
        "/app/probe.mjs",
        target,
        bucket,
        sha(input),
      ]),
  );
  expect(Buffer.concat([...payload.values()]).toString()).not.toMatch(
    /synthetic-|sample-test-bucket|S3Client|journal\.sqlite|sendTransaction|signTransaction|PRIVY_APP_SECRET|RAILWAY_TOKEN|\.env\.local|\/Users\//,
  );
  expect(receipt.contextSha256).toBe(
    sha(JSON.stringify([...payload].map(([k, b]) => [k, sha(b)]))),
  );
  for (const bad of [
    {},
    { ...pins, FOLIOCASH_PROGRAM_ID: config.registry.address },
    { ...pins, FOLIOCASH_BOOTSTRAP_AUTHORITY: config.registry.programAddress },
  ])
    await expect(providerPayload([target, bucket], bad)).rejects.toThrow();
  for (const args of [
    [target],
    [target, target],
    [target, "0".repeat(64)],
    [target, bucket, target],
  ])
    await expect(providerPayload(args, pins)).rejects.toThrow();
});

test("devnet must pass before one allowance read and one exact batched price read", async () => {
  const { params, calls } = setup();
  const receipt = await probeHost(params);
  expect(receipt).toMatchObject({
    status: "providers_checked",
    historySlot: registry.slot,
    installationTargetSha256: target,
    inputSha256: sha(input),
    subscriptions: 12,
    plannerScanEmpty: true,
    rpcReads: 4,
    priceServiceReads: 2,
    sponsoredAllowance: true,
    prices: REFERENCES.map((r) => ({
      symbol: r.symbol,
      providerUpdatedAt: now / 1000,
      fetchedAt: now,
    })),
  });
  expect(calls).toEqual([
    "rpc",
    "https://pro-api.coingecko.com/api/v3/key",
    "https://pro-api.coingecko.com/api/v3/simple/token_price/solana?contract_addresses=" +
      REFERENCES.map((r) => r.mint).join("%2C") +
      "&vs_currencies=usd&include_last_updated_at=true&precision=full",
  ]);
  expect(JSON.stringify(receipt)).not.toMatch(
    /synthetic|helius|storageapi|https:|account|signature|api-key|priceUsdDecimal/,
  );
});

test("input, target, runtime and credential drift are rejected before the first read", async () => {
  type P = Parameters<typeof probeHost>[0];
  for (const patch of [
    { uid: 0 },
    { uid: undefined },
    { mounts: mount.replace("ext4", "overlay") },
    { args: [bucket, target, sha(input)] },
    { args: [target, bucket, target] },
    { input: input + " " },
    {
      input: '{"registry":{},' + input.slice(1),
      args: [target, bucket, sha('{"registry":{},' + input.slice(1))],
    },
    ...[
      ...Object.keys(env)
        .filter((n) => !n.startsWith("RAILWAY_"))
        .map((n) => ({ [n]: "" })),
      { SOLANA_RPC_URL: env.SOLANA_RPC_URL + "@example.org" },
      { SOLANA_WS_URL: env.SOLANA_WS_URL + "other" },
      { COINGECKO_PRO_API_KEY: "bad key" },
      { PLANNER_KEYPAIR_PATH: "private" },
      { DATABASE_PATH: "/data/worker/journal.sqlite" },
      { RAILWAY_TOKEN: "" },
      { RAILWAY_SERVICE_NAME: "web" },
      { RAILWAY_DEPLOYMENT_ID: "" },
      { RAILWAY_VOLUME_ID: randomUUID() },
      { RAILWAY_ENVIRONMENT: "dev" },
      { FOLIOCASH_BACKUP_S3_BUCKET: "wrong" },
      { RAILWAY_PUBLIC_DOMAIN: "public" },
    ].map((o) => ({ env: { ...env, ...o } })),
  ] as Partial<P>[]) {
    const { params, calls } = setup();
    const r = await probeHost({ ...params, ...patch });
    expect(r.status).toBe("providers_unconfirmed");
    expect(calls).toEqual([]);
  }
});

test("configuration refusals disclose only a fixed stage and never use the network", async () => {
  const reference = "${{synthetic-private.SECRET_ACCESS_KEY}}";
  const cases: [string, Record<string, string | undefined>][] = [
    ["worker_volume", { RAILWAY_VOLUME_ID: randomUUID() }],
    ["worker_identity", { RAILWAY_DEPLOYMENT_ID: "synthetic-invalid" }],
    ["worker_identity", { RAILWAY_ENVIRONMENT_NAME: "test" }],
    ["worker_extra_setting", { UNEXPECTED_PRIVATE_NAME: "synthetic" }],
    ["worker_extra_setting", { RELAYER_KEYPAIR_PATH: "forbidden", EXTRA: "" }],
    ["worker_extra_empty_setting", { RAILWAY_TOKEN: "" }],
    ["backup_target", { FOLIOCASH_BACKUP_S3_BUCKET: "wrong" }],
    ["backup_target", { FOLIOCASH_BACKUP_S3_ENDPOINT: undefined }],
    ["backup_access_id", { FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "" }],
    ["backup_secret", { FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: undefined }],
    [
      "backup_secret",
      { FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "a".repeat(513) },
    ],
    ["backup_secret", { FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "not visible" }],
    ["backup_reference", { FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: reference }],
    ["backup_reference", { FOLIOCASH_BACKUP_S3_ENDPOINT: reference }],
    ["helius_http", { SOLANA_RPC_URL: env.SOLANA_RPC_URL + "#fragment" }],
    ["helius_ws", { SOLANA_WS_URL: "wss://api.devnet.solana.com" }],
    ["helius_pair", { SOLANA_WS_URL: env.SOLANA_WS_URL + "another" }],
    ["coingecko_key", { COINGECKO_PRO_API_KEY: "wrong shape" }],
    ["coingecko_key", { COINGECKO_PRO_API_KEY: undefined }],
  ];
  for (const [stage, changes] of cases) {
    const { params, calls } = setup();
    const result = await probeHost({ ...params, env: { ...env, ...changes } });
    expect(result).toEqual({ status: "providers_unconfirmed", stage });
    expect(calls).toEqual([]);
  }
});

const endpointNames = [
  "RAILWAY_PUBLIC_DOMAIN",
  "RAILWAY_STATIC_URL",
  "RAILWAY_TCP_PROXY_DOMAIN",
  "RAILWAY_TCP_PROXY_PORT",
  "RAILWAY_TCP_APPLICATION_PORT",
  "RAILWAY_SERVICE_WEB_URL",
  "RAILWAY_SERVICE_WORKER_URL",
];

test("the exact blank repository owner seen on a private CLI upload is gone before transport", async () => {
  const { params, calls } = setup();
  params.env.RAILWAY_GIT_REPO_OWNER = "";
  const rpc = params.rpc!;
  params.rpc = async (...args) => {
    expect(Object.hasOwn(params.env, "RAILWAY_GIT_REPO_OWNER")).toBeFalse();
    return rpc(...args);
  };
  const result = await probeHost(params);
  expect(result).toMatchObject({
    status: "providers_checked",
    rpcReads: 4,
    subscriptions: 12,
    priceServiceReads: 2,
  });
  expect(calls).toHaveLength(3);
  expect(JSON.stringify(result)).not.toContain("RAILWAY_GIT_REPO_OWNER");
});

test("the blank repository owner cannot hide other settings or replace a required value", async () => {
  const placeholder = { RAILWAY_GIT_REPO_OWNER: "" };
  const extra = [
    "RAILWAY_GIT_REPO_OWNER_SUFFIX",
    "RAILWAY_GIT_REPO_OWNER ",
    "RAILWAY_GIT_REPO_owner",
    "RAILWAY_GIT_BRANCH",
    "RAILWAY_GIT_REPO_NAME",
    "RAILWAY_TOKEN",
    "RAILWAY_BETA_ENABLE_RUNTIME_V2",
    "RAILWAY_RUN_UID",
    "RAILWAY_PUBLIC_DOMAIN_SUFFIX",
    "RAILWAY_SERVICE_OTHER_URL",
    "RAILWAY_SERVICE_WEB_url",
    "FOLIOCASH_PLANNER_KEY_B64",
    "PLANNER_KEYPAIR_PATH",
    "DATABASE_PATH",
    "OTHER",
  ];
  const settings: Record<string, string | undefined>[] = [
    ...[" ", "\n", "0", "nonempty"].map((value) => ({
      RAILWAY_GIT_REPO_OWNER: value,
    })),
    ...endpointNames.flatMap((name) =>
      ["", " ", "443", "https://invalid.example"].map((v) => ({ [name]: v })),
    ),
    ...endpointNames.map((name) => ({ ...placeholder, [name]: "" })),
    ...extra.flatMap((name) => [
      { [name]: "" },
      { ...placeholder, [name]: "" },
      { ...placeholder, [name]: "forbidden" },
    ]),
    ...Object.keys(env)
      .filter((name) => !name.startsWith("RAILWAY_") && name !== "NODE_ENV")
      .flatMap((name) =>
        ["", undefined].map((value) => ({ ...placeholder, [name]: value })),
      ),
  ];
  for (const changes of settings) {
    const { params, calls } = setup();
    Object.assign(params.env, changes);
    const result = await probeHost(params);
    expect(result.status).toBe("providers_unconfirmed");
    expect(JSON.stringify(result)).not.toMatch(/RAILWAY_|PLANNER_|forbidden/);
    expect(calls).toEqual([]);
  }
});

test("failed cleanup of any service field or the empty owner blocks all provider requests", async () => {
  for (const sticky of [
    ...Object.keys(env).filter(
      (name) => !name.startsWith("RAILWAY_") && name !== "NODE_ENV",
    ),
    "RAILWAY_GIT_REPO_OWNER",
  ]) {
    const { params, calls } = setup();
    params.env.RAILWAY_GIT_REPO_OWNER = "";
    const settings = new Proxy(params.env, {
      deleteProperty(target, name) {
        if (name === sticky) return true;
        return Reflect.deleteProperty(target, name);
      },
    });
    expect(await probeHost({ ...params, env: settings })).toEqual({
      status: "providers_unconfirmed",
      stage: "worker_cleanup",
    });
    expect(calls).toEqual([]);
  }
});

test("errors and untrusted provider data are reduced to a stage, with no retry or fallback", async () => {
  const blocked = setup();
  blocked.params.rpc = async () => {
    throw Error(env.SOLANA_RPC_URL);
  };
  expect(await probeHost(blocked.params)).toEqual({
    status: "providers_unconfirmed",
    stage: "devnet",
  });
  expect(blocked.calls).toEqual([]);
  for (const [index, response] of [
    [0, Response.json({ ...quota, plan: "Basic" })],
    [0, Response.json({ ...quota, current_remaining_monthly_calls: 0 })],
    [0, new Response("synthetic-body", { status: 429 })],
    [0, new Response("synthetic-header", { status: 302 })],
    [1, new Response(rawResponse(undefined, now - 121000))],
    [1, new Response(rawResponse(["1", "0", "1"], now))],
    [1, new Response("synthetic-body", { status: 403 })],
    [1, new Response("x".repeat(524289))],
  ] as const) {
    const { params, replies, calls } = setup();
    replies[index] = response;
    const r = await probeHost(params);
    expect(r).toEqual({
      status: "providers_unconfirmed",
      stage: index === 0 ? "allowance" : "coverage",
    });
    expect(calls).toHaveLength(index + 2);
  }
  const { params, calls } = setup();
  params.now = () => Date.parse("2026-12-31T00:00:00Z");
  expect(await probeHost(params)).toEqual({
    status: "providers_unconfirmed",
    stage: "allowance",
  });
  expect(calls).toEqual(["rpc"]);
});

test("a stalled allowance or price body cannot extend the one-shot job or cause another read", async () => {
  for (const index of [0, 1]) {
    const { params, calls, replies } = setup();
    replies[index] = new Response(new ReadableStream({ start() {} }));
    const result = await probeHost({ ...params, priceTimeoutMs: 25 });
    expect(result).toEqual({
      status: "providers_unconfirmed",
      stage: index === 0 ? "allowance" : "coverage",
    });
    expect(calls).toHaveLength(index + 2);
  }
}, 1500);
