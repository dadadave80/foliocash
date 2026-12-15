import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PublicKey, VersionedMessage } from "@solana/web3.js";
import {
  ATA_PROGRAM,
  decodeInstruction,
  DEVNET_GENESIS_HASH,
  encodeMandate,
  MIN_UNATTENDED_RECEIPT,
  SYSTEM_PROGRAM,
  type CreateMandateParams,
} from "@foliocash/contracts";
import {
  createBenchmarks,
  parsePrices,
  SPONSOR_REVIEW_AT,
  TOKEN_PRICE_ENDPOINT,
} from "@foliocash/planner";
import { decodeTransaction, deriveAta } from "@foliocash/sdk";
import example from "../../../examples/cli/mandate.example.json";
import {
  contextSlot,
  marketFixture,
} from "../../../packages/planner/tests/market";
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
  signer,
} from "../../../packages/sdk/tests/fixtures";
import { options, type Context } from "../src/common";
import {
  firstPatientSale,
  prepareDemoExecution,
  type quoteIntent,
} from "../src/execute";
import { run } from "../src/index";
import { Journal } from "../src/journal";

// This process uses only synthetic devnet accounts and intercepted HTTP.
const now = Date.parse("2026-12-15T00:00:00Z");
const launchTime = now - 600_000;
const launch = parsePrices(rawResponse(undefined, launchTime), launchTime);
const r = marketFixture({ now }).registry;
const sources = r.sources.map((s) => s.mint);
const bench = createBenchmarks(sources, launch, launchTime);
const payerAddress = payer.publicKey.toBase58();
const appPlanner = signer("app-planner").publicKey.toBase58();
const budget = 6_655_025n;
const cleanup: (() => void)[] = [];
afterEach(() => {
  setSystemTime();
  for (const restore of cleanup.splice(0)) restore();
});

