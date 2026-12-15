/** Dedicated one-shot inspection. No worker, storage client or write operations.
 * Emit only known categories. Never echo arbitrary environment or file names. */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  statfsSync,
} from "node:fs";
import { bunIdentity, unexpectedSetupVariables } from "./volume-environment";
import { installationTarget, verifiedVolume } from "./volume-target";

type Environment = Record<string, string | undefined>;

const knownMetadata = [
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_PROJECT",
  "RAILWAY_SERVICE",
  "RAILWAY_ENVIRONMENT_SLUG",
  "RAILWAY_VOLUME_ID",
  "RAILWAY_DEPLOYMENT_CREATOR",
  "RAILWAY_DEPLOYMENT_REGION",
  "RAILWAY_SERVICE_WORKER_URL",
  "RAILWAY_SERVICE_WEB_URL",
  "RAILWAY_DOCKERFILE_PATH",
  "RAILWAY_BUILD_ID",
  "RAILWAY_RUN_UID",
  "RAILWAY_STATIC_URL",
  "RAILWAY_PUBLIC_DOMAIN",
  "RAILWAY_TCP_PROXY_DOMAIN",
  "RAILWAY_TCP_PROXY_PORT",
  "RAILWAY_TCP_APPLICATION_PORT",
  "BUN_INSTALL_GLOBAL_DIR",
  "BUN_INSTALL_BIN_DIR",
  "BUN_ENV",
  "BUN_DEBUG_QUIET_LOGS",
  "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
  "BUN_CONFIG_NO_INSTALL",
  "HOST",
  "HOSTNAME",
  "NODE_VERSION",
  "SHLVL",
  "_",
  "OLDPWD",
  "CI",
  "HOME",
  "XDG_CACHE_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];
const knownFilesystems = new Set([
  "ext4",
  "xfs",
  "btrfs",
  "zfs",
  "fuseblk",
  "ext2",
  "ext3",
  "tmpfs",
  "overlay",
  "virtiofs",
  "9p",
  "nfs",
  "nfs4",
  "fuse",
  "ceph",
  "erofs",
]);

export function inspectGuard(
  env: Environment,
  mounts: string,
  expected: string,
  uid: number | undefined,
  step: (phase: string) => void = () => {},
) {
  step("target_metadata");
  const target = installationTarget(
    env.RAILWAY_PROJECT_ID ?? "",
    env.RAILWAY_ENVIRONMENT_ID ?? "",
    env.RAILWAY_SERVICE_ID ?? "",
    env.RAILWAY_VOLUME_NAME ?? "",
  );
  step("target_match");
  if (target !== expected || env.RAILWAY_SERVICE_NAME !== "worker")
    throw Error("UNCONFIRMED_TARGET");
  step("deployment");
  if (env.NODE_ENV !== "production" || !env.RAILWAY_DEPLOYMENT_ID)
    throw Error("UNCONFIRMED_TARGET");
  step("mount_path");
  if (env.RAILWAY_VOLUME_MOUNT_PATH !== "/data")
    throw Error("UNCONFIRMED_TARGET");
  step("privacy_or_uid");
  if (
    env.RAILWAY_PUBLIC_DOMAIN ||
    env.RAILWAY_STATIC_URL ||
    env.RAILWAY_RUN_UID ||
    env.RAILWAY_TCP_PROXY_DOMAIN ||
    env.RAILWAY_TCP_PROXY_PORT ||
    env.RAILWAY_TCP_APPLICATION_PORT
  )
    throw Error("UNCONFIRMED_TARGET");
  step("settings");
  const unexpected = unexpectedSetupVariables(env);
  const recognized = knownMetadata.filter((k) => unexpected.includes(k));
  const remaining = unexpected.filter((k) => !recognized.includes(k));
  const mountRows = mounts
    .split("\n")
    .map((s) => s.split(" "))
    .filter((m) => m[4] === "/data" || m[4]?.startsWith("/data/"));
  const row = mountRows.find((m) => m[4] === "/data");
  const sep = row?.indexOf("-") ?? -1;
  const fs = sep < 6 ? "" : (row?.[sep + 1] ?? "");
  let mountAccepted = false;
  try {
    verifiedVolume(env, mounts, expected);
    mountAccepted = true;
  } catch {
    // Diagnose a rejected mount without examining its directory tree.
  }
  return {
    rootProcess: uid === 0,
    additionalMetadata: recognized,
    unrecognized: remaining.length,
    otherRailway: remaining.filter((k) => k.startsWith("RAILWAY_")).length,
    otherBun: remaining.filter((k) => k.startsWith("BUN_")).length,
    mountCount: mountRows.length,
    filesystem: knownFilesystems.has(fs) ? fs : "unknown",
    mountWritable: row?.[5]?.split(",").includes("rw") ?? false,
    superblockWritable: sep >= 6 && !!row?.[sep + 3]?.split(",").includes("rw"),
    mountAccepted,
  };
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

const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
export function inspectDirectory(
  base: string,
  identity: { uid: number; gid: number },
  mountId: string,
  step: (phase: string) => void = () => {},
) {
  step("open_root");
  const root = openSync(base, flags);
  try {
    step("open_mount_match");
    matchMount(readFileSync("/proc/self/fdinfo/" + root, "utf8"), mountId);
    step("root_metadata");
    const stat = fstatSync(root);
    // Read the already-open directory even if the path is later replaced.
    const path = "/proc/self/fd/" + root;
    step("root_listing");
    const entries = readdirSync(path);
    function child(name: "worker" | "lost+found") {
      if (!entries.includes(name)) return { state: "absent" };
      const here = path + "/" + name;
      step(name === "worker" ? "worker_metadata" : "recovery_metadata");
      const item = lstatSync(here);
      if (!item.isDirectory() || item.dev !== stat.dev)
        return { state: "unsafe" };
      const owner =
        item.uid === 0
          ? "root"
          : item.uid === identity.uid && item.gid === identity.gid
            ? "bun"
            : "other";
      let state = "unreadable";
      try {
        const fd = openSync(here, flags);
        try {
          matchMount(readFileSync("/proc/self/fdinfo/" + fd, "utf8"), mountId);
          const now = fstatSync(fd);
          if (now.ino !== item.ino || now.dev !== item.dev)
            return { state: "changed" };
          state =
            readdirSync("/proc/self/fd/" + fd).length === 0
              ? "empty"
              : "occupied";
        } finally {
          closeSync(fd);
        }
      } catch {
        /* No access to another owner's directory is a valid observation. */
      }
      return {
        state,
        owner,
        mode: (item.mode & 0o7777).toString(8).padStart(4, "0"),
      };
    }
    step("free_space");
    const stats = statfsSync(path, { bigint: true });
    return {
      rootOwned: stat.uid === 0,
      mode: (stat.mode & 0o7777).toString(8).padStart(4, "0"),
      availableBytes: (stats.bavail * stats.bsize).toString(),
      otherEntries: entries.some((v) => v !== "lost+found" && v !== "worker"),
      recovery: child("lost+found"),
      worker: child("worker"),
    };
  } finally {
    closeSync(root);
  }
}

if (import.meta.main) {
  let phase = "arguments";
  let guard: ReturnType<typeof inspectGuard> | undefined;
  let chown: boolean | null = null;
  const step = (name: string) => {
    phase = name;
  };
  try {
    const [flag, pin, ...extra] = process.argv.slice(2);
    if (flag !== "--target-sha256" || !pin || extra.length) throw Error();
    phase = "mount_metadata";
    const mounts = readFileSync("/proc/self/mountinfo", "utf8");
    guard = inspectGuard(process.env, mounts, pin, process.getuid?.(), step);
    phase = "runtime";
    const identity = bunIdentity(readFileSync("/etc/passwd", "utf8"));
    phase = "capabilities";
    const caps = /^CapEff:\s*([0-9a-fA-F]+)$/m.exec(
      readFileSync("/proc/self/status", "utf8"),
    );
    chown = caps ? !!(BigInt("0x" + caps[1]) & 1n) : null;
    phase = "directory";
    // Unexpected settings never grant access to a different target. Report
    // metadata only on the single, authenticated private mount.
    const directory = guard.mountAccepted
      ? inspectDirectory(
          "/data",
          identity,
          verifiedVolume(process.env, mounts, pin).split(" ")[0],
          step,
        )
      : null;
    console.log(
      JSON.stringify({
        status: "inspected_only",
        installationTargetSha256: pin,
        guard,
        chown,
        directory,
      }),
    );
  } catch {
    console.error(
      JSON.stringify({ status: "inspection_blocked", phase, guard, chown }),
    );
    process.exitCode = 1;
  }
}
