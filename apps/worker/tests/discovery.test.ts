import { expect, test } from "bun:test";
import {
  DEVNET_GENESIS_HASH,
  SYSTEM_PROGRAM,
  encodeMandate,
  type AccountRead,
  type RegistryView,
} from "@foliocash/contracts";
import {
  marketFixture,
  contextSlot,
} from "../../../packages/planner/tests/market";
import {
  account,
  mandate,
  registry,
  create,
} from "../../../packages/sdk/tests/fixtures";
import { PlannerDiscovery, FULL_SCAN_MS } from "../src/discovery";
import { Markets } from "../src/market";
import { nextPassDelay } from "../src/planner-loop";
import { Subscriptions } from "../src/subscription";
import { CLOCK, type Chain } from "../src/chain";
import { b, db } from "./fixtures";

function lab() {
  const f = marketFixture({ funded: true });
  const m = f.mandate;
  const config = {
    registry: f.registry,
    planner: m.planner,
    genesisHash: DEVNET_GENESIS_HASH,
  } as const;
  const { jobs } = db({
    ...b,
    planner: m.planner,
    registryHash: f.registry.registryHash,
  });
  const calls: string[] = [];
  const ctx = {
    time: Date.now(),
    slot: BigInt(contextSlot),
    gpaSlot: BigInt(contextSlot),
    drift: 0,
    ids: [m.address],
    maxWidth: 0,
    onRead: () => {},
  };
  const discovery = new PlannerDiscovery(() => ctx.time);
  const unexpected = async () => {
    throw Error("Unexpected RPC");
  };
  const native = (lamports: string) => ({
    ...account(b.relayer, Buffer.alloc(0), SYSTEM_PROGRAM),
    lamports,
  });
  f.records.set(b.relayer, native("1000000"));
  const rpc: Chain = {
    async assertDevnet() {
      calls.push("identity");
    },
    async request(method) {
      calls.push(method);
      if (method === "getMinimumBalanceForRentExemption") return "329600";
      if (method !== "getProgramAccounts") return unexpected();
      return {
        context: { slot: String(ctx.gpaSlot) },
        value: ctx.ids.map((pubkey) => {
          const a = f.records.get(pubkey)!;
          return {
            pubkey,
            account: {
              ...a,
              data: [Buffer.from(a.data).toString("base64"), "base64"],
            },
          };
        }),
      };
    },
    async getAccount(address) {
      calls.push("single");
      return read(address);
    },
    async getMultipleAccounts(addresses) {
      calls.push("group");
      ctx.maxWidth = Math.max(ctx.maxWidth, addresses.length);
      ctx.onRead();
      const accounts = addresses.map(read);
      return { contextSlot: String(ctx.slot), accounts };
    },
    send: unexpected,
    simulate: unexpected,
    getLatestBlockhash: unexpected,
    getSignatureStatus: unexpected,
  };
  function read(address: string): AccountRead | null {
    const a = f.records.get(address);
    if (!a) return null;
    const data = Buffer.from(a.data);
    if (address === CLOCK) {
      data.writeBigUInt64LE(ctx.slot);
      data.writeBigInt64LE(BigInt(Math.floor(ctx.time / 1000) + ctx.drift), 32);
    }
    return { ...a, contextSlot: String(ctx.slot), data };
  }
  const markets = new Markets(jobs, rpc, config, {
    references: async () => f.input.references,
    research: unexpected,
  });
  async function next(connected = true, cursor = 0) {
    return discovery.read(
      rpc,
      config,
      b,
      connected,
      cursor,
      rpc.assertDevnet(),
    );
  }
  function populate(n: number, r: RegistryView = registry(true)) {
    Object.assign(config, { registry: r, planner: create.planner });
    ctx.ids = Array.from({ length: n }, (_, i) => {
      const policy = mandate(r, {
        ...create,
        nonceHex: (i + 1).toString(16).padStart(32, "0"),
      });
      f.records.set(
        policy.address,
        account(
          policy.address,
          Buffer.from(encodeMandate(policy)),
          r.programAddress,
        ),
      );
      return policy.address;
    });
  }
  return {
    config,
    f,
    m,
    ctx,
    discovery,
    markets,
    next,
    calls,
    rpc,
    populate,
    native,
  };
}

