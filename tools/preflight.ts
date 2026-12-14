import { PrivyClient } from "@privy-io/node";
import {
  DevnetConfigSchema,
  LaunchBudgetSchema,
  registryRoles,
  U64Schema,
} from "@foliocash/contracts";
import {
  verifyDeployment,
  DevnetRpc,
  parseRpcJson,
  readLookupTable,
} from "@foliocash/sdk";
import {
  checkCoverage,
  CoinGeckoClient,
  parseBenchmarks,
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
      return { costs, config: await readFeeConfig(r) };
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
  const deployment = async () =>
    DevnetConfigSchema.parse(
      await Bun.file(need("FOLIOCASH_REGISTRY_PATH")).json(),
    );
  const paths = [
    "FOLIOCASH_REGISTRY_PATH",
    "FOLIOCASH_BENCHMARKS_PATH",
    "FOLIOCASH_LAUNCH_BUDGET_PATH",
  ];
  await gate(
    "deployment_and_funds",
    [...http, ...paths],
    "Confirm immutable registry, active lookup table, fixed benchmarks and finite treasuries.",
    async () => {
      const r = rpc(),
        config = await deployment();
      const registry = await verifyDeployment(r, config);
      const table = registry.clientMetadata?.lookupTableAddress;
      if (!table) throw Error();
      await readLookupTable(r, table, [
        registry.address,
        ...registryRoles(registry),
      ]);
      const mapping = parseBenchmarks(
        await Bun.file(need(paths[1])).json(),
        registry.sources.map((s) => s.mint),
      );
      const budget = LaunchBudgetSchema.parse(
        await Bun.file(need(paths[2])).json(),
      );
      const costs = await resources(r);
      if (
        BigInt(costs.lifecycleLamports) > BigInt(budget.lifecycleLamports) ||
        BigInt(costs.grantFeeAndRentLamports) >
          BigInt(budget.grantFeeAndRentLamports)
      )
        throw Error();
      const funds = await treasuryCoverage(r, config, budget);
      if (!funds.fullyFunded) throw Error();
      return {
        registry: registry.address,
        registryHash: registry.registryHash,
        mappingVersion: mapping.mappingVersion,
        funds,
      };
    },
  );
  await gate(
    "worker_settings",
    [
      "WORKER_SHARED_SECRET",
      "WORKER_INTERNAL_URL",
      "DATABASE_PATH",
      "PLANNER_KEYPAIR_PATH",
      "GRANT_TREASURY_KEYPAIR_PATH",
      "RELAYER_KEYPAIR_PATH",
    ],
    "Set private service configuration and three dedicated, distinct signer files.",
    async () => {
      if (need("WORKER_SHARED_SECRET").length < 32) throw Error();
      const paths = [
        "PLANNER_KEYPAIR_PATH",
        "RELAYER_KEYPAIR_PATH",
        "GRANT_TREASURY_KEYPAIR_PATH",
      ].map(need);
      if (
        new Set(paths).size !== 3 ||
        !(await Promise.all(paths.map((s) => Bun.file(s).exists()))).every(
          Boolean,
        )
      )
        throw Error();
      return { filesPresent: true, keyMatch: "checked at worker startup" };
    },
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
