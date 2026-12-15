// Real Bun presigning with synthetic inputs. All requests go to an in-memory
// object store. No access to an operator bucket or a signing prefix.
import { expect, test } from "bun:test";
import { probeReplacement } from "../operations/probe-replacement";
const env = {
  FOLIOCASH_BACKUP_S3_ENDPOINT: "https://t3.storageapi.dev",
  FOLIOCASH_BACKUP_S3_BUCKET: "isolated-test-bucket",
  FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "synthetic-id",
  FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "synthetic-secret",
  FOLIOCASH_BACKUP_DIR: "/never-open",
  DATABASE_PATH: "/never-open",
  AWS_SESSION_TOKEN: "synthetic-session",
};
const digest =
  "66a66c4124cb07ce98dd37f8e82927b958a92544d835cd3d9ad107177368bb0b";
const args = ["--probe-private-replacement", "--target-sha256", digest];
type Step = (n: number, response: Response) => Response;

function fixture(step: Step = (_, r) => r) {
  let value: Uint8Array<ArrayBuffer> | undefined;
  let tag: string | undefined;
  const methods: string[] = [],
    names: string[] = [],
    writes: Uint8Array<ArrayBuffer>[] = [];
  function run(
    argv = args,
    settings: Record<string, string | undefined> = env,
  ) {
    return probeReplacement(argv, settings, async (url, init) => {
      const u = new URL(url);
      const headers = new Headers(init.headers);
      const match = headers.get("If-Match");
      const create = headers.get("If-None-Match");
      methods.push([init.method, create ?? match].filter(Boolean).join(" "));
      names.push(u.pathname);
      expect(u.origin).toBe("https://isolated-test-bucket.t3.storageapi.dev");
      expect(u.pathname).toMatch(
        /^\/foliocash\/maintenance\/etag-v1\/[a-f0-9]{64}$/,
      );
      expect(u.searchParams.get("X-Amz-Expires")).toBe("30");
      expect(u.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);
      expect(u.searchParams.has("X-Amz-Security-Token")).toBeFalse();
      expect(init.redirect).toBe("error");
      expect(init.cache).toBe("no-store");
      expect(init.decompress).toBeFalse();
      expect(init.credentials).toBe("omit");
      expect(init.signal?.aborted).toBeFalse();
      const reply = (response: Response) => step(methods.length, response);
      if (init.method === "PUT") {
        expect(init.body).toBeInstanceOf(Uint8Array);
        const data = Uint8Array.from(init.body as Uint8Array);
        expect(data.length).toBe(64);
        writes.push(data);
        expect(create === null).toBe(match !== null);
        if (value ? match !== tag : create !== "*")
          return reply(
            new Response("<Error><Code>PreconditionFailed</Code></Error>", {
              status: 412,
            }),
          );
        value = data;
        tag = '"revision-' + writes.length + '"';
        return reply(new Response(null, { status: 200 }));
      }
      expect(init.method).toBe("GET");
      expect(init.body).toBeUndefined();
      expect(match).toBeNull();
      expect(create).toBeNull();
      if (!value || !tag) throw Error("object missing");
      return reply(
        new Response(value, { headers: { "content-length": "64", etag: tag } }),
      );
    });
  }
  return { run, methods, names, writes, stored: () => value };
}

test("review and incorrect target, runtime, operation or environment make no requests", async () => {
  const f = fixture();
  expect(await f.run(["--", "--review"])).toEqual({
    status: "review",
    targetSha256: digest,
    requestsMade: 0,
    planned: {
      gets: 3,
      conditionalPuts: 3,
      deletes: 0,
      syntheticObjectsRetained: 1,
      bytesPerObject: 64,
    },
  });
  for (const flags of [
    [],
    ["--review", "--probe-private-replacement"],
    ["--probe-private-store", ...args.slice(1)],
    args.slice(0, 2),
    [...args, "existing-path"],
    [...args.slice(0, 2), "0".repeat(64)],
  ])
    await expect(f.run(flags)).rejects.toThrow();
  for (const patch of [
    { NODE_ENV: "production" },
    { GITHUB_ACTIONS: "true" },
    { RAILWAY_SERVICE_ID: "worker" },
    { FOLIOCASH_BACKUP_S3_BUCKET: "different-bucket" },
    { FOLIOCASH_BACKUP_S3_ENDPOINT: "https://t3.storageapi.dev/other" },
    { FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "" },
  ])
    await expect(f.run(args, { ...env, ...patch })).rejects.toThrow();
  expect(f.methods).toEqual([]);
});

