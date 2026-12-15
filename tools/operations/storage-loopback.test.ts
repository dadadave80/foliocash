import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { runStorageProbe } from "./probe-storage";
import { probeReplacement } from "./probe-replacement";
import { stageHandoff } from "../stage-handoff";
import { installHandoff } from "../install-handoff";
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
import { deploymentId, provisionedLaunch } from "../../apps/worker/src/db";
import { Jobs } from "../../apps/worker/src/jobs";
import { grantTx } from "../../apps/worker/src/grants";
import { attemptStore } from "../../apps/worker/src/attempt-store";
import {
  backupIfDue,
  backupDatabase,
  savePredeployArchive,
  predeployScope,
  preparePredeploy,
  confirmPredeploy,
  verifyBackupMarker,
} from "../backup-db";
import { restoreDatabase } from "../restore-db";
import { reviewHandoff, applyHandoff } from "./journal-handoff";
import {
  ATTEMPT_LEDGER,
  HANDOFF_ORIGIN,
  inspectUnusedJournal,
  openingMarker,
} from "../../apps/worker/src/attempt-ledger";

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
    expect(options.retry).toBe(0);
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

function listing(
  names: string[],
  truncated = false,
  size = (_: string) => 64,
  scope = prefix,
) {
  const records = names
    .map(
      (name) =>
        `<Contents><Key>${name}</Key><Size>${size(name)}</Size></Contents>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>${bucket}</Name><Prefix>${scope}</Prefix>
  <KeyCount>${names.length}</KeyCount><MaxKeys>501</MaxKeys>
  <IsTruncated>${truncated}</IsTruncated>${records}
</ListBucketResult>`;
}

test("private readiness uses only a fresh synthetic prefix and cannot replace a marker", async () => {
  let simulation: string | undefined, value: string | undefined;
  const calls: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 64,
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/" + bucket + "/"))
        return new Response(null, { status: 400 });
      const path = url.pathname.slice(bucket.length + 2);
      if (
        !path &&
        request.method === "GET" &&
        url.searchParams.get("list-type") === "2"
      ) {
        const scope = url.searchParams.get("prefix") ?? "";
        if (
          !/^foliocash\/attempts\/v1\/[a-f0-9]{64}\/$/.test(scope) ||
          scope === prefix ||
          (simulation && simulation !== scope)
        )
          return new Response(null, { status: 403 });
        simulation = scope;
        calls.push("list");
        return new Response(
          listing(value ? [scope + "0"] : [], false, () => 64, scope).replace(
            "</ListBucketResult>",
            "<ContinuationToken></ContinuationToken></ListBucketResult>",
          ),
          { headers: { "content-type": "application/xml" } },
        );
      }
      if (simulation && path === simulation + "0") {
        if (request.method === "GET") {
          calls.push("get");
          return value
            ? new Response(value)
            : new Response(
                `<Error><Code>NoSuchKey</Code><Key>${path}</Key><BucketName>${bucket}</BucketName><Resource>/${path}</Resource></Error>`,
                { status: 404, headers: { "content-type": "application/xml" } },
              );
        }
        if (
          request.method === "PUT" &&
          request.headers.get("if-none-match") === "*"
        ) {
          const body = await request.text();
          if (!/^[0-9a-f]{64}$/.test(body) || body === value)
            return new Response(null, { status: 400 });
          if (value) {
            calls.push("conflict");
            return new Response(null, { status: 412 });
          }
          value = body;
          calls.push("create");
          return new Response(null, { status: 200 });
        }
      }
      return new Response(null, { status: 403 });
    },
  });
  let restore: (() => void) | undefined;
  try {
    restore = redirectStorage(server.port!);
    const env = { ...settings, NODE_ENV: "test" };
    const review = await runStorageProbe(["--review"], env);
    expect(calls).toEqual([]);
    const result = await runStorageProbe(
      ["--probe-private-store", "--target-sha256", review.targetSha256],
      env,
    );
    expect(result.status).toBe("verified");
    expect(calls).toEqual([
      "list",
      "get",
      "create",
      "get",
      "list",
      "conflict",
      "list",
      "get",
    ]);
    expect(value?.length).toBe(64);
  } finally {
    server.stop(true);
    restore?.();
  }
}, 20000);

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
      empty.replace(
        "</ListBucketResult>",
        "<ContinuationToken>previous</ContinuationToken></ListBucketResult>",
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

async function loopbackHandoff(loseFirstReply: boolean) {
  const { jobs, file } = db(),
    root = dirname(file),
    keyPath = join(root, "handoff-key");
  const key = randomBytes(32);
  writeFileSync(keyPath, key, { flag: "wx", mode: 0o600 });
  const source = attemptStore({ FOLIOCASH_BACKUP_DIR: root }, deployment);
  await jobs.connectAttempts(source, key, "initialize");
  const name = prefix + "0";
  const calls: string[] = [];
  let expectedObject: string | undefined, ciphertext: Buffer | undefined;
  let mutateOnRead: (() => void) | undefined;
  let archivePuts = 0,
    corrupt = false,
    unknown = true;
  let stored: string | undefined,
    puts = 0,
    conflicts = 0,
    unexpected = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 1_048_576,
    async fetch(request) {
      const path = new URL(request.url);
      if (
        expectedObject &&
        path.pathname === "/" + bucket + "/" + expectedObject
      ) {
        if (
          request.method === "PUT" &&
          request.headers.get("if-none-match") === "*"
        ) {
          archivePuts++;
          if (ciphertext) return new Response(null, { status: 412 });
          ciphertext = Buffer.from(await request.arrayBuffer());
          return new Response(null, { status: unknown ? 502 : 200 });
        }
        if (request.method === "GET" && ciphertext) {
          const bytes = Buffer.from(ciphertext);
          if (corrupt) bytes[46] ^= 1;
          return new Response(bytes);
        }
      }
      if (
        path.pathname === "/" + bucket + "/" &&
        request.method === "GET" &&
        path.searchParams.get("list-type") === "2" &&
        path.searchParams.get("prefix") === prefix &&
        path.searchParams.get("max-keys") === "501"
      ) {
        calls.push("list");
        return new Response(listing(stored ? [name] : []), {
          headers: { "content-type": "application/xml" },
        });
      }
      if (path.pathname === "/" + bucket + "/" + name) {
        if (request.method === "GET") {
          calls.push(stored ? "read" : "missing");
          mutateOnRead?.();
          return stored
            ? new Response(stored)
            : new Response(
                "<Error><Code>NoSuchKey</Code><Key>" + name + "</Key></Error>",
                { status: 404 },
              );
        }
        if (
          request.method === "PUT" &&
          request.headers.get("if-none-match") === "*"
        ) {
          const marker = await request.text();
          if (!/^[0-9a-f]{64}$/.test(marker) || marker === stored) {
            unexpected++;
            return new Response(null, { status: 400 });
          }
          if (stored) {
            calls.push("conflict");
            conflicts++;
            return new Response(
              "<Error><Code>PreconditionFailed</Code></Error>",
              { status: 412 },
            );
          }
          calls.push("create");
          stored = marker;
          puts++;
          return new Response(null, { status: loseFirstReply ? 502 : 200 });
        }
      }
      unexpected++;
      return new Response(null, { status: 400 });
    },
  });
  let restore: (() => void) | undefined;
  try {
    restore = redirectStorage(server.port!);
    const target = attemptStore(settings, deployment);
    const input = {
      source,
      target,
      budget: b,
      databasePath: file,
      keyPath,
      output: join(root, "transfer.fcb"),
      verifyOpening: async () => ({
        contextSlot: "75",
        claims: b.claimLimit,
        attemptBudgetLamports: b.relayerBudgetLamports,
      }),
    };
    const proposal = await reviewHandoff(input);
    const empty = ["list", "missing"];
    expect(calls.splice(0)).toEqual(empty);
    expect({ puts, conflicts, unexpected }).toEqual({
      puts: 0,
      conflicts: 0,
      unexpected: 0,
    });
    expect(existsSync(input.output)).toBeFalse();
    jobs.assertWritable();
    if (loseFirstReply) {
      // The server committed the marker. Only a new, explicit call may resume.
      await expect(
        applyHandoff(input, proposal.approvalSha256),
      ).rejects.toThrow();
      expect(calls.splice(0)).toEqual([...empty, ...empty, "create"]);
      expect(puts).toBe(1);
      expect(() => jobs.assertWritable()).toThrow("retired");
      expect(existsSync(input.output)).toBeFalse();
    }
    const result = await applyHandoff(input, proposal.approvalSha256);
    const check = ["read", "list"];
    expect(calls).toEqual([
      ...(loseFirstReply ? ["list"] : [...empty, ...empty, "create"]),
      ...check,
      "conflict",
      ...check,
      ...check,
      ...check,
    ]);
    expect({ puts, conflicts, unexpected, archivePuts }).toEqual({
      puts: 1,
      conflicts: 1,
      unexpected: 0,
      archivePuts: 0,
    });
    expect(() => jobs.assertWritable()).toThrow("retired");
    expect(result.status).toBe("retired_and_exported");
    expect(result.requiresRestoreAudit).toBeTrue();
    expect(existsSync(input.output)).toBeTrue();
    if (!loseFirstReply) return;
    expectedObject =
      "foliocash/handoffs/v1/" +
      deployment +
      "/" +
      result.archiveSha256 +
      ".fcb";
    const args = [
      "--approval-sha256",
      proposal.approvalSha256,
      "--archive-sha256",
      result.archiveSha256!,
    ];
    const workstation = {
      ...settings,
      FOLIOCASH_BACKUP_KEY_PATH: keyPath,
      NODE_ENV: "test",
    };
    const stage = (pin = args) =>
      stageHandoff(["--archive", input.output, ...pin], workstation, b);
    const onVolume = join(root, "installed.sqlite");
    const worker = {
      ...settings,
      DATABASE_PATH: onVolume,
      FOLIOCASH_BACKUP_KEY_PATH: keyPath,
    };
    const guard = () => "controlled fixture volume";
    const install = (pin = args) => installHandoff(pin, worker, b, guard);
    const changed = args.with(1, "0".repeat(64));
    await expect(stage(changed)).rejects.toThrow();
    await expect(stage(args.with(3, "0".repeat(64)))).rejects.toThrow();
    expect(archivePuts).toBe(0);
    await expect(stage()).rejects.toThrow("UNCONFIRMED");
    expect(archivePuts).toBe(1);
    expect(ciphertext!.toString("ascii", 0, 8)).toBe("FOLIOCB1");
    unknown = false;
    corrupt = true;
    await expect(stage()).rejects.toThrow("HANDOFF_DOWNLOAD_FAILED");
    await expect(install()).rejects.toThrow("HANDOFF_DOWNLOAD_FAILED");
    expect(existsSync(onVolume)).toBeFalse();
    corrupt = false;
    expect((await stage()).status).toBe("encrypted_readback_verified");
    expect(archivePuts).toBe(3);
    await expect(install(changed)).rejects.toThrow("INVALID_ORIGINAL_HANDOFF");
    const authentic = stored;
    stored = "9".repeat(64);
    await expect(install()).rejects.toThrow("HANDOFF_MARKER_CHANGED");
    expect(existsSync(onVolume)).toBeFalse();
    stored = authentic;
    const sidecar = join(root, "sidecar.sqlite");
    writeFileSync(sidecar + "-wal", "foreign", { flag: "wx", mode: 0o600 });
    await expect(
      installHandoff(args, { ...worker, DATABASE_PATH: sidecar }, b, guard),
    ).rejects.toThrow("DESTINATION_IN_USE");
    expect(existsSync(sidecar)).toBeFalse();
    let checks = 0;
    await expect(
      installHandoff(args, worker, b, () =>
        ++checks < 3 ? "original" : "replacement",
      ),
    ).rejects.toThrow("VOLUME_CHANGED");
    expect(existsSync(onVolume)).toBeFalse();
    for (const ext of ["", "-wal"]) {
      let changed = false;
      mutateOnRead = () => {
        const folder = readdirSync(root).find((entry) =>
          entry.startsWith(".folio-install-"),
        );
        if (folder) {
          writeFileSync(
            join(root, folder, "held.sqlite" + ext),
            "changed during object read",
            { mode: 0o600 },
          );
          changed = true;
        }
      };
      await expect(install()).rejects.toThrow("HANDOFF_DATABASE_CHANGED");
      expect(changed).toBeTrue();
      expect(existsSync(onVolume)).toBeFalse();
    }
    mutateOnRead = undefined;
    expect((await install()).status).toBe("installed_held");
    await expect(install()).rejects.toThrow("DESTINATION_IN_USE");
    const sealed = new Jobs(onVolume, b);
    try {
      expect(() => sealed.assertWritable()).toThrow("reconciliation");
      expect(sealed.read("restoreHold")).toMatchObject({
        archiveSha256: result.archiveSha256,
      });
      expect(sealed.read(HANDOFF_ORIGIN)).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      sealed.close();
    }
    const destination = join(root, "target.sqlite");
    const verified = await restoreDatabase({
      archive: input.output,
      destination,
      keyPath,
      budget: b,
    });
    expect(verified.archiveSha256).toBe(result.archiveSha256);
    const transferred = new Jobs(destination, b);
    try {
      expect(() => transferred.assertWritable()).toThrow("reconciliation");
      expect(stored).toBe(
        openingMarker(
          key,
          target.scope,
          transferred.read<string>(HANDOFF_ORIGIN),
        ),
      );
      expect(stored).not.toBe(openingMarker(key, target.scope));
    } finally {
      transferred.close();
    }
    expect({ puts, conflicts, unexpected }).toEqual({
      puts: 1,
      conflicts: 1,
      unexpected: 0,
    });
  } finally {
    server.stop(true);
    restore?.();
    key.fill(0);
  }
}

