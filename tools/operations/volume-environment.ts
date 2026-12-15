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
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_ENVIRONMENT_ID",
  "RAILWAY_SERVICE_NAME",
  "RAILWAY_SERVICE_ID",
  "RAILWAY_PRIVATE_DOMAIN",
  "RAILWAY_REPLICA_ID",
  "RAILWAY_REPLICA_REGION",
  "RAILWAY_DEPLOYMENT_ID",
  "RAILWAY_SNAPSHOT_ID",
  "RAILWAY_VOLUME_NAME",
  "RAILWAY_VOLUME_ID",
  "RAILWAY_VOLUME_MOUNT_PATH",
]);

export function unexpectedSetupVariables(
  env: Record<string, string | undefined>,
  includeEmpty = false,
) {
  return Object.keys(env).filter(
    (name) =>
      (env[name] || (includeEmpty && env[name] === "")) &&
      !permitted.has(name) &&
      // Only the platform runtime marker. No other beta or runtime setting.
      !(name === "RAILWAY_BETA_ENABLE_RUNTIME_V2" && env[name] === "1"),
  );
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
    (env.RAILWAY_ENVIRONMENT &&
      env.RAILWAY_ENVIRONMENT !== env.RAILWAY_ENVIRONMENT_NAME) ||
    unexpectedSetupVariables(env).length !== 0
  )
    throw Error("ISOLATED_SETUP_REQUIRED");
  return verifiedVolume(env, mounts, expected);
}

export function hasChown(status: string) {
  const lines = status.split("\n").filter((l) => l.startsWith("CapEff:"));
  const field =
    lines.length === 1
      ? /^CapEff:\s+([0-9a-fA-F]{1,16})$/.exec(lines[0])
      : null;
  return field ? !!(BigInt("0x" + field[1]) & 1n) : null;
}

export function matchMount(info: string, expected: string) {
  const matches = info.split("\n").filter((line) => line.startsWith("mnt_id:"));
  if (
    matches.length !== 1 ||
    !/^[0-9]+$/.test(expected) ||
    /^mnt_id:\s*([0-9]+)$/.exec(matches[0])?.[1] !== expected
  )
    throw Error("MOUNT_MISMATCH");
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
