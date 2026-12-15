import { expect, test } from "bun:test";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { readLaunch } from "@foliocash/service-auth";
import publicBudget from "../../config/launch-budget.json";
import registry from "../../config/devnet.json";
import {
  b,
  db,
  funds,
  principal,
  r,
  validity,
} from "../../apps/worker/tests/fixtures";
import { Jobs } from "../../apps/worker/src/jobs";
import { EXPORT_FENCE } from "../../apps/worker/src/release-export";
import { deploymentId, RETIRED } from "../../apps/worker/src/db";
import {
  ATTEMPT_LEDGER,
  HANDOFF_ORIGIN,
  openingMarker,
} from "../../apps/worker/src/attempt-ledger";
import { base58 } from "@scure/base";
import { beginAudit, releaseAudit } from "../reconcile-restore";
import {
  backupDatabase,
  productionBackupSettings,
  predeployScope,
  previousPredeploy,
  preparePredeploy,
  releaseExportSource,
  reconcileExportMarkers,
  verifyBackupMarker,
  confirmPredeploy,
  RECOVERED_EXPORT,
} from "../backup-db";
import {
  productionRestoreArgs,
  productionRestoreSettings,
  restoreOnVolume,
} from "../restore-db";

// Only the public launch signature and a synthetic mount are inspected.
// No live clients or credentials are needed for this maintenance command.
const mount = "122 91 8:1 / /data rw,nosuid shared:20 - ext4 /dev/sda1 rw";
const env = {
  NODE_ENV: "production",
  FOLIOCASH_BOOTSTRAP_AUTHORITY: publicBudget.bootstrapAuthority,
  FOLIOCASH_PROGRAM_ID: registry.registry.programAddress,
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
  FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "synthetic-id",
  FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "synthetic-token",
};
const args = [
  "--archive",
  "/scratch/restore.fcb",
  "--destination",
  "/data/worker/recovered.sqlite",
  "--archive-sha256",
  "a".repeat(64),
  "--target-sha256",
  "b".repeat(64),
];

test("production CLI requires both pins, a private external archive and a direct new worker journal path", () => {
  expect(productionRestoreArgs(args)).toEqual({
    archive: args[1],
    destination: args[3],
    archiveSha256: args[5],
    targetSha256: args[7],
  });
  for (const bad of [
    ...args.map((_, i) => args.slice(0, i)),
    [...args, "--destination", args[3]],
    args.with(1, "worker.fcb"),
    args.with(1, "/data/private/worker.fcb"),
    args.with(1, "/a/../worker.fcb"),
    args.with(1, "/tmp/worker.sqlite"),
    ...[
      "local.sqlite",
      "/tmp/worker.sqlite",
      "/data/worker/.sqlite",
      "/data/worker/../worker/journal.sqlite",
      "/data/worker//journal.sqlite",
      "/data/worker/subdir/journal.sqlite",
      "/data/worker/journal.sqlite-shm",
    ].map((s) => args.with(3, s)),
    ...[4, 6].map((i) => args.with(i, "--approval-sha256")),
    ...[5, 7].flatMap((i) =>
      ["a".repeat(63), "0".repeat(64), "A".repeat(64)].map((s) =>
        args.with(i, s),
      ),
    ),
  ])
    expect(() => productionRestoreArgs(bad)).toThrow();
});

