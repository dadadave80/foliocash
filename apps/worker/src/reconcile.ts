import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  PositiveU64Schema,
  U64Schema,
  type RegistryView,
} from "@foliocash/contracts";
import {
  decodeTransaction,
  isTransactionFailure,
  readExecutionReceipt,
  verifyRollbackTokens,
  verifySignedTransaction,
  verifyMandateAccount,
  type SignatureStatus,
} from "@foliocash/sdk";
import { Jobs, type Job } from "./jobs";
import { grantTx, verifyGrant } from "./grants";
import { attemptTx } from "./relayer";
import type { Chain } from "./chain";

const signatureStatus = z.strictObject({
  slot: PositiveU64Schema,
  confirmationStatus: z.enum(["processed", "confirmed", "finalized"]),
  err: z.unknown().refine((e) => e !== undefined),
});
const nativeMeta = z.looseObject({
  err: z.unknown().refine((e) => e !== undefined),
  fee: PositiveU64Schema,
  preBalances: z.array(U64Schema).max(256),
  postBalances: z.array(U64Schema).max(256),
});

function shape(bytes: Uint8Array) {
  const { message } = decodeTransaction(bytes);
  const count = message.addressTableLookups.reduce(
    (n, table) =>
      n + table.writableIndexes.length + table.readonlyIndexes.length,
    message.staticAccountKeys.length,
  );
  return { message, count, instructions: message.compiledInstructions.length };
}

/** Callers first authenticate the signed bytes, signature, slot and finality.
 * A rejection can consume the payer's network fee and nothing else. */
export function validateFailure(
  bytes: Uint8Array,
  meta: unknown,
  expectedError: unknown,
  maxFeeLamports: string,
  payer: string,
  registry: RegistryView,
  job: Pick<Job, "owner" | "intent" | "kind">,
) {
  const m = nativeMeta.parse(meta);
  const { message, count, instructions } = shape(bytes);
  if (
    !isTransactionFailure(m.err, instructions, count) ||
    !isDeepStrictEqual(m.err, expectedError) ||
    ("status" in m && !isDeepStrictEqual(m.status, { Err: expectedError }))
  )
    throw Error("Conflicting or malformed failure evidence");
  const fee = BigInt(m.fee);
  if (
    message.staticAccountKeys[0].toBase58() !== payer ||
    fee > BigInt(PositiveU64Schema.parse(maxFeeLamports)) ||
    m.preBalances.length !== count ||
    m.postBalances.length !== count ||
    m.preBalances.some(
      (n, i) => BigInt(n) - BigInt(m.postBalances[i]) !== (i === 0 ? fee : 0n),
    )
  )
    throw Error("Unbudgeted transaction or unverified fee-only failure");

  if ((job.kind === "attempt") !== !!job.intent)
    throw Error("Missing signed rollback intent");
  verifyRollbackTokens(
    message,
    m,
    job.intent
      ? {
          kind: "execute",
          registry,
          mandate: job.intent.mandate,
          params: job.intent.params,
        }
      : { kind: "grant", registry, owner: job.owner, treasury: payer },
  );
}

async function history(
  rpc: Chain,
  j: Job,
  commitment: "finalized" | "confirmed",
) {
  if (!j.bytes || !("signature" in j.progress) || !j.progress.signature)
    throw Error("No signed identity");
  const data = await rpc.request("getTransaction", [
    j.progress.signature,
    { commitment, encoding: "base64", maxSupportedTransactionVersion: 0 },
  ]);
  if (data === null) return null;
  const result = z
    .object({
      slot: PositiveU64Schema,
      transaction: z.tuple([
        z.literal(Buffer.from(j.bytes).toString("base64")),
        z.literal("base64"),
      ]),
      meta: nativeMeta,
    })
    .parse(data);
  const { fee, preBalances, postBalances, err } = result.meta;
  const { count } = shape(j.bytes);
  if (
    preBalances.length !== count ||
    postBalances.length !== count ||
    BigInt(fee) > BigInt(j.reserved) ||
    ("status" in result.meta &&
      !isDeepStrictEqual(
        result.meta.status,
        err === null ? { Ok: null } : { Err: err },
      ))
  )
    throw Error("Inconsistent transaction evidence");
  return {
    data,
    meta: result.meta,
    status: { slot: result.slot, confirmationStatus: commitment, err },
  };
}