test(
  "read-only review and fresh handoff stay within separate marker request limits",
  () => loopbackHandoff(false),
  20000,
);

test(
  "handoff authenticates a lost marker reply and resumes with one conditional conflict through Bun S3",
  () => loopbackHandoff(true),
  20000,
);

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

test("a presigned predeploy PUT streams the checked descriptor and confirms the exact ciphertext once", async () => {
  const { file, jobs } = db();
  const scope = dirname(file),
    keyPath = join(scope, "sample.key"),
    output = join(scope, "test.fcb");
  const key = randomBytes(32),
    origin = "f".repeat(64),
    remoteScope = "d".repeat(64);
  writeFileSync(keyPath, key, { mode: 0o600 });
  jobs.checkpoint(ATTEMPT_LEDGER, { scope: remoteScope, high: 0 });
  jobs.checkpoint(HANDOFF_ORIGIN, origin);
  const marker = openingMarker(key, remoteScope, origin);
  const verify = () =>
    verifyBackupMarker(jobs, key, {
      offVolume: true,
      scope: remoteScope,
      highest: async () => 0,
      get: async (i) => (i === 0 ? marker : null),
    });
  const receipt = await backupDatabase({
    databasePath: file,
    output,
    keyPath,
    budget: b,
  });
  const methods: string[] = [];
  let saved: Buffer | undefined;
  let version = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    maxRequestBodySize: 1048576,
    async fetch(r) {
      const url = new URL(r.url);
      if (
        url.pathname !==
          "/" +
            bucket +
            "/foliocash/worker-" +
            provisionedLaunch +
            "-predeploy.fcb" ||
        !url.searchParams.has("X-Amz-Signature") ||
        url.searchParams.get("X-Amz-Expires") !== "300"
      )
        return new Response(null, { status: 403 });
      methods.push(r.method);
      if (r.method === "PUT") {
        if (
          saved
            ? r.headers.get("if-match") !== '"slot-' + version + '"'
            : r.headers.get("if-none-match") !== "*"
        )
          return new Response(null, { status: 412 });
        saved = Buffer.from(await r.arrayBuffer());
        version++;
        return new Response(null, { status: 201 });
      }
      if (saved && r.method === "GET")
        return new Response(new Uint8Array(saved), {
          headers: {
            "content-length": String(saved.byteLength),
            etag: '"slot-' + version + '"',
          },
        });
      return new Response(null, { status: 409 });
    },
  });
  try {
    const client = new Bun.S3Client({
      endpoint: "http://127.0.0.1:" + server.port,
      bucket,
      region: "auto",
      virtualHostedStyle: false,
      accessKeyId: "local-only",
      secretAccessKey: "synthetic",
      sessionToken: "",
      retry: 0,
    });
    const target = {
      launchSha256: provisionedLaunch,
      installationTargetSha256: "1".repeat(64),
      bucketTargetSha256: "2".repeat(64),
      mount: "synthetic",
    };
    const keyScope = predeployScope(key, target),
      guard = () => jobs.assertWritable();
    const result = await savePredeployArchive(
      client,
      output,
      receipt,
      target,
      fetch,
      () => preparePredeploy(jobs, keyScope, "none", receipt, guard),
      undefined,
      verify,
    );
    confirmPredeploy(jobs, keyScope, receipt, guard);
    expect(result.sha256).toBe(receipt.sha256);
    expect(result.readbackVerified).toBeTrue();
    expect(methods).toEqual(["PUT", "GET"]);
    expect(saved?.subarray(0, 8).toString()).toBe("FOLIOCB1");
    expect(
      saved?.equals(Buffer.from(await Bun.file(output).arrayBuffer())),
    ).toBeTrue();
    const second = join(scope, "newer.fcb");
    const newer = await backupDatabase({
      databasePath: file,
      output: second,
      keyPath,
      budget: b,
    });
    const first = Buffer.from(saved!);
    const prepare = () =>
      preparePredeploy(jobs, keyScope, receipt.sha256, newer, guard);
    // Change only the remote generation after the predecessor GET. The
    // stale conditional PUT must fail, without readback or a fallback PUT.
    await expect(
      savePredeployArchive(
        client,
        second,
        newer,
        target,
        fetch,
        () => {
          version++;
          prepare();
        },
        receipt,
        verify,
      ),
    ).rejects.toThrow();
    expect(methods.splice(0)).toEqual(["PUT", "GET", "GET", "PUT"]);
    expect(first.equals(saved!)).toBeTrue();
    const updated = await savePredeployArchive(
      client,
      second,
      newer,
      target,
      fetch,
      prepare,
      receipt,
      verify,
    );
    confirmPredeploy(jobs, keyScope, newer, guard);
    expect(methods.splice(0)).toEqual(["GET", "PUT", "GET"]);
    expect(updated.sha256).toBe(newer.sha256);
    expect(first.equals(saved!)).toBeFalse();
    await expect(
      savePredeployArchive(
        client,
        second,
        newer,
        target,
        fetch,
        prepare,
        receipt,
        verify,
      ),
    ).rejects.toThrow();
    expect(methods).toEqual(["GET"]);
  } finally {
    server.stop(true);
  }
});

