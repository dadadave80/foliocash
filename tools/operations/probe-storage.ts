/** Local operator only. This checks conditional object creation before any
 * journal handoff. It cannot establish bucket privacy, retention or billing. */
import { createHash, randomBytes } from "node:crypto";
import { attemptStore } from "../../apps/worker/src/attempt-store";

type Environment = Record<string, string | undefined>;
const hash = (items: unknown[]) =>
  createHash("sha256").update(JSON.stringify(items), "utf8").digest("hex");

export function storageProbeTarget(env: Environment) {
  if (
    env.NODE_ENV === "production" ||
    env.RAILWAY_DEPLOYMENT_ID ||
    env.RAILWAY_SERVICE_ID ||
    env.GITHUB_ACTIONS === "true"
  )
    throw Error("LOCAL_OPERATOR_REQUIRED");

  // Never forward the source directory, database, backup key or generic
  // cloud settings. Review must not even construct an S3 client.
  const settings = {
    NODE_ENV: "production",
    FOLIOCASH_BACKUP_S3_ENDPOINT: env.FOLIOCASH_BACKUP_S3_ENDPOINT,
    FOLIOCASH_BACKUP_S3_BUCKET: env.FOLIOCASH_BACKUP_S3_BUCKET,
    FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: env.FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID,
    FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY:
      env.FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY,
  };
  const endpoint = settings.FOLIOCASH_BACKUP_S3_ENDPOINT,
    bucket = settings.FOLIOCASH_BACKUP_S3_BUCKET;
  if (
    endpoint !== "https://t3.storageapi.dev" ||
    !bucket ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !Object.values(settings).every(
      (v) => typeof v === "string" && /^[!-~]+$/.test(v),
    )
  )
    throw Error("RAILWAY_BUCKET_SETTINGS_REQUIRED");

  // Lowercase SHA-256 of the exact UTF-8 compact JSON array below. Never
  // hash credentials into the public approval value.
  const targetSha256 = hash(["FolioCash:storage-target:v1", endpoint, bucket]);
  return { settings, bucket, targetSha256 };
}

export async function runStorageProbe(
  argv: string[],
  env: Environment,
  makeStore: typeof attemptStore = attemptStore,
) {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const review = args.length === 1 && args[0] === "--review";
  if (
    !review &&
    !(
      args.length === 3 &&
      args[0] === "--probe-private-store" &&
      args[1] === "--target-sha256" &&
      /^[0-9a-f]{64}$/.test(args[2])
    )
  )
    throw Error("INVALID_ARGUMENTS");
  const { settings, bucket, targetSha256 } = storageProbeTarget(env);
  if (review)
    return {
      status: "review" as const,
      targetSha256,
      requestsMade: 0,
      planned: {
        lists: 3,
        gets: 3,
        conditionalPuts: 2,
        deletes: 0,
        syntheticObjectsRetained: 1,
        bytesPerObject: 64,
      },
      conditionalCreate: "not_checked",
    };
  if (args[2] !== targetSha256) throw Error("TARGET_DIGEST_MISMATCH");

  let stage = "CREATE_SYNTHETIC_SCOPE";
  try {
    // Neither the caller nor the environment can select an attempt prefix.
    const id = createHash("sha256")
      .update("FolioCash:storage-probe:v1:")
      .update(randomBytes(32))
      .digest("hex");
    const value = randomBytes(32).toString("hex");
    const conflict = randomBytes(32).toString("hex");
    if (value === conflict) throw Error();
    const store = makeStore(settings, id);
    if (
      store.offVolume !== true ||
      store.scope !== hash(["foliocash-attempts-v1", id, true, bucket])
    )
      throw Error();

    stage = "CHECK_EMPTY";
    if ((await store.isEmpty()) !== true) throw Error();
    stage = "FIRST_WRITE";
    if ((await store.create(0, value)) !== true) throw Error();
    stage = "FIRST_READBACK";
    if ((await store.get(0)) !== value || (await store.highest()) !== 0)
      throw Error();
    stage = "REJECT_OVERWRITE";
    if ((await store.create(0, conflict)) !== false) throw Error();
    stage = "FINAL_READBACK";
    if ((await store.highest()) !== 0 || (await store.get(0)) !== value)
      throw Error();
    return {
      status: "verified" as const,
      targetSha256,
      conditionalCreate: "verified",
      conflictingWrite: "rejected",
      syntheticObjectsRetained: 1,
      bytesPerObject: 64,
    };
  } catch {
    // Errors may contain live presigned URLs. Never expose the provider
    // response, retry an ambiguous write, overwrite or delete anything.
    throw Error("STORAGE_PROBE_BLOCKED_" + stage);
  }
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(
        await runStorageProbe(process.argv.slice(2), process.env),
        null,
        2,
      ),
    );
  } catch (error) {
    const reason =
      error instanceof Error &&
      /^(?:INVALID_ARGUMENTS|LOCAL_OPERATOR_REQUIRED|RAILWAY_BUCKET_SETTINGS_REQUIRED|TARGET_DIGEST_MISMATCH|STORAGE_PROBE_BLOCKED_[A-Z_]+)$/.test(
        error.message,
      )
        ? error.message
        : "STORAGE_PROBE_UNVERIFIED";
    console.error(JSON.stringify({ status: "blocked", reason }));
    process.exitCode = 1;
  }
}