test("one verified batch feeds the selected market and funding, with no per-mandate credit charge", async () => {
  const { calls, m, discovery, next, markets, ctx } = lab();
  const first = await next();
  expect(first.full).toBe(true);
  expect(first.mandates).toEqual([m]);
  expect(await markets.balances(first.reader)).toBe(true);
  expect(markets.health.relayerAvailable).toBe("670400");
  const quoted = await markets.snapshot({ mandateAddress: m.address }, () =>
    first.forPlan(m.address),
  );
  expect(quoted.mandate).toEqual(m);
  expect(quoted.snapshot.contextSlot).toBe(contextSlot);
  expect(calls).toEqual([
    "identity",
    "getProgramAccounts",
    "group",
    "getMinimumBalanceForRentExemption",
  ]);
  calls.length = 0;
  const second = await next();
  expect(second.full).toBe(false);
  expect(await markets.balances(second.reader)).toBe(true);
  await markets.snapshot({ mandateAddress: m.address }, () =>
    second.forPlan(m.address),
  );
  expect(calls).toEqual([
    "identity",
    "group",
    "getMinimumBalanceForRentExemption",
  ]);
  ctx.time += FULL_SCAN_MS - 1000;
  expect((await next()).full).toBe(false);
  expect(discovery.remainingMs()).toBe(1000);
  ctx.time += 1000;
  expect((await next()).full).toBe(true);
  expect((await next(false)).full).toBe(true);
  expect((await next(false)).full).toBe(false);
  expect((await next(true)).full).toBe(true);
});

test("a subscription hint cannot be satisfied by a later grouped slot if discovery itself lagged", async () => {
  const { m, ctx, discovery, next } = lab();
  ctx.ids = [];
  await next();
  discovery.invalidate(String(ctx.slot + 2n));
  discovery.invalidate(String(ctx.slot + 1n));
  ctx.slot += 2n;
  ctx.gpaSlot++;
  const late = await next();
  expect(late.retryDiscovery).toBe(true);
  expect(late.mandates).toHaveLength(0);
  ctx.ids = [m.address];
  ctx.gpaSlot = ctx.slot;
  expect((await next()).mandates).toEqual([m]);
  expect((await next()).full).toBe(false);
  discovery.invalidate("18446744073709551615");
  expect((await next()).retryDiscovery).toBe(true);
  ctx.time += 30001;
  expect((await next()).retryDiscovery).toBe(false);
  expect((await next()).full).toBe(false);
});

test("program events during a read survive it, pool hints invalidate the observed price alone", async () => {
  const { ctx, m, discovery, next, markets, calls } = lab();
  ctx.onRead = () => {
    discovery.invalidate();
    ctx.onRead = () => {};
  };
  expect((await next()).forPlan(m.address)).toBeUndefined();
  const full = await next();
  expect(full.full).toBe(true);
  const pending = markets.snapshot({ mandateAddress: m.address }, () =>
    full.forPlan(m.address),
  );
  discovery.marketChanged();
  ctx.slot++;
  const read = await pending;
  expect(read.snapshot.contextSlot).toEqual(String(ctx.slot));
  expect(calls.slice(-2)).toEqual(["identity", "group"]);
  expect((await next()).full).toBe(false);
});

test("missed closure, invalid clock, wrong slots and stale budgets cannot be trusted", async () => {
  const { m, f, ctx, markets, next } = lab();
  const pass = await next();
  await expect(
    pass.reader!.getAccount(CLOCK, { commitment: "finalized" }),
  ).rejects.toThrow();
  await expect(
    pass.reader!.getAccount(CLOCK, {
      commitment: "confirmed",
      minContextSlot: String(ctx.slot + 1n),
    }),
  ).rejects.toThrow();
  await expect(
    pass.reader!.getAccount(m.owner, { commitment: "confirmed" }),
  ).rejects.toThrow();
  ctx.time += 5001;
  expect(pass.forPlan(m.address)).toBeUndefined();
  await markets.balances(pass.reader);
  expect(markets.health.relayerAvailable).toBeNull();
  ctx.drift = 300;
  await expect(next()).rejects.toThrow("clock");
  ctx.drift = 0;
  expect((await next()).full).toBe(true);
  ctx.slot--;
  await expect(next()).rejects.toThrow("stale");
  ctx.slot++;
  f.records.get(m.address)!.data = encodeMandate({
    ...m,
    accounting: { ...m.accounting, lifecycle: "cancelled" },
  });
  expect((await next()).mandates).toHaveLength(0);
});

test("a grouped read waiting for rent cannot overwrite a newer direct low-balance signal", async () => {
  const { markets, rpc, next, f, native } = lab();
  const epoch = markets.balanceRevision;
  const { reader } = await next();
  const request = rpc.request;
  let release!: () => void;
  rpc.request = () =>
    new Promise<string>((resolve) => {
      release = () => resolve("329600");
    });
  const earlier = markets.balances(reader, epoch);
  rpc.request = request;
  f.records.set(b.relayer, native("329600"));
  expect(await markets.balances()).toBe(true);
  release();
  expect(await earlier).toBe(false);
  expect(await markets.balances(reader, epoch)).toBe(false);
  expect(markets.health.relayerAvailable).toBe("0");
});

