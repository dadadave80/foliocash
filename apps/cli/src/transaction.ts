import {
  SYSTEM_PROGRAM,
  U64Schema,
  SOURCE_INDICES,
} from "@foliocash/contracts";
import {
  buildTransaction,
  decodeTransaction,
  isStaleRejection,
  readLookupTable,
  verifySignedTransaction,
  deriveAta,
  validateTokenAccount,
  type SignatureStatus,
} from "@foliocash/sdk";
import { addressOf, instruction, ownerOf, type Action } from "./actions";
import { check, CliError, exactAddress, signer, type Context } from "./common";
import { confirmEffects, finalizedObservation } from "./effects";
import type { Entry } from "./journal";

export type Result = {
  action: string;
  mandate: string;
  stage: string;
  signature?: string;
  slot?: string | null;
  explorer?: string;
  reservedLamports?: string;
  evidence?: unknown;
  details?: unknown;
};

function describe(e: Entry): Result {
  return {
    action: e.action.kind,
    mandate: addressOf(e.action),
    signature: e.signature,
    slot: e.slot,
    stage: e.stage,
    explorer:
      "https://explorer.solana.com/tx/" + e.signature + "?cluster=devnet",
    reservedLamports: e.reservedLamports,
    evidence: e.evidence,
  };
}

type Observation = { status: SignatureStatus } | { history: unknown };

async function observe(ctx: Context, e: Entry): Promise<Observation | null> {
  const status = await ctx.rpc
    .getSignatureStatus(e.signature)
    .catch(() => undefined);
  let observation: Observation;
  if (status) observation = { status };
  else {
    const history = await ctx.rpc.request("getTransaction", [
      e.signature,
      {
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      },
    ]);
    if (history === null) {
      // An unavailable status endpoint cannot establish absence for expiry or resend.
      check(
        status === null,
        "Signature status unavailable. Reconcile this identity.",
      );
      return null;
    }
    observation = { history };
  }
  if (e.stage === "prepared") ctx.journal!.observed(e.signature);
  return observation;
}

async function inspectPreparation(ctx: Context, e: Entry) {
  const height = U64Schema.parse(
    await ctx.rpc.request("getBlockHeight", [{ commitment: "finalized" }]),
  );
  const observation = await observe(ctx, e);
  if (observation) return inspect(ctx, e, observation);
  if (BigInt(height) > BigInt(e.validity.lastValidBlockHeight))
    ctx.journal!.expirePrepared(e.signature, height);
  return describe(ctx.journal!.get(e.signature));
}

/** Poll and recheck the original signed identity. A missing status never triggers a replacement. */
export async function reconcile(
  ctx: Context,
  signature: string,
  initial = false,
): Promise<Result> {
  const journal = ctx.journal;
  check(journal, "Open the independent CLI journal.");
  const e = journal.get(signature);
  check(
    (await verifySignedTransaction(e.bytes)) === signature &&
      decodeTransaction(e.bytes).message.recentBlockhash ===
        e.validity.blockhash,
    "Journal signature or blockhash mismatch.",
  );
  if (e.stage === "finalized" || e.stage === "failed") return describe(e);
  const probe = e.action.kind === "stale-probe";
  await ctx.rpc.assertDevnet();
  if (e.stage === "confirmed") return inspect(ctx, e);
  if (
    !initial &&
    !ctx.args.rebroadcast &&
    e.stage === "prepared" &&
    e.firstBroadcastAt === null
  )
    return inspectPreparation(ctx, e);
  if (initial || ctx.args.rebroadcast) {
    check(
      ctx.args.apply && (!probe || ctx.args["submit-stale-probe"]),
      "Explicit authorization required for this broadcast.",
    );
    if (!initial) {
      const observation = await observe(ctx, e);
      if (observation) return inspect(ctx, e, observation);
      check(
        BigInt(e.reservedLamports) <= ctx.remaining,
        "Budget cannot cover this pending transaction.",
      );
    }
    const block = U64Schema.parse(
      await ctx.rpc.request("getBlockHeight", [
        {
          commitment: "confirmed",
          minContextSlot: BigInt(e.validity.contextSlot),
        },
      ]),
    );
    if (BigInt(block) > BigInt(e.validity.lastValidBlockHeight)) {
      if (initial) return inspectPreparation(ctx, e);
      throw new CliError(
        "Blockhash expired. Keep this identity for reconciliation.",
      );
    }
    journal.broadcast(signature);
    try {
      const result =
        e.action.kind === "stale-probe"
          ? await ctx.rpc.sendStaleSequenceProbe(
              e.bytes,
              e.action.mandate.programAddress,
            )
          : await ctx.rpc.send(e.bytes);
      check(result === signature, "Unexpected transaction identity.");
    } catch {
      journal.unknown(signature);
    }
  }
  return inspect(ctx, e);
}