test("the signed launch, exact volume and signer-free maintenance settings are mandatory", async () => {
  const { budget } = await readLaunch(env, process.cwd());
  const target = productionBackupSettings(env, budget, mount, 1000);
  const input = productionRestoreArgs(
    args.with(7, target.installationTargetSha256),
  );
  const settings = (
    changes: Record<string, string> = {},
    mounts = mount,
    uid = 1000,
  ) =>
    productionRestoreSettings(
      input,
      { ...env, ...changes },
      budget,
      mounts,
      uid,
    );
  expect(settings()).toEqual(target);
  for (const changes of [
    { NODE_ENV: "development" },
    { DATABASE_PATH: input.destination },
    { RAILWAY_VOLUME_ID: randomUUID() },
    { RAILWAY_VOLUME_NAME: "lookalike" },
    { RAILWAY_SERVICE_ID: randomUUID() },
    { RAILWAY_PUBLIC_DOMAIN: "invalid" },
    { FOLIOCASH_BACKUP_KEY_PATH: input.archive },
    { FOLIOCASH_BACKUP_KEY_PATH: "/data/worker/key" },
    { FOLIOCASH_BACKUP_KEY_PATH: "/tmp/../run/key" },
    { FOLIOCASH_BACKUP_S3_BUCKET: "" },
    ...[
      "PLANNER_KEYPAIR_PATH",
      "RELAYER_KEYPAIR_PATH",
      "GRANT_TREASURY_KEYPAIR_PATH",
      "FOLIOCASH_BACKUP_KEY_B64",
      "FOLIOCASH_PLANNER_KEY_B64",
      "FOLIOCASH_RELAYER_KEY_B64",
      "FOLIOCASH_GRANT_TREASURY_KEY_B64",
      "OWNER_KEYPAIR_PATH",
    ].map((k) => ({ [k]: "present" })),
  ])
    expect(() => settings(changes)).toThrow();
  for (const mounts of [
    "",
    mount.replace("rw", "ro"),
    mount + "\n" + mount.replace("/data", "/data/worker"),
  ])
    expect(() => settings({}, mounts)).toThrow();
  expect(() => settings({}, mount, 0)).toThrow();
  expect(() => productionRestoreSettings(input, env, b, mount, 1000)).toThrow();
  await expect(
    readLaunch({ ...env, FOLIOCASH_PROGRAM_ID: b.planner }, process.cwd()),
  ).rejects.toThrow();
});

const scope = "c".repeat(64),
  origin = "d".repeat(64);
async function sample(change?: (jobs: Jobs) => void, now = Date.now() - 10000) {
  const w = db(),
    original = realpathSync(w.file),
    parent = dirname(original);
  const dir = join(parent, "private"),
    destination = join(parent, "recovered.sqlite");
  mkdirSync(dir, { mode: 0o700 });
  const keyPath = join(dir, "backup.key"),
    archive = join(dir, "backup.fcb");
  const key = randomBytes(32);
  writeFileSync(keyPath, key, { mode: 0o600, flag: "wx" });
  const record = w.jobs.reserveGrant(principal, funds);
  w.jobs.checkpoint(HANDOFF_ORIGIN, origin);
  w.jobs.checkpoint(ATTEMPT_LEDGER, { scope, high: 3 });
  change?.(w.jobs);
  const saved = await backupDatabase({
    databasePath: original,
    budget: b,
    keyPath,
    output: archive,
    now,
  });
  w.jobs.close();
  const target = {
    mount,
    launchSha256: deploymentId(b),
    bucketTargetSha256: "e".repeat(64),
    installationTargetSha256: "f".repeat(64),
  };
  const input = {
    original,
    archive,
    destination,
    archiveSha256: saved.sha256,
    targetSha256: target.installationTargetSha256,
  };
  const reads: number[] = [];
  const marker = openingMarker(key, scope, origin);
  const store = {
    offVolume: true,
    scope,
    get: async (index: number): Promise<string | null> => {
      reads.push(index);
      expect(existsSync(destination)).toBeFalse();
      return marker;
    },
  };
  const run = () =>
    restoreOnVolume(input, b, keyPath, store, () => ({ ...target }));
  const clean = () =>
    expect(
      readdirSync(parent).filter((p) => p.startsWith(".folio-restore-")),
    ).toEqual([]);
  return {
    original,
    parent,
    record,
    keyPath,
    archive,
    destination,
    saved,
    target,
    input,
    store,
    reads,
    run,
    clean,
  };
}

test("only the authenticated held copy is published and the original reservation survives", async () => {
  const s = await sample();
  const original = readFileSync(s.original),
    archive = readFileSync(s.archive);
  const receipt = await s.run();
  expect(s.reads).toEqual([0]);
  expect(readFileSync(s.original)).toEqual(original);
  expect(readFileSync(s.archive)).toEqual(archive);
  expect(lstatSync(s.destination).mode & 0o777).toBe(0o600);
  expect(lstatSync(s.destination).nlink).toBe(1);
  const copy = new Jobs(s.destination, b);
  try {
    expect(copy.get(s.record.id)).toEqual(s.record);
    expect(copy.read(HANDOFF_ORIGIN)).toBe(origin);
    expect(copy.read(ATTEMPT_LEDGER)).toEqual({ scope, high: 3 });
    expect(() => copy.assertWritable()).toThrow("reconciliation");
    const hold = copy.read<{ restoredAt: number; archiveSha256: string }>(
      "restoreHold",
    )!;
    expect(hold.archiveSha256).toBe(s.saved.sha256);
    expect(receipt).toEqual({
      lastBackupAt: s.saved.lastBackupAt,
      bytes: s.saved.bytes,
      archiveSha256: s.saved.sha256,
      requiresReconciliation: true,
      launchSha256: s.target.launchSha256,
      bucketTargetSha256: s.target.bucketTargetSha256,
      installationTargetSha256: s.target.installationTargetSha256,
      restoredAt: new Date(hold.restoredAt).toISOString(),
    });
  } finally {
    copy.close();
  }
  await expect(s.run()).rejects.toThrow("unused");
  expect(s.reads).toEqual([0]);
  s.clean();
});

