import { test, expect } from "bun:test";
import { base58 } from "@scure/base";
import { TOKEN_PROGRAM, type ExecutionReceipt } from "@foliocash/contracts";
import {
  decodeTransaction,
  deriveAta,
  encodeMandate,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { account, planner, payer } from "../../packages/sdk/tests/fixtures";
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
  attempt,
} from "../../apps/worker/tests/fixtures";
import { grantTx } from "../../apps/worker/src/grants";
import { attemptTx } from "../../apps/worker/src/relayer";
import type { Chain } from "../../apps/worker/src/chain";

const digest = "b".repeat(64);
const signature = base58.encode(new Uint8Array(64).fill(1));
const anchor = { name: "prefund", slot: "40", state: "finalized", signature };
const marker = {
  signature,
  slot: "40",
  confirmationStatus: "finalized",
  err: null,
};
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
    reads: 0,
  };
  const rpc: Pick<
    Chain,
    "getLatestBlockhash" | "request" | "assertDevnet" | "getAccount"
  > = {
    assertDevnet: async () => {},
    getAccount: async () => {
      throw Error("Unexpected account read");
    },
    getLatestBlockhash: async () => validity,
    request: async (method, params) => {
      if (method === "getEpochInfo")
        return { blockHeight: state.height, absoluteSlot: state.slot };
      if (method === "getSignaturesForAddress")
        return state.history.get(String(params?.[0]));
      if (method === "getTransaction") {
        expect(params?.[1]).toEqual({
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        });
        state.reads++;
        return state.tx;
      }
      throw Error("Unexpected provider action");
    },
  };
  const begin = () => beginAudit(f.jobs, rpc, digest);
  const release = () => releaseAudit(f.jobs, rpc, digest, anchor, r);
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
  state.history.set(b.relayer, [{ ...marker, err: "AccountInUse" }]);
  await expect(release()).rejects.toThrow("PREFUND_RESULT_MISMATCH");
  state.history.set(b.relayer, [{ ...marker, err: undefined }]);
  await expect(release()).rejects.toThrow();
  state.history.set(b.relayer, [
    marker,
    {
      ...marker,
      slot: "41",
      signature: base58.encode(new Uint8Array(64).fill(45)),
    },
  ]);
  await expect(release()).rejects.toThrow("INCOMPLETE_HISTORY");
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
function balances(bytes: Uint8Array, fee: string) {
  const keys = decodeTransaction(bytes).message.staticAccountKeys.map((k) =>
    k.toBase58(),
  );
  const index = (address: string) => {
    const i = keys.indexOf(address);
    if (i < 0) throw Error("Missing fixture account");
    return i;
  };
  const token = (
    address: string,
    mint: string,
    owner: string,
    amount: string,
  ) => ({
    accountIndex: String(index(address)),
    mint,
    owner,
    programId: TOKEN_PROGRAM,
    uiTokenAmount: { amount, decimals: "6" },
  });
  const before = keys.map(() => "754475");
  before[0] = "40000000";
  const after = before.slice();
  after[0] = String(BigInt(before[0]) - BigInt(fee));
  const receipt = {
    slot: "150",
    transaction: [Buffer.from(bytes).toString("base64"), "base64"],
    meta: {
      err: null as unknown,
      fee,
      preBalances: before,
      postBalances: after,
      preTokenBalances: [] as ReturnType<typeof token>[],
      postTokenBalances: [] as ReturnType<typeof token>[],
    },
  };
  return { receipt, keys, before, after, index, token };
}
function grantReceipt(bytes: Uint8Array) {
  const { receipt, index, before, after, token } = balances(bytes, "5000");
  const { owner } = principal;
  const { preTokenBalances: pre, postTokenBalances: post } = receipt.meta;
  let debit = BigInt(b.grantLamports) + 5000n;
  after[index(owner)] = String(
    BigInt(before[index(owner)]) + BigInt(b.grantLamports),
  );
  for (const [i, mint] of [
    ...r.sources.map((s) => s.mint),
    r.settlementMint,
  ].entries()) {
    const dest = deriveAta(owner, mint);
    if (i === 0) {
      // One pre-existing ATA. Another can already have a small lamport donation.
      pre.push(token(dest, mint, owner, "77"));
    } else {
      before[index(dest)] = i === 1 ? "123" : "0";
      debit += BigInt(after[index(dest)]) - BigInt(before[index(dest)]);
    }
    post.push(
      token(
        dest,
        mint,
        owner,
        String(BigInt(b.sourceAmounts[i] ?? "0") + (i === 0 ? 77n : 0n)),
      ),
    );
    if (i < 3) {
      const source = deriveAta(b.grantTreasury, mint);
      pre.push(token(source, mint, b.grantTreasury, b.sourceAmounts[i]));
      post.push(token(source, mint, b.grantTreasury, "0"));
    }
  }
  after[0] = String(BigInt(before[0]) - debit);
  return receipt;
}
test("known prefunded grant remains charged once with its exact signature, bytes, slot and native debit", async () => {
  const { jobs, state, begin, release } = fixture();
  const { id } = jobs.reserveGrant(principal, funds);
  const tx = grantTx(principal.owner, r, b, validity.blockhash);
  tx.sign([treasury]);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes);
  await jobs.prepare(id, bytes, validity, tx.message.serialize());
  jobs.submitted(id);
  jobs.land(id, "finalized", "150", null);
  jobs.checkpoint("restoreHold", hold);
  await begin();
  state.height = "400";
  await expect(release()).rejects.toThrow("MISSING_RECORDED_TRANSACTION");
  state.history.set(b.grantTreasury, [
    { signature, slot: "150", confirmationStatus: "finalized", err: null },
    marker,
  ]);
  const observed = grantReceipt(bytes);
  const invalid: ((m: typeof observed.meta) => void)[] = [
    (m) => {
      m.preBalances = ["30000000"];
      m.postBalances = [String(30000000n - BigInt(b.grantLamports) - 5000n)];
    },
    (m) => {
      m.fee = "0";
    },
    (m) => {
      m.postBalances.pop();
    },
    (m) => {
      m.postBalances[0] = String(BigInt(m.postBalances[0]) + 1n);
    },
    (m) => {
      m.postBalances[m.postBalances.length - 1] = "754474";
      m.postBalances[m.postBalances.length - 2] = "754476";
    },
    (m) => {
      m.postTokenBalances[0].uiTokenAmount.amount = "500000076";
    },
    (m) => {
      m.postTokenBalances.at(-1)!.uiTokenAmount.amount = "1";
    },
    (m) => {
      m.err = "AccountInUse";
    },
    (m) => {
      Object.assign(m, { status: { Err: "AccountInUse" } });
    },
  ];
  for (const mutate of invalid) {
    const bad = structuredClone(observed);
    mutate(bad.meta);
    state.tx = bad;
    await expect(release(), String(mutate)).rejects.toThrow();
    expect(jobs.read("restoreHold")).toEqual(hold);
  }
  state.tx = { ...observed, transaction: ["altered", "base64"] };
  await expect(release()).rejects.toThrow();
  state.tx = observed;
  const original = jobs.get(id);
  const charge = jobs.db.query("UPDATE jobs SET charge=? WHERE id=?");
  charge.run("1", id);
  await expect(release()).rejects.toThrow("INCONSISTENT_RESERVATIONS");
  charge.run(String(BigInt(b.grantBudgetLamports) + 1n), id);
  await expect(release()).rejects.toThrow("ARCHIVE_OVER_BUDGET");
  charge.run(original.charge, id);
  const progress = jobs.db.query("UPDATE jobs SET progress=? WHERE id=?");
  progress.run(
    JSON.stringify({ ...original.progress, lastValidBlockHeight: "161" }),
    id,
  );
  await expect(release()).rejects.toThrow("SIGNED_IDENTITY_MISMATCH");
  progress.run(JSON.stringify(original.progress), id);
  const replaceBytes = jobs.db.query(
    "UPDATE jobs SET signed_bytes=? WHERE id=?",
  );
  const altered = Uint8Array.from(bytes);
  altered[1] ^= 1;
  replaceBytes.run(altered, id);
  await expect(release()).rejects.toThrow("SIGNED_IDENTITY_MISMATCH");
  replaceBytes.run(bytes, id);
  const replaceOwner = jobs.db.query("UPDATE jobs SET owner=? WHERE id=?");
  const replaceGrant = jobs.db.query("UPDATE grants SET owner=? WHERE id=?");
  replaceOwner.run(other.owner, id);
  await expect(release()).rejects.toThrow("INCONSISTENT_RESERVATIONS");
  replaceGrant.run(other.owner, id);
  await expect(release()).rejects.toThrow();
  replaceOwner.run(principal.owner, id);
  replaceGrant.run(principal.owner, id);
  expect(jobs.read("restoreHold")).toEqual(hold);
  const prior = state.reads;
  expect(await release()).toMatchObject({ grants: 1, attempts: 0 });
  expect(state.reads).toBe(prior + 1);
  expect(jobs.reserveGrant(principal, funds).id).toBe(id);
  expect(jobs.grantCapacity(funds)).toBe(1n);
});
for (const kind of ["grant", "attempt"] as const) {
  test(
    "restored " +
      kind +
      " rejection requires matching finalized errors and complete fee-only rollback",
    async () => {
      const { jobs, state, rpc, begin, release, reopen } = fixture();
      const intent = attempt();
      const grant = kind === "grant";
      const fee = grant ? "5000" : "10000";
      const { id } = grant
        ? jobs.reserveGrant(principal, funds)
        : jobs.reserveAttempt(intent, fee, b.relayerBudgetLamports);
      const tx = grant
        ? grantTx(principal.owner, r, b, validity.blockhash)
        : await attemptTx(rpc, r, b, intent, validity.blockhash);
      tx.sign(grant ? [treasury] : [payer, planner]);
      const bytes = tx.serialize(),
        signature = await verifySignedTransaction(bytes);
      await jobs.prepare(id, bytes, validity, tx.message.serialize());
      jobs.submitted(id);
      jobs.fail(id, "CHAIN_REJECTION", "150");
      const charged = jobs.usage(kind);
      jobs.checkpoint("restoreHold", hold);
      await begin();
      state.height = "400";
      const wallet = grant ? b.grantTreasury : b.relayer;
      const status = (err: unknown) =>
        state.history.set(wallet, [
          { ...marker, signature, slot: "150", err },
          marker,
        ]);
      const err = { InstructionError: ["2", { Custom: "6107" }] };
      const { receipt, token, keys } = balances(bytes, fee);
      receipt.meta.err = err;
      const owner = grant ? b.grantTreasury : intent.mandate.address;
      const mint = r.sources[0].mint;
      const row = token(
        deriveAta(owner, mint),
        mint,
        owner,
        "9007199254740993",
      );
      receipt.meta.preTokenBalances = [row];
      receipt.meta.postTokenBalances = [structuredClone(row)];
      status(err);
      const invalid: ((m: typeof receipt.meta) => void)[] = [
        (m) => {
          m.err = "AccountInUse";
        },
        (m) => {
          m.err = null;
        },
        (m) => {
          Object.assign(m, { status: { Ok: null } });
        },
        (m) => {
          m.preBalances.length = 1;
          m.postBalances.length = 1;
        },
        (m) => {
          m.fee = "0";
          m.postBalances[0] = m.preBalances[0];
        },
        (m) => {
          m.postBalances[1] = "754474";
          m.postBalances[2] = "754476";
        },
        (m) => {
          m.postTokenBalances[0].uiTokenAmount.amount = "9007199254740992";
        },
        (m) => {
          m.postTokenBalances = [];
        },
        (m) => {
          m.postBalances[0] = String(BigInt(m.postBalances[0]) - 1n);
        },
        (m) => {
          m.fee = String(
            1n +
              BigInt(
                grant ? b.grantFeeAndRentLamports : b.maxAttemptFeeLamports,
              ),
          );
          m.postBalances[0] = String(BigInt(m.preBalances[0]) - BigInt(m.fee));
        },
      ];
      for (const change of invalid) {
        const bad = structuredClone(receipt);
        change(bad.meta);
        state.tx = bad;
        await expect(release(), String(change)).rejects.toThrow();
        expect(jobs.read("restoreHold")).toEqual(hold);
      }
      for (const bad of [
        false,
        "Success",
        { Ok: null },
        { InstructionError: null },
        { InstructionError: ["2", "MadeUp"] },
        {
          InstructionError: [
            String(tx.message.compiledInstructions.length),
            "InvalidArgument",
          ],
        },
        { InsufficientFundsForRent: { account_index: String(keys.length) } },
      ]) {
        status(bad);
        state.tx = {
          ...receipt,
          meta: { ...receipt.meta, err: bad, status: { Err: bad } },
        };
        await expect(release()).rejects.toThrow();
      }
      state.tx = receipt;
      for (const wrong of [null, "AccountInUse", undefined]) {
        status(wrong);
        await expect(release()).rejects.toThrow();
      }
      expect(jobs.read("restoreReview")).toBeUndefined();
      status(err);
      state.tx = {
        ...receipt,
        meta: { ...receipt.meta, status: { Err: err } },
      };
      const charge = jobs.db.query("UPDATE jobs SET charge=? WHERE id=?");
      charge.run("0", id);
      await expect(release()).rejects.toThrow("INCONSISTENT_RESERVATIONS");
      charge.run(jobs.get(id).reserved, id);
      expect(await release()).toMatchObject(
        grant ? { grants: 1, attempts: 0 } : { grants: 0, attempts: 1 },
      );
      const restored = reopen();
      expect(restored.usage(kind)).toEqual(charged);
      expect(restored.get(id).progress.stage).toBe("failed");
      expect(restored.get(id).bytes).toEqual(bytes);
    },
  );
}

