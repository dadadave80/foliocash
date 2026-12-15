import {
  ExecutionReceiptSchema,
  SignatureSchema,
  SOURCE_INDICES,
  triple,
  U64Schema,
} from "@foliocash/contracts";
import type { Result } from "./transaction";

export function resolved(result: Result) {
  return result.stage === "confirmed" || result.stage === "finalized";
}

export function expectedFailure(row: Result) {
  return (
    row.action === "stale-probe" &&
    row.stage === "failed" &&
    row.evidence &&
    typeof row.evidence === "object" &&
    "expectedRejection" in row.evidence &&
    row.evidence.expectedRejection === "StaleSequence"
  );
}

type Steps = {
  sell: (minSlot: string) => Promise<Result>;
  probe?: (signature: string) => Promise<Result>;
  finalized: (signature: string) => boolean;
  pending: () => boolean;
  active: (minSlot: string) => Promise<boolean>;
  cancel: (minSlot: string) => Promise<Result>;
  recover: (minSlot: string) => Promise<Result[]>;
  report?: (step: Result) => void;
};

// A confirmed deposit does not guarantee a sale. A known failure still
// permits the demo's owner exit. Never sign past an ambiguous submission.
export async function finishDemo(
  activation: Result,
  program: string,
  target: string,
  steps: Steps,
) {
  const rows = [activation];
  if (!resolved(activation) || !activation.slot) return rows;
  const mandate = activation.mandate;
  const locator =
    " --network devnet --program " + program + " --mandate " + mandate;
  let slot = activation.slot;
  function record(step: Result) {
    rows.push(step);
    steps.report?.(step);
    if (step.slot && BigInt(step.slot) > BigInt(slot)) slot = step.slot;
  }
  function stop(reason: string, needsReview = true) {
    record({
      action: "demo",
      stage: "incomplete",
      mandate,
      details: {
        reason,
        ownerReview: needsReview,
        ...(needsReview
          ? {
              readOnlyChecks: [
                "bun run cli -- pending --network devnet",
                "bun run cli -- status" + locator,
                "bun run cli -- cancel" + locator,
                "bun run cli -- recover" +
                  locator +
                  " --source all --close-empty",
              ],
              next: "Reconcile unresolved signatures before continuing. Simulate cancellation only if active. Review each owner operation and budget separately.",
            }
          : {}),
      },
    });
    return rows;
  }
  steps.report?.(activation);
  const funding = activation.evidence;
  const caps = triple(U64Schema).safeParse(
    funding && typeof funding === "object" && "fundedCaps" in funding
      ? funding.fundedCaps
      : null,
  );
  if (!caps.success) return stop("Missing confirmed source deposits.");
  const unsold = caps.data.map(BigInt);
  let incomplete: string | undefined;
  let trade: Result | undefined;
  try {
    trade = await steps.sell(slot);
    record(trade);
  } catch {
    incomplete = "The planned sale could not proceed after funding.";
  }
  if (
    steps.pending() ||
    (trade && !resolved(trade) && trade.stage !== "failed")
  )
    return stop("Sale outcome unresolved. Keep the original signature.");
  if (trade?.stage === "failed")
    incomplete = "The sale failed. No sale proceeds were counted.";
  if (trade && resolved(trade)) {
    const evidence = trade.evidence;
    const receipt = ExecutionReceiptSchema.safeParse(
      evidence && typeof evidence === "object" && "receipt" in evidence
        ? evidence.receipt
        : null,
    );
    if (
      trade.mandate !== mandate ||
      trade.action !== "execute" ||
      !receipt.success ||
      receipt.data.mandate !== mandate ||
      receipt.data.signature !== trade.signature ||
      receipt.data.slot !== trade.slot ||
      receipt.data.kind !== "partial" ||
      receipt.data.legs.length !== 1 ||
      receipt.data.sequenceBefore !== "0" ||
      receipt.data.raisedBefore !== "0"
    )
      return stop("The sale receipt could not be matched.");
    const leg = receipt.data.legs[0];
    unsold[leg.sourceIndex] -= BigInt(leg.debit);
    if (unsold[leg.sourceIndex] < 0n)
      return stop("The verified debit exceeded its funded cap.");
    if (BigInt(receipt.data.raisedAfter) >= BigInt(target)) {
      incomplete =
        "The actual sale completed the mandate. A partial sale and stale probe could not be demonstrated.";
    } else if (steps.probe) {
      const signature = SignatureSchema.parse(trade.signature);
      try {
        const replay = await steps.probe(signature);
        record(replay);
        if (replay.mandate !== mandate)
          return stop("The replay did not match this mandate.");
        if (!expectedFailure(replay)) {
          if (replay.stage !== "failed")
            return stop(
              "The stale probe has no verified rejection. Reconcile before continuing.",
            );
          incomplete =
            "The stale probe did not establish a stale-sequence rejection.";
        }
      } catch {
        if (steps.pending() || !steps.finalized(signature))
          return stop("The sale finality or probe outcome is unresolved.");
        incomplete =
          "The stale probe could not proceed after the finalized sale.";
      }
    }
  }
  if (steps.pending())
    return stop("A signed transaction still needs reconciliation.");
  try {
    if (await steps.active(slot)) {
      const cancel = await steps.cancel(slot);
      record(cancel);
      if (
        cancel.mandate !== mandate ||
        cancel.action !== "cancel" ||
        !resolved(cancel)
      )
        return stop("Cancellation has no verified success.");
    }
    const recoveries = await steps.recover(slot);
    rows.push(...recoveries);
    // A missing account does not establish recovery. Extra inventory may
    // legitimately be returned as a result of a donation.
    if (
      recoveries.length !== 3 ||
      !SOURCE_INDICES.every((i) => {
        const row = recoveries[i];
        if (row.action !== "recover" || row.mandate !== mandate) return false;
        if (row.stage === "skipped")
          return (
            unsold[i] === 0n &&
            !!row.details &&
            typeof row.details === "object" &&
            "sourceIndex" in row.details &&
            row.details.sourceIndex === i
          );
        const proof = row.evidence;
        if (
          !resolved(row) ||
          !proof ||
          typeof proof !== "object" ||
          !("sourceIndex" in proof) ||
          proof.sourceIndex !== i ||
          !("returned" in proof)
        )
          return false;
        const returned = U64Schema.safeParse(proof.returned);
        return returned.success && BigInt(returned.data) >= unsold[i];
      })
    )
      return stop("Recovery could not account for all unsold inventory.");
  } catch {
    return stop(
      "The owner exit could not finish. Check status and the remaining budget.",
    );
  }
  return incomplete ? stop(incomplete, false) : rows;
}
