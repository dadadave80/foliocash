import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { Keypair } from "@solana/web3.js";
import { DevnetRpc, type RpcFetch } from "@foliocash/sdk";
import { CoinGeckoClient } from "@foliocash/planner";
import {
  readLaunch,
  privyProvider,
  validServiceKey,
} from "@foliocash/service-auth";
import { backupIfDue, checkBackupSettings } from "../../../tools/backup-db";
import { privateDirectory, readKey } from "../../../tools/operations/backup";
import { verifiedVolume } from "../../../tools/operations/volume-target";
import { attemptStore } from "./attempt-store";
import { deploymentId, provisionedLaunch } from "./db";
import { checkLaunch } from "./launch";
import { Jobs } from "./jobs";
import { Markets } from "./market";
import { PlannerLoop } from "./planner-loop";
import {
  deploymentDigest,
  journalDigest,
  requiresExport,
  missingExportPin,
} from "./release-export";
import type { WorkerApi } from "./api";

export type Env = Record<string, string | undefined>;
const rpcRequirements = [
  "SOLANA_RPC_URL",
  "FOLIOCASH_PROGRAM_ID",
  "FOLIOCASH_BOOTSTRAP_AUTHORITY",
  "DATABASE_PATH",
  "FOLIOCASH_BACKUP_KEY_PATH",
];
const runtimeRequirements = [
  ...rpcRequirements,
  "SOLANA_WS_URL",
  "WORKER_SHARED_SECRET",
  "NEXT_PUBLIC_PRIVY_APP_ID",
  "PRIVY_APP_SECRET",
  "COINGECKO_PRO_API_KEY",
  "PLANNER_KEYPAIR_PATH",
  "GRANT_TREASURY_KEYPAIR_PATH",
  "RELAYER_KEYPAIR_PATH",
];
// Never fall back to an unfenced first journal when both the database
// override and the approved export pin were omitted on the host.
export function missingSettings(env: Env, init = false) {
  const missing = (init ? rpcRequirements : runtimeRequirements).filter(
    (k) => !env[k]?.trim(),
  );
  if (!init && missingExportPin(env))
    missing.push("FOLIOCASH_RESUME_EXPORT_SHA256");
  return missing;
}
export async function signer(path: string, expected: string) {
  if (!isAbsolute(path)) throw Error("An absolute signer path is required");
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid?.() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o077) !== 0 ||
    !relative(realpathSync("."), realpathSync(path)).startsWith("../") ||
    stat.size > 1024
  )
    throw Error("Use a private signer file outside the checkout");
  const secret: unknown = await Bun.file(path).json();
  if (
    !Array.isArray(secret) ||
    secret.length !== 64 ||
    !secret.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)
  )
    throw Error("Invalid signer");
  const key = Keypair.fromSecretKey(Uint8Array.from(secret));
  secret.fill(0);
  if (key.publicKey.toBase58() !== expected)
    throw Error("Worker signer differs from launch");
  return key;
}
/** Sliding window shared by scheduler and API. Never follow a provider redirect. */
export function meteredFetch(
  raw: string | undefined,
  send: RpcFetch = fetch,
  now = Date.now,
): RpcFetch {
  const setting = raw ?? "180";
  if (!/^[1-9][0-9]{0,3}$/.test(setting))
    throw Error("Invalid Solana request budget");
  const limit = Number(setting);
  let timestamps: number[] = [];
  let throttledUntil = 0;
  return async (url, init) => {
    const t = now();
    timestamps = timestamps.filter((x) => x > t - 60000);
    if (t < throttledUntil || timestamps.length >= limit)
      throw Error("RPC quota paused");
    timestamps.push(t);
    const result = await send(url, { ...init, redirect: "error" });
    if (result.status === 429) {
      const after = result.headers.get("retry-after") ?? "";
      const wait = /^[0-9]{1,6}$/.test(after) ? Number(after) * 1000 : 60000;
      throttledUntil = t + Math.max(15000, wait);
    }
    return result;
  };
}
async function settings(env: Env, init = false) {
  if (
    missingSettings(env, init).length ||
    (env.NEXT_PUBLIC_SOLANA_CLUSTER !== undefined &&
      env.NEXT_PUBLIC_SOLANA_CLUSTER !== "devnet")
  )
    throw Error("Missing devnet settings");
  const launch = await readLaunch(env, process.cwd());
  if (
    !init &&
    deploymentId(launch.budget) === provisionedLaunch &&
    !env.FOLIOCASH_RESUME_EXPORT_SHA256
  )
    throw Error("The provisioned launch requires a verified release export");
  const rpc = new DevnetRpc(env.SOLANA_RPC_URL!, {
    fetch: meteredFetch(env.SOLANA_RPC_REQUESTS_PER_MINUTE),
    timeoutMs: 8_000,
  });
  const mapping = await checkLaunch(rpc, launch);
  return { rpc, launch, mapping, databasePath: resolve(env.DATABASE_PATH!) };
}

