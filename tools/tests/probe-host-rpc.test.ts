import { expect, test } from "bun:test";
import { base58, base64 } from "@scure/base";
import { stringify } from "lossless-json";
import {
  DEVNET_GENESIS_HASH,
  RegistryViewSchema,
  U64_MAX,
  encodeRegistry,
  registryPayload,
  registryPayloadHash,
} from "@foliocash/contracts";
import config from "../../config/devnet.json";
import { probeHostRpc } from "../operations/probe-host-rpc";

// Both transports are local stubs. Use slots above the safe JS integer range.
const registry = RegistryViewSchema.parse(config.registry);
const txSlot = 9_007_199_254_740_993n;
const directSlot = txSlot + 50n,
  scanSlot = directSlot + 1n;
const signature = base58.encode(new Uint8Array(64).fill(1));
const tx = { signature, slot: String(txSlot), planner: config.planner };
const http = "https://devnet.helius-rpc.com/?api-key=private-fixture";
const ws = "wss:" + http.slice(6);
const rpc = (id: string, result: unknown) =>
  stringify({ jsonrpc: "2.0", id, result })!;
const hint = (slot: bigint | string, subscription = 0) =>
  stringify({
    jsonrpc: "2.0",
    method: "slotNotification",
    params: { subscription, result: { slot } },
  })!;
const failure = /^HOST_RPC_UNVERIFIED$/;
const marketHint = (subscription: bigint, method = "accountNotification") =>
  stringify({
    jsonrpc: "2.0",
    method,
    params: {
      subscription,
      result: { context: { slot: scanSlot + 1n }, value: { lamports: 1 } },
    },
  })!;

function fixture() {
  const account = {
    owner: registry.programAddress,
    executable: false,
    lamports: 1n,
    space: 821,
    data: [base64.encode(encodeRegistry(registry)), "base64"],
    rentEpoch: U64_MAX,
  };
  const direct = { context: { slot: directSlot }, value: account };
  const scan = { context: { slot: scanSlot }, value: [] as unknown[] };
  const history = {
    slot: txSlot,
    transaction: { signatures: [signature] },
    meta: {
      err: null,
      status: { Ok: null },
      logMessages: ['Program log: "account:registry" \\: escaped'],
      preTokenBalances: [{ uiTokenAmount: { uiAmount: 1.25 } }],
    },
  };
  const replies = [DEVNET_GENESIS_HASH, direct, scan, history] as unknown[];
  const frames = [
    rpc("3", U64_MAX),
    rpc("1", 0),
    hint(scanSlot + 40n),
    rpc("2", U64_MAX - 1n),
    ...Array.from({ length: 9 }, (_, i) => rpc(String(12 - i), i + 1)),
  ];
  const calls: RequestInit[] = [],
    urls: string[] = [],
    sends: string[] = [],
    opens: string[] = [];
  const state = {
    closed: 0,
    socketUrl: ws,
    fail: "",
    timeoutMs: 100,
    response: (text: string): Response | Promise<Response> =>
      new Response(text),
  };
  const run = (h = http, w = ws, r = registry, t = tx) =>
    probeHostRpc(h, w, r, t, {
      timeoutMs: state.timeoutMs,
      fetch: async (url, init) => {
        urls.push(url);
        const id = calls.push(init);
        return state.response(rpc(String(id), replies[id - 1]));
      },
      open: (url) => {
        opens.push(url);
        const socket = {
          url: state.socketUrl,
          close() {
            state.closed++;
            if (state.fail === "close") throw Error(url);
          },
          send(message: string) {
            sends.push(message);
            if (state.fail === "send") throw Error(url);
          },
        } as unknown as WebSocket;
        queueMicrotask(() => {
          if (state.fail === "handshake") return;
          socket.onopen?.(new Event("open"));
          if (state.fail === "twice") socket.onopen?.(new Event("open"));
          if (state.fail === "error")
            socket.onerror?.(new Event("error") as ErrorEvent);
          if (state.fail === "disconnect")
            socket.onclose?.(new Event("close") as CloseEvent);
          for (const data of frames)
            socket.onmessage?.(new MessageEvent("message", { data }));
        });
        return socket;
      },
    });
  return {
    run,
    calls,
    urls,
    sends,
    opens,
    state,
    replies,
    frames,
    direct,
    scan,
    history,
  };
}

