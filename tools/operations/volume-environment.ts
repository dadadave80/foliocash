import { verifiedVolume } from "./volume-target";

// This short-lived image can run only with platform metadata and image
// defaults. Never inject sealed variables or operator tokens into this job.
const permitted = new Set([
  "HOME",
  "HOSTNAME",
  "LANG",
  "LC_ALL",
  "LOGNAME",
  "NODE_ENV",
  "PATH",
  "PORT",
  "PWD",
  "SHELL",
  "TERM",
  "TMPDIR",
  "TZ",
  "USER",
  "BUN_INSTALL",
  "BUN_INSTALL_BIN",
  "BUN_INSTALL_CACHE_DIR",
  "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
  "BUN_VERSION",
  "RAILWAY_PROJECT_NAME",
  "RAILWAY_PROJECT_ID",
  "RAILWAY_ENVIRONMENT_NAME",
  "RAILWAY_ENVIRONMENT_ID",
  "RAILWAY_SERVICE_NAME",
  "RAILWAY_SERVICE_ID",
  "RAILWAY_PRIVATE_DOMAIN",
  "RAILWAY_REPLICA_ID",
  "RAILWAY_REPLICA_REGION",
  "RAILWAY_DEPLOYMENT_ID",
  "RAILWAY_SNAPSHOT_ID",
  "RAILWAY_VOLUME_NAME",
  "RAILWAY_VOLUME_MOUNT_PATH",
]);

export function unexpectedSetupVariables(
  env: Record<string, string | undefined>,
) {
  return Object.keys(env).filter((name) => env[name] && !permitted.has(name));
}

export function setupMount(
  env: Record<string, string | undefined>,
  mounts: string,
  uid: number | undefined,
  expected: string,
) {
  if (
    uid !== 0 ||
    !env.RAILWAY_DEPLOYMENT_ID ||
    unexpectedSetupVariables(env).length !== 0
  )
    throw Error("ISOLATED_SETUP_REQUIRED");
  return verifiedVolume(env, mounts, expected);
}

export function bunIdentity(passwd: string) {
  const rows = passwd.split("\n").filter((line) => line.startsWith("bun:"));
  const [, , user, group] = rows[0]?.split(":") ?? [];
  if (
    rows.length !== 1 ||
    ![user, group].every((v) => /^[1-9][0-9]{0,8}$/.test(v))
  )
    throw Error("RUNTIME_USER_REQUIRED");
  return { uid: Number(user), gid: Number(group) };
}
