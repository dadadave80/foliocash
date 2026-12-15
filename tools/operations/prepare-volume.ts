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
import {
  bunIdentity,
  hasChown,
  matchMount,
  setupMount,
  unexpectedSetupVariables,
} from "./volume-environment";

function prepare(expected: string, step: (phase: string) => void) {
  step("metadata");
  const guard = () =>
    setupMount(
      process.env,
      readFileSync("/proc/self/mountinfo", "utf8"),
      process.getuid?.(),
      expected,
    );
  const mount = guard();
  const checkMount = (fd: number) =>
    matchMount(
      readFileSync("/proc/self/fdinfo/" + fd, "utf8"),
      mount.split(" ")[0],
    );
  step("runtime");
  const { uid, gid } = bunIdentity(readFileSync("/etc/passwd", "utf8"));
  const flags =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  step("capabilities");
  if (hasChown(readFileSync("/proc/self/status", "utf8")) !== true)
    throw Error("CHOWN_REQUIRED");
  step("volume_root");
  const root = openSync("/data", flags);
  try {
    checkMount(root);
    // Anchor every child operation to the checked descriptor, even if
    // the mount at /data changes between the path recheck and mkdir.
    const base = "/proc/self/fd/" + root;
    const directory = base + "/worker";
    const initial = fstatSync(root);
    if (initial.uid !== 0 || initial.mode & 0o2022 || !(initial.mode & 0o001))
      throw Error("UNSAFE_VOLUME_ROOT");
    // ext4 can insert an empty root-owned recovery directory at formatting.
    step("empty_volume");
    for (const name of readdirSync(base)) {
      if (name !== "lost+found") throw Error("VOLUME_IN_USE");
      const stat = lstatSync(base + "/lost+found");
      if (
        !stat.isDirectory() ||
        stat.uid !== 0 ||
        stat.mode & 0o022 ||
        readdirSync(base + "/lost+found").length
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
    step("free_space");
    const stats = statfsSync(base, { bigint: true });
    if (stats.bavail <= 0n || stats.bsize <= 0n) throw Error("VOLUME_FULL");
    sameVolume();
    // Exclusive creation. Never change the mode or owner of an existing path.
    step("create");
    mkdirSync(directory, { mode: 0o700 });
    step("fresh_directory");
    const child = openSync(directory, flags);
    try {
      // Verify emptiness before giving up access. The setup job only needs
      // CHOWN. It must not bypass permissions on the worker-owned directory.
      checkMount(child);
      const before = fstatSync(child);
      if (
        before.dev !== initial.dev ||
        before.uid !== 0 ||
        (before.mode & 0o7777) !== 0o700 ||
        readdirSync("/proc/self/fd/" + child).length
      )
        throw Error("INVALID_DIRECTORY");
      sameVolume();
      step("ownership");
      fchownSync(child, uid, gid);
      step("durability");
      fsyncSync(child);
      fsyncSync(root);
      sameVolume();
      step("owner_check");
      const after = lstatSync(directory);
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
        replicaIncarnationPresent: !!process.env.RAILWAY_REPLICA_INCARNATION,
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
  let phase = "arguments";
  try {
    process.umask(0o077);
    const [flag, expected, ...other] = process.argv.slice(2);
    if (flag !== "--target-sha256" || !expected || other.length) throw Error();
    console.log(
      JSON.stringify(
        prepare(expected, (step) => {
          phase = step;
        }),
      ),
    );
  } catch {
    // Only fixed category names and counts. Never log paths or settings.
    const unknown = unexpectedSetupVariables(process.env);
    console.error(
      JSON.stringify({
        status: "Volume preparation unconfirmed",
        phase,
        unexpectedCount: unknown.length,
        unexpectedRailway: unknown.filter((n) => n.startsWith("RAILWAY_"))
          .length,
        replicaIncarnationPresent: !!process.env.RAILWAY_REPLICA_INCARNATION,
      }),
    );
    process.exitCode = 1;
  }
}
