import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attemptStore } from "../src/attempt-store";

const deployment = "1".repeat(64);
const first = "a".repeat(64);
const second = "b".repeat(64);
const railway = {
  NODE_ENV: "production",
  FOLIOCASH_BACKUP_S3_ENDPOINT: "https://t3.storageapi.dev",
  FOLIOCASH_BACKUP_S3_BUCKET: "isolated-test-bucket",
  FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "offline-id",
  FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "offline-secret",
};
const directories: string[] = [];
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "folio-attempt-"));
  directories.push(dir);
  return dir;
}
const savedFetch = globalThis.fetch;
const originalList = Bun.S3Client.prototype.list;
function mockList(fn: Bun.S3Client["list"]) {
  // Bun's native list method does not use global fetch.
  Bun.S3Client.prototype.list = fn;
  if (Bun.S3Client.prototype.list !== fn)
    throw Error("Missing offline list stub");
}
function transport(fn: (url: string, init: RequestInit) => Promise<Response>) {
  globalThis.fetch = fn as typeof fetch;
}
beforeEach(() => {
  mockList(async () => {
    throw Error("No external object listings");
  });
  transport(async () => {
    throw Error("No external requests");
  });
});
afterEach(() => {
  Bun.S3Client.prototype.list = originalList;
  globalThis.fetch = savedFetch;
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

test("local listing requires the sentinel and every canonical index under this launch only", async () => {
  const dir = folder();
  const env = { FOLIOCASH_BACKUP_DIR: dir };
  const store = attemptStore(env, deployment);
  await attemptStore(env, first).create(12, second);
  writeFileSync(
    join(dir, "worker-" + deployment + "-predeploy.fcb"),
    "archive",
  );
  await expect(store.highest()).rejects.toThrow();
  await store.create(0, first);
  expect(await store.highest()).toBe(0);
  await store.create(2, second);
  await expect(store.highest()).rejects.toThrow();
  await store.create(1, second);
  expect(await attemptStore(env, deployment).highest()).toBe(2);
  const prefix = join(dir, "attempt-v1-" + deployment + "-");
  for (const junk of [
    "",
    "_",
    "_3",
    "3_extra",
    "03",
    "-3",
    "3.0",
    "3\n",
    "501",
  ]) {
    writeFileSync(prefix + junk, first, { mode: 0o600 });
    await expect(store.highest()).rejects.toThrow();
    rmSync(prefix + junk);
  }
  symlinkSync(prefix + "1", prefix + "3");
  await expect(store.highest()).rejects.toThrow();
  rmSync(prefix + "3");
  for (let i = 3; i <= 500; i++)
    writeFileSync(prefix + i, second, { mode: 0o600 });
  expect(await store.highest()).toBe(500);
  writeFileSync(prefix + "501", second, { mode: 0o600 });
  await expect(store.highest()).rejects.toThrow();
  rmSync(prefix + "501");
  rmSync(prefix + "0");
  await expect(store.highest()).rejects.toThrow();
});

const listPrefix = "foliocash/attempts/v1/" + deployment + "/";
function page(indexes: string[]): Bun.S3ListObjectsResponse {
  return {
    name: railway.FOLIOCASH_BACKUP_S3_BUCKET,
    maxKeys: 501,
    prefix: listPrefix,
    keyCount: indexes.length,
    isTruncated: false,
    contents: indexes.map((index) => ({ key: listPrefix + index, size: 64 })),
  };
}

test("a single bounded S3 listing recognizes a complete launch independent of key order", async () => {
  const queries: unknown[] = [];
  let response = page(["0"]);
  mockList(async (query) => {
    queries.push(query);
    return response;
  });
  const store = attemptStore(railway, deployment);
  expect(await store.highest()).toBe(0);
  response = page(["2", "0", "1"]);
  expect(await store.highest()).toBe(2);
  response = page(Array.from({ length: 501 }, (_, i) => String(i)).sort());
  expect(await store.highest()).toBe(500);
  expect(queries).toEqual(Array(3).fill({ prefix: listPrefix, maxKeys: 501 }));
});

test("the explicit empty first-page cursor does not waive the single-page and contiguous checks", async () => {
  let response = { ...page(["0"]), continuationToken: "" };
  mockList(async () => response);
  const store = attemptStore(railway, deployment);
  expect(await store.highest()).toBe(0);
  for (const invalid of [
    { continuationToken: " " },
    { continuationToken: "previous" },
    { nextContinuationToken: "" },
    { nextContinuationToken: "more" },
    { isTruncated: true },
    { keyCount: 0 },
    { ...page(["0", "2"]) },
  ]) {
    response = { ...page(["0"]), continuationToken: "", ...invalid };
    await expect(store.highest()).rejects.toThrow("listing");
  }
});

test("S3 listing rejects foreign keys, holes, duplicates, noncanonical indexes and truncation", async () => {
  let response = page(["0"]);
  mockList(async () => response);
  const store = attemptStore(railway, deployment);
  for (const indexes of [
    [],
    ["1"],
    ["0", "2"],
    ["0", "1", "1"],
    ["0", "0"],
    ["0", "01"],
    ["0", "_1"],
    ["0", "1_"],
    ["0", "1\n"],
    ["0", "1/"],
    ["0", "%31"],
    ["0", "1e0"],
    ["0", "501"],
    Array.from({ length: 502 }, (_, i) => String(i)),
  ]) {
    response = page(indexes);
    await expect(store.highest()).rejects.toThrow(
      "Attempt storage listing failed",
    );
  }
  for (const bad of [
    { name: "unrelated" },
    { prefix: listPrefix + "other" },
    { prefix: undefined },
    { keyCount: 2 },
    { keyCount: undefined },
    { maxKeys: 1 },
    { contents: undefined },
    { contents: [{ key: listPrefix + "0", size: 63 }] },
    { contents: [{ key: "foliocash/attempts/v1/" + first + "/0" }] },
    { isTruncated: true },
    { isTruncated: undefined },
    { continuationToken: "earlier" },
    { nextContinuationToken: "later" },
    { delimiter: "/" },
    { startAfter: listPrefix + "0" },
    { encodingType: "url" as const },
    { commonPrefixes: [{ prefix: listPrefix + "sub/" }] },
  ]) {
    response = { ...page(["0"]), ...bad };
    await expect(store.highest()).rejects.toThrow(
      "Attempt storage listing failed",
    );
  }
});

test("S3 listing errors never create an empty history or leak storage credentials", async () => {
  for (const code of [404, 403, 500]) {
    mockList(async () => {
      throw Object.assign(Error("https://example.invalid/?signed=private"), {
        code,
      });
    });
    const store = attemptStore(railway, deployment);
    const message = await store.highest().catch((e) => (e as Error).message);
    expect(message).toBe("Attempt storage listing failed");
  }
});

test("local attempts persist atomically across restarts and never overwrite another attempt or backup", async () => {
  const dir = folder();
  const env = { FOLIOCASH_BACKUP_DIR: dir };
  const old = join(dir, "worker-" + deployment + "-0.fcb");
  writeFileSync(old, "untouched");
  const store = attemptStore(env, deployment);
  const restarted = () => attemptStore(env, deployment);
  expect(store.scope).toMatch(/^[0-9a-f]{64}$/);
  expect(restarted().scope).toBe(store.scope);
  expect(attemptStore(env, first).scope).not.toBe(store.scope);
  expect(
    attemptStore({ FOLIOCASH_BACKUP_DIR: folder() }, deployment).scope,
  ).not.toBe(store.scope);
  expect(await store.get(0)).toBeNull();
  expect(
    await Promise.all([store.create(0, first), restarted().create(0, second)]),
  ).toEqual([true, false]);
  expect(await restarted().get(0)).toBe(first);
  expect(await store.create(500, second)).toBe(true);
  expect(await restarted().get(500)).toBe(second);
  expect(await restarted().get(1)).toBeNull();
  expect(await attemptStore(env, first).get(0)).toBeNull();
  expect(readFileSync(old, "utf8")).toBe("untouched");
  const markers = readdirSync(dir).filter((s) => !s.endsWith(".fcb"));
  expect(markers).toHaveLength(2);
  for (const file of markers) {
    const path = join(dir, file);
    const stat = lstatSync(path);
    expect(stat.isFile()).toBe(true);
    expect(stat.nlink).toBe(1);
    expect(stat.uid).toBe(process.getuid!());
    expect(stat.mode & 0o777).toBe(0o600);
    expect([first, second]).toContain(readFileSync(path, "utf8"));
  }
});

test("unsafe directories and a lost or replaced volume fail closed", async () => {
  const outer = folder();
  const dir = join(outer, "private");
  mkdirSync(dir, { mode: 0o700 });
  const env = { FOLIOCASH_BACKUP_DIR: dir };
  const store = attemptStore(env, deployment);
  const link = join(outer, "link");
  symlinkSync(dir, link);
  for (const invalid of [link, process.cwd(), "."])
    expect(() =>
      attemptStore({ FOLIOCASH_BACKUP_DIR: invalid }, deployment),
    ).toThrow();
  chmodSync(dir, 0o755);
  expect(() => attemptStore(env, deployment)).toThrow();
  await expect(store.get(0)).rejects.toThrow();
  await expect(store.create(0, first)).rejects.toThrow();
  chmodSync(dir, 0o700);
  renameSync(dir, join(outer, "detached"));
  await expect(store.get(0)).rejects.toThrow();
  mkdirSync(dir, { mode: 0o700 });
  await expect(store.get(0)).rejects.toThrow();
  await expect(store.create(0, first)).rejects.toThrow();
  expect(readdirSync(dir)).toEqual([]);
});

test("links, public files, interrupted writes and invalid bytes cannot count as a free or valid slot", async () => {
  for (const damage of [
    "symlink",
    "hardlink",
    "directory",
    "public",
    "empty",
    "short",
    "long",
    "invalid",
    "non-ascii",
  ]) {
    const dir = folder();
    const store = attemptStore({ FOLIOCASH_BACKUP_DIR: dir }, deployment);
    await store.create(1, first);
    const path = join(dir, readdirSync(dir)[0]);
    const saved = join(dir, "saved");
    switch (damage) {
      case "symlink":
        renameSync(path, saved);
        symlinkSync(saved, path);
        break;
      case "hardlink":
        linkSync(path, saved);
        break;
      case "directory":
        renameSync(path, saved);
        mkdirSync(path);
        break;
      case "public":
        chmodSync(path, 0o640);
        break;
      case "empty":
        writeFileSync(path, "");
        break;
      case "short":
        writeFileSync(path, first.slice(1));
        break;
      case "long":
        writeFileSync(path, first + "\n");
        break;
      case "invalid":
        writeFileSync(path, first.toUpperCase());
        break;
      case "non-ascii":
        writeFileSync(path, Buffer.alloc(64, 0xe1));
        break;
    }
    await expect(store.get(1)).rejects.toThrow();
    await expect(store.create(1, second)).rejects.toThrow();
    if (["symlink", "hardlink", "directory"].includes(damage))
      expect(readFileSync(saved, "utf8")).toBe(first);
  }
});

test("only finite indexes and canonical digests reach either destination", async () => {
  const dir = folder();
  let requests = 0;
  transport(async () => {
    requests++;
    return new Response();
  });
  const invalid = [
    "",
    first.slice(1),
    first.toUpperCase(),
    first + "\n",
    "../" + first,
    "z".repeat(64),
  ];
  for (const env of [railway, { FOLIOCASH_BACKUP_DIR: dir }]) {
    const store = attemptStore(env, deployment);
    for (const n of [-1, 501, 1.5, NaN, Infinity, "0" as unknown as number]) {
      await expect(store.create(n, first)).rejects.toThrow();
      await expect(store.get(n)).rejects.toThrow();
    }
    for (const value of invalid) {
      expect(() => attemptStore(env, value)).toThrow();
      await expect(store.create(0, value)).rejects.toThrow();
    }
  }
  expect(requests).toBe(0);
  expect(readdirSync(dir)).toEqual([]);
});

test("production uses the explicit Railway bucket and scope survives credential rotation", () => {
  const local = { FOLIOCASH_BACKUP_DIR: folder() };
  for (const env of [
    {},
    { NODE_ENV: "production", ...local },
    { ...railway, ...local },
    { ...railway, FOLIOCASH_BACKUP_S3_BUCKET: "../other" },
    { ...railway, FOLIOCASH_BACKUP_S3_ENDPOINT: "https://other.invalid" },
    { ...railway, FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "" },
  ])
    expect(() => attemptStore(env, deployment)).toThrow();
  const scope = attemptStore(railway, deployment).scope;
  expect(scope).toMatch(/^[0-9a-f]{64}$/);
  expect(
    attemptStore(
      { ...railway, FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "rotated" },
      deployment,
    ).scope,
  ).toBe(scope);
  expect(
    attemptStore(
      { ...railway, FOLIOCASH_BACKUP_S3_BUCKET: "other-bucket" },
      deployment,
    ).scope,
  ).not.toBe(scope);
  expect(attemptStore(railway, second).scope).not.toBe(scope);
});

test("synthetic S3 requests are presigned, conditional, private and scoped per deployment", async () => {
  const objects = new Map<string, string>();
  let puts = 0;
  transport(async (raw, init) => {
    const url = new URL(raw);
    expect(url.origin).toBe("https://isolated-test-bucket.t3.storageapi.dev");
    expect(url.pathname).toMatch(
      /^\/foliocash\/attempts\/v1\/[0-9a-f]{64}\/(0|500)$/,
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe("30");
    expect(url.searchParams.has("X-Amz-Signature")).toBe(true);
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(init.cache).toBe("no-store");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init.headers);
    if (init.method === "PUT") {
      puts++;
      expect(headers.get("if-none-match")).toBe("*");
      expect(headers.has("x-amz-acl")).toBe(false);
      const value = String(init.body);
      expect([first, second]).toContain(value);
      if (objects.has(url.pathname)) return new Response(null, { status: 412 });
      objects.set(url.pathname, value);
      return new Response(null, { status: 200 });
    }
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    const value = objects.get(url.pathname);
    return value ? new Response(value) : new Response(null, { status: 404 });
  });
  const store = attemptStore(railway, deployment);
  expect(await store.get(0)).toBeNull();
  expect(await store.create(0, first)).toBe(true);
  expect(await store.create(0, second)).toBe(false);
  expect(await attemptStore(railway, deployment).get(0)).toBe(first);
  expect(await attemptStore(railway, second).get(0)).toBeNull();
  expect(await store.create(500, second)).toBe(true);
  expect(await store.get(500)).toBe(second);
  expect(puts).toBe(3);
  expect(objects.size).toBe(2);
});

test("remote failures never turn into available slots or disclose presigned URLs", async () => {
  const store = attemptStore(railway, deployment);
  for (const status of [
    202, 206, 301, 302, 307, 308, 400, 403, 404, 409, 412, 429, 500, 503,
  ]) {
    transport(
      async () =>
        new Response(first, {
          status,
          headers: { location: "https://other.invalid" },
        }),
    );
    await expect(store.get(2)).rejects.toThrow();
    await expect(store.create(2, first)).rejects.toThrow();
  }
  for (const fn of [
    async () =>
      Object.defineProperty(new Response(first), "redirected", { value: true }),
    async (url: string) => {
      throw Error(url);
    },
    async (url: string) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(Error(url));
          },
        }),
      ),
  ]) {
    transport(fn);
    const message = await store.get(2).catch((e) => (e as Error).message);
    expect(message).toBe("Attempt storage request failed");
  }
  transport(async (url) => {
    throw Error(url);
  });
  expect(await store.create(2, first).catch((e) => (e as Error).message)).toBe(
    "Attempt storage request failed",
  );
});

