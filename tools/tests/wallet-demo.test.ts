import { afterEach, expect, test, setSystemTime } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readLaunch } from "@foliocash/service-auth";
import { DevnetRpc } from "@foliocash/sdk";
import { attemptStore } from "../../apps/worker/src/attempt-store";
import { deploymentId, provisionedLaunch } from "../../apps/worker/src/db";
import { grantTx } from "../../apps/worker/src/grants";
import { attemptTx } from "../../apps/worker/src/relayer";
import {
  attempt,
  committedGrant,
  b,
  principal,
  other,
  r,
  funds,
  treasury,
  validity,
} from "../../apps/worker/tests/fixtures";
import {
  create,
  key,
  mandate,
  payer,
  planner,
} from "../../packages/sdk/tests/fixtures";
import { demoBudget, maxLamports } from "../demo/profile";
import { command, demoEnv, demoRpc } from "../demo/run";
import {
  sessionEnd,
  checkOpening,
  openSalesOnly,
  demoTransport,
  saleApproval,
} from "../demo/service";
import {
  closeWindowMs,
  DemoJobs,
  DemoMarkets,
  durationMs,
} from "../demo/policy";
import type { Chain } from "../../apps/worker/src/chain";

const budget = {
  ...b,
  claimLimit: "1",
  sourceBudgets: b.sourceAmounts,
  grantBudgetLamports: "12975438",
  relayerBudgetLamports: "30000",
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  setSystemTime();
  while (cleanups.length) cleanups.pop()!();
});
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "folio-demo-policy-"));
  const file = join(dir, "test.sqlite");
  const until = Date.now() + durationMs;
  const signingKey = randomBytes(32);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const open = async (
    mode: "initialize" | "resume",
    end = until,
    scope?: string,
  ) => {
    const jobs = new DemoJobs(file, budget, mode, [key("reserve")], end, scope);
    cleanups.push(() => jobs.close());
    await jobs.connectAttempts(
      attemptStore({ FOLIOCASH_BACKUP_DIR: dir }, deploymentId(budget)),
      signingKey,
      mode,
    );
    return jobs;
  };
  return {
    file,
    until,
    jobs: await open("initialize"),
    reopen: () => open("resume"),
    sales: (end: number, scope: string) => open("resume", end, scope),
  };
}

async function grant(jobs: DemoJobs) {
  const j = jobs.reserveGrant(principal, funds);
  const tx = grantTx(j.owner, r, budget, validity.blockhash);
  const bytes = jobs.signGrant(j.id, j.owner, () => {
    tx.sign([treasury]);
    return tx.serialize();
  });
  await jobs.prepare(j.id, bytes, validity, tx.message.serialize());
  jobs.submitted(j.id);
  expect(() => jobs.allowBuild(principal, create)).toThrow("starter");
  jobs.land(j.id, "finalized", "119", null);
}

