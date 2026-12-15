/** One-use synthetic backup on an otherwise empty worker volume.
 * No launch file, signing material, chain requests or production journal. */
import { createHash, randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import {
  openSync,
  closeSync,
  constants,
  fstatSync,
  readFileSync,
  writeFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  rmdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base58 } from "@scure/base";
import { z } from "zod";
import {
  DEVNET_GENESIS_HASH,
  LaunchBudgetSchema,
  STARTER_AMOUNTS,
} from "@foliocash/contracts";
import {
  deploymentId,
  EvidenceStore,
  openDatabase,
  verifyIntegrity,
} from "../../apps/worker/src/db";
import {
  decryptSnapshot,
  encryptSnapshot,
  privateDirectory,
  syncFile,
  readKey,
  publishNew,
} from "./backup";
import { downloadArchive, MAX_HANDOFF_BYTES } from "./download-archive";
import { verifiedVolume } from "./volume-target";
import { matchMount, unexpectedSetupVariables } from "./volume-environment";

const sha = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const pin = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .refine((v) => !/^0+$/.test(v));
const modeSchema = z.enum(["save", "verify"]);
const receiptSchema = z.strictObject({
  run: pin,
  writer: pin,
  archiveSha256: pin,
  dbSha256: pin,
  keySha256: pin,
  challenge: pin,
  bytes: z.number().int().gt(44).max(MAX_HANDOFF_BYTES),
});
const objectPath = (run: string, digest: string) =>
  "foliocash/rehearsals/v1/" +
  pin.parse(run) +
  "/" +
  pin.parse(digest) +
  ".fcb";
function check(condition: unknown): asserts condition {
  if (!condition) throw Error("SAMPLE_CHECK_FAILED");
}
type Env = Record<string, string | undefined>;
const storageNames = [
  "FOLIOCASH_BACKUP_S3_ENDPOINT",
  "FOLIOCASH_BACKUP_S3_BUCKET",
  "FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID",
  "FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY",
];
export function rehearsalSettings(
  env: Env,
  mounts: string,
  uid: number | undefined,
  target: string,
  bucket: string,
) {
  const mount = verifiedVolume(env, mounts, pin.parse(target));
  check(uid !== undefined && Number.isSafeInteger(uid) && uid > 0);
  z.uuid().parse(env.RAILWAY_DEPLOYMENT_ID);
  check(
    env.RAILWAY_ENVIRONMENT &&
      env.RAILWAY_ENVIRONMENT === env.RAILWAY_ENVIRONMENT_NAME,
  );
  const extras = unexpectedSetupVariables(env);
  check(
    extras.length === 4 &&
      storageNames.every(
        (n) => extras.includes(n) && /^[!-~]{1,512}$/.test(env[n]!),
      ),
  );
  check(
    env.FOLIOCASH_BACKUP_S3_ENDPOINT === "https://t3.storageapi.dev" &&
      /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(env.FOLIOCASH_BACKUP_S3_BUCKET!),
  );
  check(
    sha(
      JSON.stringify([
        "FolioCash:storage-target:v1",
        env.FOLIOCASH_BACKUP_S3_ENDPOINT,
        env.FOLIOCASH_BACKUP_S3_BUCKET,
      ]),
    ) === pin.parse(bucket),
  );
  return mount;
}

export type RehearsalStore = {
  put: (name: string, bytes: Buffer) => Promise<void>;
  get: (name: string, hash: string) => Promise<Buffer>;
};
function storage(env: Env): RehearsalStore {
  const client = new Bun.S3Client({
    endpoint:
      "https://" + env.FOLIOCASH_BACKUP_S3_BUCKET + ".t3.storageapi.dev",
    region: "auto",
    virtualHostedStyle: true,
    accessKeyId: env.FOLIOCASH_BACKUP_S3_ACCESS_KEY_ID,
    secretAccessKey: env.FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY,
    sessionToken: "",
    queueSize: 1,
    retry: 0,
  });
  return {
    async put(name, body) {
      check(
        body.length <= MAX_HANDOFF_BYTES &&
          name.endsWith("/" + sha(body) + ".fcb"),
      );
      const r = await fetch(
        client.presign(name, { method: "PUT", expiresIn: 60 }),
        {
          method: "PUT",
          body: new Uint8Array(body),
          headers: { "If-None-Match": "*" },
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          cache: "no-store",
          credentials: "omit",
        },
      );
      void r.body?.cancel().catch(() => {});
      check(
        !r.redirected &&
          [200, 201, 204].includes(r.status) &&
          !r.headers.has("x-amz-error-code"),
      );
    },
    get: (name, hash) => downloadArchive(client, name, hash),
  };
}

// Deterministic public test identities only. No usable signers are loaded.
function sampleBudget(run: string) {
  const derive = (n: number) =>
    sha("FolioCash:storage-rehearsal:v1:" + run + ":" + n);
  const address = (n: number) => base58.encode(Buffer.from(derive(n), "hex"));
  return LaunchBudgetSchema.parse({
    version: 1,
    genesisHash: DEVNET_GENESIS_HASH,
    registryHash: derive(0),
    planner: address(1),
    relayer: address(2),
    grantTreasury: address(3),
    bootstrapAuthority: address(4),
    mintAuthority: address(5),
    liquidityAuthority: address(6),
    upgradeAuthority: address(7),
    claimLimit: "1",
    sourceAmounts: STARTER_AMOUNTS,
    sourceBudgets: STARTER_AMOUNTS,
    lifecycleLamports: "2",
    grantLamports: "3",
    grantFeeAndRentLamports: "1",
    grantBudgetLamports: "4",
    relayerBudgetLamports: "1",
    maxAttemptFeeLamports: "1",
  });
}
function directory(path: string) {
  const real = privateDirectory(path);
  const info = lstatSync(real);
  check((info.mode & 0o7777) === 0o700);
  return {
    path: real,
    dev: info.dev,
    assert() {
      const now = lstatSync(privateDirectory(path));
      check(
        now.dev === info.dev && now.ino === info.ino && now.mode === info.mode,
      );
    },
  };
}
function exact(path: string, names: string[]) {
  const items = readdirSync(path);
  check(items.length === names.length && names.every((n) => items.includes(n)));
}
function readSample(path: string, limit: number) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = fstatSync(fd);
    check(
      s.isFile() &&
        s.nlink === 1 &&
        s.uid === process.getuid?.() &&
        (s.mode & 0o7777) === 0o600 &&
        s.size > 0 &&
        s.size <= limit,
    );
    const bytes = readFileSync(fd);
    check(bytes.length === s.size);
    return { bytes, ino: s.ino, dev: s.dev };
  } finally {
    closeSync(fd);
  }
}
function pinFile(path: string, limit: number) {
  const original = readSample(path, limit);
  return {
    bytes: original.bytes,
    ino: original.ino,
    dev: original.dev,
    assert() {
      const next = readSample(path, limit);
      check(
        original.ino === next.ino &&
          original.dev === next.dev &&
          original.bytes.equals(next.bytes),
      );
    },
  };
}

