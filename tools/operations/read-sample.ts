/** One GET of an approved encrypted rehearsal sample. No live journal path,
 * decryption key, application code or direct access to volume files. */
import { createHash } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { downloadArchive, MAX_HANDOFF_BYTES } from "./download-archive";
import { unexpectedSetupVariables } from "./volume-environment";
import { verifiedVolume } from "./volume-target";

const providerNames = [
  "SOLANA_RPC_URL",
  "SOLANA_WS_URL",
  "COINGECKO_PRO_API_KEY",
];
const storageNames = [
  "FOLIOCASH_BACKUP_S3_ENDPOINT",
  "FOLIOCASH_BACKUP_S3_BUCKET",
  "FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID",
  "FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY",
];
type Env = Record<string, string | undefined>;

export function samplePins(args: string[]) {
  const [target, bucket, run, archive, size] = args;
  const pins = args.slice(0, 4);
  const bytes = Number(size);
  if (
    args.length !== 5 ||
    pins.some((s) => !/^[a-f0-9]{64}$/.test(s) || /^0+$/.test(s)) ||
    new Set(pins).size !== 4 ||
    !/^[1-9]\d{0,6}$/.test(size) ||
    bytes <= 44 ||
    bytes > MAX_HANDOFF_BYTES ||
    (bytes - 44) % 512 !== 0
  )
    throw Error("SAMPLE_PINS_REQUIRED");
  return { target, bucket, run, archive, bytes };
}

function remove(env: Env, names: string[]) {
  for (const n of names) delete env[n];
  if (names.some((n) => Object.hasOwn(env, n))) throw Error();
}

function storage(env: Env, expected: string) {
  // Drop unrelated provider settings by name without inspecting their values.
  const complete = providerNames.every((n) => Object.hasOwn(env, n));
  remove(env, providerNames);
  if (!complete) throw Error();
  if (env.RAILWAY_GIT_REPO_OWNER === "")
    remove(env, ["RAILWAY_GIT_REPO_OWNER"]);
  const extra = unexpectedSetupVariables(env, true);
  if (extra.length !== storageNames.length) throw Error();
  const [endpoint, bucket, accessKeyId, secretAccessKey] = storageNames.map(
    (name) => {
      const v = env[name];
      if (
        !extra.includes(name) ||
        !v ||
        !/^[!-~]{1,512}$/.test(v) ||
        /^\$\{\{.*\}\}$/.test(v)
      )
        throw Error();
      return v;
    },
  );
  remove(env, storageNames);
  if (
    endpoint !== "https://t3.storageapi.dev" ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    createHash("sha256")
      .update(JSON.stringify(["FolioCash:storage-target:v1", endpoint, bucket]))
      .digest("hex") !== expected
  )
    throw Error();
  return new Bun.S3Client({
    endpoint: "https://" + bucket + ".t3.storageapi.dev",
    region: "auto",
    virtualHostedStyle: true,
    accessKeyId,
    secretAccessKey,
    sessionToken: "",
    queueSize: 1,
    retry: 0,
  });
}

export async function readSample(
  args: string[],
  env: Env,
  mounts: string,
  uid: number | undefined,
) {
  let stage = "input";
  try {
    const { target, bucket, run, archive, bytes } = samplePins(args);
    stage = "worker";
    verifiedVolume(env, mounts, target);
    if (
      uid === undefined ||
      !Number.isSafeInteger(uid) ||
      uid <= 0 ||
      env.RAILWAY_ENVIRONMENT !== "production" ||
      env.RAILWAY_ENVIRONMENT_NAME !== "production" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
        env.RAILWAY_DEPLOYMENT_ID ?? "",
      )
    )
      throw Error();
    stage = "settings";
    const client = storage(env, bucket);
    stage = "read";
    const blob = await downloadArchive(
      client,
      "foliocash/rehearsals/v1/" + run + "/" + archive + ".fcb",
      archive,
      bytes,
    );
    if (blob.length !== bytes || blob.subarray(0, 8).toString() !== "FOLIOCB1")
      throw Error();
    return {
      status: "sample_read",
      installationTargetSha256: target,
      bucketTargetSha256: bucket,
      archiveSha256: archive,
      bytes,
      gets: 1,
    } as const;
  } catch {
    // Exceptions may contain a presigned URL or raw provider payload.
    return { status: "sample_unconfirmed", stage } as const;
  }
}

if (import.meta.main) {
  function finish(receipt: { status: string; stage?: string }) {
    writeSync(1, JSON.stringify(receipt) + "\n");
    process.exit(receipt.status === "sample_read" ? 0 : 1);
  }
  setTimeout(
    () => finish({ status: "sample_unconfirmed", stage: "timeout" }),
    20_000,
  );
  try {
    finish(
      await readSample(
        process.argv.slice(2),
        process.env,
        readFileSync("/proc/self/mountinfo", "utf8"),
        process.getuid?.(),
      ),
    );
  } catch {
    finish({ status: "sample_unconfirmed", stage: "initialization" });
  }
}
