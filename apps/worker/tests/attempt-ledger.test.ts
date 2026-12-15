import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import type { Jobs } from "../src/jobs";
import type { AttemptStore } from "../src/attempt-store";
import { attempt, b, db } from "./fixtures";
import { inspectUnusedJournal, signingPosition } from "../src/attempt-ledger";

// Stand in for the synchronous key operation when testing the ledger alone.
function claim(jobs: Jobs, id: string, message = Buffer.from(id)) {
  let calls = 0;
  return jobs
    .signAttempt(
      id,
      message,
      () => expect(jobs.get(id).progress.stage).toBe("created"),
      () => {
        calls++;
      },
    )
    .then(() => expect(calls).toBe(1));
}

function fixture() {
  const data = new Map<number, string>();
  const store: AttemptStore = {
    scope: "a".repeat(64),
    async highest() {
      return Math.max(...data.keys());
    },
    async get(i) {
      return data.get(i) ?? null;
    },
    async create(i, value) {
      if (data.has(i)) return false;
      data.set(i, value);
      return true;
    },
  };
  const secret = randomBytes(32);
  return { data, store, secret, ...db() };
}

test("opening cannot pass with a used journal, divergent marker or concurrent change", async () => {
  const { jobs, store, secret, file, data } = fixture();
  await jobs.connectAttempts(store, secret, "initialize");
  const read = (changes: Partial<AttemptStore> = {}) =>
    inspectUnusedJournal(file, b, { ...store, ...changes }, secret);
  await read();
  await expect(
    inspectUnusedJournal(
      file,
      { ...b, relayerBudgetLamports: "30000" },
      store,
      secret,
    ),
  ).rejects.toThrow("unused");
  await expect(read({ scope: "d".repeat(64) })).rejects.toThrow("unused");
  await expect(read({ get: async () => null })).rejects.toThrow("missing");
  await expect(
    read({
      get: async (i) => {
        jobs.checkpoint("racing-change", true);
        return store.get(i);
      },
    }),
  ).rejects.toThrow("changed");
  await expect(
    read({
      get: async (i) => {
        // Simulate another copy of the journal claiming the first position.
        data.set(1, "0".repeat(64));
        return store.get(i);
      },
    }),
  ).rejects.toThrow("used");
  await expect(read()).rejects.toThrow("used");
  data.delete(1);
  await read();
  const job = jobs.reserveAttempt(attempt(), "10000", "10000");
  await expect(read()).rejects.toThrow("unused");
  jobs.fail(job.id, "UNSIGNED_STALE");
  await expect(read()).rejects.toThrow("unused");
  expect(data.size).toBe(1);
});

test("read-only and exposed SQLite files cannot pass authorization checks", async () => {
  const { file, jobs, store, secret, reopen } = fixture();
  await jobs.connectAttempts(store, secret, "initialize");
  try {
    for (const mode of [0o400, 0o644]) {
      chmodSync(file, mode);
      await expect(
        inspectUnusedJournal(file, b, store, secret),
      ).rejects.toThrow("owner-only");
      expect(() => reopen()).toThrow("owner-only");
    }
  } finally {
    chmodSync(file, 0o600);
  }
  await inspectUnusedJournal(file, b, store, secret);
});

test("opening and restart reject structural drift with an intact migration record", async () => {
  for (const sql of [
    "DROP INDEX one_outstanding_attempt",
    "DROP TABLE signed_identities",
    "DROP TRIGGER signed_no_update",
    "DROP INDEX one_outstanding_attempt; CREATE INDEX one_outstanding_attempt ON attempts(mandate)",
    "ALTER TABLE jobs ADD COLUMN unreviewed TEXT",
    "CREATE VIEW unreviewed AS SELECT signature FROM signed_identities",
    "INSERT INTO schema_migrations SELECT 0,digest,applied_at FROM schema_migrations",
  ]) {
    const { file, jobs, store, secret, data, reopen } = fixture();
    await jobs.connectAttempts(store, secret, "initialize");
    jobs.db.exec(sql);
    await expect(inspectUnusedJournal(file, b, store, secret)).rejects.toThrow(
      "schema",
    );
    expect(() => reopen()).toThrow("schema");
    expect(data.size).toBe(1);
  }
});

