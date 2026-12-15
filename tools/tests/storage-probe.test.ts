// In-memory stores only. No client constructor, HTTP call or real prefix.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { InspectableAttemptStore } from "../../apps/worker/src/attempt-store";
import { runStorageProbe } from "../operations/probe-storage";

const settings = {
  FOLIOCASH_BACKUP_S3_ENDPOINT: "https://t3.storageapi.dev",
  FOLIOCASH_BACKUP_S3_BUCKET: "isolated-test-bucket",
  FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "synthetic-id",
  FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "synthetic-secret",
};
const target =
  "66a66c4124cb07ce98dd37f8e82927b958a92544d835cd3d9ad107177368bb0b";
const probe = ["--probe-private-store", "--target-sha256", target];
const transcript = [
  "empty",
  "create:0",
  "get:0",
  "highest",
  "create:0",
  "highest",
  "get:0",
];

function fixture(revise?: (store: InspectableAttemptStore) => void) {
  const calls: string[] = [],
    prefixes: string[] = [],
    writes: string[] = [];
  const supplied: Record<string, string | undefined>[] = [];
  const retained = new Map<string, string>();
  function run(
    argv = probe,
    env: Record<string, string | undefined> = settings,
  ) {
    return runStorageProbe(argv, env, (isolated, id) => {
      prefixes.push(id);
      supplied.push(isolated);
      const store: InspectableAttemptStore = {
        offVolume: true,
        scope: createHash("sha256")
          .update(
            JSON.stringify([
              "foliocash-attempts-v1",
              id,
              true,
              settings.FOLIOCASH_BACKUP_S3_BUCKET,
            ]),
          )
          .digest("hex"),
        async isEmpty() {
          calls.push("empty");
          return !retained.has(id);
        },
        async create(i, value) {
          calls.push("create:" + i);
          writes.push(value);
          if (retained.has(id)) return false;
          retained.set(id, value);
          return true;
        },
        async highest() {
          calls.push("highest");
          if (!retained.has(id)) throw Error("Missing object");
          return 0;
        },
        async get(i) {
          calls.push("get:" + i);
          return retained.get(id) ?? null;
        },
      };
      revise?.(store);
      return store;
    });
  }
  return { run, calls, prefixes, writes, supplied, retained };
}

test("review discloses the deterministic pin and exact operations without constructing a store", async () => {
  const f = fixture();
  const preview = await f.run(["--", "--review"]);
  expect(preview).toEqual({
    status: "review",
    targetSha256: target,
    requestsMade: 0,
    planned: {
      lists: 3,
      gets: 3,
      conditionalPuts: 2,
      deletes: 0,
      syntheticObjectsRetained: 1,
      bytesPerObject: 64,
    },
    conditionalCreate: "not_checked",
  });
  const rotated = {
    ...settings,
    FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "different-secret",
  };
  expect(await f.run(["--review"], rotated)).toEqual(preview);
  const other = {
    ...settings,
    FOLIOCASH_BACKUP_S3_BUCKET: "second-test-bucket",
  };
  expect((await f.run(["--review"], other)).targetSha256).not.toBe(target);
  await expect(f.run(probe, other)).rejects.toThrow("TARGET_DIGEST_MISMATCH");
  expect(f.prefixes).toHaveLength(0);
});

test("each explicit run uses a different synthetic prefix, rejects a different value and preserves only the first", async () => {
  const f = fixture();
  const env = {
    ...settings,
    DATABASE_PATH: "must-not-be-opened",
    FOLIOCASH_BACKUP_KEY_PATH: "must-not-be-opened",
    FOLIOCASH_BACKUP_DIR: "must-not-be-opened",
    AWS_SESSION_TOKEN: "must-not-be-used",
    FOLIOCASH_DEPLOYMENT_ID: "1".repeat(64),
  };
  for (const argv of [probe, ["--", ...probe]]) {
    const result = await f.run(argv, env);
    expect(result).toEqual({
      status: "verified",
      targetSha256: target,
      conditionalCreate: "verified",
      conflictingWrite: "rejected",
      syntheticObjectsRetained: 1,
      bytesPerObject: 64,
    });
    expect(f.supplied.at(-1)).toEqual({ ...settings, NODE_ENV: "production" });
  }
  expect(f.calls).toEqual([...transcript, ...transcript]);
  expect(f.retained.size).toBe(2);
  expect(new Set([...f.writes, ...f.prefixes]).size).toBe(6);
  for (const digest of [...f.writes, ...f.prefixes]) {
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toBe(env.FOLIOCASH_DEPLOYMENT_ID);
  }
  for (const [i, id] of f.prefixes.entries())
    expect(f.retained.get(id)).toBe(f.writes[2 * i]);
});

