/** Workstation-only check of the ETag semantics used by pre-deployment
 * exports. The caller cannot select an existing object, path or payload. */
import { randomBytes } from "node:crypto";
import {
  boundedBody,
  verifyStorageError,
} from "../../apps/worker/src/attempt-store";
import { backupDestination } from "../backup-db";
import { storageProbeTarget } from "./probe-storage";

type Send = (
  url: string,
  options: RequestInit & { decompress: false },
) => Promise<Response>;
const planned = {
  gets: 3,
  conditionalPuts: 3,
  deletes: 0,
  syntheticObjectsRetained: 1,
  bytesPerObject: 64,
} as const;

export async function probeReplacement(
  argv: string[],
  env: Record<string, string | undefined>,
  send: Send = fetch,
) {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const review = args.length === 1 && args[0] === "--review";
  if (
    !review &&
    !(
      args.length === 3 &&
      args[0] === "--probe-private-replacement" &&
      args[1] === "--target-sha256" &&
      /^[a-f0-9]{64}$/.test(args[2])
    )
  )
    throw Error("INVALID_ARGUMENTS");
  const { bucket, settings, targetSha256 } = storageProbeTarget(env);
  if (review)
    return {
      status: "review" as const,
      targetSha256,
      requestsMade: 0,
      planned,
    };
  if (args[2] !== targetSha256) throw Error("TARGET_DIGEST_MISMATCH");

  let stage = "PREPARE";
  try {
    const { client, offVolume, target } = backupDestination(settings);
    if (!client || !offVolume || target !== bucket) throw Error();
    const sign = client.presign.bind(client);
    const name =
      "foliocash/maintenance/etag-v1/" + randomBytes(32).toString("hex");
    const [first, second, stale] = [
      randomBytes(64),
      randomBytes(64),
      randomBytes(64),
    ];
    if (first.equals(second) || first.equals(stale) || second.equals(stale))
      throw Error();

    async function request(
      expected: Buffer,
      put?: { tag?: string; stale?: boolean },
    ) {
      const method = put ? "PUT" : "GET";
      const url = sign(name, { method, expiresIn: 30 });
      const parsed = new URL(url);
      if (
        parsed.origin !== "https://" + bucket + ".t3.storageapi.dev" ||
        parsed.username ||
        parsed.password ||
        parsed.hash ||
        parsed.pathname !== "/" + name
      )
        throw Error();
      const headers = new Headers();
      if (put) {
        if (put.tag) headers.set("If-Match", put.tag);
        else headers.set("If-None-Match", "*");
      }
      const response = await send(url, {
        method,
        headers,
        ...(put ? { body: new Uint8Array(expected) } : {}),
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        decompress: false,
        signal: AbortSignal.timeout(10_000),
      });
      try {
        const deleted = response.headers.get("x-amz-delete-marker");
        if (
          response.redirected ||
          (response.url && response.url !== url) ||
          (deleted !== null && deleted !== "false") ||
          response.headers.has("content-range") ||
          response.headers.has("content-encoding")
        )
          throw Error();
        if (put?.stale) {
          if (response.status !== 412) throw Error();
          await verifyStorageError(response, "If-Match", bucket, name);
          return;
        }
        if (response.headers.has("x-amz-error-code")) throw Error();
        if (put) {
          if (![200, 201, 204].includes(response.status)) throw Error();
          await boundedBody(response, 0);
          return;
        }
        const tag = response.headers.get("etag");
        if (
          response.status !== 200 ||
          !tag ||
          !/^"[!#-~]{1,512}"$/.test(tag) ||
          response.headers.get("content-length") !== "64" ||
          !(await boundedBody(response, 64)).equals(expected)
        )
          throw Error();
        return tag;
      } finally {
        void response.body?.cancel().catch(() => {});
      }
    }

    stage = "CREATE";
    await request(first, {});
    stage = "READ_FIRST";
    const original = await request(first);
    if (!original) throw Error();
    stage = "REPLACE";
    await request(second, { tag: original });
    stage = "READ_SECOND";
    const current = await request(second);
    if (!current || current === original) throw Error();
    stage = "REJECT_STALE";
    await request(stale, { tag: original, stale: true });
    stage = "READ_FINAL";
    if ((await request(second)) !== current) throw Error();
    return {
      status: "verified" as const,
      targetSha256,
      ...planned,
      matchingReplacement: "verified" as const,
      staleReplacement: "rejected" as const,
      finalReadback: true as const,
    };
  } catch {
    // Never expose a presigned URL or retry a write after an unknown outcome.
    throw Error("REPLACEMENT_PROBE_BLOCKED_" + stage);
  }
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(
        await probeReplacement(process.argv.slice(2), process.env),
      ),
    );
  } catch (error) {
    const reason =
      error instanceof Error &&
      /^(?:INVALID_ARGUMENTS|LOCAL_OPERATOR_REQUIRED|RAILWAY_BUCKET_SETTINGS_REQUIRED|TARGET_DIGEST_MISMATCH|REPLACEMENT_PROBE_BLOCKED_[A-Z_]+)$/.test(
        error.message,
      )
        ? error.message
        : "REPLACEMENT_PROBE_UNVERIFIED";
    console.error(JSON.stringify({ status: "blocked", reason }));
    process.exitCode = 1;
  }
}
