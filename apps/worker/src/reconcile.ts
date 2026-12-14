import { z } from "zod";
import { U64Schema, type RegistryView } from "@foliocash/contracts";
import {
  readExecutionReceipt,
  verifySignedTransaction,
  verifyMandateAccount,
  type SignatureStatus,
} from "@foliocash/sdk";
import { Jobs, type Job } from "./jobs";
import { grantTx, verifyGrant } from "./grants";
import { attemptTx } from "./relayer";
import type { Chain } from "./chain";

async function history(
  rpc: Chain,
  j: Job,
  commitment: "finalized" | "confirmed",
): Promise<SignatureStatus | null> {
  if (!j.bytes || !("signature" in j.progress) || !j.progress.signature)
    throw Error("No signed identity");
  const data = await rpc.request("getTransaction", [
    j.progress.signature,
    { commitment, encoding: "base64", maxSupportedTransactionVersion: 0 },
  ]);
  if (data === null) return null;
  const result = z
    .object({
      slot: U64Schema,
      transaction: z.tuple([
        z.literal(Buffer.from(j.bytes).toString("base64")),
        z.literal("base64"),
      ]),
      meta: z.object({
        err: z.unknown().refine((v) => v !== undefined),
        fee: U64Schema,
        preBalances: z.array(U64Schema).min(1),
        postBalances: z.array(U64Schema).min(1),
      }),
    })
    .parse(data);
  const { fee, preBalances, postBalances } = result.meta;
  if (
    BigInt(fee) > BigInt(j.reserved) ||
    ((result.meta.err !== null || j.kind === "attempt") &&
      BigInt(preBalances[0]) - BigInt(postBalances[0]) !== BigInt(fee))
  )
    throw Error("Unbudgeted transaction");
  return {
    slot: result.slot,
    confirmationStatus: commitment,
    err: result.meta.err,
  };
}

async function settle(
  jobs: Jobs,
  rpc: Chain,
  r: RegistryView,
  j: Job,
  status: SignatureStatus,
) {
  if (!j.bytes || !("signature" in j.progress) || !j.progress.signature)
    throw Error("Missing signed identity");
  const stage = status.confirmationStatus;
  if (stage === "processed") return j;
  if (status.err !== null) {
    if (stage !== "finalized") return jobs.unknown(j.id);
    const failed = await history(rpc, j, "finalized");
    if (!failed || failed.slot !== status.slot || failed.err === null)
      throw Error("Missing final failure evidence");
    return jobs.fail(j.id, "CHAIN_REJECTION", status.slot);
  }
  if (j.kind === "grant") {
    await verifyGrant(rpc, r, jobs.budget, j, status);
    return jobs.land(j.id, stage, status.slot, null);
  }
  if (!j.intent) throw Error("Missing attempt terms");
  const receipt = await readExecutionReceipt(rpc, {
    signature: j.progress.signature,
    registry: r,
    mandate: j.intent.mandate,
    params: j.intent.params,
    transactionBytes: j.bytes,
    feeLimit: { payer: jobs.budget.relayer, maxLamports: j.reserved },
    commitment: stage,
  });
  if (!receipt || receipt.slot !== status.slot)
    throw Error("Missing execution receipt");
  return jobs.land(j.id, stage, status.slot, receipt);
}

/** Pending outcomes retain their exact identity, even after the slot or blockhash expires. */
export async function reconcile(
  jobs: Jobs,
  rpc: Chain,
  r: RegistryView,
  id: string,
  maySend = true,
  now = Date.now(),
) {
  const j = jobs.get(id),
    p = j.progress;
  if (p.stage === "created" || p.stage === "finalized" || p.stage === "failed")
    return j;
  if (!j.bytes || (await verifySignedTransaction(j.bytes)) !== p.signature)
    throw Error("Corrupt signed identity");
  await rpc.assertDevnet();
  try {
    const status =
      (await rpc.getSignatureStatus(p.signature)) ??
      (p.stage === "prepared"
        ? null
        : ((await history(rpc, j, "finalized")) ??
          (await history(rpc, j, "confirmed"))));
    if (status) {
      if (p.stage === "prepared") throw Error("Unjournaled submission");
      return await settle(jobs, rpc, r, j, status);
    }
    if (p.stage === "confirmed") return jobs.unknown(id);
    const height = U64Schema.parse(
      await rpc.request("getBlockHeight", [{ commitment: "confirmed" }]),
    );
    if (BigInt(height) > BigInt(p.lastValidBlockHeight)) {
      // A prepared record has never passed our durable pre-send transition.
      if (p.stage === "prepared" && j.kind === "grant") {
        if (!maySend) return j;
        const finalized = U64Schema.parse(
          await rpc.request("getBlockHeight", [{ commitment: "finalized" }]),
        );
        if (BigInt(finalized) <= BigInt(p.lastValidBlockHeight)) return j;
        if (await history(rpc, j, "finalized"))
          throw Error("Unexpected submitted grant");
        return jobs.renewUnsentGrant(id, p.signature, finalized, now);
      }
      if (p.stage === "prepared") return jobs.expireUnsent(id);
      return jobs.unknown(id);
    }
    if (!maySend || (j.lastSendAt !== null && now - j.lastSendAt < 15000))
      return j;
    const expected = j.intent
      ? await attemptTx(rpc, r, jobs.budget, j.intent, p.blockhash)
      : grantTx(j.owner, r, jobs.budget, p.blockhash);
    await verifySignedTransaction(j.bytes, expected.message.serialize());
    if (j.intent) {
      const { mandate, params } = j.intent;
      const state = await rpc.getAccount(mandate.address, {
        commitment: "confirmed",
        minContextSlot: j.intent.snapshot.contextSlot,
      });
      if (
        !state ||
        BigInt(state.contextSlot) > BigInt(params.validUntilSlot) ||
        JSON.stringify(
          verifyMandateAccount(state, mandate.address, r).accounting,
        ) !== JSON.stringify(mandate.accounting)
      ) {
        if (p.stage === "prepared") return jobs.expireUnsent(id);
        return jobs.unknown(id);
      }
    }
    const sending = jobs.submitted(id, now, p.signature);
    if ((await rpc.send(j.bytes)) !== p.signature)
      throw Error("RPC signature mismatch");
    const after = await rpc.getSignatureStatus(p.signature);
    return after ? await settle(jobs, rpc, r, sending, after) : sending;
  } catch (e) {
    jobs.unknown(id);
    throw e;
  }
}
