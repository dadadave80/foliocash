/** Private one-off job. Read the signed launch subset, verify the mount identity
 * from procfs, then issue bounded provider reads. No journal or bucket I/O. */
import { readFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  AddressSchema,
  HashSchema,
  PositiveU64Schema,
  RegistryViewSchema,
  SignatureSchema,
  verifyRegistryHash,
} from "@foliocash/contracts";
import { z } from "zod";
import {
  CoinGeckoClient,
  checkCoverage,
} from "../../packages/planner/src/data/coingecko";
import {
  REFERENCES,
  TOKEN_PRICE_ENDPOINT,
} from "../../packages/planner/src/data/provenance";
import { verifiedVolume } from "./volume-target";
import { unexpectedSetupVariables } from "./volume-environment";
import { probeHostRpc } from "./probe-host-rpc";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
export const pin = HashSchema.refine((s) => !/^0+$/.test(s));
export const providerInput = z.strictObject({
  registry: RegistryViewSchema.refine(verifyRegistryHash),
  transaction: z.strictObject({
    signature: SignatureSchema.refine((s) => s !== "1".repeat(64)),
    slot: PositiveU64Schema,
    planner: AddressSchema,
  }),
  accessSource: z.literal("long-tail-2026"),
});
const storage = [
  "FOLIOCASH_BACKUP_S3_ENDPOINT",
  "FOLIOCASH_BACKUP_S3_BUCKET",
  "FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID",
  "FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY",
];
const required = [
  ...storage,
  "SOLANA_RPC_URL",
  "SOLANA_WS_URL",
  "COINGECKO_PRO_API_KEY",
];
// Permit an unset endpoint represented by an empty string in this job only.
// Neither historical empty-field counts nor the RAILWAY_ prefix identify it.
const optionalEndpoints = new Set([
  "RAILWAY_PUBLIC_DOMAIN",
  "RAILWAY_STATIC_URL",
  "RAILWAY_TCP_PROXY_DOMAIN",
  "RAILWAY_TCP_PROXY_PORT",
  "RAILWAY_TCP_APPLICATION_PORT",
  "RAILWAY_SERVICE_WEB_URL",
  "RAILWAY_SERVICE_WORKER_URL",
]);
type Env = Record<string, string | undefined>;

// Only a fixed check name can leave this process. Do not return variable names,
// credentials, lengths, validation details or exception messages.
type WorkerCheck =
  | "worker_volume"
  | "worker_identity"
  | "worker_extra_setting"
  | "worker_extra_empty_setting"
  | "backup_target"
  | "backup_access_id"
  | "backup_secret"
  | "backup_reference"
  | "helius_http"
  | "helius_ws"
  | "helius_pair"
  | "coingecko_key"
  | "worker_cleanup";

function providers(
  env: Env,
  mounts: string,
  uid: number | undefined,
  target: string,
  bucket: string,
  checking: (check: WorkerCheck) => void,
) {
  checking("worker_volume");
  verifiedVolume(env, mounts, target);
  checking("worker_identity");
  z.uuid().parse(env.RAILWAY_DEPLOYMENT_ID);
  if (
    uid === undefined ||
    !Number.isSafeInteger(uid) ||
    uid <= 0 ||
    env.RAILWAY_ENVIRONMENT !== "production" ||
    env.RAILWAY_ENVIRONMENT_NAME !== env.RAILWAY_ENVIRONMENT
  )
    throw Error();

  checking("worker_extra_setting");
  const extras = unexpectedSetupVariables(env, true);
  const unknown = extras.filter((n) => !required.includes(n));
  if (
    unknown.length > 1 ||
    unknown.some((name) => !optionalEndpoints.has(name) || env[name] !== "")
  ) {
    if (unknown.every((n) => env[n] === ""))
      checking("worker_extra_empty_setting");
    throw Error();
  }
  function setting(name: string) {
    const value = env[name];
    if (
      !extras.includes(name) ||
      typeof value !== "string" ||
      !/^[!-~]{1,512}$/.test(value)
    )
      throw Error();
    if (storage.includes(name) && /^\$\{\{.*\}\}$/.test(value)) {
      checking("backup_reference");
      throw Error();
    }
    return value;
  }

  checking("backup_target");
  if (
    sha(
      JSON.stringify([
        "FolioCash:storage-target:v1",
        setting("FOLIOCASH_BACKUP_S3_ENDPOINT"),
        setting("FOLIOCASH_BACKUP_S3_BUCKET"),
      ]),
    ) !== bucket
  )
    throw Error();
  checking("backup_access_id");
  setting("FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID");
  checking("backup_secret");
  setting("FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY");

  checking("helius_http");
  const http = setting("SOLANA_RPC_URL");
  if (
    !/^https:\/\/devnet\.helius-rpc\.com\/\?api-key=[A-Za-z0-9_-]{1,256}$/.test(
      http,
    )
  )
    throw Error();
  checking("helius_ws");
  const ws = setting("SOLANA_WS_URL");
  if (
    !/^wss:\/\/devnet\.helius-rpc\.com\/\?api-key=[A-Za-z0-9_-]{1,256}$/.test(
      ws,
    )
  )
    throw Error();
  checking("helius_pair");
  if (ws !== "wss:" + http.slice(6)) throw Error();
  checking("coingecko_key");
  const key = setting("COINGECKO_PRO_API_KEY");
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(key)) throw Error();
  checking("worker_cleanup");
  for (const name of extras) delete env[name];
  if (extras.some((name) => env[name] !== undefined)) throw Error();
  return { http, ws, key };
}

