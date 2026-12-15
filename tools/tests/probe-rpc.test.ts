import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { CpmmConfigInfoLayout } from "@raydium-io/raydium-sdk-v2";
import { base58 } from "@scure/base";
import {
  CPMM_PROGRAM,
  DEVNET_GENESIS_HASH,
  TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
} from "@foliocash/contracts";
import { type RpcFetch } from "@foliocash/sdk";
import { feeConfig } from "../bootstrap/funding";
import { probeRpc, probeSubscription } from "../probe-rpc";

const url = "wss://invalid.example/probe/redaction-example";
const address = feeConfig(0);
const configBytes = Buffer.alloc(CpmmConfigInfoLayout.span);
createHash("sha256")
  .update("account:AmmConfig")
  .digest()
  .copy(configBytes, 0, 0, 8);
const account = (
  owner = CPMM_PROGRAM,
  data = configBytes,
  executable = false,
) => ({
  owner,
  executable,
  lamports: 1,
  data: [data.toString("base64"), "base64"],
});

// All responses and connection events are local. No provider or key is needed.
function fixture() {
  const selected = { pubkey: address, account: account() };
  const scan = { context: { slot: 103 }, value: [selected] };
  const direct = { context: { slot: 102 }, value: account() };
  const batch = {
    context: { slot: 101 },
    value: [
      account(),
      account(SYSTEM_PROGRAM, Buffer.alloc(0), true),
      account(TOKEN_PROGRAM),
    ],
  };
  const results: Record<string, unknown> = {
    getGenesisHash: DEVNET_GENESIS_HASH,
    getLatestBlockhash: {
      context: { slot: 100 },
      value: { blockhash: SYSTEM_PROGRAM, lastValidBlockHeight: 250 },
    },
    getMultipleAccounts: batch,
    getAccountInfo: direct,
    getProgramAccounts: scan,
    getSignaturesForAddress: [
      { signature: base58.encode(new Uint8Array(64).fill(1)) },
    ],
    getTransaction: { meta: { err: null } },
  };
  const calls: Record<string, unknown[]> = {};
  const fetch: RpcFetch = async (_, init) => {
    const { id, method, params } = JSON.parse(String(init.body));
    if (!Object.hasOwn(results, method)) throw Error("Unexpected RPC");
    calls[method] = params;
    return Response.json({ id, jsonrpc: "2.0", result: results[method] });
  };
  const messages = [
    { jsonrpc: "2.0", id: "3", result: 20 },
    { jsonrpc: "2.0", id: "1", result: 0 },
    {
      jsonrpc: "2.0",
      method: "slotNotification",
      params: { subscription: 0, result: { slot: 105 } },
    },
    { jsonrpc: "2.0", id: "2", result: 9 },
  ] as unknown[];
  const sent: unknown[] = [];
  let closed = 0;
  const open = () => {
    const ws = {
      send: (data: string) => sent.push(JSON.parse(data)),
      close: () => closed++,
    } as unknown as WebSocket;
    queueMicrotask(() => {
      ws.onopen?.(new Event("open"));
      for (const msg of messages)
        ws.onmessage?.(
          new MessageEvent("message", { data: JSON.stringify(msg) }),
        );
    });
    return ws;
  };
  const run = () =>
    probeRpc("https://invalid.example", url, { fetch, open, timeoutMs: 50 });
  return {
    batch,
    direct,
    scan,
    selected,
    calls,
    messages,
    sent,
    closed: () => closed,
    run,
  };
}

test("read-only worker probe checks the same filtered account through HTTP and WSS, accepting unordered acknowledgments", async () => {
  const f = fixture();
  const report = await f.run();
  expect(report.slot).toBe("100");
  expect(report.wsSlot).toBe("105");
  expect(report.transactionRead).toBe(true);
  expect(report.workerReads).toEqual({
    configSlot: "102",
    programAccountsSlot: "103",
    filteredRead: true,
    programSubscription: true,
    accountSubscription: true,
  });
  expect(JSON.stringify(report)).not.toContain("redaction-example");
  const options = { commitment: "confirmed", encoding: "base64" };
  const filters = [
    { dataSize: configBytes.length },
    { memcmp: { offset: 0, bytes: base58.encode(configBytes.subarray(0, 8)) } },
  ];
  expect(f.calls.getAccountInfo).toEqual([
    address,
    { ...options, minContextSlot: 101 },
  ]);
  expect(f.calls.getProgramAccounts).toEqual([
    CPMM_PROGRAM,
    { ...options, filters, minContextSlot: 102, withContext: true },
  ]);
  expect(f.sent).toEqual([
    { jsonrpc: "2.0", id: "1", method: "slotSubscribe", params: [] },
    {
      jsonrpc: "2.0",
      id: "2",
      method: "programSubscribe",
      params: [CPMM_PROGRAM, { ...options, filters }],
    },
    {
      jsonrpc: "2.0",
      id: "3",
      method: "accountSubscribe",
      params: [address, options],
    },
  ]);
  expect(f.closed()).toBe(1);
});