async function inspect(
  ctx: Context,
  e: Entry,
  first?: Observation,
): Promise<Result> {
  const journal = ctx.journal!;
  const limit = ctx.pollLimit ?? (e.action.kind === "stale-probe" ? 45 : 20);
  for (let attempt = 0; attempt < limit; attempt++) {
    if (attempt > 0) await Bun.sleep(900);
    try {
      const observed = attempt === 0 && first ? first : await observe(ctx, e);
      if (!observed) continue;
      const { rpc, status } =
        "history" in observed
          ? finalizedObservation(ctx.rpc, e, observed.history)
          : { rpc: ctx.rpc, status: observed.status };
      if (status.confirmationStatus === "processed") continue;
      if (status.err !== null && status.confirmationStatus !== "finalized")
        continue;
      const evidence = await confirmEffects(rpc, e, status);
      journal.resolve(
        e.signature,
        status.err !== null ? "failed" : status.confirmationStatus,
        status.slot,
        evidence,
      );
      return describe(journal.get(e.signature));
    } catch {
      // A lagging transaction history node can see a signature before returning its metadata.
    }
  }
  journal.unknown(e.signature);
  return {
    ...describe(journal.get(e.signature)),
    details:
      "Outcome unresolved. Reconcile this signature before another attempt.",
  };
}

async function reserveCost(
  ctx: Context,
  a: Action,
  feePayer: string,
  message: Uint8Array,
  minContextSlot: string,
) {
  const rent = async (size: number) =>
    BigInt(
      U64Schema.parse(
        await ctx.rpc.request("getMinimumBalanceForRentExemption", [
          size,
          { commitment: "confirmed" },
        ]),
      ),
    );
  const atas: { mint: string; authority: string }[] = [];
  if (a.kind === "create") {
    atas.push({
      mint: a.registry.settlementMint,
      authority: a.intent.recipient,
    });
    for (const i of SOURCE_INDICES)
      if (a.intent.terms.caps[i] !== "0")
        atas.push({
          mint: a.registry.sources[i].mint,
          authority: addressOf(a),
        });
  }
  if (a.kind === "recover")
    atas.push({
      mint: a.registry.sources[a.sourceIndex].mint,
      authority: a.mandate.owner,
    });
  const addresses = atas.map((b) => deriveAta(b.authority, b.mint));
  const count = addresses.length;
  const [balance, fee, recordRent, ataRent] = await Promise.all([
    ctx.rpc.getAccount(feePayer, { commitment: "confirmed", minContextSlot }),
    ctx.rpc.request("getFeeForMessage", [
      Buffer.from(message).toString("base64"),
      { commitment: "confirmed" },
    ]),
    a.kind === "create" ? rent(388) : 0n,
    count ? rent(165) : 0n,
  ]);
  check(
    balance &&
      balance.address === feePayer &&
      !balance.executable &&
      balance.owner === SYSTEM_PROGRAM &&
      balance.data.length === 0,
    "Supply a funded devnet fee payer.",
  );
  check(
    fee && typeof fee === "object" && "value" in fee,
    "No fee estimate for this exact message.",
  );
  const networkFee = BigInt(U64Schema.parse(fee.value));
  check(networkFee > 0n, "Invalid zero network fee.");
  check(
    (!count || ataRent > 0n) && (a.kind !== "create" || recordRent > 0n),
    "Missing account deposit estimate.",
  );
  // Even a valid recipient ATA can close after simulation. Reserve every
  // deposit the instruction can create, independently of its current state.
  const reserved = networkFee + recordRent + BigInt(count) * ataRent;
  let existingDestination = false;
  if (count) {
    const { accounts } = await ctx.rpc.getMultipleAccounts(addresses, {
      commitment: "confirmed",
      minContextSlot,
    });
    check(accounts.length === addresses.length, "Missing token account reads.");
    for (const [i, slot] of accounts.entries()) {
      if (!slot) continue;
      if (
        slot.owner === SYSTEM_PROGRAM &&
        slot.data.length === 0 &&
        !slot.executable
      ) {
        continue;
      }
      validateTokenAccount(slot, { address: addresses[i], ...atas[i] });
      if (a.kind === "recover") existingDestination = true;
    }
  }
  const available = BigInt(U64Schema.parse(balance.lamports));
  // Closing a funded vault can itself return SOL to the owner. A valid, existing
  // destination and successful simulation allow recovery on the network fee alone.
  // The CLI budget and the reservation kept for other jobs still include rent.
  const liquid = existingDestination ? networkFee : reserved;
  check(
    available >= liquid,
    existingDestination
      ? "Insufficient SOL for the recovery network fee."
      : "Insufficient SOL for the worst-case account deposits and network fee.",
  );
  return { reserved, available, networkFee, liquid };
}

