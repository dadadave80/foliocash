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
  execute,
  key,
  lookup,
  lookupFixture,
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
import { reconcile, validateFailure } from "../src/reconcile";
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
  const ataRent = 754_475n;
  for (const { mint } of r.sources) {
    const i = keys.indexOf(deriveAta(b.grantTreasury, mint));
    preBalances[i] = postBalances[i] = String(ataRent);
  }
  for (const mint of [...r.sources.map((s) => s.mint), r.settlementMint])
    postBalances[keys.indexOf(deriveAta(principal.owner, mint))] =
      String(ataRent);
  preBalances[0] = "40000000";
  postBalances[0] = String(
    40000000n - BigInt(b.grantLamports) - 4n * ataRent - 5000n,
  );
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

const rejection = { InstructionError: ["2", { Custom: "41" }] };
function failedTx(bytes: Uint8Array, err: unknown = rejection, fee = "10000") {
  const { message } = decodeTransaction(bytes);
  const loaded =
    message.version === 0
      ? message.resolveAddressTableLookups([lookup(r)])
      : { writable: [], readonly: [] };
  const keys = [
    ...message.staticAccountKeys,
    ...loaded.writable,
    ...loaded.readonly,
  ];
  const preBalances = keys.map(() => "5000000");
  const postBalances = [...preBalances];
  postBalances[0] = String(BigInt(preBalances[0]) - BigInt(fee));
  return {
    slot: "105",
    transaction: [Buffer.from(bytes).toString("base64"), "base64"],
    meta: {
      err,
      status: { Err: err },
      fee,
      preBalances,
      postBalances,
      loadedAddresses: {
        writable: loaded.writable.map((k) => k.toBase58()),
        readonly: loaded.readonly.map((k) => k.toBase58()),
      },
      preTokenBalances: [],
      postTokenBalances: [],
    },
  };
}

async function preparedAttempt(threeLegs = false) {
  const storage = db(),
    { jobs } = storage,
    mock = provider();
  const intent = attempt();
  const registry = structuredClone(r);
  if (threeLegs) {
    intent.params = execute(3);
    const table = lookupFixture(r);
    registry.clientMetadata = { lookupTableAddress: table.address };
    mock.rpc.getAccount = async (address) =>
      address === table.address ? table : null;
  }
  const { id } = jobs.reserveAttempt(intent, "10000", "10000");
  const tx = await attemptTx(mock.rpc, registry, b, intent, validity.blockhash);
  tx.sign([payer, planner]);
  const bytes = tx.serialize();
  await jobs.prepare(id, bytes, validity, tx.message.serialize());
  return {
    ...storage,
    ...mock,
    registry,
    id,
    intent,
    bytes,
    message: tx.message,
  };
}