test("worker discovery rejects unauthenticated accounts, context regressions, inconsistent bytes, absent accounts and duplicate results before subscribing", async () => {
  const changed = Buffer.from(configBytes);
  changed[changed.length - 1] = 1;
  const changedFee = Buffer.from(configBytes);
  changedFee[12] = 1;
  const cases: Array<(f: ReturnType<typeof fixture>) => void> = [
    (f) => (f.batch.value[1].executable = false),
    (f) => (f.direct.context.slot = 100),
    (f) => (f.direct.value.owner = TOKEN_PROGRAM),
    (f) => {
      f.direct.value = account(CPMM_PROGRAM, changedFee);
      f.selected.account = account(CPMM_PROGRAM, changedFee);
    },
    (f) =>
      (f.direct.value.data = account(
        CPMM_PROGRAM,
        Buffer.alloc(configBytes.length),
      ).data),
    (f) => (f.scan.context.slot = 101),
    (f) => (f.selected.pubkey = SYSTEM_PROGRAM),
    (f) => (f.selected.account.owner = TOKEN_PROGRAM),
    (f) => (f.selected.account.executable = true),
    (f) => (f.selected.account.data = account(CPMM_PROGRAM, changed).data),
    (f) => f.scan.value.push(f.selected),
    (f) =>
      f.scan.value.push({
        pubkey: SYSTEM_PROGRAM,
        account: account(CPMM_PROGRAM, Buffer.alloc(configBytes.length)),
      }),
  ];
  for (const change of cases) {
    const f = fixture();
    change(f);
    await expect(f.run()).rejects.toThrow();
    expect(f.sent).toHaveLength(0);
  }
});

test("one missing, rejected, malformed or ambiguous acknowledgment blocks the probe and closes the socket", async () => {
  for (const last of [
    undefined,
    { jsonrpc: "2.0", id: "2", error: { code: -1, message: url } },
    { jsonrpc: "2.0", id: "2", result: 1, error: { message: url } },
    { jsonrpc: "2.0", id: "2", result: "bad" },
    { jsonrpc: "2.0", id: "2", result: "9" },
    { jsonrpc: "2.0", id: 2, result: 9 },
    { jsonrpc: "2.0", id: "1", result: 1 },
    { jsonrpc: "2.0", id: "2", result: 20 },
    { jsonrpc: "2.0", id: "4", result: 1 },
    { jsonrpc: "2.0", id: "2", result: -1 },
    { id: "2", result: 1 },
  ]) {
    const f = fixture();
    f.messages.pop();
    if (last) f.messages.push(last);
    await expect(f.run()).rejects.toThrow(
      /^Devnet websocket subscriptions unavailable$/,
    );
    expect(f.closed()).toBe(1);
  }
});

test("slot notification must match its subscription and the HTTP observation", async () => {
  for (const [subscription, slot] of [
    [20, 105],
    [0, 301],
  ]) {
    const f = fixture();
    f.messages[2] = {
      jsonrpc: "2.0",
      method: "slotNotification",
      params: { subscription, result: { slot } },
    };
    await expect(f.run()).rejects.toThrow("subscriptions unavailable");
    expect(f.closed()).toBe(1);
  }
});

test("reject insecure URLs and redact transport errors", async () => {
  let opened = 0;
  const fail = () => {
    opened++;
    throw Error(url);
  };
  for (const endpoint of [
    "ws://invalid.example",
    "wss://user:pwd@invalid.example",
    url + "#unsafe",
    "invalid",
  ])
    await expect(
      probeSubscription(endpoint, "100", 5, address, fail),
    ).rejects.toThrow(/^A secure devnet websocket is required$/);
  expect(opened).toBe(0);
  await expect(probeSubscription(url, "100", 5, address, fail)).rejects.toThrow(
    /^Devnet websocket subscriptions unavailable$/,
  );
  expect(opened).toBe(1);
});
