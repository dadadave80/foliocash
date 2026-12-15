/** Private, one-off worker maintenance. Never start the worker or release
 * the quarantine. The incoming archive is fetched by exact identity. */
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";
import { dirname, join } from "node:path";
import type { LaunchBudget } from "@foliocash/contracts";
import { readLaunch } from "@foliocash/service-auth";
import {
  cliArgs,
  privateDirectory,
  publishNew,
  syncFile,
} from "./operations/backup";
import { transferPins, transferTarget } from "./operations/handoff-archive";

// Railway exposes a volume name and mount path inside a service. The
// operator independently checks its immutable ID in the project inventory.
export function installationTarget(
  project: string,
  environment: string,
  worker: string,
  volumeName: string,
) {
  const ids = z.array(z.uuid()).parse([project, environment, worker]);
  if (new Set(ids).size !== 3 || !/^[a-zA-Z0-9_-]{1,100}$/.test(volumeName))
    throw Error("INVALID_HOST_TARGET");
  return createHash("sha256")
    .update(
      JSON.stringify(["FolioCash:install:v1", ...ids, volumeName, "/data"]),
    )
    .digest("hex");
}

export function installationSettings(
  env: Record<string, string | undefined>,
  mounts: string,
  uid: number | undefined,
  expected: string,
) {
  // The image itself has /data/worker. Do not recover onto that ephemeral
  // copy if a service was created without its dedicated volume.
  const volumes = mounts
    .split("\n")
    .filter((line) => /^\/data(?:\/|$)/.test(line.split(" ")[4] ?? ""));
  const mount = volumes[0]?.split(" ") ?? [];
  const separator = mount.indexOf("-");
  const fs = mount[separator + 1];
  const target = installationTarget(
    env.RAILWAY_PROJECT_ID ?? "",
    env.RAILWAY_ENVIRONMENT_ID ?? "",
    env.RAILWAY_SERVICE_ID ?? "",
    env.RAILWAY_VOLUME_NAME ?? "",
  );
  if (
    env.NODE_ENV !== "production" ||
    !uid ||
    volumes.length !== 1 ||
    mount[4] !== "/data" ||
    !/^\d+$/.test(mount[0]) ||
    !/^\d+$/.test(mount[1]) ||
    !/^\d+:\d+$/.test(mount[2]) ||
    !mount[3]?.startsWith("/") ||
    !mount[5]?.split(",").includes("rw") ||
    mount[5].split(",").includes("ro") ||
    separator < 6 ||
    mount.length !== separator + 4 ||
    !["ext4", "xfs", "btrfs", "zfs"].includes(fs) ||
    !mount[separator + 3].split(",").includes("rw") ||
    target !== expected ||
    env.RAILWAY_SERVICE_NAME !== "worker" ||
    env.RAILWAY_VOLUME_MOUNT_PATH !== "/data" ||
    env.DATABASE_PATH !== "/data/worker/journal.sqlite" ||
    env.FOLIOCASH_BACKUP_DIR ||
    Object.keys(env).some(
      (name) =>
        env[name] &&
        (name.endsWith("_KEYPAIR_PATH") ||
          (/^FOLIOCASH_.*_KEY_B64$/.test(name) &&
            name !== "FOLIOCASH_BACKUP_KEY_B64")),
    )
  )
    throw Error("PRIVATE_WORKER_VOLUME_REQUIRED");
  return volumes[0];
}

export async function installHandoff(
  args: string[],
  env: Record<string, string | undefined>,
  budget: LaunchBudget,
  guard: () => string,
) {
  const mount = guard();
  const pins = transferPins(args);
  const target = transferTarget(env, budget, pins);
  const destination = env.DATABASE_PATH;
  if (!destination?.startsWith("/") || !destination.endsWith(".sqlite"))
    throw Error("PRIVATE_WORKER_PATH_REQUIRED");
  const parent = privateDirectory(dirname(destination));
  const prior = lstatSync(parent);
  function unused() {
    const now = lstatSync(privateDirectory(dirname(destination!)));
    if (guard() !== mount || prior.dev !== now.dev || prior.ino !== now.ino)
      throw Error("VOLUME_CHANGED");
    for (const extension of ["", "-wal", "-shm", "-journal"]) {
      if (lstatSync(destination + extension, { throwIfNoEntry: false }))
        throw Error("DESTINATION_IN_USE");
    }
  }
  unused();
  const scratch = mkdtempSync(join(parent, ".folio-install-"));
  try {
    const data = await target.download();
    const copy = await target.authenticate(data, scratch);
    unused();
    copy.pinned(copy.file);
    publishNew(copy.file, destination);
    unlinkSync(copy.file);
    syncFile(scratch);
    copy.pinned(destination);
    if (guard() !== mount) throw Error("VOLUME_CHANGED");
    return {
      status: "installed_held",
      ...pins,
      bytes: data.length,
      requiresReconciliation: true,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    syncFile(parent);
  }
}
if (import.meta.main) {
  process.umask(0o077);
  try {
    const [flag, target, ...args] = cliArgs();
    if (flag !== "--target-sha256" || !target) throw Error();
    const guard = () =>
      installationSettings(
        process.env,
        readFileSync("/proc/self/mountinfo", "utf8"),
        process.getuid?.(),
        target,
      );
    guard();
    const { budget } = await readLaunch(process.env, process.cwd());
    console.log(
      JSON.stringify(await installHandoff(args, process.env, budget, guard)),
    );
  } catch {
    console.error(
      "Installation unconfirmed. Keep signing disabled. Inspect the mount, prior files, handoff digests and retained history.",
    );
    process.exitCode = 1;
  }
}
