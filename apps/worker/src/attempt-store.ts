import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { MAX_EXECUTION_ATTEMPTS } from "@foliocash/contracts";
import { backupDestination } from "../../../tools/backup-db";
import {
  privateDirectory,
  syncFile,
  writablePrivateDirectory,
} from "../../../tools/operations/backup";

/** An occupied slot is never replaced or rotated. The caller verifies readback. */
export interface AttemptStore {
  scope: string;
  highest(): Promise<number>;
  get(index: number): Promise<string | null>;
  create(index: number, value: string): Promise<boolean>;
}

/** Handoff can inspect an uninitialized destination. Startup still requires a sentinel. */
export type InspectableAttemptStore = AttemptStore & {
  offVolume: boolean;
  isEmpty(): Promise<boolean>;
  checkLocalWriteAccess?(): void;
};

// The sentinel at zero is in addition to all authorized signing attempts.
const capacity = Number(MAX_EXECUTION_ATTEMPTS) + 1;

function highestIndex(prefix: string, names: string[]) {
  if (!names.length || names.length > capacity)
    throw Error("Invalid attempt history length");
  // Storage order can be lexical. Require each distinct, canonical name
  // from zero through count - 1, leaving no room for duplicates or extras.
  const entries = new Set(names);
  for (let i = 0; i < names.length; i++) {
    if (!entries.has(prefix + i)) throw Error("Incomplete attempt history");
  }
  return names.length - 1;
}

function digest(value: string) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value))
    throw Error("Invalid attempt digest");
  return value;
}

function slot(index: number) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= capacity)
    throw Error("Invalid attempt index");
  return String(index);
}

function privateFile(fd: number) {
  const stat = fstatSync(fd);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  )
    throw Error("Unsafe attempt marker");
  return stat;
}

function local(
  dir: string,
  deployment: string,
  scope: string,
): InspectableAttemptStore {
  const original = lstatSync(dir);
  const prefix = "attempt-v1-" + deployment + "-";
  function checkDirectory(forWrite = false) {
    const current = lstatSync(
      forWrite ? writablePrivateDirectory(dir) : privateDirectory(dir),
    );
    if (current.dev !== original.dev || current.ino !== original.ino)
      throw Error("Attempt directory changed");
  }
  function path(index: number) {
    checkDirectory();
    return join(dir, prefix + slot(index));
  }
  function read(file: string) {
    // A link, FIFO, device or malformed file is never an empty slot.
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) throw Error("Unsafe attempt marker");
    const fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const opened = privateFile(fd);
      if (
        opened.dev !== stat.dev ||
        opened.ino !== stat.ino ||
        opened.size !== 64
      )
        throw Error("Invalid attempt marker");
      const bytes = Buffer.alloc(65);
      if (readSync(fd, bytes, 0, bytes.length, 0) !== 64)
        throw Error("Invalid attempt length");
      return digest(bytes.toString("utf8", 0, 64));
    } finally {
      closeSync(fd);
    }
  }
  function inspect() {
    checkDirectory();
    const names = readdirSync(dir).filter((n) => n.startsWith(prefix));
    const high = names.length === 0 ? null : highestIndex(prefix, names);
    for (const name of names) {
      if (read(join(dir, name)) === null) throw Error("Missing attempt marker");
    }
    checkDirectory();
    return high;
  }
  return {
    scope,
    offVolume: false,
    checkLocalWriteAccess: () => checkDirectory(true),
    async isEmpty() {
      const empty = inspect() === null && read(path(0)) === null;
      checkDirectory();
      return empty;
    },
    async highest() {
      const high = inspect();
      if (high === null) throw Error("Invalid attempt history length");
      return high;
    },
    async get(index) {
      return read(path(index));
    },
    async create(index, value) {
      const file = path(index);
      digest(value);
      let fd: number;
      try {
        fd = openSync(
          file,
          constants.O_CREAT |
            constants.O_EXCL |
            constants.O_NOFOLLOW |
            constants.O_WRONLY,
          0o600,
        );
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === "EEXIST" &&
          read(file) !== null
        )
          return false;
        throw error;
      }
      try {
        privateFile(fd);
        writeFileSync(fd, value);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      // If creation was interrupted, keep any incomplete file as a hard stop.
      syncFile(dir);
      return true;
    },
  };
}

export async function boundedBody(response: Response, limit: number) {
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d{1,4}$/.test(length) || Number(length) > limit))
    throw Error("Invalid attempt length");
  const bytes = Buffer.alloc(limit);
  const reader = response.body?.getReader();
  try {
    let used = 0;
    while (reader) {
      const part = await reader.read();
      if (part.done) break;
      if (used + part.value.length > bytes.length)
        throw Error("Oversized attempt response");
      bytes.set(part.value, used);
      used += part.value.length;
    }
    if (length !== null && length !== String(used))
      throw Error("Truncated attempt response");
    return bytes.subarray(0, used);
  } finally {
    reader?.releaseLock();
  }
}

