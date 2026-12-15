/** Diagnostic only, after verifying zero custom, shared and sealed settings.
 * Report bounded platform field names. Never access the volume or log values. */
import { installationTarget } from "./volume-target";
import { unexpectedSetupVariables } from "./volume-environment";

const withheld = (phase: string) => ({ status: "withheld", phase }) as const;

export function runtimeField(
  env: Record<string, string | undefined>,
  expected: string,
  uid: number | undefined,
) {
  if (!/^[0-9a-f]{64}$/.test(expected)) return withheld("arguments");
  if (uid === undefined || !Number.isSafeInteger(uid) || uid <= 0)
    return withheld("user");
  let target: string;
  try {
    target = installationTarget(
      env.RAILWAY_PROJECT_ID ?? "",
      env.RAILWAY_ENVIRONMENT_ID ?? "",
      env.RAILWAY_SERVICE_ID ?? "",
      env.RAILWAY_VOLUME_NAME ?? "",
      env.RAILWAY_VOLUME_ID ?? "",
    );
  } catch {
    return withheld("target_metadata");
  }
  if (env.RAILWAY_SERVICE_NAME !== "worker" || target !== expected)
    return withheld("target_match");
  if (env.NODE_ENV !== "production" || !env.RAILWAY_DEPLOYMENT_ID)
    return withheld("deployment");
  if (env.RAILWAY_VOLUME_MOUNT_PATH !== "/data") return withheld("mount_path");
  if (
    !env.RAILWAY_ENVIRONMENT ||
    env.RAILWAY_ENVIRONMENT !== env.RAILWAY_ENVIRONMENT_NAME
  )
    return withheld("environment");
  if (
    env.RAILWAY_PUBLIC_DOMAIN ||
    env.RAILWAY_STATIC_URL ||
    env.RAILWAY_RUN_UID ||
    env.RAILWAY_TCP_PROXY_DOMAIN ||
    env.RAILWAY_TCP_PROXY_PORT ||
    env.RAILWAY_TCP_APPLICATION_PORT
  )
    return withheld("privacy");
  // Compare nonempty names using precisely the same predicate as setup.
  const names = unexpectedSetupVariables(env);
  const railway = names.filter((n) => n.startsWith("RAILWAY_"));
  const platformNames = railway
    .filter((n) => /^RAILWAY_[A-Z][A-Z0-9_]{0,60}$/.test(n))
    .sort()
    .slice(0, 4);
  return {
    status: "platform_fields",
    installationTargetSha256: target,
    empty: unexpectedSetupVariables(env, true).length - names.length,
    unrelated: names.length - railway.length,
    unreported: railway.length - platformNames.length,
    platformNames,
  } as const;
}

if (import.meta.main) {
  try {
    const [flag, expected, ...other] = process.argv.slice(2);
    const result =
      flag !== "--target-sha256" || !expected || other.length
        ? withheld("arguments")
        : runtimeField(process.env, expected, process.getuid?.());
    console.log(JSON.stringify(result));
    if (result.status === "withheld") process.exitCode = 1;
  } catch {
    console.error(JSON.stringify(withheld("runtime")));
    process.exitCode = 1;
  }
}
