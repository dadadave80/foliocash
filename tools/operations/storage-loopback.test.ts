import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  db,
  b,
  principal,
  funds,
  r,
  treasury,
  validity,
} from "../../apps/worker/tests/fixtures";
import { deploymentId } from "../../apps/worker/src/db";
import { Jobs } from "../../apps/worker/src/jobs";
import { grantTx } from "../../apps/worker/src/grants";
import { attemptStore } from "../../apps/worker/src/attempt-store";
import { inspectUnusedJournal } from "../../apps/worker/src/attempt-ledger";
import { backupIfDue } from "../backup-db";
import { restoreDatabase } from "../restore-db";

// Run on its own inside the CI loopback namespace. Only synthetic settings
// and a disposable SQLite journal are used. This cannot attest a real bucket.
const bucket = "isolated-test-bucket",
  deployment = deploymentId(b),
  prefix = "foliocash/attempts/v1/" + deployment + "/";
const settings = {
  NODE_ENV: "production",
  FOLIOCASH_BACKUP_S3_ENDPOINT: "https://t3.storageapi.dev",
  FOLIOCASH_BACKUP_S3_BUCKET: bucket,
  FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID: "local-only",
  FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "synthetic",
};

// Redirect only construction. Presigning, conditional fetches, native
// ListObjectsV2 XML parsing and the encrypted file streams all stay real.
function redirectStorage(port: number) {
  const Real = Bun.S3Client;
  const redirect = function (options: Bun.S3Options) {
    expect(options.endpoint).toBe("https://" + bucket + ".t3.storageapi.dev");
    expect(options.virtualHostedStyle).toBeTrue();
    expect(options.accessKeyId).toBe(
      settings.FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID,
    );
    expect(options.secretAccessKey).toBe(
      settings.FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY,
    );
    expect(options.sessionToken).toBe("");
    return new Real({
      ...options,
      endpoint: "http://127.0.0.1:" + port,
      bucket,
      virtualHostedStyle: false,
      retry: 0,
    });
  };
  if (
    !Reflect.set(Bun, "S3Client", redirect) ||
    !Object.is(Bun.S3Client, redirect)
  )
    throw Error("Local storage routing unavailable");
  return () => {
    Reflect.set(Bun, "S3Client", Real);
    expect(Bun.S3Client).toBe(Real);
  };
}

