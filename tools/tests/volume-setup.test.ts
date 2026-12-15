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
import { runtimeField } from "../operations/metadata-volume";
import { inspectEmptySettings } from "../operations/empty-settings";
import { inspectDirectory, inspectGuard } from "../operations/inspect-volume";
import {
  bunIdentity,
  matchMount,
  setupMount,
  hasChown,
} from "../operations/volume-environment";
import { stageVolume, volumePayload } from "../operations/stage-volume";
import {
  installationTarget,
  verifiedVolume,
} from "../operations/volume-target";

const project = randomUUID(),
  envId = randomUUID(),
  worker = randomUUID(),
  volume = randomUUID(),
  name = "worker-data";
const target = installationTarget(project, envId, worker, name, volume);
const runtime = {
  NODE_ENV: "production",
  BUN_INSTALL_BIN: "/usr/local/bin",
  RAILWAY_PROJECT_ID: project,
  RAILWAY_SERVICE_NAME: "worker",
  RAILWAY_SERVICE_ID: worker,
  RAILWAY_ENVIRONMENT_ID: envId,
  RAILWAY_VOLUME_NAME: name,
  RAILWAY_VOLUME_ID: volume,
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
      installationTarget(project, envId, worker, "other", volume),
    ),
  ).toThrow();
  expect(() =>
    installationTarget(project, project.toUpperCase(), worker, name, volume),
  ).toThrow();
  expect(() =>
    installationTarget("not-a-project", envId, worker, name, volume),
  ).toThrow();
});

test("exact platform metadata is allowed without admitting unknown settings or a replacement volume", () => {
  const hosted = {
    ...runtime,
    RAILWAY_ENVIRONMENT: "production",
    RAILWAY_ENVIRONMENT_NAME: "production",
    RAILWAY_REPLICA_ID: randomUUID(),
  };
  expect(setupMount(hosted, mount, 0, target)).toBe(mount);
  for (const override of [
    { RAILWAY_ENVIRONMENT: "other" },
    { RAILWAY_ENVIRONMENT_NAME: undefined },
    { RAILWAY_REPLICA_INCARNATION: "a b" },
    { RAILWAY_REPLICA_INCARNATION: "1\n" },
    { RAILWAY_REPLICA_INCARNATION: "1" },
    { RAILWAY_REPLICA_PRIVATE_KEY: "injected" },
    { RAILWAY_VOLUME_ID: randomUUID() },
    { RAILWAY_VOLUME_ID: project },
    { RAILWAY_VOLUME_ID: undefined },
    { RAILWAY_BUILD_ID: randomUUID() },
  ])
    expect(() =>
      setupMount({ ...hosted, ...override }, mount, 0, target),
    ).toThrow();
  expect(
    installationTarget(project, envId, worker, name, randomUUID()),
  ).not.toBe(target);
});