// Ask SQLite to close the synthetic WAL cleanly before pinning or
// removing a sample. Never unlink an unexpected SQLite sidecar.
function checkpointSample(db: Database) {
  check(
    db.query<{ journal_mode: string }, []>("PRAGMA journal_mode=DELETE").get()
      ?.journal_mode === "delete",
  );
}

function verifySample(
  bytes: Buffer,
  budget: ReturnType<typeof sampleBudget>,
  challenge: string,
  archive?: string,
) {
  const db = Database.deserialize(bytes, { readonly: true, strict: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    verifyIntegrity(db);
    check(
      db
        .query("SELECT 1 FROM deployment WHERE single=1 AND identity=?")
        .get(deploymentId(budget)),
    );
    check(
      db.query<{ n: number }, []>("SELECT count(*) AS n FROM checkpoints").get()
        ?.n === (archive ? 2 : 1),
    );
    const evidence = new EvidenceStore(db);
    const hold = evidence.read<{ archiveSha256: string }>("restoreHold");
    check(
      evidence.read("sample") === challenge &&
        (archive ? hold?.archiveSha256 === archive : hold === undefined),
    );
  } finally {
    db.close();
  }
}

export async function rehearseStorage(
  root: string,
  operation: "save" | "verify",
  run: string,
  deployment: string,
  store: RehearsalStore,
  guard: () => void,
  receiptSha256?: string,
  step: (phase: string) => void = () => {},
) {
  modeSchema.parse(operation);
  pin.parse(run);
  if (operation === "save") check(receiptSha256 === undefined);
  else pin.parse(receiptSha256);
  z.uuid().parse(deployment);
  step("worker_directory");
  guard();
  const parent = directory(root),
    name = ".rehearsal-" + run,
    path = join(parent.path, name);
  const budget = sampleBudget(run),
    writer = sha(deployment.toLowerCase());
  if (operation === "save") {
    exact(parent.path, []);
    mkdirSync(path, { mode: 0o700 });
    syncFile(parent.path);
  }
  const dir = directory(path);
  const stable = () => {
    guard();
    parent.assert();
    dir.assert();
    check(dir.dev === parent.dev);
    exact(parent.path, [name]);
  };
  stable();
  const databasePath = join(path, "sample.sqlite"),
    keyPath = join(path, "sample.key"),
    receipt = join(path, "receipt.json");
  const list = ["receipt.json", "sample.key", "sample.sqlite"];
  const scratch = mkdtempSync(join(tmpdir(), "folio-rehearsal-"));
  const archive = join(scratch, "sealed.fcb");
  try {
    if (operation === "save") {
      step("fresh_sample");
      exact(path, []);
      const challenge = randomBytes(32).toString("hex");
      const key = randomBytes(32);
      try {
        writeFileSync(keyPath, key, { mode: 0o600, flag: "wx" });
        syncFile(keyPath);
        const db = openDatabase(databasePath, budget, "initialize");
        const original = lstatSync(databasePath);
        const shm = databasePath + "-shm";
        let createdIndex: ReturnType<typeof lstatSync> | undefined;
        const seal = async () => {
          try {
            db.exec(
              "PRAGMA wal_autocheckpoint=0;PRAGMA wal_checkpoint(TRUNCATE)",
            );
            new EvidenceStore(db).checkpoint("sample", challenge);
            check(lstatSync(databasePath + "-wal").size > 32);
            createdIndex = lstatSync(shm);
            step("wal_snapshot");
            const result = await encryptSnapshot(
              { databasePath, budget, keyPath },
              archive,
              key,
            );
            checkpointSample(db);
            return result;
          } finally {
            db.close();
          }
        };
        const saved = await seal();
        const source = pinFile(databasePath, MAX_HANDOFF_BYTES);
        check(source.ino === original.ino && source.dev === original.dev);
        verifySample(source.bytes, budget, challenge);
        // macOS can retain this sample's empty WAL index after switching
        // to rollback journaling. Never touch an unrecognized sidecar.
        stable();
        const index = lstatSync(shm, { throwIfNoEntry: false });
        if (index) {
          exact(path, ["sample.key", "sample.sqlite", "sample.sqlite-shm"]);
          check(
            index.isFile() &&
              index.uid === process.getuid?.() &&
              index.nlink === 1 &&
              index.size === 32768 &&
              (index.mode & 0o077) === 0 &&
              index.ino === createdIndex?.ino &&
              index.dev === createdIndex.dev,
          );
          unlinkSync(shm);
        }
        check(saved.bytes <= MAX_HANDOFF_BYTES);
        source.assert();
        syncFile(databasePath);
        const data = readSample(archive, MAX_HANDOFF_BYTES).bytes;
        check(data.length === saved.bytes && sha(data) === saved.sha256);
        stable();
        exact(path, ["sample.key", "sample.sqlite"]);
        const object = objectPath(run, saved.sha256);
        step("conditional_upload");
        source.assert();
        readKey(keyPath, key).fill(0);
        await store.put(object, data);
        step("initial_readback");
        check(data.equals(await store.get(object, saved.sha256)));
        stable();
        source.assert();
        readKey(keyPath, key).fill(0);
        const record = receiptSchema.parse({
          writer,
          run,
          challenge,
          archiveSha256: saved.sha256,
          dbSha256: sha(source.bytes),
          keySha256: sha(key),
          bytes: saved.bytes,
        });
        step("save_receipt");
        const encoded = JSON.stringify(record);
        writeFileSync(receipt, encoded, {
          mode: 0o600,
          flag: "wx",
        });
        syncFile(receipt);
        syncFile(path);
        stable();
        exact(path, list);
        source.assert();
        readKey(keyPath, key).fill(0);
        check(readSample(receipt, 2048).bytes.toString("utf8") === encoded);
        return {
          receiptSha256: sha(encoded),
          status: "sample_saved",
          archiveSha256: saved.sha256,
          bytes: saved.bytes,
        };
      } finally {
        key.fill(0);
      }
    }

    step("persistent_files");
    exact(path, list);
    const record = pinFile(receipt, 2048),
      source = pinFile(databasePath, MAX_HANDOFF_BYTES);
    // The receipt digest comes from the first deployment's independently
    // observed output. Nothing on this volume can select its replacement.
    check(sha(record.bytes) === receiptSha256);
    const r = receiptSchema.parse(JSON.parse(record.bytes.toString("utf8")));
    check(
      r.writer !== writer && r.run === run && r.dbSha256 === sha(source.bytes),
    );
    verifySample(source.bytes, budget, r.challenge);
    const key = pinFile(keyPath, 32);
    try {
      check(key.bytes.length === 32 && sha(key.bytes) === r.keySha256);
      const verify = (extra: string[] = []) => {
        stable();
        exact(path, [...list, ...extra]);
        record.assert();
        source.assert();
        key.assert();
      };
      step("replacement_download");
      const blob = await store.get(
        objectPath(run, r.archiveSha256),
        r.archiveSha256,
      );
      check(sha(blob) === r.archiveSha256 && blob.length === r.bytes);
      verify();
      writeFileSync(archive, blob, { mode: 0o600, flag: "wx" });
      step("authenticate");
      // Use the ordinary authenticated restore, including its archive-bound
      // hold. Publish only inside this test directory on the same volume.
      const from = join(path, "incoming.sqlite"),
        restored = join(path, "recovered.sqlite");
      const result = await decryptSnapshot(
        archive,
        from,
        keyPath,
        budget,
        key.bytes,
      );
      check(result.archiveSha256 === r.archiveSha256);
      const incoming = pinFile(from, MAX_HANDOFF_BYTES);
      verifySample(incoming.bytes, budget, r.challenge, r.archiveSha256);
      verify(["incoming.sqlite"]);
      incoming.assert();
      publishNew(from, restored);
      unlinkSync(from);
      syncFile(path);
      step("check_restored");
      const recovered = pinFile(restored, MAX_HANDOFF_BYTES);
      check(
        recovered.ino === incoming.ino &&
          recovered.dev === incoming.dev &&
          recovered.bytes.equals(incoming.bytes),
      );
      step("cleanup");
      verify(["recovered.sqlite"]);
      recovered.assert();
      unlinkSync(restored);
      verify();
      source.assert();
      unlinkSync(databasePath);
      key.assert();
      unlinkSync(keyPath);
      record.assert();
      unlinkSync(receipt);
      stable();
      exact(path, []);
      rmdirSync(path);
      syncFile(parent.path);
      guard();
      parent.assert();
      exact(parent.path, []);
      return {
        status: "sample_restored",
        receiptSha256,
        archiveSha256: r.archiveSha256,
        bytes: r.bytes,
        held: true,
        empty: true,
      };
    } finally {
      key.bytes.fill(0);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  let phase = "arguments";
  try {
    process.umask(0o077);
    const [operation, target, bucket, run, expectedReceipt] = z
      .union([
        z.tuple([z.literal("save"), pin, pin, pin]),
        z.tuple([z.literal("verify"), pin, pin, pin, pin]),
      ])
      .parse(process.argv.slice(2));
    const env = process.env;
    phase = "private_target";
    const mount = () =>
      rehearsalSettings(
        env,
        readFileSync("/proc/self/mountinfo", "utf8"),
        process.getuid?.(),
        target,
        bucket,
      );
    const current = mount();
    const root = "/data/worker";
    const guard = () => {
      check(current === mount());
      const fd = openSync(
        root,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        matchMount(
          readFileSync("/proc/self/fdinfo/" + fd, "utf8"),
          current.split(" ")[0],
        );
      } finally {
        closeSync(fd);
      }
    };
    const result = await rehearseStorage(
      root,
      operation,
      run,
      env.RAILWAY_DEPLOYMENT_ID!,
      storage(env),
      guard,
      expectedReceipt,
      (s) => {
        phase = s;
      },
    );
    console.log(
      JSON.stringify({
        ...result,
        installationTargetSha256: target,
        bucketTargetSha256: bucket,
        run,
      }),
    );
  } catch {
    console.error(JSON.stringify({ status: "rehearsal_unconfirmed", phase }));
    process.exitCode = 1;
  }
}