function fixture(apply = true, at = now) {
  setSystemTime(at);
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
    planner: appPlanner,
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
    prices: () => new Response(rawResponse(undefined, at)),
    simulations: 0,
    sends: 0,
    ownerReads: 0,
    signerReads: 0,
    marketReads: [] as (string | undefined)[],
    delay: "",
    delayMs: 121_000,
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

  const market = marketFixture({ now: at });
  const accounts = market.records;
  accounts.delete(market.mandate.address);
  // Keep the complete CPMM layout and move its test inventory to the CLI owner.
  for (const mint of sources) {
    const source = deriveAta(market.owner, mint);
    const destination = deriveAta(create.owner, mint);
    const token = accounts.get(source)!;
    accounts.delete(source);
    token.data.set(owner.publicKey.toBytes(), 32);
    accounts.set(destination, { ...token, address: destination });
  }
  accounts.set(ATA_PROGRAM, {
    ...account(ATA_PROGRAM, new Uint8Array(), key("loader")),
    executable: true,
    contextSlot,
  });
  const wallet = (address: string, lamports: string) =>
    accounts.set(address, {
      ...account(address, new Uint8Array(), SYSTEM_PROGRAM),
      lamports,
      contextSlot,
    });
  wallet(create.owner, "9952538");
  wallet(payerAddress, "429600");
  const read = (address: string) => accounts.get(address) ?? null;
  const ctx: Context = {
    args: options([
      "demo",
      "--network",
      "devnet",
      "--intent",
      file("intent", create),
      "--fee-payer",
      payerAddress,
      "--submit-stale-probe",
      "--close-empty",
      ...(apply ? ["--apply", "--budget-lamports", String(budget)] : []),
    ]),
    remaining: apply ? budget : 0n,
    journal,
    pollLimit: 1,
    readKey: async (role) => {
      state.signerReads++;
      if (
        role === "owner" &&
        ++state.ownerReads === 2 &&
        state.delay === "signer"
      )
        setSystemTime(at + state.delayMs);
      return { owner, planner, payer }[role];
    },
    rpc: {
      assertDevnet: async () => {},
      getAccount: async (address) => read(address),
      getMultipleAccounts: async (addresses, opts) => {
        if (addresses.includes(r.sources[0].pool))
          state.marketReads.push(opts?.minContextSlot);
        return {
          accounts: addresses.map((address) =>
            state.badDeployment && address === r.address ? null : read(address),
          ),
          contextSlot,
        };
      },
      getLatestBlockhash: async () => ({
        blockhash,
        contextSlot,
        lastValidBlockHeight: "301",
      }),
      getSignatureStatus: async () => null,
      request: async (method, params) => {
        if (method === "getFeeForMessage") {
          const message = VersionedMessage.deserialize(
            Buffer.from(String(params?.[0]), "base64"),
          );
          return {
            value: String(BigInt(message.header.numRequiredSignatures) * 5000n),
          };
        }
        if (method === "getMinimumBalanceForRentExemption") {
          switch (params?.[0]) {
            case 0:
              return "329600";
            case 165:
              return "754475";
            case 388:
              return "1328700";
          }
        }
        if (method === "getBlockHeight") {
          if (state.delay === "broadcast") setSystemTime(at + state.delayMs);
          return "300";
        }
        if (method === "getTransaction") return null;
        throw Error("Unexpected RPC");
      },
      simulate: async () => {
        state.simulations++;
        if (state.delay === "simulation") setSystemTime(at + state.delayMs);
        return {
          contextSlot,
          unitsConsumed: "100000",
          err: null,
          logs: [],
        };
      },
      send: async (_, beforeDispatch) => {
        if (state.delay === "dispatch") setSystemTime(at + state.delayMs);
        beforeDispatch?.();
        state.sends++;
        throw Error("Unexpected broadcast");
      },
      sendStaleSequenceProbe: async () => {
        throw Error("Unexpected replay");
      },
    },
  };
  function activate() {
    const funded = mandate(r);
    accounts.set(funded.address, {
      ...account(funded.address, encodeMandate(funded), r.programAddress),
      contextSlot,
    });
    for (const mint of sources) {
      const source = deriveAta(create.owner, mint);
      const address = deriveAta(funded.address, mint);
      const token = accounts.get(source)!;
      accounts.delete(source);
      token.data.set(new PublicKey(funded.address).toBytes(), 32);
      accounts.set(address, { ...token, address });
    }
    return funded.address;
  }
  return {
    ctx,
    state,
    file,
    http,
    journal,
    accounts,
    config,
    wallet,
    activate,
  };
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
    expect(ctx.remaining).toBe(budget);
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
    expect(ctx.remaining).toBe(budget);
  });
}

test("demo binds funding to the same deployment, then revalidates the original feed after creation", async () => {
  const { ctx, http, state } = fixture();
  const demo = await prepareDemoExecution(ctx, create);
  demo.validateFunding(r);
  expect(() => demo.validateFunding(registry(true))).toThrow(
    /deployment changed/,
  );
  setSystemTime(now + 121_000);
  await expect(demo.execute(mandate(r).address, contextSlot)).rejects.toThrow(
    /stale/,
  );
  expect(http).toEqual(["quota", "prices", "prices"]);
  expect(state.sends).toBe(0);
});

test("sponsored demo pauses at the review cutoff even while its observations are fresh", async () => {
  const { ctx, http, state } = fixture(true, SPONSOR_REVIEW_AT - 1_000);
  process.env.COINGECKO_ACCESS_SOURCE = "long-tail-2026";
  state.allowance = usage("Other", 100);
  const demo = await prepareDemoExecution(ctx, create);
  demo.validateFunding(r);
  setSystemTime(SPONSOR_REVIEW_AT);
  expect(() => demo.validateFunding(r)).toThrow(/expired CoinGecko access/);
  await expect(demo.execute(mandate(r).address, contextSlot)).rejects.toThrow(
    /CoinGecko/,
  );
  expect(http).toEqual(["quota", "prices"]);
  expect(state.sends).toBe(0);
});

