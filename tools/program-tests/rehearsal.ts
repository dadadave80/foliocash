/** Compare projected economics with finalized local results before a separate CLI sale. */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  SignatureSchema,
  SOURCE_INDICES,
  U64Schema,
  PositiveU64Schema,
} from "@foliocash/contracts";
import { decodeTransaction, verifySignedTransaction } from "@foliocash/sdk";
import { resultFor } from "./gate-evidence";
import { loadPools } from "@foliocash/planner";
import { readPortfolio, rent } from "../../apps/worker/src/chain";
import { probeCosts, projectProbes } from "../price-probes";
import type { LocalValidator } from "./loopback";
import type { ExecutionReceipt } from "@foliocash/contracts";

type ProbeResult = {
  name: string;
  observedError: string | null;
  successfulSwapCpis: number;
  feeLamports: string;
  receipt: ExecutionReceipt | null;
  preStateDigest: string;
  postStateDigest: string;
};
type Pricing = ReturnType<typeof projectProbes>;

export function compareProbes(
  estimated: Pricing,
  rows: readonly ProbeResult[],
) {
  assert.equal(rows.length, estimated.projection.length);
  for (const [i, expected] of estimated.projection.entries()) {
    const actual = rows[i];
    assert.equal(actual.name, expected.name);
    assert.equal(actual.observedError, expected.expectedError);
    assert.equal(actual.successfulSwapCpis, expected.quotedLegs.length);
    assert.equal(actual.feeLamports, "10000");
    if (expected.expectedError !== null) {
      assert(!actual.receipt);
      assert.equal(actual.preStateDigest, actual.postStateDigest);
      assert.equal(expected.projectedCredit, "0");
      continue;
    }
    const receipt = actual.receipt;
    assert(receipt);
    assert.equal(receipt.raisedBefore, expected.raisedBefore);
    assert.equal(receipt.raisedAfter, expected.raisedAfter);
    assert.deepEqual(
      receipt.legs,
      expected.quotedLegs.map((q) => ({
        sourceIndex: q.sourceIndex,
        debit: q.amountIn,
        credit: q.netOut,
      })),
    );
  }
}

export const ownerRow = z.strictObject({
  name: z.string(),
  signature: SignatureSchema,
  slot: PositiveU64Schema,
  fee: z.literal("5000"),
  before: U64Schema,
  after: U64Schema,
});

export function ownerCosts(
  rows: z.infer<typeof ownerRow>[],
  recordRent: bigint,
  ataRent: bigint,
  transfer: bigint,
) {
  const allowance = probeCosts(5000n, recordRent, ataRent);
  const modes = ["patient", "complete_only", "patient"];
  assert.deepEqual(
    rows.map((r) => r.name),
    [
      ...modes.map((m) => "fund-" + m),
      "fund-dedicated-gate-payer",
      "cancel-gate-patient",
      ...modes.flatMap((m) =>
        SOURCE_INDICES.map((i) => "recover-" + m + "-" + i),
      ),
    ],
  );
  assert.equal(new Set(rows.map((r) => r.signature)).size, 14);
  let gross = 0n,
    refund = 0n,
    fees = 0n;
  for (const [i, row] of rows.entries()) {
    if (i > 0) {
      assert.equal(row.before, rows[i - 1].after);
      assert(BigInt(row.slot) >= BigInt(rows[i - 1].slot));
    }
    const fee = BigInt(row.fee);
    const byInstruction = BigInt(row.before) - BigInt(row.after) - fee;
    if (i === 3) {
      assert.equal(byInstruction, transfer);
      continue;
    }
    // No destination needs creation. Closing each remaining vault refunds its rent.
    const expected =
      i < 3
        ? recordRent + (i === 0 ? 4n : 3n) * ataRent
        : i === 4
          ? 0n
          : -ataRent;
    assert.equal(byInstruction, expected);
    fees += fee;
    gross += fee + (byInstruction > 0n ? byInstruction : 0n);
    if (byInstruction < 0n) refund -= byInstruction;
  }
  assert.equal(fees, 65000n);
  assert.equal(refund, 9n * ataRent);
  assert(gross <= BigInt(allowance.ownerGross));
  assert.equal(
    gross - refund,
    BigInt(rows[0].before) - BigInt(rows.at(-1)!.after) - transfer - 5000n,
  );
  return {
    finalizedOwnerOperations: rows.length - 1,
    ownerFees: String(fees),
    ownerGrossLamports: String(gross),
    ownerRefundLamports: String(refund),
    ownerNetLamports: String(gross - refund),
    ownerGrossCeiling: allowance.ownerGross,
    payerTransferLamports: String(transfer),
    separateFundingFee: rows[3].fee,
  };
}