for (const stage of ["finalized", "unknown"] as const) {
  test(
    "restored " +
      stage +
      " attempt uses its own receipt even after owner recovery and never spends twice",
    async () => {
      const { jobs, state, rpc, begin, release, reopen } = fixture();
      const intent = attempt(),
        { mandate: m } = intent;
      const { id } = jobs.reserveAttempt(
        intent,
        "10000",
        b.relayerBudgetLamports,
      );
      const tx = await attemptTx(rpc, r, b, intent, validity.blockhash);
      tx.sign([payer, planner]);
      const bytes = tx.serialize(),
        signature = await verifySignedTransaction(bytes);
      await jobs.prepare(id, bytes, validity, tx.message.serialize());
      jobs.submitted(id);
      const stored: ExecutionReceipt = {
        signature,
        slot: "150",
        mandate: m.address,
        sequenceBefore: "0",
        sequenceAfter: "1",
        raisedBefore: "0",
        raisedAfter: "250000000",
        kind: "partial",
        legs: [{ sourceIndex: 0, debit: "260000000", credit: "250000000" }],
      };
      if (stage === "finalized") jobs.land(id, "finalized", "150", stored);
      else jobs.unknown(id);
      const charged = jobs.usage("attempt");
      jobs.checkpoint("restoreHold", hold);
      await begin();
      state.height = "400";
      state.history.set(b.relayer, [
        { ...marker, signature, slot: "150" },
        marker,
      ]);
      const latest = structuredClone(m);
      latest.accounting = {
        lifecycle: "cancelled",
        sequence: "1",
        raised: stored.raisedAfter,
        spent: ["260000000", "0", "0"],
      };
      rpc.getAccount = async (address, options) => {
        expect(address).toBe(m.address);
        expect(options).toEqual({
          commitment: "finalized",
          minContextSlot: "150",
        });
        return {
          ...account(m.address, encodeMandate(latest), m.programAddress),
          contextSlot: "200",
        };
      };
      const { receipt, token } = balances(bytes, "10000");
      const s = r.sources[0];
      const rows = (post: boolean) => [
        token(
          m.recipientAta,
          r.settlementMint,
          m.recipient,
          post ? "250000017" : "17",
        ),
        token(
          deriveAta(m.address, s.mint),
          s.mint,
          m.address,
          post ? "240000000" : "500000000",
        ),
        token(
          s.sourceVault,
          s.mint,
          r.cpmmAuthority,
          post ? "1260000000" : "1000000000",
        ),
        token(
          s.settlementVault,
          r.settlementMint,
          r.cpmmAuthority,
          post ? "750000000" : "1000000000",
        ),
      ];
      receipt.meta.preTokenBalances = rows(false);
      receipt.meta.postTokenBalances = rows(true);
      const event = Buffer.alloc(75);
      event.write("FLCRCP01");
      event.set(base58.decode(m.address), 8);
      event[57] = 1;
      event.writeBigUInt64LE(260000000n, 59);
      event.writeBigUInt64LE(250000000n, 67);
      Object.assign(receipt.meta, {
        status: { Ok: null },
        logMessages: [
          "Program " + r.programAddress + " invoke [1]",
          "Program " + r.cpmmProgram + " invoke [2]",
          "Program " + r.cpmmProgram + " success",
          "Program data: " + event.toString("base64"),
          "Program " + r.programAddress + " success",
        ],
      });
      for (const change of [
        (v: typeof receipt.meta) => {
          v.postTokenBalances[0].uiTokenAmount.amount = "250000018";
        },
        (v: typeof receipt.meta) => {
          v.preBalances.length = 1;
          v.postBalances.length = 1;
        },
        (v: typeof receipt.meta) => {
          v.postBalances[1] = "754474";
          v.postBalances[2] = "754476";
        },
        (v: typeof receipt.meta) => {
          Object.assign(v, { status: { Err: "AccountInUse" } });
        },
        (v: typeof receipt.meta) => {
          Object.assign(v, { logMessages: [] });
        },
      ]) {
        const bad = structuredClone(receipt);
        change(bad.meta);
        state.tx = bad;
        await expect(release()).rejects.toThrow();
        expect(jobs.read("restoreHold")).toEqual(hold);
      }
      state.tx = receipt;
      const replay = jobs.db.query(
        "UPDATE attempts SET live=?, accepted=? WHERE id=?",
      );
      replay.run(stage === "unknown" ? 0 : 1, stage === "unknown" ? 1 : 0, id);
      await expect(release()).rejects.toThrow("INCONSISTENT_RESERVATIONS");
      replay.run(stage === "unknown" ? 1 : 0, stage === "unknown" ? 0 : 1, id);
      if (stage === "finalized") {
        const replace = jobs.db.query(
          "UPDATE attempts SET receipt=? WHERE id=?",
        );
        replace.run(
          JSON.stringify({
            ...stored,
            raisedAfter: "250000001",
            legs: [{ ...stored.legs[0], credit: "250000001" }],
          }),
          id,
        );
        await expect(release()).rejects.toThrow("LANDED_EFFECT_MISMATCH");
        replace.run(JSON.stringify(stored), id);
      }
      const prior = state.reads;
      expect(await release()).toMatchObject({ attempts: 1, grants: 0 });
      expect(state.reads).toBe(prior + 1);
      const restored = reopen();
      expect(restored.usage("attempt")).toEqual(charged);
      expect(restored.get(id).progress.stage).toBe(stage);
      expect(restored.get(id).receipt).toEqual(
        stage === "finalized" ? stored : null,
      );
    },
  );
}

