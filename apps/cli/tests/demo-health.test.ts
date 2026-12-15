import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  ATA_PROGRAM,
  DEVNET_GENESIS_HASH,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
} from "@foliocash/contracts";
import {
  createBenchmarks,
  parsePrices,
  SPONSOR_REVIEW_AT,
  TOKEN_PRICE_ENDPOINT,
} from "@foliocash/planner";
import { encodeRegistry } from "@foliocash/sdk";
import {
  allowance,
  rawResponse,
} from "../../../packages/planner/tests/references";
import {
  account,
  blockhash,
  create,
  key,
  mandate,
  owner,
  payer,
  planner,
  registry,
} from "../../../packages/sdk/tests/fixtures";
import { options, type Context } from "../src/common";
import { prepareDemoExecution } from "../src/execute";
import { run } from "../src/index";
import { Journal } from "../src/journal";

// This process uses only synthetic devnet accounts and intercepted HTTP.
const now = Date.parse("2026-12-15T00:00:00Z");
const launchTime = now - 600_000;
const launch = parsePrices(rawResponse(undefined, launchTime), launchTime);
const r = registry();
const sources = r.sources.map((s) => s.mint);
const bench = createBenchmarks(sources, launch, launchTime);
const cleanup: (() => void)[] = [];
afterEach(() => {
  setSystemTime();
  for (const restore of cleanup.splice(0)) restore();
});

function fixture(apply = true) {
  setSystemTime(now);
  const dir = mkdtempSync(join(tmpdir(), "folio-demo-"));
  const file = (name: string, data: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(data));
    return path;
  };
  const original = { env: process.env, fetch: globalThis.fetch };
  let journal: Journal | undefined;
  cleanup.push(() => {
    process.env = original.env;
    globalThis.fetch = original.fetch;
    journal?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = {
    registry: r,
    planner: create.planner,
    genesisHash: DEVNET_GENESIS_HASH,
  };
  process.env = {
    NODE_ENV: "test",
    FOLIOCASH_REGISTRY_PATH: file("registry", config),
    FOLIOCASH_BENCHMARKS_PATH: file("benchmarks", bench),
    COINGECKO_PRO_API_KEY: "synthetic-key",
  };
  journal = new Journal(join(dir, "test.sqlite"));
  const http: string[] = [];
  const state = {
    allowance,
    prices: () => new Response(rawResponse(undefined, now)),
    simulations: 0,
    sends: 0,
    ownerReads: 0,
    delay: "",
    badDeployment: false,
  };
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url === "https://pro-api.coingecko.com/api/v3/key") {
      http.push("quota");
      return state.allowance();
    }
    if (url.startsWith(TOKEN_PRICE_ENDPOINT + "?")) {
      http.push("prices");
      return state.prices();
    }
    throw Error("Unexpected request");
  }) as typeof fetch;

  const clock = new Uint8Array(40);
  new DataView(clock.buffer).setBigUint64(0, 100n, true);
  new DataView(clock.buffer).setBigInt64(32, BigInt(now / 1000), true);
  const mint = new Uint8Array(82);
  mint.set([6, 1], 44);
  const programs = [r.programAddress, TOKEN_PROGRAM, ATA_PROGRAM];
  const accounts = [
    ...programs.map((address) => ({
      ...account(address, new Uint8Array(), key("loader")),
      executable: true,
    })),
    account(r.address, encodeRegistry(r), r.programAddress),
    ...[r.settlementMint, ...sources].map((address) => account(address, mint)),
    account(create.owner, new Uint8Array(), SYSTEM_PROGRAM),
    account(
      SYSVAR_CLOCK_PUBKEY.toBase58(),
      clock,
      "Sysvar1111111111111111111111111111111111111",
    ),
  ];
  const read = (address: string) =>
    accounts.find((a) => a.address === address) ?? null;
  const ctx: Context = {
    args: options([
      "demo",
      "--network",
      "devnet",
      "--intent",
      file("intent", create),
      "--fee-payer",
      payer.publicKey.toBase58(),
      ...(apply ? ["--apply", "--budget-lamports", "5000000"] : []),
    ]),
    remaining: 5_000_000n,
    journal,
    pollLimit: 1,
    readKey: async (role) => {
      if (
        role === "owner" &&
        ++state.ownerReads === 2 &&
        state.delay === "signer"
      )
        setSystemTime(now + 121_000);
      return { owner, planner, payer }[role];
    },
    rpc: {
      assertDevnet: async () => {},
      getAccount: async (address) => read(address),
      getMultipleAccounts: async (addresses) => ({
        accounts: addresses.map((address) =>
          state.badDeployment && address === r.address ? null : read(address),
        ),
        contextSlot: "100",
      }),
      getLatestBlockhash: async () => ({
        blockhash,
        contextSlot: "100",
        lastValidBlockHeight: "301",
      }),
      getSignatureStatus: async () => null,
      request: async (method) => {
        if (method === "getFeeForMessage") return { value: "5000" };
        if (method === "getMinimumBalanceForRentExemption") return "100000";
        throw Error("Unexpected RPC");
      },
      simulate: async () => {
        state.simulations++;
        if (state.delay === "simulation") setSystemTime(now + 121_000);
        return {
          contextSlot: "100",
          unitsConsumed: "100000",
          err: null,
          logs: [],
        };
      },
      send: async () => {
        state.sends++;
        throw Error("Unexpected broadcast");
      },
      sendStaleSequenceProbe: async () => {
        throw Error("Unexpected replay");
      },
    },
  };
  return { ctx, state, file, http, journal };
}

