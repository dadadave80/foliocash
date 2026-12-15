import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { base58 } from "@scure/base";
import { LaunchBudgetSchema } from "@foliocash/contracts";
import {
  db,
  b,
  r,
  funds,
  principal,
  validity,
  attempt,
} from "../../apps/worker/tests/fixtures";
import { Jobs } from "../../apps/worker/src/jobs";
import { RETIRED, deploymentId } from "../../apps/worker/src/db";
import {
  ATTEMPT_LEDGER,
  HANDOFF_ORIGIN,
  openingMarker,
  inspectUnusedJournal,
  signingPosition,
} from "../../apps/worker/src/attempt-ledger";
import {
  attemptStore,
  type InspectableAttemptStore,
} from "../../apps/worker/src/attempt-store";
import { beginAudit, releaseAudit } from "../reconcile-restore";
import { restoreDatabase } from "../restore-db";
import { backupDatabase } from "../backup-db";
import { handoffArgs } from "../handoff-journal";
import { MAX_HANDOFF_BYTES } from "../operations/handoff-archive";
import {
  applyHandoff,
  localHandoffFingerprint,
  reviewHandoff,
  type Handoff,
} from "../operations/journal-handoff";
import budget from "../../config/launch-budget.json";

async function fixture(separateMarkers = false) {
  const w = db(),
    dir = dirname(w.file),
    key = randomBytes(32),
    keyPath = join(dir, "backup.key"),
    output = join(dir, "transfer.fcb");
  writeFileSync(keyPath, key, { flag: "wx", mode: 0o600 });
  const markerDir = separateMarkers ? join(dir, "markers") : dir;
  if (separateMarkers) mkdirSync(markerDir, { mode: 0o700 });
  const source = attemptStore(
    { FOLIOCASH_BACKUP_DIR: markerDir },
    deploymentId(b),
  );
  await w.jobs.connectAttempts(source, key, "initialize");
  w.jobs.checkpoint("predeploy_backup", { sha256: "c".repeat(64) });
  const entries = new Map<number, string>();
  const target: InspectableAttemptStore = {
    scope: "d".repeat(64),
    offVolume: true,
    isEmpty: async () => entries.size === 0,
    get: async (index) => entries.get(index) ?? null,
    highest: async () => {
      if (
        entries.size === 0 ||
        Math.max(...entries.keys()) !== entries.size - 1
      )
        throw Error("gap");
      return entries.size - 1;
    },
    create: async (index, value) => {
      if (entries.has(index)) return false;
      entries.set(index, value);
      return true;
    },
  };
  const input: Handoff = {
    source,
    target,
    keyPath,
    budget: b,
    databasePath: w.file,
    output,
    verifyOpening: async () => ({
      contextSlot: "48",
      claims: b.claimLimit,
      attemptBudgetLamports: b.relayerBudgetLamports,
    }),
  };
  return {
    ...w,
    input,
    dir,
    markerDir,
    key,
    entries,
    source,
    target,
    keyPath,
    output,
  };
}
const signature = base58.encode(new Uint8Array(64).fill(7));
const anchor = { name: "prefund", slot: "40", state: "finalized", signature };
const reader = {
  assertDevnet: async () => {},
  getLatestBlockhash: async () => validity,
  getAccount: async () => {
    throw Error("Unexpected account lookup");
  },
  request: async (method: string) => {
    if (method === "getEpochInfo")
      return { blockHeight: "161", absoluteSlot: "400" };
    if (method === "getSignaturesForAddress")
      return [
        { signature, slot: "40", confirmationStatus: "finalized", err: null },
      ];
    throw Error("Unexpected provider method");
  },
};

test("this deployed budget cannot be initialized on a second volume", () => {
  const { file } = db();
  const other = join(dirname(file), "second.sqlite");
  expect(
    () => new Jobs(other, LaunchBudgetSchema.parse(budget), "initialize"),
  ).toThrow("already provisioned");
  expect(existsSync(other)).toBeFalse();
});

