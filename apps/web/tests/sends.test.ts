import { test, expect } from "bun:test";
import "fake-indexeddb/auto";
import { funding } from "./flows";
import { base64 } from "@scure/base";
import {
  TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
  SOURCE_INDICES,
  type MandateView,
} from "@foliocash/contracts";
import {
  decodeTransaction,
  deriveAta,
  encodeMandate,
  verifySignedTransaction,
  type SignatureStatus,
} from "@foliocash/sdk";
import {
  blockhash,
  owner,
  params,
  mandate,
  config,
  key,
  account,
  otherWallet,
} from "./fixtures";
import {
  BrowserJournal,
  EntrySchema,
  blocks,
  type Journal,
  type Entry,
} from "../lib/owner/journal";
import {
  compose,
  prepareReturn,
  type Action,
  type Order,
} from "../lib/owner/orders";
import { reconcile, resend, submitOrder } from "../lib/owner/send";
import type { BrowserRpc } from "../lib/owner/chain";
import type { Account } from "../lib/session";

const initial = mandate(config.registry, params);
const valid = { contextSlot: "100", blockhash, lastValidBlockHeight: "250" };
function wallet() {
  let active = true;
  let prompts = 0;
  const user: Account = {
    address: params.owner,
    active: () => active,
    token: async () => null,
    sign: async (unsigned) => {
      prompts++;
      const tx = decodeTransaction(unsigned);
      tx.sign([owner]);
      return tx.serialize();
    },
  };
  return {
    user,
    prompts: () => prompts,
    switch: () => {
      active = false;
    },
  };
}
function journal() {
  const name = "isolated-" + crypto.randomUUID();
  return {
    db: new BrowserJournal(name),
    restart: () => new BrowserJournal(name),
  };
}
function simulation() {
  const state = {
    height: "101",
    status: null as SignatureStatus | null,
    raw: null as unknown,
    failSend: false,
    latest: structuredClone(initial),
    sent: [] as Uint8Array[],
    onSend: async (_: Uint8Array) => {},
  };
  const rpc: BrowserRpc = {
    assertDevnet: async () => {},
    getAccount: async (k) =>
      k === state.latest.address
        ? account(k, encodeMandate(state.latest), state.latest.programAddress)
        : k === params.owner
          ? account(k, new Uint8Array(), SYSTEM_PROGRAM)
          : null,
    getMultipleAccounts: async () => {
      throw Error("Unexpected chain access");
    },
    getLatestBlockhash: async () => valid,
    getSignatureStatus: async () => state.status,
    request: async (method: string) => {
      switch (method) {
        case "getBlockHeight":
          return state.height;
        case "getTransaction":
          return state.raw;
        case "getFeeForMessage":
          return { value: "5000" };
        default:
          throw Error("Unexpected RPC method " + method);
      }
    },
    simulate: async () => ({
      contextSlot: "101",
      err: null,
      logs: [],
      unitsConsumed: "20000",
    }),
    send: async (bytes) => {
      const sig = await verifySignedTransaction(bytes);
      state.sent.push(bytes);
      await state.onSend(bytes);
      if (state.failSend) throw Error("Backend unavailable");
      return sig;
    },
  };
  return { rpc, state };
}
async function order(
  rpc: BrowserRpc,
  action: Action = { kind: "create", params, config, lookupTableAddress: null },
): Promise<Order> {
  const unsigned = (await compose(rpc, action, blockhash)).serialize();
  return {
    ...valid,
    action,
    unsigned,
    feeLamports: "5000",
    ...(action.kind === "create"
      ? {
          reviewed: funding(action.params, "quoted"),
          maximumDebitLamports: funding(action.params, "quoted")
            .maximumDebitLamports,
        }
      : { maximumDebitLamports: "4000000" }),
  };
}
function token(
  tx: Entry,
  m: MandateView,
  index: 0 | 1 | 2,
  holder: string,
  amount: string,
) {
  const mint = config.registry.sources[index].mint;
  const address = deriveAta(holder, mint);
  const n = decodeTransaction(
    base64.decode(tx.signedBase64),
  ).message.staticAccountKeys.findIndex((k) => k.toBase58() === address);
  expect(n).toBeGreaterThan(-1);
  return {
    accountIndex: String(n),
    mint,
    owner: holder,
    programId: TOKEN_PROGRAM,
    uiTokenAmount: { amount },
  };
}
function landed(entry: Entry, meta: Record<string, unknown> = {}) {
  return {
    slot: "100",
    meta: {
      err: null,
      fee: entry.feeLamports,
      preBalances: ["50000000"],
      postBalances: ["49995000"],
      ...meta,
    },
    transaction: [entry.signedBase64, "base64"],
  };
}
test("separate cash recipient requires exact confirmation, survives restart and cannot be changed on retry", async () => {
  const { rpc, state } = simulation(),
    { db, restart } = journal(),
    w = wallet();
  const request = { ...params, recipient: otherWallet };
  const o = await order(rpc, {
    kind: "create",
    params: request,
    config,
    lookupTableAddress: null,
  });
  for (const confirmedRecipient of [
    undefined,
    params.owner,
    key("unreviewed"),
  ]) {
    await expect(
      submitOrder(rpc, db, w.user, o, {
        confirmedRecipient,
        acknowledged: true,
      }),
    ).rejects.toThrow("Confirm the exact recipient");
  }
  expect(w.prompts()).toBe(0);
  expect(state.sent.length).toBe(0);
  const originalRead = rpc.getAccount;
  for (const invalid of [
    account(otherWallet, new Uint8Array(165), TOKEN_PROGRAM),
    account(otherWallet, new Uint8Array(1), SYSTEM_PROGRAM),
    {
      ...account(otherWallet, new Uint8Array(), SYSTEM_PROGRAM),
      executable: true,
    },
    {
      ...account(otherWallet, new Uint8Array(), SYSTEM_PROGRAM),
      contextSlot: "99",
    },
  ]) {
    rpc.getAccount = async () => invalid;
    await expect(
      submitOrder(rpc, db, w.user, o, { confirmedRecipient: otherWallet }),
    ).rejects.toThrow("recipient address");
  }
  expect(w.prompts()).toBe(0);
  rpc.getAccount = originalRead;
  state.failSend = true;
  const e = await submitOrder(rpc, db, w.user, o, {
    confirmedRecipient: otherWallet,
  });
  expect(e.stage).toBe("unknown");
  const [row] = await restart().list(params.owner);
  expect(row.confirmedRecipient).toBe(otherWallet);
  for (const confirmedRecipient of [undefined, params.owner])
    expect(
      EntrySchema.safeParse({ ...row, confirmedRecipient }).success,
    ).toBeFalse();
  state.failSend = false;
  await expect(
    resend(rpc, restart(), w.user, row, async () => funding(params, "quoted")),
  ).rejects.toThrow("differs");
  expect(state.sent.length).toBe(1);
  const replay = await resend(rpc, restart(), w.user, row, async () =>
    funding(request, "quoted"),
  );
  expect(replay.signature).toBe(row.signature);
  expect(w.prompts()).toBe(1);
  expect(state.sent.length).toBe(2);
  expect(state.sent[0]).toEqual(state.sent[1]);
  const keys = decodeTransaction(state.sent[0]).message.staticAccountKeys.map(
    (k) => k.toBase58(),
  );
  expect(keys).toContain(otherWallet);
  expect(keys).toContain(
    deriveAta(otherWallet, config.registry.settlementMint),
  );
  expect(keys).not.toContain(
    deriveAta(params.owner, config.registry.settlementMint),
  );
  state.status = { slot: "100", confirmationStatus: "finalized", err: null };
  state.raw = landed(row, {
    preTokenBalances: SOURCE_INDICES.map((i) =>
      token(e, initial, i, params.owner, "500000000"),
    ),
    postTokenBalances: SOURCE_INDICES.flatMap((i) => [
      token(e, initial, i, params.owner, "0"),
      token(e, initial, i, initial.address, "500000000"),
    ]),
  });
  expect((await reconcile(rpc, restart(), replay)).stage).toBe("unknown");
  state.latest = mandate(config.registry, request);
  expect((await reconcile(rpc, restart(), replay)).stage).toBe("finalized");
});
test("creation confirms only after exact signed bytes, owner debits, vault credits and immutable terms match", async () => {
  const { rpc, state } = simulation(),
    { db } = journal(),
    { user } = wallet();
  const entry = await submitOrder(rpc, db, user, await order(rpc));
  expect(entry.stage).toBe("submitted");
  expect((await reconcile(rpc, db, entry)).stage).toBe("submitted");
  state.status = { slot: "100", confirmationStatus: "confirmed", err: null };
  const pre = SOURCE_INDICES.flatMap((i) => [
    token(entry, initial, i, params.owner, "500000000"),
    token(entry, initial, i, initial.address, "55"),
  ]);
  const post = SOURCE_INDICES.flatMap((i) => [
    token(entry, initial, i, params.owner, "0"),
    token(entry, initial, i, initial.address, "500000055"),
  ]);
  const tx = landed(entry, { preTokenBalances: pre, postTokenBalances: post });
  state.raw = { ...tx, transaction: ["AAAA", "base64"] };
  expect((await reconcile(rpc, db, entry)).stage).toBe("unknown");
  state.raw = tx;
  post[1].uiTokenAmount.amount = "500000056";
  expect((await reconcile(rpc, db, entry)).stage).toBe("unknown");
  post[1].uiTokenAmount.amount = "500000055";
  state.latest.terms.target = "1";
  expect((await reconcile(rpc, db, entry)).stage).toBe("unknown");
  state.latest = structuredClone(initial);
  expect((await reconcile(rpc, db, entry)).stage).toBe("confirmed");
  state.status.confirmationStatus = "finalized";
  expect((await reconcile(rpc, db, entry)).stage).toBe("finalized");
  expect(state.sent.length).toBe(1);
});
test("a send timeout survives restart, blocks a new signature, and permits only exact-byte replay while valid", async () => {
  const { rpc, state } = simulation(),
    { db, restart } = journal(),
    w = wallet(),
    o = await order(rpc);
  let observed = false;
  state.onSend = async (bytes) => {
    const [row] = await restart().list(params.owner);
    observed =
      row.stage === "submitted" &&
      row.signedBase64 === base64.encode(bytes) &&
      row.maximumDebitLamports === o.maximumDebitLamports;
  };
  state.failSend = true;
  const e = await submitOrder(rpc, db, w.user, o);
  expect(e.stage).toBe("unknown");
  expect(observed).toBeTrue();
  const fresh = restart(),
    [prior] = await fresh.list(params.owner);
  expect(prior).toEqual(e);
  await expect(submitOrder(rpc, fresh, w.user, o)).rejects.toThrow("signature");
  expect(w.prompts()).toBe(1);
  state.failSend = false;
  const pending = await resend(rpc, fresh, w.user, prior, async () =>
    funding(params, "quoted"),
  );
  expect(pending.signature).toBe(e.signature);
  expect(state.sent[1]).toEqual(state.sent[0]);
  state.height = "251";
  const expired = await reconcile(rpc, fresh, pending);
  expect(expired.stage).toBe("unknown");
  await expect(resend(rpc, fresh, w.user, expired)).rejects.toThrow("expired");
  expect(state.sent.length).toBe(2);
  expect(w.prompts()).toBe(1);
  const cancel = await prepareReturn(
    rpc,
    config,
    params.owner,
    initial.address,
  );
  expect(cancel.action.kind).toBe("cancel");
  expect(cancel.maximumDebitLamports).toBe("5000");
  expect(
    await submitOrder(rpc, fresh, w.user, cancel).catch(() => null),
  ).toBeNull();
  state.height = "120";
  const stopped = await submitOrder(rpc, fresh, w.user, cancel);
  expect(stopped.stage).toBe("submitted");
  state.status = { slot: "100", confirmationStatus: "confirmed", err: null };
  state.raw = landed(stopped);
  expect((await reconcile(rpc, fresh, stopped)).stage).toBe("unknown");
  state.latest.accounting.lifecycle = "cancelled";
  expect((await reconcile(rpc, fresh, stopped)).stage).toBe("confirmed");
});
test("storage failure, modified messages, stale accounts and rejected simulations stop before broadcast", async () => {
  const { rpc, state } = simulation(),
    { db } = journal(),
    w = wallet(),
    o = await order(rpc);
  const bad: Journal = {
    list: async () => [],
    record: async () => {
      throw Error("Quota exceeded");
    },
    update: async (e) => e,
  };
  await expect(submitOrder(rpc, bad, w.user, o)).rejects.toThrow(
    "Quota exceeded",
  );
  await expect(
    submitOrder(
      rpc,
      db,
      {
        ...w.user,
        sign: async () => {
          const forged = await compose(rpc, o.action, key("different"));
          forged.sign([owner]);
          return forged.serialize();
        },
      },
      o,
    ),
  ).rejects.toThrow("changed");
  const edited = structuredClone(o);
  edited.unsigned[edited.unsigned.length - 1] ^= 1;
  await expect(submitOrder(rpc, db, w.user, edited)).rejects.toThrow("changed");
  await expect(
    submitOrder(rpc, db, w.user, {
      ...o,
      reviewed: funding(params, "quoted", Date.now() - 6000),
    }),
  ).rejects.toThrow("expired");
  await expect(
    submitOrder(
      rpc,
      db,
      {
        ...w.user,
        sign: async (bytes) => {
          const s = await w.user.sign(bytes);
          w.switch();
          return s;
        },
      },
      o,
    ),
  ).rejects.toThrow("changed");
  rpc.simulate = async () => ({
    contextSlot: "101",
    logs: [],
    err: { InstructionError: [2, "Custom"] },
    unitsConsumed: null,
  });
  await expect(submitOrder(rpc, db, wallet().user, o)).rejects.toThrow(
    "Simulation",
  );
  expect(state.sent.length).toBe(0);
  expect(await db.list(params.owner)).toEqual([]);
});
test("an interrupted prepared send stays durable and cannot count a failed transaction as a fill", async () => {
  const { rpc, state } = simulation(),
    { db, restart } = journal(),
    w = wallet();
  const interrupted: Journal = {
    list: (o) => db.list(o),
    record: (e) => db.record(e),
    update: async () => {
      throw Error("Interrupted");
    },
  };
  await expect(
    submitOrder(rpc, interrupted, w.user, await order(rpc)),
  ).rejects.toThrow("Interrupted");
  const fresh = restart(),
    [recovered] = await fresh.list(params.owner);
  expect(recovered.stage).toBe("prepared");
  expect(state.sent.length).toBe(0);
  const pending = await resend(rpc, fresh, w.user, recovered, async () =>
    funding(params, "quoted"),
  );
  expect(state.sent.length).toBe(1);
  state.status = {
    slot: "100",
    confirmationStatus: "confirmed",
    err: "denied",
  };
  state.raw = landed(pending, {
    err: "denied",
    logMessages: ["misleading success"],
  });
  expect((await reconcile(rpc, fresh, pending)).stage).toBe("unknown");
  state.status.confirmationStatus = "finalized";
  expect((await reconcile(rpc, fresh, pending)).stage).toBe("failed");
  expect(w.prompts()).toBe(1);
});
test("owner recovery accounts for the full actual vault including donations and verifies closure", async () => {
  const { rpc, state } = simulation(),
    { db } = journal();
  state.latest.accounting.lifecycle = "cancelled";
  const e = await submitOrder(
    rpc,
    db,
    wallet().user,
    await order(rpc, {
      kind: "recover",
      mandate: state.latest,
      registry: config.registry,
      index: 0,
      amount: "500000001",
    }),
  );
  state.status = { slot: "100", confirmationStatus: "finalized", err: null };
  const pre = [token(e, initial, 0, initial.address, "500000045")],
    post = [token(e, initial, 0, params.owner, "500000045")];
  const balances: string[] = ["49995000"];
  balances[parseInt(pre[0].accountIndex, 10)] = "1";
  state.raw = landed(e, {
    preTokenBalances: pre,
    postTokenBalances: post,
    postBalances: balances,
  });
  expect((await reconcile(rpc, db, e)).stage).toBe("unknown");
  balances[parseInt(pre[0].accountIndex, 10)] = "0";
  const settled = await reconcile(rpc, db, e);
  expect(settled.stage).toBe("finalized");
  expect(settled.returned).toBe("500000045");
});