test("a missing marker requires an empty 404 or a matching NoSuchKey error", async () => {
  const store = attemptStore(railway, deployment);
  mockList(async () => page([]));
  const key = listPrefix + "0";
  const bucket = railway.FOLIOCASH_BACKUP_S3_BUCKET;
  const missing = `<?xml version="1.0" encoding="UTF-8"?>
<Error>
  <Code>NoSuchKey</Code><Message>The specified key does not exist.</Message>
  <BucketName>${bucket}</BucketName><Key>${key}</Key>
  <Resource>/${bucket}/${key}</Resource><RequestId>fixture</RequestId>
</Error>`;
  for (const body of [
    null,
    "",
    "<Error><Code>NoSuchKey</Code></Error>",
    missing,
  ]) {
    transport(async () => new Response(body, { status: 404 }));
    expect(await store.get(0)).toBeNull();
    expect(await store.isEmpty()).toBeTrue();
  }
  for (const body of [
    "<html>Not Found</html>",
    "<Error><Code>NoSuchBucket</Code></Error>",
    "<Error><Code>AccessDenied</Code></Error>",
    "<Error><Code>NoSuchKey</Code><Code>NoSuchBucket</Code></Error>",
    "<Error><Code>NoSuchKey</Code>",
    "<html><Code>NoSuchKey</Code></html>",
    "<Error><Code>NoSuchKey</Code>AccessDenied</Error>",
    missing.replace(bucket, "other-bucket"),
    missing.replace(key, key + "1"),
    missing.replace("/" + bucket + "/", "/other/"),
    missing + " ".repeat(4096),
  ]) {
    transport(async () => new Response(body, { status: 404 }));
    await expect(store.get(0)).rejects.toThrow(
      "Attempt storage request failed",
    );
    await expect(store.isEmpty()).rejects.toThrow(
      "Attempt storage request failed",
    );
  }
  for (const [name, value] of [
    ["x-amz-error-code", "NoSuchBucket"],
    ["x-amz-delete-marker", "true"],
    ["content-length", "1"],
  ] as const) {
    transport(
      async () =>
        new Response(null, { status: 404, headers: { [name]: value } }),
    );
    await expect(store.isEmpty()).rejects.toThrow(
      "Attempt storage request failed",
    );
  }
});