test("operator can inspect locally but cannot infer an approval or reuse another mode", () => {
  const args = ["--output", "/tmp/new.fcb"],
    id = "a".repeat(64);
  expect(handoffArgs(["--check-source"])).toEqual({
    operation: "--check-source",
  });
  expect(handoffArgs(["--", "--review", ...args]).operation).toBe("--review");
  expect(handoffArgs(["--local-fingerprint", ...args]).operation).toBe(
    "--local-fingerprint",
  );
  expect(() =>
    handoffArgs(["--local-fingerprint", ...args, "--approval-sha256", id]),
  ).toThrow("INVALID_ARGUMENTS");
  expect(
    handoffArgs(["--apply", ...args, "--approval-sha256", id]).approval,
  ).toBe(id);
  for (const bad of [
    [],
    args,
    ["--apply", ...args],
    ["--apply", ...args, "--approval-sha256", id.toUpperCase()],
    ["--review", ...args, "--apply"],
    ["--review", "--output", "new.fcb"],
    ["--check-source", "--apply"],
    ["--apply", ...args, "--approval-sha256", id, "--apply"],
  ])
    expect(() => handoffArgs(bad)).toThrow("INVALID_ARGUMENTS");
});

test("local fingerprint matches review without claiming provider access or invoking a remote method", async () => {
  const { input, jobs, source, target, entries, dir, output } = await fixture();
  const before = jobs.db.query("SELECT * FROM checkpoints").all();
  const reviewed = await reviewHandoff(input);
  let remoteCalls = 0;
  const unexpected = async (): Promise<never> => {
    remoteCalls++;
    throw Error("unexpected access");
  };
  const restricted = {
    ...input,
    target: {
      ...target,
      get: unexpected,
      highest: unexpected,
      isEmpty: unexpected,
      create: unexpected,
    },
    verifyOpening: unexpected,
  };
  const local = await localHandoffFingerprint(restricted);
  expect(local).toEqual({
    status: "local_fingerprint",
    fingerprintSha256: reviewed.approvalSha256,
    destination: "not_checked",
    openingBalances: "not_checked",
  });
  expect(
    (
      await localHandoffFingerprint({
        ...restricted,
        output: join(dir, "other.fcb"),
      })
    ).fingerprintSha256,
  ).not.toBe(local.fingerprintSha256);
  expect(
    (
      await localHandoffFingerprint({
        ...restricted,
        target: { ...restricted.target, scope: "3".repeat(64) },
      })
    ).fingerprintSha256,
  ).not.toBe(local.fingerprintSha256);
  expect(remoteCalls).toBe(0);
  expect(existsSync(output)).toBeFalse();
  expect(jobs.db.query("SELECT * FROM checkpoints").all()).toEqual(before);
  expect(await source.highest()).toBe(0);
  expect(entries.size).toBe(0);
  await expect(
    localHandoffFingerprint({
      ...restricted,
      source: { ...source, highest: async () => 1 },
    }),
  ).rejects.toThrow("SOURCE_NOT_UNUSED");
  writeFileSync(output, "existing");
  await expect(localHandoffFingerprint(restricted)).rejects.toThrow(
    "EXPORT_EXISTS",
  );
  expect(remoteCalls).toBe(0);
});