async function stoppedAfterWrite(
  action: Action = { kind: "cancel", mandate: initial },
) {
  const { rpc, state } = simulation(),
    { db, restart } = journal(),
    w = wallet();
  const interrupted: Journal = {
    list: (o) => db.list(o),
    record: (e) => db.record(e),
    update: async () => {
      throw Error("Process ended");
    },
  };
  const reviewed = await order(rpc, action);
  await expect(submitOrder(rpc, interrupted, w.user, reviewed)).rejects.toThrow(
    "Process ended",
  );
  const [entry] = await restart().list(params.owner);
  expect(entry.stage).toBe("prepared");
  expect(entry.submittedAt).toBeNull();
  expect(state.sent).toHaveLength(0);
  return { rpc, state, w, db: restart(), restart, entry, reviewed };
}

test("an unsent cancellation lapses only past finalized validity with no status or finalized transaction", async () => {
  const { entry, rpc, state, db, restart, w, reviewed } =
    await stoppedAfterWrite();
  const reads: unknown[] = [];
  const request = rpc.request;
  rpc.request = async (method, args) => {
    reads.push([method, args]);
    return request(method, args);
  };
  rpc.getSignatureStatus = async (signature) => {
    reads.push(["history", signature]);
    return null;
  };
  state.height = "250";
  expect((await reconcile(rpc, db, entry)).stage).toBe("prepared");
  expect(blocks(await db.list(params.owner), entry.action)).toBeTrue();
  reads.length = 0;
  state.height = "251";
  const lapsed = await reconcile(rpc, db, entry);
  expect(reads).toEqual([
    ["getBlockHeight", [{ commitment: "finalized" }]],
    ["history", entry.signature],
    [
      "getTransaction",
      [
        entry.signature,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ],
    ],
  ]);
  expect(lapsed).toEqual({
    ...entry,
    stage: "lapsed",
    updatedAt: lapsed.updatedAt,
    lapsedAtFinalizedHeight: "251",
  });
  expect((await restart().list(params.owner))[0]).toEqual(lapsed);
  expect(blocks([lapsed], entry.action)).toBeFalse();
  await expect(resend(rpc, db, w.user, entry)).rejects.toThrow(
    "no longer pending",
  );
  expect(w.prompts()).toBe(1);
  expect(state.sent).toHaveLength(0);
  const nextHash = key("next-block"),
    fresh = {
      ...reviewed,
      blockhash: nextHash,
      lastValidBlockHeight: "410",
      unsigned: (await compose(rpc, entry.action, nextHash)).serialize(),
    };
  const next = await submitOrder(rpc, restart(), w.user, fresh);
  expect(next.signature).not.toBe(entry.signature);
  expect(state.sent).toHaveLength(1);
  expect(w.prompts()).toBe(2);
  expect(await db.list(params.owner)).toHaveLength(2);
});