test("malformed account data and out-of-date reads cannot release or spend a prepared attempt", async () => {
  const { jobs, rpc, state, id, intent, bytes } = await preparedAttempt();
  const m = intent.mandate;
  const current = account(m.address, encodeMandate(m), m.programAddress);
  for (const response of [
    { ...current, contextSlot: "99" },
    { ...current, contextSlot: "310", owner: key("wrong-program") },
    { ...current, contextSlot: "310", data: new Uint8Array(0) },
  ]) {
    rpc.getAccount = async () => response;
    await expect(reconcile(jobs, rpc, r, id)).rejects.toThrow();
    expect(jobs.get(id).progress.stage).toBe("prepared");
    expect(jobs.usage("attempt").held).toBe(10000n);
  }
  expect(state.sent).toHaveLength(0);
  rpc.getAccount = async () => current;
  expect((await reconcile(jobs, rpc, r, id)).progress.stage).toBe("submitted");
  expect(state.sent).toEqual([bytes]);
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
    err: rejection,
  };
  expect((await reconcile(jobs, rpc, r, j.id)).progress.stage).toBe("unknown");
  state.status.confirmationStatus = "finalized";
  const data = failedTx(bytes);
  const { meta } = data;
  meta.postBalances[0] = "4989999";
  state.tx = data;
  await expect(reconcile(jobs, rpc, r, j.id)).rejects.toThrow("Unbudgeted");
  meta.postBalances[0] = "4990000";
  data.slot = "106";
  await expect(reconcile(jobs, rpc, r, j.id)).rejects.toThrow(
    "failure evidence",
  );
  data.slot = "99";
  state.status.slot = "99";
  await expect(reconcile(jobs, rpc, r, j.id)).rejects.toThrow(
    "failure evidence",
  );
  state.status.slot = "105";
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

test("conflicting or malformed failure history preserves the exact attempt and fee reservation until coherent recovery", async () => {
  const { jobs, reopen, rpc, state, id, bytes, intent, message } =
    await preparedAttempt();
  jobs.submitted(id);
  const data = failedTx(bytes),
    m = data.meta;
  const count = message.staticAccountKeys.length;
  const token = {
    accountIndex: String(
      message.staticAccountKeys.findIndex(
        (k) => k.toBase58() === intent.mandate.recipientAta,
      ),
    ),
    mint: r.settlementMint,
    owner: intent.mandate.recipient,
    programId: TOKEN_PROGRAM,
    uiTokenAmount: { amount: "500", decimals: "6" },
  };
  const status = {
    confirmationStatus: "finalized" as const,
    slot: data.slot,
    err: rejection,
  };
  const resumed = reopen();
  for (const change of [
    { err: "BlockhashNotFound", status: { Err: "BlockhashNotFound" } },
    { err: null, status: { Ok: null } },
    { status: { Ok: null } },
    { status: { Err: "AccountNotFound" } },
    { status: { Err: rejection, Ok: null } },
    { fee: "0", postBalances: m.preBalances },
    { fee: "10001", postBalances: ["4989999", ...m.postBalances.slice(1)] },
    {
      preBalances: m.preBalances.slice(0, 1),
      postBalances: m.postBalances.slice(0, 1),
    },
    { preBalances: m.preBalances.slice(1) },
    { postBalances: [...m.postBalances, "0"] },
    {
      postBalances: [m.postBalances[0], "5000001", ...m.postBalances.slice(2)],
    },
    { preTokenBalances: [token] },
    {
      preTokenBalances: [token],
      postTokenBalances: [{ ...token, owner: key("changed") }],
    },
    {
      preTokenBalances: [token],
      postTokenBalances: [
        { ...token, uiTokenAmount: { amount: "501", decimals: "6" } },
      ],
    },
    ...[
      [token, token],
      [{ ...token, accountIndex: "0" }],
      [{ ...token, mint: r.sources[0].mint }],
      [{ ...token, accountIndex: String(count) }],
      [{ ...token, programId: key("other-token") }],
      [{ ...token, uiTokenAmount: { amount: "-1", decimals: "6" } }],
    ].map((rows) => ({ preTokenBalances: rows, postTokenBalances: rows })),
  ]) {
    state.status = status;
    state.tx = { ...data, meta: { ...m, ...change } };
    await expect(reconcile(resumed, rpc, r, id)).rejects.toThrow();
    expect(resumed.get(id).progress.stage).toBe("unknown");
    expect(resumed.busy(intent.mandate.address)).toBeTrue();
    expect(resumed.usage("attempt").held).toBe(10000n);
  }
  for (const err of [
    undefined,
    false,
    1,
    "unknown",
    {},
    [],
    { InstructionError: ["2", { Custom: "4294967296" }] },
    {
      InstructionError: [
        String(message.compiledInstructions.length),
        "InvalidArgument",
      ],
    },
    { InsufficientFundsForRent: { account_index: String(count) } },
  ]) {
    state.status = { ...status, err };
    state.tx = failedTx(bytes, err);
    await expect(reconcile(resumed, rpc, r, id)).rejects.toThrow();
    expect(resumed.get(id).progress.stage).toBe("unknown");
  }
  expect(resumed.get(id).bytes).toEqual(bytes);
  for (const bad of [
    { ...status, confirmationStatus: "rooted" },
    { ...status, slot: "0" },
    { ...status, slot: "" },
    { ...status, status: { Ok: null } },
    undefined,
    false,
  ]) {
    state.status = bad as typeof state.status;
    state.tx = data;
    await expect(reconcile(resumed, rpc, r, id)).rejects.toThrow();
    expect(resumed.usage("attempt").held).toBe(10000n);
  }
  expect(() => resumed.reserveAttempt(intent, "10000", "20000")).toThrow(
    "pending",
  );
  expect(() =>
    validateFailure(
      bytes,
      m,
      rejection,
      "10000",
      b.grantTreasury,
      r,
      resumed.get(id),
    ),
  ).toThrow();
  state.status = status;
  state.tx = {
    ...data,
    meta: {
      ...m,
      preTokenBalances: [token],
      postTokenBalances: [structuredClone(token)],
    },
  };
  expect((await reconcile(resumed, rpc, r, id)).progress.stage).toBe("failed");
  expect(resumed.usage("attempt")).toMatchObject({
    total: 10000n,
    held: 0n,
    signed: 1n,
  });
  expect(state.sent).toHaveLength(0);
});

test("a finalized v0 failure includes every loaded account in the error bounds and fee-only proof", async () => {
  const { jobs, rpc, state, registry, id, bytes, message } =
    await preparedAttempt(true);
  jobs.submitted(id);
  const count = failedTx(bytes).meta.preBalances.length;
  expect(count).toBeGreaterThan(message.staticAccountKeys.length);
  const at = (i: number) => ({
    InsufficientFundsForRent: { account_index: String(i) },
  });
  state.tx = failedTx(bytes, at(count));
  await expect(reconcile(jobs, rpc, registry, id)).rejects.toThrow(
    "failure evidence",
  );
  for (const field of ["preBalances", "postBalances"] as const) {
    const bad = failedTx(bytes, at(count - 1));
    bad.meta[field].pop();
    state.tx = bad;
    await expect(reconcile(jobs, rpc, registry, id)).rejects.toThrow();
  }
  const missing = failedTx(bytes, at(count - 1));
  missing.meta.loadedAddresses.writable.pop();
  state.tx = missing;
  await expect(reconcile(jobs, rpc, registry, id)).rejects.toThrow();
  for (const section of ["readonly", "writable"] as const) {
    const substituted = failedTx(bytes, at(count - 1));
    expect(substituted.meta.loadedAddresses[section].length).toBeGreaterThan(0);
    substituted.meta.loadedAddresses[section][0] = key("substitute");
    state.tx = substituted;
    await expect(reconcile(jobs, rpc, registry, id)).rejects.toThrow();
    expect(jobs.busy(jobs.get(id).intent!.mandate.address)).toBeTrue();
  }
  const debit = failedTx(bytes, at(count - 1));
  debit.meta.postBalances[count - 1] = "4999999";
  state.tx = debit;
  await expect(reconcile(jobs, rpc, registry, id)).rejects.toThrow();
  expect(jobs.usage("attempt").held).toBe(10000n);
  state.tx = failedTx(bytes, at(count - 1));
  expect((await reconcile(jobs, rpc, registry, id)).progress.stage).toBe(
    "failed",
  );
  expect(state.sent).toHaveLength(0);
});

test("an absent signature status can recover a real fee-only grant rejection without a second claim", async () => {
  const { jobs, reopen } = db(),
    { rpc, state } = provider();
  const { id } = jobs.reserveGrant(principal, funds);
  const { bytes, signature } = await signGrant(jobs, id);
  jobs.submitted(id);
  state.height = state.finalized = "999";
  const resumed = reopen(),
    err = "ProgramAccountNotFound";
  state.tx = failedTx(
    bytes,
    err,
    String(BigInt(b.grantFeeAndRentLamports) + 1n),
  );
  await expect(reconcile(resumed, rpc, r, id)).rejects.toThrow();
  expect(resumed.get(id).progress.stage).toBe("unknown");
  expect(resumed.usage("grant").held).toBe(
    BigInt(b.grantLamports) + BigInt(b.grantFeeAndRentLamports),
  );
  const failed = failedTx(bytes, err, "5000");
  const { preTokenBalances, postTokenBalances, status, ...feeOnly } =
    failed.meta;
  state.tx = { ...failed, meta: feeOnly };
  const request = rpc.request;
  let historyReads = 0;
  rpc.request = async (method, args) => {
    if (method === "getTransaction" && ++historyReads > 1)
      throw Error("History unexpectedly refetched");
    return request(method, args);
  };
  expect((await reconcile(resumed, rpc, r, id)).progress).toMatchObject({
    stage: "failed",
    signature,
    slot: "105",
    error: { code: "CHAIN_REJECTION" },
  });
  expect(resumed.reserveGrant(principal, funds).id).toBe(id);
  expect(resumed.usage("grant").count).toBe(1n);
  expect(historyReads).toBe(1);
  expect(state.sent).toHaveLength(0);
});

test("malformed history cannot release an unsent attempt, renew a grant or authorize spending", async () => {
  const { jobs, rpc, state, id, bytes, intent } = await preparedAttempt();
  const grant = jobs.reserveGrant(principal, funds);
  const original = await signGrant(jobs, grant.id);
  for (const height of ["140", "999"]) {
    state.height = state.finalized = height;
    for (const invalid of [undefined, false, {}, { meta: { err: null } }]) {
      state.tx = invalid;
      await expect(reconcile(jobs, rpc, r, id)).rejects.toThrow();
      await expect(reconcile(jobs, rpc, r, grant.id)).rejects.toThrow();
      expect(jobs.get(id).bytes).toEqual(bytes);
      expect(jobs.get(grant.id).bytes).toEqual(original.bytes);
    }
  }
  expect(jobs.busy(intent.mandate.address)).toBeTrue();
  expect(jobs.usage("attempt").held).toBe(10000n);
  expect(jobs.get(grant.id).progress.stage).toBe("prepared");
  state.tx = failedTx(bytes);
  await expect(reconcile(jobs, rpc, r, id)).rejects.toThrow("Unjournaled");
  state.tx = null;
  expect((await reconcile(jobs, rpc, r, id)).progress.stage).toBe("failed");
  expect(jobs.usage("attempt").held).toBe(0n);
  expect((await reconcile(jobs, rpc, r, grant.id)).progress.stage).toBe(
    "created",
  );
  expect(state.sent).toHaveLength(0);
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