export async function rehearse(h: LocalValidator) {
  const { rpc, registry, ownerId } = h;
  const [before, recordRent, ataRent, walletRent] = await Promise.all([
    readPortfolio(rpc, registry, ownerId),
    rent(rpc, 388),
    rent(rpc, 165),
    rent(rpc, 0),
  ]);
  const market = await loadPools(rpc, registry, before.contextSlot);
  const prices = projectProbes(market, before.balances, Date.now());
  const costs = probeCosts(5000n, recordRent, ataRent);
  const transfer = walletRent + 100000n;
  // The first setup opens the cash ATA. All later transfers use this same account.
  // Existing source ATAs mean each recovery actually refunds a vault deposit.
  assert.equal(before.settlement, "0");
  async function afterRecovery(
    payer: string,
    locked: Awaited<ReturnType<typeof readPortfolio>>,
  ) {
    const signatures = h.rows.map((row) =>
      SignatureSchema.parse(row.signature),
    );
    for (let i = 0; i < 190; i++) {
      if (
        (await rpc.getSignatureStatus(signatures.at(-1)!))
          ?.confirmationStatus === "finalized"
      )
        break;
      await Bun.sleep(250);
    }
    const ownerHistory = await Promise.all(
      signatures.map(async (signature, i) => {
        const result = await resultFor(rpc, signature);
        assert(result && result.meta.err === null);
        const raw = Buffer.from(result.transaction[0], "base64");
        assert.equal(await verifySignedTransaction(raw), signature);
        const msg = decodeTransaction(raw).message;
        assert.equal(msg.staticAccountKeys[0].toBase58(), ownerId);
        assert.equal(msg.header.numRequiredSignatures, 1);
        const { slot, meta } = result;
        assert.equal(slot, h.rows[i].localSlot);
        return ownerRow.parse({
          name: h.rows[i].name,
          signature,
          slot,
          fee: meta.fee,
          before: meta.preBalances[0],
          after: meta.postBalances[0],
        });
      }),
    );
    const after = await readPortfolio(
      rpc,
      registry,
      ownerId,
      ownerHistory.at(-1)!.slot,
    );
    assert.equal(before.nativeLamports, ownerHistory[0].before);
    assert.equal(after.nativeLamports, ownerHistory.at(-1)!.after);
    assert.equal(locked.settlement, after.settlement);
    const newCash = String(
      BigInt(after.settlement) - BigInt(before.settlement),
    );
    assert.equal(newCash, prices.projectedCredit);
    const delta = (from: typeof before, to: typeof before) =>
      SOURCE_INDICES.map((i) =>
        String(BigInt(from.balances[i]) - BigInt(to.balances[i])),
      );
    const sold = delta(before, after),
      recovered = delta(after, locked);
    assert.deepEqual(delta(before, locked), prices.locked);
    assert.deepEqual(sold, prices.sold);
    assert.deepEqual(recovered, prices.recoverable);
    const accounting = ownerCosts(ownerHistory, recordRent, ataRent, transfer);
    const balance = await rpc.getAccount(payer, { commitment: "finalized" });
    assert(
      balance &&
        BigInt(balance.lamports) ===
          transfer - BigInt(costs.separateExecutionFees),
    );
    return {
      ...accounting,
      ownerHistory,
      sold,
      recovered,
      newCash,
      payerRemainingBeforeCli: balance.lamports,
    };
  }
  return {
    prices,
    transfer,
    afterRecovery,
    walletRent,
    market,
    rent: {
      record: String(recordRent),
      ata: String(ataRent),
      wallet: String(walletRent),
    },
    portfolio: () => readPortfolio(rpc, registry, ownerId),
  };
}
