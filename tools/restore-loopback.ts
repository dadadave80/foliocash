/**
 * T10/T14 offline recovery rehearsal. A temporary local validator provides all
 * transaction evidence. There are no live service, key file or URL inputs.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, SystemProgram } from "@solana/web3.js";
import { z } from "zod";
import {
  DEVNET_GENESIS_HASH,
  LaunchBudgetSchema,
  STARTER_AMOUNTS,
  U64Schema,
  type CreateMandateParams,
  type LaunchBudget,
} from "@foliocash/contracts";
import {
  buildCreateAndFundInstruction,
  buildTransaction,
  deriveMandateAddress,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { loadSnapshot } from "@foliocash/planner";
import { series } from "../packages/planner/tests/references";
import { readPortfolio, rent, spendable } from "../apps/worker/src/chain";
import { resources } from "./bootstrap/funding";
import {
  prepareGrant,
  reserveGrant,
  grantFunding,
} from "../apps/worker/src/grants";
import { Jobs, type Job } from "../apps/worker/src/jobs";
import { prepareAttempt } from "../apps/worker/src/relayer";
import { reconcile } from "../apps/worker/src/reconcile";
import { backupDatabase } from "./backup-db";
import { restoreDatabase } from "./restore-db";
import { beginAudit, releaseAudit } from "./reconcile-restore";
import { digest } from "./operations/backup";
import { labInputs, launchLab, labSigning } from "./worker-loopback";
import {
  connectLocalValidator,
  withLocalValidator,
  type LocalValidator,
} from "./program-tests/loopback";

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const bank = z.object({ absoluteSlot: U64Schema, blockHeight: U64Schema });

async function waitUntil<T>(read: () => Promise<T | null>, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await read();
    if (found !== null) return found;
    await Bun.sleep(400);
  }
  throw Error("Timed out waiting for local ledger evidence");
}
async function prefund(h: LocalValidator, b: LaunchBudget) {
  const { rpc, bootstrap } = h,
    keep = await rent(rpc, 0);
  const recipients = [
    [h.treasury, b.grantBudgetLamports],
    [h.relayer, b.relayerBudgetLamports],
  ] as const;
  const balances = () =>
    Promise.all(
      recipients.map(async ([key]) => {
        const raw = await rpc.getAccount(key.publicKey.toBase58(), {
          commitment: "confirmed",
        });
        return BigInt(raw?.lamports ?? "0");
      }),
    );
  const before = await balances();
  assert.deepEqual(before, [0n, 0n]);
  const tx = buildTransaction({
    feePayer: b.bootstrapAuthority,
    blockhash: (await rpc.getLatestBlockhash()).blockhash,
    instructions: recipients.map(([key, amount]) =>
      SystemProgram.transfer({
        fromPubkey: bootstrap.publicKey,
        toPubkey: key.publicKey,
        lamports: BigInt(amount) + keep,
      }),
    ),
    computeUnitLimit: 200_000,
    priorityFeeMicroLamports: 0n,
  });
  tx.sign([bootstrap]);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes);
  assert.equal(await rpc.send(bytes), signature);
  const result = await waitUntil(async () => {
    const observed = await rpc.getSignatureStatus(signature);
    return observed?.confirmationStatus === "finalized" ? observed : null;
  });
  assert.equal(result.err, null);
  const data = z
    .object({
      slot: z.literal(result.slot),
      transaction: z.tuple([
        z.literal(Buffer.from(bytes).toString("base64")),
        z.literal("base64"),
      ]),
      meta: z.object({ err: z.null() }),
    })
    .parse(
      await rpc.request("getTransaction", [
        signature,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ]),
    );
  const after = await balances();
  recipients.forEach(([, amount], i) =>
    assert.equal(after[i] - before[i], BigInt(amount) + keep),
  );
  return {
    name: "prefund",
    signature,
    state: "finalized",
    slot: data.slot,
    minimumRetainedPerWallet: String(keep),
    grantTreasuryLamports: String(after[0]),
    relayerLamports: String(after[1]),
  };
}

async function settle(h: LocalValidator, db: Jobs, job: Job) {
  const stored = job.bytes;
  assert(stored);
  const signature = await verifySignedTransaction(stored);
  const finalized = await waitUntil(async () => {
    const j = await reconcile(db, h.rpc, h.registry, job.id, false);
    assert.notEqual(j.progress.stage, "failed");
    return j.progress.stage === "finalized" ? j : null;
  });
  const p = finalized.progress;
  assert(p.stage === "finalized");
  assert.equal(p.signature, signature);
  assert.deepEqual(finalized.bytes, stored);
  return {
    signature,
    stage: p.stage,
    slot: p.slot,
    sha256: sha(stored),
    reserved: job.reserved,
  };
}

const names = [
  "beforeGrant",
  "beforeAttempt",
  "unknownAttempt",
  "finalized",
] as const;
type Name = (typeof names)[number];
type Snapshot = {
  name: Name;
  sha256: string;
  bytes: number;
  lastBackupAt: number;
};
const filenames = (h: LocalValidator, name: Name) => ({
  archive: join(h.tmp, name + ".fcb"),
  destination: join(h.tmp, name + ".sqlite"),
});

async function exercise(local: LocalValidator) {
  // Use a fresh payer with exactly one attempt fee and the retained wallet
  // rent. An unrelated genesis balance must not make this test pass.
  const h = { ...local, relayer: Keypair.generate() };
  const { rpc, registry: r, ownerId, tmp } = h;
  assert.notEqual(h.genesis, DEVNET_GENESIS_HASH);
  const { budget: lab } = await launchLab(h);
  const fee = String(2n * BigInt((await resources(rpc)).baseFee));
  const budget = LaunchBudgetSchema.parse({
    ...lab,
    relayerBudgetLamports: fee,
    maxAttemptFeeLamports: fee,
  });
  const anchor = await prefund(h, budget);
  assert.equal(
    (await grantFunding(rpc, r, budget)).native,
    budget.grantBudgetLamports,
  );
  const databasePath = join(tmp, "original.sqlite"),
    keyPath = join(tmp, "offline-key");
  writeFileSync(keyPath, randomBytes(32), { flag: "wx", mode: 0o600 });
  const principal = { owner: ownerId, userHash: sha(randomBytes(32)) };
  const snapshots: Snapshot[] = [];
  const db = new Jobs(databasePath, budget, "initialize");
  const connect = labSigning(tmp);
  await connect(db, "initialize");
  async function save(name: Name) {
    const { archive } = filenames(h, name);
    const result = await backupDatabase({
      databasePath,
      budget,
      keyPath,
      output: archive,
    });
    assert.equal(result.sha256, await digest(archive));
    const cipher = readFileSync(archive);
    assert.equal(cipher.length, result.bytes);
    assert.equal(lstatSync(archive).mode & 0o777, 0o600);
    assert(
      !cipher.includes("SQLite format 3") &&
        !cipher.includes(principal.userHash),
    );
    for (const row of db.db
      .query<
        { signed_bytes: Uint8Array },
        []
      >("SELECT signed_bytes FROM jobs WHERE signed_bytes IS NOT NULL")
      .all())
      assert(!cipher.includes(Buffer.from(row.signed_bytes)));
    snapshots.push({ name, ...result });
  }
  async function activity() {
    db.db.exec("PRAGMA wal_autocheckpoint=0");
    await save("beforeGrant");
    const request = await reserveGrant(db, rpc, r, principal);
    const grant = await prepareGrant(db, rpc, r, h.treasury, request.id);
    assert(grant.bytes);
    await reconcile(db, rpc, r, grant.id);
    const starter = await settle(h, db, grant);
    const funded = await readPortfolio(rpc, r, ownerId, starter.slot);
    assert.deepEqual(funded.balances, STARTER_AMOUNTS);
    assert.equal(funded.nativeLamports, budget.grantLamports);
    assert.equal(funded.settlement, "0");
    assert(lstatSync(databasePath + "-wal").size > 0);
    await save("beforeAttempt");

    const params: CreateMandateParams = {
      owner: ownerId,
      recipient: ownerId,
      planner: h.plannerId,
      nonceHex: randomUUID().replaceAll("-", ""),
      terms: {
        target: "700000000",
        surplus: "7500000",
        mode: "complete_only",
        caps: ["300000000", "300000000", "300000000"],
        floors: [
          { num: "9", den: "10" },
          { num: "9", den: "10" },
          { num: "9", den: "10" },
        ],
        expiresAtUnixSeconds: String(BigInt(funded.unixTimestamp) + 3600n),
      },
    };
    const mandateAddress = deriveMandateAddress(
      r.programAddress,
      ownerId,
      params.nonceHex,
    );
    await h.submit(
      "create",
      h.owner,
      [],
      buildCreateAndFundInstruction(r, params),
    );
    const market = await loadSnapshot({
      rpc,
      registry: r,
      mandateAddress,
      references: series(
        r.sources.map((s) => s.mint),
        undefined,
        Date.now(),
      ),
    });
    const attempt = await prepareAttempt(db, rpc, market, h);
    assert(attempt?.bytes);
    // Lose the reply after the child accepted the transaction. Capture this
    // exact unresolved identity in a consistent backup before reconciliation.
    const interrupted = await connectLocalValidator(h.url, h.genesis);
    interrupted.send = async (bytes) => {
      const stored = db.get(attempt.id);
      assert.equal(stored.progress.stage, "submitted");
      assert.deepEqual(stored.bytes, bytes);
      assert.equal(await rpc.send(bytes), await verifySignedTransaction(bytes));
      throw Error("Dropped local reply");
    };
    await assert.rejects(
      reconcile(db, interrupted, r, attempt.id),
      /Dropped local reply/,
    );
    const unknown = db.get(attempt.id);
    assert.equal(unknown.progress.stage, "unknown");
    assert.equal(unknown.receipt, null);
    await save("unknownAttempt");
    const transfer = await settle(h, db, attempt);
    const receipt = db.get(attempt.id).receipt;
    assert(receipt && receipt.kind === "complete" && receipt.legs.length === 3);
    const final = await readPortfolio(rpc, r, ownerId, transfer.slot);
    const state = await h.state(mandateAddress);
    assert.equal(receipt.raisedAfter, final.settlement);
    assert.equal(receipt.raisedAfter, state.accounting.raised);
    assert.equal(state.accounting.lifecycle, "completed");
    assert.equal(state.accounting.sequence, "1");
    assert.equal(db.pending().length, 0);
    await save("finalized");
    return { grant, attempt, starter, transfer, receipt, mandateAddress };
  }
  const original = await activity().finally(() => db.close());
  assert.deepEqual(
    snapshots.map((s) => s.name),
    names,
  );
  assert.equal(new Set(snapshots.map((s) => s.sha256)).size, names.length);
  console.log(
    "LOCAL finalized prefund, grant and three-leg Complete. Checking encrypted restores.",
  );

  // No signer or broadcaster is passed to the audit. The interrupted job can
  // only reconcile by reading history, even after its blockhash has expired.
  const reader = await connectLocalValidator(h.url, h.genesis);
  let rebroadcasts = 0;
  reader.send = async () => {
    rebroadcasts++;
    throw Error("Unexpected recovery broadcast");
  };
  const funds = await grantFunding(reader, r, budget);
  const rentFloor = BigInt(anchor.minimumRetainedPerWallet);
  const payer = await reader.getAccount(budget.relayer, {
    commitment: "finalized",
  });
  assert(payer);
  assert.equal(BigInt(payer.lamports), rentFloor);
  assert.equal(spendable(payer.lamports, rentFloor), "0");
  assert.equal(original.transfer.reserved, fee);
  assert.equal(
    BigInt(funds.native),
    BigInt(budget.grantBudgetLamports) - BigInt(original.grant.reserved),
  );
  const fresh = { owner: h.recipient, userHash: sha(randomBytes(32)) };
  const audits = await Promise.all(
    snapshots.map(async (snap) => {
      const { archive, destination } = filenames(h, snap.name);
      const recovered = await restoreDatabase({
        budget,
        archive,
        destination,
        keyPath,
      });
      assert.deepEqual(recovered, {
        lastBackupAt: snap.lastBackupAt,
        archiveSha256: snap.sha256,
        bytes: snap.bytes,
      });
      const held = new Jobs(destination, budget);
      try {
        assert.throws(() => held.assertWritable(), /reconciliation/);
        assert.throws(() => held.reserveGrant(fresh, funds), /reconciliation/);
        const start = await beginAudit(held, reader, snap.sha256);
        assert.equal(start.status, "held");
        const barrier = held.read<{ contextSlot: string }>("restoreQuarantine");
        assert(barrier);
        return {
          ...snap,
          contextSlot: barrier.contextSlot,
          lastValidBlockHeight: start.lastValidBlockHeight,
        };
      } finally {
        held.close();
      }
    }),
  );
  async function currentBank() {
    return bank.parse(
      await reader.request("getEpochInfo", [{ commitment: "finalized" }]),
    );
  }
  // First catch up to the confirmed barrier so a negative result specifically
  // tests expiry, rather than an RPC refusal to serve an older finalized bank.
  const earlyBank = await waitUntil(async () => {
    const b = await currentBank();
    return audits.every((a) => BigInt(b.absoluteSlot) >= BigInt(a.contextSlot))
      ? b
      : null;
  });
  for (const a of audits) {
    assert(BigInt(earlyBank.blockHeight) <= BigInt(a.lastValidBlockHeight));
    const held = new Jobs(filenames(h, a.name).destination, budget);
    try {
      await assert.rejects(
        releaseAudit(held, reader, a.sha256, anchor, r),
        /WAIT_FOR_FINALIZED_EXPIRY/,
      );
      assert.throws(() => held.assertWritable(), /reconciliation/);
    } finally {
      held.close();
    }
  }
  console.log(
    "LOCAL all four holds survived restart and refused early release. Waiting for finalized expiry.",
  );
  const eligibleBank = await waitUntil(async () => {
    const b = await currentBank();
    return audits.every(
      (a) => BigInt(b.blockHeight) > BigInt(a.lastValidBlockHeight),
    )
      ? b
      : null;
  }, 180_000);

  const results = [];
  for (const a of audits) {
    const file = filenames(h, a.name).destination;
    const held = new Jobs(file, budget);
    const stale = a.name === "beforeGrant" || a.name === "beforeAttempt";
    try {
      if (stale) {
        assert.equal(
          held.usage("grant").count,
          a.name === "beforeGrant" ? 0n : 1n,
        );
        assert.equal(held.usage("attempt").count, 0n);
        await assert.rejects(
          releaseAudit(held, reader, a.sha256, anchor, r),
          /ROLE_HISTORY_OUTSIDE_ARCHIVE/,
        );
        assert.equal(held.read("restoreReview"), undefined);
        results.push({
          ...a,
          earlyReleaseDenied: true,
          status: "held",
          reason: "ROLE_HISTORY_OUTSIDE_ARCHIVE",
        });
      } else {
        assert.deepEqual(
          held.get(original.grant.id).bytes,
          original.grant.bytes,
        );
        assert.deepEqual(
          held.get(original.attempt.id).bytes,
          original.attempt.bytes,
        );
        const unknown = a.name === "unknownAttempt";
        assert.equal(
          held.get(original.attempt.id).progress.stage,
          unknown ? "unknown" : "finalized",
        );
        assert.equal(held.pending().length, unknown ? 1 : 0);
        const review = await releaseAudit(held, reader, a.sha256, anchor, r);
        assert.equal(review.status, "reconciled");
        assert.equal(review.grants, 1);
        assert.equal(review.attempts, 1);
        assert(BigInt(review.finalizedHeight) > BigInt(a.lastValidBlockHeight));
        results.push({ ...a, earlyReleaseDenied: true, ...review });
      }
    } finally {
      held.close();
    }
    const restarted = new Jobs(file, budget);
    try {
      if (stale) {
        assert.throws(() => restarted.assertWritable(), /reconciliation/);
        assert.throws(
          () => restarted.reserveGrant(fresh, funds),
          /reconciliation/,
        );
        continue;
      }
      restarted.assertWritable();
      await connect(restarted, "resume");
      assert.equal(restarted.read("restoreHold"), undefined);
      assert.equal(restarted.read("restoreQuarantine"), undefined);
      assert.deepEqual(
        (await reserveGrant(restarted, reader, r, principal)).bytes,
        original.grant.bytes,
      );
      assert.throws(
        () => restarted.reserveGrant({ ...fresh, owner: ownerId }, funds),
        /already has/,
      );
      assert.throws(
        () =>
          restarted.reserveGrant({ ...principal, owner: fresh.owner }, funds),
        /already has/,
      );
      assert.equal(
        restarted.grantCapacity(funds),
        BigInt(budget.claimLimit) - 1n,
      );
      // Simulate a status cache miss. The real finalized transaction and
      // account effects still have to match the archived signed bytes.
      reader.getSignatureStatus = async () => null;
      const reconciled = await reconcile(
        restarted,
        reader,
        r,
        original.attempt.id,
        false,
      );
      assert.equal(reconciled.progress.stage, "finalized");
      assert.deepEqual(reconciled.receipt, original.receipt);
      assert.deepEqual(reconciled.bytes, original.attempt.bytes);
      assert.equal(restarted.pending().length, 0);
      assert.equal(restarted.usage("grant").count, 1n);
      assert.equal(restarted.usage("attempt").count, 1n);
      assert.equal(restarted.attempts(original.mandateAddress).length, 1);
    } finally {
      restarted.close();
    }
  }
  assert.equal(rebroadcasts, 0);
  const observed = await readPortfolio(reader, r, ownerId);
  assert.equal(observed.settlement, original.receipt.raisedAfter);
  assert.equal(
    (await h.state(original.mandateAddress)).accounting.sequence,
    "1",
  );
  const report = {
    scope:
      "Isolated local validator and encrypted local SQLite files. Synthetic keys, reserves and benchmark inputs. No hosted storage, off-volume rehearsal or devnet claim.",
    checkedAt: new Date().toISOString(),
    genesis: h.genesis,
    programHash: h.programHash,
    cpmmHash: h.cpmmHash,
    anchor,
    earlyBank,
    eligibleBank,
    balancesAfter: {
      treasurySpendableLamports: funds.native,
      relayerLamports: payer.lamports,
      relayerSpendableLamports: spendable(payer.lamports, rentFloor),
    },
    starter: original.starter,
    attempt: {
      ...original.transfer,
      legs: original.receipt.legs.length,
      newCash: original.receipt.raisedAfter,
      sequence: "1",
    },
    snapshots: results,
    restoredGrantCount: "1",
    restoredAttemptCount: "1",
    rebroadcasts,
  };
  if (process.argv.includes("--record"))
    await Bun.write(
      "artifacts/restore-local.json",
      JSON.stringify(report, null, 2) + "\n",
    );
  console.log(
    "LOCAL stale grant and relayer archives stayed held. Unknown and finalized jobs restored once with no broadcast.",
  );
}
if (import.meta.main)
  await withLocalValidator({ ...labInputs, treasuryLamports: 0n }, exercise);