test("invalid history, future backups, wrong digest or another launch cannot trigger a marker read", async () => {
  for (const change of [
    (jobs: Jobs) =>
      jobs.db.query("DELETE FROM checkpoints WHERE name=?").run(HANDOFF_ORIGIN),
    (jobs: Jobs) => jobs.checkpoint(HANDOFF_ORIGIN, "0".repeat(64)),
    (jobs: Jobs) => jobs.checkpoint(ATTEMPT_LEDGER, { scope: origin, high: 0 }),
    (jobs: Jobs) => jobs.checkpoint(ATTEMPT_LEDGER, { scope, high: -1 }),
    ...[RETIRED, "restoreQuarantine", "restoreHold"].map(
      (k) => (jobs: Jobs) => jobs.checkpoint(k, {}),
    ),
  ]) {
    const s = await sample(change);
    await expect(s.run()).rejects.toThrow();
    expect(s.reads).toEqual([]);
    expect(existsSync(s.destination)).toBeFalse();
    s.clean();
  }
  for (const time of [0, Date.now() + 3600000]) {
    const s = await sample(undefined, time);
    await expect(s.run()).rejects.toThrow();
    expect(s.reads).toEqual([]);
    s.clean();
  }
  const s = await sample();
  s.input.archiveSha256 = "1".repeat(64);
  await expect(s.run()).rejects.toThrow("identity");
  s.input.archiveSha256 = s.saved.sha256;
  s.store.offVolume = false;
  await expect(s.run()).rejects.toThrow();
  s.store.offVolume = true;
  s.target.launchSha256 = origin;
  await expect(s.run()).rejects.toThrow();
  s.target.launchSha256 = deploymentId(b);
  const bytes = readFileSync(s.archive);
  bytes[44] ^= 1;
  writeFileSync(s.archive, bytes);
  await expect(s.run()).rejects.toThrow();
  expect(s.reads).toEqual([]);
  expect(existsSync(s.destination)).toBeFalse();
  s.clean();
});

test("a missing, wrong or uncertain opening marker stops after exactly one read", async () => {
  for (const response of [null, "b".repeat(64), undefined]) {
    const s = await sample();
    s.store.get = async (index) => {
      s.reads.push(index);
      if (response === undefined) throw Error("interrupted");
      return response;
    };
    await expect(s.run()).rejects.toThrow();
    expect(s.reads).toEqual([0]);
    expect(existsSync(s.destination)).toBeFalse();
    s.clean();
  }
});

type Sample = Awaited<ReturnType<typeof sample>>;
test("a missing original need not be reinitialized and existing sidecars remain untouched", async () => {
  const s = await sample();
  s.input.original = join(s.parent, "missing.sqlite");
  writeFileSync(s.input.original + "-wal", "prior WAL", {
    mode: 0o600,
    flag: "wx",
  });
  const receipt = await s.run();
  expect(receipt.requiresReconciliation).toBeTrue();
  expect(existsSync(s.input.original)).toBeFalse();
  expect(readFileSync(s.input.original + "-wal", "utf8")).toBe("prior WAL");
  s.clean();
});

test("stale SQLite files, dangling symlinks and unsafe archive or key paths never reach the store", async () => {
  const mutations: ((s: Sample) => void)[] = [
    ...["", "-wal", "-shm", "-journal"].map(
      (suffix) => (s: Sample) => writeFileSync(s.destination + suffix, "other"),
    ),
    (s) => symlinkSync(s.original, s.destination),
    (s) => symlinkSync(s.destination + ".missing", s.destination + "-shm"),
    ...["", "-wal"].map((suffix) => (s: Sample) => {
      s.input.original = join(s.parent, "another.sqlite");
      symlinkSync(s.destination, s.input.original + suffix);
    }),
    (s) => {
      s.input.destination = s.original;
    },
    (s) => {
      const alias = join(s.parent, "alias");
      symlinkSync(s.parent, alias);
      s.input.destination = join(alias, "other.sqlite");
    },
    ...(["keyPath", "archive"] as const).flatMap((field) => [
      (s: Sample) => chmodSync(s[field], 0o644),
      (s: Sample) => linkSync(s[field], s[field] + ".other"),
      (s: Sample) => {
        renameSync(s[field], s[field] + ".moved");
        symlinkSync(s[field] + ".moved", s[field]);
      },
    ]),
  ];
  for (const mutate of mutations) {
    const s = await sample();
    const before = readFileSync(s.original);
    mutate(s);
    await expect(s.run()).rejects.toThrow();
    expect(s.reads).toEqual([]);
    expect(readFileSync(s.original)).toEqual(before);
    s.clean();
  }
});