test("a recovery interruption remains blocked if final history is unavailable or has any evidence", async () => {
  const m = structuredClone(initial);
  m.accounting.lifecycle = "cancelled";
  const action: Action = {
    kind: "recover",
    index: 0,
    mandate: m,
    registry: config.registry,
    amount: "500000001",
  };
  const { entry, rpc, state, db } = await stoppedAfterWrite(action);
  state.height = "251";
  const request = rpc.request;
  rpc.request = async (method, args) => {
    if (method === "getTransaction") throw Error("RPC timed out");
    return request(method, args);
  };
  expect((await reconcile(rpc, db, entry)).stage).toBe("prepared");
  expect(blocks(await db.list(params.owner), action)).toBeTrue();
  rpc.request = request;
  state.raw = landed(entry);
  const seen = await reconcile(rpc, db, entry);
  expect(seen.stage).toBe("unknown");
  state.raw = null;
  expect((await reconcile(rpc, db, seen)).stage).toBe("unknown");
  expect(blocks(await db.list(params.owner), action)).toBeTrue();
  const other = await stoppedAfterWrite(action);
  other.state.height = "251";
  other.state.status = {
    slot: "100",
    confirmationStatus: "processed",
    err: null,
  };
  expect((await reconcile(other.rpc, other.db, other.entry)).stage).toBe(
    "unknown",
  );
  expect(blocks(await other.db.list(params.owner), action)).toBeTrue();
  const clean = await stoppedAfterWrite(action);
  clean.state.height = "251";
  expect((await reconcile(clean.rpc, clean.db, clean.entry)).stage).toBe(
    "lapsed",
  );
  expect(blocks(await clean.db.list(params.owner), action)).toBeFalse();
});

