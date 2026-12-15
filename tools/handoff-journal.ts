/** Local operator only. Never load worker signers, start a service, initialize
 * a second database, relocate a running writer or enable a restored copy. */
import { resolve } from "node:path";
import { HashSchema } from "@foliocash/contracts";
import { DevnetRpc } from "@foliocash/sdk";
import { readLaunch } from "@foliocash/service-auth";
import { deploymentId } from "../apps/worker/src/db";
import { inspectUnusedJournal } from "../apps/worker/src/attempt-ledger";
import { attemptStore } from "../apps/worker/src/attempt-store";
import { checkLaunch } from "../apps/worker/src/launch";
import { meteredFetch } from "../apps/worker/src/runtime";
import { readKey } from "./operations/backup";
import { checkOpening } from "./operations/opening-history";
import {
  applyHandoff,
  localHandoffFingerprint,
  reviewHandoff,
} from "./operations/journal-handoff";

export function handoffArgs(argv: string[]) {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const [operation, flag, output, approvalFlag, approval] = args;
  if (operation === "--check-source" && args.length === 1)
    return { operation } as const;
  if (
    flag === "--output" &&
    output?.startsWith("/") &&
    output.endsWith(".fcb")
  ) {
    if (
      (operation === "--review" || operation === "--local-fingerprint") &&
      args.length === 3
    )
      return { operation, output } as const;
    if (
      operation === "--apply" &&
      args.length === 5 &&
      approvalFlag === "--approval-sha256" &&
      HashSchema.safeParse(approval).success
    )
      return { operation, output, approval } as const;
  }
  throw Error("INVALID_ARGUMENTS");
}

export async function runHandoff(
  argv: string[],
  env: Record<string, string | undefined>,
) {
  const args = handoffArgs(argv);
  if (
    env.NODE_ENV === "production" ||
    !env.DATABASE_PATH ||
    !env.FOLIOCASH_BACKUP_DIR ||
    !env.FOLIOCASH_BACKUP_KEY_PATH ||
    (env.NEXT_PUBLIC_SOLANA_CLUSTER !== undefined &&
      env.NEXT_PUBLIC_SOLANA_CLUSTER !== "devnet")
  )
    throw Error("LOCAL_OPERATOR_SETTINGS_REQUIRED");
  const launch = await readLaunch(env, process.cwd());
  const openRpc = async () => {
    const rpc = new DevnetRpc(env.SOLANA_RPC_URL ?? "", {
      fetch: meteredFetch(env.SOLANA_RPC_REQUESTS_PER_MINUTE),
    });
    await checkLaunch(rpc, launch);
    return rpc;
  };
  const budget = launch.budget,
    id = deploymentId(budget);
  const databasePath = resolve(env.DATABASE_PATH),
    keyPath = env.FOLIOCASH_BACKUP_KEY_PATH;
  const source = attemptStore(
    { FOLIOCASH_BACKUP_DIR: env.FOLIOCASH_BACKUP_DIR },
    id,
  );
  if (args.operation === "--check-source") {
    const key = readKey(keyPath);
    try {
      const opening = await checkOpening(await openRpc(), launch);
      await inspectUnusedJournal(databasePath, budget, source, key);
      return {
        status: "source_unused",
        deployment: id,
        ...opening,
        destination: "not_checked",
      };
    } finally {
      key.fill(0);
    }
  }
  // Deliberately disjoint from the local source settings. No automatic
  // fallback between these stores is permitted in application startup.
  const target = attemptStore(
    {
      NODE_ENV: "production",
      FOLIOCASH_BACKUP_S3_ENDPOINT: env.FOLIOCASH_BACKUP_S3_ENDPOINT,
      FOLIOCASH_BACKUP_S3_BUCKET: env.FOLIOCASH_BACKUP_S3_BUCKET,
      FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: env.FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID,
      FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY:
        env.FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY,
    },
    id,
  );
  const local = {
    source,
    target,
    budget,
    databasePath,
    keyPath,
    output: args.output,
  };
  if (args.operation === "--local-fingerprint")
    return localHandoffFingerprint(local);
  const rpc = await openRpc();
  const input = { ...local, verifyOpening: () => checkOpening(rpc, launch) };
  return args.operation === "--apply"
    ? applyHandoff(input, args.approval)
    : reviewHandoff(input);
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    console.log(
      JSON.stringify(
        await runHandoff(process.argv.slice(2), process.env),
        null,
        2,
      ),
    );
  } catch (e) {
    const reason =
      e instanceof Error && /^[A-Z_]{4,55}$/.test(e.message)
        ? e.message
        : "HANDOFF_UNVERIFIED";
    console.error(
      JSON.stringify({
        status: "blocked",
        reason,
        next: "Keep both writers stopped. Preserve the journal, every marker and the original archive.",
      }),
    );
    process.exitCode = 1;
  }
}
