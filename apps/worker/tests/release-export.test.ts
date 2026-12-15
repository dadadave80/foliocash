import { expect, setSystemTime, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import {
  confirmPredeploy,
  preparePredeploy,
  releaseExportSource,
} from "../../../tools/backup-db";
import { installationTarget } from "../../../tools/operations/volume-target";
import { deploymentId, RETIRED } from "../src/db";
import type { Jobs } from "../src/jobs";
import type { AttemptStore } from "../src/attempt-store";
import {
  deploymentDigest,
  EXPORT_FENCE,
  exportEnvelope,
} from "../src/release-export";
import {
  initialize,
  missingSettings,
  runtime,
  resumeWorkerExport,
  type Env,
} from "../src/runtime";
import { attempt, b, db, funds, principal } from "./fixtures";

const mount = "122 91 8:1 / /data rw,nosuid shared:20 - ext4 /dev/sda1 rw";
const host = {
  NODE_ENV: "production",
  DATABASE_PATH: "/data/worker/journal.sqlite",
  RAILWAY_SERVICE_NAME: "worker",
  RAILWAY_PROJECT_ID: randomUUID(),
  RAILWAY_ENVIRONMENT_ID: randomUUID(),
  RAILWAY_SERVICE_ID: randomUUID(),
  RAILWAY_VOLUME_ID: randomUUID(),
  RAILWAY_VOLUME_NAME: "worker-data",
  RAILWAY_VOLUME_MOUNT_PATH: "/data",
};
const target = installationTarget(
  host.RAILWAY_PROJECT_ID,
  host.RAILWAY_ENVIRONMENT_ID,
  host.RAILWAY_SERVICE_ID,
  host.RAILWAY_VOLUME_NAME,
  host.RAILWAY_VOLUME_ID,
);
const hash = () => randomBytes(32).toString("hex");
const scope = hash();

// Exercise the real local checkpoint transitions without any cloud transport.
function stage(jobs: Jobs, timestamp = Date.now() - 1000) {
  const source = releaseExportSource(
    { ...host, RAILWAY_DEPLOYMENT_ID: randomUUID() },
    hash(),
    target,
  );
  const previous = jobs.read<{ sha256: string; lastBackupAt: number }>(
    "predeploy_backup",
  );
  const lastBackupAt = previous ? previous.lastBackupAt + 1 : timestamp;
  const next = { lastBackupAt, bytes: 1024, sha256: hash() };
  const receipt = {
    ...next,
    status: "saved" as const,
    offVolume: true,
    readbackVerified: true,
    backupUtc: new Date(lastBackupAt).toISOString(),
    launchSha256: deploymentId(b),
    bucketTargetSha256: hash(),
    installationTargetSha256: target,
  };
  const { jobSha256 } = exportEnvelope(
    source.deployment,
    source.path,
    source.releaseSha256,
    receipt,
  );
  preparePredeploy(
    jobs,
    scope,
    previous?.sha256 ?? "none",
    next,
    () => {},
    source,
  );
  const env = {
    ...host,
    RAILWAY_DEPLOYMENT_ID: randomUUID(),
    FOLIOCASH_RESUME_EXPORT_SHA256: jobSha256,
  };
  return {
    env,
    exporter: source.deployment,
    confirm(readbackVerified = true) {
      const saved = confirmPredeploy(jobs, scope, next, () => {}, {
        source,
        receipt: { ...receipt, readbackVerified },
      });
      expect(saved?.jobSha256).toBe(jobSha256);
    },
    resume(worker: Jobs, overrides: Env = {}) {
      resumeWorkerExport(worker, { ...env, ...overrides }, mount, 1000);
    },
  };
}

test("even the first hosted start requires an explicit export pin before any provider or signer read", async () => {
  const name = "FOLIOCASH_RESUME_EXPORT_SHA256";
  const settings = Object.fromEntries(
    missingSettings({}).map((k) => [k, "synthetic"]),
  );
  settings.WORKER_SHARED_SECRET = hash();
  for (const context of [
    { NODE_ENV: "production" },
    { RAILWAY_DEPLOYMENT_ID: randomUUID() },
    { RAILWAY_SERVICE_ID: randomUUID() },
    host,
  ]) {
    const env = { ...settings, ...context };
    expect(missingSettings(env, true)).not.toContain(name);
    for (const pin of [
      undefined,
      "",
      " ",
      "0".repeat(64),
      "A".repeat(64),
      hash() + "1",
    ]) {
      const input = { ...env, [name]: pin };
      expect(missingSettings(input)).toEqual([name]);
      await expect(runtime(input)).rejects.toThrow("Missing devnet settings");
    }
    expect(missingSettings({ ...env, [name]: hash() })).toEqual([]);
  }
  expect(missingSettings(settings)).toEqual([]);
});

test("an interrupted release keeps all writers paused even with the expected pin", async () => {
  const { jobs, reopen } = db();
  jobs.assertWritable();
  const pin = { FOLIOCASH_RESUME_EXPORT_SHA256: hash() };
  await expect(initialize(pin)).rejects.toThrow("existing journal");
  expect(() =>
    resumeWorkerExport(
      reopen(),
      { ...host, ...pin, RAILWAY_DEPLOYMENT_ID: randomUUID() },
      mount,
      1000,
    ),
  ).toThrow();
  const release = stage(reopen());
  expect(() => release.confirm(false)).toThrow();
  expect(() => jobs.reserveGrant(principal, funds)).toThrow("release export");
  expect(() => reopen().assertWritable()).toThrow("release export");
  expect(() => release.resume(reopen())).toThrow("release export");
  expect(jobs.read(EXPORT_FENCE)).toMatchObject({ state: "pending" });
});

test("only a matching private worker can claim the export and restart", () => {
  const { jobs, reopen } = db();
  const release = stage(jobs);
  release.confirm();
  const before = jobs.read(EXPORT_FENCE);
  const worker = reopen();
  expect(() => worker.assertWritable()).toThrow("release export");
  for (const overrides of [
    { FOLIOCASH_RESUME_EXPORT_SHA256: undefined },
    { FOLIOCASH_RESUME_EXPORT_SHA256: "" },
    { FOLIOCASH_RESUME_EXPORT_SHA256: hash() },
    { RAILWAY_DEPLOYMENT_ID: release.exporter },
    { RAILWAY_DEPLOYMENT_ID: release.exporter.toUpperCase() },
    { RAILWAY_DEPLOYMENT_ID: "invalid" },
    { DATABASE_PATH: "/data/worker/other.sqlite" },
    { DATABASE_PATH: "/data/worker/../worker/journal.sqlite" },
    { RAILWAY_VOLUME_ID: randomUUID() },
    { RAILWAY_SERVICE_ID: randomUUID() },
    { RAILWAY_PUBLIC_DOMAIN: "public.invalid" },
    { NODE_ENV: "development" },
  ])
    expect(() => release.resume(worker, overrides)).toThrow();
  expect(() => resumeWorkerExport(worker, release.env, "", 1000)).toThrow();
  expect(() => resumeWorkerExport(worker, release.env, mount, 0)).toThrow();
  expect(jobs.read(EXPORT_FENCE)).toEqual(before);
  release.resume(worker);
  expect(jobs.read(EXPORT_FENCE)).toMatchObject({
    workerSha256: deploymentDigest(release.env.RAILWAY_DEPLOYMENT_ID),
  });
  worker.checkpoint("daily_backup", { sha256: hash() });
  worker.assertWritable();
  expect(() => jobs.assertWritable()).toThrow();
  const restart = reopen();
  expect(() => restart.assertWritable()).toThrow();
  expect(() =>
    release.resume(restart, { RAILWAY_DEPLOYMENT_ID: randomUUID() }),
  ).toThrow();
  release.resume(restart);
  restart.reserveGrant(principal, funds);
  expect(worker.usage("grant").count).toBe(1n);
});

test("only the first deployment claim must land within the export's 24-hour window", () => {
  const { jobs, reopen } = db();
  const time = Date.UTC(2026, 11, 15),
    day = 86_400_000;
  const release = stage(jobs, time);
  release.confirm();
  const before = jobs.read(EXPORT_FENCE);
  const id = "abcdef01-1234-4abc-8def-0123456789ab";
  const resume = (deployment = id) => {
    const worker = reopen();
    release.resume(worker, { RAILWAY_DEPLOYMENT_ID: deployment });
    worker.assertWritable();
    return worker;
  };
  try {
    for (const age of [-1, day, day + 1]) {
      setSystemTime(time + age);
      expect(() => resume()).toThrow("release export");
      expect(jobs.read(EXPORT_FENCE)).toEqual(before);
    }
    setSystemTime(time + day - 1);
    expect(() => resume(id.toUpperCase())).toThrow();
    const worker = resume();
    setSystemTime(time + day * 2);
    worker.assertWritable();
    expect(() => resume(id.toUpperCase())).toThrow();
    expect(() => resume(randomUUID())).toThrow("release export");
    resume();
  } finally {
    setSystemTime();
  }
});

test("an inconsistent checkpoint, missing binding or restore hold stops the worker", () => {
  const { jobs, reopen } = db();
  const release = stage(jobs);
  release.confirm();
  const worker = reopen();
  release.resume(worker);
  const saved = jobs.read<object>("predeploy_backup")!;
  for (const bad of [
    { ...saved, offVolume: false },
    { ...saved, sha256: hash() },
    { ...saved, lastBackupAt: Date.now() },
    null,
  ]) {
    jobs.checkpoint("predeploy_backup", bad);
    expect(() => worker.assertWritable()).toThrow();
    expect(() => release.resume(reopen())).toThrow();
  }
  jobs.checkpoint("predeploy_backup", saved);
  for (const key of [
    "restoreHold",
    "restoreQuarantine",
    RETIRED,
    "pendingExport:latest",
  ]) {
    jobs.checkpoint(key, true);
    expect(() => worker.assertWritable()).toThrow();
    expect(() => release.resume(reopen())).toThrow();
    expect(jobs.read(key)).toBe(true);
    jobs.db.query("DELETE FROM checkpoints WHERE name=?").run(key);
  }
  const bound = jobs.read<object>(EXPORT_FENCE)!;
  for (const lastBackupAt of [
    0,
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    undefined,
  ]) {
    jobs.checkpoint(EXPORT_FENCE, { ...bound, lastBackupAt });
    jobs.checkpoint("predeploy_backup", { ...saved, lastBackupAt });
    expect(() => release.resume(reopen())).toThrow();
  }
  jobs.checkpoint("predeploy_backup", saved);
  for (const bad of [
    { ...bound, workerSha256: hash() },
    { ...bound, state: "unknown" },
    { ...bound, extra: true },
    null,
  ]) {
    jobs.checkpoint(EXPORT_FENCE, bad);
    expect(() => worker.assertWritable()).toThrow();
    expect(() => release.resume(reopen())).toThrow();
  }
  jobs.db.query("DELETE FROM checkpoints WHERE name=?").run(EXPORT_FENCE);
  expect(() => worker.assertWritable()).toThrow();
  expect(() => release.resume(reopen())).toThrow();
});

test("a new export while awaiting an attempt marker revokes the old worker before signing", async () => {
  const { jobs, reopen } = db();
  const markers = new Map<number, string>();
  const secret = randomBytes(32);
  let next: ReturnType<typeof stage> | undefined;
  const store: AttemptStore = {
    scope: hash(),
    async highest() {
      return Math.max(...markers.keys());
    },
    async get(i) {
      return markers.get(i) ?? null;
    },
    async create(i, value) {
      if (markers.has(i)) return false;
      markers.set(i, value);
      if (i === 1) next = stage(jobs);
      return true;
    },
  };
  await jobs.connectAttempts(store, secret, "initialize");
  const first = stage(jobs);
  first.confirm();
  const worker = reopen();
  first.resume(worker);
  await worker.connectAttempts(store, secret, "resume");
  const job = worker.reserveAttempt(attempt(), "10000", "10000");
  let calls = 0;
  await expect(
    worker.signAttempt(
      job.id,
      Buffer.from(job.id),
      () => {},
      () => {
        calls++;
      },
    ),
  ).rejects.toThrow("release export");
  expect(calls).toBe(0);
  expect(markers.size).toBe(2);
  expect(() => worker.assertWritable()).toThrow();
  next!.confirm();
  expect(() => worker.assertWritable()).toThrow();
  expect(() => first.resume(reopen())).toThrow();
  const replacement = reopen();
  next!.resume(replacement);
  await replacement.connectAttempts(store, secret, "resume");
  replacement.assertWritable();
  expect(() => worker.assertWritable()).toThrow();
});
