import { expect, test } from "bun:test";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { LaunchBudgetSchema } from "@foliocash/contracts";
import publicBudget from "../../config/launch-budget.json";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  b,
  db,
  funds,
  other,
  principal,
  r,
  treasury,
  validity,
} from "../../apps/worker/tests/fixtures";
import { grantTx } from "../../apps/worker/src/grants";
import { Jobs } from "../../apps/worker/src/jobs";
import {
  ATTEMPT_LEDGER,
  HANDOFF_ORIGIN,
  openingMarker,
} from "../../apps/worker/src/attempt-ledger";
import { provisionedLaunch, RETIRED } from "../../apps/worker/src/db";
import {
  backupDatabase,
  backupIfDue,
  previousPredeploy,
  preparePredeploy,
  confirmPredeploy,
  releaseExportSource,
  productionBackupArgs,
  productionBackupSettings,
  verifyBackupMarker,
  savePredeployArchive,
} from "../backup-db";
import {
  deploymentDigest,
  EXPORT_FENCE,
  exportJobDigest,
  journalDigest,
} from "../../apps/worker/src/release-export";
import { restoreDatabase } from "../restore-db";
import { digest } from "../operations/backup";

function fixture() {
  const { file, jobs } = db();
  const directory = dirname(file),
    keyPath = join(directory, "key"),
    output = join(directory, "snapshot.fcb"),
    destination = join(directory, "restored.sqlite");
  writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
  const snapshot = {
    databasePath: file,
    budget: b,
    keyPath,
    output,
    now: 1_800_000_000_000,
  };
  const restore = { archive: output, destination, keyPath, budget: b };
  const env = {
    FOLIOCASH_BACKUP_DIR: directory,
    FOLIOCASH_BACKUP_KEY_PATH: keyPath,
  };
  return { directory, jobs, snapshot, restore, env };
}

test("live WAL snapshot recovers the original unknown grant, signed identity, deduplication and funding", async () => {
  const { jobs, snapshot, restore } = fixture();
  jobs.db.exec("PRAGMA wal_autocheckpoint=0");
  const j = jobs.reserveGrant(principal, funds);
  const tx = grantTx(j.owner, r, b, validity.blockhash);
  tx.sign([treasury]);
  const raw = tx.serialize();
  await jobs.prepare(j.id, raw, validity, tx.message.serialize());
  jobs.submitted(j.id);
  jobs.unknown(j.id);
  expect(lstatSync(snapshot.databasePath + "-wal").size).toBeGreaterThan(0);
  const receipt = await backupDatabase(snapshot);
  expect(receipt.sha256).toBe(await digest(snapshot.output));
  expect(lstatSync(snapshot.output).mode & 0o777).toBe(0o600);
  const blob = readFileSync(snapshot.output);
  for (const forbidden of [
    Buffer.from("SQLite format 3"),
    Buffer.from(j.owner),
    Buffer.from(raw),
  ])
    expect(blob.includes(forbidden)).toBeFalse();
  expect(await restoreDatabase(restore)).toEqual({
    lastBackupAt: snapshot.now,
    bytes: receipt.bytes,
    archiveSha256: receipt.sha256,
  });
  expect(existsSync(restore.destination + "-wal")).toBeFalse();
  expect(existsSync(restore.destination + "-journal")).toBeFalse();
  const resumed = new Jobs(restore.destination, b);
  try {
    expect(resumed.read("restoreHold")).toEqual({
      restoredAt: expect.any(Number),
      archiveSha256: receipt.sha256,
    });
    expect(resumed.get(j.id).bytes).toEqual(raw);
    expect(resumed.get(j.id).progress.stage).toBe("unknown");
    expect(resumed.reserveGrant(principal, funds).id).toBe(j.id);
    expect(() => resumed.assertWritable()).toThrow("reconciliation");
    expect(() => resumed.reserveGrant(other, funds)).toThrow("reconciliation");
    expect(resumed.grantCapacity(funds)).toBe(1n);
    expect(resumed.pending().length).toBe(1);
    expect(lstatSync(restore.destination).mode & 0o777).toBe(0o600);
  } finally {
    resumed.close();
  }
  const reopened = new Jobs(restore.destination, b);
  try {
    await expect(
      backupIfDue({
        ...snapshot,
        databasePath: restore.destination,
        env: {
          FOLIOCASH_BACKUP_DIR: dirname(restore.destination),
          FOLIOCASH_BACKUP_KEY_PATH: snapshot.keyPath,
        },
      }),
    ).rejects.toThrow("reconciliation");
    expect(reopened.read("restoreHold")).toMatchObject({
      archiveSha256: receipt.sha256,
    });
  } finally {
    reopened.close();
  }
  await expect(backupDatabase(snapshot)).rejects.toThrow();
  await expect(restoreDatabase(restore)).rejects.toThrow("unused");
  expect(jobs.get(j.id).progress.stage).toBe("unknown");
});

