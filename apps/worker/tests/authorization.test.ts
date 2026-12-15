import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import {
  DEVNET_GENESIS_HASH,
  SYSTEM_PROGRAM,
  SERVICE_HEADER,
  WALLET_HEADER,
  encodeMandate,
  type AccountRead,
  type CreateMandateParams,
} from "@foliocash/contracts";
import { decodeTransaction, deriveAta } from "@foliocash/sdk";
import { matchesRecordedPlan } from "@foliocash/planner";
import { authenticate, type IdentityProvider } from "@foliocash/service-auth";
import {
  create,
  account,
  key,
  mandate,
  payer,
  planner,
} from "../../../packages/sdk/tests/fixtures";
import { series } from "../../../packages/planner/tests/references";
import {
  marketFixture,
  contextSlot,
  terms,
} from "../../../packages/planner/tests/market";
import { privateApi } from "../src/api";
import { Jobs } from "../src/jobs";
import { WorkerHealth, Circuits } from "../src/health";
import { Markets } from "../src/market";
import { PlannerLoop } from "../src/planner-loop";
import { meteredFetch, missingSettings, signer } from "../src/runtime";
import { Subscriptions } from "../src/subscription";
import { verifyProgram } from "../src/launch";
import type { Chain } from "../src/chain";
import {
  b,
  r,
  funds,
  principal,
  other,
  treasury,
  db,
  attempt,
  validity,
} from "./fixtures";
const config = {
  genesisHash: DEVNET_GENESIS_HASH,
  registry: r,
  planner: b.planner,
} as const;
const appId = "isolated";
const provider: IdentityProvider = {
  verify: async (token) => {
    if (token !== "owner.test.signature")
      throw Error("secret error text never goes in a response");
    return {
      user_id: "id",
      session_id: "active",
      issuer: "privy.io",
      app_id: appId,
      expiration: Math.floor(Date.now() / 1000) + 300,
    };
  },
  user: async (id) => ({
    id,
    is_guest: false,
    linked_accounts: [
      {
        type: "wallet",
        chain_type: "solana",
        address: principal.owner,
        verified_at: 1,
      },
    ],
  }),
};
const secret = "x".repeat(48);
const headers = {
  [SERVICE_HEADER]: secret,
  [WALLET_HEADER]: principal.owner,
  authorization: "Bearer owner.test.signature",
  "content-type": "application/json",
};
function req(
  path: string,
  body?: unknown,
  change: Record<string, string> = {},
) {
  return new Request("http://worker" + path, {
    method: body ? "POST" : "GET",
    headers: { ...headers, ...change },
    body: JSON.stringify(body),
  });
}
function worker() {
  const { jobs } = db();
  let calls = 0;
  const unexpected = async () => {
    calls++;
    throw Error("no RPC expected");
  };
  const rpc: Chain = {
    assertDevnet: unexpected,
    getMultipleAccounts: unexpected,
    getAccount: unexpected,
    getSignatureStatus: unexpected,
    getLatestBlockhash: unexpected,
    request: unexpected,
    send: unexpected,
    simulate: unexpected,
  };
  const markets = new Markets(jobs, rpc, config, {
    references: unexpected,
    research: unexpected,
  });
  const loop = new PlannerLoop(markets, { planner, relayer: payer, treasury });
  return {
    loop,
    jobs,
    markets,
    rpc,
    calls: () => calls,
    api: privateApi(secret, () => ({ loop, appId, provider })),
  };
}

test("without runtime configuration only liveness succeeds; readiness and private operations fail closed", async () => {
  const api = privateApi("", () => undefined);
  expect((await api(req("/healthz"))).status).toBe(200);
  const ready = await api(req("/readyz"));
  expect(ready.status).toBe(503);
  expect(await ready.json()).toMatchObject({
    ready: false,
    grantService: "paused",
  });
  expect((await api(req("/api/status"))).status).toBe(401);
  const privateRoute = privateApi(secret, () => undefined);
  expect((await privateRoute(req("/api/portfolio"))).status).toBe(503);
  expect(missingSettings({})).toContain("WORKER_SHARED_SECRET");
  expect(missingSettings({}, true)).not.toContain("PLANNER_KEYPAIR_PATH");
});

