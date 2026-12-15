import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { attemptStore } from "../src/attempt-store";
import { deploymentId } from "../src/db";
import {
  deriveAta,
  decodeTransaction,
  encodeMandate,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { TOKEN_PROGRAM } from "@foliocash/contracts";
import {
  account,
  key,
  payer,
  planner,
} from "../../../packages/sdk/tests/fixtures";
import {
  db,
  r,
  b,
  principal,
  other,
  treasury,
  funds,
  validity,
  attempt,
} from "./fixtures";
import { grantTx } from "../src/grants";
import { attemptTx } from "../src/relayer";
import { reconcile } from "../src/reconcile";
import type { Chain } from "../src/chain";
import { Jobs } from "../src/jobs";

async function signGrant(jobs: Jobs, id: string, hash = validity.blockhash) {
  const tx = grantTx(principal.owner, r, b, hash);
  tx.sign([treasury]);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes);
  await jobs.prepare(
    id,
    bytes,
    { ...validity, blockhash: hash },
    tx.message.serialize(),
  );
  return { signature, bytes };
}
function provider() {
  const state: {
    height: string;
    finalized: string;
    tx: unknown;
    status: Awaited<ReturnType<Chain["getSignatureStatus"]>>;
    sent: Uint8Array[];
    timeout: boolean;
  } = {
    height: "140",
    finalized: "130",
    tx: null,
    status: null,
    sent: [],
    timeout: false,
  };
  const reject = async () => {
    throw Error("Unexpected provider call");
  };
  const rpc: Chain = {
    assertDevnet: async () => {},
    getAccount: reject,
    getLatestBlockhash: reject,
    getMultipleAccounts: reject,
    simulate: reject,
    getSignatureStatus: async () => state.status,
    async request(method, params) {
      if (method === "getTransaction") return state.tx;
      if (method === "getBlockHeight")
        return (params?.[0] as { commitment: string }).commitment ===
          "confirmed"
          ? state.height
          : state.finalized;
      return reject();
    },
    async send(bytes) {
      state.sent.push(bytes);
      if (state.timeout) throw Error("dropped reply");
      return verifySignedTransaction(bytes);
    },
  };
  return { state, rpc };
}
function committedGrant(bytes: Uint8Array) {
  const keys = decodeTransaction(bytes).message.staticAccountKeys.map((k) =>
    k.toBase58(),
  );
  const preBalances = keys.map(() => "0"),
    postBalances = [...preBalances];
  preBalances[0] = "40000000";
  postBalances[0] = String(40000000n - BigInt(b.grantLamports) - 5000n);
  postBalances[keys.indexOf(principal.owner)] = b.grantLamports;
  const token = (mint: string, owner: string, amount: string) => ({
    mint,
    owner,
    accountIndex: String(keys.indexOf(deriveAta(owner, mint))),
    programId: TOKEN_PROGRAM,
    uiTokenAmount: { amount, decimals: "6" },
  });
  return {
    slot: "150",
    transaction: [Buffer.from(bytes).toString("base64"), "base64"],
    meta: {
      err: null,
      fee: "5000",
      preBalances,
      postBalances,
      preTokenBalances: r.sources.map((s, i) =>
        token(s.mint, b.grantTreasury, b.sourceAmounts[i]),
      ),
      postTokenBalances: [
        ...r.sources.flatMap((s, i) => [
          token(s.mint, principal.owner, b.sourceAmounts[i]),
          token(s.mint, b.grantTreasury, "0"),
        ]),
        token(r.settlementMint, principal.owner, "0"),
      ],
    },
  };
}

