import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { installationTarget } from "../operations/volume-target";
import { readSample } from "../operations/read-sample";
import {
  sampleReadPayload,
  verifySampleHistory,
} from "../operations/stage-sample-read";
import { rehearsalPayload } from "../operations/stage-rehearsal";

const sha = (b: Buffer | string) =>
  createHash("sha256").update(b).digest("hex");
const mount = "42 32 8:0 / /data rw,nosuid,nodev - ext4 /dev/sda1 rw,relatime";
const env = {
  NODE_ENV: "production",
  RAILWAY_SERVICE_NAME: "worker",
  RAILWAY_ENVIRONMENT: "production",
  RAILWAY_ENVIRONMENT_NAME: "production",
  RAILWAY_SERVICE_ID: randomUUID(),
  RAILWAY_PROJECT_ID: randomUUID(),
  RAILWAY_ENVIRONMENT_ID: randomUUID(),
  RAILWAY_VOLUME_NAME: "worker-data",
  RAILWAY_VOLUME_ID: randomUUID(),
  RAILWAY_VOLUME_MOUNT_PATH: "/data",
  RAILWAY_DEPLOYMENT_ID: randomUUID(),
  RAILWAY_BETA_ENABLE_RUNTIME_V2: "1",
  RAILWAY_GIT_REPO_OWNER: "",
  SOLANA_RPC_URL: "unread",
  SOLANA_WS_URL: "unread",
  COINGECKO_PRO_API_KEY: "unread",
  FOLIOCASH_BACKUP_S3_ENDPOINT: "https://t3.storageapi.dev",
  FOLIOCASH_BACKUP_S3_BUCKET: "synthetic-private",
  FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "sample-access",
  FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "sample-secret",
};
const target = installationTarget(
  env.RAILWAY_PROJECT_ID,
  env.RAILWAY_ENVIRONMENT_ID,
  env.RAILWAY_SERVICE_ID,
  env.RAILWAY_VOLUME_NAME,
  env.RAILWAY_VOLUME_ID,
);
const bucket = sha(
  JSON.stringify([
    "FolioCash:storage-target:v1",
    env.FOLIOCASH_BACKUP_S3_ENDPOINT,
    env.FOLIOCASH_BACKUP_S3_BUCKET,
  ]),
);
const run = sha("isolated-run");
const blob = Buffer.alloc(127020, 91);
blob.write("FOLIOCB1");
const archive = sha(blob);
const args = [target, bucket, run, archive, String(blob.length)];
const original = globalThis.fetch;
const calls: { url: string; init: RequestInit & { decompress?: boolean } }[] =
  [];
let respond: (url: string) => Response;
beforeEach(() => {
  calls.length = 0;
  respond = () =>
    new Response(new Uint8Array(blob), {
      headers: { "content-length": String(blob.length) },
    });
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond(url);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original;
});