test("unsigned demo simulation and standalone creation need no benchmark or provider", async () => {
  const { ctx, state, http } = fixture(false);
  ctx.journal = undefined;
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
  expect(state.signerReads).toBe(0);
  expect(state.sends).toBe(0);
});

test("quote reads wallet and pool accounts without a signer, budget, journal or receipt", async () => {
  const { ctx, state, http, file } = fixture(false);
  const args = [
    "quote",
    "--network",
    "devnet",
    "--owner",
    create.owner,
    "--terms",
    file("terms", example),
  ];
  expect(() =>
    options([...args, "--apply", "--budget-lamports", "1"]),
  ).toThrow();
  ctx.args = options(args);
  ctx.journal = undefined;
  const result = (await run(ctx)) as Awaited<ReturnType<typeof quoteIntent>>;
  const { durationSeconds, ...terms } = example;
  expect(result).toMatchObject({
    network: "devnet",
    stage: "quoted",
    owner: create.owner,
    balances: create.terms.caps,
    terms: {
      ...terms,
      expiresAtUnixSeconds: String(
        BigInt(now / 1000) + BigInt(durationSeconds),
      ),
    },
    comparison: { feasibility: "feasible", snapshot: { contextSlot } },
  });
  expect(result.references.map((ref) => ref.sourceMint)).toEqual(sources);
  expect(result.firstSale).toEqual(result.comparison.candidates[0].legs[0]);
  expect(BigInt(result.firstSale!.minOut)).toBeGreaterThanOrEqual(
    MIN_UNATTENDED_RECEIPT,
  );
  expect(BigInt(result.firstSale!.minOut)).toBeLessThan(BigInt(terms.target));
  expect(result).not.toHaveProperty("receipt");
  expect(result).not.toHaveProperty("signature");
  expect(http).toEqual(["quota", "prices"]);
  file("terms", { ...example, mode: "complete_only" });
  expect(await run(ctx)).toMatchObject({
    terms: { mode: "complete_only" },
    comparison: { feasibility: "feasible" },
    firstSale: null,
  });
  expect(state.signerReads).toBe(0);
  expect(state.simulations).toBe(0);
  expect(state.sends).toBe(0);
});

test("the prefix itself must clear one Test USD without reaching the remaining target", () => {
  const chosen = {
    id: "selected",
    snapshotId: "isolated",
    kind: "complete",
    requiredCash: "2000000",
    feasibility: "feasible",
    reasons: [],
    searchTruncated: false,
    quotedNet: "2000000",
    benchmarkCostDecimal: "1",
    legs: [
      { sourceIndex: 0, amountIn: "1005000", minOut: "999999" },
      { sourceIndex: 1, amountIn: "1005000", minOut: "1000001" },
    ],
  } satisfies NonNullable<Parameters<typeof firstPatientSale>[1]>;
  const terms = { ...create.terms, target: chosen.requiredCash };
  expect(firstPatientSale(terms, chosen)).toBeNull();
  chosen.legs[0].minOut = chosen.legs[1].minOut = "1000000";
  expect(firstPatientSale(terms, chosen)).toEqual(chosen.legs[0]);
  expect(firstPatientSale(terms, chosen, "1000000")).toBeNull();
  expect(
    firstPatientSale({ ...terms, mode: "complete_only" }, chosen),
  ).toBeNull();
});