test("long restart renews only an expired never-sent grant, retaining the old identity and one claim", async () => {
  const { jobs, reopen } = db(),
    { state, rpc } = provider();
  const { id } = jobs.reserveGrant(principal, funds);
  const old = await signGrant(jobs, id);
  jobs.close();
  const resumed = reopen();
  state.height = "162";
  state.finalized = "160";
  expect((await reconcile(resumed, rpc, r, id)).progress.stage).toBe(
    "prepared",
  );
  state.finalized = "161";
  expect((await reconcile(resumed, rpc, r, id, false)).progress.stage).toBe(
    "prepared",
  );
  expect((await reconcile(resumed, rpc, r, id)).progress.stage).toBe("created");
  expect(resumed.reserveGrant(principal, funds).id).toBe(id);
  expect(resumed.grantCapacity(funds)).toBe(1n);
  expect(
    resumed.db.query("SELECT * FROM unsent_expirations").get(),
  ).toMatchObject({ signature: old.signature, finalized_height: "161" });
  expect(
    resumed.db.query("SELECT * FROM signed_identities").get(),
  ).toMatchObject({
    bytes: old.bytes,
    last_valid_height: validity.lastValidBlockHeight,
    signature: old.signature,
  });
  expect(() => resumed.db.exec("DELETE FROM signed_identities")).toThrow(
    "immutable",
  );
  await expect(signGrant(resumed, id)).rejects.toThrow();
  expect(resumed.get(id).progress.stage).toBe("created");
  const nextHash = key("recent-2");
  const tx = grantTx(principal.owner, r, b, nextHash);
  tx.sign([treasury]);
  const bytes = tx.serialize();
  await resumed.prepare(
    id,
    bytes,
    { blockhash: nextHash, contextSlot: "172", lastValidBlockHeight: "280" },
    tx.message.serialize(),
  );
  expect(() => resumed.submitted(id, Date.now(), old.signature)).toThrow();
  expect((await reconcile(resumed, rpc, r, id)).progress.stage).toBe(
    "submitted",
  );
  state.status = { slot: "150", confirmationStatus: "finalized", err: null };
  state.tx = committedGrant(bytes);
  expect((await reconcile(resumed, rpc, r, id)).progress.stage).toBe(
    "finalized",
  );
  expect(state.sent).toEqual([bytes]);
  expect(resumed.usage("grant").count).toBe(1n);
  expect(resumed.db.query("SELECT * FROM signed_identities").all().length).toBe(
    2,
  );
  expect(resumed.grantFor(principal)?.progress.stage).toBe("finalized");
});

test("a timeout, RPC history gap or blockhash expiry cannot replace a submitted grant", async () => {
  const { jobs, reopen } = db(),
    { state, rpc } = provider();
  const { id } = jobs.reserveGrant(principal, funds);
  const { signature, bytes } = await signGrant(jobs, id);
  state.timeout = true;
  await expect(reconcile(jobs, rpc, r, id)).rejects.toThrow("dropped reply");
  const resumed = reopen();
  expect(resumed.get(id).progress.stage).toBe("unknown");
  expect(() => resumed.renewUnsentGrant(id, signature, "1000")).toThrow();
  state.height = "999";
  state.finalized = "999";
  expect((await reconcile(resumed, rpc, r, id)).progress.stage).toBe("unknown");
  expect(state.sent).toEqual([bytes]);
  expect(resumed.grantCapacity(funds)).toBe(1n);
  await expect(signGrant(resumed, id, key("new"))).rejects.toThrow();
  const result = committedGrant(bytes);
  state.tx = result;
  result.meta.postTokenBalances[0].uiTokenAmount.amount = "500000001";
  await expect(reconcile(resumed, rpc, r, id)).rejects.toThrow("delta");
  expect(resumed.get(id).progress.stage).toBe("unknown");
  result.meta.postTokenBalances[0].uiTokenAmount.amount = "500000000";
  expect((await reconcile(resumed, rpc, r, id)).progress.stage).toBe(
    "finalized",
  );
  expect(state.sent.length).toBe(1);
});

test("a restore freeze blocks re-signing, submission, fresh attempts and grant renewal", async () => {
  const { jobs, reopen } = db();
  const { id } = jobs.reserveGrant(principal, funds);
  const { signature } = await signGrant(jobs, id);
  jobs.checkpoint("restoreHold", { restoredAt: Date.now() });
  const after = reopen();
  expect(() => after.renewUnsentGrant(id, signature, "999")).toThrow(
    "reconciliation",
  );
  expect(() => after.submitted(id)).toThrow("reconciliation");
  expect(() => after.reserveGrant(other, funds)).toThrow("reconciliation");
  expect(() => after.reserveAttempt(attempt(), "10000", "50000")).toThrow(
    "reconciliation",
  );
});