test("both earlier contexts and matching successful receipts bind the private run before staging", async () => {
  const receiptSha256 = sha("private-receipt");
  const save = await rehearsalPayload(["save", target, bucket, run]);
  const verify = await rehearsalPayload([
    "verify",
    target,
    bucket,
    run,
    receiptSha256,
  ]);
  const common = {
    providerIdMatched: true,
    dockerfileBuilt: true,
    providerStatus: "SUCCESS",
    stopped: true,
    instance: "EXITED",
  };
  const receipt = {
    installationTargetSha256: target,
    bucketTargetSha256: bucket,
    archiveSha256: archive,
    bytes: blob.length,
    receiptSha256,
  };
  const history = {
    status: "verified",
    sameRun: true,
    differentDeploymentIds: true,
    migrationSha256: sha(save.payload.get("001_initial.sql")!),
    rehearsalJsSha256: sha(save.payload.get("rehearsal.mjs")!),
    attempts: [
      {
        ...common,
        operation: "save",
        contextSha256: save.receipt.contextSha256,
        receipt: { ...receipt, status: "sample_saved" },
      },
      {
        ...common,
        operation: "verify",
        contextSha256: verify.receipt.contextSha256,
        expectedReceipt: receiptSha256,
        receipt: {
          ...receipt,
          status: "sample_restored",
          held: true,
          empty: true,
        },
      },
    ] satisfies [unknown, unknown],
  };
  expect(() => verifySampleHistory(args, history)).not.toThrow();
  for (let i = 0; i < args.length; i++) {
    expect(() =>
      verifySampleHistory(
        args.with(i, i === 4 ? "1068" : sha("different")),
        history,
      ),
    ).toThrow();
  }
  for (const change of [
    (h: typeof history) => {
      h.sameRun = false;
    },
    (h: typeof history) => {
      h.differentDeploymentIds = false;
    },
    (h: typeof history) => {
      h.rehearsalJsSha256 = sha("other");
    },
    (h: typeof history) => {
      h.migrationSha256 = sha("other");
    },
    (h: typeof history) => {
      h.attempts.reverse();
    },
    (h: typeof history) => {
      h.attempts[1].expectedReceipt = sha("other");
    },
    (h: typeof history) => {
      h.attempts[1].receipt.held = false;
    },
    (h: typeof history) => {
      h.attempts[1].receipt.empty = false;
    },
    ...[0, 1].flatMap((i) => [
      (h: typeof history) => {
        h.attempts[i].contextSha256 = sha("other");
      },
      (h: typeof history) => {
        h.attempts[i].stopped = false;
      },
      (h: typeof history) => {
        h.attempts[i].receipt.archiveSha256 = sha("other");
      },
      (h: typeof history) => {
        h.attempts[i].receipt.receiptSha256 = sha("other");
      },
      (h: typeof history) => {
        h.attempts[i].receipt.bytes += 512;
      },
    ]),
  ]) {
    const altered = structuredClone(history);
    change(altered);
    expect(() => verifySampleHistory(args, altered)).toThrow();
  }
  expect(calls).toHaveLength(0);
});

test("the isolated stage binds five pins, has no operator inputs and cannot write a backup", () => {
  const { payload, receipt } = sampleReadPayload(args);
  expect([...payload.keys()]).toEqual([
    "Dockerfile",
    "download-archive.ts",
    "read-sample.ts",
    "volume-environment.ts",
    "volume-target.ts",
  ]);
  expect(receipt.deploymentAuthorized).toBeFalse();
  expect(receipt.contextSha256).toBe(
    sha(JSON.stringify([...payload].map(([k, b]) => [k, sha(b)]))),
  );
  expect(receipt.bytes).toBe(Buffer.concat([...payload.values()]).length);
  expect(payload.get("Dockerfile")!.toString()).toContain(
    "USER bun\nENTRYPOINT " +
      JSON.stringify(["bun", "--no-env-file", "/app/read-sample.ts", ...args]),
  );
  const sources = Buffer.concat([...payload.values()]).toString();
  expect(sources.replace(/^\s*\/\/.*$/gm, "")).not.toMatch(
    /sample-access|synthetic-private|sample-secret|Bun\.serve|sendTransaction|signTransaction|\.env\.local|writeFile|unlinkSync|\/data\/worker|\b(PUT|POST|DELETE|PATCH)\b/,
  );
  expect(JSON.stringify(receipt)).not.toContain(run);
  expect(calls).toHaveLength(0);
});