test("a second export requires the current ETag and a stale write leaves that version intact", async () => {
  const calls: string[] = [];
  const names = new Set<string>();
  let latest: ArrayBuffer | undefined;
  let revision = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    maxRequestBodySize: 128,
    async fetch(req) {
      const url = new URL(req.url);
      names.add(url.pathname);
      if (
        !/^\/foliocash\/maintenance\/etag-v1\/[0-9a-f]{64}$/.test(
          url.pathname,
        ) ||
        !url.searchParams.has("X-Amz-Signature")
      )
        return new Response(null, { status: 403 });
      const etag = '"v' + revision + '"';
      if (req.method === "GET" && latest) {
        calls.push("GET " + etag);
        return new Response(latest.slice(0), {
          headers: { etag, "content-length": "64" },
        });
      }
      const bytes = await req.arrayBuffer();
      if (req.method !== "PUT" || bytes.byteLength !== 64)
        return new Response(null, { status: 400 });
      const match = req.headers.get("if-match");
      const create = req.headers.get("if-none-match");
      calls.push("PUT " + (match ?? create));
      if (
        latest
          ? match !== etag || create !== null
          : create !== "*" || match !== null
      )
        return new Response(
          "<Error><Code>PreconditionFailed</Code><Condition>If-Match</Condition></Error>",
          { status: 412 },
        );
      latest = bytes;
      revision++;
      return new Response(null, { status: 200 });
    },
  });
  try {
    const result = await probeReplacement(
      [
        "--probe-private-replacement",
        "--target-sha256",
        "66a66c4124cb07ce98dd37f8e82927b958a92544d835cd3d9ad107177368bb0b",
      ],
      { ...settings, NODE_ENV: "test" },
      async (url, init) => {
        const original = new URL(url);
        expect(original.origin).toBe(
          "https://" + bucket + ".t3.storageapi.dev",
        );
        // Exercise the transmitted conditional headers and response streams.
        // The probe itself will only presign the configured Railway host.
        const res = await fetch(
          "http://127.0.0.1:" +
            server.port +
            original.pathname +
            original.search,
          init,
        );
        return new Response(res.body, {
          status: res.status,
          headers: res.headers,
        });
      },
    );
    expect(result.status).toBe("verified");
    expect(revision).toBe(2);
    expect(names.size).toBe(1);
    expect(calls).toEqual([
      "PUT *",
      'GET "v1"',
      'PUT "v1"',
      'GET "v2"',
      'PUT "v1"',
      'GET "v2"',
    ]);
  } finally {
    server.stop(true);
  }
});