test("review is repeatable and read-only, binding the unused source, target and exact new archive", async () => {
  const {
    jobs,
    input,
    source,
    target,
    entries,
    output,
    dir,
    key,
    keyPath,
    file,
  } = await fixture();
  const before = jobs.db.query("SELECT * FROM checkpoints").all();
  const reviewed = await reviewHandoff(input);
  expect(reviewed).toEqual(await reviewHandoff(input));
  expect(JSON.stringify(reviewed)).not.toContain(dir);
  expect(JSON.stringify(reviewed)).not.toContain(key.toString("hex"));
  for (const change of [
    { output: join(dir, "other.fcb") },
    { target: { ...target, scope: "b".repeat(64) } },
  ]) {
    await expect(
      applyHandoff({ ...input, ...change }, reviewed.approvalSha256),
    ).rejects.toThrow("REVIEW_REQUIRED");
  }
  await expect(applyHandoff(input, "0".repeat(64))).rejects.toThrow(
    "REVIEW_REQUIRED",
  );
  for (const mutation of [
    { source: { ...source, offVolume: true } },
    { target: { ...target, offVolume: false } },
    { target: { ...target, scope: source.scope } },
    { output: "../new.fcb" },
    { output: join(dir, "new.sqlite") },
  ]) {
    await expect(reviewHandoff({ ...input, ...mutation })).rejects.toThrow();
  }
  await expect(
    applyHandoff(
      {
        ...input,
        verifyOpening: async () => {
          throw Error("unrecognized transaction");
        },
      },
      reviewed.approvalSha256,
    ),
  ).rejects.toThrow("unrecognized");
  chmodSync(keyPath, 0o644);
  await expect(reviewHandoff(input)).rejects.toThrow();
  chmodSync(keyPath, 0o600);
  chmodSync(file, 0o644);
  await expect(reviewHandoff(input)).rejects.toThrow();
  chmodSync(file, 0o600);
  expect(jobs.db.query("SELECT * FROM checkpoints").all()).toEqual(before);
  expect(await source.highest()).toBe(0);
  expect(entries.size).toBe(0);
  expect(existsSync(output)).toBeFalse();
});

for (const location of ["markers", "export"] as const) {
  test(`permission loss in the ${location} directory cannot retire an unused writer`, async () => {
    const f = await fixture(true);
    const folder = join(f.dir, "export");
    mkdirSync(folder, { mode: 0o700 });
    const output = join(folder, "opening.fcb");
    const input = { ...f.input, output };
    const path = location === "markers" ? f.markerDir : folder;
    const proposal = await reviewHandoff(input);
    const check = input.target.isEmpty;
    let listings = 0;
    input.target.isEmpty = async () => {
      listings++;
      chmodSync(path, 0o500);
      return check();
    };
    try {
      await expect(
        applyHandoff(input, proposal.approvalSha256),
      ).rejects.toThrow("DIRECTORY_NOT_WRITABLE");
      await expect(reviewHandoff(input)).rejects.toThrow(
        "DIRECTORY_NOT_WRITABLE",
      );
      expect(listings).toBe(1);
      expect(f.jobs.read(RETIRED)).toBeUndefined();
      expect(f.jobs.read("restoreHold")).toBeUndefined();
      expect(f.entries.size).toBe(0);
      expect(await f.source.highest()).toBe(0);
      expect(existsSync(output)).toBeFalse();
    } finally {
      chmodSync(path, 0o700);
    }
    input.target.isEmpty = check;
    expect(await reviewHandoff(input)).toEqual(proposal);
  });
}

test("a valid SQLite journal too large to transfer cannot retire the writer", async () => {
  const f = await fixture();
  const proposal = await reviewHandoff(f.input);
  // Change only the physical layout. The journal, marker and file identity match.
  f.jobs.db.exec(
    "PRAGMA journal_mode=DELETE; PRAGMA page_size=65536; VACUUM; PRAGMA journal_mode=WAL; SELECT * FROM checkpoints;",
  );
  expect(statSync(f.file).size).toBeGreaterThan(MAX_HANDOFF_BYTES);
  await expect(reviewHandoff(f.input)).rejects.toThrow("HANDOFF_TOO_LARGE");
  await expect(applyHandoff(f.input, proposal.approvalSha256)).rejects.toThrow(
    "HANDOFF_TOO_LARGE",
  );
  expect(f.jobs.read(RETIRED)).toBeUndefined();
  expect(f.jobs.read("restoreHold")).toBeUndefined();
  expect(f.entries.size).toBe(0);
  expect(await f.source.highest()).toBe(0);
  expect(existsSync(f.output)).toBeFalse();
});