test("a crash between signing and recording the transaction cannot release the signing position", async () => {
  const { store, secret, jobs, reopen } = fixture();
  await jobs.connectAttempts(store, secret, "initialize");
  const one = jobs.reserveAttempt(attempt(), "10000", b.relayerBudgetLamports);
  await claim(jobs, one.id);
  expect(jobs.usage("attempt").signedOrReserved).toBe(1n);
  // Stop at the point where the signer may have released a signature, but
  // SQLite has not yet durably recorded its bytes. Restart sees created.
  const next = reopen();
  await next.connectAttempts(store, secret, "resume");
  expect(next.get(one.id).progress.stage).toBe("created");
  await expect(claim(next, one.id)).rejects.toThrow("changed");
  next.fail(one.id, "UNSIGNED_STALE");
  expect(next.usage("attempt")).toMatchObject({
    signedOrReserved: 1n,
    signed: 0n,
    total: 0n,
  });
  const two = next.reserveAttempt(attempt(), "10000", b.relayerBudgetLamports);
  await expect(claim(next, two.id, Buffer.from(one.id))).rejects.toThrow(
    "changed",
  );
  expect(signingPosition(next).high).toBe(1);
  expect(await store.highest()).toBe(1);
  await claim(next, two.id);
  expect(signingPosition(next).high).toBe(2);
});

test("an unissued marker can only be reused by the original worker after verified readback", async () => {
  for (const changed of ["none", "restart", "missing", "corrupt"] as const) {
    const { jobs, store, secret, data, reopen } = fixture();
    await jobs.connectAttempts(store, secret, "initialize");
    const job = jobs.reserveAttempt(
      attempt(),
      "10000",
      b.relayerBudgetLamports,
    );
    let calls = 0;
    await expect(
      jobs.signAttempt(
        job.id,
        Buffer.from(job.id),
        () => {
          throw Error("expired quote");
        },
        () => {
          calls++;
        },
      ),
    ).rejects.toThrow("expired quote");
    jobs.fail(job.id, "UNSIGNED_STALE");
    expect(calls).toBe(0);
    expect(data.has(1)).toBeTrue();
    expect(signingPosition(jobs).high).toBe(0);
    const next = changed === "restart" ? reopen() : jobs;
    if (next !== jobs) await next.connectAttempts(store, secret, "resume");
    if (changed === "missing") data.delete(1);
    if (changed === "corrupt") data.set(1, "0".repeat(64));
    const second = next.reserveAttempt(
      attempt(),
      "10000",
      b.relayerBudgetLamports,
    );
    if (changed === "missing" || changed === "corrupt") {
      await expect(claim(next, second.id)).rejects.toThrow();
      expect(next.canReserveAttempt(1n, "10000")).toBeFalse();
      expect(signingPosition(next).high).toBe(0);
    } else {
      await claim(next, second.id);
      expect(signingPosition(next).high).toBe(changed === "restart" ? 2 : 1);
      expect(await store.highest()).toBe(signingPosition(next).high);
    }
  }
});

test("an interrupted signer leaves no reusable in-memory marker", async () => {
  const { jobs, store, secret, reopen } = fixture();
  await jobs.connectAttempts(store, secret, "initialize");
  const job = jobs.reserveAttempt(attempt(), "10000", b.relayerBudgetLamports);
  let calls = 0;
  await expect(
    jobs.signAttempt(
      job.id,
      Buffer.from(job.id),
      () => expect(jobs.get(job.id).progress.stage).toBe("created"),
      () => {
        calls++;
        throw Error("interrupted signer");
      },
    ),
  ).rejects.toThrow("interrupted signer");
  jobs.fail(job.id, "UNSIGNED_STALE");
  expect(calls).toBe(1);
  expect(jobs.canReserveAttempt(1n, "10000")).toBeFalse();
  const next = reopen();
  await next.connectAttempts(store, secret, "resume");
  expect(next.usage("attempt").signedOrReserved).toBe(1n);
  const second = next.reserveAttempt(
    attempt(),
    "10000",
    b.relayerBudgetLamports,
  );
  await claim(next, second.id);
  expect(signingPosition(next).high).toBe(2);
});

