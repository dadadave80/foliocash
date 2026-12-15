import { PrivyClient } from "@privy-io/node";
import { DevnetRpc } from "@foliocash/sdk";
import {
  checkPrivySettings,
  type PrivyIssue,
  readLaunch,
  validServiceKey,
  workerUrl,
} from "@foliocash/service-auth";
import { checkLaunch } from "../apps/worker/src/launch";
import { signer, meteredFetch } from "../apps/worker/src/runtime";
import { deploymentId } from "../apps/worker/src/db";
import { inspectUnusedJournal } from "../apps/worker/src/attempt-ledger";
import { attemptStore } from "../apps/worker/src/attempt-store";
import { readKey } from "./operations/backup";
import { checkBackupSettings } from "./backup-db";
import {
  checkCoverage,
  CoinGeckoClient,
  PlannerError,
  type AnalystQuota,
} from "@foliocash/planner";
import {
  readFeeConfig,
  resources,
  treasuryCoverage,
} from "./bootstrap/funding";
import { DiscoveryUnavailable, probeRpc } from "./probe-rpc";
import { z } from "zod";

type Env = Record<string, string | undefined>;
type Gate = {
  gate: string;
  status: "passed" | "blocked" | "not_checked";
  missing?: string[];
  evidence?: unknown;
  action?: string;
};
class PrivySettingsError extends Error {
  constructor(readonly issues: PrivyIssue[]) {
    super("Privy application settings require review");
  }
}
class LaunchBundleError extends Error {}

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
        e instanceof LaunchBundleError
          ? "LAUNCH_BUNDLE_UNAVAILABLE_OR_INVALID"
          : e instanceof DiscoveryUnavailable
            ? "FILTERED_PROGRAM_SCAN_FAILED"
            : e instanceof PlannerError
              ? e.code
              : e instanceof Error && "code" in e && e.code === "WRONG_CLUSTER"
                ? "WRONG_CLUSTER"
                : "CHECK_FAILED";
      gates.push({
        gate: name,
        status: "blocked",
        action,
        evidence:
          e instanceof PrivySettingsError
            ? { reason: "PRIVY_SETTINGS", issues: e.issues }
            : { reason },
      });
    }
  };
  const http = ["SOLANA_RPC_URL"],
    cg = ["COINGECKO_PRO_API_KEY"];
  const rpc = () => new DevnetRpc(need(http[0]));
  await gate(
    "rpc",
    [...http, "SOLANA_WS_URL"],
    "Use devnet HTTPS with getProgramAccounts and transaction history, plus WSS slot, program and account subscriptions.",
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
  // Share one usage read and never request prices after a failed allowance check.
  let client: CoinGeckoClient | undefined;
  let allowance: Promise<AnalystQuota> | undefined;
  const provider = () => (client ??= CoinGeckoClient.fromEnvironment(env));
  const usage = () => (allowance ??= provider().usage());
  await gate(
    "analyst",
    cg,
    "Check Analyst API access and timestamps for JUP, JTO and BONK.",
    async () => {
      await usage();
      const prices = await checkCoverage(provider());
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
    "Check Analyst access, sponsorship if applicable, and remaining credits.",
    async () => {
      const observed = await usage();
      provider().requireCredit();
      return observed;
    },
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
      const readiness = checkPrivySettings(app, appId, origin);
      if (!readiness.ok) throw new PrivySettingsError(readiness.issues);
      return readiness.evidence;
    },
  );
  const pins = ["FOLIOCASH_PROGRAM_ID", "FOLIOCASH_BOOTSTRAP_AUTHORITY"];
  // Verify the same bundle for funding and worker roles. Never echo a local
  // filename, key, or provider's error text in a public readiness report.
  let bundle: ReturnType<typeof readLaunch> | undefined;
  const launch = () =>
    (bundle ??= readLaunch(env, process.cwd()).catch(() => {
      throw new LaunchBundleError();
    }));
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
    [
      "WORKER_SHARED_SECRET",
      "WORKER_INTERNAL_URL",
      "DATABASE_PATH",
      "FOLIOCASH_BACKUP_KEY_PATH",
      ...pins,
    ],
    "Check the private service, RPC quota, unused journal and signing marker against the signed launch with the worker stopped.",
    async () => {
      if (!validServiceKey(env.WORKER_SHARED_SECRET)) throw Error();
      workerUrl(env.WORKER_INTERNAL_URL);
      meteredFetch(env.SOLANA_RPC_REQUESTS_PER_MINUTE);
      const { budget } = await launch();
      const journal = deploymentId(budget);
      const store = attemptStore(env, journal);
      const key = readKey(env.FOLIOCASH_BACKUP_KEY_PATH!);
      try {
        await inspectUnusedJournal(env.DATABASE_PATH!, budget, store, key);
      } finally {
        key.fill(0);
      }
      return {
        privateService: true,
        privateDatabaseFile: true,
        deploymentId: journal,
        schemaAndLaunch: true,
        attemptHistory: "unused",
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