test("bad key, altered header, ciphertext, tag, length or launch never publish a restored database", async () => {
  const { directory, snapshot, restore } = fixture();
  await backupDatabase(snapshot);
  const blob = readFileSync(snapshot.output);
  const wrong = join(directory, "wrong");
  writeFileSync(wrong, randomBytes(32), { mode: 0o600 });
  await expect(
    restoreDatabase({ ...restore, keyPath: wrong }),
  ).rejects.toThrow();
  await expect(
    restoreDatabase({
      ...restore,
      budget: { ...b, relayerBudgetLamports: "20001" },
    }),
  ).rejects.toThrow();
  for (const offset of [0, 10, 17, 34, blob.length - 1]) {
    const copy = Buffer.from(blob);
    copy[offset] ^= 1;
    writeFileSync(snapshot.output, copy);
    await expect(restoreDatabase(restore)).rejects.toThrow();
  }
  writeFileSync(snapshot.output, blob.subarray(0, -12));
  await expect(restoreDatabase(restore)).rejects.toThrow();
  expect(existsSync(restore.destination)).toBeFalse();
  expect(readdirSync(directory).filter((f) => f.startsWith(".folio-"))).toEqual(
    [],
  );
});

test("restore refuses stale database sidecars, unsafe keys and schema drift", async () => {
  const { jobs, directory, snapshot, restore } = fixture();
  const keyLink = join(directory, "symlink");
  symlinkSync(snapshot.keyPath, keyLink);
  await expect(
    backupDatabase({ ...snapshot, keyPath: keyLink }),
  ).rejects.toThrow();
  chmodSync(snapshot.keyPath, 0o644);
  await expect(backupDatabase(snapshot)).rejects.toThrow("private");
  chmodSync(snapshot.keyPath, 0o600);
  await backupDatabase(snapshot);
  writeFileSync(restore.destination + "-wal", "old");
  await expect(restoreDatabase(restore)).rejects.toThrow("unused");
  expect(existsSync(restore.destination)).toBeFalse();
  jobs.db.exec("PRAGMA user_version=2");
  await expect(
    backupDatabase({ ...snapshot, output: join(directory, "changed.fcb") }),
  ).rejects.toThrow("schema");
});

test("daily rotation is bounded, survives restart, and local exports never pass the off-volume gate", async () => {
  const { directory, snapshot, env } = fixture();
  const daily = { ...snapshot, env };
  expect((await backupIfDue({ ...daily, env: {} })).status).toBe("disabled");
  await expect(
    backupIfDue({
      ...daily,
      env: { FOLIOCASH_BACKUP_KEY_PATH: snapshot.keyPath },
    }),
  ).rejects.toThrow();
  await expect(
    backupIfDue({
      ...daily,
      env: { ...env, FOLIOCASH_BACKUP_S3_ENDPOINT: "https://example.com" },
    }),
  ).rejects.toThrow();
  const first = await backupIfDue(daily);
  expect(first.status).toBe("saved");
  expect(first.offVolume).toBeFalse();
  const current = await backupIfDue({
    ...daily,
    now: snapshot.now + 86_399_999,
  });
  expect(current.status).toBe("current");
  expect(current.sha256).toBe(first.sha256);
  await expect(
    backupIfDue({ ...daily, now: snapshot.now - 1 }),
  ).rejects.toThrow("clock");
  for (let i = 1; i <= 8; i++) {
    const next = await backupIfDue({
      ...daily,
      now: snapshot.now + i * 86_400_000,
    });
    expect(next.status).toBe("saved");
    expect(next.sha256).not.toBe(first.sha256);
  }
  expect(readdirSync(directory).filter((f) => f.endsWith(".fcb")).length).toBe(
    7,
  );
});