test("four reads confirm the registry and empty planner scan, then subscribe to the ten distinct markets, planner and slot", async () => {
  const f = fixture();
  expect(await f.run()).toEqual({
    registrySlot: String(directSlot),
    scanSlot: String(scanSlot),
    wsSlot: String(scanSlot + 40n),
    historySlot: tx.slot,
    subscriptions: 12,
    plannerScanEmpty: true,
  });
  const base = { encoding: "base64", commitment: "finalized" };
  const confirmed = { commitment: "confirmed", encoding: "base64" };
  const filters = [
    { dataSize: 388 },
    { memcmp: { offset: 90, bytes: config.planner } },
  ];
  const [first, second, third] = registry.sources;
  const markets = [
    first.pool,
    first.sourceVault,
    first.settlementVault,
    first.ammConfig,
    second.pool,
    second.sourceVault,
    second.settlementVault,
    third.pool,
    third.sourceVault,
    third.settlementVault,
  ];
  expect(new Set(markets).size).toBe(10);
  const request = (id: string, method: string, params: unknown[]) =>
    stringify({ jsonrpc: "2.0", id, method, params })!;
  expect(f.urls).toEqual([http, http, http, http]);
  expect(f.calls.map((x) => x.body)).toEqual([
    request("1", "getGenesisHash", []),
    request("2", "getAccountInfo", [
      registry.address,
      { ...base, minContextSlot: txSlot },
    ]),
    request("3", "getProgramAccounts", [
      registry.programAddress,
      { ...confirmed, withContext: true, minContextSlot: directSlot, filters },
    ]),
    request("4", "getTransaction", [
      signature,
      {
        commitment: "finalized",
        encoding: "json",
        maxSupportedTransactionVersion: 0,
      },
    ]),
  ]);
  for (const call of f.calls) {
    expect(call).toMatchObject({
      method: "POST",
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
    });
    expect(call.signal).toBeDefined();
  }
  expect(f.opens).toEqual([ws]);
  expect(f.sends).toEqual([
    request("1", "slotSubscribe", []),
    request("2", "programSubscribe", [
      registry.programAddress,
      { ...confirmed, filters },
    ]),
    ...markets.map((key, i) =>
      request(String(i + 3), "accountSubscribe", [key, confirmed]),
    ),
  ]);
  expect(f.state.closed).toBe(1);
});

test("incorrect endpoint pairs, changed launch hashes and malformed registration pins perform no I/O", async () => {
  const f = fixture();
  for (const [h, w] of [
    [http.replace("https:", "http:"), ws],
    [http, ws.replace("wss:", "ws:")],
    [http.replace("devnet", "mainnet"), ws.replace("devnet", "mainnet")],
    [http.replace("com/", "com.invalid/"), ws],
    [http.replace("//", "//user@"), ws],
    [http + "&api-key=again", ws + "&api-key=again"],
    [http, ws + "-other"],
    [http + "#private", ws + "#private"],
  ])
    await expect(f.run(h, w)).rejects.toThrow(failure);
  await expect(
    f.run(http, ws, { ...registry, registryHash: "1".repeat(64) }),
  ).rejects.toThrow(failure);
  const extraMarket = structuredClone(registry);
  extraMarket.sources[1].ammConfig = base58.encode(new Uint8Array(32).fill(79));
  extraMarket.registryHash = registryPayloadHash(registryPayload(extraMarket));
  await expect(f.run(http, ws, extraMarket)).rejects.toThrow(failure);
  for (const bad of [
    { slot: "0" },
    { slot: "001" },
    { signature: "not-a-signature" },
    { signature: "1".repeat(64) },
    { planner: "invalid" },
    { planner: registry.address },
  ])
    await expect(f.run(http, ws, registry, { ...tx, ...bad })).rejects.toThrow(
      failure,
    );
  expect(f.calls).toEqual([]);
  expect(f.opens).toEqual([]);
});

test("wrong chain, stale or forged registry, and failed or substituted history stop at the affected read", async () => {
  type Mutation = (f: ReturnType<typeof fixture>) => unknown;
  const changes: [number, Mutation][] = [
    [1, (f) => (f.replies[0] = "another-chain")],
    [2, (f) => (f.direct.context.slot = txSlot - 1n)],
    [2, (f) => (f.direct.value.owner = registry.address)],
    [2, (f) => (f.direct.value.lamports = 0n)],
    [2, (f) => (f.direct.value.executable = true)],
    [2, (f) => (f.direct.value.data[0] = base64.encode(new Uint8Array(821)))],
    [2, (f) => (f.direct.value.data[1] = "base64+zstd")],
    [3, (f) => (f.scan.context.slot = directSlot - 1n)],
    [
      3,
      (f) =>
        f.scan.value.push({
          pubkey: registry.address,
          account: {
            ...f.direct.value,
            data: [base64.encode(new Uint8Array(388)), "base64"],
            space: 388,
          },
        }),
    ],
    [3, (f) => f.scan.value.push(null)],
    [3, (f) => Object.assign(f.scan, { value: null })],
    [3, (f) => Object.assign(f.scan, { context: undefined })],
    [3, (f) => Object.assign(f.scan, { cursor: "partial" })],
    [4, (f) => (f.replies[3] = null)],
    [4, (f) => f.history.slot++],
    [
      4,
      (f) =>
        f.history.transaction.signatures.unshift(
          base58.encode(new Uint8Array(64).fill(2)),
        ),
    ],
    [4, (f) => f.history.transaction.signatures.push(signature)],
    [4, (f) => Object.assign(f.history.meta, { err: "BlockhashNotFound" })],
    [4, (f) => Object.assign(f.history.meta, { status: { Err: {} } })],
  ];
  for (const [count, mutate] of changes) {
    const f = fixture();
    mutate(f);
    await expect(f.run()).rejects.toThrow(failure);
    expect(f.calls).toHaveLength(count);
    expect(f.opens).toEqual([]);
  }
});

