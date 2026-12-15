import { chmodSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import {
  db,
  b,
  r as launchRegistry,
  treasury,
} from "../../apps/worker/tests/fixtures";
import { signer, planner, payer } from "../../packages/sdk/tests/fixtures";
import { attest } from "../bootstrap/audit";
import { manifestHash } from "@foliocash/service-auth";
import { deploymentId } from "../../apps/worker/src/db";
import { attemptStore } from "../../apps/worker/src/attempt-store";

import { test, expect, setSystemTime } from "bun:test";
import { rawResponse } from "../../packages/planner/tests/references";
import {
  ownerGrant,
  LaunchBudgetSchema,
  DEVNET_GENESIS_HASH,
  STARTER_AMOUNTS,
  decodeRegistry,
} from "@foliocash/contracts";
import { preflight, preflightFeeIndex, validAppOrigin } from "../preflight";
import vectors from "../../test-vectors/wire/v1.json";
const r = decodeRegistry(
  vectors.registry,
  Buffer.from(vectors.accounts.registry, "hex"),
);
const budget = {
  version: 1,
  genesisHash: DEVNET_GENESIS_HASH,
  registryHash: r.registryHash,
  planner: r.programAddress,
  relayer: r.address,
  grantTreasury: r.settlementMint,
  bootstrapAuthority: r.sources[0].mint,
  mintAuthority: r.sources[1].mint,
  liquidityAuthority: r.sources[2].mint,
  upgradeAuthority: r.sources[0].pool,
  claimLimit: "2",
  sourceAmounts: STARTER_AMOUNTS,
  lifecycleLamports: "7",
  grantLamports: "11",
  grantFeeAndRentLamports: "5",
  relayerBudgetLamports: "1000",
  maxAttemptFeeLamports: "10",
  grantBudgetLamports: "32",
  sourceBudgets: ["1000000000", "1000000000", "1000000000"],
};
test("empty and malformed environments fail without disclosing settings", async () => {
  const key = "never-print-this-private-value";
  const report = await preflight({
    SOLANA_RPC_URL: "file://" + key,
    WORKER_SHARED_SECRET: key,
  });
  expect(report.gates.filter((g) => g.status === "passed")).toHaveLength(0);
  expect(report.gates.find((g) => g.gate === "analyst")?.missing).toEqual([
    "COINGECKO_PRO_API_KEY",
  ]);
  expect(JSON.stringify(report)).not.toContain(key);
  expect(() => validAppOrigin("http://example.org")).toThrow();
  expect(() => validAppOrigin("https://a.example/path")).toThrow();
  expect(validAppOrigin("http://localhost:3000").hostname).toBe("localhost");
});

test("missing launch evidence is distinct from an operator signer failure", async () => {
  const path = "private-unavailable-bundle";
  const result = await preflight({
    SOLANA_RPC_URL: "https://devnet.invalid",
    FOLIOCASH_PROGRAM_ID: launchRegistry.programAddress,
    FOLIOCASH_BOOTSTRAP_AUTHORITY: b.bootstrapAuthority,
    FOLIOCASH_MANIFEST_PATH: path,
    FOLIOCASH_REGISTRY_PATH: path,
    PLANNER_KEYPAIR_PATH: path,
    GRANT_TREASURY_KEYPAIR_PATH: path,
    RELAYER_KEYPAIR_PATH: path,
  });
  for (const gate of ["deployment_and_funds", "worker_signers"]) {
    expect(result.gates.find((g) => g.gate === gate)).toMatchObject({
      status: "blocked",
      evidence: { reason: "LAUNCH_BUNDLE_UNAVAILABLE_OR_INVALID" },
    });
  }
  expect(JSON.stringify(result)).not.toContain(path);
});

test("preflight checks entitlement once before prices and refuses exhausted credits", async () => {
  const original = globalThis.fetch;
  const key = "private-placeholder";
  const calls: string[] = [];
  const now = Date.parse("2026-12-15T00:00:00Z");
  let remaining = 2;
  try {
    setSystemTime(now);
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      if (url.endsWith("/key"))
        return Response.json({
          plan: "Other",
          accessSource: "operator-confirmed-long-tail-2026",
          extra: key,
          rate_limit_request_per_minute: 500,
          monthly_call_credit: 500000,
          current_remaining_monthly_calls: remaining,
        });
      return new Response(rawResponse(undefined, now));
    }) as typeof fetch;
    const check = async (source?: string) => {
      calls.length = 0;
      const report = await preflight({
        COINGECKO_PRO_API_KEY: key,
        COINGECKO_ACCESS_SOURCE: source,
      });
      expect(JSON.stringify(report)).not.toContain(key);
      return report.gates
        .filter((g) => g.gate.startsWith("analyst"))
        .map((g) => g.status);
    };
    expect(await check()).toEqual(["blocked", "blocked"]);
    expect(calls).toHaveLength(1);
    expect(await check("invalid-source")).toEqual(["blocked", "blocked"]);
    expect(calls).toHaveLength(0);
    expect(await check("long-tail-2026")).toEqual(["passed", "passed"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEndWith("/key");
    remaining = 1;
    expect(await check("long-tail-2026")).toEqual(["passed", "blocked"]);
    expect(calls).toHaveLength(2);
    remaining = 0;
    expect(await check("long-tail-2026")).toEqual(["blocked", "blocked"]);
    expect(calls).toHaveLength(1);
  } finally {
    setSystemTime();
    globalThis.fetch = original;
  }
});
test("native grant rounds up, rejects insufficient cap, repeated authorities and unfunded claims", () => {
  expect(ownerGrant("7")).toBe("11");
  expect(ownerGrant("33333333")).toBe("50000000");
  expect(() => ownerGrant("33333334")).toThrow();
  expect(LaunchBudgetSchema.safeParse(budget).success).toBe(true);
  const caps = {
    ...budget,
    relayerBudgetLamports: "5000000",
    maxAttemptFeeLamports: "10000",
  };
  expect(LaunchBudgetSchema.safeParse(caps).success).toBeTrue();
  for (const patch of [
    { relayerBudgetLamports: "5000001" },
    { maxAttemptFeeLamports: "10001" },
  ])
    expect(
      LaunchBudgetSchema.safeParse({ ...caps, ...patch }).success,
    ).toBeFalse();
  for (const patch of [
    { grantBudgetLamports: "31" },
    { grantLamports: "10" },
    { claimLimit: "51" },
    { claimLimit: 2 },
    { relayer: budget.planner },
    { sourceBudgets: ["999999999", "1000000000", "1000000000"] },
    { maxAttemptFeeLamports: "1001" },
  ])
    expect(LaunchBudgetSchema.safeParse({ ...budget, ...patch }).success).toBe(
      false,
    );
});

test("read-only readiness verifies private files, signed IDs and actual role keys without disclosing them", async () => {
  const authority = signer("operator");
  const operator = authority.publicKey.toBase58();
  const config = {
    genesisHash: DEVNET_GENESIS_HASH,
    registry: launchRegistry,
    planner: b.planner,
  };
  const budget = { ...b, bootstrapAuthority: operator };
  const { file, jobs } = db(budget),
    dir = dirname(file);
  const mapping = { version: "test" };
  const report = attest(
    {
      registryHash: launchRegistry.registryHash,
      registry: launchRegistry.address,
      configHash: manifestHash(config),
      budgetHash: manifestHash(budget),
      benchmarkHash: manifestHash(mapping),
      feeConfig: { index: 17 },
    },
    authority,
  );
  const write = (name: string, obj: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(obj), { mode: 0o600 });
    return path;
  };
  const backupKey = join(dir, "backup.key");
  const key = randomBytes(32);
  writeFileSync(backupKey, key, { mode: 0o600 });
  const env = {
    FOLIOCASH_BOOTSTRAP_INPUT_PATH: join(dir, "no-operator-input"),
    WORKER_SHARED_SECRET: randomBytes(32).toString("base64url"),
    WORKER_INTERNAL_URL: "http://127.0.0.1:4100",
    DATABASE_PATH: file,
    FOLIOCASH_PROGRAM_ID: launchRegistry.programAddress,
    FOLIOCASH_BOOTSTRAP_AUTHORITY: operator,
    FOLIOCASH_REGISTRY_PATH: write("config", config),
    FOLIOCASH_LAUNCH_BUDGET_PATH: write("budget", budget),
    FOLIOCASH_BENCHMARKS_PATH: write("benchmarks", mapping),
    FOLIOCASH_MANIFEST_PATH: write("report", report),
    PLANNER_KEYPAIR_PATH: write("planner", [...planner.secretKey]),
    RELAYER_KEYPAIR_PATH: write("relayer", [...payer.secretKey]),
    GRANT_TREASURY_KEYPAIR_PATH: write("treasury", [...treasury.secretKey]),
    FOLIOCASH_BACKUP_KEY_PATH: backupKey,
    FOLIOCASH_BACKUP_DIR: dir,
  };
  const embedded = { ...env, NODE_ENV: "production" };
  expect(await preflightFeeIndex(embedded)).toBe(17);
  for (const changes of [
    { FOLIOCASH_MANIFEST_PATH: join(dir, "missing-manifest") },
    { FOLIOCASH_BOOTSTRAP_AUTHORITY: b.planner },
    {
      FOLIOCASH_BOOTSTRAP_INPUT_PATH: write("conflict", { ammConfigIndex: 0 }),
    },
    {
      FOLIOCASH_MANIFEST_PATH: write("tampered", {
        ...report,
        feeConfig: { index: 0 },
      }),
    },
  ])
    await expect(
      preflightFeeIndex({ ...embedded, ...changes }),
    ).rejects.toThrow();
  const status = async (
    gate: string,
    extra: Record<string, string | undefined> = {},
  ) => {
    const result = await preflight({ ...env, ...extra });
    expect(JSON.stringify(result)).not.toContain(env.WORKER_SHARED_SECRET);
    expect(JSON.stringify(result)).not.toContain(dir);
    return result.gates.find((x) => x.gate === gate)?.status;
  };
  expect(await status("worker_settings")).toBe("blocked");
  const store = attemptStore(env, deploymentId(budget));
  expect(await store.get(0)).toBeNull();
  await jobs.connectAttempts(store, key, "initialize");
  const marker = await store.get(0);
  expect(marker).toHaveLength(64);
  for (const gate of ["worker_settings", "worker_signers", "backup_settings"])
    expect(await status(gate)).toBe("passed");
  expect(await store.get(0)).toBe(marker);
  expect(await store.highest()).toBe(0);
  const wrongKey = join(dir, "wrong.key");
  writeFileSync(wrongKey, randomBytes(32), { mode: 0o600 });
  for (const changes of [
    { FOLIOCASH_BACKUP_KEY_PATH: wrongKey },
    { DATABASE_PATH: db().file },
    { WORKER_SHARED_SECRET: "!".repeat(32) },
    { WORKER_INTERNAL_URL: "https://worker.example.com" },
    { DATABASE_PATH: "package.json" },
    { SOLANA_RPC_REQUESTS_PER_MINUTE: "-1" },
  ])
    expect(await status("worker_settings", changes)).toBe("blocked");
  for (const changes of [
    { FOLIOCASH_BOOTSTRAP_AUTHORITY: b.relayer },
    { FOLIOCASH_PROGRAM_ID: b.planner },
    { FOLIOCASH_MANIFEST_PATH: join(dir, "missing") },
    { PLANNER_KEYPAIR_PATH: env.GRANT_TREASURY_KEYPAIR_PATH },
    { RELAYER_KEYPAIR_PATH: "package.json" },
  ])
    expect(await status("worker_signers", changes)).toBe("blocked");
  chmodSync(env.RELAYER_KEYPAIR_PATH, 0o644);
  expect(await status("worker_signers")).toBe("blocked");
  expect(await status("backup_settings", { NODE_ENV: "production" })).toBe(
    "blocked",
  );
  jobs.checkpoint("restoreHold", true);
  expect(await status("worker_settings")).toBe("blocked");
});