test("service authority, identity, selected wallet, owner and recipient are independently checked", async () => {
  const w = worker();
  for (const [change, expected] of [
    [{ [SERVICE_HEADER]: "wrong" }, 401],
    [{ authorization: "Bearer invalid.test.signature" }, 401],
    [{ [WALLET_HEADER]: other.owner }, 403],
  ] as const) {
    const response = await w.api(req("/api/grants/starter", {}, change));
    expect(response.status).toBe(expected);
    expect(await response.text()).not.toContain("secret error");
  }
  expect(
    (await w.api(req("/api/grants/starter", { wallet: principal.owner })))
      .status,
  ).toBe(400);
  const id = await authenticate(new Headers(headers), appId, provider);
  const grant = w.jobs.reserveGrant(id, funds),
    otherGrant = w.jobs.reserveGrant(other, funds);
  expect((await w.api(req("/api/grants/" + grant.id))).status).toBe(200);
  expect((await w.api(req("/api/grants/" + otherGrant.id))).status).toBe(404);
  expect((await w.api(req("/api/grants/starter", {}))).status).toBe(200);
  for (const params of [
    ...[
      b.planner,
      b.relayer,
      b.grantTreasury,
      b.bootstrapAuthority,
      b.upgradeAuthority,
      b.liquidityAuthority,
      b.mintAuthority,
      r.address,
      r.programAddress,
      r.sources[0].mint,
      deriveAta(create.owner, r.settlementMint),
      SYSTEM_PROGRAM,
    ].map((recipient) => ({ ...create, recipient })),
    { ...create, recipient: principal.owner, owner: other.owner },
    { ...create, recipient: principal.owner, planner: other.owner },
  ]) {
    // Use a separate rate-limit window for each independently tested identity.
    const candidate = worker();
    expect(
      (await candidate.api(req("/api/mandates/build", { params }))).status,
    ).toBe(403);
    expect(candidate.calls()).toBe(0);
  }
  expect(w.calls()).toBe(0);
  expect(w.jobs.usage("grant").count).toBe(2n);
});

test("only a draft explains the gap, and a waiting mandate keeps replayable evidence", async () => {
  const { markets, jobs, calls } = worker();
  try {
    const m = await marketFixture().load();
    const t = terms({
      mode: "complete_only",
      target: "100000000",
      caps: ["20000000", "20000000", "20000000"],
    });
    const draft = markets.compare(m, t, "draft").result;
    const funding = markets.compare(m, t, "funding").result;
    expect(draft.reasons.join(" ")).toContain("40.229763 Test USD");
    expect(funding.feasibility).toBe("no_plan_found");
    expect(matchesRecordedPlan(m, t, funding)).toBe(true);
    expect({ ...draft, elapsedMs: 0, reasons: [] }).toEqual({
      ...funding,
      elapsedMs: 0,
      reasons: [],
    });
    expect(calls()).toBe(0);
  } finally {
    jobs.close();
  }
});