test("50 mandates with three configs fit, and larger populations keep every mandate", async () => {
  const { next, populate, ctx } = lab();
  populate(50);
  const pass = await next(true, 48);
  expect(pass.mandates).toHaveLength(50);
  expect(ctx.maxWidth).toBeLessThanOrEqual(100);
  expect(pass.forPlan(ctx.ids[0])).toBeDefined();
  expect(pass.forPlan(ctx.ids[8])).toBeUndefined();
  populate(51);
  const full = await next(false);
  expect(full.mandates).toHaveLength(51);
  expect(full.reader).toBeUndefined();
  expect((await next()).full).toBe(true);
});

test("confirmed program events arriving before the last market acknowledgment preserve the largest slot", () => {
  const { config } = lab();
  const sent: string[] = [],
    wakes: [string, string | undefined][] = [];
  const socket = {
    close() {},
    send(body: string) {
      sent.push(JSON.parse(body).id);
    },
  } as unknown as WebSocket;
  const subs = new Subscriptions(
    "wss://invalid.example",
    config,
    (reason, slot) => wakes.push([reason, slot]),
    () => socket,
    () => () => {},
  );
  subs.setMarkets(true);
  subs.start();
  socket.onopen!(new Event("open"));
  expect(sent.length).toBeGreaterThan(1);
  const send = (msg: unknown) =>
    socket.onmessage!(
      new MessageEvent("message", {
        data: JSON.stringify({ jsonrpc: "2.0", ...(msg as object) }),
      }),
    );
  send({ id: sent[0], result: 42 });
  for (const [id, slot] of [
    [42, 102],
    [42, 100],
    [44, 110],
    [42, 101],
  ])
    send({
      method: "programNotification",
      params: { subscription: id, result: { context: { slot } } },
    });
  expect(wakes).toHaveLength(0);
  sent.slice(1).forEach((id, i) => send({ id, result: i + 43 }));
  expect(wakes).toEqual([["program", "102"]]);
  send({
    method: "accountNotification",
    params: { subscription: 43, result: { context: { slot: 104 } } },
  });
  send({
    method: "programNotification",
    params: { subscription: 42, result: { context: { slot: 105 } } },
  });
  socket.onclose!(new CloseEvent("close"));
  expect(wakes.slice(1)).toEqual([
    ["market", "104"],
    ["program", "105"],
    ["disconnect", undefined],
  ]);
  subs.stop();
});

test("an expired membership deadline never produces a tight loop during pause or provider backoff", () => {
  const params = {
    active: true,
    retry: 0,
    wake: false,
    connected: true,
    paused: false,
    remainingMs: 200000,
  };
  expect(nextPassDelay(params, 0)).toBe(15000);
  expect(nextPassDelay({ ...params, active: false, remainingMs: 999 }, 0)).toBe(
    999,
  );
  expect(nextPassDelay({ ...params, wake: true }, 0)).toBe(2000);
  expect(nextPassDelay({ ...params, paused: true, remainingMs: 0 }, 0)).toBe(
    15000,
  );
  expect(
    nextPassDelay(
      { ...params, active: false, paused: true, remainingMs: 0 },
      0,
    ),
  ).toBe(60000);
  expect(nextPassDelay({ ...params, retry: 4, remainingMs: 0 }, 0)).toBe(80000);
  expect(
    nextPassDelay(
      { ...params, active: false, connected: false, remainingMs: 60000 },
      0,
    ),
  ).toBe(60000);
});

for (const [connected, scans, credits] of [
  [true, 15, 647280],
  [false, 60, 982080],
] as const) {
  test(
    "simulated active hour with " +
      (connected ? "connected" : "disconnected") +
      " socket refreshes every 15s",
    async () => {
      const { next, calls, markets, ctx, discovery } = lab();
      const start = ctx.time;
      for (let n = 0; n < 240; n++) {
        const pass = await next(connected);
        expect(pass.mandates).toHaveLength(1);
        expect(await markets.balances(pass.reader)).toBe(true);
        ctx.time += nextPassDelay(
          {
            active: true,
            retry: 0,
            wake: false,
            connected,
            paused: false,
            remainingMs: discovery.remainingMs(connected),
          },
          0,
        );
        ctx.slot++;
        ctx.gpaSlot = ctx.slot;
      }
      expect(ctx.time - start).toBe(3600000);
      const count = (method: string) =>
        calls.filter((k) => k === method).length;
      expect(count("getProgramAccounts")).toBe(scans);
      expect(count("group")).toBe(240);
      expect(count("identity")).toBe(240);
      expect(count("getMinimumBalanceForRentExemption")).toBe(240);
      expect(calls.length).toBe(720 + scans);
      expect((calls.length + 9 * count("getProgramAccounts")) * 24 * 31).toBe(
        credits,
      );
    },
    15000,
  );
}