test("changes during marker authentication cannot replace files or publish an unverified copy", async () => {
  const mutations: ((s: Sample, file: string) => void)[] = [
    (s) => {
      s.target.mount = mount.replace("122", "123");
    },
    (s) => {
      s.target.bucketTargetSha256 = origin;
    },
    (s) => writeFileSync(s.keyPath, randomBytes(32)),
    (s) => writeFileSync(s.archive, "changed"),
    (s) => writeFileSync(s.destination, "another writer"),
    (s) => writeFileSync(s.destination + "-wal", "another writer"),
    (s) => writeFileSync(s.original + "-journal", "another writer"),
    (_, file) => writeFileSync(file + "-shm", "unsafe"),
    (_, file) => {
      const body = readFileSync(file);
      body[101] ^= 1;
      writeFileSync(file, body);
    },
    (s, file) => {
      renameSync(file, file + ".moved");
      symlinkSync(s.original, file);
    },
  ];
  for (const mutate of mutations) {
    const s = await sample();
    const before = readFileSync(s.original);
    const get = s.store.get;
    s.store.get = async (index) => {
      const marker = await get(index);
      const temp = readdirSync(s.parent).find((p) =>
        p.startsWith(".folio-restore-"),
      )!;
      mutate(s, join(s.parent, temp, "held.sqlite"));
      return marker;
    };
    await expect(s.run()).rejects.toThrow();
    expect(s.reads).toEqual([0]);
    expect(readFileSync(s.original)).toEqual(before);
    if (existsSync(s.destination))
      expect(readFileSync(s.destination, "utf8")).toBe("another writer");
    s.clean();
  }
});

test("Railway cannot silently take the local CLI path and failure output is redacted", async () => {
  const s = await sample();
  const limits = join(s.parent, "budget.json");
  writeFileSync(limits, JSON.stringify(b));
  for (const overrides of [
    { NODE_ENV: "production" },
    { RAILWAY_SERVICE_ID: randomUUID() },
    { NODE_ENV: "test", RAILWAY_DEPLOYMENT_ID: randomUUID() },
  ]) {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "tools/restore-db.ts",
        "--archive",
        s.archive,
        "--destination",
        s.destination,
      ],
      {
        env: {
          FOLIOCASH_BACKUP_KEY_PATH: s.keyPath,
          FOLIOCASH_LAUNCH_BUDGET_PATH: limits,
          ...overrides,
        },
      },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stdout.length).toBe(0);
    expect(result.stderr.toString()).toContain("--archive-sha256");
    expect(result.stderr.toString()).not.toContain(s.parent);
    expect(existsSync(s.destination)).toBeFalse();
  }
});