test("attempt identities reject foreign planner, replay, short fee budget and stale state before broadcast", async () => {
  const { jobs, reopen } = db(),
    { rpc, state } = provider();
  const intent = attempt();
  const { mandate: m } = intent;
  const foreign = structuredClone(intent);
  foreign.mandate.planner = key("changed");
  expect(() => jobs.reserveAttempt(foreign, "10000", "10000")).toThrow();
  expect(() => jobs.reserveAttempt(intent, "10001", "30000")).toThrow("budget");
  expect(() => jobs.reserveAttempt(intent, "10000", "9999")).toThrow("budget");
  const first = jobs.reserveAttempt(intent, "10000", "10000");
  const second = reopen();
  expect(() => second.reserveAttempt(intent, "10000", "30000")).toThrow(
    "pending",
  );
  const tx = await attemptTx(rpc, r, b, intent, validity.blockhash);
  tx.sign([payer, planner]);
  await jobs.prepare(
    first.id,
    tx.serialize(),
    validity,
    tx.message.serialize(),
  );
  const fresh = structuredClone(m);
  fresh.accounting.sequence = "1";
  rpc.getAccount = async () =>
    account(m.address, encodeMandate(fresh), m.programAddress);
  expect((await reconcile(second, rpc, r, first.id)).progress.stage).toBe(
    "failed",
  );
  expect(state.sent.length).toBe(0);
  expect(second.usage("attempt").total).toBe(0n);
  expect(second.busy(m.address)).toBe(false);
  expect(
    second.db.query("SELECT last_valid_height FROM signed_identities").get(),
  ).toEqual({ last_valid_height: "160" });
});

test("finalized rejection must prove the exact signed bytes, slot and bounded native debit", async () => {
  const { jobs } = db(),
    { rpc, state } = provider();
  const intent = attempt(),
    j = jobs.reserveAttempt(intent, "10000", "10000");
  const tx = await attemptTx(rpc, r, b, intent, validity.blockhash);
  tx.sign([payer, planner]);
  const bytes = tx.serialize();
  await jobs.prepare(j.id, bytes, validity, tx.message.serialize());
  jobs.submitted(j.id);
  state.status = {
    slot: "105",
    confirmationStatus: "confirmed",
    err: "rejected",
  };
  expect((await reconcile(jobs, rpc, r, j.id)).progress.stage).toBe("unknown");
  state.status.confirmationStatus = "finalized";
  const meta = {
    err: "rejected",
    fee: "10000",
    preBalances: ["20000"],
    postBalances: ["9999"],
  };
  const data = {
    slot: "105",
    transaction: [Buffer.from(bytes).toString("base64"), "base64"],
    meta,
  };
  state.tx = data;
  await expect(reconcile(jobs, rpc, r, j.id)).rejects.toThrow("Unbudgeted");
  meta.postBalances = ["10000"];
  data.slot = "106";
  await expect(reconcile(jobs, rpc, r, j.id)).rejects.toThrow(
    "failure evidence",
  );
  data.slot = "105";
  state.tx = { ...data, transaction: ["junk", "base64"] };
  await expect(reconcile(jobs, rpc, r, j.id)).rejects.toThrow();
  expect(jobs.busy(intent.mandate.address)).toBe(true);
  state.tx = data;
  expect((await reconcile(jobs, rpc, r, j.id)).progress.stage).toBe("failed");
  expect(jobs.usage("attempt").total).toBe(10000n);
  expect(jobs.busy(intent.mandate.address)).toBe(false);
  expect(jobs.get(j.id).receipt).toBeNull();
});