for (const [failure, reason] of [
  ["planner matches app", /independent/],
  ["payer matches app", /independent/],
  ["missing pool", /Demo paused before funding/],
  ["first leg reaches target", /qualifying first Patient sale/],
  ["no sale clears floors", /qualifying first Patient sale/],
] as const) {
  test("applied demo stops before creation for " + failure, async () => {
    const { ctx, state, file, journal, accounts, config } = fixture();
    if (failure === "planner matches app" || failure === "payer matches app")
      file("registry", {
        ...config,
        planner:
          failure === "planner matches app" ? create.planner : payerAddress,
      });
    if (failure === "missing pool") accounts.delete(r.sources[2].pool);
    const intent: CreateMandateParams = structuredClone(create);
    if (failure === "first leg reaches target") {
      intent.terms.target = "100000000";
      intent.terms.caps = ["500000000", "0", "0"];
      intent.terms.floors = [
        intent.terms.floors[0],
        { num: "0", den: "1" },
        { num: "0", den: "1" },
      ];
    }
    if (failure === "no sale clears floors")
      for (const floor of intent.terms.floors) floor.num = "40";
    file("intent", intent);
    await expect(run(ctx)).rejects.toThrow(reason);
    expect(state.simulations).toBe(0);
    expect(state.sends).toBe(0);
    expect(journal.pending()).toEqual([]);
    expect(ctx.remaining).toBe(budget);
  });
}

for (const [problem, reason] of [
  ["budget", /budget/i],
  ["payer", /payer/i],
  ["owner", /owner/i],
] as const) {
  test(
    "applied demo refuses a one-lamport shortfall in the " + problem,
    async () => {
      const { ctx, wallet, state, journal } = fixture();
      if (problem === "budget") {
        ctx.remaining = budget - 1n;
        ctx.args["budget-lamports"] = String(ctx.remaining);
      } else if (problem === "payer") {
        // Retained rent and two 10,000-lamport attempts, one lamport short.
        wallet(payerAddress, "349599");
      } else {
        // Include retained rent even when every owner ATA exists at funding.
        wallet(create.owner, "6964624");
      }
      const original = ctx.remaining;
      await expect(run(ctx)).rejects.toThrow(reason);
      expect(ctx.remaining).toBe(original);
      expect(journal.pending()).toEqual([]);
      expect(state.sends).toBe(0);
    },
  );
}

for (const expired of ["pool snapshot", "price observation", "mandate"]) {
  test(
    "only the " + expired + " expires while loading the owner signer",
    async () => {
      const { ctx, state, journal, file } = fixture();
      state.delay = "signer";
      state.delayMs = expired === "pool snapshot" ? 5001 : 1001;
      if (expired === "price observation")
        state.prices = () =>
          new Response(rawResponse(undefined, now - 119_000));
      if (expired === "mandate")
        file("intent", {
          ...create,
          terms: {
            ...create.terms,
            expiresAtUnixSeconds: String(now / 1000 + 1),
          },
        });
      await expect(run(ctx)).rejects.toThrow(/stale|expired/i);
      expect(state.ownerReads).toBe(2);
      expect(state.sends).toBe(0);
      expect(journal.pending()).toEqual([]);
      expect(ctx.remaining).toBe(budget);
    },
  );
}

for (const delay of ["broadcast", "dispatch"])
  test(
    "expiry after signing leaves a never-broadcast preparation reserved for reconciliation at " +
      delay,
    async () => {
      const { ctx, state, journal, wallet } = fixture();
      wallet(create.owner, "6964625");
      wallet(payerAddress, "349600");
      state.delay = delay;
      state.delayMs = 5001;
      expect(await run(ctx)).toMatchObject([
        { action: "create", stage: "prepared" },
      ]);
      expect(state.sends).toBe(0);
      expect(journal.pending()).toMatchObject([
        {
          firstBroadcastAt: null,
          stage: "prepared",
          reservedLamports: "4351600",
        },
      ]);
      expect(ctx.remaining).toBe(budget - 4_351_600n);
      const row = journal.pending()[0] as { signature: string };
      ctx.args = options([
        "reconcile",
        "--network",
        "devnet",
        "--signature",
        row.signature,
        "--rebroadcast",
        "--apply",
        "--budget-lamports",
        String(budget),
      ]);
      await expect(run(ctx)).rejects.toThrow("never sent");
      expect(state.sends).toBe(0);
      expect(journal.get(row.signature)).toMatchObject({
        stage: "prepared",
        firstBroadcastAt: null,
      });
    },
  );