test("competing tabs cannot race lapse against a durable send, in either order", async () => {
  const first = await stoppedAfterWrite();
  first.state.height = "251";
  const request = first.rpc.request;
  first.rpc.request = async (method, args) => {
    if (method === "getTransaction") {
      const tab = first.restart();
      await tab.update(first.entry, {
        stage: "submitted",
        submittedAt: Date.now(),
        slot: null,
        returned: null,
      });
    }
    return request(method, args);
  };
  const sent = await reconcile(first.rpc, first.db, first.entry);
  expect(sent.stage).toBe("submitted");
  expect((await reconcile(first.rpc, first.db, sent)).stage).toBe("unknown");
  expect(
    blocks(await first.db.list(params.owner), first.entry.action),
  ).toBeTrue();
  const second = await stoppedAfterWrite();
  const delayed: Journal = {
    list: (o) => second.db.list(o),
    record: (e) => second.db.record(e),
    update: async (e, u) => {
      second.state.height = "251";
      const lapsed = await reconcile(
        second.rpc,
        second.restart(),
        second.entry,
      );
      expect(lapsed.stage).toBe("lapsed");
      return second.db.update(e, u);
    },
  };
  const prevented = await resend(
    second.rpc,
    delayed,
    second.w.user,
    second.entry,
  );
  expect(prevented.stage).toBe("lapsed");
  expect(second.state.sent).toHaveLength(0);
  await expect(
    second.db.update(
      { ...second.entry, lastValidBlockHeight: "249" },
      {
        stage: "lapsed",
        submittedAt: null,
        slot: null,
        returned: null,
        lapsedAtFinalizedHeight: "250",
      },
    ),
  ).rejects.toThrow("changed");
});