test("a signed launch yields exactly one grant and three fees, with distinct payers", async () => {
  const original = await Bun.file("config/launch-input.json").json();
  const launch = await readLaunch(
    {
      FOLIOCASH_BOOTSTRAP_AUTHORITY: original.bootstrapAuthority,
      FOLIOCASH_PROGRAM_ID: original.programAddress,
    },
    process.cwd(),
  );
  const roles = {
    grantTreasury: budget.grantTreasury,
    relayer: budget.relayer,
  };
  const local = demoBudget(launch, original.testReserveOwner, roles);
  expect(deploymentId(launch.budget)).toBe(provisionedLaunch);
  expect(deploymentId(local)).not.toBe(provisionedLaunch);
  expect(local).toEqual({
    ...launch.budget,
    ...roles,
    claimLimit: "1",
    sourceBudgets: launch.budget.sourceAmounts,
    grantBudgetLamports: "12975438",
    relayerBudgetLamports: "30000",
  });
  for (const key of [
    original.relayer,
    original.grantTreasury,
    original.testReserveOwner,
    original.planner,
    original.programAddress,
    roles.grantTreasury,
  ]) {
    expect(() =>
      demoBudget(launch, original.testReserveOwner, { ...roles, relayer: key }),
    ).toThrow();
  }
});
test("command parsing, devnet pin and role isolation prevent accidental execution", () => {
  const digest = "a".repeat(64);
  for (const args of [
    [],
    ["start"],
    ["prepare", "extra"],
    ["fund", "dir", digest],
    ["fund", "dir", digest, "15933064"],
    ["start", "dir", "bad"],
    ["resume", "dir", digest, "again"],
  ])
    expect(() => command(args)).toThrow();
  expect(command(["fund", "dir", digest, maxLamports]).action).toBe("fund");
  const env = {
    OWNER_KEYPAIR_PATH: "owner",
    PLANNER_KEYPAIR_PATH: "planner",
    FOLIOCASH_MANIFEST_PATH: "other",
    GRANT_TREASURY_KEYPAIR_PATH: "grant",
    RELAYER_KEYPAIR_PATH: "relayer",
    PRIVY_APP_SECRET: "secret",
  };
  const deadline = new Date(Date.now() + durationMs).toISOString();
  const scope = "b".repeat(64);
  expect(command(["sales-only", "dir", digest, scope, deadline])).toEqual({
    action: "sales-only",
    dir: "dir",
    approval: digest,
    sales: { scope, until: Date.parse(deadline) },
  });
  for (const tail of [
    [],
    [digest, deadline],
    [scope, "3600000"],
    [scope, deadline, "again"],
    [scope, deadline.slice(0, -1)],
  ]) {
    expect(() => command(["sales-only", "dir", digest, ...tail])).toThrow();
  }
  for (const action of ["plan", "fund", "start", "resume", "sales-only"]) {
    const scoped = demoEnv(env, action);
    expect(scoped.OWNER_KEYPAIR_PATH).toBe(
      action === "fund" ? "owner" : undefined,
    );
    expect(scoped.GRANT_TREASURY_KEYPAIR_PATH).toBeUndefined();
    expect(scoped.RELAYER_KEYPAIR_PATH).toBeUndefined();
    expect(scoped.FOLIOCASH_MANIFEST_PATH).toBeUndefined();
    expect(scoped.PLANNER_KEYPAIR_PATH).toBe(
      ["start", "resume", "sales-only"].includes(action)
        ? "planner"
        : undefined,
    );
  }
  for (const url of [
    "https://mainnet.helius-rpc.com/?api-key=fake",
    "https://devnet.helius-rpc.com.example/?api-key=fake",
    "http://localhost:8899",
  ])
    expect(() =>
      demoRpc({ SOLANA_RPC_URL: url, NEXT_PUBLIC_SOLANA_CLUSTER: "devnet" }),
    ).toThrow();
});
test("opening checks finality and both payer histories, including confirmed-only activity", async () => {
  const receipt = { signature: "test", slot: "104" };
  const status = {
    ...receipt,
    confirmationStatus: "finalized" as const,
    err: null,
  };
  const seen: string[] = [];
  const rpc = {
    getSignatureStatus: async () => status,
    request: async (method: string, params: readonly unknown[] = []) => {
      expect(method).toBe("getSignaturesForAddress");
      seen.push(
        params[0] + "/" + (params[1] as { commitment: string }).commitment,
      );
      return [status];
    },
  };
  const payers = ["treasury", "relayer"];
  await checkOpening(rpc, payers, receipt);
  expect(seen).toEqual([
    "treasury/confirmed",
    "treasury/finalized",
    "relayer/confirmed",
    "relayer/finalized",
  ]);
  await expect(
    checkOpening(
      { ...rpc, getSignatureStatus: async () => null },
      payers,
      receipt,
    ),
  ).rejects.toThrow("funding");
  for (const bad of [
    [],
    [status, status],
    [{ ...status, slot: "105" }],
    [{ ...status, signature: "other" }],
    [{ ...status, err: {} }],
  ])
    await expect(
      checkOpening({ ...rpc, request: async () => bad }, payers, receipt),
    ).rejects.toThrow("history");
});
test("one confirmed claim unlocks only its selected wallet, with no replacement on crash", async () => {
  const { jobs, reopen } = await fixture();
  expect(() =>
    jobs.reserveGrant({ ...principal, owner: key("reserve") }, funds),
  ).toThrow("personal");
  expect(() => jobs.allowBuild(principal, create)).toThrow("starter");
  const j = jobs.reserveGrant(principal, funds);
  expect(() =>
    jobs.signGrant(j.id, j.owner, () => {
      throw Error("interrupted");
    }),
  ).toThrow("interrupted");
  const resumed = await reopen();
  let calls = 0;
  expect(() =>
    resumed.signGrant(j.id, j.owner, () => {
      calls++;
      return new Uint8Array();
    }),
  ).toThrow("No pending");
  expect(resumed.grant(j.id).progress.stage).toBe("failed");
  expect(resumed.pending()).toHaveLength(0);
  expect(calls).toBe(0);
  expect(() => resumed.reserveGrant(other, funds)).toThrow("exhausted");
});
test("an expired unsent starter grant closes without authorizing another signature", async () => {
  const { jobs } = await fixture();
  const j = jobs.reserveGrant(principal, funds);
  const tx = grantTx(j.owner, r, budget, validity.blockhash);
  const bytes = jobs.signGrant(j.id, j.owner, () => {
    tx.sign([treasury]);
    return tx.serialize();
  });
  const { progress } = await jobs.prepare(
    j.id,
    bytes,
    validity,
    tx.message.serialize(),
  );
  if (progress.stage !== "prepared") throw Error("Missing prepared signature");
  expect(() => jobs.renewUnsentGrant(j.id, progress.signature, "160")).toThrow(
    "expired",
  );
  jobs.renewUnsentGrant(j.id, progress.signature, "161");
  const result = jobs.grant(j.id).progress;
  expect(result.stage).toBe("failed");
  if (result.stage === "failed")
    expect(result.error.message).toContain("stopped before broadcast");
  expect(jobs.pending()).toHaveLength(0);
  expect(jobs.reserveGrant(principal, funds).progress.stage).toBe("failed");
});
test("after the closing time only receipt reads for the same returning owner may run", async () => {
  const { jobs, until } = await fixture();
  const j = jobs.reserveGrant(principal, funds);
  const tx = grantTx(j.owner, r, budget, validity.blockhash);
  const bytes = jobs.signGrant(j.id, j.owner, () => {
    tx.sign([treasury]);
    return tx.serialize();
  });
  await jobs.prepare(j.id, bytes, validity, tx.message.serialize());
  jobs.submitted(j.id);
  let reads = 0,
    sends = 0;
  const unavailable = async () => {
    throw Error("Unexpected network request");
  };
  const rpc: Chain = {
    assertDevnet: async () => {},
    getSignatureStatus: async () => {
      reads++;
      return null;
    },
    request: async (method) => (method === "getTransaction" ? null : "161"),
    send: async () => {
      sends++;
      return "forbidden";
    },
    getAccount: unavailable,
    getMultipleAccounts: unavailable,
    simulate: unavailable,
    getLatestBlockhash: unavailable,
  };
  const market = new DemoMarkets(
    jobs,
    rpc,
    { genesisHash: b.genesisHash, planner: b.planner, registry: r },
    { references: unavailable, research: unavailable },
  );
  await market.refreshReceipts(principal.owner);
  expect(reads).toBe(0);
  setSystemTime(new Date(until + 1));
  await market.refreshReceipts(other.owner);
  expect(reads).toBe(0);
  expect(() => jobs.submitted(j.id)).toThrow("session ended");
  await market.refreshReceipts(principal.owner);
  expect(reads).toBe(1);
  expect(jobs.grant(j.id).progress.stage).toBe("unknown");
  expect(sends).toBe(0);
});
test("a preview alone cannot authorize a different owner, payout, mandate or set of terms", async () => {
  const { jobs, until, reopen } = await fixture();
  await grant(jobs);
  const m = mandate();
  expect(() =>
    jobs.allowBuild({ ...principal, userHash: other.userHash }, create),
  ).toThrow("starter");
  expect(() =>
    jobs.allowBuild(principal, { ...create, recipient: key("reserve") }),
  ).toThrow("personal");
  expect(jobs.observe(m)).toBe(false);
  jobs.rememberBuild(principal, m.address, create);
  const fresh = { ...create, nonceHex: "a".repeat(32) };
  const m2 = mandate(r, fresh);
  jobs.rememberBuild(principal, m2.address, fresh);
  const start = Date.now();
  for (const wrong of [
    { ...m, recipient: other.owner },
    { ...m, owner: other.owner },
    { ...m, planner: other.owner },
    { ...m, terms: { ...m.terms, target: "2" } },
    { ...m, accounting: { ...m.accounting, sequence: "1" } },
  ])
    expect(jobs.observe(wrong, start)).toBe(false);
  expect(jobs.read("wallet-demo:selected")).toBeUndefined();
  expect(jobs.observe(m2, start)).toBe(false);
  expect(jobs.observe(m2, start + closeWindowMs - 1)).toBe(false);
  expect(() => jobs.reserveAttempt(attempt(), "10000", "30000")).toThrow(
    "Outside",
  );
  const again = await reopen();
  expect(again.observe(m2, start + closeWindowMs)).toBe(true);
  expect(again.observe(m, start + closeWindowMs)).toBe(false);
  expect(again.observe(m2, until)).toBe(false);
  expect(() => again.allowBuild(principal, create)).toThrow("already");
});
test("cheaper failed and expired attempts still spend the three-signature limit across restarts", async () => {
  const { jobs, reopen } = await fixture();
  await grant(jobs);
  jobs.rememberBuild(principal, mandate().address, create);
  jobs.observe(mandate(), Date.now() - closeWindowMs - 1);
  expect(jobs.canReserveAttempt(10001n, "30000")).toBe(false);
  for (let i = 0; i < 3; i++) {
    const intent = attempt();
    const job = jobs.reserveAttempt(intent, "1000", "30000");
    const life = { ...validity, blockhash: key("demo-" + i) };
    const tx = await attemptTx(
      { getAccount: async () => null },
      r,
      budget,
      intent,
      life.blockhash,
    );
    const msg = tx.message.serialize();
    await jobs.signAttempt(
      job.id,
      msg,
      () => {},
      () => tx.sign([planner, payer]),
    );
    await jobs.prepare(job.id, tx.serialize(), life, msg);
    if (i === 0) jobs.expireUnsent(job.id);
    else {
      jobs.submitted(job.id);
      jobs.fail(job.id, "CHAIN_REJECTION", String(120 + i));
    }
  }
  const again = await reopen();
  expect(again.usage("attempt").signedOrReserved).toBe(3n);
  expect(again.canReserveAttempt(1n, "30000")).toBe(false);
  expect(() => again.reserveAttempt(attempt(), "1", "30000")).toThrow(
    "unavailable",
  );
});
test("reopening cannot extend signing time or move a session to a new approval", async () => {
  const { jobs, file } = await fixture();
  const start = Date.now(),
    approval = "a".repeat(64);
  jobs.checkpoint("wallet-demo:session", { start, approval });
  expect(sessionEnd(file, approval, start + durationMs * 2)).toBe(
    start + durationMs,
  );
  expect(() => sessionEnd(file, "b".repeat(64), start)).toThrow();
  expect(() => sessionEnd(file, approval, start - 1)).toThrow();
});

