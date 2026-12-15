import { createHmac } from "node:crypto";
import { Database } from "bun:sqlite";
import { z } from "zod";
import {
  readExecutionReceipt,
  verifyMandateAccount,
  type DevnetRpc,
} from "@foliocash/sdk";
import { CoinGeckoClient, type BenchmarkManifest } from "@foliocash/planner";
import {
  manifestHash,
  privyProvider,
  validServiceKey,
  type Principal,
} from "@foliocash/service-auth";
import type { RegistryView } from "@foliocash/contracts";
import { isDeepStrictEqual } from "node:util";
import { verifyGrant } from "../../apps/worker/src/grants";
import {
  nativeBalance,
  spendable,
  type Chain,
} from "../../apps/worker/src/chain";
import { privateApi } from "../../apps/worker/src/api";
import { deploymentId, checkDatabaseFile } from "../../apps/worker/src/db";
import { attemptStore } from "../../apps/worker/src/attempt-store";
import { PlannerLoop } from "../../apps/worker/src/planner-loop";
import { signer, type Env } from "../../apps/worker/src/runtime";
import { DemoJobs, DemoMarkets, durationMs, closeWindowMs } from "./policy";
import {
  demoPaths,
  demoSigners,
  maxAttempts,
  type DemoProfile,
} from "./profile";
import { verifyDemoFundingJournal } from "./funding";

type Receipt = { signature: string; slot: string };

// The last devnet check can outlast the demo. Guard the actual HTTP dispatch,
// including an identical retransmission, as well as the earlier SQLite transition.
export function demoTransport(rpc: Chain, jobs: DemoJobs): Chain {
  return {
    assertDevnet: rpc.assertDevnet.bind(rpc),
    getAccount: rpc.getAccount.bind(rpc),
    getMultipleAccounts: rpc.getMultipleAccounts.bind(rpc),
    getLatestBlockhash: rpc.getLatestBlockhash.bind(rpc),
    getSignatureStatus: rpc.getSignatureStatus.bind(rpc),
    request: rpc.request.bind(rpc),
    simulate: rpc.simulate.bind(rpc),
    send: (bytes, guard) =>
      rpc.send(bytes, () => {
        if (guard && guard() !== undefined)
          throw Error("Invalid dispatch guard");
        jobs.checkDispatch();
        return undefined;
      }),
  };
}

export async function checkOpening(
  rpc: Pick<DevnetRpc, "request" | "getSignatureStatus">,
  payers: string[],
  receipt: Receipt,
  claim?: Receipt,
  sale?: Receipt,
) {
  const status = await rpc.getSignatureStatus(receipt.signature);
  if (
    status?.slot !== receipt.slot ||
    status.err !== null ||
    status.confirmationStatus !== "finalized"
  )
    throw Error("Unverified demo funding");
  for (const address of payers) {
    const transfer = address === payers[0] ? claim : sale;
    const expected = transfer ? [transfer, receipt] : [receipt];
    for (const commitment of ["confirmed", "finalized"]) {
      const history = await rpc.request("getSignaturesForAddress", [
        address,
        {
          commitment,
          limit: expected.length + 1,
          minContextSlot: BigInt(sale?.slot ?? claim?.slot ?? receipt.slot),
        },
      ]);
      if (
        !Array.isArray(history) ||
        history.length !== expected.length ||
        expected.some(
          (tx, i) =>
            history[i]?.signature !== tx.signature ||
            history[i]?.slot !== tx.slot ||
            history[i]?.err !== null,
        )
      )
        throw Error("Demo payer history changed");
    }
  }
}

// Bind the operator's separate approval to one previous claim and a fixed UTC cutoff.
// This digest identifies the reviewed request. It isn't a wallet signature.
export function saleApproval(funding: string, claim: string, until: number) {
  return manifestHash({
    purpose: "wallet-demo-sales-only-v1",
    funding,
    claim,
    until,
    attempts: String(maxAttempts),
    maxFeeLamports: "10000",
    budgetLamports: "30000",
  });
}

