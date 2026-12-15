/** Local Solana devnet demo. Each mutating action has a separate explicit command. */
import { DevnetRpc } from "@foliocash/sdk";
import { readLaunch } from "@foliocash/service-auth";
import { checkLaunch } from "../../apps/worker/src/launch";
import { meteredFetch, type Env } from "../../apps/worker/src/runtime";
import {
  demoPaths,
  demoSigners,
  maxLamports,
  prepareDemo,
  readProfile,
} from "./profile";
import { fundDemo, planDemoFunding } from "./funding";
import { serveDemo } from "./service";

export function command(args: string[]) {
  const [action, dir, approval, limit] = args;
  if (action === "prepare" && args.length === 1) return { action };
  if (dir && action === "plan" && args.length === 2) return { action, dir };
  if (dir && /^[a-f0-9]{64}$/.test(approval)) {
    if (action === "fund" && args.length === 4 && limit === maxLamports)
      return { action, dir, approval, limit };
    if ((action === "start" || action === "resume") && args.length === 3)
      return { action, dir, approval };
    if (
      (action === "sales-only" || action === "repeat-once") &&
      args.length === 5 &&
      /^[a-f0-9]{64}$/.test(limit) &&
      limit !== approval
    ) {
      const until = Date.parse(args[4]);
      if (
        Number.isSafeInteger(until) &&
        new Date(until).toISOString() === args[4]
      )
        return {
          action,
          dir,
          approval,
          sales: {
            scope: limit,
            until,
            ...(action === "repeat-once" ? { repeat: true } : {}),
          },
        };
    }
  }
  throw Error("Invalid local demo command");
}

export function demoRpc(env: Env) {
  if (
    env.NEXT_PUBLIC_SOLANA_CLUSTER !== "devnet" ||
    !env.SOLANA_RPC_URL ||
    !/^https:\/\/devnet\.helius-rpc\.com\/\?api-key=[A-Za-z0-9_-]{1,256}$/.test(
      env.SOLANA_RPC_URL,
    )
  )
    throw Error("Expected the configured devnet RPC");
  return new DevnetRpc(env.SOLANA_RPC_URL, {
    fetch: meteredFetch(env.SOLANA_RPC_REQUESTS_PER_MINUTE),
    timeoutMs: 8000,
  });
}

export function demoEnv(env: Env, action: string) {
  const keys = [
    "FOLIOCASH_PROGRAM_ID",
    "FOLIOCASH_BOOTSTRAP_AUTHORITY",
    "FOLIOCASH_TEST_RESERVE_OWNER",
    "NEXT_PUBLIC_SOLANA_CLUSTER",
    "SOLANA_RPC_URL",
    "SOLANA_RPC_REQUESTS_PER_MINUTE",
    ...(action === "fund" ? ["OWNER_KEYPAIR_PATH"] : []),
    ...(["start", "resume", "sales-only", "repeat-once"].includes(action)
      ? [
          "SOLANA_WS_URL",
          "PLANNER_KEYPAIR_PATH",
          "WORKER_SHARED_SECRET",
          "WORKER_INTERNAL_URL",
          "NEXT_PUBLIC_APP_URL",
          "NEXT_PUBLIC_PRIVY_APP_ID",
          "PRIVY_APP_SECRET",
          "COINGECKO_PRO_API_KEY",
          "COINGECKO_ACCESS_SOURCE",
        ]
      : []),
  ];
  return Object.fromEntries(keys.map((k) => [k, env[k]]));
}

async function main() {
  process.umask(0o077);
  const args = command(process.argv.slice(2));
  if (
    process.env.NODE_ENV === "production" ||
    process.env.CI ||
    process.env.RAILWAY_PROJECT_ID
  )
    throw Error("Local demo only");
  if (args.action === "prepare") return prepareDemo();
  const env = demoEnv(process.env, args.action);
  const rpc = demoRpc(env);
  const launch = await readLaunch(env, process.cwd());
  const profile = readProfile(
    args.dir!,
    launch,
    env.FOLIOCASH_TEST_RESERVE_OWNER!,
  );
  const { reserve, budget } = profile;
  const mapping = await checkLaunch(rpc, launch);
  if (args.action === "plan")
    return planDemoFunding(rpc, launch, reserve, budget);
  if (args.action === "fund") {
    // Verify the empty wallets can be used before committing any transfer.
    await demoSigners(profile);
    return fundDemo(rpc, launch, reserve, budget, {
      ...demoPaths(args.approval!),
      maxLamports: args.limit!,
      keyPath: env.OWNER_KEYPAIR_PATH!,
    });
  }
  await serveDemo(
    env,
    rpc,
    profile,
    mapping,
    args.approval!,
    args.action === "start" ? "initialize" : "resume",
    args.sales,
  );
}
if (import.meta.main) {
  try {
    const result = await main();
    if (result) console.log(JSON.stringify(result));
  } catch (e) {
    // RPC bodies, URLs, file paths and key material never belong in logs.
    const message = e instanceof Error ? e.message : "";
    console.error(
      /^(?:Insufficient reserve|Unexpected demo|Demo wallet history|Expected the configured devnet|Unverified demo funding|Demo payer history|Existing demo journal|Invalid local demo command)[A-Za-z .]*$/.test(
        message,
      )
        ? message
        : "Wallet demo paused. Check local configuration and the original journal before proceeding.",
    );
    process.exitCode = 1;
  }
}