test("a held archive close to the transfer limit must still fit on a resumed export", async () => {
  const f = await fixture();
  f.jobs.db.exec(
    "PRAGMA journal_mode=DELETE; PRAGMA page_size=32768; VACUUM; PRAGMA journal_mode=WAL; SELECT * FROM checkpoints;",
  );
  const { approvalSha256 } = await reviewHandoff(f.input);
  const result = await applyHandoff(f.input, approvalSha256);
  expect(result.bytes).toBeGreaterThan(900_000);
  expect(result.bytes).toBeLessThanOrEqual(MAX_HANDOFF_BYTES);
  const retirement = f.jobs.read(RETIRED);
  const marker = f.entries.get(0);
  writeFileSync(f.output, Buffer.alloc(MAX_HANDOFF_BYTES + 1));
  await expect(applyHandoff(f.input, approvalSha256)).rejects.toThrow(
    "HANDOFF_TOO_LARGE",
  );
  expect(f.jobs.read(RETIRED)).toEqual(retirement);
  expect(f.entries.get(0)).toBe(marker);
  expect(statSync(f.output).size).toBe(MAX_HANDOFF_BYTES + 1);
});

test("one encrypted copy stays quarantined, retires active and archived writers, and resumes only after independent audit", async () => {
  const {
    jobs,
    input,
    source,
    target,
    entries,
    output,
    dir,
    key,
    keyPath,
    file,
    reopen,
  } = await fixture();
  const old = join(dir, "before.fcb");
  await backupDatabase({ databasePath: file, keyPath, output: old, budget: b });
  const { approvalSha256 } = await reviewHandoff(input);
  const mirror = reopen();
  const result = await applyHandoff(input, approvalSha256);
  expect(result.status).toBe("retired_and_exported");
  await expect(localHandoffFingerprint(input)).rejects.toThrow(
    "REVIEW_REQUIRED",
  );
  expect(result.requiresRestoreAudit).toBeTrue();
  expect(statSync(output).mode & 0o077).toBe(0);
  expect(
    readFileSync(output).includes(Buffer.from("SQLite format")),
  ).toBeFalse();
  expect(await applyHandoff(input, approvalSha256)).toEqual(result);
  await expect(reviewHandoff(input)).rejects.toThrow();
  expect(await source.highest()).toBe(1);
  expect(entries.size).toBe(1);
  expect(entries.get(0)).not.toBe(openingMarker(key, target.scope));
  for (const closed of [jobs, mirror, reopen()]) {
    expect(closed.read(RETIRED)).toMatchObject({
      phase: "exported",
      archiveSha256: result.archiveSha256,
    });
    expect(closed.read("predeploy_backup")).toBeDefined();
    expect(signingPosition(closed)).toEqual({ scope: source.scope, high: 0 });
    expect(() => closed.reserveGrant(principal, funds)).toThrow("retired");
    expect(() => closed.reserveAttempt(attempt(), "10000", "10000")).toThrow();
    await expect(
      beginAudit(closed, reader, result.archiveSha256!),
    ).rejects.toThrow("RETIRED_JOURNAL");
  }
  await expect(inspectUnusedJournal(file, b, source, key)).rejects.toThrow();
  const restore = async (archive: string, name: string) => {
    const destination = join(dir, name + ".sqlite");
    const restored = await restoreDatabase({
      archive,
      destination,
      keyPath,
      budget: b,
    });
    const next = new Jobs(destination, b);
    expect(() => next.assertWritable()).toThrow("reconciliation");
    await expect(next.connectAttempts(target, key, "resume")).rejects.toThrow();
    await beginAudit(next, reader, restored.archiveSha256);
    await releaseAudit(next, reader, restored.archiveSha256, anchor, r);
    return { next, destination };
  };
  const oldCopy = await restore(old, "old");
  try {
    await expect(
      oldCopy.next.connectAttempts(source, key, "resume"),
    ).rejects.toThrow("marker");
    await expect(
      oldCopy.next.connectAttempts(target, key, "resume"),
    ).rejects.toThrow("store changed");
  } finally {
    oldCopy.next.close();
  }
  const { next, destination } = await restore(output, "new");
  try {
    expect(next.read("predeploy_backup")).toBeUndefined();
    expect(next.read(RETIRED)).toBeUndefined();
    expect(next.read(HANDOFF_ORIGIN)).toMatch(/^[a-f0-9]{64}$/);
    await inspectUnusedJournal(destination, b, target, key);
    await next.connectAttempts(target, key, "resume");
    expect(next.usage("attempt").signedOrReserved).toBe(0n);
    expect(next.grantCapacity(funds)).toBe(2n);
    const row = next.reserveAttempt(attempt(), "10000", "10000");
    let calls = 0;
    await next.signAttempt(
      row.id,
      Buffer.from("disposable-message"),
      () => {},
      () => {
        calls++;
      },
    );
    expect(calls).toBe(1);
    expect(signingPosition(next).high).toBe(1);
    expect(await target.highest()).toBe(1);
  } finally {
    next.close();
  }
  const restarted = new Jobs(destination, b);
  try {
    await restarted.connectAttempts(target, key, "resume");
    expect(restarted.usage("attempt").signedOrReserved).toBe(1n);
  } finally {
    restarted.close();
  }
  await expect(applyHandoff(input, approvalSha256)).rejects.toThrow(
    "UNRECOGNIZED_DESTINATION",
  );
});