test("wallet response after last valid height stays prepared until proven unsent", async () => {
  const { rpc, state } = simulation(),
    { db, restart } = journal(),
    w = wallet();
  const o = await order(rpc, { kind: "cancel", mandate: initial });
  state.height = "249";
  const delayed = {
    ...w.user,
    sign: async (bytes: Uint8Array) => {
      const signed = await w.user.sign(bytes);
      state.height = "251";
      return signed;
    },
  };
  await expect(submitOrder(rpc, db, delayed, o)).rejects.toThrow(
    "expired before broadcast",
  );
  const [entry] = await restart().list(params.owner);
  expect(entry.stage).toBe("prepared");
  expect(entry.submittedAt).toBeNull();
  expect(state.sent).toHaveLength(0);
  expect(w.prompts()).toBe(1);
  expect(blocks([entry], o.action)).toBeTrue();
  expect((await reconcile(rpc, restart(), entry)).stage).toBe("lapsed");
  expect(blocks(await db.list(params.owner), o.action)).toBeFalse();
});

test("missing status is resolved only by matching finalized history, movement and native debit", async () => {
  for (const timeout of [false, true]) {
    const { rpc, state } = simulation(),
      { db, restart } = journal(),
      w = wallet();
    state.failSend = timeout;
    const entry = await submitOrder(
      rpc,
      db,
      w.user,
      await order(rpc, { kind: "cancel", mandate: initial }),
    );
    expect(entry.stage).toBe(timeout ? "unknown" : "submitted");
    state.height = "340";
    state.latest.accounting.lifecycle = "cancelled";
    const tx = landed(entry);
    for (const bad of [
      { ...tx, slot: "99" },
      { ...tx, slot: "not-a-slot" },
      { ...tx, transaction: ["not-the-message", "base64"] },
      landed(entry, { fee: "5001" }),
      landed(entry, { postBalances: ["49994999"] }),
      landed(entry, { err: undefined }),
      null,
    ]) {
      state.raw = bad;
      const current = await reconcile(rpc, restart(), entry);
      expect(current.stage).toBe("unknown");
      expect(blocks([current], entry.action)).toBeTrue();
    }
    state.raw = tx;
    const [prior] = await db.list(params.owner);
    const final = timeout
      ? await resend(rpc, db, w.user, prior)
      : await reconcile(rpc, db, prior);
    expect(final.stage).toBe("finalized");
    expect(final.slot).toBe("100");
    expect(state.sent).toHaveLength(1);
    expect(w.prompts()).toBe(1);
  }
});
test("a missing signature status can also resolve a finalized rejection with its exact fee", async () => {
  const { rpc, state } = simulation(),
    { db } = journal(),
    w = wallet();
  const e = await submitOrder(rpc, db, w.user, await order(rpc));
  state.raw = landed(e, { err: "rejected", postBalances: ["49994999"] });
  expect((await reconcile(rpc, db, e)).stage).toBe("unknown");
  state.raw = landed(e, { err: "rejected" });
  expect((await reconcile(rpc, db, e)).stage).toBe("failed");
  expect(state.sent).toHaveLength(1);
});
test("stale-on-return approvals must refresh without replacing the signature or dropping waiting consent", async () => {
  for (const acknowledged of [false, true]) {
    const { rpc, state } = simulation(),
      { db, restart } = journal(),
      w = wallet();
    const o = await order(rpc);
    if (acknowledged) o.reviewed = funding(params, "waiting");
    let refreshes = 0;
    const slow = {
      ...w.user,
      sign: async (bytes: Uint8Array) => {
        const signed = await w.user.sign(bytes);
        o.reviewed!.plan.result.snapshot!.fetchedAt -= 6000;
        return signed;
      },
    };
    const refresh = async () => {
      refreshes++;
      return funding(params, "waiting");
    };
    const submitted = submitOrder(rpc, db, slow, o, { acknowledged, refresh });
    if (acknowledged) {
      const sent = await submitted;
      expect(sent.stage).toBe("submitted");
      expect(sent.waitingAcknowledged).toBe(true);
      expect(state.sent).toHaveLength(1);
      expect(refreshes).toBe(1);
    } else {
      await expect(submitted).rejects.toThrow("wait unused");
      const [entry] = await restart().list(params.owner);
      expect(entry.stage).toBe("prepared");
      expect(state.sent).toHaveLength(0);
      await expect(resend(rpc, db, w.user, entry, refresh)).rejects.toThrow(
        "wait unused",
      );
      await expect(
        resend(rpc, db, w.user, entry, async () =>
          funding(params, "quoted", Date.now() - 7000),
        ),
      ).rejects.toThrow("expired");
      await expect(
        resend(rpc, db, w.user, entry, async () =>
          funding(params, "incomplete"),
        ),
      ).rejects.toThrow("incomplete");
      await expect(
        resend(rpc, db, w.user, entry, async () => ({
          ...funding(params, "quoted"),
          feeLamports: "5001",
        })),
      ).rejects.toThrow("cost");
      expect(state.sent).toHaveLength(0);
      const replay = await resend(rpc, db, w.user, entry, async () =>
        funding(params, "quoted"),
      );
      expect(replay.signature).toBe(entry.signature);
      expect(base64.encode(state.sent[0])).toBe(entry.signedBase64);
    }
    expect(w.prompts()).toBe(1);
  }
});