test("funding binds the selected wallet, beneficiary, immutable terms and simulated ATA without requiring the recipient to sign", async () => {
  const f = marketFixture();
  const jobs = new Jobs(
    db().file + ".recipient.sqlite",
    {
      ...b,
      registryHash: f.registry.registryHash,
      relayerBudgetLamports: "10000",
    },
    "initialize",
  );
  const owner = f.owner;
  const principal = { ...other, owner };
  const input = { ...create, owner, terms: terms() };
  const wallet = (address: string) => ({
    ...account(address, Buffer.alloc(0), SYSTEM_PROGRAM),
    contextSlot,
  });
  f.records.set(owner, wallet(owner));
  f.records.set(b.relayer, wallet(b.relayer));
  const recipient = wallet(input.recipient);
  let simulated = input;
  let calls = 0;
  let after: AccountRead | null = null;
  const unexpected = async () => {
    throw Error("No network or signing");
  };
  const rpc: Chain = {
    ...f.input.rpc,
    getAccount: async (address) => f.records.get(address) ?? null,
    getLatestBlockhash: async () => ({ ...validity, contextSlot }),
    getSignatureStatus: unexpected,
    send: unexpected,
    request: async (method) => {
      if (method === "getMinimumBalanceForRentExemption") return "1000";
      if (method === "getFeeForMessage") return { value: "5000" };
      throw Error("Unexpected RPC request");
    },
    simulate: async (_bytes, options) => {
      ++calls;
      const m = mandate(f.registry, simulated);
      const created = {
        ...account(m.address, encodeMandate(m), f.registry.programAddress),
        contextSlot,
      };
      return {
        err: null,
        logs: [],
        unitsConsumed: "10000",
        contextSlot,
        accounts: [
          { ...wallet(owner), lamports: "4991000" },
          created,
          ...(options?.accounts?.length === 3 ? [after] : []),
        ],
      };
    },
  };
  const markets = new Markets(
    jobs,
    rpc,
    {
      ...config,
      registry: f.registry,
    },
    {
      references: async () => f.input.references,
      research: unexpected,
    },
  );
  try {
    for (const mode of ["patient", "complete_only"] as const) {
      for (const state of ["owner", "fresh", "funded"]) {
        const payout = state === "owner" ? owner : input.recipient;
        simulated = { ...input, recipient: payout, terms: terms({ mode }) };
        after = state === "funded" ? recipient : null;
        if (after) f.records.set(recipient.address, after);
        else f.records.delete(recipient.address);
        const result = await markets.build(principal, simulated);
        expect(result.params).toEqual(simulated);
        expect(result.plan.owner).toBe(owner);
        const tx = decodeTransaction(
          Buffer.from(result.transactionBase64, "base64"),
        );
        const message = tx.message;
        expect(message.header.numRequiredSignatures).toBe(1);
        expect(message.staticAccountKeys[0].toBase58()).toBe(owner);
        const instruction = message.compiledInstructions.at(-1)!;
        const keys = instruction.accountKeyIndexes.map((i) =>
          message.staticAccountKeys[i].toBase58(),
        );
        expect(keys[2]).toBe(payout);
        expect(keys[6]).toBe(deriveAta(payout, f.registry.settlementMint));
        expect(keys[11]).toBe(deriveAta(owner, f.registry.sources[0].mint));
      }
    }
    expect(calls).toBe(6);
    simulated = input;
    for (const invalid of [
      { ...recipient, executable: true },
      { ...recipient, data: Buffer.alloc(80) },
      { ...recipient, owner: f.registry.programAddress },
      { ...account(recipient.address, Buffer.alloc(165)), contextSlot },
    ]) {
      f.records.set(recipient.address, invalid);
      await expect(markets.build(principal, input)).rejects.toMatchObject({
        code: "INVALID_RECIPIENT_ACCOUNT",
      });
    }
    expect(calls).toBe(6);
    f.records.set(recipient.address, recipient);
    after = { ...recipient, executable: true };
    await expect(markets.build(principal, input)).rejects.toMatchObject({
      code: "INVALID_RECIPIENT_ACCOUNT",
    });
    after = recipient;
    for (const patch of [
      { recipient: owner },
      { recipient: other.owner },
      { planner: other.owner },
      { nonceHex: "00".repeat(16) },
      { terms: terms({ target: "749999999" }) },
    ] satisfies Partial<CreateMandateParams>[]) {
      simulated = { ...input, ...patch };
      await expect(markets.build(principal, input)).rejects.toThrow();
    }
    expect(calls).toBe(12);
    expect(jobs.pending()).toHaveLength(0);
    expect(jobs.usage("grant").count).toBe(0n);
    // A second request uses up the last budget while setup is in flight.
    // The returned bytes would invite an owner to fund a stranded mandate.
    simulated = input;
    const run = rpc.simulate;
    rpc.simulate = async (...args) => {
      const result = await run(...args);
      const pending = attempt();
      pending.mandate = mandate(f.registry, simulated);
      pending.snapshot.registryHash = f.registry.registryHash;
      jobs.reserveAttempt(pending, "10000", "10000");
      return result;
    };
    await expect(markets.build(principal, input)).rejects.toMatchObject({
      code: "AUTHORIZATIONS_PAUSED",
    });
    expect(calls).toBe(13);
    expect(jobs.usage("attempt").held).toBe(10000n);
    expect(markets.health.read().ready).toBeFalse();
  } finally {
    jobs.close();
  }
});

