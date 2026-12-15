import {
  MAX_ATTEMPT_FEE_LAMPORTS,
  MIN_UNATTENDED_RECEIPT,
  PositiveU64Schema,
  SYSTEM_PROGRAM,
  U64Schema,
  SOURCE_INDICES,
} from "@foliocash/contracts";
import {
  buildTransaction,
  isStaleRejection,
  readLookupTable,
  verifySignedTransaction,
  verifyMandateAccount,
  deriveAta,
  validateTokenAccount,
  type SignatureStatus,
} from "@foliocash/sdk";
import { isDeepStrictEqual } from "node:util";
import { addressOf, instruction, ownerOf, type Action } from "./actions";
import { check, CliError, exactAddress, signer, type Context } from "./common";
import { confirmEffects, finalizedObservation } from "./effects";
import { costQuote, type Entry } from "./journal";
import { demoBudget, requireDemoBudget } from "./demo-budget";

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
  if (observation) {
    // Even one observation prevents unsent expiry. Landed effects still
    // require the original fee quote, including after journal migration.
    costQuote(e);
    return inspect(ctx, e, observation);
  }
  if (BigInt(height) > BigInt(e.validity.lastValidBlockHeight))
    ctx.journal!.expirePrepared(e.signature, height);
  return describe(ctx.journal!.get(e.signature));
}

async function verifyEntry(ctx: Context, e: Entry) {
  PositiveU64Schema.parse(e.reservedLamports);
  U64Schema.parse(e.validity.contextSlot);
  U64Schema.parse(e.validity.lastValidBlockHeight);
  const a = e.action;
  const execution = a.kind === "execute" || a.kind === "stale-probe";
  check(
    execution ? e.feePayer !== a.mandate.planner : e.feePayer === ownerOf(a),
    "Journal fee payer does not match the signed role.",
  );
  const address =
    a.kind === "execute" && a.params.legs.length === 3
      ? a.registry.clientMetadata?.lookupTableAddress
      : undefined;
  if (address) await ctx.rpc.assertDevnet();
  const expected = buildTransaction({
    instructions: [instruction(a)],
    feePayer: e.feePayer,
    blockhash: e.validity.blockhash,
    lookupTable: address ? await readLookupTable(ctx.rpc, address) : undefined,
    computeUnitLimit: 400_000,
    priorityFeeMicroLamports: 0n,
  });
  const message = expected.message.serialize();
  check(
    (await verifySignedTransaction(e.bytes, message)) === e.signature,
    "Journal signature or blockhash mismatch.",
  );
  return message;
}

/** A replay probe carries a real trade instruction. Authenticate the previous
 * fill at finality before asking either probe signer for a new signature. */
export async function finalizedExecution(ctx: Context, signature: string) {
  check(ctx.journal, "Open the independent CLI journal.");
  const e = ctx.journal.get(signature);
  check(
    e.action.kind === "execute" &&
      (e.stage === "confirmed" || e.stage === "finalized") &&
      e.slot,
    "Supply the signature of a confirmed CLI execution.",
  );
  await verifyEntry(ctx, e);
  costQuote(e);
  if (e.stage === "confirmed") {
    const result = await inspect(ctx, e, undefined, true);
    check(
      result.stage === "finalized" && result.slot,
      "Reconcile the prior execution to finality first.",
    );
    return { action: e.action, slot: result.slot };
  }
  await confirmEffects(ctx.rpc, e, {
    confirmationStatus: "finalized",
    slot: e.slot,
    err: null,
  });
  return { action: e.action, slot: e.slot };
}