export async function openSalesOnly(
  jobs: DemoJobs,
  rpc: Pick<DevnetRpc, "request" | "getSignatureStatus">,
  registry: RegistryView,
  funding: Receipt,
  approval: string,
) {
  const { budget, until, salesScope: scope } = jobs;
  function eligible() {
    jobs.assertWritable();
    const now = Date.now();
    const original = z
      .strictObject({
        approval: z.literal(approval),
        start: z.int().positive(),
      })
      .parse(jobs.read("wallet-demo:session"));
    const id = jobs.read<string>("wallet-demo:grant");
    if (
      jobs.repeat ||
      !scope ||
      !id ||
      !Number.isSafeInteger(until) ||
      until <= now + closeWindowMs ||
      until > now + durationMs ||
      now < original.start + durationMs ||
      jobs.read("wallet-demo:sales-only") !== undefined ||
      jobs.read("wallet-demo:repeat-once") !== undefined ||
      jobs.read("wallet-demo:selected") !== undefined ||
      jobs.usage("grant").count !== 1n ||
      !jobs.unusedAttemptBudget() ||
      budget.claimLimit !== "1" ||
      budget.maxAttemptFeeLamports !== "10000" ||
      budget.relayerBudgetLamports !== "30000"
    )
      throw Error("Not an unused wallet demo sale window");
    const grant = jobs.get(id);
    const p = grant.progress;
    if (
      grant.kind !== "grant" ||
      p.stage !== "finalized" ||
      !grant.bytes ||
      BigInt(p.slot) < BigInt(funding.slot) ||
      saleApproval(approval, p.signature, until) !== scope
    )
      throw Error("Unverified previous claim or sales approval");
    return { grant, signature: p.signature, slot: p.slot, original };
  }
  const reviewed = eligible();
  const status = await rpc.getSignatureStatus(reviewed.signature);
  if (
    status?.slot !== reviewed.slot ||
    status.confirmationStatus !== "finalized"
  )
    throw Error("Unverified previous claim");
  await verifyGrant(rpc, registry, budget, reviewed.grant, status);
  await checkOpening(
    rpc,
    [budget.grantTreasury, budget.relayer],
    funding,
    reviewed,
  );
  jobs.db
    .transaction(() => {
      if (!isDeepStrictEqual(eligible(), reviewed))
        throw Error("Demo changed during review");
      jobs.checkpoint("wallet-demo:sales-only", {
        scope,
        until,
        start: Date.now(),
      });
    })
    .immediate();
}

// A single follow-up on the same ledger. The original selection, receipt,
// session and signed-attempt count remain part of the authorization.
export function repeatApproval(
  funding: string,
  claim: string,
  firstSale: string,
  until: number,
) {
  return manifestHash({
    purpose: "wallet-demo-repeat-once-v1",
    funding,
    claim,
    firstSale,
    until,
    mandates: "1",
    attempts: "2",
    maxFeeLamports: "10000",
    budgetLamports: "20000",
  });
}