async function previousClaim() {
  const start = Date.now(),
    approval = "a".repeat(64);
  setSystemTime(start);
  const { jobs, file, sales } = await fixture();
  jobs.checkpoint("wallet-demo:session", { start, approval });
  await grant(jobs);
  jobs.rememberBuild(principal, mandate().address, create);
  const claim = jobs.get(jobs.read<string>("wallet-demo:grant")!);
  if (claim.progress.stage !== "finalized") throw Error("Missing grant");
  const tx = { ...committedGrant(claim.bytes!), slot: claim.progress.slot };
  const funding = { slot: "111", signature: "funding" };
  const final = { confirmationStatus: "finalized" as const, err: null };
  const receipt = {
    signature: claim.progress.signature,
    slot: tx.slot,
    ...final,
  };
  const history = [{ ...funding, ...final }];
  const rpc = {
    getSignatureStatus: async (s: string) =>
      s === receipt.signature
        ? receipt
        : s === funding.signature
          ? history[0]
          : null,
    request: async (method: string, params: readonly unknown[] = []) => {
      if (method === "getTransaction" && params[0] === receipt.signature)
        return tx;
      if (method === "getSignaturesForAddress")
        return params[0] === budget.relayer ? history : [receipt, ...history];
      throw Error("Unexpected request");
    },
  };
  const until = start + durationMs * 2;
  const scope = saleApproval(approval, receipt.signature, until);
  const open = (db: DemoJobs) => openSalesOnly(db, rpc, r, funding, approval);
  setSystemTime(start + durationMs);
  return {
    file,
    start,
    approval,
    until,
    scope,
    tx,
    history,
    sales,
    open,
    receipt,
  };
}
test("a separately authorized sale uses the existing wallet, a new review and the original fee ledger once", async () => {
  const { file, start, approval, until, scope, sales, open } =
    await previousClaim();
  const db = await sales(until, scope);
  expect(() => db.allowBuild(principal, create)).toThrow();
  await open(db);
  expect(sessionEnd(file, approval, Date.now())).toBe(start + durationMs);
  expect(db.usage("grant").count).toBe(1n);
  expect(db.usage("attempt").signedOrReserved).toBe(0n);
  expect(() => db.reserveGrant(other, funds)).toThrow();
  expect(() =>
    db.allowBuild(other, { ...create, owner: other.owner }),
  ).toThrow();
  expect(() =>
    db.allowBuild({ ...principal, userHash: other.userHash }, create),
  ).toThrow();
  expect(db.observe(mandate())).toBe(false);
  expect(db.read("wallet-demo:selected")).toBeUndefined();
  expect(() =>
    db.rememberBuild(principal, mandate().address, create),
  ).toThrow();
  await expect(open(await sales(until, scope))).rejects.toThrow();
  const fresh = { ...create, nonceHex: "c".repeat(32) };
  const m = mandate(r, fresh);
  db.rememberBuild(principal, m.address, fresh);
  expect(db.observe(m)).toBe(false);
  setSystemTime(Date.now() + closeWindowMs);
  expect(db.observe(m)).toBe(true);
  expect(db.canReserveAttempt(10000n, "30000")).toBe(true);
  expect(db.canReserveAttempt(10001n, "30000")).toBe(false);
  setSystemTime(until);
  expect(db.observe(m)).toBe(false);
  expect(db.canReserveAttempt(10000n, "30000")).toBe(false);
});

