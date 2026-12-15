import { spendable } from "../src/chain";
import { expect, test } from "bun:test";
import { decodeTransaction, deriveAta } from "@foliocash/sdk";
import { TOKEN_PROGRAM } from "@foliocash/contracts";
import { grantTx } from "../src/grants";
import { Jobs } from "../src/jobs";
import { EXPORT_FENCE } from "../src/release-export";
import {
  b,
  r,
  principal,
  other,
  funds,
  db,
  treasury,
  validity,
} from "./fixtures";
test("two connections share reservations, with independent one-time limits for user and owner", () => {
  const { jobs, reopen } = db(),
    second = reopen();
  const one = jobs.reserveGrant(principal, funds);
  expect(second.reserveGrant(principal, funds).id).toBe(one.id);
  expect(() =>
    second.reserveGrant({ ...other, owner: principal.owner }, funds),
  ).toThrow("already");
  expect(() =>
    second.reserveGrant({ ...principal, owner: other.owner }, funds),
  ).toThrow("already");
  expect(second.grantFor(other, one.id)).toBeNull();
  expect(second.grantFor(principal, one.id)?.progress.stage).toBe("created");
  expect(second.grantCapacity(funds)).toBe(1n);
  expect(() =>
    second.reserveGrant(other, { ...funds, native: "25950875" }),
  ).toThrow("exhausted");
  expect(() =>
    second.reserveGrant(other, {
      ...funds,
      sources: ["1000000000", "999999999", "1000000000"],
    }),
  ).toThrow("exhausted");
  second.reserveGrant(other, funds);
  expect(jobs.grantCapacity(funds)).toBe(0n);
  expect(jobs.usage("grant").held).toBe(25950876n);
  expect(jobs.pending().length).toBe(2);
});
test("missing volume, changed launch budget and unknown migrations never silently reset grant limits", () => {
  const { file, jobs } = db();
  expect(() => new Jobs(file + ".sqlite", b)).toThrow();
  expect(() => new Jobs(file, b, "initialize")).toThrow();
  expect(
    () => new Jobs(file, { ...b, relayerBudgetLamports: "20001" }),
  ).toThrow("another");
  jobs.db.exec("PRAGMA user_version=2");
  expect(() => new Jobs(file, b)).toThrow("schema");
});
test("signed source transfers, settlement ATA setup and native grant fit in one transaction", async () => {
  const { jobs, reopen } = db(),
    j = jobs.reserveGrant(principal, funds);
  const tx = grantTx(j.owner, r, b, validity.blockhash),
    msg = tx.message.serialize();
  tx.sign([treasury]);
  const raw = tx.serialize();
  expect(raw.length).toBe(774);
  const parsed = decodeTransaction(raw).message;
  const transfers = parsed.compiledInstructions.filter(
    (ix) =>
      parsed.staticAccountKeys[ix.programIdIndex].toBase58() === TOKEN_PROGRAM,
  );
  expect(transfers.length).toBe(3);
  for (const [i, ix] of transfers.entries()) {
    expect(parsed.staticAccountKeys[ix.accountKeyIndexes[2]].toBase58()).toBe(
      deriveAta(j.owner, r.sources[i].mint),
    );
    expect(Buffer.from(ix.data).readBigUInt64LE(1)).toBe(500000000n);
  }
  expect(
    parsed.staticAccountKeys.some(
      (k) => k.toBase58() === deriveAta(j.owner, r.settlementMint),
    ),
  ).toBe(true);
  const prepared = await jobs.prepare(j.id, raw, validity, msg);
  expect(prepared.progress.stage).toBe("prepared");
  jobs.close();
  const after = reopen();
  expect(after.get(j.id).bytes).toEqual(raw);
  expect(after.submitted(j.id).progress.stage).toBe("submitted");
  expect(after.unknown(j.id).progress.stage).toBe("unknown");
  expect(() => after.fail(j.id, "UNSIGNED_STALE")).toThrow();
  await expect(after.prepare(j.id, raw, validity, msg)).rejects.toThrow(
    "signed identity",
  );
  expect(after.reserveGrant(principal, funds).id).toBe(j.id);
  expect(after.grantCapacity(funds)).toBe(1n);
});
test("a pending release and a grant signature cannot cross the same writer lock", () => {
  const { jobs, reopen } = db();
  const grant = jobs.reserveGrant(principal, funds);
  const otherWriter = reopen();
  otherWriter.db.exec("PRAGMA busy_timeout=0");
  const pause = () =>
    otherWriter.checkpoint(EXPORT_FENCE, {
      state: "pending",
      archiveSha256: "a".repeat(64),
    });
  let signatures = 0;
  const sign = () => {
    expect(jobs.db.inTransaction).toBeTrue();
    expect(pause).toThrow(/locked|busy/);
    signatures++;
    const tx = grantTx(grant.owner, r, b, validity.blockhash);
    tx.sign([treasury]);
    return tx.serialize();
  };
  expect(() => jobs.signGrant(grant.id, other.owner, sign)).toThrow(
    "reservation changed",
  );
  expect(jobs.signGrant(grant.id, grant.owner, sign)).toHaveLength(774);
  pause();
  expect(() => jobs.signGrant(grant.id, grant.owner, sign)).toThrow(
    "release export",
  );
  expect(signatures).toBe(1);
});
test("a signer cannot consume its minimum rent even at a one-lamport boundary", () => {
  expect(spendable("0", 329600n)).toBe("0");
  expect(spendable("329599", 329600n)).toBe("0");
  expect(spendable("329600", 329600n)).toBe("0");
  expect(spendable("329601", 329600n)).toBe("1");
  expect(spendable("18446744073709551615", 329600n)).toBe(
    "18446744073709222015",
  );
  expect(() => spendable("1", 0n)).toThrow();
});
