/** Standalone non-root diagnostic. No network, volume or provider client. */
import { unexpectedSetupVariables } from "./volume-environment";
import { installationTarget } from "./volume-target";

const serviceSettings = [
  "FOLIOCASH_BACKUP_S3_ENDPOINT",
  "FOLIOCASH_BACKUP_S3_BUCKET",
  "FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID",
  "FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY",
  "SOLANA_RPC_URL",
  "SOLANA_WS_URL",
  "COINGECKO_PRO_API_KEY",
];

const systemNames = new Set([
  "_",
  "CI",
  "HOST",
  "OLDPWD",
  "SHLVL",
  "NODE_VERSION",
  "NODE_OPTIONS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "XDG_CACHE_HOME",
  "LD_LIBRARY_PATH",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
]);
const withheld = { status: "withheld" } as const;

export function inspectEmptySettings(
  env: Record<string, string | undefined>,
  expected: string,
  uid: number | undefined,
) {
  try {
    // Drop all seven by name before inspecting values, even if a seal rendered
    // as an empty string. This only affects the isolated process.
    const complete = serviceSettings.every((k) => Object.hasOwn(env, k));
    for (const k of serviceSettings) delete env[k];
    if (serviceSettings.some((k) => Object.hasOwn(env, k))) return withheld;
    if (
      uid === undefined ||
      !Number.isSafeInteger(uid) ||
      uid <= 0 ||
      env.NODE_ENV !== "production" ||
      env.RAILWAY_SERVICE_NAME !== "worker" ||
      env.RAILWAY_ENVIRONMENT !== "production" ||
      env.RAILWAY_ENVIRONMENT_NAME !== "production" ||
      env.RAILWAY_VOLUME_MOUNT_PATH !== "/data" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
        env.RAILWAY_DEPLOYMENT_ID ?? "",
      ) ||
      installationTarget(
        env.RAILWAY_PROJECT_ID ?? "",
        env.RAILWAY_ENVIRONMENT_ID ?? "",
        env.RAILWAY_SERVICE_ID ?? "",
        env.RAILWAY_VOLUME_NAME ?? "",
        env.RAILWAY_VOLUME_ID ?? "",
      ) !== expected
    )
      return withheld;

    const extras = unexpectedSetupVariables(env, true);
    if (extras.some((k) => env[k] !== "")) return withheld;
    if (!complete) return { status: "missing_service_setting" } as const;
    const names = extras
      .filter(
        (k) =>
          systemNames.has(k) || /^(RAILWAY|BUN)_[A-Z][A-Z0-9_]{0,50}$/.test(k),
      )
      .sort()
      .slice(0, 4);
    return {
      status: "empty_settings",
      installationTargetSha256: expected,
      names,
      withheldCount: extras.length - names.length,
    } as const;
  } catch {
    return withheld;
  }
}

if (import.meta.main) {
  const [flag, expected, ...extra] = process.argv.slice(2);
  const result =
    flag === "--target-sha256" && expected && !extra.length
      ? inspectEmptySettings(process.env, expected, process.getuid?.())
      : withheld;
  console.log(JSON.stringify(result));
  if (result.status !== "empty_settings") process.exitCode = 1;
}