test("a final devnet check crossing the cutoff must not dispatch even a previously signed transaction", async () => {
  const { jobs, until } = await fixture();
  const tx = grantTx(principal.owner, r, budget, validity.blockhash);
  tx.sign([treasury]);
  let calls: string[] = [];
  const rpc = new DevnetRpc("https://api.devnet.solana.com", {
    fetch: async (_url, init) => {
      const { id, method } = JSON.parse(String(init.body));
      calls.push(method);
      if (method !== "getGenesisHash") throw Error("Unexpected dispatch");
      setSystemTime(until);
      return Response.json({ jsonrpc: "2.0", id, result: b.genesisHash });
    },
  });
  await expect(demoTransport(rpc, jobs).send(tx.serialize())).rejects.toThrow(
    "dispatch blocked",
  );
  expect(calls).toEqual(["getGenesisHash"]);
});
test("the funding approval alone, altered deadline, bad claim or changed payer history never opens sales", async () => {
  const { start, approval, until, scope, sales, open, tx, history, receipt } =
    await previousClaim();
  await expect(open(await sales(until, approval))).rejects.toThrow();
  await expect(open(await sales(until - 1, scope))).rejects.toThrow();
  for (const end of [until + 1, Date.now(), Date.now() - 1]) {
    await expect(
      open(await sales(end, saleApproval(approval, receipt.signature, end))),
    ).rejects.toThrow();
  }
  const db = await sales(until, scope);
  const balance = tx.meta.postBalances[0];
  tx.meta.postBalances[0] = "1";
  await expect(open(db)).rejects.toThrow();
  tx.meta.postBalances[0] = balance;
  history.push({ ...history[0], signature: "unexplained" });
  await expect(open(db)).rejects.toThrow();
  history.pop();
  setSystemTime(start + durationMs - 1);
  await expect(open(db)).rejects.toThrow();
  setSystemTime(start + durationMs);
  db.checkpoint("wallet-demo:selected", {
    address: mandate().address,
    firstObserved: start,
  });
  await expect(open(db)).rejects.toThrow();
  expect(db.read("wallet-demo:sales-only")).toBeUndefined();
});