export async function openRepeatOnce(
  jobs: DemoJobs,
  rpc: Pick<
    Chain,
    "request" | "getSignatureStatus" | "getAccount" | "assertDevnet"
  >,
  registry: RegistryView,
  funding: Receipt,
  approval: string,
) {
  const { budget, until, salesScope: scope } = jobs;
  function eligible() {
    jobs.assertWritable();
    const now = Date.now();
    const original = z
      .strictObject({
        approval: z.literal(approval),
        start: z.int().positive(),
      })
      .parse(jobs.read("wallet-demo:session"));
    const previous = z
      .strictObject({
        scope: z.string(),
        start: z.int().positive(),
        until: z.int().positive(),
      })
      .parse(jobs.read("wallet-demo:sales-only"));
    const selected = z
      .strictObject({
        address: z.string(),
        firstObserved: z.int().positive(),
      })
      .parse(jobs.read("wallet-demo:selected"));
    const grantId = jobs.read<string>("wallet-demo:grant");
    if (
      !jobs.repeat ||
      !scope ||
      !grantId ||
      previous.start < original.start + durationMs ||
      previous.until > previous.start + durationMs ||
      now < previous.until ||
      selected.firstObserved < previous.start ||
      selected.firstObserved + closeWindowMs >= previous.until ||
      !Number.isSafeInteger(until) ||
      until <= now + closeWindowMs ||
      until > now + durationMs ||
      jobs.read("wallet-demo:repeat-once") !== undefined ||
      jobs.read("wallet-demo:repeat-selected") !== undefined ||
      jobs.usage("grant").count !== 1n ||
      !jobs.repeatBudgetReady() ||
      budget.claimLimit !== "1" ||
      budget.maxAttemptFeeLamports !== "10000" ||
      budget.relayerBudgetLamports !== "30000"
    )
      throw Error("Unavailable follow-up window");
    const grant = jobs.get(grantId);
    const row = jobs.db
      .query<
        { id: string },
        [string]
      >("SELECT id FROM attempts WHERE mandate=? AND accepted=1")
      .get(selected.address);
    const sale = row && jobs.get(row.id);
    const preview = jobs.read<{
      principal: Principal;
      salesScope: string;
      params: unknown;
    }>("wallet-demo:preview:" + selected.address);
    const claim = grant.progress;
    if (
      grant.kind !== "grant" ||
      !grant.bytes ||
      claim.stage !== "finalized" ||
      BigInt(claim.slot) < BigInt(funding.slot) ||
      previous.scope !==
        saleApproval(approval, claim.signature, previous.until) ||
      !sale ||
      sale.kind !== "attempt" ||
      !sale.bytes ||
      !sale.intent ||
      !sale.receipt ||
      sale.progress.stage !== "finalized" ||
      sale.reserved !== "10000" ||
      BigInt(sale.progress.slot) < BigInt(claim.slot) ||
      !preview ||
      preview.salesScope !== previous.scope ||
      !jobs.grantFor(preview.principal, grantId) ||
      sale.owner !== grant.owner ||
      preview.principal.owner !== grant.owner ||
      scope !==
        repeatApproval(
          approval,
          claim.signature,
          sale.progress.signature,
          until,
        )
    )
      throw Error("Unverified prior demo history");
    const { owner, planner, recipient, nonceHex, terms, address } =
      sale.intent.mandate;
    if (
      owner !== grant.owner ||
      planner !== budget.planner ||
      address !== selected.address ||
      !isDeepStrictEqual(preview.params, {
        owner,
        planner,
        recipient,
        nonceHex,
        terms,
      }) ||
      sale.receipt.mandate !== address ||
      sale.receipt.signature !== sale.progress.signature ||
      sale.receipt.slot !== sale.progress.slot ||
      sale.receipt.sequenceBefore !== "0" ||
      BigInt(sale.receipt.raisedAfter) < BigInt(terms.target)
    )
      throw Error("Mismatched prior sale");
    return {
      original,
      previous,
      selected,
      preview,
      grant,
      claim,
      sale,
      receipt: sale.receipt,
      bytes: sale.bytes,
      intent: sale.intent,
    };
  }
  const reviewed = eligible();
  const { grant, claim, receipt, bytes, intent } = reviewed;
  const status = await rpc.getSignatureStatus(claim.signature);
  if (status?.slot !== claim.slot || status.confirmationStatus !== "finalized")
    throw Error("Unverified previous claim");
  await verifyGrant(rpc, registry, budget, grant, status);
  await checkOpening(
    rpc,
    [budget.grantTreasury, budget.relayer],
    funding,
    claim,
    receipt,
  );
  const proof = await readExecutionReceipt(rpc, {
    registry,
    signature: receipt.signature,
    mandate: intent.mandate,
    params: intent.params,
    transactionBytes: bytes,
    commitment: "finalized",
    feeLimit: { payer: budget.relayer, maxLamports: "10000" },
  });
  if (!isDeepStrictEqual(proof, receipt)) throw Error("Unverified prior sale");
  const options = {
    commitment: "finalized" as const,
    minContextSlot: receipt.slot,
  };
  const prior = await rpc.getAccount(receipt.mandate, options);
  if (!prior) throw Error("Missing previous mandate");
  const m = verifyMandateAccount(prior, receipt.mandate, registry);
  if (
    m.owner !== grant.owner ||
    m.planner !== budget.planner ||
    m.accounting.lifecycle !== "completed" ||
    m.accounting.raised !== receipt.raisedAfter ||
    m.accounting.sequence !== receipt.sequenceAfter
  )
    throw Error("Previous mandate not settled");
  const balance = nativeBalance(
    await rpc.getAccount(budget.relayer, options),
    budget.relayer,
  );
  const rent = z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .parse(
      await rpc.request("getMinimumBalanceForRentExemption", [
        0,
        { commitment: "finalized" },
      ]),
    );
  if (BigInt(spendable(balance, BigInt(rent))) < 20000n)
    throw Error("Insufficient remaining demo fees");
  jobs.db
    .transaction(() => {
      if (!isDeepStrictEqual(eligible(), reviewed))
        throw Error("Demo changed during review");
      jobs.checkpoint("wallet-demo:repeat-once", {
        scope,
        until,
        start: Date.now(),
      });
    })
    .immediate();
}

// Reopening the worker cannot restart its signing clock.
export function sessionEnd(path: string, approval: string, now: number) {
  checkDatabaseFile(path);
  const db = new Database(path, {
    readonly: true,
    create: false,
    strict: true,
  });
  try {
    const row = db
      .query<
        { value: string },
        []
      >("SELECT value FROM checkpoints WHERE name='wallet-demo:session'")
      .get();
    if (!row) throw Error("No demo session");
    const { start } = z
      .strictObject({
        start: z.int().positive(),
        approval: z.literal(approval),
      })
      .parse(JSON.parse(row.value));
    if (now < start) throw Error("Demo clock moved backwards");
    return start + durationMs;
  } finally {
    db.close();
  }
}