test("a rolled-back local database plus its old marker cannot start this launch", async () => {
  // Use an isolated schema and the public identity. No operator file is read.
  const f = await fixture();
  const enrolled = LaunchBudgetSchema.parse(budget);
  f.jobs.db
    .query("UPDATE deployment SET identity=? WHERE single=1")
    .run(deploymentId(enrolled));
  const restored = new Jobs(f.file, enrolled);
  try {
    await expect(
      restored.connectAttempts(f.source, f.key, "resume"),
    ).rejects.toThrow("off-volume");
    await expect(
      restored.connectAttempts(
        { ...f.source, offVolume: true } as InspectableAttemptStore,
        f.key,
        "resume",
      ),
    ).rejects.toThrow("off-volume");
    restored.checkpoint(HANDOFF_ORIGIN, "a".repeat(64));
    await expect(
      restored.connectAttempts(f.source, f.key, "resume"),
    ).rejects.toThrow("off-volume");
    await expect(
      restored.connectAttempts(
        { ...f.source, offVolume: true } as InspectableAttemptStore,
        f.key,
        "resume",
      ),
    ).rejects.toThrow("marker");
  } finally {
    restored.close();
  }
});

test("claims, reservations, stale permits, changed markers, pre-existing destinations and holds are never assumed unused", async () => {
  for (const issue of [
    "claim",
    "reservation",
    "permit",
    "message",
    "history",
    "unknown",
    "preexisting",
    "rotated",
    "restore",
    "archive",
    "audit-race",
    "scope",
    "marker",
  ]) {
    const f = await fixture();
    const review = await reviewHandoff(f.input);
    switch (issue) {
      case "claim":
        f.jobs.reserveGrant(principal, funds);
        break;
      case "reservation":
        f.jobs.reserveAttempt(attempt(), "10000", "10000");
        break;
      case "permit":
        f.jobs.checkpoint("attempt-permit:id", 1);
        break;
      case "message":
        f.jobs.checkpoint("attempt-message:tag", "id");
        break;
      case "history":
        f.jobs.checkpoint(ATTEMPT_LEDGER, { scope: f.source.scope, high: 1 });
        break;
      case "unknown":
        f.jobs.checkpoint("lastFillAt", 1);
        break;
      case "preexisting":
        f.entries.set(0, openingMarker(f.key, f.target.scope));
        break;
      case "rotated":
        writeFileSync(f.keyPath, randomBytes(32));
        break;
      case "restore":
        f.jobs.checkpoint("restoreHold", { archiveSha256: "f".repeat(64) });
        break;
      case "archive":
        writeFileSync(f.output, "do not overwrite");
        break;
      case "audit-race": {
        const ok = f.input.verifyOpening;
        f.input.verifyOpening = async () => {
          f.jobs.reserveGrant(principal, funds);
          return ok();
        };
        break;
      }
      case "scope":
        f.jobs.checkpoint(ATTEMPT_LEDGER, { scope: f.target.scope, high: 0 });
        break;
      case "marker":
        await f.source.create(1, "5".repeat(64));
        break;
    }
    await expect(
      applyHandoff(f.input, review.approvalSha256),
    ).rejects.toThrow();
    expect(f.jobs.read(RETIRED)).toBeUndefined();
    expect(f.entries.size).toBe(issue === "preexisting" ? 1 : 0);
    expect(await f.source.highest()).toBe(issue === "marker" ? 1 : 0);
    if (issue === "archive")
      expect(readFileSync(f.output, "utf8")).toBe("do not overwrite");
  }
});