async function verifyIntent(jobs: Jobs, rpc: Chain, r: RegistryView, j: Job) {
  if (
    !j.bytes ||
    !("blockhash" in j.progress) ||
    (j.kind === "attempt"
      ? !j.intent || j.intent.mandate.owner !== j.owner
      : j.intent !== null)
  )
    throw Error("Missing signed intent");
  const expected = j.intent
    ? await attemptTx(rpc, r, jobs.budget, j.intent, j.progress.blockhash)
    : grantTx(j.owner, r, jobs.budget, j.progress.blockhash);
  await verifySignedTransaction(j.bytes, expected.message.serialize());
}

async function settle(
  jobs: Jobs,
  rpc: Chain,
  r: RegistryView,
  j: Job,
  observed: SignatureStatus,
  snapshot?: Awaited<ReturnType<typeof history>>,
) {
  if (!j.bytes || !("signature" in j.progress) || !j.progress.signature)
    throw Error("Missing signed identity");
  const status = signatureStatus.parse(observed);
  const stage = status.confirmationStatus;
  if (status.err !== null && stage !== "finalized") return jobs.unknown(j.id);
  if (stage === "processed") return j;
  const record = snapshot ?? (await history(rpc, j, stage));
  if (
    !record ||
    !isDeepStrictEqual(record.status, status) ||
    (j.intent && BigInt(status.slot) < BigInt(j.intent.snapshot.contextSlot))
  )
    throw Error("Missing or conflicting transaction or failure evidence");
  if (status.err !== null) {
    const grant = j.kind === "grant";
    validateFailure(
      j.bytes,
      record.meta,
      status.err,
      grant ? jobs.budget.grantFeeAndRentLamports : j.reserved,
      grant ? jobs.budget.grantTreasury : jobs.budget.relayer,
      r,
      j,
    );
    await verifyIntent(jobs, rpc, r, j);
    return jobs.fail(j.id, "CHAIN_REJECTION", status.slot);
  }
  // Both success verifiers must consume the exact response matched above.
  const signature = j.progress.signature;
  const evidence: Pick<Chain, "assertDevnet" | "getAccount" | "request"> = {
    assertDevnet: () => rpc.assertDevnet(),
    getAccount: (...args) => rpc.getAccount(...args),
    async request(method, params) {
      if (
        method !== "getTransaction" ||
        params?.[0] !== signature ||
        !isDeepStrictEqual(params[1], {
          commitment: stage,
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        })
      )
        throw Error("Transaction evidence request changed");
      return record.data;
    },
  };
  if (j.kind === "grant") {
    await verifyGrant(evidence, r, jobs.budget, j, status);
    return jobs.land(j.id, stage, status.slot, null);
  }
  if (!j.intent) throw Error("Missing attempt terms");
  const receipt = await readExecutionReceipt(evidence, {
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
    const observed = await rpc.getSignatureStatus(p.signature);
    const snapshot =
      observed === null
        ? ((await history(rpc, j, "finalized")) ??
          (await history(rpc, j, "confirmed")))
        : null;
    if (observed !== null || snapshot) {
      if (p.stage === "prepared") throw Error("Unjournaled submission");
      return await settle(
        jobs,
        rpc,
        r,
        j,
        observed === null ? snapshot!.status : observed,
        snapshot,
      );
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
    await verifyIntent(jobs, rpc, r, j);
    if (j.intent) {
      const { mandate, params } = j.intent;
      const state = await rpc.getAccount(mandate.address, {
        commitment: "confirmed",
        minContextSlot: j.intent.snapshot.contextSlot,
      });
      const current =
        state === null ? null : verifyMandateAccount(state, mandate.address, r);
      if (
        state &&
        BigInt(state.contextSlot) < BigInt(j.intent.snapshot.contextSlot)
      )
        throw Error("Stale mandate evidence");
      if (
        state === null ||
        BigInt(state.contextSlot) > BigInt(params.validUntilSlot) ||
        !isDeepStrictEqual(current, mandate)
      ) {
        if (p.stage === "prepared") return jobs.expireUnsent(id);
        return jobs.unknown(id);
      }
    }
    const sending = jobs.submitted(id, now, p.signature);
    if ((await rpc.send(j.bytes)) !== p.signature)
      throw Error("RPC signature mismatch");
    const after = await rpc.getSignatureStatus(p.signature);
    return after === null
      ? sending
      : await settle(jobs, rpc, r, sending, after);
  } catch (e) {
    jobs.unknown(id);
    throw e;
  }
}