test("operational hold and per-user limits apply before RPC and unaffected grants remain inspectable", async () => {
  const w = worker();
  w.markets.health.operationalPause = "Rehearsal";
  const response = await w.api(req("/api/grants/starter", {}));
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "GRANT_PAUSED" });
  for (let i = 0; i < 4; i++)
    expect((await w.api(req("/api/grants/starter", {}))).status).toBe(503);
  expect((await w.api(req("/api/grants/starter", {}))).status).toBe(429);
  expect(w.calls()).toBe(0);
  expect(w.jobs.pending()).toHaveLength(0);
});

test("worker reservations survive restarts, rotate fairly and prune only expired evidence", () => {
  const { jobs, reopen } = db();
  const now = Date.now(),
    old = now - 8 * 86400000;
  const intent = attempt();
  const j = jobs.reserveAttempt(intent, "10000", "20000", old);
  const g = jobs.reserveGrant(principal, funds, old + 1);
  expect(jobs.pending(1)[0].id).toBe(j.id);
  jobs.rotate(j.id, now);
  expect(jobs.pending(1)[0].id).toBe(g.id);
  const refs = series(
    r.sources.map((s) => s.mint),
    undefined,
    old,
  ).map((o, i) => ({ ...o, id: ["a", "b", "c"][i] }));
  jobs.remember({ ...intent.snapshot, fetchedAt: old }, { kept: true }, refs);
  jobs.remember(
    { ...intent.snapshot, fetchedAt: old, id: "old" },
    { stale: true },
    [],
  );
  jobs.note("history", "OLD", old);
  jobs.note("history", "CURRENT", now);
  expect(() => jobs.note("token", "https://private")).toThrow("diagnostic");
  jobs.prune(now);
  const a = reopen();
  expect(a.db.query("SELECT id FROM snapshots").all()).toEqual([
    { id: "test" },
  ]);
  expect(a.db.query("SELECT detail FROM diagnostics").all()).toEqual([
    { detail: "CURRENT" },
  ]);
  expect(
    a.db.query("SELECT id FROM reference_observations").all(),
  ).toHaveLength(3);
  a.fail(j.id, "UNSIGNED_STALE");
  a.prune(now);
  expect(a.db.query("SELECT id FROM snapshots").all()).toHaveLength(0);
  expect(
    a.db.query("SELECT id FROM reference_observations").all(),
  ).toHaveLength(0);
  expect(a.grantFor(principal)?.idempotencyKey).toBe(g.id);
  expect(a.usage("attempt").total).toBe(0n);
});