test("failed refresh and superseded reads cannot restore a positive budget", async () => {
  const { markets, rpc, next } = lab();
  const prior = markets.balanceRevision;
  const { reader } = await next();
  const request = rpc.request;
  await markets.balances();
  expect(markets.health.relayerAvailable).toBe("670400");
  rpc.request = async () => {
    throw Error("rent unavailable");
  };
  await expect(markets.balances()).rejects.toThrow("rent unavailable");
  expect(markets.health.relayerAvailable).toBeNull();
  rpc.request = request;
  expect(await markets.balances(reader, prior)).toBe(false);
  expect(markets.health.relayerAvailable).toBeNull();
});

test("a strictly newer slot gets its own catch-up window without extending equal or older hints", async () => {
  const { next, ctx, discovery } = lab();
  discovery.invalidate(String(ctx.slot + 1n));
  ctx.time += 29990;
  discovery.invalidate(String(ctx.slot + 2n));
  ctx.time += 11;
  ctx.gpaSlot++;
  ctx.slot++;
  expect((await next()).retryDiscovery).toBe(true);
  ctx.time += 29988;
  discovery.invalidate(String(ctx.slot + 1n));
  discovery.invalidate(String(ctx.slot));
  ctx.time += 2;
  expect((await next()).retryDiscovery).toBe(false);
});

test("current direct funding can serve a superseded pass, but a pause or failure revokes it", async () => {
  const { markets, rpc, next } = lab();
  const before = markets.balanceRevision;
  const pass = await next();
  expect(markets.hasCurrentDirectBalance).toBe(false);
  await markets.balances();
  expect(await markets.balances(pass.reader, before)).toBe(false);
  expect(markets.hasCurrentDirectBalance).toBe(true);
  markets.pauseRelayer();
  expect(markets.hasCurrentDirectBalance).toBe(false);
  await markets.balances();
  rpc.request = async () => {
    throw Error("offline");
  };
  await expect(markets.balances()).rejects.toThrow();
  expect(markets.hasCurrentDirectBalance).toBe(false);
});

test("a late direct response from slot 101 cannot hide an exhausted group from slot 102", async () => {
  const { markets, rpc, native, ctx, next, f } = lab();
  ctx.slot = ctx.gpaSlot = 102n;
  const epoch = markets.balanceRevision;
  f.records.set(b.relayer, native("329600"));
  const pass = await next();
  const original = rpc.getAccount;
  const old = { ...native("1000000"), contextSlot: "101" };
  rpc.getAccount = async () => old;
  expect(await markets.balances()).toBe(true);
  expect(markets.health.relayerAvailable).toBe("670400");
  expect(await markets.balances(pass.reader, epoch, pass.contextSlot)).toBe(
    false,
  );
  expect(markets.hasCurrentDirectBalance).toBe(false);
  expect(markets.health.relayerAvailable).toBeNull();
  // Even a later request cannot regress below the known floor.
  await markets.balances();
  expect(markets.health.relayerAvailable).toBeNull();
  rpc.getAccount = original;
  await markets.balances();
  expect(markets.health.relayerAvailable).toBe("0");
});

test("a delayed direct read with an older slot cannot publish after the grouped check", async () => {
  const { markets, rpc, native, ctx, next } = lab();
  ctx.slot = ctx.gpaSlot = 102n;
  const epoch = markets.balanceRevision;
  const pass = await next();
  const held = Promise.withResolvers<AccountRead>();
  const requested = Promise.withResolvers<void>();
  rpc.getAccount = async () => {
    requested.resolve();
    return held.promise;
  };
  const pending = markets.balances();
  await requested.promise;
  expect(await markets.balances(pass.reader, epoch, pass.contextSlot)).toBe(
    false,
  );
  held.resolve({ ...native("1000000"), contextSlot: "101" });
  await pending;
  expect(markets.hasCurrentDirectBalance).toBe(false);
  expect(markets.health.relayerAvailable).toBeNull();
});