function listing(names: string[], truncated = false, size = (_: string) => 64) {
  const records = names
    .map(
      (name) =>
        `<Contents><Key>${name}</Key><Size>${size(name)}</Size></Contents>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>${bucket}</Name><Prefix>${prefix}</Prefix>
  <KeyCount>${names.length}</KeyCount><MaxKeys>501</MaxKeys>
  <IsTruncated>${truncated}</IsTruncated>${records}
</ListBucketResult>`;
}

test("local handoff verifies an empty prefix without initializing it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "folio-handoff-"));
  try {
    const env = { FOLIOCASH_BACKUP_DIR: dir };
    const store = attemptStore(env, deployment);
    expect(store.offVolume).toBeFalse();
    await attemptStore(env, "a".repeat(64)).create(0, "b".repeat(64));
    const initial = readdirSync(dir);
    expect(await store.isEmpty()).toBeTrue();
    await expect(store.highest()).rejects.toThrow();
    expect(readdirSync(dir)).toEqual(initial);
    await store.create(0, "c".repeat(64));
    expect(await store.isEmpty()).toBeFalse();
    expect(await store.highest()).toBe(0);
    await store.create(2, "d".repeat(64));
    await expect(store.isEmpty()).rejects.toThrow();
    await store.create(1, "e".repeat(64));
    expect(await store.isEmpty()).toBeFalse();
    writeFileSync(
      join(dir, "attempt-v1-" + deployment + "-03"),
      "f".repeat(64),
      { mode: 0o600 },
    );
    await expect(store.isEmpty()).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("off-volume handoff requires a complete empty listing and absent sentinel", async () => {
  const empty = listing([]),
    occupied = listing([prefix + "0"]);
  let xml = empty,
    sentinel = 404,
    status = 200,
    probes = 0,
    unexpected = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url);
      const query = path.searchParams;
      if (request.method === "GET" && path.hostname === "127.0.0.1") {
        if (path.pathname === "/" + bucket + "/" + prefix + "0") {
          probes++;
          return new Response(sentinel === 200 ? "a".repeat(64) : null, {
            status: sentinel,
          });
        }
        if (
          path.pathname === "/" + bucket + "/" &&
          query.get("list-type") === "2" &&
          query.get("prefix") === prefix &&
          query.get("max-keys") === "501"
        )
          return new Response(xml, {
            status,
            headers: { "content-type": "application/xml" },
          });
      }
      unexpected++;
      return new Response(null, { status: 400 });
    },
  });
  let restore: (() => void) | undefined;
  try {
    restore = redirectStorage(server.port!);
    for (const missing of [
      "FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID",
      "FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY",
    ]) {
      expect(() =>
        attemptStore({ ...settings, [missing]: undefined }, deployment),
      ).toThrow("settings");
    }
    const store = attemptStore(settings, deployment);
    expect(store.offVolume).toBeTrue();
    expect(await store.isEmpty()).toBeTrue();
    await expect(store.highest()).rejects.toThrow("listing");
    expect(probes).toBe(1);
    sentinel = 200;
    expect(await store.isEmpty()).toBeFalse();
    sentinel = 403;
    await expect(store.isEmpty()).rejects.toThrow("storage request");
    expect(probes).toBe(3);
    sentinel = 404;
    status = 404;
    await expect(store.isEmpty()).rejects.toThrow("listing");
    status = 200;
    for (xml of [
      empty.replace("<KeyCount>0</KeyCount>", ""),
      empty.replace("<KeyCount>0", "<KeyCount>x"),
      empty.replace("<KeyCount>0", "<KeyCount>1"),
      empty.replace("<IsTruncated>false</IsTruncated>", ""),
      empty.replace("<MaxKeys>501</MaxKeys>", ""),
      empty.replace(`<Name>${bucket}</Name>`, ""),
      empty.replace(prefix, prefix + "other"),
      empty.replace(
        "</ListBucketResult>",
        "<NextContinuationToken>later</NextContinuationToken></ListBucketResult>",
      ),
      empty.replace("</ListBucketResult>", "<Contents/>"),
      listing([], true),
      occupied.replace("<KeyCount>1</KeyCount>", ""),
      occupied.replace("<KeyCount>1", "<KeyCount>0"),
      occupied.replace("<Size>64</Size>", ""),
      occupied.replace("<Size>64", "<Size>65"),
      listing([prefix + "0", prefix + "2"]),
      listing([prefix + "0", prefix + "01"]),
      listing([prefix + "0", prefix + "0"]),
      listing(Array.from({ length: 502 }, (_, i) => prefix + i)),
    ]) {
      await expect(store.isEmpty()).rejects.toThrow("listing");
    }
    expect(probes).toBe(3);
    xml = occupied;
    sentinel = 200;
    expect(await store.isEmpty()).toBeFalse();
    expect(await store.highest()).toBe(0);
    xml = listing(Array.from({ length: 501 }, (_, i) => prefix + i).sort());
    expect(await store.isEmpty()).toBeFalse();
    expect(unexpected).toBe(0);
  } finally {
    server.stop(true);
    restore?.();
  }
}, 20000);