test("one new object, one successful replacement and a stale write denied with the original ETag", async () => {
  const names: string[] = [];
  for (const argv of [args, ["--", ...args]]) {
    const f = fixture();
    const result = await f.run(argv);
    expect(result).toEqual({
      status: "verified",
      targetSha256: digest,
      gets: 3,
      conditionalPuts: 3,
      deletes: 0,
      syntheticObjectsRetained: 1,
      bytesPerObject: 64,
      matchingReplacement: "verified",
      staleReplacement: "rejected",
      finalReadback: true,
    });
    expect(f.methods).toEqual([
      "PUT *",
      "GET",
      'PUT "revision-1"',
      "GET",
      'PUT "revision-1"',
      "GET",
    ]);
    expect(new Set(f.names).size).toBe(1);
    names.push(f.names[0]);
    expect(
      new Set(f.writes.map((w) => Buffer.from(w).toString("hex"))).size,
    ).toBe(3);
    expect(f.stored()).toEqual(f.writes[1]);
    expect(JSON.stringify(result)).not.toMatch(
      /synthetic-id|storageapi|etag-v1|revision-|X-Amz-/,
    );
  }
  expect(names[0]).not.toBe(names[1]);
});

test("a lost response stops at the original request and exposes no URL or object name", async () => {
  for (let i = 1; i <= 6; i++) {
    const f = fixture((n, r) => {
      if (n === i) throw Error("secret failure https://storage.invalid/object");
      return r;
    });
    const result = await f.run().catch((error: Error) => error.message);
    expect(result).toMatch(/^REPLACEMENT_PROBE_BLOCKED_[A-Z_]+$/);
    expect(f.methods).toHaveLength(i);
  }
});

test("a changed readback, weak or reused ETag, ambiguous error and ignored precondition cannot pass", async () => {
  const bad: [number, (r: Response) => Response][] = [
    [1, () => new Response("<Error><Code>AccessDenied</Code></Error>")],
    [
      1,
      () =>
        new Response(null, { status: 200, headers: { "content-length": "1" } }),
    ],
    [1, () => new Response(null, { status: 412 })],
    [
      2,
      (r) => {
        r.headers.set("etag", 'W/"weak"');
        return r;
      },
    ],
    [
      2,
      (r) => {
        r.headers.set("etag", '"a", "b"');
        return r;
      },
    ],
    [
      2,
      (r) => {
        r.headers.delete("etag");
        return r;
      },
    ],
    [
      2,
      (r) => {
        r.headers.set("content-range", "bytes 0-63/80");
        return r;
      },
    ],
    [2, (r) => new Response(new Uint8Array(65), { headers: r.headers })],
    [3, () => new Response(null, { status: 412 })],
    [
      4,
      (r) => {
        r.headers.set("etag", '"revision-1"');
        return r;
      },
    ],
    [4, (r) => new Response(new Uint8Array(64), { headers: r.headers })],
    [5, () => new Response(null, { status: 200 })],
    [5, () => new Response(null, { status: 409 })],
    [
      5,
      () =>
        new Response(
          "<Error><Code>PreconditionFailed</Code><Condition>If-None-Match</Condition></Error>",
          { status: 412 },
        ),
    ],
    [
      5,
      () =>
        new Response("<Error><Code>AccessDenied</Code></Error>", {
          status: 412,
        }),
    ],
    [
      5,
      (r) => {
        r.headers.set("x-amz-error-code", "SlowDown");
        return r;
      },
    ],
    [
      5,
      () =>
        new Response(
          "<Error><Code>PreconditionFailed</Code><Key>other</Key></Error>",
          { status: 412 },
        ),
    ],
    [6, (r) => new Response(new Uint8Array(64), { headers: r.headers })],
    [
      6,
      (r) => {
        r.headers.set("etag", '"unexpected"');
        return r;
      },
    ],
  ];
  for (const [i, change] of bad) {
    const f = fixture((n, r) => (n === i ? change(r) : r));
    await expect(f.run()).rejects.toThrow(/^REPLACEMENT_PROBE_BLOCKED_/);
    expect(f.methods).toHaveLength(i);
  }
});
