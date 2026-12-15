import { expect, test, setSystemTime } from "bun:test";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { encodeMandate, SYSTEM_PROGRAM } from "@foliocash/contracts";
import { decodeTransaction, verifySignedTransaction } from "@foliocash/sdk";
import {
  account,
  key as fixtureKey,
  payer,
  planner,
} from "../../../packages/sdk/tests/fixtures";
import {
  contextSlot,
  marketFixture,
  terms,
  units,
} from "../../../packages/planner/tests/market";
import { b, db, treasury, validity } from "./fixtures";
import { attemptStore } from "../src/attempt-store";
import { deploymentId } from "../src/db";
import { prepareAttempt } from "../src/relayer";
import { reconcile } from "../src/reconcile";
import type { Chain } from "../src/chain";

const keys = { relayer: payer, planner, treasury };

// Real ranking, message construction, two fixture signatures and SQLite.
// The bank, fees and simulated poststate are independent test inputs.
async function setup(mode: "patient" | "complete_only") {
  const onlyA = { num: "0", den: "1" };
  const partial = mode === "patient";
  const f = marketFixture({
    funded: true,
    terms: terms({
      target: units(partial ? 550n : 100n),
      mode,
      caps: [units(500n), "0", "0"],
      floors: [terms().floors[0], onlyA, onlyA],
    }),
  });
  f.mandate.planner = b.planner;
  const state = f.records.get(f.mandate.address)!;
  state.data = encodeMandate(f.mandate);
  const market = await f.load();
  const after = structuredClone(f.mandate);
  after.accounting = {
    lifecycle: partial ? "active" : "completed",
    sequence: "1",
    raised: partial ? "498700254" : "100000000",
    spent: [partial ? "500000000" : "100252633", "0", "0"],
  };
  const budget = {
    ...b,
    registryHash: f.registry.registryHash,
    relayerBudgetLamports: "5000000",
  };
  const { file, jobs, reopen } = db(budget);
  const store = attemptStore(
    { FOLIOCASH_BACKUP_DIR: dirname(file) },
    deploymentId(budget),
  );
  const key = randomBytes(32);
  await jobs.connectAttempts(store, key, "initialize");
  const wallet = {
    ...account(b.relayer, Buffer.alloc(0), SYSTEM_PROGRAM),
    lamports: "5329600",
    contextSlot,
  };
  let quotedFee = "10000";
  const sent: Uint8Array[] = [];
  const rpc: Chain = {
    assertDevnet: f.input.rpc.assertDevnet,
    getLatestBlockhash: async () => ({ ...validity, contextSlot }),
    getMultipleAccounts: async (addresses) => {
      expect(addresses).toEqual([f.mandate.address, b.relayer]);
      return { contextSlot, accounts: [state, wallet] };
    },
    getAccount: async () => state,
    getSignatureStatus: async () => null,
    async request(method) {
      if (method === "getMinimumBalanceForRentExemption") return "329600";
      if (method === "getFeeForMessage") return { value: quotedFee };
      if (method === "getTransaction") return null;
      if (method === "getBlockHeight") return "150";
      throw Error("Unexpected RPC method");
    },
    async simulate(bytes, options) {
      const tx = decodeTransaction(bytes);
      expect(tx.signatures).toHaveLength(2);
      expect(tx.signatures.every((s) => s.every((x) => x === 0))).toBeTrue();
      expect(options?.accounts).toEqual([f.mandate.address]);
      return {
        contextSlot,
        err: null,
        unitsConsumed: "72000",
        logs: [],
        accounts: [{ ...state, data: encodeMandate(after) }],
      };
    },
    async send(bytes) {
      sent.push(Uint8Array.from(bytes));
      if (sent.length === 1) throw Error("reply lost");
      return verifySignedTransaction(bytes);
    },
  };
  return {
    jobs,
    reopen,
    store,
    key,
    market,
    rpc,
    sent,
    fee: (value: string) => (quotedFee = value),
  };
}

