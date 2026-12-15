/** One provider metadata *name* only. Run unprivileged, without service or
 * shared settings. Never log a value, enumerate files, or access the mount. */
import { installationTarget } from "./volume-target";
import { unexpectedSetupVariables } from "./volume-environment";

export function runtimeField(
  env: Record<string, string | undefined>,
  expected: string,
  uid: number | undefined,
) {
  if (
    !uid ||
    env.NODE_ENV !== "production" ||
    !env.RAILWAY_DEPLOYMENT_ID ||
    env.RAILWAY_SERVICE_NAME !== "worker" ||
    env.RAILWAY_VOLUME_MOUNT_PATH !== "/data" ||
    !env.RAILWAY_ENVIRONMENT ||
    env.RAILWAY_ENVIRONMENT !== env.RAILWAY_ENVIRONMENT_NAME ||
    installationTarget(
      env.RAILWAY_PROJECT_ID ?? "",
      env.RAILWAY_ENVIRONMENT_ID ?? "",
      env.RAILWAY_SERVICE_ID ?? "",
      env.RAILWAY_VOLUME_NAME ?? "",
      env.RAILWAY_VOLUME_ID ?? "",
    ) !== expected
  )
    throw Error("PRIVATE_TARGET_REQUIRED");
  const names = unexpectedSetupVariables(env, true);
  if (
    names.length !== 1 ||
    !env[names[0]] ||
    !/^RAILWAY_[A-Z][A-Z0-9_]{0,55}$/.test(names[0]) ||
    /AUTH|API|PASS|TOKEN|CREDENTIAL|SECRET|KEY|PRIVATE|COOKIE|SESSION|URL|DSN|DOMAIN|PROXY|ACCESS|RUN_UID|WEBHOOK|SIGN|TCP|PUBLIC|PASSWORD/.test(
      names[0],
    )
  )
    throw Error("FIELD_WITHHELD");
  return {
    status: "platform_field",
    installationTargetSha256: expected,
    name: names[0],
  };
}

if (import.meta.main) {
  try {
    const [flag, expected, ...other] = process.argv.slice(2);
    if (flag !== "--target-sha256" || !expected || other.length) throw Error();
    console.log(
      JSON.stringify(runtimeField(process.env, expected, process.getuid?.())),
    );
  } catch {
    console.error("Metadata name withheld.");
    process.exitCode = 1;
  }
}
