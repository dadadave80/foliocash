/** Intercept every request in the isolated React harness. No real endpoint is reachable. */
import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { base64, base58 } from "@scure/base";
import {
  ATA_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  WALLET_HEADER,
  CreateMandateParamsSchema,
  GrantStatusSchema,
  type MandateView,
} from "@foliocash/contracts";
import {
  deriveAta,
  decodeTransaction,
  encodeMandate,
  encodeRegistry,
  verifySignedTransaction,
} from "@foliocash/sdk";
import {
  params,
  portfolio,
  config,
  key,
  blockhash,
  owner,
  mandate,
} from "../fixtures";
import { example } from "./request-scenarios";
import { active, funding, partial, plan, type Route } from "../flows";
import { DEVNET_HTTP, browserRpc } from "../../lib/owner/chain";
import { BrowserJournal } from "../../lib/owner/journal";
import { compose } from "../../lib/owner/orders";
import { three } from "../../lib/format";

const store = sessionStorage;
const scenario = () => store.getItem("scenario");
export function record(name: string) {
  store.setItem(name, String(BigInt(store.getItem(name) ?? "0") + 1n));
}
export async function interruptedCancellation() {
  const action = { kind: "cancel" as const, mandate: active };
  const tx = await compose(browserRpc(), action, blockhash);
  tx.sign([owner]);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes),
    now = Date.now();
  await new BrowserJournal().record({
    action,
    blockhash,
    contextSlot: "100",
    lastValidBlockHeight: "250",
    feeLamports: "5000",
    maximumDebitLamports: "5000",
    owner: params.owner,
    signature,
    signedBase64: base64.encode(bytes),
    stage: "prepared",
    createdAt: now,
    updatedAt: now,
    submittedAt: null,
    slot: null,
    returned: null,
  });
  store.setItem("interrupted", "1");
}
function position(): MandateView {
  const mode = scenario();
  if (mode?.startsWith("request-")) return example(mode).current;
  if (scenario() === "settled") {
    const funded = mandate(
      config.registry,
      CreateMandateParamsSchema.parse(
        JSON.parse(store.getItem("settledParams")!),
      ),
    );
    funded.accounting = {
      sequence: "1",
      raised: "4000001",
      spent: ["2000000", "2000000", "0"],
      lifecycle: "completed",
    };
    return funded;
  }
  const current = structuredClone(active);
  if (scenario() === "paid-owner") {
    // The owner can return after the original sale deadline has passed.
    current.terms.expiresAtUnixSeconds = "1700000000";
    current.accounting = {
      sequence: "1",
      raised: current.terms.target,
      spent: ["500000000", "250000000", "0"],
      lifecycle: "completed",
    };
  }
  if (scenario() === "receipt" || scenario() === "cancelled")
    current.accounting = {
      sequence: "1",
      raised: "99500000",
      spent: ["100000000", "0", "0"],
      lifecycle: scenario() === "cancelled" ? "cancelled" : "active",
    };
  return current;
}
function wireAccount(address: string) {
  const r = config.registry,
    m = position();
  const packed = (
    owner: string,
    data = new Uint8Array(0) as Uint8Array,
    executable = false,
  ) => ({
    owner,
    executable,
    lamports: "100000000",
    data: [base64.encode(data), "base64"],
  });
  if (address === params.owner) return packed(SYSTEM_PROGRAM);
  if (
    address === r.programAddress ||
    address === ATA_PROGRAM ||
    address === TOKEN_PROGRAM
  )
    return packed(SYSTEM_PROGRAM, undefined, true);
  if (address === r.address) return packed(r.programAddress, encodeRegistry(r));
  if (scenario()?.startsWith("balance-")) {
    const mints = [...r.sources.map((s) => s.mint), r.settlementMint];
    const index = mints.findIndex(
      (mint) => deriveAta(params.owner, mint) === address,
    );
    if (index >= 0) {
      if (index === 1) return null;
      const data = new Uint8Array(165);
      data.set(base58.decode(mints[index]), 0);
      const wrongOwner = scenario() === "balance-wrong-owner" && index === 3;
      data.set(base58.decode(wrongOwner ? params.planner : params.owner), 32);
      new DataView(data.buffer).setBigUint64(
        64,
        [460000000n, 0n, 479639884n, 142000001n][index],
        true,
      );
      data[108] = 1;
      return packed(TOKEN_PROGRAM, data);
    }
  }
  if (address === m.address)
    return scenario() === "service-only"
      ? null
      : packed(r.programAddress, encodeMandate(m));
  if (address === SYSVAR_CLOCK_PUBKEY.toBase58()) {
    const data = new Uint8Array(40);
    new DataView(data.buffer).setBigUint64(0, 100n, true);
    new DataView(data.buffer).setBigInt64(
      32,
      scenario()?.startsWith("request-")
        ? BigInt(example(scenario()!).clock) / 1000n
        : 1800000000n,
      true,
    );
    return packed("Sysvar1111111111111111111111111111111111111", data);
  }
  if (
    address === r.settlementMint ||
    r.sources.some((s) => s.mint === address)
  ) {
    const data = new Uint8Array(82);
    data[44] = 6;
    data[45] = 1;
    return packed(TOKEN_PROGRAM, data);
  }
  const i = r.sources.findIndex(
    (s) => deriveAta(m.address, s.mint) === address,
  );
  if (i >= 0) {
    if (
      scenario() === "request-closed" ||
      (scenario() === "request-returned" && i === 2)
    )
      return null;
    const data = new Uint8Array(165);
    data.set(base58.decode(r.sources[i].mint), 0);
    data.set(base58.decode(m.address), 32);
    new DataView(data.buffer).setBigUint64(
      64,
      BigInt(m.terms.caps[i]) -
        BigInt(m.accounting.spent[i]) +
        (scenario()?.startsWith("request-") ||
        (scenario() === "paid-owner" && i === 0)
          ? 0n
          : 1n),
      true,
    );
    data[108] = 1;
    return packed(TOKEN_PROGRAM, data);
  }
  return null;
}
async function rpc(method: string, args: unknown[]) {
  const context = (value: unknown) => ({ context: { slot: "100" }, value });
  switch (method) {
    case "getGenesisHash":
      return config.genesisHash;
    case "getMultipleAccounts":
      return context((args[0] as string[]).map(wireAccount));
    case "getAccountInfo":
      return context(wireAccount(String(args[0])));
    case "getProgramAccounts":
      return context([
        { pubkey: active.address, account: wireAccount(active.address) },
      ]);
    case "getBlockHeight":
      return scenario() === "lapse" ? "251" : "101";
    case "getTransaction":
      return null;
    case "getFeeForMessage":
      return context("5000");
    case "getMinimumBalanceForRentExemption":
      return args[0] === 388 ? "3000000" : "2000000";
    case "getLatestBlockhash":
      return context({ blockhash, lastValidBlockHeight: "250" });
    case "simulateTransaction":
      return context({ err: null, logs: [], unitsConsumed: "25000" });
    case "getSignatureStatuses":
      return context([null]);
    case "sendTransaction": {
      record("sends");
      const bytes = base64.decode(String(args[0]));
      const signature = await verifySignedTransaction(bytes);
      store.setItem(
        "sentKeys",
        JSON.stringify(
          decodeTransaction(bytes).message.staticAccountKeys.map((k) =>
            k.toBase58(),
          ),
        ),
      );
      if (scenario() === "timeout") throw Error("Simulated timeout");
      return signature;
    }
    default:
      throw Error("Unexpected fixture RPC method " + method);
  }
}
const failure = (message: string) =>
  Response.json(
    { code: "SERVICE_PAUSED", message, retryable: true },
    { status: 503 },
  );