test("one authenticated GET matches the encrypted sample without reading any provider value", async () => {
  const settings: Record<string, string> = { ...env };
  for (const name of [
    "SOLANA_RPC_URL",
    "SOLANA_WS_URL",
    "COINGECKO_PRO_API_KEY",
  ]) {
    Object.defineProperty(settings, name, {
      get() {
        throw Error("provider accessed");
      },
      configurable: true,
      enumerable: true,
    });
  }
  const respondWithSample = respond;
  let remaining: string[] = [];
  respond = (url) => {
    remaining = Object.keys(settings);
    return respondWithSample(url);
  };
  const result = await readSample(args, settings, mount, 1000);
  expect(result).toEqual({
    status: "sample_read",
    installationTargetSha256: target,
    bucketTargetSha256: bucket,
    archiveSha256: archive,
    bytes: blob.length,
    gets: 1,
  });
  expect(remaining).not.toHaveLength(0);
  expect(
    remaining.filter((k) =>
      /^(SOLANA_|COINGECKO_|FOLIOCASH_|RAILWAY_GIT_)/.test(k),
    ),
  ).toEqual([]);
  expect(calls).toHaveLength(1);
  const [{ url, init }] = calls;
  const destination = new URL(url);
  expect(destination.origin).toBe(
    "https://synthetic-private.t3.storageapi.dev",
  );
  expect(destination.pathname).toBe(
    "/foliocash/rehearsals/v1/" + run + "/" + archive + ".fcb",
  );
  expect(destination.searchParams.get("X-Amz-Credential")).toStartWith(
    "sample-access/",
  );
  expect(destination.searchParams.get("X-Amz-Signature")).toMatch(
    /^[0-9a-f]{64}$/,
  );
  expect(destination.searchParams.get("X-Amz-Expires")).toBe("60");
  expect(init).toMatchObject({
    method: "GET",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    decompress: false,
  });
  expect(init.body).toBeUndefined();
  expect(init.signal).toBeInstanceOf(AbortSignal);
});

test("invalid input cannot select another key or namespace, stage a job or send a request", async () => {
  for (const bad of [
    args.slice(1),
    [...args, "extra"],
    ...[0, 1, 2, 3].flatMap((i) =>
      [
        "0".repeat(64),
        "x",
        args[(i + 1) % 4],
        args[i] + "\n",
        "../handoffs",
      ].map((v) => args.with(i, v)),
    ),
    ...[
      "0",
      "44",
      "45",
      "01068",
      "127020.0",
      "1048620",
      "-1",
      "1e4",
      "127020\n",
    ].map((v) => args.with(4, v)),
  ]) {
    expect(() => sampleReadPayload(bad)).toThrow();
    expect(await readSample(bad, { ...env }, mount, 1000)).toEqual({
      status: "sample_unconfirmed",
      stage: "input",
    });
  }
  expect(calls).toHaveLength(0);
});

test("stop before the first request on an unknown setting, bad seal, mount or identity", async () => {
  for (const override of [
    ...Object.keys(env)
      .filter(
        (k) =>
          k !== "RAILWAY_GIT_REPO_OWNER" &&
          k !== "RAILWAY_BETA_ENABLE_RUNTIME_V2",
      )
      .map((k) => ({ [k]: undefined })),
    { RAILWAY_GIT_REPO_OWNER: " " },
    { RAILWAY_GIT_REPO_NAME: "" },
    { RAILWAY_PUBLIC_DOMAIN: "" },
    { RAILWAY_SERVICE_NAME: "web" },
    { RAILWAY_VOLUME_ID: randomUUID() },
    { RAILWAY_BETA_ENABLE_RUNTIME_V2: "0" },
    { RAILWAY_ENVIRONMENT: "preview", RAILWAY_ENVIRONMENT_NAME: "preview" },
    { PLANNER_KEYPAIR_PATH: "sample" },
    { HTTP_PROXY: "https://offline.invalid" },
    { FOLIOCASH_BACKUP_S3_ENDPOINT: "https://t3.storageapi.dev.invalid" },
    { FOLIOCASH_BACKUP_S3_BUCKET: "another-bucket" },
    { FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "${{bucket.SECRET}}" },
    { FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: " " },
  ]) {
    const settings = Object.fromEntries(
      Object.entries({ ...env, ...override }).filter(
        ([, v]) => v !== undefined,
      ),
    );
    expect((await readSample(args, settings, mount, 1000)).status).toBe(
      "sample_unconfirmed",
    );
  }
  for (const pins of [
    args.with(0, sha("new-install")),
    args.with(1, sha("wrong-bucket")),
  ])
    expect((await readSample(pins, { ...env }, mount, 1000)).status).toBe(
      "sample_unconfirmed",
    );
  for (const uid of [0, -1, undefined])
    expect((await readSample(args, { ...env }, mount, uid)).status).toBe(
      "sample_unconfirmed",
    );
  expect(
    (await readSample(args, { ...env }, mount.replace("ext4", "overlay"), 1000))
      .status,
  ).toBe("sample_unconfirmed");
  expect(calls).toHaveLength(0);
});

