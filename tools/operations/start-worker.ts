import { lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { missingExportPin } from "../../apps/worker/src/release-export";

const inputs = {
  FOLIOCASH_PLANNER_KEY_B64: "PLANNER_KEYPAIR_PATH",
  FOLIOCASH_RELAYER_KEY_B64: "RELAYER_KEYPAIR_PATH",
  FOLIOCASH_GRANT_TREASURY_KEY_B64: "GRANT_TREASURY_KEYPAIR_PATH",
  FOLIOCASH_BACKUP_KEY_B64: "FOLIOCASH_BACKUP_KEY_PATH",
} as const;

// Only for platforms which provide sealed runtime variables instead of files.
// The directory belongs to this image, outside /app, /data and every build layer.
export function materializeKeys(
  directory: string,
  env: Record<string, string | undefined>,
  command = "worker",
) {
  checkMaintenanceKeys(command, env);
  // A signer-free health check may still start in its unready state.
  if (
    command === "worker" &&
    missingExportPin(env) &&
    Object.entries(inputs).some(
      ([encoded, path]) =>
        path !== "FOLIOCASH_BACKUP_KEY_PATH" && (env[encoded] || env[path]),
    )
  )
    throw Error("Missing verified export pin");
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077)
    throw Error("Unsafe secret directory");
  for (const [variable, pathName] of Object.entries(inputs)) {
    const value = env[variable];
    delete env[variable];
    const path = join(directory, pathName);
    const previous = lstatSync(path, { throwIfNoEntry: false });
    if (previous) {
      if (
        !previous.isFile() ||
        previous.nlink !== 1 ||
        previous.uid !== dir.uid ||
        previous.mode & 0o077
      )
        throw Error("Unsafe secret file");
      // A container may restart with new sealed values. Never reuse stale bytes.
      unlinkSync(path);
    }
    if (!value) continue;
    if (env[pathName] || value.length > 1024)
      throw Error("Conflicting secret settings");
    const decoded = Buffer.from(value, "base64");
    try {
      if (decoded.toString("base64") !== value) throw Error("Invalid encoding");
      if (pathName === "FOLIOCASH_BACKUP_KEY_PATH") {
        if (decoded.length !== 32) throw Error("Invalid backup key");
      } else {
        const data: unknown = JSON.parse(decoded.toString("utf8"));
        if (
          !Array.isArray(data) ||
          data.length !== 64 ||
          !data.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
        )
          throw Error("Invalid worker key");
      }
      writeFileSync(path, decoded, { flag: "wx", mode: 0o600 });
      env[pathName] = path;
    } finally {
      decoded.fill(0);
    }
  }
}

// Initialization, manual backup and recovery need only the encryption key. Check before
// creating or replacing any temporary key files in the container.
export function checkMaintenanceKeys(
  command: string,
  env: Record<string, string | undefined>,
) {
  if (
    [
      "worker:init",
      "backup:db",
      "handoff:install",
      "restore:db",
      "restore:audit",
    ].includes(command) &&
    Object.keys(env).some(
      (name) =>
        name !== "FOLIOCASH_BACKUP_KEY_B64" &&
        (name.endsWith("_KEYPAIR_PATH") ||
          /^FOLIOCASH_.*_KEY_B64$/.test(name)) &&
        (command === "backup:db" ? env[name] !== undefined : !!env[name]),
    )
  )
    throw Error("Remove signing keys for maintenance");
}

if (import.meta.main) {
  try {
    process.umask(0o077);
    const [command, ...args] = process.argv.slice(2);
    if (
      ![
        "worker",
        "worker:init",
        "preflight",
        "backup:db",
        "restore:db",
        "handoff:install",
        "restore:audit",
      ].includes(command) ||
      ((command.startsWith("worker") || command === "preflight") && args.length)
    )
      throw Error();
    materializeKeys("/run/foliocash", process.env, command);
    // Replace this launcher so the worker receives neither base64 keys nor a
    // shell with access to them. Never place key material on the command line.
    process.execve!(
      process.execPath,
      [process.execPath, "--no-env-file", "run", command, ...args],
      process.env,
    );
  } catch {
    console.error(
      "Worker launch failed. Check the command, secret settings and file ownership.",
    );
    process.exitCode = 1;
  }
}