test("HTTP failures, ambiguous JSON, oversize bodies and timeouts never retry or expose the URL", async () => {
  for (const response of [
    () => {
      throw Error(http);
    },
    () => new Promise<Response>(() => {}),
    () => new Response(new ReadableStream({ start() {} })),
    () => new Response("private-fixture", { status: 429 }),
    () => Response.redirect(http),
    (s: string) => new Response(s, { headers: { "content-length": "65537" } }),
    (s: string) => new Response(s + " ".repeat(65536)),
    (s: string) => new Response(s.replace('"id":"1"', '"id":1')),
    (s: string) => new Response(s.replace('"id":"1"', '"id":"2"')),
    (s: string) => new Response(s.replace("{", '{"\\u0069d":"1",')),
    (s: string) => new Response(s.replace("{", '{"result":"hidden",')),
    (s: string) => new Response(s.replace("{", '{"error":{"code":-32004},')),
  ]) {
    const f = fixture();
    f.state.timeoutMs = 10;
    f.state.response = response;
    await expect(f.run()).rejects.toThrow(failure);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].signal?.aborted).toBeTrue();
    expect(f.opens).toHaveLength(0);
  }
  for (const token of [
    '"' + directSlot + '"',
    directSlot + ".0",
    directSlot + "e0",
    String(U64_MAX + 1n),
  ]) {
    const f = fixture();
    f.state.response = (s) =>
      new Response(s.replace(String(directSlot), token));
    await expect(f.run()).rejects.toThrow(failure);
    expect(f.calls).toHaveLength(2);
  }
});

test("socket acknowledgments must be distinct canonical integers and the slot must bind to the slot subscription", async () => {
  for (const [index, frame] of [
    [0, rpc("13", 7)],
    [0, rpc("3", String(U64_MAX))],
    [0, rpc("3", U64_MAX + 1n)],
    [0, rpc("3", 1).replace('"id":"3"', '"id":3')],
    [0, rpc("3", 1).replace("{", '{"id":"3",')],
    [0, rpc("3", 1).replace("{", '{"error":{"code":-1},')],
    [1, rpc("3", 2)],
    [1, rpc("1", U64_MAX)],
    [1, hint(scanSlot)],
    [2, hint(scanSlot, 2)],
    [2, hint(String(scanSlot))],
    [2, hint(scanSlot - 101n)],
    [2, hint(scanSlot + 201n)],
    [2, hint(scanSlot) + " ".repeat(65536)],
    [3, rpc("2", 0)],
    [12, rpc("4", 1)],
  ] as const) {
    const f = fixture();
    f.frames[index] = frame;
    await expect(f.run()).rejects.toThrow(failure);
    expect(f.sends).toHaveLength(12);
    expect(f.opens).toEqual([ws]);
    expect(f.state.closed).toBe(1);
  }
  for (const edge of [scanSlot - 100n, scanSlot + 200n]) {
    const f = fixture();
    f.frames.splice(2, 1);
    f.frames.push(hint(edge));
    expect((await f.run()).wsSlot).toBe(String(edge));
    expect(f.state.closed).toBe(1);
  }
});

test("only an acknowledged market can emit an intervening account change, and any mandate invalidates the opening check", async () => {
  const f = fixture();
  f.frames.splice(1, 0, marketHint(U64_MAX));
  expect((await f.run()).subscriptions).toBe(12);
  for (const bad of [
    marketHint(0n),
    marketHint(1n),
    marketHint(U64_MAX - 1n),
    marketHint(U64_MAX - 1n, "programNotification"),
  ]) {
    const g = fixture();
    g.frames.splice(4, 0, bad);
    await expect(g.run()).rejects.toThrow(failure);
    expect(g.state.closed).toBe(1);
  }
});

test("socket timeouts, transport errors, duplicate open and changed endpoint close the sole socket", async () => {
  for (const fault of [
    "handshake",
    "missing ack",
    "missing slot",
    "twice",
    "disconnect",
    "error",
    "send",
    "close",
    "redirect",
  ]) {
    const f = fixture();
    f.state.fail = fault;
    f.state.timeoutMs = 15;
    if (fault === "missing ack") f.frames.pop();
    if (fault === "missing slot") f.frames.splice(2, 1);
    if (fault === "redirect") f.state.socketUrl = ws + "-other";
    await expect(f.run()).rejects.toThrow(failure);
    expect(f.calls).toHaveLength(4);
    expect(f.opens).toEqual([ws]);
    expect(f.sends.length).toBeLessThanOrEqual(12);
    if (fault === "redirect" || fault === "handshake")
      expect(f.sends).toHaveLength(0);
    expect(f.state.closed).toBe(1);
  }
});