test("incomplete provider fields are cleared, and sticky environment fields prevent all requests", async () => {
  const partial: Record<string, string> = { ...env };
  delete partial.SOLANA_WS_URL;
  expect(await readSample(args, partial, mount, 1000)).toEqual({
    status: "sample_unconfirmed",
    stage: "settings",
  });
  expect(Object.hasOwn(partial, "SOLANA_RPC_URL")).toBeFalse();
  expect(Object.hasOwn(partial, "COINGECKO_PRO_API_KEY")).toBeFalse();
  for (const key of [
    "SOLANA_WS_URL",
    "FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY",
    "RAILWAY_GIT_REPO_OWNER",
  ]) {
    const sticky = new Proxy(
      { ...env },
      {
        deleteProperty(obj, k) {
          return k === key || Reflect.deleteProperty(obj, k);
        },
      },
    );
    expect(await readSample(args, sticky, mount, 1000)).toEqual({
      status: "sample_unconfirmed",
      stage: "settings",
    });
  }
  expect(calls).toHaveLength(0);
});

test("matching digest cannot override the length or envelope prefix", async () => {
  const other = Buffer.alloc(blob.length);
  respond = () =>
    new Response(new Uint8Array(other), {
      headers: { "content-length": args[4] },
    });
  expect(
    await readSample(args.with(3, sha(other)), { ...env }, mount, 1000),
  ).toEqual({ status: "sample_unconfirmed", stage: "read" });
  let pulls = 0,
    cancelled = false;
  respond = () =>
    new Response(
      new ReadableStream(
        {
          pull(controller) {
            pulls++;
            controller.enqueue(new Uint8Array(blob));
            controller.close();
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { "content-length": args[4] } },
    );
  expect(
    await readSample(args.with(4, "1068"), { ...env }, mount, 1000),
  ).toEqual({ status: "sample_unconfirmed", stage: "read" });
  expect(pulls).toBe(0);
  expect(cancelled).toBeTrue();
  expect(calls).toHaveLength(2);
});

test("one failed GET never retries, echoes credentials, or reports altered or partial bytes as verified", async () => {
  for (const bad of [
    (url: string) => {
      throw new Error("secret " + url);
    },
    () => new Response(null, { status: 403 }),
    () => new Response(null, { status: 404 }),
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://offline.invalid" },
      }),
    () =>
      new Response(new Uint8Array(blob), {
        status: 206,
        headers: { "content-length": args[4] },
      }),
    () =>
      new Response(new Uint8Array(blob.length), {
        headers: { "content-length": args[4] },
      }),
    () =>
      new Response(new Uint8Array(blob.length - 1), {
        headers: { "content-length": args[4] },
      }),
    () =>
      new Response(new Uint8Array(blob), {
        headers: { "content-length": args[4], "x-amz-delete-marker": "true" },
      }),
  ]) {
    calls.length = 0;
    respond = bad;
    expect(await readSample(args, { ...env }, mount, 1000)).toEqual({
      status: "sample_unconfirmed",
      stage: "read",
    });
    expect(calls).toHaveLength(1);
  }
});
