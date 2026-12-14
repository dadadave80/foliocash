import { expect, test } from "bun:test";
import { REFERENCES, TOKEN_PRICE_ENDPOINT } from "@foliocash/planner";
import { b, r } from "../../apps/worker/tests/fixtures";
import { sha, publicOnly } from "../evidence/files";
import { checkPreflight } from "../evidence/opening";
import probe from "../../artifacts/public-devnet-probe.json";

// The fee snapshot is public read-only data. All accounts, revenues,
// provider permissions, review timestamps and role evidence here are fixtures.
function sample() {
  const now = Date.parse(probe.transport.at) + 5000;
  const checkedAt = new Date(now).toISOString();
  const origin = "https://test-app.up.railway.app";
  const mappingVersion = sha("synthetic mapping");
  const rent = BigInt(probe.costs.walletRent);
  const binding = {
    origin,
    registry: r.address,
    mappingVersion,
    budget: b,
    feeConfig: probe.feeConfig,
    verifiedAt: probe.checkedAt,
    firstGrantSlot: "533131450",
    reviewedAt: checkedAt,
  };
  const launch = {
    registry: r.address,
    registryHash: b.registryHash,
    mappingVersion,
    launchSignatureVerified: true,
    funds: {
      contextSlot: "533131410",
      grantTreasury: b.grantTreasury,
      relayer: b.relayer,
      minimumRetainedPerWallet: String(rent),
      nativeLamports: String(rent + BigInt(b.grantBudgetLamports)),
      relayerLamports: String(rent + BigInt(b.relayerBudgetLamports)),
      sourceBalances: [...b.sourceBudgets],
      remainingClaimCapacityByBalance: b.claimLimit,
      fullyFunded: true,
    },
  };
  const coverage = REFERENCES.map((ref) => ({
    referenceMint: ref.mint,
    endpoint: TOKEN_PRICE_ENDPOINT,
    fetchedAt: now - 1000,
    providerUpdatedAt: Math.floor(now / 1000) - 10,
  }));
  const privy = {
    origin,
    email: true,
    google: true,
    solana: true,
    embeddedSetting: "users-without-wallets",
  };
  const gates = Object.entries({
    rpc: probe.transport,
    rent_and_fees: { costs: probe.costs, config: probe.feeConfig },
    analyst: { provider: "CoinGecko", coverage },
    analyst_quota: {
      plan: "Analyst",
      rate_limit_request_per_minute: "30",
      monthly_call_credit: "300",
      current_remaining_monthly_calls: "200",
    },
    privy,
    deployment_and_funds: launch,
    worker_settings: {
      privateService: true,
      privateDatabaseFile: true,
      schemaAndLaunch: "checked at worker startup",
    },
    worker_signers: { keyMatch: true },
    backup_settings: { offVolume: true, writeReadback: "not_checked" },
  }).map(([gate, evidence]) => ({ gate, evidence, status: "passed" }));
  const manual = ["rpc_and_privy_allowances", "hosting", "deployment_cost"].map(
    (gate) => ({ gate, status: "not_checked", action: "Review manually" }),
  );
  const raw = { checkedAt, gates: [...gates, ...manual] };
  return { binding, raw, coverage, privy, launch };
}

test("every passing preflight signal needs provider-shaped evidence and opening balances bound to this launch", () => {
  const original = sample();
  publicOnly(original.raw);
  checkPreflight(original.raw, true, original.binding);
  for (let i = 0; i < 9; i++) {
    const { raw, binding } = sample();
    Object.assign(raw.gates[i], { evidence: false });
    expect(() => checkPreflight(raw, true, binding)).toThrow();
  }
  for (const change of [
    (s: ReturnType<typeof sample>) =>
      (s.raw.checkedAt = "2001-01-01T00:00:00.000Z"),
    (s: ReturnType<typeof sample>) => (s.coverage[0].providerUpdatedAt -= 130),
    (s: ReturnType<typeof sample>) => s.coverage.reverse(),
    (s: ReturnType<typeof sample>) =>
      (s.privy.origin = "https://wrong.up.railway.app"),
    (s: ReturnType<typeof sample>) => (s.privy.embeddedSetting = "all-users"),
    (s: ReturnType<typeof sample>) =>
      (s.launch.funds.relayerLamports = String(
        BigInt(s.launch.funds.relayerLamports) - 1n,
      )),
    (s: ReturnType<typeof sample>) =>
      (s.launch.funds.nativeLamports = String(
        BigInt(s.launch.funds.nativeLamports) - 1n,
      )),
    (s: ReturnType<typeof sample>) =>
      (s.launch.funds.sourceBalances[2] = "999999999"),
    (s: ReturnType<typeof sample>) =>
      (s.launch.funds.relayer = b.grantTreasury),
    (s: ReturnType<typeof sample>) =>
      (s.launch.mappingVersion = sha("changed")),
    (s: ReturnType<typeof sample>) =>
      (s.binding.firstGrantSlot = s.launch.funds.contextSlot),
    (s: ReturnType<typeof sample>) =>
      Object.assign(s.raw.gates[8], {
        evidence: { offVolume: false, writeReadback: "not_checked" },
      }),
  ]) {
    const data = sample();
    change(data);
    expect(() => checkPreflight(data.raw, true, data.binding)).toThrow();
  }
});