test("a restored archive requires its own audit, verified marker catch-up and a fresh bound export", async () => {
  const s = await sample();
  const receipt = await s.run();
  const copy = new Jobs(s.destination, b);
  const signature = base58.encode(new Uint8Array(64).fill(1));
  const anchor = { name: "prefund", slot: "40", state: "finalized", signature };
  const rpc = {
    assertDevnet: async () => {},
    getLatestBlockhash: async () => validity,
    getAccount: async () => {
      throw Error("Unexpected account lookup");
    },
    request: async (method: string) => {
      if (method === "getEpochInfo")
        return { blockHeight: "161", absoluteSlot: "400" };
      if (method === "getSignaturesForAddress")
        return [
          { signature, slot: "40", confirmationStatus: "finalized", err: null },
        ];
      throw Error("Unexpected RPC operation");
    },
  };
  const scope = predeployScope(readFileSync(s.keyPath), s.target);
  const chosen = (digest = s.saved.sha256, scopePin = scope) =>
    previousPredeploy(copy, scopePin, digest, Date.now() + 100);
  try {
    expect(copy.read("predeploy_backup")).toBeUndefined();
    expect(copy.read(EXPORT_FENCE)).toEqual({
      state: "restored",
      archiveSha256: s.saved.sha256,
    });
    const key = readFileSync(s.keyPath);
    const derived = createHmac("sha256", key)
      .update("FolioCash:attempts:v1:" + s.store.scope + ":handoff:" + origin)
      .digest();
    const indexes: number[] = [];
    const remote = {
      scope: s.store.scope,
      offVolume: true,
      highest: async () => 5,
      get: async (index: number) => {
        indexes.push(index);
        return createHmac("sha256", derived)
          .update("index:" + index)
          .digest("hex");
      },
    };
    const guard = () => {
      expect(copy.read("restoreHold")).toBeUndefined();
    };
    const sync = () => reconcileExportMarkers(copy, key, remote, guard);
    await expect(
      reconcileExportMarkers(copy, key, remote, () => {}),
    ).rejects.toThrow("held");
    expect(() => chosen()).toThrow("held");
    await beginAudit(copy, rpc, receipt.archiveSha256);
    expect(() => chosen()).toThrow("held");
    await releaseAudit(copy, rpc, receipt.archiveSha256, anchor, r);
    const review = copy.read("restoreReview");
    copy.checkpoint("restoreReview", {
      ...(review as object),
      archiveSha256: "7".repeat(64),
    });
    expect(() => chosen()).toThrow("reconciliation");
    await expect(sync()).rejects.toThrow("audit");
    expect(indexes).toEqual([]);
    copy.checkpoint("restoreReview", review);
    expect(() => copy.assertWritable()).toThrow("release export");
    const restarted = new Jobs(s.destination, b);
    try {
      expect(() => restarted.assertWritable()).toThrow("release export");
    } finally {
      restarted.close();
    }
    await expect(verifyBackupMarker(copy, key, remote)).rejects.toThrow();
    for (const highest of [2, 501, Number.NaN]) {
      await expect(
        reconcileExportMarkers(
          copy,
          key,
          { ...remote, highest: async () => highest },
          guard,
        ),
      ).rejects.toThrow();
    }
    for (const bad of [0, 3, 4, 5]) {
      await expect(
        reconcileExportMarkers(
          copy,
          key,
          {
            ...remote,
            get: async (index) => (index === bad ? null : remote.get(index)),
          },
          guard,
        ),
      ).rejects.toThrow("marker");
      expect(copy.read(ATTEMPT_LEDGER)).toEqual({
        scope: s.store.scope,
        high: 3,
      });
    }
    let checks = 0;
    await expect(
      reconcileExportMarkers(copy, key, remote, () => {
        if (++checks === 2) throw Error("changed");
      }),
    ).rejects.toThrow("changed");
    expect(copy.read(ATTEMPT_LEDGER)).toEqual({
      scope: s.store.scope,
      high: 3,
    });
    indexes.length = 0;
    await sync();
    expect(indexes).toEqual([0, 3, 4, 5]);
    expect(copy.read(ATTEMPT_LEDGER)).toEqual({
      scope: s.store.scope,
      high: 5,
    });
    expect(() => copy.assertWritable()).toThrow("release export");
    await verifyBackupMarker(copy, key, remote);
    await expect(
      verifyBackupMarker(copy, key, { ...remote, highest: async () => 6 }),
    ).rejects.toThrow("marker");
    expect(chosen()).toEqual({ bytes: s.saved.bytes, sha256: s.saved.sha256 });
    expect(() => chosen(s.saved.sha256, "f".repeat(64))).toThrow(
      "reconciliation",
    );
    expect(() => chosen("a".repeat(64))).toThrow("reconciliation");
    const next = await backupDatabase({
      databasePath: s.destination,
      output: join(s.parent, "next.fcb"),
      keyPath: s.keyPath,
      budget: b,
      now: Date.now() + 1,
    });
    const release = releaseExportSource(
      {
        RAILWAY_DEPLOYMENT_ID: randomUUID(),
        DATABASE_PATH: "/data/worker/recovered.sqlite",
      },
      "b".repeat(64),
      s.target.installationTargetSha256,
    );
    expect(() =>
      preparePredeploy(copy, scope, s.saved.sha256, next, guard),
    ).toThrow("bound export");
    preparePredeploy(copy, scope, s.saved.sha256, next, guard, release);
    expect(chosen()).toEqual({ bytes: s.saved.bytes, sha256: s.saved.sha256 });
    expect(chosen(next.sha256)).toEqual({
      bytes: next.bytes,
      sha256: next.sha256,
    });
    const proof = confirmPredeploy(copy, scope, next, guard, {
      source: release,
      receipt: {
        ...next,
        ...s.target,
        status: "saved",
        readbackVerified: true,
        offVolume: true,
        backupUtc: new Date(next.lastBackupAt).toISOString(),
      },
    });
    expect(proof?.receipt.sha256).toBe(next.sha256);
    expect(copy.read(EXPORT_FENCE)).toMatchObject({
      state: "exported",
      jobSha256: proof?.jobSha256,
    });
    expect(() => copy.assertWritable()).toThrow("release export");
    expect(chosen(next.sha256)).toEqual({
      bytes: next.bytes,
      sha256: next.sha256,
    });
    expect(copy.read(RECOVERED_EXPORT)).toBeUndefined();
    expect(() => chosen()).toThrow("reconciliation");
  } finally {
    copy.close();
  }
});