test("the documented backup and restore CLI accepts absolute paths and redacts error output", async () => {
  const { directory, snapshot, restore, env } = fixture();
  const budgetPath = join(directory, "budget.json");
  writeFileSync(budgetPath, JSON.stringify(b));
  async function run(args: string[], overrides: Record<string, string> = {}) {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", ...args], {
      env: {
        ...env,
        FOLIOCASH_LAUNCH_BUDGET_PATH: budgetPath,
        DATABASE_PATH: snapshot.databasePath,
        ...overrides,
      },
    });
    const log = result.stdout.toString() + result.stderr.toString();
    expect(log).not.toContain(directory);
    expect(log).not.toContain(b.grantTreasury);
    return result;
  }
  expect(
    (await run(["tools/backup-db.ts", "--", "--output", snapshot.output]))
      .exitCode,
  ).toBe(0);
  const args = [
    "tools/restore-db.ts",
    "--archive",
    snapshot.output,
    "--destination",
    restore.destination,
  ];
  const result = await run(args);
  expect(result.exitCode).toBe(0);
  expect(
    JSON.parse(result.stdout.toString()).requiresReconciliation,
  ).toBeTrue();
  expect((await run(args)).exitCode).toBe(1);
  const forced = await run(["tools/backup-db.ts", "--pre-deploy"]);
  expect(forced.exitCode).toBe(0);
  expect(Object.keys(JSON.parse(forced.stdout.toString()))).toEqual([
    "status",
    "lastBackupAt",
    "sha256",
    "bytes",
    "offVolume",
    "backupUtc",
  ]);
  expect(JSON.parse(forced.stdout.toString())).toMatchObject({
    status: "saved",
    offVolume: false,
    backupUtc: expect.any(String),
  });
  expect(
    readdirSync(directory).filter((f) => f.endsWith("-predeploy.fcb")).length,
  ).toBe(1);
  const local = join(directory, "production.fcb");
  for (const overrides of [
    { NODE_ENV: "production", RAILWAY_SERVICE_ID: "" },
    { NODE_ENV: "test", RAILWAY_SERVICE_ID: randomUUID() },
  ]) {
    for (const args of [["--pre-deploy"], ["--output", local]]) {
      const blocked = await run(["tools/backup-db.ts", ...args], overrides);
      expect(blocked.exitCode).toBe(1);
      expect(blocked.stdout.length).toBe(0);
    }
  }
  expect(existsSync(local)).toBeFalse();
  const workstation = await run(["tools/backup-db.ts", "--pre-deploy"], {
    NODE_ENV: "development",
    FOLIOCASH_BACKUP_DIR: "",
    RAILWAY_WORKER_SERVICE_ID: randomUUID(),
    FOLIOCASH_BACKUP_S3_ENDPOINT: "https://t3.storageapi.dev",
    FOLIOCASH_BACKUP_S3_BUCKET: "private-fixture",
    FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "fixture-credential",
    FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "fixture-secret",
  });
  expect(workstation.exitCode).toBe(1);
  expect(workstation.stdout.length).toBe(0);
});