test("the funded snapshot must reach the creation slot, even with fresh cached prices", async () => {
  const { ctx, http, state, activate, journal } = fixture();
  const demo = await prepareDemoExecution(ctx, create);
  const confirmed = String(BigInt(contextSlot) + 1n);
  await expect(demo.execute(activate(), confirmed)).rejects.toMatchObject({
    code: "MARKET_UNAVAILABLE",
  });
  expect(state.marketReads).toEqual([undefined, confirmed]);
  expect(http).toEqual(["quota", "prices"]);
  expect(state.simulations).toBe(0);
  expect(state.sends).toBe(0);
  expect(journal.pending()).toEqual([]);
});

test("a pre-funding sale cannot survive a loss of liquidity after funding", async () => {
  const { ctx, state, activate, accounts, journal } = fixture();
  const demo = await prepareDemoExecution(ctx, create);
  const address = activate();
  const illiquid = marketFixture({ now, outputs: ["5000", "5000", "5000"] });
  for (const { settlementVault } of r.sources)
    accounts.set(settlementVault, illiquid.records.get(settlementVault)!);
  await expect(demo.execute(address, contextSlot)).rejects.toThrow(
    /No qualifying/,
  );
  expect(state.marketReads).toEqual([undefined, contextSlot]);
  expect(state.signerReads).toBe(0);
  expect(state.simulations).toBe(0);
  expect(state.sends).toBe(0);
  expect(journal.pending()).toEqual([]);
});

for (const outcome of [
  "partial",
  "complete",
  "short credit",
  "wrong debit",
  "mixed slot",
]) {
  test(
    "demo checks the simulated one-leg effect before signing for " + outcome,
    async () => {
      const { ctx, state, activate, journal } = fixture(false);
      const demo = await prepareDemoExecution(ctx, create);
      const address = activate();
      const simulate = ctx.rpc.simulate;
      ctx.rpc.simulate = async (bytes, options) => {
        const result = await simulate(bytes, options);
        expect(options?.accounts).toEqual([address]);
        expect(options?.minContextSlot).toBe(contextSlot);
        const { message } = decodeTransaction(bytes);
        const ix = decodeInstruction(message.compiledInstructions.at(-1)!.data);
        if (ix.tag !== "execute") throw Error("Expected a batch");
        expect(ix.params.kind).toBe("partial");
        expect(ix.params.legs).toHaveLength(1);
        const [leg] = ix.params.legs;
        const after = mandate(r);
        after.accounting.sequence = "1";
        after.accounting.spent[leg.sourceIndex] =
          outcome === "wrong debit"
            ? String(BigInt(leg.amountIn) - 1n)
            : leg.amountIn;
        after.accounting.raised =
          outcome === "short credit"
            ? String(BigInt(leg.minOut) - 1n)
            : leg.minOut;
        if (outcome === "complete") {
          after.accounting.raised = after.terms.target;
          after.accounting.lifecycle = "completed";
        }
        return {
          ...result,
          accounts: [
            {
              ...account(address, encodeMandate(after), r.programAddress),
              contextSlot: outcome === "mixed slot" ? "100" : contextSlot,
            },
          ],
        };
      };
      const execution = demo.execute(address, contextSlot);
      if (outcome === "partial") {
        expect(await execution).toMatchObject({
          action: "execute",
          stage: "simulated",
          reservedLamports: "10000",
        });
      } else {
        await expect(execution).rejects.toThrow(
          /simulated Patient mandate|expected active partial sale/,
        );
      }
      expect(state.marketReads).toEqual([undefined, contextSlot]);
      expect(state.simulations).toBe(1);
      expect(state.signerReads).toBe(0);
      expect(state.sends).toBe(0);
      expect(journal.pending()).toEqual([]);
    },
  );
}
