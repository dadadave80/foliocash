// Only built-in modules here. The one-off image has no package manager step.
import { createHash } from "node:crypto";

// The scoped inventory and the maintenance container independently bind
// the immutable volume ID. A replacement can reuse the same display name.
export function installationTarget(
  project: string,
  environment: string,
  worker: string,
  volumeName: string,
  volumeId: string,
) {
  const ids = [project, environment, worker, volumeId];
  if (
    ids.some(
      (id) =>
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
          id,
        ),
    )
  )
    throw Error("INVALID_HOST_TARGET");
  if (
    new Set(ids.map((id) => id.toLowerCase())).size !== ids.length ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(volumeName)
  )
    throw Error("INVALID_HOST_TARGET");
  return createHash("sha256")
    .update(
      JSON.stringify(["FolioCash:install:v2", ...ids, volumeName, "/data"]),
    )
    .digest("hex");
}

export function verifiedVolume(
  env: Record<string, string | undefined>,
  mounts: string,
  expected: string,
) {
  // Never accept the ephemeral /data/worker baked into the worker image.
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
    env.RAILWAY_VOLUME_ID ?? "",
  );
  if (
    env.NODE_ENV !== "production" ||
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
    env.RAILWAY_PUBLIC_DOMAIN ||
    env.RAILWAY_TCP_PROXY_DOMAIN ||
    env.RAILWAY_TCP_PROXY_PORT ||
    env.RAILWAY_TCP_APPLICATION_PORT ||
    env.RAILWAY_RUN_UID ||
    env.RAILWAY_STATIC_URL ||
    mount[separator + 3].split(",").includes("ro")
  )
    throw Error("PRIVATE_WORKER_VOLUME_REQUIRED");
  return volumes[0];
}
