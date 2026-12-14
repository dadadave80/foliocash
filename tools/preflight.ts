import { PrivyClient } from "@privy-io/node";
import { U64Schema } from "@foliocash/contracts";
import { DevnetRpc, parseRpcJson } from "@foliocash/sdk";
import {
  readLaunch,
  validServiceKey,
  workerUrl,
} from "@foliocash/service-auth";
import { checkLaunch } from "../apps/worker/src/launch";
import { signer, meteredFetch } from "../apps/worker/src/runtime";
import { checkDatabaseFile } from "../apps/worker/src/db";
import { checkBackupSettings } from "./backup-db";
import {
  checkCoverage,
  CoinGeckoClient,
  PlannerError,
} from "@foliocash/planner";
import {
  readFeeConfig,
  resources,
  treasuryCoverage,
} from "./bootstrap/funding";
import { probeRpc } from "./probe-rpc";
import { z } from "zod";

type Env = Record<string, string | undefined>;
type Gate = {
  gate: string;
  status: "passed" | "blocked" | "not_checked";
  missing?: string[];
  evidence?: unknown;
  action?: string;
};
const quotaSchema = z.object({
  plan: z.string().regex(/^[A-Za-z0-9 -]{1,40}$/),
  rate_limit_request_per_minute: U64Schema,
  monthly_call_credit: U64Schema,
  current_remaining_monthly_calls: U64Schema,
});
async function getUsage(key: string) {
  const resp = await fetch("https://pro-api.coingecko.com/api/v3/key", {
    headers: { "x-cg-pro-api-key": key },
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!resp.ok) throw Error("Quota unavailable");
  const usage = quotaSchema.parse(parseRpcJson(await resp.text()));
  if (
    !/^analyst$/i.test(usage.plan) ||
    BigInt(usage.current_remaining_monthly_calls) === 0n
  )
    throw Error("Analyst quota unavailable");
  return usage;
}

export function validAppOrigin(value: string) {
  const url = new URL(value);
  if (
    value !== url.origin ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["127.0.0.1", "localhost"].includes(url.hostname)
      ))
  )
    throw Error("Invalid app origin");
  return url;
}
// The worker receives the signed launch, never the operator's launch input.
// Index zero is only a pre-launch default. Reject conflicting observations.
export async function preflightFeeIndex(env: Env) {
  const index = z.int().min(0).max(65535);
  const input = Bun.file(
    env.FOLIOCASH_BOOTSTRAP_INPUT_PATH ?? "config/launch-input.json",
  );
  const proposed = (await input.exists())
    ? z.object({ ammConfigIndex: index }).parse(await input.json())
        .ammConfigIndex
    : undefined;
  const attestation = Bun.file(
    env.FOLIOCASH_MANIFEST_PATH ?? "artifacts/bootstrap-manifest.json",
  );
  if (!(await attestation.exists())) {
    if (env.NODE_ENV === "production") throw Error("Expected signed launch");
    return proposed ?? 0;
  }
  const { report } = await readLaunch(env, process.cwd());
  const signed = z.object({ index }).parse(report.feeConfig).index;
  if (proposed !== undefined && proposed !== signed)
    throw Error("Launch configuration mismatch");
  return signed;
}
export async function preflight(env: Env) {
  const gates: Gate[] = [];
  const need = (s: string) => env[s]!.trim();
  const gate = async (
    name: string,
    vars: string[],
    action: string,
    read: () => Promise<unknown>,
  ) => {
    const missing = vars.filter((v) => !env[v]?.trim());
    if (missing.length) {
      gates.push({ gate: name, status: "blocked", missing, action });
      return;
    }
    try {
      gates.push({ gate: name, status: "passed", evidence: await read() });
    } catch (e) {
      const reason =
        e instanceof PlannerError
          ? e.code
          : e instanceof Error && "code" in e && e.code === "WRONG_CLUSTER"
            ? "WRONG_CLUSTER"
            : "CHECK_FAILED";
      gates.push({
        gate: name,
        status: "blocked",
        action,
        evidence: { reason },
      });
    }
  };
  const http = ["SOLANA_RPC_URL"],
    cg = ["COINGECKO_PRO_API_KEY"];
  const rpc = () => new DevnetRpc(need(http[0]));
  await gate(
    "rpc",
    [...http, "SOLANA_WS_URL"],
    "Use devnet HTTPS and WSS with history access.",
    () => probeRpc(need(http[0]), need("SOLANA_WS_URL")),
  );
  await gate(
    "rent_and_fees",
    http,
    "Verify devnet account, fee quote and rent methods.",
    async () => {
      const r = rpc();
      const costs = await resources(r);
      const index = await preflightFeeIndex(env);
      return { costs, config: await readFeeConfig(r, index) };
    },
  );
  await gate(
    "analyst",
    cg,
    "Check Analyst API access and timestamps for JUP, JTO and BONK.",
    async () => {
      const prices = await checkCoverage(new CoinGeckoClient(need(cg[0])));
      return {
        provider: "CoinGecko",
        coverage: prices.map(
          ({ referenceMint, providerUpdatedAt, fetchedAt, endpoint }) => ({
            referenceMint,
            providerUpdatedAt,
            fetchedAt,
            endpoint,
          }),
        ),
      };
    },
  );
  await gate(
    "analyst_quota",
    cg,
    "Check the Analyst plan and remaining credits.",
    () => getUsage(need(cg[0])),
  );
  await gate(
    "privy",
    [
      "NEXT_PUBLIC_PRIVY_APP_ID",
      "PRIVY_APP_SECRET",
      "NEXT_PUBLIC_APP_URL",
      "NEXT_PUBLIC_SOLANA_CLUSTER",
    ],
    "Check app identifier, exact allowed origin, Solana wallets, Google and email.",
    async () => {
      if (need("NEXT_PUBLIC_SOLANA_CLUSTER") !== "devnet") throw Error();
      const origin = validAppOrigin(need("NEXT_PUBLIC_APP_URL"));
      const appId = need("NEXT_PUBLIC_PRIVY_APP_ID");
      const client = new PrivyClient({
        appId,
        logLevel: "off",
        apiUrl: "https://api.privy.io",
        appSecret: need("PRIVY_APP_SECRET"),
        maxRetries: 0,
        timeout: 10000,
      });
      const app = await client.apps().getSettings();
      if (
        appId !== app.id ||
        !app.email_auth ||
        !app.google_oauth ||
        !app.solana_wallet_auth ||
        !app.external_wallets_for_signup_enabled ||
        !app.allowed_domains.some(
          (d) => d === origin.origin || d === origin.host,
        ) ||
        app.embedded_wallet_config.solana.create_on_login === "all-users"
      )
        throw Error();
      return {
        origin: origin.origin,
        email: true,
        google: true,
        solana: true,
        embeddedSetting: app.embedded_wallet_config.solana.create_on_login,
      };
    },
  );
  const pins = ["FOLIOCASH_PROGRAM_ID", "FOLIOCASH_BOOTSTRAP_AUTHORITY"];
  const launch = () => readLaunch(env, process.cwd());
  await gate(
    "deployment_and_funds",
    [...http, ...pins],
    "Verify the signed four-file launch, independent pins, frozen lookup table, reviewed programs and full opening budgets.",
    async () => {
      const r = rpc(),
        current = await launch();
      const { config, budget } = current,
        { registry } = config;
      const mapping = await checkLaunch(r, current);
      const costs = await resources(r);
      if (
        BigInt(costs.lifecycleLamports) > BigInt(budget.lifecycleLamports) ||
        BigInt(costs.grantFeeAndRentLamports) >
          BigInt(budget.grantFeeAndRentLamports) ||
        BigInt(costs.baseFee) * 2n > BigInt(budget.maxAttemptFeeLamports)
      )
        throw Error();
      const funds = await treasuryCoverage(r, config, budget);
      if (!funds.fullyFunded) throw Error();
      return {
        registry: registry.address,
        registryHash: registry.registryHash,
        mappingVersion: mapping.mappingVersion,
        funds,
        launchSignatureVerified: true,
      };
    },
  );
  await gate(
    "worker_settings",
    ["WORKER_SHARED_SECRET", "WORKER_INTERNAL_URL", "DATABASE_PATH"],
    "Check a private service URL, service credential, RPC quota and initialized owner-only .sqlite file.",
    async () => {
      if (!validServiceKey(env.WORKER_SHARED_SECRET)) throw Error();
      workerUrl(env.WORKER_INTERNAL_URL);
      meteredFetch(env.SOLANA_RPC_REQUESTS_PER_MINUTE);
      checkDatabaseFile(env.DATABASE_PATH!);
      return {
        privateService: true,
        privateDatabaseFile: true,
        schemaAndLaunch: "checked at worker startup",
      };
    },
  );
  await gate(
    "worker_signers",
    [
      ...pins,
      "PLANNER_KEYPAIR_PATH",
      "GRANT_TREASURY_KEYPAIR_PATH",
      "RELAYER_KEYPAIR_PATH",
    ],
    "Check three distinct private signer files against the authenticated launch budget.",
    async () => {
      const { budget } = await launch();
      for (const [path, expected] of [
        ["PLANNER_KEYPAIR_PATH", budget.planner],
        ["GRANT_TREASURY_KEYPAIR_PATH", budget.grantTreasury],
        ["RELAYER_KEYPAIR_PATH", budget.relayer],
      ])
        await signer(env[path]!, expected);
      return { keyMatch: true };
    },
  );
  await gate(
    "backup_settings",
    ["FOLIOCASH_BACKUP_KEY_PATH"],
    "Check the backup key and destination. Production requires off-volume storage and a separate restore rehearsal.",
    async () => checkBackupSettings(env),
  );
  for (const [gate, action] of [
    [
      "rpc_and_privy_allowances",
      "Verify quotas for the actual free accounts and test login on both wallet paths.",
    ],
    [
      "hosting",
      "Verify permanent free eligibility, private volume, restore, and measured monthly costs before deployment.",
    ],
    [
      "deployment_cost",
      "Verify the exact deployment artifact, upgrade authority and actual funding against the bootstrap report.",
    ],
  ])
    gates.push({ gate, status: "not_checked", action });
  return {
    checkedAt: new Date().toISOString(),
    scope:
      "Read-only readiness. Account reviews and release gates remain separate.",
    gates,
  };
}
if (import.meta.main) {
  const result = await preflight(process.env);
  console.log(JSON.stringify(result, null, 2));
  if (result.gates.some((g) => g.status === "blocked")) process.exitCode = 1;
}