test("no default action, duplicate or extra flags, caller prefix, mixed approval or alternate target", async () => {
  const f = fixture();
  for (const args of [
    [],
    ["--probe-private-store"],
    probe.slice(1),
    [...probe, "--apply"],
    ["--review", ...probe],
    [...probe, "--deployment", "1".repeat(64)],
    [...probe, ...probe.slice(1)],
    ["--", "--", "--review"],
    [...probe.slice(0, 2), target.toUpperCase()],
    [...probe.slice(0, 2), "0".repeat(64)],
  ])
    await expect(f.run(args)).rejects.toThrow();
  expect(f.prefixes).toHaveLength(0);
});

test("production runtimes, incomplete settings, non-Railway providers and malformed endpoints cannot reach a client", async () => {
  const f = fixture();
  const patches: Record<string, string | undefined>[] = [
    { NODE_ENV: "production" },
    { RAILWAY_DEPLOYMENT_ID: "deployment" },
    { RAILWAY_SERVICE_ID: "worker" },
    { GITHUB_ACTIONS: "true" },
    ...Object.keys(settings).map((key) => ({ [key]: undefined })),
    { FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: " " },
    { FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "trailing\n" },
    ...[
      "https://s3.amazonaws.com",
      "https://t3.storageapi.dev.other.invalid",
      "http://t3.storageapi.dev",
      "https://other.invalid@t3.storageapi.dev",
      "https://t3.storageapi.dev/?bucket=other",
    ].map((v) => ({ FOLIOCASH_BACKUP_S3_ENDPOINT: v })),
    ...[
      "x",
      "other.bucket",
      "-invalid",
      "bad-",
      "a".repeat(64),
      "bucket/path",
    ].map((v) => ({ FOLIOCASH_BACKUP_S3_BUCKET: v })),
  ];
  for (const patch of patches)
    for (const args of [["--review"], probe])
      await expect(f.run(args, { ...settings, ...patch })).rejects.toThrow(
        /REQUIRED/,
      );
  expect(f.prefixes).toHaveLength(0);
});

test("off-volume binding, empty namespace, confirmed write, both listings and both readbacks are required", async () => {
  const mutations: Array<(s: InspectableAttemptStore) => void> = [
    (s) => (s.offVolume = false),
    (s) => (s.scope = "0".repeat(64)),
    (s) => (s.isEmpty = async () => false),
    (s) => (s.isEmpty = async () => "yes" as unknown as boolean),
    (s) => (s.create = async () => false),
    (s) => (s.get = async () => null),
    (s) => (s.highest = async () => 1),
    (s) => {
      let n = 0;
      s.highest = async () => n++;
    },
    (s) => {
      const get = s.get;
      let n = 0;
      s.get = async (i) => (n++ ? "a".repeat(64) : get(i));
    },
  ];
  for (const change of mutations) {
    const f = fixture(change);
    await expect(f.run()).rejects.toThrow("STORAGE_PROBE_BLOCKED");
    expect(f.prefixes).toHaveLength(1);
    expect(f.writes.length).toBeLessThanOrEqual(2);
  }
});

test("the conflicting PUT must be explicitly rejected even if the original value survives", async () => {
  for (const reported of [true, undefined, null, 0]) {
    const f = fixture((store) => {
      const put = store.create;
      store.create = async (i, v) => (await put(i, v)) || (reported as boolean);
    });
    await expect(f.run()).rejects.toThrow(
      "STORAGE_PROBE_BLOCKED_REJECT_OVERWRITE",
    );
    expect(f.calls).toEqual(transcript.slice(0, 5));
    expect([...f.retained.values()]).toEqual([f.writes[0]]);
  }
});

test("lost acknowledgments and provider failures never trigger retries or reveal transport details", async () => {
  for (let fail = 1; fail <= transcript.length; fail++) {
    let n = 0;
    const f = fixture((store) => {
      function interrupt<T extends unknown[], U>(
        fn: (...args: T) => Promise<U>,
      ) {
        return async (...args: T) => {
          const result = await fn(...args);
          if (++n === fail)
            throw Error(
              "https://invalid.example/object?X-Amz-Signature=synthetic-secret",
            );
          return result;
        };
      }
      store.isEmpty = interrupt(store.isEmpty);
      store.create = interrupt(store.create);
      store.get = interrupt(store.get);
      store.highest = interrupt(store.highest);
    });
    await expect(f.run()).rejects.toThrow(/^STORAGE_PROBE_BLOCKED_[A-Z_]+$/);
    expect(f.calls).toEqual(transcript.slice(0, fail));
    expect(f.retained.size).toBe(fail === 1 ? 0 : 1);
  }
});
