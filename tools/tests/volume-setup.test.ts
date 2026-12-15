import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunIdentity, setupMount } from "../operations/prepare-volume";
import { stageVolume, volumePayload } from "../operations/stage-volume";
import {
  installationTarget,
  verifiedVolume,
} from "../operations/volume-target";

const project = randomUUID(),
  envId = randomUUID(),
  worker = randomUUID(),
  name = "worker-data";
const target = installationTarget(project, envId, worker, name);
const runtime = {
  NODE_ENV: "production",
  BUN_INSTALL_BIN: "/usr/local/bin",
  RAILWAY_PROJECT_ID: project,
  RAILWAY_SERVICE_NAME: "worker",
  RAILWAY_SERVICE_ID: worker,
  RAILWAY_ENVIRONMENT_ID: envId,
  RAILWAY_VOLUME_NAME: name,
  RAILWAY_VOLUME_MOUNT_PATH: "/data",
  RAILWAY_DEPLOYMENT_ID: randomUUID(),
};
const mount =
  "42 32 8:0 / /data rw,nosuid,nodev shared:20 - ext4 /dev/sda1 rw,relatime";
const root = process.cwd();

test("the preparation image is bound to an isolated worker and single writable mount", () => {
  expect(setupMount(runtime, mount, 0, target)).toBe(mount);
  for (const id of [1, 1000, undefined])
    expect(() => setupMount(runtime, mount, id, target)).toThrow();
  for (const varName of [
    "RAILWAY_RUN_UID",
    "RAILWAY_TCP_PROXY_DOMAIN",
    "RAILWAY_TCP_PROXY_PORT",
    "RAILWAY_TCP_APPLICATION_PORT",
    "RAILWAY_PUBLIC_DOMAIN",
    "RAILWAY_STATIC_URL",
  ]) {
    expect(() =>
      verifiedVolume({ ...runtime, [varName]: "configured" }, mount, target),
    ).toThrow();
  }
  for (const varName of [
    "RAILWAY_TOKEN",
    "RAILWAY_PROJECT_TOKEN",
    "WORKER_SHARED_SECRET",
    "GITHUB_TOKEN",
    "PRIVATE_KEY",
    "PLANNER_KEYPAIR_PATH",
    "ACCESS_KEY_ID",
    "SECRET_ACCESS_KEY",
    "FOLIOCASH_BACKUP_KEY_B64",
    "FOLIOCASH_GRANT_TREASURY_KEY_B64",
    "SOLANA_RPC_URL",
    "COINGECKO_PRO_API_KEY",
    "DATABASE_PATH",
    "PRIVY_APP_SECRET",
    "UNREVIEWED_PARAMETER",
  ])
    expect(() =>
      setupMount({ ...runtime, [varName]: "configured" }, mount, 0, target),
    ).toThrow();
  for (const key of Object.keys(runtime).filter(
    (k) => k !== "BUN_INSTALL_BIN",
  )) {
    expect(() =>
      setupMount({ ...runtime, [key]: undefined }, mount, 0, target),
    ).toThrow();
  }
  for (const view of [
    "",
    mount.replace(",relatime", ",ro"),
    mount.replace("ext4", "tmpfs"),
    mount + "\n" + mount.replace("/data ", "/data/worker "),
  ])
    expect(() => setupMount(runtime, view, 0, target)).toThrow();
  expect(() =>
    setupMount(
      runtime,
      mount,
      0,
      installationTarget(project, envId, worker, "other"),
    ),
  ).toThrow();
  expect(() =>
    installationTarget(project, project.toUpperCase(), worker, name),
  ).toThrow();
  expect(() =>
    installationTarget("not-a-project", envId, worker, name),
  ).toThrow();
});

test("only an unambiguous, unprivileged image user can own the directory", () => {
  const bun = "bun:x:1001:1002::/home/bun:/bin/bash";
  expect(bunIdentity("root:x:0:0::/root:/bin/bash\n" + bun + "\n")).toEqual({
    uid: 1001,
    gid: 1002,
  });
  for (const passwd of [
    "",
    bun + "\n" + bun,
    bun.replace("1001", "0"),
    bun.replace("1002", "0"),
    "bun:x:1000:",
    "bun:x:0001:1000",
    "bun:x:-1:4",
  ])
    expect(() => bunIdentity(passwd)).toThrow();
});

test("staging includes exactly two scripts and an entrypoint pinned to the reviewed image and target", () => {
  const dir = mkdtempSync(join(tmpdir(), "folio-volume-"));
  try {
    const args = ["--stage", dir, "--target-sha256", target];
    const files = volumePayload(root, target);
    expect([...files.keys()]).toEqual([
      "Dockerfile",
      "prepare-volume.ts",
      "volume-target.ts",
    ]);
    const first = stageVolume(root, args);
    expect(first.deploymentAuthorized).toBeFalse();
    expect(first.installationTargetSha256).toBe(target);
    expect(first.contextSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(readdirSync(dir).sort()).toEqual([...files.keys()]);
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    for (const [key, contents] of files) {
      expect(readFileSync(join(dir, key))).toEqual(contents);
      expect(lstatSync(join(dir, key)).mode & 0o777).toBe(0o644);
      for (const pin of [project, worker, envId])
        expect(contents.toString()).not.toContain(pin);
    }
    const recipe = files.get("Dockerfile")!.toString();
    expect(recipe.split("\n")[0]).toBe(
      readFileSync("Dockerfile.worker", "utf8").split("\n")[0],
    );
    expect(recipe).toContain(
      'USER 0\nENTRYPOINT ["bun","--no-env-file","/setup/prepare-volume.ts","--target-sha256","' +
        target +
        '"]',
    );
    expect(recipe).not.toMatch(/RUN |CMD |ARG |ADD |EXPOSE /);
    expect(() => stageVolume(root, args)).toThrow("USE_EMPTY_STAGE");
    expect(() => stageVolume(root, [...args, "--upload"])).toThrow(
      "STAGE_ARGUMENTS_REQUIRED",
    );
    for (const pin of [
      "",
      target.toUpperCase(),
      "0".repeat(64),
      target + "\nCMD worker",
    ])
      expect(() => volumePayload(root, pin)).toThrow(
        "EXPECTED_TARGET_REQUIRED",
      );
    const next = mkdtempSync(join(dir, "changed-"));
    expect(
      stageVolume(root, [
        "--stage",
        next,
        "--target-sha256",
        installationTarget(project, envId, worker, "second"),
      ]).contextSha256,
    ).not.toBe(first.contextSha256);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a mutable base image or redirected setup source blocks staging", () => {
  const sample = mkdtempSync(join(tmpdir(), "folio-context-"));
  try {
    writeFileSync(join(sample, "Dockerfile.worker"), "FROM oven/bun:latest\n");
    expect(() => volumePayload(sample, target)).toThrow(
      "PINNED_IMAGE_REQUIRED",
    );
    writeFileSync(
      join(sample, "Dockerfile.worker"),
      readFileSync("Dockerfile.worker"),
    );
    mkdirSync(join(sample, "tools"));
    symlinkSync(
      join(root, "tools/operations"),
      join(sample, "tools/operations"),
    );
    expect(() => volumePayload(sample, target)).toThrow("SOURCE_PARENT");
  } finally {
    rmSync(sample, { recursive: true, force: true });
  }
});