test("a lost PUT reply preserves the exact possible predecessors across restarts, with no implicit replacement", () => {
  const w = db();
  const first = { bytes: 127020, lastBackupAt: 1000, sha256: "1".repeat(64) };
  const second = { ...first, lastBackupAt: 1100, sha256: "2".repeat(64) };
  const third = { ...first, lastBackupAt: 1200, sha256: "3".repeat(64) };
  const guard = () => {
    throw Error("source changed");
  };
  expect(() => preparePredeploy(w.jobs, scope, "none", first, guard)).toThrow(
    "source changed",
  );
  expect(() => previousPredeploy(w.jobs, scope, first.sha256, 2000)).toThrow();
  preparePredeploy(w.jobs, scope, "none", first, () => w.jobs.assertWritable());
  const copy = w.reopen();
  const chosen = (digest: string) =>
    previousPredeploy(copy, scope, digest, 2000);
  expect(chosen(first.sha256)).toMatchObject({
    sha256: first.sha256,
    bytes: first.bytes,
  });
  expect(() => chosen(second.sha256)).toThrow();
  preparePredeploy(copy, scope, first.sha256, second, () =>
    copy.assertWritable(),
  );
  expect(() => confirmPredeploy(copy, scope, second, guard)).toThrow(
    "source changed",
  );
  expect(() =>
    confirmPredeploy(copy, scope, first, () => copy.assertWritable()),
  ).toThrow("intent");
  for (const possible of [first, second])
    expect(chosen(possible.sha256)).toEqual({
      sha256: possible.sha256,
      bytes: possible.bytes,
    });
  expect(() => chosen("none")).toThrow();
  preparePredeploy(copy, scope, second.sha256, third, () =>
    copy.assertWritable(),
  );
  expect(() => chosen(first.sha256)).toThrow();
  confirmPredeploy(copy, scope, third, () => copy.assertWritable());
  expect(() => chosen(second.sha256)).toThrow();
  expect(chosen(third.sha256)).toMatchObject({ sha256: third.sha256 });
});

test("a conditional conflict cannot discard an earlier possible winner or a later pending generation", () => {
  const { jobs, reopen } = db();
  const generation = (id: number) => ({
    sha256: String(id).repeat(64),
    bytes: 127020,
    lastBackupAt: 1000 * id,
  });
  const a = generation(1),
    b = generation(2),
    c = generation(3),
    d = generation(4);
  const record = (prev: string, next: ReturnType<typeof generation>) =>
    preparePredeploy(jobs, scope, prev, next, () => jobs.assertWritable());
  record("none", a);
  record("none", b); // a landed, b failed with a conditional conflict
  const second = reopen();
  const choose = (x: typeof a) =>
    previousPredeploy(second, scope, x.sha256, 5000);
  for (const maybe of [a, b])
    expect(choose(maybe)).toEqual({ sha256: maybe.sha256, bytes: maybe.bytes });
  record(a.sha256, c);
  record(a.sha256, d); // c could land after the GET for d
  for (const maybe of [a, b, c, d])
    expect(choose(maybe)).toEqual({ sha256: maybe.sha256, bytes: maybe.bytes });
  confirmPredeploy(jobs, scope, d, () => jobs.assertWritable());
  for (const stale of [a, b, c]) expect(() => choose(stale)).toThrow();
  expect(choose(d)).toMatchObject({ sha256: d.sha256 });
});
