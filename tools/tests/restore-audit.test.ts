import { test, expect } from "bun:test";
import { base58 } from "@scure/base";
import { verifySignedTransaction } from "@foliocash/sdk";
import { beginAudit, releaseAudit } from "../reconcile-restore";
import {
  db,
  b,
  r,
  funds,
  treasury,
  principal,
  other,
  validity,
} from "../../apps/worker/tests/fixtures";
import { grantTx } from "../../apps/worker/src/grants";
import type { Chain } from "../../apps/worker/src/chain";

const digest = "b".repeat(64);
const signature = base58.encode(new Uint8Array(64).fill(1));
const anchor = { name: "prefund", slot: "40", state: "finalized", signature };
const marker = { signature, slot: "40", confirmationStatus: "finalized" };
const hold = { restoredAt: Date.now(), archiveSha256: digest };
function fixture() {
  const f = db();
  const state = {
    height: "160",
    slot: "1200",
    history: new Map<string, unknown[]>([
      [b.grantTreasury, [marker]],
      [b.relayer, [marker]],
    ]),
    tx: null as unknown,
  };
  const rpc: Pick<Chain, "getLatestBlockhash" | "request" | "assertDevnet"> = {
    assertDevnet: async () => {},
    getLatestBlockhash: async () => validity,
    request: async (method, params) => {
      if (method === "getEpochInfo")
        return { blockHeight: state.height, absoluteSlot: state.slot };
      if (method === "getSignaturesForAddress")
        return state.history.get(String(params?.[0]));
      if (method === "getTransaction") return state.tx;
      throw Error("Unexpected provider action");
    },
  };
  const begin = () => beginAudit(f.jobs, rpc, digest);
  const release = () => releaseAudit(f.jobs, rpc, digest, anchor);
  return { ...f, state, rpc, begin, release };
}
test("restore requires the matching archive, a new expiry barrier and complete finalized histories for both payers", async () => {
  const { jobs, reopen, begin, release, state, rpc } = fixture();
  jobs.checkpoint("restoreHold", hold);
  jobs.checkpoint("daily_backup", { prior: true });
  await expect(beginAudit(jobs, rpc, "a".repeat(64))).rejects.toThrow(
    "DIFFERENT_ARCHIVE",
  );
  await expect(release()).rejects.toThrow();
  expect((await begin()).status).toBe("held");
  await expect(release()).rejects.toThrow("WAIT_FOR_FINALIZED_EXPIRY");
  state.height = "161";
  state.history.set(b.relayer, []);
  await expect(release()).rejects.toThrow("MISSING_PREFUND_ANCHOR");
  state.history.set(b.relayer, [{ ...marker, slot: "39" }]);
  await expect(release()).rejects.toThrow("PREFUND_SLOT_MISMATCH");
  state.history.set(b.relayer, [
    { ...marker, signature: base58.encode(new Uint8Array(64).fill(42)) },
    marker,
  ]);
  await expect(release()).rejects.toThrow("OUTSIDE_ARCHIVE");
  expect(() => jobs.reserveGrant(principal, funds)).toThrow("reconciliation");
  state.history.set(b.relayer, [marker]);
  expect(await release()).toMatchObject({
    status: "reconciled",
    grants: 0,
    attempts: 0,
  });
  const resumed = reopen();
  expect(resumed.read("restoreHold")).toBeUndefined();
  expect(resumed.read("daily_backup")).toBeUndefined();
  expect(resumed.read("restoreReview")).toMatchObject({
    archiveSha256: digest,
  });
  expect(resumed.reserveGrant(other, funds).progress.stage).toBe("created");
  await expect(release()).rejects.toThrow();
});
test("known prefunded grant remains charged once with its exact signature, bytes, slot and native debit", async () => {
  const { jobs, state, begin, release } = fixture();
  const { id } = jobs.reserveGrant(principal, funds);
  const tx = grantTx(principal.owner, r, b, validity.blockhash);
  tx.sign([treasury]);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes);
  await jobs.prepare(id, bytes, validity, tx.message.serialize());
  jobs.submitted(id);
  jobs.land(id, "finalized", "110", null);
  jobs.checkpoint("restoreHold", hold);
  await begin();
  state.height = "400";
  await expect(release()).rejects.toThrow("MISSING_RECORDED_TRANSACTION");
  state.history.set(b.grantTreasury, [
    { signature, slot: "110", confirmationStatus: "finalized" },
    marker,
  ]);
  const observed = {
    slot: "110",
    transaction: [Buffer.from(bytes).toString("base64"), "base64"],
    meta: {
      err: null,
      preBalances: ["30000000"],
      postBalances: ["1"],
      fee: "5000",
    },
  };
  state.tx = observed;
  await expect(release()).rejects.toThrow("LANDED_EFFECT_MISMATCH");
  observed.meta.postBalances = [
    String(30000000n - BigInt(b.grantLamports) - 5000n),
  ];
  state.tx = { ...observed, transaction: ["altered", "base64"] };
  await expect(release()).rejects.toThrow();
  state.tx = observed;
  expect(await release()).toMatchObject({ grants: 1, attempts: 0 });
  expect(jobs.reserveGrant(principal, funds).id).toBe(id);
  expect(jobs.grantCapacity(funds)).toBe(1n);
});
test("an old prepared row cannot be assumed unsent after an archive restore", async () => {
  const { jobs, state, begin, release } = fixture();
  const { id } = jobs.reserveGrant(principal, funds);
  const tx = grantTx(principal.owner, r, b, validity.blockhash);
  tx.sign([treasury]);
  await jobs.prepare(id, tx.serialize(), validity, tx.message.serialize());
  jobs.checkpoint("restoreHold", hold);
  await begin();
  state.height = "400";
  await expect(release()).rejects.toThrow("PREPARED_NEEDS_REVIEW");
  expect(jobs.read("restoreHold")).toEqual(hold);
  expect(() => jobs.submitted(id)).toThrow("reconciliation");
});