const budget = LaunchBudgetSchema.parse(publicBudget);
const mount = "122 91 8:1 / /data rw,nosuid shared:20 - ext4 /dev/sda1 rw";
const production = {
  NODE_ENV: "production",
  RAILWAY_PROJECT_ID: randomUUID(),
  RAILWAY_SERVICE_ID: randomUUID(),
  RAILWAY_SERVICE_NAME: "worker",
  RAILWAY_ENVIRONMENT_ID: randomUUID(),
  RAILWAY_VOLUME_NAME: "worker-data",
  RAILWAY_VOLUME_ID: randomUUID(),
  RAILWAY_VOLUME_MOUNT_PATH: "/data",
  DATABASE_PATH: "/data/worker/journal.sqlite",
  FOLIOCASH_BACKUP_KEY_PATH: "/run/foliocash/FOLIOCASH_BACKUP_KEY_PATH",
  FOLIOCASH_BACKUP_S3_ENDPOINT: "https://t3.storageapi.dev",
  FOLIOCASH_BACKUP_S3_BUCKET: "private-fixture",
  FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "fixture-credential",
  FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "fixture-secret",
};
const hash = (values: string[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");

test("production backup binds the provisioned launch, immutable volume and dedicated bucket", () => {
  const target = productionBackupSettings(production, budget, mount, 1000);
  expect(target).toEqual({
    mount,
    launchSha256: provisionedLaunch,
    installationTargetSha256: hash([
      "FolioCash:install:v2",
      production.RAILWAY_PROJECT_ID,
      production.RAILWAY_ENVIRONMENT_ID,
      production.RAILWAY_SERVICE_ID,
      production.RAILWAY_VOLUME_ID,
      production.RAILWAY_VOLUME_NAME,
      "/data",
    ]),
    bucketTargetSha256: hash([
      "FolioCash:storage-target:v1",
      production.FOLIOCASH_BACKUP_S3_ENDPOINT,
      production.FOLIOCASH_BACKUP_S3_BUCKET,
    ]),
  });
  expect(
    productionBackupSettings(
      { ...production, DATABASE_PATH: "/data/worker/restored.sqlite" },
      budget,
      mount,
      1000,
    ),
  ).toEqual(target);
  expect(() => productionBackupSettings(production, b, mount, 1000)).toThrow();
  expect(() =>
    productionBackupSettings(production, budget, mount, 0),
  ).toThrow();
  for (const mounts of [
    "",
    mount.replace("rw", "ro"),
    mount + "\n" + mount.replace("/data", "/data/worker"),
  ])
    expect(() =>
      productionBackupSettings(production, budget, mounts, 1000),
    ).toThrow();
  for (const change of [
    { NODE_ENV: "test" },
    { NEXT_PUBLIC_SOLANA_CLUSTER: "mainnet-beta" },
    { RAILWAY_SERVICE_NAME: "web" },
    { RAILWAY_VOLUME_ID: undefined },
    { RAILWAY_PUBLIC_DOMAIN: "example.invalid" },
    { RAILWAY_TCP_PROXY_PORT: "80" },
    { DATABASE_PATH: "/tmp/test.sqlite" },
    { DATABASE_PATH: "/data/worker/../worker/test.sqlite" },
    { DATABASE_PATH: "/data/worker/subdir/other.sqlite" },
    { FOLIOCASH_BACKUP_DIR: "/tmp" },
    { FOLIOCASH_BACKUP_KEY_B64: "ambiguous" },
    { FOLIOCASH_BACKUP_KEY_PATH: "relative" },
    { FOLIOCASH_BACKUP_S3_ENDPOINT: "https://example.invalid" },
    { FOLIOCASH_BACKUP_S3_BUCKET: "" },
    { FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: " " },
    {
      FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: undefined,
      AWS_ACCESS_KEY_ID: "ignored",
    },
  ])
    expect(() =>
      productionBackupSettings(
        { ...production, ...change },
        budget,
        mount,
        1000,
      ),
    ).toThrow();
});

test("the production exporter refuses every signing role even when called without the launcher", () => {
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
        expect(() =>
          productionBackupSettings(
            { ...production, [name]: value },
            budget,
            mount,
            1000,
          ),
        ).toThrow("Remove signing keys");
      }
    }
  }
});

test("daily rotation still accepts the running worker's signer settings without opening those files", async () => {
  const { snapshot, env } = fixture();
  const result = await backupIfDue({
    ...snapshot,
    env: {
      ...env,
      PLANNER_KEYPAIR_PATH: "unused-planner",
      RELAYER_KEYPAIR_PATH: "unused-relayer",
      GRANT_TREASURY_KEYPAIR_PATH: "unused-treasury",
    },
  });
  expect(result.status).toBe("saved");
  expect(result.offVolume).toBeFalse();
});

test("pre-deploy requires explicit independent volume and prior-slot approval", () => {
  const { installationTargetSha256: target } = productionBackupSettings(
    production,
    budget,
    mount,
    1000,
  );
  const args = ["--pre-deploy", "--target-sha256", target, "--previous-sha256"];
  const digest = "c".repeat(64);
  for (const previous of ["none", digest]) {
    const parsed = productionBackupArgs([...args, previous]);
    expect(parsed).toEqual({ targetSha256: target, previousSha256: previous });
    expect(
      productionBackupSettings(
        production,
        budget,
        mount,
        1000,
        parsed.targetSha256,
      ).mount,
    ).toBe(mount);
    expect(() =>
      productionBackupSettings(
        { ...production, RAILWAY_VOLUME_ID: randomUUID() },
        budget,
        mount,
        1000,
        parsed.targetSha256,
      ),
    ).toThrow();
  }
  for (const bad of [
    ["--pre-deploy"],
    args,
    [...args, "none", "extra"],
    [...args, "NONE"],
    [...args, "0".repeat(64)],
    [...args, digest.toUpperCase()],
    [...args, ""],
    ["--output", ...args.slice(1), digest],
    [
      "--pre-deploy",
      "--target-sha256",
      "0".repeat(64),
      "--previous-sha256",
      "none",
    ],
    ["--pre-deploy", "--previous-sha256", digest, "--target-sha256", target],
  ])
    expect(() => productionBackupArgs(bad)).toThrow();
});

