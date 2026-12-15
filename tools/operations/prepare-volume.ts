/** One-off image only. No worker, dependencies, keys, database or network. */
import {
  closeSync,
  constants,
  fchownSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statfsSync,
} from "node:fs";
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

export function setupMount(
  env: Record<string, string | undefined>,
  mounts: string,
  uid: number | undefined,
  expected: string,
) {
  if (
    uid !== 0 ||
    !env.RAILWAY_DEPLOYMENT_ID ||
    Object.keys(env).some((name) => env[name] && !permitted.has(name))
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

function prepare(expected: string) {
  const guard = () =>
    setupMount(
      process.env,
      readFileSync("/proc/self/mountinfo", "utf8"),
      process.getuid?.(),
      expected,
    );
  const mount = guard();
  const { uid, gid } = bunIdentity(readFileSync("/etc/passwd", "utf8"));
  const flags =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const root = openSync("/data", flags);
  try {
    const initial = fstatSync(root);
    if (initial.uid !== 0 || initial.mode & 0o2022 || !(initial.mode & 0o001))
      throw Error("UNSAFE_VOLUME_ROOT");
    // ext4 can insert an empty root-owned recovery directory at formatting.
    for (const name of readdirSync("/data")) {
      if (name !== "lost+found") throw Error("VOLUME_IN_USE");
      const stat = lstatSync("/data/lost+found");
      if (
        !stat.isDirectory() ||
        stat.uid !== 0 ||
        stat.mode & 0o022 ||
        readdirSync("/data/lost+found").length
      )
        throw Error("VOLUME_IN_USE");
    }
    const sameVolume = () => {
      const now = lstatSync("/data");
      if (
        guard() !== mount ||
        now.ino !== initial.ino ||
        now.dev !== initial.dev ||
        now.mode !== initial.mode ||
        now.uid !== initial.uid
      )
        throw Error("VOLUME_CHANGED");
    };
    const stats = statfsSync("/data", { bigint: true });
    if (stats.bavail <= 0n || stats.bsize <= 0n) throw Error("VOLUME_FULL");
    sameVolume();
    // Exclusive creation. Never change the mode or owner of an existing path.
    mkdirSync("/data/worker", { mode: 0o700 });
    const child = openSync("/data/worker", flags);
    try {
      // Verify emptiness before giving up access. The setup job only needs
      // CHOWN. It must not bypass permissions on the worker-owned directory.
      const before = fstatSync(child);
      if (
        before.dev !== initial.dev ||
        before.uid !== 0 ||
        (before.mode & 0o7777) !== 0o700 ||
        readdirSync("/data/worker").length
      )
        throw Error("INVALID_DIRECTORY");
      sameVolume();
      fchownSync(child, uid, gid);
      fsyncSync(child);
      fsyncSync(root);
      sameVolume();
      const after = lstatSync("/data/worker");
      if (
        after.ino !== before.ino ||
        after.dev !== initial.dev ||
        after.uid !== uid ||
        after.gid !== gid ||
        (after.mode & 0o7777) !== 0o700 ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs
      )
        throw Error("UNVERIFIED_DIRECTORY");
      return {
        status: "prepared_empty",
        installationTargetSha256: expected,
        owner: "bun",
        mode: "0700",
        filesystem: mount.split(" - ")[1].split(" ")[0],
        availableBytesBefore: (stats.bavail * stats.bsize).toString(),
      };
    } finally {
      closeSync(child);
    }
  } finally {
    closeSync(root);
  }
}

if (import.meta.main) {
  try {
    process.umask(0o077);
    const [flag, expected, ...other] = process.argv.slice(2);
    if (flag !== "--target-sha256" || !expected || other.length) throw Error();
    console.log(JSON.stringify(prepare(expected)));
  } catch {
    console.error(
      "Volume preparation unconfirmed. Check the private target, mount and existing contents before any further action.",
    );
    process.exitCode = 1;
  }
}
