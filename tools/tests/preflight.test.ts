import { test, expect } from "bun:test";
import {
  ownerGrant,
  LaunchBudgetSchema,
  DEVNET_GENESIS_HASH,
  STARTER_AMOUNTS,
  decodeRegistry,
} from "@foliocash/contracts";
import { preflight, validAppOrigin } from "../preflight";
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