test("500 distinct signed executions exhaust the worker across restarts despite low fees and expired attempts", async () => {
  const budget = {
    ...b,
    relayerBudgetLamports: "5000000",
    maxAttemptFeeLamports: "10000",
  };
  const { file, jobs, reopen } = db(budget),
    { rpc } = provider();
  const secret = randomBytes(32),
    dir = join(dirname(file), "independent");
  mkdirSync(dir, { mode: 0o700 });
  const store = attemptStore(
    { FOLIOCASH_BACKUP_DIR: dir },
    deploymentId(budget),
  );
  await jobs.connectAttempts(store, secret, "initialize");
  const intent = attempt(),
    available = budget.relayerBudgetLamports;
  async function prepare(i: number) {
    const job = jobs.reserveAttempt(intent, "5000", available);
    const blockhash = key("attempt-budget-" + i);
    const tx = await attemptTx(rpc, r, budget, intent, blockhash);
    await jobs.signAttempt(
      job.id,
      tx.message.serialize(),
      () => expect(jobs.get(job.id).progress.stage).toBe("created"),
      () => tx.sign([payer, planner]),
    );
    await jobs.prepare(
      job.id,
      tx.serialize(),
      { ...validity, blockhash },
      tx.message.serialize(),
    );
    return job.id;
  }
  for (let i = 0; i < 499; i++) {
    const id = await prepare(i);
    if (i === 0) {
      jobs.submitted(id);
      jobs.unknown(id);
      jobs.submitted(id);
      jobs.fail(id, "CHAIN_REJECTION", "118");
    } else jobs.expireUnsent(id);
  }
  const second = reopen();
  await second.connectAttempts(store, secret, "resume");
  expect(second.usage("attempt")).toMatchObject({
    total: 5000n,
    signedOrReserved: 499n,
  });
  expect(second.canReserveAttempt(10000n, available)).toBeTrue();
  const reserved = jobs.reserveAttempt(intent, "10000", available);
  expect(second.canReserveAttempt(1n, available)).toBeFalse();
  expect(() => second.reserveAttempt(intent, "1", available)).toThrow("budget");
  second.fail(reserved.id, "UNSIGNED_STALE");
  expect(jobs.canReserveAttempt(10000n, available)).toBeTrue();
  const older = join(dirname(file), "older.sqlite");
  jobs.db.query("VACUUM INTO ?").run(older);
  chmodSync(older, 0o600);
  // The final marker is durable, but this worker still knows the quote
  // expired under the writer lock before it ever reached the signer.
  const stale = jobs.reserveAttempt(intent, "5000", available);
  const pending = await attemptTx(
    rpc,
    r,
    budget,
    intent,
    key("attempt-budget-499"),
  );
  const message = pending.message.serialize();
  let signerCalls = 0;
  await expect(
    jobs.signAttempt(
      stale.id,
      message,
      () => {
        throw Error("expired before signing");
      },
      () => {
        signerCalls++;
        pending.sign([payer, planner]);
      },
    ),
  ).rejects.toThrow("expired before signing");
  jobs.fail(stale.id, "UNSIGNED_STALE");
  expect(signerCalls).toBe(0);
  expect(await store.highest()).toBe(500);
  expect(jobs.usage("attempt").signedOrReserved).toBe(499n);
  expect(
    jobs.hasAttemptMessage(message, pending.message.recentBlockhash),
  ).toBeFalse();
  const last = await prepare(499);
  jobs.expireUnsent(last);
  const reopened = reopen();
  await reopened.connectAttempts(store, secret, "resume");
  expect(await store.highest()).toBe(500);
  expect(
    reopened.hasAttemptMessage(message, pending.message.recentBlockhash),
  ).toBeTrue();
  expect(reopened.usage("attempt")).toMatchObject({
    total: 5000n,
    held: 0n,
    signedOrReserved: 500n,
  });
  expect(reopened.canReserveAttempt(1n, available)).toBeFalse();
  expect(() => reopened.reserveAttempt(intent, "1", available)).toThrow(
    "budget",
  );
  expect(
    reopened.db.query("SELECT COUNT(*) AS n FROM signed_identities").get(),
  ).toEqual({ n: 500 });
  expect(reopened.grantCapacity(funds)).toBe(2n);
  const restored = new Jobs(older, budget);
  try {
    expect(restored.usage("attempt").signed).toBe(499n);
    expect(restored.canReserveAttempt(1n, available)).toBeFalse();
    await restored.connectAttempts(store, secret, "resume");
    expect(restored.usage("attempt").signedOrReserved).toBe(500n);
    expect(() => restored.reserveAttempt(intent, "1", available)).toThrow(
      "budget",
    );
  } finally {
    restored.close();
  }
}, 30000);