test("heartbeat, genuine observations and confirmed fills have independent timestamps", () => {
  const { jobs } = db(),
    h = new WorkerHealth(jobs);
  const now = Math.floor(Date.now() / 1000) * 1000;
  h.observedChain(now);
  h.observedReferences(
    series(
      r.sources.map((s) => s.mint),
      undefined,
      now,
    ),
  );
  h.heartbeatAt = now;
  expect(h.read(now).ready).toBe(false);
  h.relayerAvailable = b.relayerBudgetLamports;
  expect(h.read(now)).toMatchObject({ ready: true, lastFillAt: null });
  expect(h.read(now + 46000).reason).toContain("heartbeat");
  h.heartbeatAt = now + 61000;
  h.idle = true;
  expect(h.read(now + 61000).reason).toContain("idle");
  h.observedChain(now + 120001);
  h.heartbeatAt = now + 120001;
  h.idle = false;
  expect(h.read(now + 120001).reason).toContain("stale");
  const c = new Circuits();
  for (let i = 0; i < 3; i++) {
    c.fail("discovery", now);
    c.success("identity");
  }
  expect(c.allowed("discovery", now + 14999)).toBe(false);
  expect(c.allowed("discovery", now + 15000)).toBe(true);
  c.fail("discovery", now + 15000);
  expect(c.allowed("discovery", now + 44999)).toBe(false);
  c.success("discovery");
  expect(c.allowed("discovery", now + 15001)).toBe(true);
});
test("the Solana request budget shares a sliding window and respects explicit provider backoff", async () => {
  let now = 0,
    requests = 0;
  const call = meteredFetch(
    "2",
    async (_url, options) => {
      expect(options.redirect).toBe("error");
      requests++;
      return requests === 3
        ? new Response("hold", {
            status: 429,
            headers: { "Retry-After": "90" },
          })
        : new Response("ok");
    },
    () => now,
  );
  const send = () => call("https://invalid.example", {});
  await send();
  await send();
  await expect(send()).rejects.toThrow("quota");
  now = 60000;
  expect((await send()).status).toBe(429);
  now = 149999;
  await expect(send()).rejects.toThrow();
  now = 150000;
  expect((await send()).ok).toBe(true);
  expect(requests).toBe(4);
  expect(() => meteredFetch("0")).toThrow();
});
test("WS subscribes only to this planner and relevant pools, reopens with backoff and ignores stale sockets", () => {
  const sockets: WebSocket[] = [],
    sent: string[] = [];
  let wakes = 0,
    schedule: (() => void) | undefined,
    timeout = 0;
  const subs = new Subscriptions(
    "wss://invalid.example",
    config,
    () => wakes++,
    () => {
      const w = {
        send: (msg: string) => sent.push(msg),
        close: () => {},
      } as unknown as WebSocket;
      sockets.push(w);
      return w;
    },
    (f, d) => {
      schedule = f;
      timeout = d;
      return () => {
        schedule = undefined;
      };
    },
  );
  subs.start();
  sockets[0].onopen!(new Event("open"));
  const subscribe = JSON.parse(sent[0]);
  expect(subscribe.params[1].filters).toEqual([
    { dataSize: 388 },
    { memcmp: { offset: 90, bytes: b.planner } },
  ]);
  const reply = (n: number, value: unknown) =>
    sockets[n].onmessage!(
      new MessageEvent("message", {
        data: JSON.stringify({ jsonrpc: "2.0", ...(value as object) }),
      }),
    );
  reply(0, { id: "1", result: 11 });
  expect(subs.connected).toBe(true);
  reply(0, { method: "programNotification", params: { subscription: 12 } });
  expect(wakes).toBe(1);
  reply(0, { method: "programNotification", params: { subscription: 11 } });
  expect(wakes).toBe(2);
  subs.setMarkets(true);
  expect(subs.connected).toBe(false);
  reply(0, { method: "programNotification", params: { subscription: 11 } });
  expect(wakes).toBe(2);
  sockets[1].onopen!(new Event("open"));
  expect(
    sent.filter((s) => JSON.parse(s).method === "accountSubscribe").length,
  ).toBe(
    new Set(
      r.sources.flatMap((s) => [
        s.pool,
        s.sourceVault,
        s.settlementVault,
        s.ammConfig,
      ]),
    ).size,
  );
  reply(1, { error: { code: -1 } });
  expect(timeout).toBeGreaterThanOrEqual(1000);
  expect(timeout).toBeLessThan(1500);
  schedule!();
  expect(sockets.length).toBe(3);
  subs.stop();
  expect(subs.connected).toBe(false);
  expect(() => new Subscriptions("ws://insecure", config, () => {})).toThrow(
    "WSS",
  );
});