/** Poll and recheck the original signed identity. A missing status never triggers a replacement. */
export async function reconcile(
  ctx: Context,
  signature: string,
  initial = false,
  beforeFirstBroadcast?: () => void,
): Promise<Result> {
  const journal = ctx.journal;
  check(journal, "Open the independent CLI journal.");
  const e = journal.get(signature);
  const message = await verifyEntry(ctx, e);
  // A pre-migration reservation can expire without a fee/rent breakdown
  // only when it was never sent and both history and status show no landing.
  if (
    !initial &&
    !ctx.args.rebroadcast &&
    e.stage === "prepared" &&
    e.firstBroadcastAt === null
  ) {
    if (e.quote !== undefined) costQuote(e);
    await ctx.rpc.assertDevnet();
    return inspectPreparation(ctx, e);
  }
  const quote = costQuote(e);
  if (e.stage === "finalized" || e.stage === "failed") return describe(e);
  const probe = e.action.kind === "stale-probe";
  await ctx.rpc.assertDevnet();
  if (e.stage === "confirmed") return inspect(ctx, e);
  if (initial || ctx.args.rebroadcast) {
    check(
      ctx.args.apply && (!probe || ctx.args["submit-stale-probe"]),
      "Explicit authorization required for this broadcast.",
    );
    if (!initial) {
      const observation = await observe(ctx, e);
      if (observation) return inspect(ctx, e, observation);
      check(
        e.firstBroadcastAt !== null ||
          (e.action.kind !== "execute" &&
            !(e.action.kind === "create" && e.action.demo)),
        "A guarded transaction never sent cannot be first delivered by reconciliation. Wait for finalized expiry and reconcile before a new review.",
      );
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
    if (!initial) {
      const fresh = await reserveCost(
        ctx,
        e.action,
        e.feePayer,
        message,
        e.validity.contextSlot,
      );
      check(
        fresh.networkFee === quote.fee &&
          fresh.recordRent === quote.mandateRent &&
          fresh.ataRent === quote.ataRent,
        "Fee or rent differs from the original reservation. Keep this signature for reconciliation.",
      );
    }
    if (initial) beforeFirstBroadcast?.();
    const beforeDispatch = () => {
      journal.broadcast(signature, initial ? beforeFirstBroadcast : undefined);
      return undefined;
    };
    try {
      const result =
        e.action.kind === "stale-probe"
          ? await ctx.rpc.sendStaleSequenceProbe(
              e.bytes,
              e.action.mandate.programAddress,
              beforeDispatch,
            )
          : await ctx.rpc.send(e.bytes, beforeDispatch);
      check(result === signature, "Unexpected transaction identity.");
    } catch {
      const row = journal.get(signature);
      if (row.stage === "prepared" && row.firstBroadcastAt === null)
        return {
          ...describe(row),
          details:
            "Dispatch paused before the first send. Keep the signed identity for reconciliation.",
        };
      journal.unknown(signature);
    }
  }
  return inspect(ctx, e);
}

async function inspect(
  ctx: Context,
  e: Entry,
  first?: Observation,
  finalizedOnly = false,
): Promise<Result> {
  const journal = ctx.journal!;
  const limit =
    ctx.pollLimit ??
    (finalizedOnly || e.action.kind === "stale-probe" ? 45 : 20);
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
      if (finalizedOnly && status.confirmationStatus !== "finalized") continue;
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
  if (finalizedOnly)
    throw new CliError(
      "Previous execution has no verified finalized receipt. Reconcile its signature before probing.",
    );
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
  const execution = a.kind === "execute" || a.kind === "stale-probe";
  const demo = ctx.args.command === "demo" && ctx.args.apply;
  const payer =
    demo && a.kind === "create"
      ? exactAddress(ctx.args["fee-payer"], "fee-payer")
      : undefined;
  const balanceAt = async (address: string) => {
    const account = await ctx.rpc.getAccount(address, {
      commitment: "confirmed",
      minContextSlot,
    });
    check(
      account &&
        account.address === address &&
        !account.executable &&
        account.owner === SYSTEM_PROGRAM &&
        account.data.length === 0 &&
        BigInt(account.contextSlot) >= BigInt(minContextSlot),
      "Supply a funded devnet fee payer.",
    );
    return BigInt(U64Schema.parse(account.lamports));
  };
  const [balance, fee, recordRent, ataRent, walletRent, payerBalance] =
    await Promise.all([
      balanceAt(feePayer),
      ctx.rpc.request("getFeeForMessage", [
        Buffer.from(message).toString("base64"),
        { commitment: "confirmed", minContextSlot: BigInt(minContextSlot) },
      ]),
      a.kind === "create" ? rent(388) : 0n,
      count ? rent(165) : 0n,
      demo || execution ? rent(0) : 0n,
      payer ? balanceAt(payer) : 0n,
    ]);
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
  const available = balance - walletRent;
  if (demo || execution) {
    check(walletRent > 0n, "Missing fee payer wallet rent.");
    if (execution)
      check(
        networkFee <= MAX_ATTEMPT_FEE_LAMPORTS,
        "Execution or replay exceeds the fee payer limit.",
      );
  }
  let allowance: ReturnType<typeof demoBudget> | undefined;
  if (payer && a.kind === "create") {
    const journal = ctx.journal;
    check(journal, "Open the independent CLI journal.");
    allowance = demoBudget(count - 1, !!ctx.args["submit-stale-probe"], {
      networkFee,
      recordRent,
      ataRent,
      walletRent,
    });
    requireDemoBudget(
      allowance,
      ctx.remaining,
      balance - journal.reservedFor(feePayer),
      payerBalance - journal.reservedFor(payer),
    );
    ctx.demoLimits = { networkFee, ataRent, walletRent };
  } else if (demo) {
    const limits = ctx.demoLimits;
    check(
      limits &&
        walletRent <= limits.walletRent &&
        (execution ||
          (networkFee <= limits.networkFee && ataRent <= limits.ataRent)),
      "Demo costs changed. Review the remaining allowance before continuing.",
    );
  }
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
  return {
    reserved,
    available,
    networkFee,
    liquid,
    recordRent,
    ataRent,
    allowance,
  };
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
  const demoSale = args.command === "demo" && action.kind === "execute";
  const [simulation, cost] = await Promise.all([
    rpc.simulate(unsigned, {
      minContextSlot: validity.contextSlot,
      ...(demoSale ? { accounts: [action.mandate.address] } : {}),
    }),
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
  if (demoSale) {
    const simulated = simulation.accounts?.[0];
    check(
      simulated && simulated.contextSlot === simulation.contextSlot,
      "Missing simulated Patient mandate.",
    );
    const { accounting, ...immutable } = verifyMandateAccount(
      simulated,
      action.mandate.address,
      action.registry,
    );
    const { accounting: before, ...approved } = action.mandate;
    const credit = BigInt(accounting.raised) - BigInt(before.raised);
    const [leg] = action.params.legs;
    check(
      isDeepStrictEqual(immutable, approved) &&
        action.params.kind === "partial" &&
        action.params.legs.length === 1 &&
        accounting.lifecycle === "active" &&
        BigInt(accounting.sequence) === BigInt(before.sequence) + 1n &&
        credit >= MIN_UNATTENDED_RECEIPT &&
        credit >= BigInt(leg.minOut) &&
        BigInt(accounting.raised) < BigInt(action.mandate.terms.target) &&
        SOURCE_INDICES.every(
          (i) =>
            BigInt(accounting.spent[i]) ===
            BigInt(before.spent[i]) +
              (i === leg.sourceIndex ? BigInt(leg.amountIn) : 0n),
        ),
      "Simulation did not leave the expected active partial sale for the demo.",
    );
  }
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
  if (cost.allowance)
    ctx.report?.({
      stage: "estimated",
      action: "demo",
      mandate: addressOf(action),
      maximumLamports: Object.fromEntries(
        Object.entries(cost.allowance).map(([k, v]) => [k, String(v)]),
      ),
    });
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
      quote: {
        fee: String(cost.networkFee),
        mandateRent: String(cost.recordRent),
        ataRent: String(cost.ataRent),
      },
    },
    cost.available,
    cost.liquid,
  );
  ctx.remaining -= cost.reserved;
  ctx.report?.({ ...summary, stage: "prepared", signature });
  try {
    return await reconcile(ctx, signature, true, validateFresh);
  } catch {
    journal.unknown(signature);
    return {
      ...describe(journal.get(signature)),
      details: "Outcome unresolved. Reconcile the signed identity.",
    };
  }
}