// S3 may return an empty response or a structured error. A proxy error,
// missing bucket or conflicting object identity cannot establish slot state.
export async function verifyStorageError(
  response: Response,
  condition: "NoSuchKey" | "If-None-Match" | "If-Match",
  bucket: string,
  key: string,
) {
  const expected = condition === "NoSuchKey" ? condition : "PreconditionFailed";
  const code = response.headers.get("x-amz-error-code");
  if (code !== null && code !== expected)
    throw Error("Unexpected storage error");
  const body = await boundedBody(response, 4096);
  if (!body.length) return;
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(body);
  if (xml.includes("<!DOCTYPE")) throw Error("Unexpected storage document");
  const error = Bun.XML.parse(xml).Error;
  if (
    typeof error !== "object" ||
    error.Code !== expected ||
    (error.Condition !== undefined &&
      (condition === "NoSuchKey" ||
        typeof error.Condition !== "string" ||
        error.Condition.toLowerCase() !== condition.toLowerCase())) ||
    error["#text"] !== undefined ||
    Object.values(error).some((v) => typeof v !== "string") ||
    (error.Key !== undefined && error.Key !== key) ||
    (error.BucketName !== undefined && error.BucketName !== bucket) ||
    (error.Resource !== undefined &&
      error.Resource !== "/" + key &&
      error.Resource !== "/" + bucket + "/" + key)
  )
    throw Error("Unexpected storage error");
}

function remote(
  client: Bun.S3Client,
  bucket: string,
  deployment: string,
  scope: string,
): InspectableAttemptStore {
  const prefix = "foliocash/attempts/v1/" + deployment + "/";
  async function request<T>(
    index: number,
    operation: { method: "GET" } | { method: "PUT"; value: string },
    inspect: (response: Response, key: string) => Promise<T> | T,
  ): Promise<T> {
    const key = prefix + slot(index);
    const { method } = operation;
    const put =
      operation.method === "PUT"
        ? {
            headers: { "If-None-Match": "*" },
            body: Buffer.from(digest(operation.value)),
          }
        : {};
    let response: Response | undefined;
    try {
      const url = client.presign(key, { method, expiresIn: 30 });
      response = await fetch(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        cache: "no-store",
        credentials: "omit",
        ...put,
      });
      if (
        response.redirected ||
        response.headers.get("x-amz-delete-marker") === "true" ||
        (response.ok && response.headers.has("x-amz-error-code"))
      )
        throw Error("Inconsistent attempt response");
      return await inspect(response, key);
    } catch {
      // Transport and stream errors can embed a still-valid presigned URL.
      throw Error("Attempt storage request failed");
    } finally {
      void response?.body?.cancel().catch(() => {});
    }
  }
  async function inspect(handoff: boolean) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // ListObjectsV2 must provide one complete page for this launch.
      // Bun's native list operation has no AbortSignal option.
      const page = await Promise.race([
        client.list({ prefix, maxKeys: capacity }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(Error("Attempt listing timeout")),
            5_000,
          );
        }),
      ]);
      // Bun omits Contents on a zero-key page. Missing KeyCount never
      // establishes emptiness, even if Contents is also absent.
      const contents =
        page.contents === undefined && page.keyCount === 0 ? [] : page.contents;
      if (
        page.isTruncated !== false ||
        page.prefix !== prefix ||
        ((handoff || page.name !== undefined) && page.name !== bucket) ||
        ((handoff || page.maxKeys !== undefined) &&
          page.maxKeys !== capacity) ||
        // Railway echoes an empty input cursor even on the first page.
        // Never accept a nonempty cursor or any pointer to another page.
        (page.continuationToken !== undefined &&
          page.continuationToken !== "") ||
        page.nextContinuationToken !== undefined ||
        page.startAfter !== undefined ||
        page.delimiter !== undefined ||
        page.encodingType !== undefined ||
        (page.commonPrefixes !== undefined &&
          (!Array.isArray(page.commonPrefixes) ||
            page.commonPrefixes.length)) ||
        !Array.isArray(contents) ||
        contents.length > capacity ||
        page.keyCount !== contents.length
      )
        throw Error("Incomplete attempt listing");
      if (contents.length === 0) return null;
      return highestIndex(
        prefix,
        contents.map(({ key, size }) => {
          if ((handoff || size !== undefined) && size !== 64)
            throw Error("Invalid attempt marker size");
          return key;
        }),
      );
    } catch {
      throw Error("Attempt storage listing failed");
    } finally {
      clearTimeout(timer);
    }
  }
  function get(index: number) {
    return request(index, { method: "GET" }, async (r, key) => {
      if (r.status === 404) {
        await verifyStorageError(r, "NoSuchKey", bucket, key);
        return null;
      }
      if (r.status !== 200) throw Error("Attempt read failed");
      return digest((await boundedBody(r, 64)).toString("utf8"));
    });
  }
  return {
    scope,
    offVolume: true,
    async isEmpty() {
      // An inconsistent listing or a concurrent sentinel writer must not
      // make this prefix available for a second launch.
      return (await inspect(true)) === null && (await get(0)) === null;
    },
    async highest() {
      const high = await inspect(false);
      if (high === null) throw Error("Attempt storage listing failed");
      return high;
    },
    get,
    create(index, value) {
      return request(index, { method: "PUT", value }, async (r, key) => {
        if (r.status === 412) {
          await verifyStorageError(r, "If-None-Match", bucket, key);
          return false;
        }
        if (![200, 201, 204].includes(r.status))
          throw Error("Attempt write failed");
        await boundedBody(r, 0);
        return true;
      });
    },
  };
}

export function attemptStore(
  env: Record<string, string | undefined>,
  deployment: string,
): InspectableAttemptStore {
  digest(deployment);
  const dest = backupDestination(env);
  if (env.NODE_ENV === "production" && !dest.offVolume)
    throw Error("Production requires an off-volume attempt store");
  const scope = createHash("sha256")
    .update(
      JSON.stringify([
        "foliocash-attempts-v1",
        deployment,
        dest.offVolume,
        dest.target,
      ]),
    )
    .digest("hex");
  return dest.client
    ? remote(dest.client, dest.target, deployment, scope)
    : local(dest.target, deployment, scope);
}