export async function transact(
  ctx: Context,
  action: Action,
  minContextSlot: string,
  validateFresh?: () => void,
): Promise<Result> {
  const { args, rpc, journal } = ctx;
  const prior = journal?.unresolved(action);
  if (prior)
    throw new CliError(
      "A previous transaction is unresolved. Reconcile " + prior.signature,
    );
  const execution = action.kind === "execute" || action.kind === "stale-probe";
  const feePayer = execution
    ? exactAddress(args["fee-payer"], "fee-payer")
    : ownerOf(action);
  if (execution)
    check(
      feePayer !== action.mandate.planner,
      "Use a separate relayer fee payer.",
    );
  const ix = instruction(action);
  const table =
    action.kind === "execute" && action.params.legs.length === 3
      ? action.registry.clientMetadata?.lookupTableAddress
      : undefined;
  const [validity, lookupTable] = await Promise.all([
    rpc.getLatestBlockhash({ commitment: "confirmed", minContextSlot }),
    table ? readLookupTable(rpc, table) : undefined,
  ]);
  const tx = buildTransaction({
    instructions: [ix],
    feePayer,
    blockhash: validity.blockhash,
    lookupTable,
    computeUnitLimit: 400_000,
    priorityFeeMicroLamports: 0n,
  });
  const message = tx.message.serialize(),
    unsigned = tx.serialize();
  const [simulation, cost] = await Promise.all([
    rpc.simulate(unsigned, { minContextSlot: validity.contextSlot }),
    reserveCost(ctx, action, feePayer, message, validity.contextSlot),
  ]);
  if (action.kind === "stale-probe")
    check(
      isStaleRejection(
        ix.programAddress,
        tx.message.compiledInstructions.length - 1,
        simulation.err,
        simulation.logs,
      ),
      "The signed shape did not reproduce the expected stale-sequence error in simulation.",
    );
  else
    check(
      simulation.err === null,
      "Whole transaction simulation failed. Refresh the account state and review the terms.",
    );
  validateFresh?.();
  const summary = {
    action: action.kind,
    mandate: addressOf(action),
    reservedLamports: String(cost.reserved),
  };
  if (!args.apply)
    return {
      ...summary,
      stage: "simulated",
      details: {
        feePayer,
        networkFee: String(cost.networkFee),
        requiredBalanceLamports: String(cost.liquid),
        bytes: unsigned.length,
        signatures: tx.signatures.length,
        unitsConsumed: simulation.unitsConsumed,
        ...(action.kind === "create"
          ? { intent: action.intent }
          : execution
            ? { params: action.params }
            : {}),
        ...(action.kind === "stale-probe"
          ? { expectedRejection: "StaleSequence" }
          : {}),
      },
    };
  check(journal, "CLI journal unavailable.");
  check(
    cost.reserved <= ctx.remaining,
    "Operation exceeds the remaining --budget-lamports limit.",
  );
  check(
    action.kind !== "stale-probe" || args["submit-stale-probe"],
    "Authorize the fee-bearing rejection explicitly.",
  );
  const signers = execution
    ? await Promise.all([
        signer(ctx, "payer", feePayer),
        signer(ctx, "planner", action.mandate.planner),
      ])
    : [await signer(ctx, "owner", feePayer)];
  await rpc.assertDevnet();
  validateFresh?.();
  tx.sign(signers);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes, message);
  journal.prepare(
    {
      signature,
      bytes,
      validity,
      action,
      feePayer,
      reservedLamports: String(cost.reserved),
    },
    cost.available,
    cost.liquid,
  );
  ctx.remaining -= cost.reserved;
  ctx.report?.({ ...summary, stage: "prepared", signature });
  try {
    return await reconcile(ctx, signature, true);
  } catch {
    journal.unknown(signature);
    return {
      ...describe(journal.get(signature)),
      details: "Outcome unresolved. Reconcile the signed identity.",
    };
  }
}