test("Bun transports conditional markers and restores a verified encrypted grant from loopback", async () => {
  const { jobs, file } = db(),
    root = dirname(file),
    keyPath = join(root, "key"),
    backup = join(root, "sealed.fcb"),
    destination = join(root, "recovered.sqlite");
  const key = randomBytes(32);
  writeFileSync(keyPath, key, { mode: 0o600 });
  const env = {
    ...settings,
    FOLIOCASH_BACKUP_KEY_PATH: keyPath,
  };
  const objects = new Map<string, Buffer>();
  let corrupt = false,
    truncated = false,
    gap = false,
    writes = 0,
    reads = 0,
    collisions = 0,
    listings = 0;
  const now = 1_800_000_000_000;
  const daySlot = Math.floor(now / 86_400_000) % 7;
  const archive = "foliocash/worker-" + deployment + "-" + daySlot + ".fcb";
  const unexpected: string[] = [];
  // A disposable path-style S3 endpoint for this process. URLs, request
  // headers, private key material and ciphertext are never logged.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 1_048_576,
    async fetch(request) {
      const path = new URL(request.url),
        q = path.searchParams,
        method = request.method;
      if (
        path.hostname !== "127.0.0.1" ||
        !path.pathname.startsWith("/" + bucket + "/")
      ) {
        unexpected.push("host or bucket");
        return new Response(null, { status: 400 });
      }
      const name = path.pathname.slice(bucket.length + 2);
      if (
        method === "GET" &&
        q.get("list-type") === "2" &&
        q.get("prefix") === prefix &&
        q.get("max-keys") === "501"
      ) {
        listings++;
        const rows = [...objects.keys()]
          .filter((n) => n.startsWith(prefix) && (!gap || n !== prefix + "1"))
          .sort();
        const xml = listing(
          rows,
          truncated,
          (name) => objects.get(name)!.length,
        );
        return new Response(xml, {
          headers: { "content-type": "application/xml" },
        });
      }
      const marker = name === prefix + "0";
      if (!marker && name !== archive) {
        unexpected.push("unrecognized target");
        return new Response(null, { status: 400 });
      }
      if (method === "PUT") {
        const body = Buffer.from(await request.arrayBuffer());
        if (marker) {
          if (
            request.headers.get("if-none-match") !== "*" ||
            body.length !== 64
          ) {
            unexpected.push("marker");
            return new Response(null, { status: 400 });
          }
          if (objects.has(name)) {
            collisions++;
            return new Response(null, { status: 412 });
          }
        }
        writes++;
        objects.set(name, body);
        return new Response(null, {
          status: 200,
          headers: { ETag: '"fixture"' },
        });
      }
      const body = objects.get(name);
      if (!body) return new Response(null, { status: 404 });
      const headers = {
        "content-length": String(body.length),
        ETag: '"fixture"',
      };
      if (method === "HEAD") return new Response(null, { headers });
      if (method === "GET") {
        reads++;
        const copy = Buffer.from(body);
        if (corrupt && !marker) copy[0] ^= 1;
        return new Response(copy, { headers });
      }
      unexpected.push("method");
      return new Response(null, { status: 400 });
    },
  });
  let restore: (() => void) | undefined;
  try {
    restore = redirectStorage(server.port!);
    const markers = attemptStore(env, deployment);
    await jobs.connectAttempts(markers, key, "initialize");
    expect(collisions).toBe(1);
    await inspectUnusedJournal(file, b, markers, key);
    const j = jobs.reserveGrant(principal, funds);
    const tx = grantTx(j.owner, r, b, validity.blockhash);
    tx.sign([treasury]);
    const raw = tx.serialize();
    await jobs.prepare(j.id, raw, validity, tx.message.serialize());
    jobs.submitted(j.id);
    jobs.unknown(j.id);
    const input = {
      env,
      budget: b,
      databasePath: file,
      now,
    };
    corrupt = true;
    await expect(backupIfDue(input)).rejects.toThrow("readback");
    expect(jobs.read("daily_backup")).toBeUndefined();
    corrupt = false;
    const saved = await backupIfDue(input);
    expect(saved.status).toBe("saved");
    expect(jobs.read("daily_backup")).toMatchObject({
      sha256: saved.sha256,
      bytes: saved.bytes,
      lastBackupAt: now,
    });
    expect((await backupIfDue(input)).status).toBe("current");
    expect(objects.size).toBe(2);
    const blob = objects.get(archive)!;
    expect(blob).toBeDefined();
    expect(blob.includes(Buffer.from(raw))).toBeFalse();
    expect(blob.includes(j.owner)).toBeFalse();
    expect(blob.includes("SQLite format 3")).toBeFalse();
    expect(saved.bytes).toBe(blob.length);
    writeFileSync(backup, blob, { mode: 0o600 });
    const report = await restoreDatabase({
      archive: backup,
      destination,
      keyPath,
      budget: b,
    });
    expect(saved.sha256).toBe(report.archiveSha256);
    const restored = new Jobs(destination, b);
    try {
      expect(restored.get(j.id).bytes).toEqual(raw);
      expect(restored.get(j.id).progress.stage).toBe("unknown");
      expect(restored.reserveGrant(principal, funds).id).toBe(j.id);
      expect(restored.pending()).toHaveLength(1);
      expect(() => restored.assertWritable()).toThrow("reconciliation");
    } finally {
      restored.close();
    }
    // Exercise the largest listing and invalid variants without signing jobs.
    for (let i = 1; i <= 500; i++)
      objects.set(prefix + i, Buffer.from("a".repeat(64)));
    expect(await markers.highest()).toBe(500);
    truncated = true;
    await expect(markers.highest()).rejects.toThrow("listing");
    truncated = false;
    gap = true;
    await expect(markers.highest()).rejects.toThrow("listing");
    expect(unexpected).toEqual([]);
    expect(writes).toBe(3);
    expect(reads).toBeGreaterThanOrEqual(4);
    expect(listings).toBe(5);
  } finally {
    server.stop(true);
    key.fill(0);
    restore?.();
  }
}, 20000);
