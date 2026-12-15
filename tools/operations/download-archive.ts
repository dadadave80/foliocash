import { createHash } from "node:crypto";

// Only small handoffs and their synthetic rehearsals belong in memory.
export const MAX_HANDOFF_BYTES = 1_048_576;
const objectName =
  /^foliocash\/(?:handoffs|rehearsals)\/v1\/[0-9a-f]{64}\/([0-9a-f]{64})\.fcb$/;

/** Read the exact pinned ciphertext once. The caller still authenticates the
 * encrypted envelope and verifies its contents before using the journal. */
export async function downloadArchive(
  client: Bun.S3Client,
  name: string,
  sha256: string,
  expectedBytes?: number,
): Promise<Buffer> {
  try {
    if (
      typeof name !== "string" ||
      typeof sha256 !== "string" ||
      objectName.exec(name)?.[1] !== sha256 ||
      (expectedBytes !== undefined &&
        (!Number.isSafeInteger(expectedBytes) ||
          expectedBytes <= 44 ||
          expectedBytes > MAX_HANDOFF_BYTES))
    )
      throw Error("INVALID_ARCHIVE_KEY");
    const response = await fetch(
      client.presign(name, { method: "GET", expiresIn: 60 }),
      {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        cache: "no-store",
        credentials: "omit",
        decompress: false,
      },
    );
    try {
      const n = response.headers.get("content-length");
      const marker = response.headers.get("x-amz-delete-marker");
      if (
        response.redirected ||
        response.status !== 200 ||
        response.headers.has("x-amz-error-code") ||
        response.headers.has("content-range") ||
        response.headers.has("content-encoding") ||
        (marker !== null && marker !== "false") ||
        !n ||
        !/^[1-9]\d{0,6}$/.test(n) ||
        (expectedBytes !== undefined && n !== String(expectedBytes)) ||
        Number(n) <= 44 ||
        Number(n) > MAX_HANDOFF_BYTES ||
        !response.body
      )
        throw Error("INVALID_ARCHIVE_RESPONSE");

      const result = Buffer.alloc(Number(n));
      const stream = response.body.getReader();
      try {
        let used = 0;
        for (;;) {
          const { done, value } = await stream.read();
          if (done) break;
          if (used + value.length > result.length) throw Error("ARCHIVE_SIZE");
          result.set(value, used);
          used += value.length;
        }
        if (used !== result.length) throw Error("ARCHIVE_TRUNCATED");
      } finally {
        stream.releaseLock();
      }
      if (createHash("sha256").update(result).digest("hex") !== sha256)
        throw Error("ARCHIVE_DIGEST_MISMATCH");
      return result;
    } finally {
      void response.body?.cancel().catch(() => {});
    }
  } catch {
    // Provider and stream errors can include the presigned URL.
    throw Error("HANDOFF_DOWNLOAD_FAILED");
  }
}