for (const mode of ["patient", "complete_only"] as const) {
  test(
    mode +
      " plans and journals both signatures before send, then reuses the same position after a lost reply",
    async () => {
      const { jobs, reopen, store, key, market, rpc, sent } = await setup(mode);
      const result = await prepareAttempt(jobs, rpc, market, keys);
      expect(result?.progress.stage).toBe("prepared");
      const j = jobs.get(result!.id);
      expect(j.intent?.params.kind).toBe(
        mode === "patient" ? "partial" : "complete",
      );
      expect(j.intent?.params.legs).toEqual([
        {
          sourceIndex: 0,
          amountIn: mode === "patient" ? "500000000" : "100252633",
          minOut: mode === "patient" ? "498700254" : "100000000",
        },
      ]);
      expect(j.progress).toMatchObject({
        signature: await verifySignedTransaction(j.bytes!),
        lastValidBlockHeight: validity.lastValidBlockHeight,
      });
      expect(j.reserved).toBe("10000");
      expect(j.receipt).toBeNull();
      expect(sent).toHaveLength(0);
      expect(await store.highest()).toBe(1);
      expect(await prepareAttempt(jobs, rpc, market, keys)).toBeNull();
      const now = Date.now();
      await expect(
        reconcile(jobs, rpc, market.registry, j.id, true, now),
      ).rejects.toThrow("reply lost");
      expect(jobs.get(j.id).progress.stage).toBe("unknown");
      const next = reopen();
      await next.connectAttempts(store, key, "resume");
      const replay = await reconcile(
        next,
        rpc,
        market.registry,
        j.id,
        true,
        now + 15001,
      );
      expect(replay.progress.stage).toBe("submitted");
      expect(replay.receipt).toBeNull();
      expect(sent).toEqual([j.bytes!, j.bytes!]);
      expect(await store.highest()).toBe(1);
      expect(next.usage("attempt")).toMatchObject({
        total: 10000n,
        held: 10000n,
        signed: 1n,
        signedOrReserved: 1n,
      });
    },
  );
}

for (const terminal of ["expired", "failed"] as const) {
  test(
    "rebuilding the same message after a " +
      terminal +
      " execution never consumes another attempt",
    async () => {
      const { jobs, market, rpc, sent, store, key, reopen } =
        await setup("patient");
      const first = await prepareAttempt(jobs, rpc, market, keys);
      expect(first?.progress.stage).toBe("prepared");
      if (terminal === "failed") {
        jobs.submitted(first!.id);
        jobs.fail(first!.id, "CHAIN_REJECTION", "400");
      } else jobs.expireUnsent(first!.id);
      const next = reopen();
      await next.connectAttempts(store, key, "resume");
      expect(await prepareAttempt(next, rpc, market, keys)).toBeNull();
      expect(next.usage("attempt")).toMatchObject({
        total: terminal === "failed" ? 10000n : 0n,
        signed: 1n,
        signedOrReserved: 1n,
        count: 1n,
      });
      expect(await store.highest()).toBe(1);
      // A journal created before message checkpoints still has the signed bytes.
      next.db.exec(
        "DELETE FROM checkpoints WHERE name LIKE 'attempt-message:%'",
      );
      expect(await prepareAttempt(next, rpc, market, keys)).toBeNull();
      expect(await store.highest()).toBe(1);
      rpc.getLatestBlockhash = async () => ({
        ...validity,
        blockhash: fixtureKey("different-bank"),
        contextSlot,
      });
      const another = await prepareAttempt(next, rpc, market, keys);
      expect(another?.progress.stage).toBe("prepared");
      expect(next.get(another!.id).bytes).not.toEqual(
        jobs.get(first!.id).bytes,
      );
      expect(next.usage("attempt").signedOrReserved).toBe(2n);
      expect(await store.highest()).toBe(2);
      expect(sent).toHaveLength(0);
    },
  );
}

test("a fee above the limit or expiration during marker readback cannot release a signature", async () => {
  const { jobs, market, rpc, sent, store, fee } = await setup("patient");
  fee("10001");
  await expect(prepareAttempt(jobs, rpc, market, keys)).rejects.toThrow(
    "budget",
  );
  expect(await store.highest()).toBe(0);
  fee("10000");
  const read = store.get;
  store.get = async (i) => {
    const result = await read(i);
    if (i === 1) setSystemTime(market.snapshot.fetchedAt + 5001);
    return result;
  };
  try {
    await expect(prepareAttempt(jobs, rpc, market, keys)).rejects.toThrow(
      "expired",
    );
  } finally {
    setSystemTime();
  }
  expect(await store.highest()).toBe(1);
  expect(jobs.pending()).toHaveLength(0);
  expect(sent).toHaveLength(0);
  expect(jobs.usage("attempt")).toMatchObject({
    total: 0n,
    held: 0n,
    signed: 0n,
    signedOrReserved: 0n,
  });
  store.get = read;
  const fresh = await prepareAttempt(jobs, rpc, market, keys);
  expect(fresh?.progress.stage).toBe("prepared");
  expect(await store.highest()).toBe(1);
  expect(jobs.usage("attempt")).toMatchObject({
    signed: 1n,
    signedOrReserved: 1n,
  });
});
