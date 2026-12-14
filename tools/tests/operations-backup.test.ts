import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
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
import { backupDatabase, backupIfDue } from "../backup-db";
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
  async function run(args: string[]) {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", ...args], {
      env: {
        ...env,
        FOLIOCASH_LAUNCH_BUDGET_PATH: budgetPath,
        DATABASE_PATH: snapshot.databasePath,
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
  expect(JSON.parse(forced.stdout.toString())).toMatchObject({
    status: "saved",
    offVolume: false,
    backupUtc: expect.any(String),
  });
  expect(
    readdirSync(directory).filter((f) => f.endsWith("-predeploy.fcb")).length,
  ).toBe(1);
});