test("marker PUT acknowledges only empty success or an unambiguous failed precondition", async () => {
  const store = attemptStore(railway, deployment);
  for (const status of [200, 201, 204]) {
    transport(async () => new Response(null, { status }));
    expect(await store.create(0, first)).toBeTrue();
  }
  const conflict =
    "<Error><Code>PreconditionFailed</Code><Condition>If-None-Match</Condition></Error>";
  for (const body of [null, "", conflict]) {
    transport(async () => new Response(body, { status: 412 }));
    expect(await store.create(0, first)).toBeFalse();
  }
  for (const status of [200, 201, 412]) {
    for (const body of [
      "<Error><Code>AccessDenied</Code></Error>",
      "<Error><Code>NoSuchKey</Code></Error>",
      "<html>Error</html>",
      " ",
    ]) {
      transport(async () => new Response(body, { status }));
      await expect(store.create(0, first)).rejects.toThrow(
        "Attempt storage request failed",
      );
    }
  }
  for (const r of [
    new Response(conflict),
    new Response(conflict.replace("If-None-Match", "If-Match"), {
      status: 412,
    }),
    new Response(null, { status: 204, headers: { "content-length": "23" } }),
    new Response(null, {
      status: 200,
      headers: { "x-amz-error-code": "AccessDenied" },
    }),
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(Buffer.from("unexpected"));
          c.close();
        },
      }),
      { status: 200, headers: { "content-length": "0" } },
    ),
  ]) {
    transport(async () => r);
    await expect(store.create(0, first)).rejects.toThrow(
      "Attempt storage request failed",
    );
  }
});