test("the worker requires distinct WebSocket acknowledgments for every active market before trusting notifications", () => {
  for (const fixture of [
    "valid",
    "duplicate",
    "unknown",
    "duplicate request",
    "overflow",
    "malformed",
    "send interrupted",
  ] as const) {
    const sent: string[] = [];
    let retries = 0,
      wakes = 0,
      closed = false;
    const socket = {
      send(raw: string) {
        if (fixture === "send interrupted" && sent.length === 1)
          throw Error("socket closed");
        sent.push(JSON.parse(raw).id);
      },
      close() {
        closed = true;
      },
    } as unknown as WebSocket;
    const sub = new Subscriptions(
      "wss://invalid.example",
      config,
      () => wakes++,
      () => socket,
      (_, delay) => {
        if (delay !== 12000) retries++;
        return () => {};
      },
    );
    const receive = (msg: object) =>
      socket.onmessage!(
        new MessageEvent("message", {
          data: JSON.stringify({ jsonrpc: "2.0", ...msg }),
        }),
      );
    sub.setMarkets(true);
    sub.start();
    socket.onopen!(new Event("open"));
    if (fixture !== "send interrupted") {
      expect(sent.length).toBe(11);
      // Reverse-order replies and a valid subscription ID of zero are legal.
      const [first, second, ...rest] = sent.reverse();
      receive({ id: first, result: 0 });
      receive({ method: "accountNotification", params: { subscription: 0 } });
      expect(sub.connected).toBeFalse();
      expect(wakes).toBe(0);
      receive({
        id:
          fixture === "unknown"
            ? "99"
            : fixture === "duplicate request"
              ? first
              : second,
        result:
          fixture === "duplicate"
            ? 0
            : fixture === "overflow"
              ? "18446744073709551616"
              : fixture === "malformed"
                ? { id: 1 }
                : 1,
      });
      for (const [index, id] of rest.entries())
        receive({ id, result: index + 2 });
    }
    if (fixture === "valid") {
      expect(sub.connected).toBeTrue();
      expect(wakes).toBe(1);
      receive({ method: "accountNotification", params: { subscription: 0 } });
      expect(wakes).toBe(2);
      expect(retries).toBe(0);
    } else {
      expect(sub.connected).toBeFalse();
      expect(closed).toBeTrue();
      expect(wakes).toBe(0);
      expect(retries).toBe(1);
    }
    sub.stop();
  }
});

test("program data, deployment slot, padding, key and executable hash are checked as one identity", async () => {
  const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
  const address = r.programAddress;
  const [data] = PublicKey.findProgramAddressSync(
    [new PublicKey(address).toBytes()],
    new PublicKey(loader),
  );
  const programBytes = Buffer.alloc(36);
  programBytes.writeUInt32LE(2);
  programBytes.set(data.toBytes(), 4);
  const program = {
    ...account(address, programBytes, loader),
    executable: true,
  };
  const elf = Buffer.alloc(64, 7),
    raw = Buffer.alloc(45 + elf.length + 8);
  raw.writeUInt32LE(3);
  raw.writeBigUInt64LE(55n, 4);
  raw[12] = 1;
  raw.set(new PublicKey(b.upgradeAuthority).toBytes(), 13);
  raw.set(elf, 45);
  const expected = {
    address,
    programData: data.toBase58(),
    bytes: elf.length,
    slot: "55",
    upgradeAuthority: b.upgradeAuthority,
    sha256: createHash("sha256").update(elf).digest("hex"),
  };
  const rpc = {
    getAccount: async (a: string) =>
      a === address ? program : account(data.toBase58(), raw, loader),
  };
  await verifyProgram(rpc, expected);
  for (const patch of [
    { slot: "54" },
    { upgradeAuthority: key("new") },
    { programData: key("substitute") },
    { sha256: "0".repeat(64) },
    { bytes: 65 },
  ]) {
    await expect(
      verifyProgram(rpc, { ...expected, ...patch }),
    ).rejects.toThrow();
  }
  raw[raw.length - 1] = 1;
  await expect(verifyProgram(rpc, expected)).rejects.toThrow("changed");
  await expect(signer("local.json", b.planner)).rejects.toThrow("absolute");
});