for (const kind of ["grant", "attempt"] as const) {
  for (const stage of ["expired", "submitted", "unknown"] as const) {
    test(`restore binds ${stage} ${kind} costs even when no transaction landed`, async () => {
      const { jobs, state, begin, release, reopen, rpc } = fixture();
      const intent = attempt(),
        grant = kind === "grant";
      const { id, reserved } = grant
        ? jobs.reserveGrant(principal, funds)
        : jobs.reserveAttempt(intent, "7000", b.relayerBudgetLamports);
      const tx = grant
        ? grantTx(principal.owner, r, b, validity.blockhash)
        : await attemptTx(rpc, r, b, intent, validity.blockhash);
      tx.sign(grant ? [treasury] : [payer, planner]);
      const bytes = tx.serialize();
      await jobs.prepare(id, bytes, validity, tx.message.serialize());
      if (stage === "expired") {
        if (grant)
          jobs.renewUnsentGrant(
            id,
            await verifySignedTransaction(bytes),
            "161",
          );
        else jobs.expireUnsent(id);
      } else {
        jobs.submitted(id);
        if (stage === "unknown") jobs.unknown(id);
      }
      const original = jobs.get(id),
        usage = jobs.usage(kind);
      jobs.checkpoint("restoreHold", hold);
      await begin();
      state.height = "400";
      const corrupt = jobs.db.query(
        "UPDATE jobs SET reserved=?,charge=? WHERE id=?",
      );
      const released = !grant && stage === "expired";
      corrupt.run(reserved, released ? reserved : "0", id);
      await expect(release()).rejects.toThrow("INCONSISTENT_RESERVATIONS");
      corrupt.run("1", released ? "0" : "1", id);
      await expect(release()).rejects.toThrow(
        grant ? "INCONSISTENT_RESERVATIONS" : "SIGNED_IDENTITY_MISMATCH",
      );
      expect(jobs.read("restoreHold")).toEqual(hold);
      corrupt.run(reserved, original.charge, id);
      expect(await release()).toMatchObject({ grants: 0, attempts: 0 });
      const resumed = reopen();
      expect(resumed.usage(kind)).toEqual(usage);
      expect(resumed.get(id)).toEqual(original);
      expect(resumed.usage(kind).held).toBe(released ? 0n : BigInt(reserved));
      if (released) expect(resumed.usage(kind).signedOrReserved).toBe(1n);
    });
  }
  for (const failed of [false, true]) {
    test(`restore requires the full ${kind} reservation and correct charge for ${failed ? "unsigned failure" : "created work"}`, async () => {
      const { jobs, state, begin, release, reopen } = fixture();
      const grant = kind === "grant";
      const cost = grant
        ? String(BigInt(b.grantLamports) + BigInt(b.grantFeeAndRentLamports))
        : b.maxAttemptFeeLamports;
      const available = { ...funds, native: cost };
      const { id } = grant
        ? jobs.reserveGrant(principal, available)
        : jobs.reserveAttempt(attempt(), cost, cost);
      if (failed) jobs.fail(id, grant ? "UNSIGNED_PAUSED" : "UNSIGNED_STALE");
      const before = jobs.usage(kind);
      jobs.checkpoint("restoreHold", hold);
      await begin();
      state.height = "400";
      const corrupt = jobs.db.query(
        "UPDATE jobs SET reserved=?,charge=? WHERE id=?",
      );
      for (const [reserved, charge] of [
        [cost, failed ? cost : "0"],
        ["0", "0"],
        [String(BigInt(cost) + 1n), failed ? "0" : String(BigInt(cost) + 1n)],
        ...(grant ? [["1", failed ? "0" : "1"]] : []),
      ]) {
        corrupt.run(reserved, charge, id);
        await expect(release()).rejects.toThrow();
        expect(jobs.read("restoreHold")).toEqual(hold);
        expect(jobs.read("restoreReview")).toBeUndefined();
      }
      corrupt.run(cost, failed ? "0" : cost, id);
      expect(await release()).toMatchObject({ grants: 0, attempts: 0 });
      const resumed = reopen();
      expect(resumed.usage(kind)).toEqual(before);
      if (grant) {
        expect(resumed.grantCapacity(available)).toBe(failed ? 1n : 0n);
        if (!failed)
          expect(() => resumed.reserveGrant(other, available)).toThrow(
            "exhausted",
          );
      } else {
        expect(resumed.canReserveAttempt(BigInt(cost), cost)).toBe(failed);
      }
    });
  }
}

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
