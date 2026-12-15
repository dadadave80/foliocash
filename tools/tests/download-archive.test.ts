import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  MAX_HANDOFF_BYTES,
  downloadArchive,
} from "../operations/download-archive";

const originalFetch = globalThis.fetch;
const signedUrl = "https://offline.invalid/object?signature=redaction-fixture";
const scope = "a1".repeat(32);
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const sample = Buffer.alloc(73, 0xe7);
const sha = digest(sample);
const key = (pin = sha, folder = "handoffs") =>
  "foliocash/" + folder + "/v1/" + scope + "/" + pin + ".fcb";

const presigns: { name: string; options: unknown }[] = [];
const requests: { url: string; init: RequestInit }[] = [];
const client = {
  presign(name: string, options: unknown) {
    presigns.push({ name, options });
    return signedUrl;
  },
} as unknown as Bun.S3Client;
let respond: () => Response;

beforeEach(() => {
  presigns.length = requests.length = 0;
  respond = () => {
    throw Error("Offline fixture, refused " + signedUrl);
  };
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return respond();
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stream(chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}
function reply(
  chunks = [sample],
  length = String(sample.length),
  headers: Record<string, string> = {},
) {
  return new Response(stream(chunks), {
    headers: { "content-length": length, ...headers },
  });
}
async function refused(name = key(), pin = sha, source = client) {
  const result = await downloadArchive(source, name, pin).catch(
    (error: unknown) => error,
  );
  expect(result).toBeInstanceOf(Error);
  const error = result as Error;
  expect(error.message).toBe("HANDOFF_DOWNLOAD_FAILED");
  expect(error.cause).toBeUndefined();
  expect(error.stack).not.toContain("redaction-fixture");
}

test("both approved namespaces return the exact ciphertext at the size boundaries with one bounded GET each", async () => {
  expect(MAX_HANDOFF_BYTES).toBe(1_048_576);
  for (const [folder, size] of [
    ["handoffs", 45],
    ["rehearsals", MAX_HANDOFF_BYTES],
  ] as const) {
    const data = Buffer.alloc(size, 0xbc);
    const pin = digest(data);
    const name = key(pin, folder);
    respond = () =>
      reply([data.subarray(0, 32), data.subarray(32)], String(size));
    const bytes = await downloadArchive(client, name, pin);
    expect(Buffer.isBuffer(bytes)).toBeTrue();
    expect(bytes.equals(data)).toBeTrue();
    expect(presigns.at(-1)).toEqual({
      name,
      options: { method: "GET", expiresIn: 60 },
    });
    const { url, init } = requests.at(-1)!;
    expect(url).toBe(signedUrl);
    expect(init).toMatchObject({
      method: "GET",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      decompress: false,
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.body).toBeUndefined();
  }
  expect(presigns).toHaveLength(2);
  expect(requests).toHaveLength(2);
});

test("malformed paths, unrelated storage and mismatched pins fail before signing or fetching", async () => {
  const name = key();
  for (const bad of [
    "",
    "/" + name,
    name + "\n",
    name + "?version=1",
    name + "/extra",
    name.replace("v1", "v2"),
    name.replace("handoffs", "attempts"),
    name.replace("handoffs", "rehearsals/.."),
    name.replace("/v1/", "/v1//"),
    name.replace(scope, scope.slice(1)),
    name.replace(scope, scope + "0"),
    name.replace(scope, scope.toUpperCase()),
    name.replace(scope, "g".repeat(64)),
    name.replace(".fcb", "xfcb"),
    key(sha, "rehearsals%2F.."),
    key("0".repeat(64)),
  ])
    await refused(bad);
  for (const pin of [
    sha.toUpperCase(),
    sha.slice(1),
    sha + "0",
    "g".repeat(64),
    sha + "\n",
  ])
    await refused(key(pin), pin);
  await refused(name, sha.toUpperCase());
  expect(presigns).toHaveLength(0);
  expect(requests).toHaveLength(0);
});

test("unsuccessful, redirected, partial, encoded and deleted objects cannot pass", async () => {
  for (const header of [
    "x-amz-error-code",
    "content-range",
    "content-encoding",
    "x-amz-delete-marker",
  ]) {
    respond = () =>
      reply([sample], String(sample.length), { [header]: "true" });
    await refused();
  }
  for (const status of [201, 206, 302, 403, 404, 500]) {
    respond = () =>
      new Response(sample, {
        status,
        headers: { "content-length": String(sample.length) },
      });
    await refused();
  }
  respond = () => Object.defineProperty(reply(), "redirected", { value: true });
  await refused();
  respond = () => new Response(null, { headers: { "content-length": "73" } });
  await refused();
});

test("invalid lengths are rejected and unread bodies cancelled before the first pull", async () => {
  for (const n of [
    null,
    "",
    "0",
    "44",
    "-1",
    "+73",
    "073",
    "73.0",
    "7.3e1",
    "73, 73",
    String(MAX_HANDOFF_BYTES + 1),
    "999999999999999999999999",
  ]) {
    let pulls = 0,
      cancelled = false;
    respond = () =>
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              pulls++;
              controller.close();
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: n === null ? {} : { "content-length": n } },
      );
    await refused();
    expect(pulls).toBe(0);
    expect(cancelled).toBeTrue();
  }
});

test("short, oversized and corrupted bodies are rejected even at a valid declared length", async () => {
  for (const parts of [
    [],
    [sample.subarray(0, -1)],
    [sample, Buffer.from([1])],
    [Buffer.alloc(MAX_HANDOFF_BYTES + 1)],
    [Buffer.alloc(sample.length, 0xaa)],
  ]) {
    respond = () => reply(parts);
    await refused();
  }
  expect(requests).toHaveLength(5);
});

test("signing, transport and stream errors are sanitized and never retried", async () => {
  const broken = {
    presign() {
      throw Error("Unable to sign " + signedUrl);
    },
  } as unknown as Bun.S3Client;
  await refused(key(), sha, broken);
  expect(requests).toHaveLength(0);
  await refused();
  expect(requests).toHaveLength(1);
  respond = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(Error("Lost connection to " + signedUrl));
        },
      }),
      { headers: { "content-length": "73" } },
    );
  await refused();
  expect(requests).toHaveLength(2);
});