const priceUrl =
  TOKEN_PRICE_ENDPOINT +
  "?" +
  new URLSearchParams({
    contract_addresses: REFERENCES.map((r) => r.mint).join(","),
    vs_currencies: "usd",
    include_last_updated_at: "true",
    precision: "full",
  });
const reads = ["https://pro-api.coingecko.com/api/v3/key", priceUrl];
// Bound the full response stream, including body reads and cancellation.
async function within<T>(request: Promise<T>, ms: number) {
  let alarm: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        alarm = setTimeout(() => reject(Error()), ms);
      }),
    ]);
  } finally {
    clearTimeout(alarm!);
  }
}
type Probe = {
  priceTimeoutMs?: number;
  args: string[];
  input: string;
  env: Env;
  mounts: string;
  uid: number | undefined;
  rpc?: typeof probeHostRpc;
  send?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
};
export async function probeHost({
  args,
  input,
  env,
  mounts,
  uid,
  rpc = probeHostRpc,
  send = fetch,
  now = Date.now,
  priceTimeoutMs = 6500,
}: Probe) {
  let stage = "input";
  try {
    const [target, bucket, expected] = z.tuple([pin, pin, pin]).parse(args);
    if (
      !Number.isSafeInteger(priceTimeoutMs) ||
      priceTimeoutMs < 1 ||
      priceTimeoutMs > 6500 ||
      new Set(args).size !== 3 ||
      input.length > 16384 ||
      sha(input) !== expected
    )
      throw Error();
    const launch = providerInput.parse(JSON.parse(input));
    if (JSON.stringify(launch) !== input) throw Error();
    const { http, ws, key } = providers(
      env,
      mounts,
      uid,
      target,
      bucket,
      (check) => {
        stage = check;
      },
    );
    stage = "devnet";
    const slots = z
      .strictObject({
        registrySlot: PositiveU64Schema,
        scanSlot: PositiveU64Schema,
        wsSlot: PositiveU64Schema,
        historySlot: z.literal(launch.transaction.slot),
        subscriptions: z.literal(12),
        plannerScanEmpty: z.literal(true),
      })
      .parse(await rpc(http, ws, launch.registry, launch.transaction));
    stage = "allowance";
    let count = 0;
    const client = new CoinGeckoClient(key, {
      accessSource: launch.accessSource,
      now,
      fetch: async (url, init) => {
        if (
          url !== reads[count++] ||
          init.method !== undefined ||
          init.body !== undefined ||
          init.redirect !== "error" ||
          !init.signal
        )
          throw Error();
        const res = await send(url, { ...init, credentials: "omit" });
        if (
          res.redirected ||
          res.status !== 200 ||
          (res.url && res.url !== url)
        )
          throw Error();
        return res;
      },
    });
    const quota = await within(client.usage(), priceTimeoutMs);
    if (!("accessSource" in quota)) throw Error();
    client.requireCredit();
    stage = "coverage";
    const rows = await within(checkCoverage(client), priceTimeoutMs);
    client.requireCredit();
    if (count !== 2 || rows.length !== 3) throw Error();
    return {
      status: "providers_checked" as const,
      installationTargetSha256: target,
      inputSha256: expected,
      ...slots,
      sponsoredAllowance: true,
      prices: rows.map(({ symbol, providerUpdatedAt, fetchedAt }) => ({
        symbol,
        providerUpdatedAt,
        fetchedAt,
      })),
      rpcReads: 4,
      priceServiceReads: count,
    };
  } catch {
    // No provider payload, URL, credential, stack trace or customer data.
    return { status: "providers_unconfirmed" as const, stage };
  }
}

if (import.meta.main) {
  // Emit one finite result even when a transport refuses to close.
  function finish(result: { status: string; stage?: string }) {
    writeSync(1, JSON.stringify(result) + "\n");
    process.exit(result.status === "providers_checked" ? 0 : 1);
  }
  setTimeout(
    () => finish({ status: "providers_unconfirmed", stage: "timeout" }),
    65_000,
  );
  try {
    const result = await probeHost({
      args: process.argv.slice(2),
      input: readFileSync("/app/probe.json", "utf8"),
      env: process.env,
      mounts: readFileSync("/proc/self/mountinfo", "utf8"),
      uid: process.getuid?.(),
    });
    finish(result);
  } catch {
    finish({ status: "providers_unconfirmed", stage: "initialization" });
  }
}