export async function serveDemo(
  env: Env,
  rpc: DevnetRpc,
  profile: DemoProfile,
  mapping: BenchmarkManifest,
  approval: string,
  mode: "initialize" | "resume",
  sales?: { scope: string; until: number; repeat?: boolean },
) {
  const { dir, budget, launch, reserve } = profile;
  const paths = demoPaths(approval);
  const secret = env.WORKER_SHARED_SECRET;
  const appId = env.NEXT_PUBLIC_PRIVY_APP_ID;
  if (
    !validServiceKey(secret) ||
    !secret ||
    !appId ||
    !env.PRIVY_APP_SECRET ||
    env.WORKER_INTERNAL_URL !== "http://127.0.0.1:4100" ||
    env.NEXT_PUBLIC_APP_URL !== "http://localhost:3000" ||
    !env.SOLANA_WS_URL ||
    env.SOLANA_WS_URL !== "wss:" + env.SOLANA_RPC_URL?.slice(6) ||
    env.OWNER_KEYPAIR_PATH ||
    env.GRANT_TREASURY_KEYPAIR_PATH ||
    env.RELAYER_KEYPAIR_PATH
  )
    throw Error("Use the dedicated local wallet demo settings");
  const provider = privyProvider(appId, env.PRIVY_APP_SECRET);
  const cg = CoinGeckoClient.fromEnvironment(env);
  const receipt = await verifyDemoFundingJournal(
    launch,
    reserve,
    budget,
    paths,
  );
  if (sales && mode !== "resume")
    throw Error("Sales require the original journal");
  if (mode === "initialize")
    await checkOpening(rpc, [budget.grantTreasury, budget.relayer], receipt);
  const keys = await demoSigners(profile);
  const planner = await signer(env.PLANNER_KEYPAIR_PATH!, budget.planner);
  const start = Date.now();
  const until =
    sales?.until ??
    (mode === "initialize"
      ? start + durationMs
      : sessionEnd(paths.workerPath, approval, start));
  if (until <= start) throw Error("Demo signing session expired");
  const jobs = new DemoJobs(
    paths.workerPath,
    budget,
    mode,
    [reserve, launch.budget.grantTreasury, launch.budget.relayer],
    until,
    sales?.scope,
    sales?.repeat,
  );
  const key = createHmac("sha256", keys.treasury.secretKey)
    .update("FolioCash wallet demo signing history v1")
    .digest();
  try {
    if (mode === "initialize")
      jobs.checkpoint("wallet-demo:session", { start, approval });
    const store = attemptStore(
      { FOLIOCASH_BACKUP_DIR: dir },
      deploymentId(budget),
    );
    await jobs.connectAttempts(store, key, mode);
    const markets = new DemoMarkets(
      jobs,
      demoTransport(rpc, jobs),
      launch.config,
      {
        references: () => cg.observations(mapping),
        research: (index) => cg.research(index),
      },
    );
    const loop = new PlannerLoop(
      markets,
      { planner, ...keys },
      env.SOLANA_WS_URL,
      async () => jobs.assertWritable(),
      (m) => jobs.observe(m),
    );
    const handler = privateApi(secret, () => ({ loop, provider, appId }));
    // Reserve the loopback port before consuming the one-use window.
    let ready = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 4100,
      development: false,
      idleTimeout: 40,
      maxRequestBodySize: 16384,
      fetch: (req) => {
        if (!ready) return new Response(null, { status: 503 });
        return req.headers.get("host") === "127.0.0.1:4100"
          ? handler(req)
          : new Response(null, { status: 403 });
      },
      error: () => new Response(null, { status: 503 }),
    });
    try {
      if (sales)
        await (sales.repeat ? openRepeatOnce : openSalesOnly)(
          jobs,
          rpc,
          launch.config.registry,
          receipt,
          approval,
        );
    } catch (error) {
      await server.stop(true);
      throw error;
    }
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      ready = false;
      clearTimeout(timer);
      await Promise.all([server.stop(false), loop.stop()]);
      jobs.close();
    };
    const timer = setTimeout(
      () => {
        markets.health.operationalPause =
          "The demo ended. Use your wallet to verify receipts or recover funds.";
        void stop();
      },
      Math.max(0, until - Date.now()),
    );
    jobs.closeStrandedClaim();
    loop.start();
    ready = true;
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    console.log(
      "Local demo service listening. Automatic signing ends at",
      new Date(until).toISOString(),
    );
    return stop;
  } catch (e) {
    jobs.close();
    throw e;
  } finally {
    key.fill(0);
  }
}