test("timeouts fail closed without retrying or exposing the signed URL", async () => {
  const store = attemptStore(railway, deployment);
  const deadlines: number[] = [];
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    deadlines.push(ms);
    const controller = new AbortController();
    queueMicrotask(() => controller.abort());
    return controller.signal;
  });
  let requests = 0;
  try {
    transport(
      (url, init) =>
        new Promise<Response>((_, reject) => {
          requests++;
          init.signal!.addEventListener("abort", () => reject(Error(url)), {
            once: true,
          });
        }),
    );
    await expect(store.get(0)).rejects.toThrow(
      "Attempt storage request failed",
    );
    await expect(store.create(0, first)).rejects.toThrow(
      "Attempt storage request failed",
    );
    expect(requests).toBe(2);
    expect(deadlines).toEqual([5_000, 5_000]);
  } finally {
    timeout.mockRestore();
  }
});

test("remote reads enforce exactly 64 lowercase ASCII hex bytes, even for chunked responses", async () => {
  const store = attemptStore(railway, deployment);
  for (const r of [
    new Response(null),
    new Response(first.slice(1)),
    new Response(first + "\n"),
    new Response(first.toUpperCase()),
    new Response(Buffer.alloc(64, 0xe1)),
    new Response(first, { headers: { "content-length": "640000000" } }),
    new Response(first + "a", { headers: { "content-length": "64" } }),
  ]) {
    transport(async () => r);
    await expect(store.get(3)).rejects.toThrow();
  }
  let cancelled = false;
  transport(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(Buffer.from(first));
            c.enqueue(Buffer.from("a"));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
  );
  await expect(store.get(3)).rejects.toThrow();
  expect(cancelled).toBe(true);
  transport(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(Buffer.from(first.slice(0, 2)));
            c.enqueue(Buffer.from(first.slice(2)));
            c.close();
          },
        }),
      ),
  );
  expect(await store.get(3)).toBe(first);
});
