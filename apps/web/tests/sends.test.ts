import { test, expect } from "bun:test";
import "fake-indexeddb/auto";
import { funding } from "./flows";
import { base64 } from "@scure/base";
import {
  ATA_PROGRAM,
  TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
  SOURCE_INDICES,
  type MandateView,
} from "@foliocash/contracts";
import {
  decodeTransaction,
  deriveAta,
  encodeMandate,
  encodeRegistry,
  verifySignedTransaction,
  type SignatureStatus,
} from "@foliocash/sdk";
import { lookupFixture, lookup } from "../../../packages/sdk/tests/fixtures";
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
  verifyCreate,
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
      : {
          maximumDebitLamports: action.kind === "recover" ? "2005000" : "5000",
        }),
  };
}
function token(
  tx: Entry,
  m: MandateView,
  index: 0 | 1 | 2 | "cash",
  holder: string,
  amount: string,
) {
  const mint =
    index === "cash"
      ? config.registry.settlementMint
      : config.registry.sources[index].mint;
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
    uiTokenAmount: { amount, decimals: "6" },
  };
}
function landed(entry: Entry, meta: Record<string, unknown> = {}) {
  const { message } = decodeTransaction(base64.decode(entry.signedBase64));
  const loaded =
    message.version === 0 && message.addressTableLookups.length
      ? message.resolveAddressTableLookups([lookup(config.registry)])
      : { writable: [], readonly: [] };
  const keys = [
    ...message.staticAccountKeys,
    ...loaded.writable,
    ...loaded.readonly,
  ].map((k) => k.toBase58());
  const preBalances = keys.map(() => "2000000");
  preBalances[0] = "50000000";
  const postBalances = preBalances.slice();
  if (!meta.err && entry.action.kind === "create") {
    const address = mandate(
      entry.action.config.registry,
      entry.action.params,
    ).address;
    preBalances[keys.indexOf(address)] = "0";
    postBalances[keys.indexOf(address)] = "3000000";
  }
  if (!meta.err && entry.action.kind === "recover") {
    const mint = entry.action.registry.sources[entry.action.index].mint;
    postBalances[keys.indexOf(deriveAta(entry.action.mandate.address, mint))] =
      "0";
    preBalances[keys.indexOf(deriveAta(entry.owner, mint))] = "0";
  }
  postBalances[0] = String(
    BigInt(preBalances[0]) -
      BigInt(entry.feeLamports) -
      postBalances.reduce(
        (sum, v, i) => sum + BigInt(v) - BigInt(preBalances[i]),
        0n,
      ),
  );
  return {
    slot: "100",
    meta: {
      err: null,
      fee: entry.feeLamports,
      preBalances,
      postBalances,
      preTokenBalances: [] as ReturnType<typeof token>[],
      postTokenBalances: [] as ReturnType<typeof token>[],
      loadedAddresses: {
        writable: loaded.writable.map((k) => k.toBase58()),
        readonly: loaded.readonly.map((k) => k.toBase58()),
      },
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
    postTokenBalances: [
      ...SOURCE_INDICES.flatMap((i) => [
        token(e, initial, i, params.owner, "0"),
        token(e, initial, i, initial.address, "500000000"),
      ]),
      token(e, initial, "cash", otherWallet, "0"),
    ],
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
  pre.push(token(entry, initial, "cash", params.owner, "9007199254740993"));
  post.push(token(entry, initial, "cash", params.owner, "9007199254740993"));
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
async function protectedOrder(rpc: BrowserRpc) {
  const request = structuredClone(params);
  request.terms.caps[2] = "0";
  request.terms.floors[2] = { num: "0", den: "1" };
  const table = lookupFixture(config.registry);
  const launch = structuredClone(config);
  launch.registry.clientMetadata = { lookupTableAddress: table.address };
  const original = rpc.getAccount;
  rpc.getAccount = async (address, options) => {
    if (address === table.address) return table;
    if (address === request.owner)
      return {
        ...account(request.owner, new Uint8Array(), SYSTEM_PROGRAM),
        lamports: "50000000",
      };
    return original(address, options);
  };
  rpc.getMultipleAccounts = async (keys) => ({
    contextSlot: "100",
    accounts: keys.map((k) => {
      if (k === config.registry.address)
        return account(
          k,
          encodeRegistry(config.registry),
          config.registry.programAddress,
        );
      if (
        [config.registry.programAddress, TOKEN_PROGRAM, ATA_PROGRAM].includes(k)
      )
        return {
          ...account(k, new Uint8Array(), SYSTEM_PROGRAM),
          executable: true,
        };
      const data = new Uint8Array(82);
      data[44] = 6;
      data[45] = 1;
      return account(k, data);
    }),
  });
  const call = rpc.request;
  rpc.request = async (method, args) => {
    if (method === "getMinimumBalanceForRentExemption")
      return args?.[0] === 388 ? "3000000" : "2000000";
    return call(method, args);
  };
  const tx = await compose(
    rpc,
    {
      kind: "create",
      params: request,
      config: launch,
      lookupTableAddress: table.address,
    },
    blockhash,
  );
  return verifyCreate(rpc, launch, request, {
    ...funding(request, "quoted"),
    transactionBase64: base64.encode(tx.serialize()),
    lookupTableAddress: table.address,
  });
}
test("a new creation keeps the quoted rent through restart and checks cash, protected tokens, loaded addresses and every lamport", async () => {
  const { rpc, state } = simulation(),
    { db, restart } = journal(),
    w = wallet();
  const order = await protectedOrder(rpc);
  expect(order.action).toMatchObject({
    kind: "create",
    ataRentLamports: "2000000",
  });
  await submitOrder(rpc, db, w.user, order);
  const [entry] = await restart().list(params.owner);
  expect(entry.action).toEqual(order.action);
  if (entry.action.kind !== "create") throw Error("Expected create action");
  for (const alter of ["1999999", undefined]) {
    const action = { ...entry.action };
    if (alter) action.ataRentLamports = alter;
    else delete action.ataRentLamports;
    await expect(
      db.update(
        { ...entry, action },
        {
          stage: "unknown",
          slot: null,
          returned: null,
          submittedAt: entry.submittedAt,
        },
      ),
    ).rejects.toThrow("changed");
    const extra = {
      stage: "unknown" as const,
      slot: null,
      returned: null,
      submittedAt: entry.submittedAt,
      action,
      maximumDebitLamports: "9999999999",
    };
    const changed = await db.update(entry, extra);
    expect(changed.action).toEqual(order.action);
    expect(changed.maximumDebitLamports).toBe(order.maximumDebitLamports);
  }
  state.latest = mandate(config.registry, entry.action.params);
  const m = state.latest;
  const pre = [
    token(entry, m, "cash", m.recipient, "9007199254740993"),
    token(entry, m, 0, m.owner, "500000000"),
    token(entry, m, 1, m.owner, "500000000"),
    token(entry, m, 1, m.address, "13"),
    token(entry, m, 2, m.owner, "500000000"),
    token(entry, m, 2, m.address, "17"),
  ];
  const post = structuredClone(pre);
  post[1].uiTokenAmount.amount = "0";
  post[2].uiTokenAmount.amount = "0";
  post[3].uiTokenAmount.amount = "500000013";
  post.push(token(entry, m, 0, m.address, "500000000"));
  const tx = landed(entry, { preTokenBalances: pre, postTokenBalances: post });
  const keys = decodeTransaction(state.sent[0]).message.staticAccountKeys.map(
    (k) => k.toBase58(),
  );
  const record = keys.indexOf(m.address);
  const funded = Number(post[6].accountIndex);
  const loaded = keys.length;
  expect(tx.meta.loadedAddresses.readonly.length).toBeGreaterThan(1);
  // Partially funded system addresses need only the rent shortfall.
  tx.meta.preBalances[record] = "7500";
  tx.meta.preBalances[funded] = "2500";
  tx.meta.postBalances[0] = "45005000";
  type Patch = (meta: typeof tx.meta) => void;
  const invalid: Patch[] = [
    (v) => {
      v.postTokenBalances[0].uiTokenAmount.amount = "9007199254740992";
    },
    (v) => {
      v.postTokenBalances.shift();
    },
    (v) => {
      v.postTokenBalances[4].uiTokenAmount.amount = "499999999";
      v.postTokenBalances[5].uiTokenAmount.amount = "18";
    },
    (v) => {
      v.postTokenBalances.splice(5, 1);
    },
    (v) => {
      v.postTokenBalances.push(v.postTokenBalances[1]);
    },
    (v) => {
      v.postTokenBalances[2].uiTokenAmount.decimals = "7";
    },
    (v) => {
      v.preBalances.pop();
    },
    (v) => {
      v.postBalances.pop();
    },
    (v) => {
      v.loadedAddresses.readonly.reverse();
    },
    (v) => {
      v.loadedAddresses.readonly.pop();
    },
    (v) => {
      v.postBalances[loaded] = "2000001";
      v.postBalances[0] = "45004999";
    },
    (v) => {
      v.postBalances[record] = "2999999";
      v.postBalances[funded] = "2000001";
    },
    (v) => {
      v.postBalances[0] = "45005001";
    },
    (v) => {
      v.fee = "4999";
      v.postBalances[0] = "45005001";
    },
  ];
  // Recover from finalized history without a matching signature-status row.
  for (const change of invalid) {
    const mutated = structuredClone(tx);
    change(mutated.meta);
    state.raw = mutated;
    const seen = await reconcile(rpc, restart(), entry);
    expect(seen.stage, String(change)).toBe("unknown");
    expect(seen.action).toEqual(order.action);
    expect(blocks([seen], entry.action)).toBeTrue();
  }
  state.raw = tx;
  m.accounting.raised = "1";
  expect((await reconcile(rpc, db, entry)).stage).toBe("unknown");
  m.accounting.sequence = "1";
  m.accounting.spent[0] = "1";
  expect((await reconcile(rpc, db, entry)).stage).toBe("finalized");
  expect((await restart().list(entry.owner))[0].action).toEqual(order.action);
  expect(state.sent).toHaveLength(1);
  expect(w.prompts()).toBe(1);
});

test("older creation entries reconcile new ATAs and absent protected accounts without a fresh fee quote", async () => {
  const { rpc, state } = simulation(),
    { db, restart } = journal(),
    w = wallet();
  const request = structuredClone(params);
  request.terms.caps[2] = "0";
  request.terms.floors[2] = { num: "0", den: "1" };
  const approval = await order(rpc, {
    kind: "create",
    params: request,
    config,
    lookupTableAddress: null,
  });
  await submitOrder(rpc, db, w.user, approval);
  const [entry] = await restart().list(request.owner);
  expect("ataRentLamports" in entry.action).toBeFalse();
  const m = (state.latest = mandate(config.registry, request));
  const pre = ([0, 1] as const).map((i) =>
    token(entry, m, i, m.owner, "500000000"),
  );
  const post = [
    ...([0, 1] as const).flatMap((i) => [
      token(entry, m, i, m.owner, "0"),
      token(entry, m, i, m.address, "500000000"),
    ]),
    token(entry, m, "cash", m.recipient, "0"),
  ];
  const tx = landed(entry, { preTokenBalances: pre, postTokenBalances: post });
  for (const index of [1, 3, 4])
    tx.meta.preBalances[Number(post[index].accountIndex)] = "0";
  tx.meta.postBalances[0] = "40995000";
  const altered = structuredClone(tx);
  altered.meta.postBalances[Number(post[1].accountIndex)] = "1999999";
  altered.meta.postBalances[0] = "40995001";
  state.raw = altered;
  expect((await reconcile(rpc, db, entry)).stage).toBe("unknown");
  state.raw = tx;
  expect((await reconcile(rpc, db, entry)).stage).toBe("finalized");
  expect(state.sent).toHaveLength(1);
  expect(w.prompts()).toBe(1);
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
    err: "AccountInUse",
  };
  state.raw = landed(pending, {
    err: "AccountInUse",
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
  const tx = landed(e, {
    preTokenBalances: pre,
    postTokenBalances: post,
  });
  const balances = tx.meta.postBalances;
  balances[parseInt(pre[0].accountIndex, 10)] = "1";
  state.raw = tx;
  expect((await reconcile(rpc, db, e)).stage).toBe("unknown");
  balances[parseInt(pre[0].accountIndex, 10)] = "0";
  const settled = await reconcile(rpc, db, e);
  expect(settled.stage).toBe("finalized");
  expect(settled.returned).toBe("500000045");
});

test("recovery of a donated balance returns all vault rent to the owner and preserves historical accounting", async () => {
  const { rpc, state } = simulation(),
    { db, restart } = journal(),
    w = wallet();
  state.latest.accounting = {
    lifecycle: "cancelled",
    sequence: "1",
    raised: "99",
    spent: ["100", "0", "0"],
  };
  const e = await submitOrder(
    rpc,
    db,
    w.user,
    await order(rpc, {
      kind: "recover",
      mandate: state.latest,
      registry: config.registry,
      index: 1,
      amount: "5",
    }),
  );
  const source = token(e, initial, 1, initial.address, "7");
  const destination = token(e, initial, 1, params.owner, "42");
  const tx = landed(e, {
    preTokenBalances: [source, destination],
    postTokenBalances: [token(e, initial, 1, params.owner, "49")],
  });
  const walletIndex = Number(destination.accountIndex);
  tx.meta.preBalances[walletIndex] = "2000000";
  tx.meta.preBalances[Number(source.accountIndex)] = "2200000";
  tx.meta.postBalances[0] = "52195000";
  type Patch = (meta: typeof tx.meta) => void;
  const invalid: Patch[] = [
    (v) => {
      v.preBalances[0] = "4999";
      v.postBalances[0] = "2199999";
    },
    (v) => {
      v.postBalances[0] = "52194999";
    },
    (v) => {
      v.postBalances[walletIndex] = "2000001";
      v.postBalances[0] = "52194999";
    },
    (v) => {
      v.postTokenBalances[0].uiTokenAmount.amount = "48";
    },
    (v) => {
      v.postTokenBalances[0].owner = otherWallet;
    },
    (v) => {
      v.postTokenBalances.push({
        ...source,
        uiTokenAmount: { amount: "0", decimals: "6" },
      });
    },
    (v) => {
      v.postBalances[Number(source.accountIndex)] = "1";
      v.postBalances[0] = "52194999";
    },
    (v) => {
      v.preBalances[walletIndex] = "0";
    },
  ];
  for (const change of invalid) {
    const mutated = structuredClone(tx);
    change(mutated.meta);
    state.raw = mutated;
    expect((await reconcile(rpc, restart(), e)).stage, String(change)).toBe(
      "unknown",
    );
  }
  state.raw = tx;
  state.latest.accounting.raised = "100";
  expect((await reconcile(rpc, db, e)).stage).toBe("unknown");
  state.latest.accounting.raised = "99";
  expect(await reconcile(rpc, restart(), e)).toMatchObject({
    stage: "finalized",
    returned: "7",
  });
  expect(state.sent).toHaveLength(1);
  expect(w.prompts()).toBe(1);
});

test("a later cancellation may follow expired recovery without changing any historical totals or approval terms", async () => {
  const { rpc, state } = simulation(),
    { db, restart } = journal(),
    w = wallet();
  const snapshot = structuredClone(initial);
  snapshot.accounting = {
    lifecycle: "active",
    sequence: "1",
    raised: "99",
    spent: ["100", "0", "0"],
  };
  const entry = await submitOrder(
    rpc,
    db,
    w.user,
    await order(rpc, {
      kind: "recover",
      mandate: snapshot,
      registry: config.registry,
      index: 1,
      amount: "42",
    }),
  );
  const tx = landed(entry, {
    preTokenBalances: [token(entry, snapshot, 1, snapshot.address, "42")],
    postTokenBalances: [token(entry, snapshot, 1, snapshot.owner, "42")],
  });
  const later = structuredClone(snapshot);
  later.accounting.lifecycle = "cancelled";
  state.latest = later;
  const expiry = snapshot.terms.expiresAtUnixSeconds;
  // Older history can omit estimated blockTime. The program checks Clock.
  state.raw = tx;
  const changes: ((m: MandateView) => void)[] = [
    (m) => {
      m.accounting.sequence = "2";
    },
    (m) => {
      m.accounting.raised = "100";
    },
    (m) => {
      m.accounting.spent[0] = "101";
    },
    (m) => {
      m.terms.target = "749999999";
    },
    (m) => {
      m.terms.expiresAtUnixSeconds = String(BigInt(expiry) - 1n);
    },
    (m) => {
      m.accounting.lifecycle = "completed";
      m.accounting.raised = m.terms.target;
    },
  ];
  for (const change of changes) {
    state.latest = structuredClone(later);
    change(state.latest);
    expect((await reconcile(rpc, restart(), entry)).stage, String(change)).toBe(
      "unknown",
    );
  }
  state.latest = later;
  expect(await reconcile(rpc, restart(), entry)).toMatchObject({
    stage: "finalized",
    returned: "42",
  });
  expect(w.prompts()).toBe(1);
  expect(state.sent).toHaveLength(1);
});

test("a raced fill can precede cancellation but unexplained cash, a missing debit or another native transfer cannot", async () => {
  const { rpc, state } = simulation(),
    { db } = journal();
  const entry = await submitOrder(
    rpc,
    db,
    wallet().user,
    await prepareReturn(rpc, config, params.owner, initial.address),
  );
  const tx = landed(entry);
  state.raw = tx;
  state.latest.accounting = {
    lifecycle: "cancelled",
    sequence: "0",
    raised: "99",
    spent: ["0", "0", "0"],
  };
  expect((await reconcile(rpc, db, entry)).stage).toBe("unknown");
  state.latest.accounting.sequence = "1";
  expect((await reconcile(rpc, db, entry)).stage).toBe("unknown");
  state.latest.accounting.spent[0] = "100";
  const redistributed = structuredClone(tx);
  redistributed.meta.postBalances[1] = "1999999";
  redistributed.meta.postBalances[2] = "2000001";
  state.raw = redistributed;
  expect((await reconcile(rpc, db, entry)).stage).toBe("unknown");
  state.raw = tx;
  expect((await reconcile(rpc, db, entry)).stage).toBe("finalized");
});

test("failed recovery binds both sides to the signed source and destination even when a closed vault has no token rows", async () => {
  const { rpc, state } = simulation(),
    { db, restart } = journal(),
    w = wallet();
  state.latest.accounting.lifecycle = "cancelled";
  const entry = await submitOrder(
    rpc,
    db,
    w.user,
    await order(rpc, {
      kind: "recover",
      mandate: state.latest,
      registry: config.registry,
      index: 1,
      amount: "5",
    }),
  );
  const err = { InstructionError: ["2", { Custom: "6107" }] };
  const vault = token(entry, initial, 1, initial.address, "5");
  const destination = token(entry, initial, 1, params.owner, "8");
  for (const row of [
    { ...vault, owner: otherWallet },
    { ...vault, mint: config.registry.sources[0].mint },
    { ...destination, owner: otherWallet },
    { ...destination, mint: config.registry.settlementMint },
    { ...vault, accountIndex: destination.accountIndex },
    { ...vault, accountIndex: "0" },
  ]) {
    state.raw = landed(entry, {
      err,
      preTokenBalances: [row],
      postTokenBalances: [row],
    });
    const pending = await reconcile(rpc, restart(), entry);
    expect(pending.stage).toBe("unknown");
    expect(blocks([pending], entry.action)).toBeTrue();
  }
  for (const rows of [
    {
      preTokenBalances: [vault, destination],
      postTokenBalances: [destination],
    },
    {
      preTokenBalances: [destination],
      postTokenBalances: [vault, destination],
    },
    {
      preTokenBalances: [vault],
      postTokenBalances: [
        { ...vault, uiTokenAmount: { amount: "4", decimals: "6" } },
      ],
    },
  ]) {
    state.raw = landed(entry, { err, ...rows });
    expect((await reconcile(rpc, db, entry)).stage).toBe("unknown");
  }
  const tx = landed(entry, {
    err,
    preTokenBalances: [destination],
    postTokenBalances: [destination],
  });
  tx.meta.preBalances[Number(vault.accountIndex)] = "0";
  tx.meta.postBalances[Number(vault.accountIndex)] = "0";
  state.raw = tx;
  const resolved = await reconcile(rpc, restart(), entry);
  expect(resolved.stage).toBe("failed");
  expect(blocks([resolved], entry.action)).toBeFalse();
  expect(w.prompts()).toBe(1);
  expect(state.sent).toHaveLength(1);
});

test("a failed owner transaction needs matching final errors and complete rollback except the exact fee", async () => {
  const { rpc, state } = simulation(),
    { db, restart } = journal(),
    w = wallet();
  const entry = await submitOrder(rpc, db, w.user, await order(rpc));
  const err = { InstructionError: ["2", { Custom: "6107" }] };
  state.status = { slot: "100", confirmationStatus: "finalized", err };
  const held = token(entry, initial, 0, params.owner, "500000000");
  const cash = token(entry, initial, "cash", params.owner, "100");
  const tx = landed(entry, {
    err,
    status: { Err: err },
    preTokenBalances: [held, cash],
    postTokenBalances: [cash, held],
  });
  const change = [...tx.meta.postBalances];
  change[1] = "1999999";
  change[2] = "2000001";
  for (const patch of [
    { err: "AccountInUse", status: { Err: "AccountInUse" } },
    { status: { Ok: null } },
    { postBalances: change },
    { postTokenBalances: [cash] },
    { postTokenBalances: [held, { ...cash, owner: otherWallet }] },
    {
      preTokenBalances: [{ ...cash, owner: otherWallet }],
      postTokenBalances: [{ ...cash, owner: otherWallet }],
    },
    {
      postTokenBalances: [
        held,
        { ...cash, uiTokenAmount: { amount: "101", decimals: "6" } },
      ],
    },
    { preTokenBalances: undefined, postTokenBalances: undefined },
  ]) {
    state.raw = { ...tx, meta: { ...tx.meta, ...patch } };
    const seen = await reconcile(rpc, restart(), entry);
    expect(seen.stage).toBe("unknown");
    expect(blocks([seen], entry.action)).toBeTrue();
  }
  state.status = null;
  const { message } = decodeTransaction(state.sent[0]);
  for (const malformed of [
    false,
    {},
    "invalid",
    { Error: "x", Other: "y" },
    "Success",
    { Ok: null },
    { InstructionError: null },
    { InstructionError: ["2", "BogusInstructionFailure"] },
    { InstructionError: ["2", { Custom: "4294967296" }] },
    { InstructionError: ["2", { Custom: 6107 }] },
    { InstructionError: ["02", { Custom: "6107" }] },
    {
      InstructionError: [
        String(message.compiledInstructions.length),
        "InvalidArgument",
      ],
    },
    {
      InsufficientFundsForRent: {
        account_index: String(message.staticAccountKeys.length),
      },
    },
  ]) {
    state.raw = landed(entry, { err: malformed });
    expect((await reconcile(rpc, db, entry)).stage).toBe("unknown");
  }
  state.raw = tx;
  const failed = await reconcile(rpc, restart(), entry);
  expect(failed.stage).toBe("failed");
  expect(blocks([failed], entry.action)).toBeFalse();
  expect(w.prompts()).toBe(1);
  expect(state.sent).toHaveLength(1);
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
  state.raw = landed(e, { err: "AccountInUse", postBalances: ["49994999"] });
  expect((await reconcile(rpc, db, e)).stage).toBe("unknown");
  state.raw = landed(e, { err: "AccountInUse" });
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