async function connectAttempts(
  jobs: Jobs,
  env: Env,
  mode: "initialize" | "resume",
) {
  const key = readKey(env.FOLIOCASH_BACKUP_KEY_PATH ?? "");
  try {
    const store = attemptStore(env, deploymentId(jobs.budget));
    await jobs.connectAttempts(store, key, mode);
  } finally {
    key.fill(0);
  }
}
export async function initialize(env: Env) {
  if (env.FOLIOCASH_RESUME_EXPORT_SHA256 !== undefined)
    throw Error("A release export requires the existing journal");
  const {
    rpc,
    launch: { budget, report },
    databasePath,
  } = await settings(env, true);
  const boot = new Set(
    (report.transactions as { signature: string }[]).map((t) => t.signature),
  );
  // A previously used fee payer must never get a second, empty budget.
  for (const role of [budget.grantTreasury, budget.relayer]) {
    const history = await rpc.request("getSignaturesForAddress", [
      role,
      { commitment: "confirmed", limit: 100 },
    ]);
    if (
      !Array.isArray(history) ||
      !history.length ||
      history.some((t) => !boot.has(t.signature))
    )
      throw Error(
        "Operator history requires reconciliation before provisioning",
      );
  }
  checkBackupSettings(env);
  const jobs = new Jobs(databasePath, budget, "initialize");
  try {
    await connectAttempts(jobs, env, "initialize");
  } finally {
    jobs.close();
  }
}

export function resumeWorkerExport(
  jobs: Jobs,
  env: Env,
  mounts: string,
  uid: number | undefined,
) {
  if (uid === undefined || !Number.isSafeInteger(uid) || uid <= 0)
    throw Error("Private release worker required");
  jobs.resumeExport(
    env.FOLIOCASH_RESUME_EXPORT_SHA256 ?? "",
    journalDigest(env.DATABASE_PATH ?? ""),
    deploymentDigest(env.RAILWAY_DEPLOYMENT_ID ?? ""),
    (target) => verifiedVolume(env, mounts, target),
  );
}

export async function runtime(env: Env): Promise<WorkerApi> {
  if (!validServiceKey(env.WORKER_SHARED_SECRET))
    throw Error("Invalid service key");
  const { rpc, launch, mapping, databasePath } = await settings(env);
  const { budget, config } = launch;
  const [planner, relayer, treasury] = await Promise.all([
    signer(env.PLANNER_KEYPAIR_PATH!, budget.planner),
    signer(env.RELAYER_KEYPAIR_PATH!, budget.relayer),
    signer(env.GRANT_TREASURY_KEYPAIR_PATH!, budget.grantTreasury),
  ]);
  const appId = env.NEXT_PUBLIC_PRIVY_APP_ID!;
  const provider = privyProvider(appId, env.PRIVY_APP_SECRET!);
  const cg = CoinGeckoClient.fromEnvironment(env);
  const jobs = new Jobs(databasePath, budget);
  try {
    if (requiresExport(env) || deploymentId(budget) === provisionedLaunch) {
      const dir = dirname(databasePath);
      if (databasePath !== env.DATABASE_PATH || privateDirectory(dir) !== dir)
        throw Error("Private release journal required");
      resumeWorkerExport(
        jobs,
        env,
        readFileSync("/proc/self/mountinfo", "utf8"),
        process.getuid?.(),
      );
    }
    jobs.assertWritable();
    await connectAttempts(jobs, env, "resume");
    const markets = new Markets(jobs, rpc, config, {
      references: () => cg.observations(mapping),
      research: (index) => cg.research(index),
    });
    markets.health.operationalPause =
      "Launch and backup checks are in progress.";
    let first = true;
    const loop = new PlannerLoop(
      markets,
      { planner, relayer, treasury },
      env.SOLANA_WS_URL,
      async () => {
        jobs.assertWritable();
        if (!first) await checkLaunch(rpc, launch);
        first = false;
        const receipt = await backupIfDue({ databasePath, budget, env });
        if (
          receipt.status === "disabled" ||
          (!receipt.offVolume && env.NODE_ENV === "production")
        )
          throw Error("No verified backup destination");
      },
    );
    return { loop, provider, appId };
  } catch (e) {
    jobs.close();
    throw e;
  }
}
