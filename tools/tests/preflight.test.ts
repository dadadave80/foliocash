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

import { test, expect } from "bun:test";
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
test("native grant rounds up, rejects insufficient cap, repeated authorities and unfunded claims", () => {
  expect(ownerGrant("7")).toBe("11");
  expect(ownerGrant("33333333")).toBe("50000000");
  expect(() => ownerGrant("33333334")).toThrow();
  expect(LaunchBudgetSchema.safeParse(budget).success).toBe(true);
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
  const { file } = db(),
    dir = dirname(file);
  const authority = signer("operator");
  const operator = authority.publicKey.toBase58();
  const config = {
    genesisHash: DEVNET_GENESIS_HASH,
    registry: launchRegistry,
    planner: b.planner,
  };
  const budget = { ...b, bootstrapAuthority: operator };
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
  writeFileSync(backupKey, randomBytes(32), { mode: 0o600 });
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
  for (const gate of ["worker_settings", "worker_signers", "backup_settings"])
    expect(await status(gate)).toBe("passed");
  for (const changes of [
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
});