test("a competing quarantine or archive replacement cannot clear or overwrite the new hold", async () => {
  const { jobs, reopen, rpc, state, begin, release } = fixture();
  jobs.checkpoint("restoreHold", hold);
  await begin();
  state.height = "400";
  const otherWriter = reopen(),
    request = rpc.request;
  rpc.request = async (method, args) => {
    if (method === "getEpochInfo")
      await beginAudit(
        otherWriter,
        {
          ...rpc,
          getLatestBlockhash: async () => ({
            ...validity,
            lastValidBlockHeight: "660",
          }),
        },
        digest,
      );
    return request(method, args);
  };
  await expect(release()).rejects.toThrow("CONCURRENT_WRITER");
  expect(jobs.read("restoreHold")).toEqual(hold);
  expect(jobs.read("restoreQuarantine")).toMatchObject({
    lastValidBlockHeight: "660",
  });
  rpc.request = request;
  await expect(release()).rejects.toThrow("WAIT_FOR_FINALIZED_EXPIRY");
  const next = { ...hold, restoredAt: hold.restoredAt + 1 };
  rpc.getLatestBlockhash = async () => {
    jobs.checkpoint("restoreHold", next);
    return validity;
  };
  await expect(begin()).rejects.toThrow("CONCURRENT_WRITER");
  expect(jobs.read("restoreHold")).toEqual(next);
  expect(jobs.read("restoreQuarantine")).toMatchObject({
    lastValidBlockHeight: "660",
  });
  await expect(release()).rejects.toThrow("RESTART_QUARANTINE");
  expect(jobs.read("restoreReview")).toBeUndefined();
});

test("every finalized history page must be served at or after the expiry observation", async () => {
  for (const wallet of [b.grantTreasury, b.relayer]) {
    const { jobs, rpc, state, begin, release } = fixture();
    jobs.checkpoint("restoreHold", hold);
    await begin();
    state.height = "161";
    state.slot = "110";
    await expect(release()).rejects.toThrow("STALE_FINALIZED_BANK");
    state.slot = "1200";
    const request = rpc.request;
    const reads: Array<[string, bigint]> = [];
    rpc.request = async (method, args) => {
      if (method === "getSignaturesForAddress") {
        const current = String(args?.[0]);
        const { minContextSlot } = args?.[1] as { minContextSlot: bigint };
        reads.push([current, minContextSlot]);
        if (current === wallet && minContextSlot >= 1200n)
          return [
            {
              ...marker,
              slot: "1050",
              signature: base58.encode(new Uint8Array(64).fill(37)),
            },
            marker,
          ];
      }
      return request(method, args);
    };
    await expect(release()).rejects.toThrow("ROLE_HISTORY_OUTSIDE_ARCHIVE");
    expect(reads.at(-1)).toEqual([wallet, 1200n]);
    expect(jobs.read("restoreHold")).toEqual(hold);
  }
});