test("lost writes and unverified readbacks stop signing until a verified restart", async () => {
  for (const failure of ["before", "after", "readback"]) {
    const { data, store, secret, jobs, reopen } = fixture();
    const unstable: AttemptStore = {
      ...store,
      async create(i, value) {
        if (i === 1 && failure === "before") throw Error("interrupted");
        const result = await store.create(i, value);
        if (i === 1 && failure === "after") throw Error("lost response");
        return result;
      },
      async get(i) {
        const value = await store.get(i);
        return i === 1 && value && failure === "readback"
          ? "b".repeat(64)
          : value;
      },
    };
    await jobs.connectAttempts(unstable, secret, "initialize");
    const job = jobs.reserveAttempt(
      attempt(),
      "10000",
      b.relayerBudgetLamports,
    );
    await expect(claim(jobs, job.id)).rejects.toThrow();
    jobs.fail(job.id, "UNSIGNED_STALE");
    expect(jobs.canReserveAttempt(1n, "1")).toBeFalse();
    expect(data.size).toBe(failure === "before" ? 1 : 2);
    const next = reopen();
    await next.connectAttempts(store, secret, "resume");
    expect(next.usage("attempt").signedOrReserved).toBe(
      failure === "before" ? 0n : 1n,
    );
    expect(next.canReserveAttempt(10000n, "10000")).toBeTrue();
  }
});

test("an unsupported bucket, wrong key, replaced destination or damaged history cannot reset the allowance", async () => {
  const unsupported = fixture();
  const broken = {
    ...unsupported.store,
    async create() {
      return true;
    },
  };
  await expect(
    unsupported.jobs.connectAttempts(broken, unsupported.secret, "initialize"),
  ).rejects.toThrow("Conditional");
  const { data, store, secret, jobs, reopen } = fixture();
  await jobs.connectAttempts(store, secret, "initialize");
  await expect(
    fixture().jobs.connectAttempts(store, secret, "initialize"),
  ).rejects.toThrow("history");
  const job = jobs.reserveAttempt(attempt(), "10000", "10000");
  await claim(jobs, job.id);
  for (const [dest, key] of [
    [store, randomBytes(32)],
    [{ ...store, scope: "f".repeat(64) }, secret],
  ] as const) {
    await expect(
      reopen().connectAttempts(dest, key, "resume"),
    ).rejects.toThrow();
  }
  for (const i of [0, 1]) {
    const value = data.get(i)!;
    data.set(i, "d".repeat(64));
    await expect(
      reopen().connectAttempts(store, secret, "resume"),
    ).rejects.toThrow();
    data.delete(i);
    await expect(
      reopen().connectAttempts(store, secret, "resume"),
    ).rejects.toThrow();
    data.set(i, value);
  }
});

test("competing claims for the same slot produce at most one permission to enter signing", async () => {
  const { jobs, store, secret, reopen } = fixture();
  await jobs.connectAttempts(store, secret, "initialize");
  const other = reopen();
  await other.connectAttempts(store, secret, "resume");
  const j = jobs.reserveAttempt(attempt(), "10000", "10000");
  const results = await Promise.allSettled([
    claim(jobs, j.id),
    claim(other, j.id),
  ]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(signingPosition(jobs).high).toBe(1);
  expect(signingPosition(other).high).toBe(1);
});

test("resuming a stale snapshot refuses a gap even when a later marker exists", async () => {
  const { jobs, store, secret, reopen, data } = fixture();
  await jobs.connectAttempts(store, secret, "initialize");
  data.set(2, "0".repeat(64));
  await expect(
    reopen().connectAttempts(store, secret, "resume"),
  ).rejects.toThrow("Missing signing");
  expect(data.has(1)).toBeFalse();
});
