import type {
  AttemptStatus,
  ExecutionReceipt,
  MandateView,
  RegistryView,
} from "@foliocash/contracts";
import { readExecutionReceipt } from "@foliocash/sdk";
import type { BrowserRpc } from "./owner/chain";
import { ensure } from "./draft";
import { three } from "./format";

// Work back from the verified cumulative balance. Earlier history can be
// unavailable after retention, but every link between this fill and the
// current sequence is needed to reconstruct the exact pre-attempt state.
export function previousState(
  current: MandateView,
  target: ExecutionReceipt,
  attempts: AttemptStatus[],
): MandateView {
  const rows = attempts.flatMap((a) => (a.receipt ? [a.receipt] : []));
  let { raised, sequence } = current.accounting;
  const spent = current.accounting.spent.map(BigInt);
  for (
    let step = 0;
    step < rows.length && BigInt(sequence) > BigInt(target.sequenceBefore);
    step++
  ) {
    const choices = rows.filter(
      (r) => r.sequenceAfter === sequence && r.mandate === current.address,
    );
    ensure(
      choices.length === 1 && choices[0].raisedAfter === raised,
      "Incomplete receipt history. Check the devnet transaction directly.",
    );
    const r = choices[0];
    for (const leg of r.legs) {
      const i = leg.sourceIndex;
      spent[i] -= BigInt(leg.debit);
      ensure(spent[i] >= 0n, "The fill exceeds recorded spending.");
    }
    raised = r.raisedBefore;
    sequence = r.sequenceBefore;
    if (r.signature === target.signature) {
      ensure(
        sequence !== "0" || (raised === "0" && spent.every((v) => v === 0n)),
        "Initial spending does not match the first receipt.",
      );
      return {
        ...current,
        accounting: {
          lifecycle: "active",
          sequence,
          raised,
          spent: three((i) => String(spent[i])),
        },
      };
    }
  }
  throw Error("Missing receipt sequence");
}
export async function verifyFill(
  rpc: BrowserRpc,
  current: MandateView,
  registry: RegistryView,
  attempt: AttemptStatus,
  history: AttemptStatus[],
) {
  const receipt = attempt.receipt,
    progress = attempt.progress;
  ensure(
    receipt &&
      attempt.snapshot.registryHash === registry.registryHash &&
      (progress.stage === "confirmed" || progress.stage === "finalized"),
    "This attempt has no confirmed trading receipt.",
  );
  const result = await readExecutionReceipt(rpc, {
    signature: receipt.signature,
    registry,
    mandate: previousState(current, receipt, history),
    params: {
      kind: attempt.kind,
      legs: attempt.legs,
      expectedSequence: attempt.expectedSequence,
      validUntilSlot: attempt.validUntilSlot,
    },
    commitment: progress.stage,
  });
  ensure(
    result && JSON.stringify(result) === JSON.stringify(receipt),
    "Unable to confirm the listed receipt from devnet history.",
  );
  return result;
}