test("inputs changed during payer verification or the final listing cannot retire the source", async () => {
  for (const change of [
    "backup-key",
    "destination",
    "source",
    "late-key",
    "late-marker",
    "late-export",
  ] as const) {
    const f = await fixture();
    const { approvalSha256 } = await reviewHandoff(f.input);
    const opening = f.input.verifyOpening;
    const list = f.target.isEmpty;
    let writes = 0;
    const create = f.target.create;
    f.target.create = async (i, v) => {
      writes++;
      return create(i, v);
    };
    f.input.verifyOpening = async () => {
      if (change === "backup-key") writeFileSync(f.keyPath, randomBytes(32));
      if (change === "destination") f.entries.set(0, "a".repeat(64));
      if (change === "source") await f.source.create(1, "b".repeat(64));
      return opening();
    };
    f.target.isEmpty = async () => {
      if (change === "late-key") writeFileSync(f.keyPath, randomBytes(32));
      if (change === "late-marker") await f.source.create(1, "c".repeat(64));
      if (change === "late-export") writeFileSync(f.output, "unrelated");
      return list();
    };
    await expect(applyHandoff(f.input, approvalSha256)).rejects.toThrow();
    expect(f.jobs.read(RETIRED), change).toBeUndefined();
    expect(f.jobs.read("restoreHold"), change).toBeUndefined();
    expect(writes).toBe(0);
    expect(f.entries.size).toBe(change === "destination" ? 1 : 0);
    expect(await f.source.highest()).toBe(
      change === "source" || change === "late-marker" ? 1 : 0,
    );
    if (change === "late-export")
      expect(readFileSync(f.output, "utf8")).toBe("unrelated");
    else expect(existsSync(f.output)).toBeFalse();
  }
});

