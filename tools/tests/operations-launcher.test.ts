import { expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { installationSettings } from "../install-handoff";
import { installationTarget } from "../operations/volume-target";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkMaintenanceKeys,
  materializeKeys,
} from "../operations/start-worker";

test("only the reviewed non-root worker and persistent mount may install a held handoff", () => {
  const env = {
    NODE_ENV: "production",
    DATABASE_PATH: "/data/worker/journal.sqlite",
    RAILWAY_SERVICE_NAME: "worker",
    RAILWAY_PROJECT_ID: randomUUID(),
    RAILWAY_SERVICE_ID: randomUUID(),
    RAILWAY_ENVIRONMENT_ID: randomUUID(),
    RAILWAY_VOLUME_NAME: "worker-data",
    RAILWAY_VOLUME_ID: randomUUID(),
    RAILWAY_VOLUME_MOUNT_PATH: "/data",
  };
  const expected = installationTarget(
    env.RAILWAY_PROJECT_ID,
    env.RAILWAY_ENVIRONMENT_ID,
    env.RAILWAY_SERVICE_ID,
    env.RAILWAY_VOLUME_NAME,
    env.RAILWAY_VOLUME_ID,
  );
  const mount = "122 91 8:1 / /data rw,nosuid shared:20 - ext4 /dev/sda1 rw";
  expect(installationSettings(env, mount, 1000, expected)).toBe(mount);
  for (const view of [
    "",
    "x x x x /data rw",
    mount + "\n" + mount,
    mount + "\n" + mount.replace("/data", "/data/worker"),
    mount.replace("/data", "/other"),
    mount.replace("rw", "ro"),
    ...["tmpfs", "overlay", "ramfs", "proc"].map((fs) =>
      mount.replace("ext4", fs),
    ),
  ]) {
    expect(() => installationSettings(env, view, 1000, expected)).toThrow();
  }
  for (const overrides of [
    { NODE_ENV: "test" },
    { RAILWAY_SERVICE_NAME: "web" },
    { RAILWAY_SERVICE_ID: randomUUID() },
    { RAILWAY_PROJECT_ID: randomUUID() },
    { RAILWAY_VOLUME_NAME: "different" },
    { RAILWAY_VOLUME_ID: randomUUID() },
    { RAILWAY_VOLUME_ID: undefined },
    { RAILWAY_VOLUME_MOUNT_PATH: "/other" },
    { FOLIOCASH_BACKUP_DIR: "/tmp" },
    { FOLIOCASH_GRANT_TREASURY_KEY_B64: "present" },
    { PLANNER_KEYPAIR_PATH: "present" },
    { DATABASE_PATH: "/data/other.sqlite" },
  ])
    expect(() =>
      installationSettings({ ...env, ...overrides }, mount, 1000, expected),
    ).toThrow();
  expect(() => installationSettings(env, mount, 0, expected)).toThrow();
  expect(() =>
    installationSettings(env, mount, 1000, "0".repeat(64)),
  ).toThrow();
});