test("allow only the documented Runtime V2 marker alongside an isolated, authenticated mount", () => {
  const flagged = {
    ...runtime,
    RAILWAY_BETA_ENABLE_RUNTIME_V2: "1",
    RAILWAY_OTHER_EMPTY: "",
  };
  expect(setupMount(flagged, mount, 0, target)).toBe(mount);
  for (const variation of [
    { RAILWAY_BETA_ENABLE_RUNTIME_V2: "0" },
    { RAILWAY_BETA_ENABLE_RUNTIME_V2: "true" },
    { RAILWAY_BETA_ENABLE_RUNTIME_V2: "1\n" },
    { RAILWAY_BETA_ENABLE_RUNTIME_V2: "1 " },
    { RAILWAY_BETA_ENABLE_RUNTIME_V2_EXTRA: "1" },
    { RAILWAY_BETA_ENABLE_RUNTIME_V3: "1" },
    { RAILWAY_RUN_UID: "0" },
    { RAILWAY_TOKEN: "set" },
    { RAILWAY_TCP_PROXY_PORT: "4040" },
    { RAILWAY_PUBLIC_DOMAIN: "set" },
    { RAILWAY_VOLUME_ID: randomUUID() },
    { RAILWAY_OTHER_EMPTY: "set" },
    { FOLIOCASH_BACKUP_KEY_B64: "set" },
  ])
    expect(() =>
      setupMount({ ...flagged, ...variation }, mount, 0, target),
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

test("staging includes only the preparation entry and two shared checks and an entrypoint pinned to the reviewed image and target", () => {
  const dir = mkdtempSync(join(tmpdir(), "folio-volume-"));
  try {
    const args = ["--stage", dir, "--target-sha256", target];
    const files = volumePayload(root, target);
    expect([...files.keys()]).toEqual([
      "Dockerfile",
      "prepare-volume.ts",
      "volume-environment.ts",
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
        installationTarget(project, envId, worker, "second", volume),
      ]).contextSha256,
    ).not.toBe(first.contextSha256);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspection context omits the mutable setup entry, clients and application", () => {
  const dir = mkdtempSync(join(tmpdir(), "folio-inspect-"));
  try {
    const receipt = stageVolume(root, [
      "--stage-inspection",
      dir,
      "--target-sha256",
      target,
    ]);
    expect(receipt.task).toBe("inspect");
    expect(receipt.deploymentAuthorized).toBeFalse();
    expect(receipt.files).toEqual([
      "Dockerfile",
      "inspect-volume.ts",
      "volume-environment.ts",
      "volume-target.ts",
    ]);
    expect(readdirSync(dir).sort()).toEqual(receipt.files);
    for (const [name, body] of volumePayload(root, target, "inspect")) {
      expect(readFileSync(join(dir, name))).toEqual(body);
      expect(body.toString()).not.toMatch(
        /writeFile|mkdir|chmod|chownSync|unlink|renameSync|sendTransaction|fetch\(|child_process|prepare-volume|from ["']@/,
      );
    }
    expect(readFileSync(join(dir, "Dockerfile"), "utf8")).toContain(
      '"/setup/inspect-volume.ts","--target-sha256","' + target + '"',
    );
    expect(() => volumePayload(root, target, "unknown" as "inspect")).toThrow(
      "UNKNOWN_VOLUME_TASK",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diagnosis only reports known metadata categories for the private target", () => {
  const info = inspectGuard(
    {
      ...runtime,
      RAILWAY_BUILD_ID: "sensitive",
      RAILWAY_EXTRA_SETTING: "sensitive",
      UNFAMILIAR_CREDENTIAL: "sensitive",
    },
    mount,
    target,
    0,
  );
  expect(info).toMatchObject({
    rootProcess: true,
    additionalMetadata: ["RAILWAY_BUILD_ID"],
    unrecognized: 2,
    otherRailway: 1,
    filesystem: "ext4",
    mountAccepted: true,
  });
  expect(JSON.stringify(info)).not.toMatch(
    /sensitive|RAILWAY_EXTRA_SETTING|UNFAMILIAR_CREDENTIAL|sda1/,
  );
  for (const env of [
    { ...runtime, RAILWAY_SERVICE_ID: randomUUID() },
    { ...runtime, RAILWAY_VOLUME_NAME: "changed" },
    { ...runtime, RAILWAY_VOLUME_ID: randomUUID() },
    { ...runtime, RAILWAY_VOLUME_MOUNT_PATH: "/other" },
    { ...runtime, RAILWAY_PUBLIC_DOMAIN: "public" },
    { ...runtime, RAILWAY_TCP_PROXY_PORT: "443" },
    { ...runtime, RAILWAY_RUN_UID: "0" },
    { ...runtime, RAILWAY_DEPLOYMENT_ID: "" },
  ])
    expect(() => inspectGuard(env, mount, target, 0)).toThrow(
      "UNCONFIRMED_TARGET",
    );
  for (const bad of [
    "",
    mount.replace("ext4", "overlay"),
    mount.replace("rw,nosuid", "ro,nosuid"),
    mount + "\n" + mount.replace("/data ", "/data/worker "),
  ])
    expect(inspectGuard(runtime, bad, target, 0).mountAccepted).toBeFalse();
});

test("require exactly one effective CHOWN capability before directory creation", () => {
  expect(hasChown("Name:\tbun\nCapEff:\t0000000000000001\n")).toBeTrue();
  expect(hasChown("CapEff:\t00000000a80425fb")).toBeTrue();
  expect(hasChown("CapEff:\t0000000000000002")).toBeFalse();
  for (const text of [
    "",
    "CapPrm: 1",
    "CapEff: z",
    "CapEff: 01\nCapEff: 01",
    "CapEff: 00000000000000001",
  ])
    expect(hasChown(text)).toBeNull();
});

test("the opened directory must belong to the reviewed mount", () => {
  expect(() =>
    matchMount("pos:\t0\nmnt_id:\t42\nino:\t1\n", "42"),
  ).not.toThrow();
  for (const info of [
    "",
    "mnt_id: 43",
    "mnt_id: 042",
    "mnt_id: 42\nmnt_id: 42",
    "mnt_id: 42x",
  ])
    expect(() => matchMount(info, "42")).toThrow("MOUNT_MISMATCH");
});

test("blocked inspection identifies its phase without exposing settings or paths", () => {
  let phase = "";
  const step = (p: string) => {
    phase = p;
  };
  for (const [changes, reason] of [
    [{ RAILWAY_PROJECT_ID: "" }, "target_metadata"],
    [{ RAILWAY_VOLUME_NAME: "another" }, "target_match"],
    [{ RAILWAY_DEPLOYMENT_ID: "" }, "deployment"],
    [{ RAILWAY_VOLUME_MOUNT_PATH: "/" }, "mount_path"],
    [{ RAILWAY_TCP_PROXY_PORT: "443" }, "privacy_or_uid"],
  ] as const) {
    expect(() =>
      inspectGuard({ ...runtime, ...changes }, mount, target, 0, step),
    ).toThrow();
    expect(phase).toBe(reason);
  }
  expect(() =>
    inspectDirectory(
      join(tmpdir(), randomUUID()),
      { uid: 1000, gid: 1000 },
      "42",
      step,
    ),
  ).toThrow();
  expect(phase).toBe("open_root");
});

const diagnostic = {
  ...runtime,
  RAILWAY_RUNTIME_INDEX: "must-not-appear",
  RAILWAY_ENVIRONMENT: "production",
  RAILWAY_ENVIRONMENT_NAME: "production",
};

test("the diagnostic distinguishes missing pins, public settings and root without emitting names", () => {
  for (const uid of [0, undefined, -1, NaN])
    expect(runtimeField(diagnostic, target, uid)).toEqual({
      status: "withheld",
      phase: "user",
    });
  for (const [change, phase] of [
    [{ RAILWAY_PROJECT_ID: undefined }, "target_metadata"],
    [{ RAILWAY_VOLUME_ID: "malformed" }, "target_metadata"],
    [{ RAILWAY_SERVICE_NAME: "web" }, "target_match"],
    [{ RAILWAY_PROJECT_ID: randomUUID() }, "target_match"],
    [{ RAILWAY_VOLUME_ID: randomUUID() }, "target_match"],
    [{ RAILWAY_DEPLOYMENT_ID: "" }, "deployment"],
    [{ NODE_ENV: "development" }, "deployment"],
    [{ RAILWAY_VOLUME_MOUNT_PATH: "/different" }, "mount_path"],
    [{ RAILWAY_ENVIRONMENT: "mismatch" }, "environment"],
    [
      { RAILWAY_ENVIRONMENT: undefined, RAILWAY_ENVIRONMENT_NAME: undefined },
      "environment",
    ],
    ...[
      "RAILWAY_RUN_UID",
      "RAILWAY_PUBLIC_DOMAIN",
      "RAILWAY_STATIC_URL",
      "RAILWAY_TCP_APPLICATION_PORT",
      "RAILWAY_TCP_PROXY_DOMAIN",
      "RAILWAY_TCP_PROXY_PORT",
    ].map((k) => [{ [k]: "set" }, "privacy"] as const),
  ] as const)
    expect(runtimeField({ ...diagnostic, ...change }, target, 1000)).toEqual({
      status: "withheld",
      phase,
    });
  expect(runtimeField(diagnostic, "wrong", 1000)).toEqual({
    status: "withheld",
    phase: "arguments",
  });
});

test("the field report separates empty keys and unrelated settings without echoing values", () => {
  const settings = {
    ...diagnostic,
    RAILWAY_PRIVATE_RUNTIME_LABEL: "never-log",
    RAILWAY_RUNTIME_URL: "never-log",
    RAILWAY_EMPTY: "",
    RAILWAY_TCP_PROXY_DOMAIN: "",
    OTHER_EMPTY: "",
    USER_DEFINED_SECRET: "never-log",
    RAILWAY_lowercase: "never-log",
    ["RAILWAY_FIELD\n"]: "never-log",
    ["RAILWAY_" + "A".repeat(62)]: "never-log",
  };
  const result = runtimeField(settings, target, 1000);
  expect(result).toEqual({
    status: "platform_fields",
    installationTargetSha256: target,
    empty: 3,
    unrelated: 1,
    unreported: 3,
    platformNames: [
      "RAILWAY_PRIVATE_RUNTIME_LABEL",
      "RAILWAY_RUNTIME_INDEX",
      "RAILWAY_RUNTIME_URL",
    ],
  });
  expect(JSON.stringify(result)).not.toMatch(
    /never-log|must-not-appear|USER_DEFINED|lowercase|FIELD|OTHER_EMPTY/,
  );
  expect(() => setupMount(settings, mount, 0, target)).toThrow();
  expect(
    runtimeField({ ...diagnostic, RAILWAY_RUNTIME_INDEX: "" }, target, 1000),
  ).toEqual({
    status: "platform_fields",
    installationTargetSha256: target,
    empty: 1,
    unrelated: 0,
    unreported: 0,
    platformNames: [],
  });
});

test("the diagnostic caps reported names independently of the setup allowlist", () => {
  const settings = {
    ...diagnostic,
    RAILWAY_AUTH: "never-log",
    RAILWAY_TOKEN: "never-log",
    RAILWAY_PRIVATE_KEY: "never-log",
    RAILWAY_DATABASE_URL: "never-log",
    RAILWAY_ANY: "never-log",
  };
  expect(runtimeField(settings, target, 1000)).toEqual({
    status: "platform_fields",
    installationTargetSha256: target,
    empty: 0,
    unrelated: 0,
    unreported: 2,
    platformNames: [
      "RAILWAY_ANY",
      "RAILWAY_AUTH",
      "RAILWAY_DATABASE_URL",
      "RAILWAY_PRIVATE_KEY",
    ],
  });
  for (const key of [
    "RAILWAY_TOKEN",
    "RAILWAY_PRIVATE_KEY",
    "RAILWAY_AUTH",
    "RAILWAY_DATABASE_URL",
    "RAILWAY_ANY",
  ])
    expect(() =>
      setupMount({ ...runtime, [key]: "any" }, mount, 0, target),
    ).toThrow();
});

test("the metadata-only image has no filesystem or network client", () => {
  const files = volumePayload(root, target, "metadata");
  expect([...files.keys()]).toEqual([
    "Dockerfile",
    "metadata-volume.ts",
    "volume-environment.ts",
    "volume-target.ts",
  ]);
  expect(files.get("Dockerfile")?.toString()).toContain(
    'USER bun\nENTRYPOINT ["bun","--no-env-file","/setup/metadata-volume.ts"',
  );
  for (const content of files.values())
    expect(content.toString()).not.toMatch(
      /node:fs|Bun\.file|child_process|fetch\(|prepare-volume|inspect-volume|node:net/,
    );
});

const providerNames = [
  "SOLANA_RPC_URL",
  "SOLANA_WS_URL",
  "COINGECKO_PRO_API_KEY",
  ...["ENDPOINT", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"].map(
    (suffix) => "FOLIOCASH_BACKUP_S3_" + suffix,
  ),
];

function configuredWorker() {
  return {
    ...runtime,
    RAILWAY_ENVIRONMENT_NAME: "production",
    RAILWAY_ENVIRONMENT: "production",
    RAILWAY_BETA_ENABLE_RUNTIME_V2: "1",
    ...Object.fromEntries(providerNames.map((k) => [k, "synthetic-never-log"])),
  } as Record<string, string | undefined>;
}

test("the empty-setting diagnostic removes service names without reading any of their values", () => {
  const env = configuredWorker();
  let reads = 0;
  for (const k of providerNames) {
    Object.defineProperty(env, k, {
      configurable: true,
      enumerable: true,
      get() {
        reads++;
        throw Error("private");
      },
    });
  }
  env.RAILWAY_GIT_BRANCH = "";
  env.OLDPWD = "";
  env.BUN_ENV = "";
  env.RAILWAY_REPLICA_REGION = "us-west2";
  env.ARBITRARY_PRIVATE_NAME = "";
  env["RAILWAY_PRIVATE\nVALUE"] = "";
  env["RAILWAY_" + "A".repeat(60)] = "";
  env["RAILWAY_lowercase"] = "";
  expect(inspectEmptySettings(env, target, 1000)).toEqual({
    status: "empty_settings",
    installationTargetSha256: target,
    names: ["BUN_ENV", "OLDPWD", "RAILWAY_GIT_BRANCH"],
    withheldCount: 4,
  });
  expect(reads).toBe(0);
  for (const k of providerNames) expect(Object.hasOwn(env, k)).toBeFalse();
});

test("empty-setting reports are bounded, exclude required keys even if blank and cannot authorize a provider call", () => {
  for (const k of providerNames) {
    const settings = configuredWorker();
    settings[k] = "";
    expect(inspectEmptySettings(settings, target, 1000)).toEqual({
      status: "empty_settings",
      installationTargetSha256: target,
      names: [],
      withheldCount: 0,
    });
  }
  const env = configuredWorker();
  for (const name of [
    "CI",
    "RAILWAY_PUBLIC_DOMAIN",
    "RAILWAY_STATIC_URL",
    "RAILWAY_TCP_PROXY_DOMAIN",
    "RAILWAY_GIT_BRANCH",
    "RAILWAY_RUN_UID",
  ])
    env[name] = "";
  expect(inspectEmptySettings(env, target, 1000)).toEqual({
    status: "empty_settings",
    installationTargetSha256: target,
    names: [
      "CI",
      "RAILWAY_GIT_BRANCH",
      "RAILWAY_PUBLIC_DOMAIN",
      "RAILWAY_RUN_UID",
    ],
    withheldCount: 2,
  });
});

test("scope drift, nonempty additions, missing service settings and failed cleanup withhold every name", () => {
  function mustWithhold(
    env: Record<string, string | undefined>,
    pin: string = target,
    uid: number | undefined = 1000,
  ) {
    expect(inspectEmptySettings(env, pin, uid)).toEqual({ status: "withheld" });
  }
  const env = { ...configuredWorker(), RAILWAY_GIT_BRANCH: "" };
  for (const uid of [0, -1, NaN, 1.5]) mustWithhold({ ...env }, target, uid);
  expect(inspectEmptySettings({ ...env }, target, undefined)).toEqual({
    status: "withheld",
  });
  for (const pin of ["", "a".repeat(64), target + "x"])
    mustWithhold({ ...env }, pin);
  for (const k of providerNames) {
    const missing = configuredWorker();
    delete missing[k];
    missing.RAILWAY_TEST_EMPTY = "";
    expect(inspectEmptySettings(missing, target, 1000)).toEqual({
      status: "missing_service_setting",
    });
    expect(
      providerNames.some((name) => Object.hasOwn(missing, name)),
    ).toBeFalse();
    const sticky = new Proxy(configuredWorker(), {
      deleteProperty(t, p) {
        return p === k || Reflect.deleteProperty(t, p);
      },
    });
    mustWithhold(sticky);
  }
  for (const patch of [
    { NODE_ENV: "test" },
    { RAILWAY_SERVICE_NAME: "web" },
    { RAILWAY_DEPLOYMENT_ID: "invalid" },
    { RAILWAY_ENVIRONMENT_NAME: "other" },
    { RAILWAY_ENVIRONMENT: "other" },
    { RAILWAY_VOLUME_ID: randomUUID() },
    { RAILWAY_PROJECT_ID: randomUUID() },
    { RAILWAY_VOLUME_MOUNT_PATH: "/other" },
    { RAILWAY_SERVICE_ID: randomUUID() },
    { RAILWAY_ENVIRONMENT_ID: randomUUID() },
    { RAILWAY_VOLUME_NAME: "replica" },
    { RAILWAY_BETA_ENABLE_RUNTIME_V2: "yes" },
    { RAILWAY_PUBLIC_DOMAIN: "x" },
    { RAILWAY_TCP_PROXY_PORT: "123" },
    { RAILWAY_RUN_UID: "0" },
    { RAILWAY_TOKEN: "secret" },
    { RAILWAY_PRIVATE_TEST: " " },
    { BUN_EXTRA: "nonempty" },
    { PLANNER_KEYPAIR_PATH: "private" },
    { FOLIOCASH_PLANNER_KEY_B64: "private" },
  ])
    mustWithhold({ ...env, ...patch });
});

test("the credential-blind image stages separately, non-root, with no filesystem, provider or network code", () => {
  const files = volumePayload(root, target, "empty-settings");
  expect([...files.keys()]).toEqual([
    "Dockerfile",
    "empty-settings.ts",
    "volume-environment.ts",
    "volume-target.ts",
  ]);
  const dockerfile = files.get("Dockerfile")!.toString();
  expect(dockerfile).toContain(
    'USER bun\nENTRYPOINT ["bun","--no-env-file","/setup/empty-settings.ts","--target-sha256","' +
      target +
      '"]',
  );
  for (const content of files.values())
    expect(content.toString()).not.toMatch(
      /node:(?:fs|net|http|tls|child_process)|Bun\.(?:file|serve|spawn|write|connect|S3Client)|fetch\(|WebSocket|sqlite|prepare-volume|metadata-volume|probe-host|synthetic-never-log/,
    );
  const dir = mkdtempSync(join(tmpdir(), "folio-empty-settings-"));
  try {
    const args = ["--stage-empty-settings", dir, "--target-sha256", target];
    expect(() => stageVolume(root, [...args, "extra"])).toThrow();
    const result = stageVolume(root, args);
    expect(result.task).toBe("empty-settings");
    expect(result.deploymentAuthorized).toBeFalse();
    expect(readdirSync(dir).sort()).toEqual([...files.keys()].sort());
    for (const [name, content] of files)
      expect(readFileSync(join(dir, name)).equals(content)).toBeTrue();
    expect(() => stageVolume(root, args)).toThrow();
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