test("lost acknowledgements resume only the same transfer, without recreating either marker", async () => {
  for (const lost of [
    "local",
    "remote",
    "probe",
    "before-local",
    "before-remote",
  ]) {
    const f = await fixture();
    const { approvalSha256 } = await reviewHandoff(f.input);
    const store = lost.endsWith("local") ? f.source : f.target;
    const original = store.create;
    let calls = 0;
    store.create = async (i, v) => {
      calls++;
      if (lost.startsWith("before-")) throw Error("interrupted");
      const inserted = await original(i, v);
      if ((lost === "probe") === !inserted) throw Error("interrupted");
      return inserted;
    };
    await expect(applyHandoff(f.input, approvalSha256)).rejects.toThrow(
      "interrupted",
    );
    expect(calls).toBe(lost === "probe" ? 2 : 1);
    expect(existsSync(f.output)).toBeFalse();
    expect(() => f.jobs.assertWritable()).toThrow("retired");
    if (lost.endsWith("local")) expect(f.entries.size).toBe(0);
    const seen = [await f.source.get(1), f.entries.get(0)];
    store.create = original;
    await expect(
      applyHandoff(
        { ...f.input, target: { ...f.target, scope: "7".repeat(64) } },
        approvalSha256,
      ),
    ).rejects.toThrow();
    const done = await applyHandoff(f.input, approvalSha256);
    expect(done.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
    if (seen[0]) expect(await f.source.get(1)).toBe(seen[0]);
    if (seen[1]) expect(f.entries.get(0)).toBe(seen[1]);
    expect(await f.source.highest()).toBe(1);
    expect(await f.target.highest()).toBe(0);
  }
});

test("races at either marker, a lying conditional PUT or an unsafe key rotation leave both writers stopped", async () => {
  for (const issue of [
    "race-source",
    "race-target",
    "overwrite",
    "false-ack",
    "key-replaced",
  ]) {
    const f = await fixture();
    const { approvalSha256 } = await reviewHandoff(f.input);
    const old = f.source.create,
      put = f.target.create;
    if (issue === "race-source")
      f.source.create = async (i) => {
        await old(i, "9".repeat(64));
        return false;
      };
    f.target.create = async (i, value) => {
      if (issue === "race-target") {
        f.entries.set(i, openingMarker(f.key, f.target.scope));
        return false;
      }
      if (issue === "overwrite") {
        f.entries.set(i, value);
        return true;
      }
      if (issue === "false-ack") return true;
      if (issue === "key-replaced") writeFileSync(f.keyPath, randomBytes(32));
      return put(i, value);
    };
    await expect(applyHandoff(f.input, approvalSha256)).rejects.toThrow();
    expect(() => f.jobs.assertWritable()).toThrow("retired");
    expect(existsSync(f.output)).toBeFalse();
    if (issue === "race-source") expect(f.entries.size).toBe(0);
    if (issue === "key-replaced") {
      writeFileSync(f.keyPath, f.key);
      f.target.create = put;
      expect((await applyHandoff(f.input, approvalSha256)).status).toBe(
        "retired_and_exported",
      );
    }
  }
});

test("a changed archive, missing target or old fence cannot be repaired by replaying approval", async () => {
  for (const issue of [
    "changed",
    "removed",
    "rotated",
    "missing-target",
    "missing-fence",
    "replaced-during-check",
  ]) {
    const f = await fixture();
    const { approvalSha256 } = await reviewHandoff(f.input);
    const first = await applyHandoff(f.input, approvalSha256);
    const contents = readFileSync(f.output);
    if (issue === "changed") {
      contents[35] ^= 1;
      writeFileSync(f.output, contents);
    }
    if (issue === "removed") renameSync(f.output, join(f.dir, "preserved.fcb"));
    if (issue === "rotated") writeFileSync(f.keyPath, randomBytes(32));
    if (issue === "missing-target") f.entries.clear();
    if (issue === "missing-fence") {
      const old = f.source.get;
      f.source.get = (i) => (i === 1 ? Promise.resolve(null) : old(i));
    }
    if (issue === "replaced-during-check") {
      let n = 0;
      f.target.highest = async () => {
        if (++n === 2) {
          renameSync(f.output, join(f.dir, "preserved.fcb"));
          writeFileSync(f.output, contents, { mode: 0o600 });
        }
        return 0;
      };
    }
    await expect(applyHandoff(f.input, approvalSha256)).rejects.toThrow();
    expect(f.jobs.read(RETIRED)).toMatchObject({
      phase: "exported",
      archiveSha256: first.archiveSha256,
    });
    if (issue === "missing-target") expect(f.entries.size).toBe(0);
    if (issue === "removed") expect(existsSync(f.output)).toBeFalse();
  }
});

test("a concurrent export cannot leave two destinations for the same budget", async () => {
  const f = await fixture();
  const other = {
    ...f.input,
    target: { ...f.target, scope: "b".repeat(64) },
    output: join(f.dir, "other.fcb"),
  };
  const a = await reviewHandoff(f.input),
    b = await reviewHandoff(other);
  const outcomes = await Promise.allSettled([
    applyHandoff(f.input, a.approvalSha256),
    applyHandoff(other, b.approvalSha256),
  ]);
  expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect([f.output, other.output].filter(existsSync)).toHaveLength(1);
  expect(f.entries.size).toBe(1);
});
