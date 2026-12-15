import { expect, spyOn, test } from "bun:test";
import { DevnetRpc, type RpcFetch } from "../src";
import { HeliusPacer, pacerFor } from "../src/rpc-pacing";

function fixture() {
  let now = 0;
  const timers: { due: number; wake: () => void }[] = [];
  const pacer = new HeliusPacer(
    () => now,
    (delay) =>
      new Promise<void>((wake) => timers.push({ due: now + delay, wake })),
  );
  const starts: [string, number, number][] = [];
  const run = (method: string, timeout = 8_000) =>
    pacer.run(method, timeout, async (remaining) => {
      starts.push([method, now, remaining]);
      return now;
    });
  const advance = async (to: number) => {
    now = to;
    // Wake all due timers at once, including late events after a paused tab.
    for (const timer of [...timers]) {
      if (timer.due > now) continue;
      timers.splice(timers.indexOf(timer), 1);
      timer.wake();
    }
    await Promise.resolve();
  };
  const drain = async () => {
    while (timers.length) await advance(Math.min(...timers.map((t) => t.due)));
  };
  return { pacer, timers, run, starts, advance, drain };
}

test("nine parallel rent reads fit in the free-tier budget after a fee quote", async () => {
  const f = fixture();
  await f.run("getFeeForMessage");
  const rent = Promise.all(
    Array.from({ length: 9 }, () => f.run("getMinimumBalanceForRentExemption")),
  );
  expect(f.starts).toHaveLength(1);
  await f.drain();
  expect(await rent).toEqual([110, 220, 330, 440, 550, 660, 770, 880, 990]);
  expect(f.starts[9][2]).toBe(7_010);
});

test("both method caps share the overall FIFO without waiting for HTTP replies", async () => {
  const f = fixture();
  let release!: () => void;
  const pending = f.pacer.run(
    "getSlot",
    900,
    () => new Promise<void>((done) => (release = done)),
  );
  const scans = Promise.all([
    f.run("getProgramAccounts"),
    f.run("getProgramAccounts"),
    f.run("getAccountInfo"),
  ]);
  await f.drain();
  expect(await scans).toEqual([110, 320, 430]);
  release();
  await pending;
  // These are synthetic callbacks only. No transaction is constructed.
  const first = f.run("sendTransaction");
  await f.drain();
  expect(await first).toBe(540);
  await expect(f.run("sendTransaction")).rejects.toMatchObject({
    code: "RPC_UNAVAILABLE",
  });
  expect(f.timers).toHaveLength(0);
  await f.advance(1_350);
  const second = f.run("sendTransaction");
  await f.drain();
  expect(await second).toBe(1_590);
});

test("a stalled event loop cannot create a burst or start an expired request", async () => {
  const f = fixture();
  const calls = Promise.allSettled([
    f.run("getSlot"),
    f.run("sendTransaction"),
    f.run("getAccountInfo"),
    f.run("getProgramAccounts"),
    f.run("getFeeForMessage", 500),
  ]);
  await f.advance(610);
  await f.drain();
  expect((await calls).map((r) => r.status)).toEqual([
    "fulfilled",
    "rejected",
    "fulfilled",
    "fulfilled",
    "rejected",
  ]);
  expect(f.starts).toEqual([
    ["getSlot", 0, 8_000],
    ["getAccountInfo", 610, 7_390],
    ["getProgramAccounts", 720, 7_280],
  ]);
  const stale = f.run("getSlot");
  await f.advance(2_000);
  await expect(stale).rejects.toThrow("pacing limit");
  expect(f.starts).toHaveLength(3);
});

test("queue overflow fails promptly and expired work never consumes a later start", async () => {
  const f = fixture();
  await f.run("getSlot");
  await expect(f.run("getSlot", 110)).rejects.toThrow("pacing limit");
  expect(f.timers).toHaveLength(0);
  const admitted = Promise.all(
    Array.from({ length: 10 }, () => f.run("getSlot")),
  );
  await expect(f.run("getSlot")).rejects.toThrow("pacing limit");
  expect(f.timers).toHaveLength(10);
  await f.drain();
  expect((await admitted).at(-1)).toBe(1_100);
  expect(f.starts).toHaveLength(11);
});

test("only the exact devnet host is paced across SDK instances and serialized requests stay unchanged", async () => {
  const f = fixture();
  const shared = pacerFor("devnet.helius-rpc.com")!;
  const pacing = spyOn(shared, "run").mockImplementation(
    (method, timeoutMs, start) => f.pacer.run(method, timeoutMs, start),
  );
  try {
    const calls: [string, unknown[]][] = [];
    const fetch: RpcFetch = async (url, init) => {
      const { id, params } = JSON.parse(String(init.body));
      calls.push([url, params]);
      return Response.json({ jsonrpc: "2.0", id, result: 23 });
    };
    const first = "https://devnet.helius-rpc.com/first";
    const second = "https://devnet.helius-rpc.com/second";
    const other = "https://devnet.helius-rpc.com.invalid/other";
    const params = [{ commitment: "confirmed" }];
    const requests = Promise.all([
      new DevnetRpc(first, { fetch }).request("getSlot"),
      new DevnetRpc(second, { fetch }).request("getSlot", params),
      new DevnetRpc(other, { fetch }).request("getSlot"),
    ]);
    params[0].commitment = "mutated";
    expect(calls).toEqual([
      [first, []],
      [other, []],
    ]);
    await f.drain();
    expect(await requests).toEqual(["23", "23", "23"]);
    expect(calls[2]).toEqual([second, [{ commitment: "confirmed" }]]);
    expect(pacing).toHaveBeenCalledTimes(2);
    expect(pacerFor("api.devnet.solana.com")).toBeUndefined();
  } finally {
    pacing.mockRestore();
  }
});

test("a failed request consumes its pacing slot without automatic retry", async () => {
  const f = fixture();
  let attempts = 0;
  await expect(
    f.pacer.run("getProgramAccounts", 1_000, async () => {
      attempts++;
      throw Error("response failed");
    }),
  ).rejects.toThrow("response failed");
  const next = f.run("getProgramAccounts");
  await f.drain();
  expect(await next).toBe(210);
  expect(attempts).toBe(1);
});

test("overdue and malformed calls fail closed and 429s stay visible without retries or endpoint leakage", async () => {
  const f = fixture();
  const shared = pacerFor("devnet.helius-rpc.com")!;
  const pacing = spyOn(shared, "run").mockImplementation(
    (method, timeoutMs, start) => f.pacer.run(method, timeoutMs, start),
  );
  try {
    const host = "https://devnet.helius-rpc.com/private-marker";
    let attempts = 0;
    const fetch: RpcFetch = async (url) => {
      attempts++;
      return new Response(url, { status: attempts === 1 ? 429 : 200 });
    };
    const client = new DevnetRpc(host, { fetch });
    await expect(client.request("getSlot")).rejects.toThrow(
      /^RPC HTTP status 429$/,
    );
    const short = new DevnetRpc(host, { fetch, timeoutMs: 60 });
    await expect(short.request("getSlot")).rejects.toThrow("pacing limit");
    expect(attempts).toBe(1);
    const malformed = client.request("getSlot");
    await f.drain();
    await expect(malformed).rejects.toThrow(
      /^RPC unavailable or malformed response$/,
    );
    expect(attempts).toBe(2);
  } finally {
    pacing.mockRestore();
  }
});