test("a controlled export locks its journal before PUT and binds only the exact verified readback", () => {
  const { jobs, reopen } = db();
  const id = randomUUID();
  const releaseSha256 = "3".repeat(64);
  const scope = "1".repeat(64);
  const target = productionBackupSettings(production, budget, mount, 1000);
  const args = [
    "--pre-deploy",
    "--target-sha256",
    target.installationTargetSha256,
    "--previous-sha256",
    "none",
    "--release-sha256",
  ];
  expect(productionBackupArgs([...args, releaseSha256])).toEqual({
    targetSha256: target.installationTargetSha256,
    previousSha256: "none",
    releaseSha256,
  });
  for (const invalid of [
    args,
    [...args, ""],
    [...args, "0".repeat(64)],
    [...args, releaseSha256, "extra"],
    [...args.slice(0, -1), "--release", releaseSha256],
  ])
    expect(() => productionBackupArgs(invalid)).toThrow();
  const create = (overrides: Record<string, string | undefined>) =>
    releaseExportSource(
      { ...production, RAILWAY_DEPLOYMENT_ID: id, ...overrides },
      releaseSha256,
      target.installationTargetSha256,
    );
  for (const RAILWAY_DEPLOYMENT_ID of [undefined, "", id + "x"])
    expect(() => create({ RAILWAY_DEPLOYMENT_ID })).toThrow();
  for (const DATABASE_PATH of [
    undefined,
    "/tmp/live.sqlite",
    "/data/worker/../live.sqlite",
    "/data/worker/sub/live.sqlite",
  ])
    expect(() => create({ DATABASE_PATH })).toThrow();
  const source = create({});
  const next = {
    lastBackupAt: 1800000000000,
    sha256: "b".repeat(64),
    bytes: 127020,
  };
  const receipt = {
    ...next,
    status: "saved",
    offVolume: true,
    readbackVerified: true,
    backupUtc: new Date(next.lastBackupAt).toISOString(),
    launchSha256: target.launchSha256,
    installationTargetSha256: target.installationTargetSha256,
    bucketTargetSha256: target.bucketTargetSha256,
  } as const;
  const check = () => {};
  preparePredeploy(jobs, scope, "none", next, check, source);
  const resumed = reopen();
  expect(resumed.read(EXPORT_FENCE)).toMatchObject({
    state: "pending",
    archiveSha256: next.sha256,
  });
  expect(resumed.read("predeploy_backup")).toBeUndefined();
  expect(() => confirmPredeploy(resumed, scope, next, check)).toThrow();
  expect(() => preparePredeploy(resumed, scope, "none", next, check)).toThrow();
  for (const change of [
    { deployment: randomUUID() },
    { path: "/data/worker/old.sqlite" },
    { releaseSha256: "f".repeat(64) },
  ])
    expect(() =>
      confirmPredeploy(resumed, scope, next, check, {
        source: { ...source, ...change },
        receipt,
      }),
    ).toThrow();
  for (const change of [
    { offVolume: false },
    { readbackVerified: false },
    { sha256: scope },
    { bytes: next.bytes + 512 },
    { installationTargetSha256: scope },
    { lastBackupAt: 1 },
    { backupUtc: new Date(0).toISOString() },
  ])
    expect(() =>
      confirmPredeploy(resumed, scope, next, check, {
        source,
        receipt: { ...receipt, ...change },
      }),
    ).toThrow();
  expect(resumed.read(EXPORT_FENCE)).toMatchObject({ state: "pending" });
  const proof = confirmPredeploy(resumed, scope, next, check, {
    source,
    receipt,
  })!;
  expect(proof.jobSha256).toBe(exportJobDigest(id, proof));
  expect(proof.journalSha256).toBe(journalDigest(production.DATABASE_PATH));
  expect(proof.releaseSha256).toEqual(releaseSha256);
  expect(proof.receipt).toEqual(receipt);
  expect(JSON.stringify(proof)).not.toContain(id);
  expect(JSON.stringify(proof)).not.toContain(production.DATABASE_PATH);
  expect(jobs.read(EXPORT_FENCE)).toEqual({
    state: "exported",
    lastBackupAt: next.lastBackupAt,
    archiveSha256: next.sha256,
    jobSha256: proof.jobSha256,
    journalSha256: proof.journalSha256,
    installationTargetSha256: target.installationTargetSha256,
    exporterSha256: deploymentDigest(id),
  });
  expect(jobs.read("pendingExport:latest")).toBeUndefined();
  expect(jobs.read("predeploy_backup")).toMatchObject(next);
  expect(() =>
    confirmPredeploy(resumed, scope, next, check, { source, receipt }),
  ).toThrow();
});

