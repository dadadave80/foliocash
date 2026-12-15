import { test, expect } from "bun:test";
import {
  mkdtempSync,
  symlinkSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  rmSync,
  chmodSync,
  linkSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import {
  rehearseStorage,
  rehearsalSettings,
  type RehearsalStore,
} from "../operations/rehearse-storage";
import { rehearsalPayload } from "../operations/stage-rehearsal";
import { installationTarget } from "../operations/volume-target";
const id = () => randomBytes(32).toString("hex");
const mount = "42 32 8:0 / /data rw,nosuid,nodev - ext4 /dev/sda1 rw,relatime";
const env = {
  NODE_ENV: "production",
  RAILWAY_SERVICE_NAME: "worker",
  RAILWAY_PROJECT_ID: randomUUID(),
  RAILWAY_SERVICE_ID: randomUUID(),
  RAILWAY_ENVIRONMENT_ID: randomUUID(),
  RAILWAY_VOLUME_MOUNT_PATH: "/data",
  RAILWAY_VOLUME_NAME: "worker-data",
  RAILWAY_VOLUME_ID: randomUUID(),
  RAILWAY_DEPLOYMENT_ID: randomUUID(),
  RAILWAY_BETA_ENABLE_RUNTIME_V2: "1",
  RAILWAY_ENVIRONMENT: "production",
  RAILWAY_ENVIRONMENT_NAME: "production",
  FOLIOCASH_BACKUP_S3_ENDPOINT: "https://t3.storageapi.dev",
  FOLIOCASH_BACKUP_S3_BUCKET: "synthetic-private",
  FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "synthetic",
  FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "not-real",
};
const target = installationTarget(
  env.RAILWAY_PROJECT_ID,
  env.RAILWAY_ENVIRONMENT_ID,
  env.RAILWAY_SERVICE_ID,
  env.RAILWAY_VOLUME_NAME,
  env.RAILWAY_VOLUME_ID,
);
const bucket = createHash("sha256")
  .update(
    JSON.stringify([
      "FolioCash:storage-target:v1",
      env.FOLIOCASH_BACKUP_S3_ENDPOINT,
      env.FOLIOCASH_BACKUP_S3_BUCKET,
    ]),
  )
  .digest("hex");

test("rehearsal requires an isolated non-root worker and individually pinned volume and bucket", () => {
  expect(rehearsalSettings(env, mount, 1000, target, bucket)).toBe(mount);
  for (const x of [
    { RAILWAY_VOLUME_ID: randomUUID() },
    { RAILWAY_SERVICE_NAME: "other" },
    { RAILWAY_RUN_UID: "0" },
    { RAILWAY_TOKEN: "1" },
    { PLANNER_KEYPAIR_PATH: "secret" },
    { FOLIOCASH_BACKUP_KEY_B64: "secret" },
    { FOLIOCASH_BACKUP_S3_ENDPOINT: "https://wrong" },
    { FOLIOCASH_BACKUP_S3_BUCKET: "other" },
    { FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "" },
    { FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "" },
    { RAILWAY_ENVIRONMENT: "other" },
    { RAILWAY_PUBLIC_DOMAIN: "configured" },
  ])
    expect(() =>
      rehearsalSettings({ ...env, ...x }, mount, 1000, target, bucket),
    ).toThrow();
  expect(() => rehearsalSettings(env, mount, 0, target, bucket)).toThrow();
  expect(() => rehearsalSettings(env, "", 1000, target, bucket)).toThrow();
  expect(() => rehearsalSettings(env, mount, 1000, target, id())).toThrow();
  expect(() => rehearsalSettings(env, mount, 1000, id(), bucket)).toThrow();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "fc-rehearsal-"));
  const run = id(),
    first = randomUUID(),
    second = randomUUID(),
    folder = join(root, ".rehearsal-" + run);
  let writes = 0,
    reads = 0,
    blob: Buffer | undefined,
    object = "";
  const store: RehearsalStore = {
    async put(name, body) {
      expect(++writes).toBe(1);
      expect(name).toMatch(
        new RegExp("^foliocash/rehearsals/v1/" + run + "/[a-f0-9]{64}\\.fcb$"),
      );
      expect(body.length).toBeLessThanOrEqual(1048576);
      expect(body.subarray(0, 8).toString()).toBe("FOLIOCB1");
      expect(body.includes(Buffer.from("SQLite format 3"))).toBeFalse();
      object = name;
      blob = Buffer.from(body);
    },
    async get(name, hash) {
      reads++;
      expect(name).toBe(object);
      expect(createHash("sha256").update(blob!).digest("hex")).toBe(hash);
      return Buffer.from(blob!);
    },
  };
  let expected: string | undefined;
  const save = async () => {
    const saved = await rehearseStorage(
      root,
      "save",
      run,
      first,
      store,
      () => {},
    );
    expected = saved.receiptSha256;
    return saved;
  };
  const verify = (d: string = second, receipt = expected) =>
    rehearseStorage(root, "verify", run, d, store, () => {}, receipt);
  return {
    root,
    run,
    first,
    second,
    folder,
    store,
    save,
    verify,
    counts: () => [writes, reads],
    clear: () => rmSync(root, { recursive: true, force: true }),
  };
}
test("a replacement reads the WAL-backed snapshot, authenticates the restore hold and removes only its own files", async () => {
  const f = fixture();
  try {
    const before = await f.save();
    expect(before.status).toBe("sample_saved");
    expect(f.counts()).toEqual([1, 1]);
    expect(readdirSync(f.folder).sort()).toEqual([
      "receipt.json",
      "sample.key",
      "sample.sqlite",
    ]);
    await expect(f.save()).rejects.toThrow();
    await expect(f.verify(f.first)).rejects.toThrow();
    await expect(f.verify(f.first.toUpperCase())).rejects.toThrow();
    await expect(f.verify(f.second, id())).rejects.toThrow();
    await expect(
      rehearseStorage(f.root, "verify", f.run, f.second, f.store, () => {}),
    ).rejects.toThrow();
    const after = await f.verify();
    expect(before.receiptSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(after.receiptSha256).toBe(before.receiptSha256);
    expect(after.status).toBe("sample_restored");
    expect(after.archiveSha256).toBe(before.archiveSha256);
    expect(f.counts()).toEqual([1, 2]);
    expect(readdirSync(f.root)).toEqual([]);
    await expect(f.verify()).rejects.toThrow();
    expect(f.counts()).toEqual([1, 2]);
  } finally {
    f.clear();
  }
});
test("unrelated data, aliases, changed source and wrong run never enter cleanup", async () => {
  for (const issue of [
    "journal",
    "symlink",
    "foreign",
    "changed",
    "hardlink",
    "wrong-run",
    "bad-key",
    "guard",
    "sidecar",
    "renamed",
    "replaced-receipt",
    "auth-tag",
  ]) {
    const f = fixture();
    try {
      const journal = join(f.root, "journal.sqlite");
      if (issue === "journal") {
        writeFileSync(journal, "retain", { mode: 0o600 });
        await expect(f.save()).rejects.toThrow();
        expect(f.counts()).toEqual([0, 0]);
        expect(readFileSync(journal, "utf8")).toBe("retain");
        continue;
      }
      await f.save();
      const key = join(f.folder, "sample.key"),
        db = join(f.folder, "sample.sqlite"),
        extra = join(f.folder, "extra");
      const get = f.store.get;
      if (issue === "symlink") {
        renameSync(key, extra);
        symlinkSync(extra, key);
      }
      if (issue === "foreign") writeFileSync(extra, "retain");
      if (issue === "changed") writeFileSync(db, "changed");
      if (issue === "hardlink") linkSync(key, join(f.root, "linked"));
      if (issue === "bad-key") writeFileSync(key, randomBytes(32));
      if (issue === "sidecar") writeFileSync(db + "-wal", "retain");
      if (issue === "renamed") renameSync(f.folder, join(f.root, "other"));
      if (issue === "guard") chmodSync(f.folder, 0o755);
      if (issue === "auth-tag")
        f.store.get = async (...a) => {
          const bytes = await get(...a);
          bytes[bytes.length - 1] ^= 1;
          return bytes;
        };
      if (issue === "replaced-receipt")
        f.store.get = async (...a) => {
          const p = join(f.folder, "receipt.json");
          renameSync(p, extra);
          writeFileSync(p, "unrelated");
          return get(...a);
        };
      const check =
        issue === "wrong-run"
          ? rehearseStorage(f.root, "verify", id(), f.second, f.store, () => {})
          : f.verify();
      await expect(check, issue).rejects.toThrow();
      expect(readdirSync(f.root).length).toBeGreaterThan(0);
      expect(f.counts()[0]).toBe(1);
      if (issue === "foreign")
        expect(readFileSync(extra, "utf8")).toBe("retain");
      if (issue === "replaced-receipt")
        expect(readFileSync(join(f.folder, "receipt.json"), "utf8")).toBe(
          "unrelated",
        );
    } finally {
      f.clear();
    }
  }
});
test("a replacement cannot trust a rewritten receipt even if its new sample digest matches", async () => {
  const f = fixture();
  try {
    await f.save();
    const receipt = join(f.folder, "receipt.json"),
      sample = join(f.folder, "sample.sqlite");
    const changed = JSON.parse(readFileSync(receipt, "utf8"));
    changed.writer = id();
    changed.dbSha256 = createHash("sha256").update("retain").digest("hex");
    writeFileSync(receipt, JSON.stringify(changed));
    writeFileSync(sample, "retain");
    await expect(f.verify()).rejects.toThrow();
    expect(readFileSync(sample, "utf8")).toBe("retain");
    expect(f.counts()).toEqual([1, 1]);
  } finally {
    f.clear();
  }
});

test("a failed upload cannot cause a second put or an accepted replay", async () => {
  const f = fixture();
  try {
    const put = f.store.put;
    f.store.put = async (...args) => {
      await put(...args);
      throw Error("uncertain");
    };
    await expect(f.save()).rejects.toThrow("uncertain");
    await expect(f.save()).rejects.toThrow();
    await expect(f.verify()).rejects.toThrow();
    expect(f.counts()).toEqual([1, 0]);
  } finally {
    f.clear();
  }
});

test("the save stage cannot carry signers and the verify image pins a receipt outside the volume", async () => {
  const run = id(),
    expected = id();
  const args = [target, bucket, run];
  const save = await rehearsalPayload(["save", ...args]);
  const next = await rehearsalPayload(["verify", ...args, expected]);
  for (const { payload, receipt } of [save, next]) {
    expect(receipt.deploymentAuthorized).toBeFalse();
    expect(receipt.files).toEqual([
      "001_initial.sql",
      "Dockerfile",
      "rehearsal.mjs",
    ]);
    const recipe = payload.get("Dockerfile")!.toString();
    expect(recipe).toContain("USER bun\nENTRYPOINT ");
    expect(recipe).not.toMatch(/RUN |ARG |CMD |ADD |EXPOSE |SECRET/);
    const code = payload.get("rehearsal.mjs")!.toString();
    expect(code).not.toMatch(
      /sendTransaction|FOLIOCASH_BACKUP_KEY_B64|SOLANA_RPC_URL|start-worker|RAILWAY_TOKEN|journal\.sqlite|sourceMappingURL/,
    );
    expect(code).not.toContain(process.cwd());
    expect(payload.get("001_initial.sql")).toEqual(
      readFileSync("apps/worker/migrations/001_initial.sql"),
    );
  }
  expect(next.payload.get("Dockerfile")!.toString()).toContain(expected);
  expect(next.payload.get("rehearsal.mjs")).toEqual(
    save.payload.get("rehearsal.mjs")!,
  );
  expect(next.receipt.contextSha256).not.toBe(save.receipt.contextSha256);
  expect(
    (await rehearsalPayload(["save", ...args])).receipt.contextSha256,
  ).toBe(save.receipt.contextSha256);
  for (const v of [
    ["save", ...args, expected],
    ["verify", ...args],
    ["other", ...args],
    ["save", ...args, "--upload"],
    ["save", target, target, run],
    ["save", target, bucket, "/tmp/file"],
    ["verify", ...args, "0".repeat(64)],
  ])
    await expect(rehearsalPayload(v)).rejects.toThrow();
});

test("a replaced or truncated closed sample is never uploaded or removed", async () => {
  for (const issue of ["swapped", "truncated", "unrelated"] as const) {
    const f = fixture();
    try {
      const path = join(f.folder, "sample.sqlite");
      let closed = false,
        changed = false;
      const guard = () => {
        if (!closed || changed) return;
        changed = true;
        const original = readFileSync(path);
        if (issue !== "truncated") renameSync(path, join(f.root, "displaced"));
        writeFileSync(path, issue === "swapped" ? original : "unrelated", {
          mode: 0o600,
        });
        if (issue !== "truncated") rmSync(join(f.root, "displaced"));
      };
      await expect(
        rehearseStorage(
          f.root,
          "save",
          f.run,
          f.first,
          f.store,
          guard,
          undefined,
          (phase) => {
            if (phase === "wal_snapshot") closed = true;
          },
        ),
      ).rejects.toThrow();
      expect(changed).toBeTrue();
      expect(f.counts()).toEqual([0, 0]);
      if (issue !== "swapped")
        expect(readFileSync(path, "utf8")).toBe("unrelated");
    } finally {
      f.clear();
    }
  }
});

test("a swapped incoming or published sample cannot be mistaken for the authenticated restore", async () => {
  for (const name of ["incoming.sqlite", "recovered.sqlite"]) {
    const f = fixture();
    try {
      const saved = await f.save();
      let changed = false;
      const path = join(f.folder, name);
      const change = () => {
        const current = readFileSync(path);
        const moved = join(f.root, "original");
        renameSync(path, moved);
        writeFileSync(path, current, { mode: 0o600 });
        rmSync(moved);
        changed = true;
      };
      let authenticated = false;
      await expect(
        rehearseStorage(
          f.root,
          "verify",
          f.run,
          f.second,
          f.store,
          () => {
            if (authenticated && !changed && name === "incoming.sqlite")
              change();
          },
          saved.receiptSha256,
          (s) => {
            if (s === "authenticate") authenticated = true;
            if (s === "check_restored" && name === "recovered.sqlite") change();
          },
        ),
      ).rejects.toThrow();
      expect(changed).toBeTrue();
      expect(readFileSync(path).length).toBeGreaterThan(512);
    } finally {
      f.clear();
    }
  }
});