test("only the worker receives ephemeral owner-only paths and no encoded key values survive in its environment", () => {
  const dir = mkdtempSync(join(tmpdir(), "folio-launch-"));
  try {
    const raw = randomBytes(32),
      signing = Buffer.from(JSON.stringify([...randomBytes(64)]));
    const env: Record<string, string | undefined> = {
      FOLIOCASH_BACKUP_KEY_B64: raw.toString("base64"),
      FOLIOCASH_PLANNER_KEY_B64: signing.toString("base64"),
    };
    materializeKeys(dir, env);
    expect(Object.keys(env).sort()).toEqual([
      "FOLIOCASH_BACKUP_KEY_PATH",
      "PLANNER_KEYPAIR_PATH",
    ]);
    expect(readFileSync(env.PLANNER_KEYPAIR_PATH!)).toEqual(signing);
    expect(readFileSync(env.FOLIOCASH_BACKUP_KEY_PATH!)).toEqual(raw);
    expect(lstatSync(env.PLANNER_KEYPAIR_PATH!).mode & 0o777).toBe(0o600);
    const unsafe = join(dir, "unrelated");
    writeFileSync(unsafe, "intact");
    symlinkSync(unsafe, join(dir, "RELAYER_KEYPAIR_PATH"));
    expect(() => materializeKeys(dir, {})).toThrow("Unsafe");
    expect(readFileSync(unsafe, "utf8")).toBe("intact");
    expect(() =>
      materializeKeys(dir, { FOLIOCASH_PLANNER_KEY_B64: "not valid!" }),
    ).toThrow();
    expect(() =>
      materializeKeys(dir, {
        FOLIOCASH_PLANNER_KEY_B64: signing.toString("base64"),
        PLANNER_KEYPAIR_PATH: unsafe,
      }),
    ).toThrow("Conflicting");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hosted start missing its approved export pin never materializes signers", () => {
  const dir = mkdtempSync(join(tmpdir(), "folio-worker-launch-"));
  try {
    const signer = Buffer.from(JSON.stringify([...randomBytes(64)])).toString(
      "base64",
    );
    const env = { NODE_ENV: "production", FOLIOCASH_PLANNER_KEY_B64: signer };
    for (const marker of [
      { NODE_ENV: "production" },
      { RAILWAY_SERVICE_ID: randomUUID() },
      { RAILWAY_DEPLOYMENT_ID: randomUUID() },
    ]) {
      for (const pin of [
        undefined,
        "",
        "0".repeat(64),
        "A".repeat(64),
        "bad",
      ]) {
        for (const settings of [
          { FOLIOCASH_PLANNER_KEY_B64: signer },
          { GRANT_TREASURY_KEYPAIR_PATH: "/private/key" },
          { FOLIOCASH_RELAYER_KEY_B64: signer },
        ]) {
          expect(() =>
            materializeKeys(dir, {
              ...marker,
              ...settings,
              FOLIOCASH_RESUME_EXPORT_SHA256: pin,
            }),
          ).toThrow("Missing verified export pin");
          expect(readdirSync(dir)).toEqual([]);
        }
      }
    }
    materializeKeys(dir, { NODE_ENV: "production" });
    expect(readdirSync(dir)).toEqual([]);
    materializeKeys(dir, {
      ...env,
      FOLIOCASH_RESUME_EXPORT_SHA256: "a".repeat(64),
    });
    expect(readdirSync(dir)).toEqual(["PLANNER_KEYPAIR_PATH"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a manual backup rejects signer settings before touching any key file", () => {
  const dir = mkdtempSync(join(tmpdir(), "folio-backup-launch-"));
  try {
    const existing = join(dir, "PLANNER_KEYPAIR_PATH");
    writeFileSync(existing, "unchanged", { mode: 0o600 });
    const backup = randomBytes(32).toString("base64");
    for (const signer of [
      "PLANNER",
      "RELAYER",
      "GRANT_TREASURY",
      "OWNER",
      "CLI_PLANNER",
      "CLI_RELAYER",
      "BOOTSTRAP",
      "MINT_AUTHORITY",
      "LIQUIDITY_AUTHORITY",
    ]) {
      for (const name of [
        signer + "_KEYPAIR_PATH",
        "FOLIOCASH_" + signer + "_KEY_B64",
      ]) {
        for (const value of ["present", ""]) {
          const env = { FOLIOCASH_BACKUP_KEY_B64: backup, [name]: value };
          expect(() => materializeKeys(dir, env, "backup:db")).toThrow(
            "Remove signing keys",
          );
          expect(env).toEqual({
            FOLIOCASH_BACKUP_KEY_B64: backup,
            [name]: value,
          });
          expect(readdirSync(dir)).toEqual(["PLANNER_KEYPAIR_PATH"]);
          expect(readFileSync(existing, "utf8")).toBe("unchanged");
        }
      }
    }
    const allowed = { FOLIOCASH_BACKUP_KEY_B64: backup };
    materializeKeys(dir, allowed, "backup:db");
    expect(readdirSync(dir)).toEqual(["FOLIOCASH_BACKUP_KEY_PATH"]);
    expect(
      readFileSync(join(dir, "FOLIOCASH_BACKUP_KEY_PATH")).toString("base64"),
    ).toBe(backup);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("initialization, handoff, restore and reconciliation reject transaction signer inputs before materialization", () => {
  for (const command of [
    "worker:init",
    "handoff:install",
    "restore:db",
    "restore:audit",
  ]) {
    expect(() =>
      checkMaintenanceKeys(command, { FOLIOCASH_BACKUP_KEY_B64: "fixture" }),
    ).not.toThrow();
    for (const signer of [
      "PLANNER",
      "RELAYER",
      "GRANT_TREASURY",
      "OWNER",
      "CLI_PLANNER",
      "CLI_RELAYER",
      "BOOTSTRAP",
      "MINT_AUTHORITY",
      "LIQUIDITY_AUTHORITY",
    ]) {
      for (const name of [
        "FOLIOCASH_" + signer + "_KEY_B64",
        signer + "_KEYPAIR_PATH",
      ]) {
        expect(() =>
          checkMaintenanceKeys(command, { [name]: "fixture" }),
        ).toThrow("Remove signing keys");
      }
    }
  }
  for (const variable of ["RELAYER_KEYPAIR_PATH", "FOLIOCASH_PLANNER_KEY_B64"])
    expect(() =>
      materializeKeys(
        "/not-a-real-directory",
        { [variable]: "fixture" },
        "worker:init",
      ),
    ).toThrow("Remove signing keys");
  expect(() =>
    checkMaintenanceKeys("preflight", { FOLIOCASH_PLANNER_KEY_B64: "fixture" }),
  ).not.toThrow();
  expect(() =>
    checkMaintenanceKeys("worker", { FOLIOCASH_PLANNER_KEY_B64: "fixture" }),
  ).not.toThrow();
});