test("a previous hash must agree with the same local key, bucket and off-volume checkpoint", () => {
  const { jobs, snapshot } = fixture();
  const scope = "c".repeat(64),
    sha256 = "a".repeat(64),
    bytes = 4096;
  const checkpoint = {
    scope,
    sha256,
    bytes,
    offVolume: true,
    lastBackupAt: snapshot.now - 1,
  };
  const prior = (approved: string) =>
    previousPredeploy(jobs, scope, approved, snapshot.now);
  expect(prior("none")).toBeUndefined();
  expect(() => prior(sha256)).toThrow();
  jobs.checkpoint("predeploy_backup", checkpoint);
  expect(prior(sha256)).toEqual({ sha256, bytes });
  expect(() => prior("none")).toThrow();
  expect(() => prior("b".repeat(64))).toThrow();
  for (const change of [
    { scope: "e".repeat(64) },
    { offVolume: false },
    { bytes: 44 },
    { bytes: "4096" },
    { bytes: 500_000_001 },
    { lastBackupAt: snapshot.now },
    { lastBackupAt: 0 },
  ]) {
    jobs.checkpoint("predeploy_backup", { ...checkpoint, ...change });
    expect(() => prior(sha256)).toThrow();
  }
});

test("pre-deploy matches the full retained position and authenticates both ends of the transferred signing history", async () => {
  const { jobs } = fixture();
  const key = randomBytes(32);
  const scope = "a".repeat(64),
    origin = "b".repeat(64);
  const marker = openingMarker(key, scope, origin);
  const derived = createHmac("sha256", key)
    .update("FolioCash:attempts:v1:" + scope + ":handoff:" + origin)
    .digest();
  const highMarker = createHmac("sha256", derived)
    .update("index:2")
    .digest("hex");
  const reads: (number | string)[] = [];
  const remote = {
    scope,
    offVolume: true,
    highest: async () => {
      reads.push("list");
      return 2;
    },
    get: async (index: number) => {
      reads.push(index);
      return index === 0 ? marker : highMarker;
    },
  };
  jobs.checkpoint(ATTEMPT_LEDGER, { scope, high: 2 });
  await expect(verifyBackupMarker(jobs, key, remote)).rejects.toThrow();
  jobs.checkpoint(HANDOFF_ORIGIN, origin);
  await expect(
    verifyBackupMarker(jobs, key, { ...remote, offVolume: false }),
  ).rejects.toThrow();
  await expect(
    verifyBackupMarker(jobs, key, { ...remote, scope: origin }),
  ).rejects.toThrow();
  expect(reads).toEqual([]);
  await verifyBackupMarker(jobs, key, remote);
  expect(reads).toEqual(["list", 0, 2]);
  reads.length = 0;
  for (const high of [0, 1, 3, NaN]) {
    await expect(
      verifyBackupMarker(jobs, key, { ...remote, highest: async () => high }),
    ).rejects.toThrow();
  }
  await expect(
    verifyBackupMarker(jobs, key, {
      ...remote,
      highest: async () => {
        throw Error("incomplete listing");
      },
    }),
  ).rejects.toThrow();
  expect(reads).toEqual([]);
  await expect(
    verifyBackupMarker(jobs, key, { ...remote, get: async () => marker }),
  ).rejects.toThrow("marker");
  expect(reads).toEqual(["list"]);
  jobs.checkpoint(ATTEMPT_LEDGER, { scope, high: 0 });
  reads.length = 0;
  await verifyBackupMarker(jobs, key, {
    ...remote,
    highest: async () => {
      reads.push("list");
      return 0;
    },
  });
  expect(reads).toEqual(["list", 0]);
  jobs.checkpoint(ATTEMPT_LEDGER, { scope, high: 2 });
  reads.length = 0;
  await expect(
    verifyBackupMarker(jobs, randomBytes(32), remote),
  ).rejects.toThrow("marker");
  await expect(
    verifyBackupMarker(jobs, key, { ...remote, get: async () => null }),
  ).rejects.toThrow("marker");
  jobs.checkpoint(HANDOFF_ORIGIN, "c".repeat(64));
  await expect(verifyBackupMarker(jobs, key, remote)).rejects.toThrow("marker");
  expect(reads).toEqual(["list", 0, "list", "list", 0]);
  for (const hold of ["restoreHold", "restoreQuarantine", RETIRED]) {
    jobs.checkpoint(hold, {});
    await expect(verifyBackupMarker(jobs, key, remote)).rejects.toThrow("held");
    jobs.db.query("DELETE FROM checkpoints WHERE name=?").run(hold);
  }
  expect(reads).toEqual(["list", 0, "list", "list", 0]);
});