function usage(plan: string, credits: number) {
  return () =>
    Response.json({
      plan,
      rate_limit_request_per_minute: 500,
      monthly_call_credit: 500000,
      current_remaining_monthly_calls: credits,
      accessSource: "operator-confirmed-long-tail-2026",
    });
}

for (const [problem, requests] of [
  ["deployment", []],
  ["mapping", []],
  ["quota", ["quota"]],
  ["last credit", ["quota", "prices"]],
  ["unconfirmed sponsor", ["quota"]],
  ["expired sponsor", []],
  ["stale data", ["quota", "prices"]],
  ["missing data", ["quota", "prices"]],
] as const) {
  test("demo refuses funding before simulation for " + problem, async () => {
    const { ctx, state, http, file, journal } = fixture();
    if (problem === "deployment") state.badDeployment = true;
    if (problem === "mapping")
      file(
        "benchmarks",
        createBenchmarks([...sources].reverse(), launch, launchTime),
      );
    if (problem === "expired sponsor") {
      process.env.COINGECKO_ACCESS_SOURCE = "long-tail-2026";
      setSystemTime(SPONSOR_REVIEW_AT);
    }
    if (problem === "quota") state.allowance = usage("Analyst", 0);
    if (problem === "last credit") state.allowance = usage("Analyst", 1);
    if (problem === "unconfirmed sponsor")
      state.allowance = usage("Other", 100);
    if (problem === "stale data")
      state.prices = () => new Response(rawResponse(undefined, now - 121_000));
    if (problem === "missing data")
      state.prices = () =>
        Response.json({ provider: "sensitive-provider-response" });
    await expect(run(ctx)).rejects.toThrow(
      problem === "deployment"
        ? /deployment account/
        : /^Demo paused before funding\./,
    );
    expect(http).toEqual([...requests]);
    expect(state.simulations).toBe(0);
    expect(state.sends).toBe(0);
    expect(journal.pending()).toEqual([]);
    expect(ctx.remaining).toBe(5_000_000n);
  });
}

for (const delay of ["simulation", "signer"]) {
  test("demo rechecks freshness after waiting for the " + delay, async () => {
    const { ctx, state, http, journal } = fixture();
    state.delay = delay;
    await expect(run(ctx)).rejects.toThrow(/stale/);
    expect(http).toEqual(["quota", "prices"]);
    expect(state.simulations).toBe(1);
    expect(state.ownerReads).toBe(delay === "signer" ? 2 : 1);
    expect(state.sends).toBe(0);
    expect(journal.pending()).toEqual([]);
    expect(ctx.remaining).toBe(5_000_000n);
  });
}

test("demo binds funding to the same deployment, then revalidates the original feed after creation", async () => {
  const { ctx, http, state } = fixture();
  const demo = await prepareDemoExecution(ctx);
  demo.validateFunding(r);
  expect(() => demo.validateFunding(registry(true))).toThrow(
    /deployment changed/,
  );
  setSystemTime(now + 121_000);
  await expect(demo.execute(mandate(r).address)).rejects.toThrow(/stale/);
  expect(http).toEqual(["quota", "prices", "prices"]);
  expect(state.sends).toBe(0);
});

test("sponsored demo pauses at the review cutoff even while its observations are fresh", async () => {
  const { ctx, http, state } = fixture();
  process.env.COINGECKO_ACCESS_SOURCE = "long-tail-2026";
  setSystemTime(SPONSOR_REVIEW_AT - 10_000);
  state.allowance = usage("Other", 100);
  state.prices = () =>
    new Response(rawResponse(undefined, SPONSOR_REVIEW_AT - 10_000));
  const demo = await prepareDemoExecution(ctx);
  demo.validateFunding(r);
  setSystemTime(SPONSOR_REVIEW_AT);
  expect(() => demo.validateFunding(r)).toThrow(/expired CoinGecko access/);
  await expect(demo.execute(mandate(r).address)).rejects.toThrow(/CoinGecko/);
  expect(http).toEqual(["quota", "prices"]);
  expect(state.sends).toBe(0);
});

test("unsigned demo simulation and standalone creation need no benchmark or provider", async () => {
  const { ctx, state, http } = fixture(false);
  delete process.env.COINGECKO_PRO_API_KEY;
  delete process.env.FOLIOCASH_BENCHMARKS_PATH;
  expect(await run(ctx)).toMatchObject([
    { action: "create", stage: "simulated" },
  ]);
  ctx.args = options([
    "create",
    "--network",
    "devnet",
    "--intent",
    ctx.args.intent!,
  ]);
  expect(await run(ctx)).toMatchObject({
    action: "create",
    stage: "simulated",
  });
  expect(http).toEqual([]);
  expect(state.simulations).toBe(2);
  expect(state.ownerReads).toBe(0);
  expect(state.sends).toBe(0);
});