const json = Response.json.bind(Response);
export const fixtureFetch = (async (
  input: RequestInfo | URL,
  init?: RequestInit,
) => {
  const url = new URL(String(input), location.origin);
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  if (url.origin === DEVNET_HTTP)
    return json({
      jsonrpc: "2.0",
      id: body.id,
      result: await rpc(body.method, body.params),
    });
  const a = new Headers(init?.headers);
  const path = url.pathname;
  const mode = scenario();
  const route: Route =
    mode === "waiting"
      ? "waiting"
      : mode === "incomplete"
        ? "incomplete"
        : "quoted";
  const p = portfolio(mode === "stale" ? Date.now() - 125_000 : Date.now());
  if (path === "/api/config") return json(config);
  if (mode === "balance-connected" && path !== "/api/verification")
    record("workerRequests");
  if (path === "/api/status") return json(p.health);
  if (path === "/api/verification")
    return json({
      label: "Verification in progress.",
      checkedAt: null,
      sourceCommit: null,
      theoremCount: 0,
      upgradeAuthority: null,
    });
  const wallet = store.getItem("wallet") || params.owner;
  if (
    a.get(WALLET_HEADER) !== wallet ||
    a.get("authorization") !== "Bearer test-only"
  )
    return failure("Incorrect wallet identity");
  if (
    mode === "offline" ||
    mode === "request-offline" ||
    mode === "cancelled" ||
    mode?.startsWith("balance-")
  )
    return failure("Planner paused for this test.");
  if (wallet !== params.owner)
    return failure("No holdings in the second isolated wallet.");
  const current = position();
  if (mode?.startsWith("request-")) {
    const fixture = example(mode);
    p.unixTimestamp = String(fixture.clock / 1000);
    p.health.lastReferenceAt = fixture.clock - 33000;
    p.health.lastFillAt = fixture.attempts.at(-1)?.progress.createdAt ?? null;
  }
  p.mandates = mode === "settled" ? [active, current] : [current];
  if (path === "/api/portfolio") {
    // Comparison deadlines and the review's display clock advance together.
    p.unixTimestamp = String(Math.floor(Date.now() / 1000));
    if (
      mode === "first-visit" ||
      mode === "claimed-empty" ||
      mode === "exhausted"
    ) {
      p.mandates = [];
      p.settlement = "0";
      const saved = mode !== "exhausted" && store.getItem("test-claim");
      p.grant = saved ? GrantStatusSchema.parse(JSON.parse(saved)) : null;
      if (mode === "first-visit" && p.grant?.progress.stage === "finalized") {
        p.balances = p.grant.sourceAmounts;
        p.nativeLamports = p.grant.lamports;
      } else {
        p.nativeLamports = "0";
        p.balances = three(() => "0");
        p.benchmarkValues = three(() => "0");
      }
    }
    if (mode === "unordered")
      p.mandates.push(
        mandate(config.registry, { ...params, nonceHex: "01".repeat(16) }),
      );
    if (mode === "rotated-planner") p.config.planner = key("new-planner");
    if (mode === "exhausted") p.health.grantService = "exhausted";
    return json(p);
  }
  if (path === "/api/plans") {
    record("quotes");
    return json(plan(body.terms, route));
  }
  if (path === "/api/mandates/build") {
    const build = funding(
      mode === "redirected"
        ? { ...body.params, recipient: params.owner }
        : body.params,
      route,
    );
    if (mode === "tampered")
      build.transactionBase64 = base64.encode(new Uint8Array(128));
    return json(build);
  }
  if (path.startsWith("/api/grants/")) {
    const first = path === "/api/grants/starter",
      n = Date.now();
    if (first) record("claims");
    const signature = base58.encode(new Uint8Array(64).fill(3));
    const progress = {
      stage: first ? "submitted" : "finalized",
      signature,
      createdAt: n - 1400,
      updatedAt: n,
      submittedAt: n - 1200,
      blockhash,
      lastValidBlockHeight: "250",
      ...(first ? {} : { slot: "95" }),
    };
    const claim = GrantStatusSchema.parse({
      progress,
      owner: params.owner,
      idempotencyKey: "test-claim",
      registryHash: config.registry.registryHash,
      sourceAmounts: three(() => "500000000"),
      lamports: "9952538",
    });
    store.setItem("test-claim", JSON.stringify(claim));
    return json(claim);
  }
  if (path === "/api/mandates/" + current.address)
    return json({
      mandate: current,
      contextSlot: p.contextSlot,
      unixTimestamp: p.unixTimestamp,
      vaults: p.balances,
      health: p.health,
      lastObservation:
        mode === "settled" ? null : "Waiting for new qualifying prices.",
    });
  if (path === "/api/mandates/" + current.address + "/attempts")
    return json({
      mandate: current.address,
      attempts: mode?.startsWith("request-")
        ? example(mode).attempts
        : mode === "receipt"
          ? [partial()]
          : [],
    });
  return failure("No matching service fixture");
}) as typeof window.fetch;