test("a receipt requires the entire uploaded ciphertext back and contains only the agreed public fields", async () => {
  // Exercise transport with an encrypted disposable database and synthetic
  // mount data. No test creates a new database for the provisioned launch.
  const { snapshot } = fixture();
  const archive = await backupDatabase(snapshot);
  const bytes = readFileSync(snapshot.output);
  const target = productionBackupSettings(production, budget, mount, 1000);
  const names: string[] = [];
  const client: Parameters<typeof savePredeployArchive>[0] = {
    presign(name) {
      names.push(name);
      return "https://private.invalid/?signature=private-fixture";
    },
  };
  const key = "foliocash/worker-" + provisionedLaunch + "-predeploy.fcb";
  const transfer = (
    send: NonNullable<Parameters<typeof savePredeployArchive>[4]>,
  ) => savePredeployArchive(client, snapshot.output, archive, target, send);
  const headers = { "content-length": String(bytes.length) };
  const methods: string[] = [];
  const receipt = await transfer(async (_, init) => {
    methods.push(init.method!);
    expect(init.redirect).toBe("error");
    expect(init.cache).toBe("no-store");
    expect(init.decompress).toBe(false);
    if (init.method === "PUT") {
      expect(init.headers).toEqual({ "If-None-Match": "*" });
      expect(Buffer.from(await new Response(init.body).arrayBuffer())).toEqual(
        bytes,
      );
      return new Response(null, { status: 200 });
    }
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 16));
          controller.enqueue(bytes.subarray(16));
          controller.close();
        },
      }),
      { headers },
    );
  });
  expect(names).toEqual([key, key]);
  expect(methods).toEqual(["PUT", "GET"]);
  for (const ambiguous of [
    new Response("<Error><Code>AccessDenied</Code></Error>"),
    new Response(null, { status: 204, headers: { "content-length": "7" } }),
  ]) {
    let attempts = 0;
    await expect(
      transfer(async (_, init) => {
        attempts++;
        return init.method === "PUT"
          ? ambiguous
          : new Response(bytes, { headers });
      }),
    ).rejects.toThrow("readback unverified");
    expect(attempts).toBe(1);
  }
  expect(JSON.stringify(receipt)).toBe(
    JSON.stringify({
      status: "saved",
      lastBackupAt: snapshot.now,
      sha256: await digest(snapshot.output),
      bytes: bytes.length,
      offVolume: true,
      backupUtc: new Date(snapshot.now).toISOString(),
      readbackVerified: true,
      launchSha256: provisionedLaunch,
      installationTargetSha256: target.installationTargetSha256,
      bucketTargetSha256: target.bucketTargetSha256,
    }),
  );
  const corrupt = Buffer.from(bytes);
  corrupt[corrupt.length - 1] ^= 1;
  for (const bad of [
    () =>
      new Response(bytes, {
        headers: { ...headers, "x-amz-delete-marker": "true" },
      }),
    () =>
      new Response(bytes, {
        headers: { ...headers, "x-amz-delete-marker": "invalid" },
      }),
    () =>
      new Response(bytes, {
        headers: { ...headers, "content-encoding": "gzip" },
      }),
    () => new Response(null, { status: 404 }),
    () => new Response(bytes, { status: 206, headers }),
    () =>
      new Response(bytes, {
        headers: { ...headers, "x-amz-error-code": "BadRequest" },
      }),
    () =>
      new Response(bytes, {
        headers: { ...headers, "content-range": "bytes 0-1/2" },
      }),
    () => new Response(bytes, { headers: { "content-length": "1" } }),
    () => new Response(bytes.subarray(0, -1), { headers }),
    () => new Response(Buffer.concat([bytes, Buffer.from([0])]), { headers }),
    () => new Response(corrupt, { headers }),
    () => {
      throw Error("private-fixture");
    },
  ]) {
    const calls: string[] = [];
    await expect(
      transfer(async (_, init) => {
        calls.push(init.method!);
        return init.method === "PUT" ? new Response(null) : bad();
      }),
    ).rejects.toThrow("readback unverified");
    expect(calls).toEqual(["PUT", "GET"]);
  }
  const calls: string[] = [];
  for (const status of [412, 503]) {
    calls.length = 0;
    await expect(
      transfer(async (_, init) => {
        calls.push(init.method!);
        expect(init.headers).toEqual({ "If-None-Match": "*" });
        return new Response(null, { status });
      }),
    ).rejects.toThrow("readback unverified");
    expect(calls).toEqual(["PUT"]);
  }
  writeFileSync(snapshot.output, corrupt);
  await expect(
    transfer(async () => {
      calls.push("mutated");
      throw Error();
    }),
  ).rejects.toThrow("Invalid backup archive");
  expect(calls).toEqual(["PUT"]);
  writeFileSync(snapshot.output, bytes);
  const alternate = snapshot.output + ".other";
  writeFileSync(alternate, corrupt, { mode: 0o600 });
  await expect(
    savePredeployArchive(
      {
        presign() {
          renameSync(snapshot.output, snapshot.output + ".original");
          symlinkSync(alternate, snapshot.output);
          return "https://private.invalid";
        },
      },
      snapshot.output,
      archive,
      target,
      async () => {
        calls.push("swapped");
        throw Error();
      },
    ),
  ).rejects.toThrow();
  expect(calls).toEqual(["PUT"]);
});

test("replacement reads the exact approved predecessor and uses its strong ETag for one conditional upload", async () => {
  const { snapshot } = fixture();
  const archive = await backupDatabase(snapshot);
  const bytes = readFileSync(snapshot.output);
  const target = productionBackupSettings(production, budget, mount, 1000);
  const old = randomBytes(500);
  const previous = {
    bytes: old.length,
    sha256: createHash("sha256").update(old).digest("hex"),
  };
  const etag = '"origin-tag-2"';
  const client = { presign: () => "https://private.invalid" };
  const headers = { etag, "content-length": String(old.length) };
  const prior = () => new Response(old, { headers });
  const order: string[] = [];
  await expect(
    savePredeployArchive(
      client,
      snapshot.output,
      archive,
      target,
      async () => {
        order.push("unguarded");
        throw Error();
      },
      undefined,
      previous,
    ),
  ).rejects.toThrow("Invalid backup archive");
  expect(order).toEqual([]);
  const transfer = async (
    input: {
      prior?: () => Response;
      onPut?: () => Response;
      changed?: boolean;
      stale?: boolean;
      corrupt?: boolean;
    } = {},
  ) => {
    order.length = 0;
    return savePredeployArchive(
      client,
      snapshot.output,
      archive,
      target,
      async (_, init) => {
        if (!order.length) {
          expect(init.method).toBe("GET");
          order.push("prior GET");
          return (input.prior ?? prior)();
        }
        order.push(init.method!);
        if (init.method === "PUT") {
          expect(init.headers).toEqual({ "If-Match": etag });
          return input.onPut?.() ?? new Response(null, { status: 200 });
        }
        return new Response(input.corrupt ? randomBytes(bytes.length) : bytes, {
          headers: { "content-length": String(bytes.length) },
        });
      },
      () => {
        order.push("check source");
        if (input.changed) throw Error();
      },
      previous,
      async () => {
        order.push("signing position");
        if (input.stale) throw Error();
      },
    );
  };
  const beforeWrite = ["prior GET", "signing position", "check source"];
  const full = [...beforeWrite, "PUT", "GET"];
  expect((await transfer()).sha256).toBe(archive.sha256);
  expect(order).toEqual(full);
  for (const bad of [
    () => new Response(null, { status: 404 }),
    () =>
      new Response(old, { headers: { "content-length": String(old.length) } }),
    () =>
      new Response(old, { headers: { ...headers, "content-length": "499" } }),
    () => new Response(old.subarray(0, -1), { headers }),
    () => new Response(randomBytes(old.length), { headers }),
    () => new Response(old, { status: 206, headers }),
    ...['W/"weak"', "*", "unquoted", '""', '"one","two"', '"one", "two"'].map(
      (etag) => () => new Response(old, { headers: { ...headers, etag } }),
    ),
  ]) {
    await expect(transfer({ prior: bad })).rejects.toThrow("unverified");
    expect(order).toEqual(["prior GET"]);
  }
  await expect(transfer({ stale: true })).rejects.toThrow("unverified");
  expect(order).toEqual(["prior GET", "signing position"]);
  await expect(transfer({ changed: true })).rejects.toThrow("unverified");
  expect(order).toEqual(beforeWrite);
  for (const onPut of [
    () => new Response(null, { status: 412 }),
    () => new Response(null, { status: 409 }),
    () => {
      throw Error("uncertain response");
    },
  ]) {
    await expect(transfer({ onPut })).rejects.toThrow("unverified");
    expect(order).toEqual([...beforeWrite, "PUT"]);
  }
  await expect(transfer({ corrupt: true })).rejects.toThrow("unverified");
  expect(order).toEqual(full);
});
