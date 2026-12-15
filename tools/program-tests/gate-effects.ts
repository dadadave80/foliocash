import { isDeepStrictEqual as equal } from "node:util";
import { base64 } from "@scure/base";
import { ComputeBudgetProgram } from "@solana/web3.js";
import { z } from "zod";
import {
  AddressSchema,
  CPMM_PROGRAM,
  TOKEN_PROGRAM,
  U64Schema,
  type ExecuteBatchParams,
  type MandateView,
  type RegistryView,
} from "@foliocash/contracts";
import {
  decodeExecutionRecord,
  decodeTransaction,
  deriveAta,
  minimumReceipt,
  type ExecutionRecord,
  type SimulationResult,
} from "@foliocash/sdk";
import type { Confirmed } from "./gate-evidence";
import { requireGate, type GateCase } from "./gate-input";

const budget = ComputeBudgetProgram.programId.toBase58();

// Count completed direct swaps in the one FolioCash frame. An unpaired return,
// a sibling instruction or a nested event cannot prove the gate's outcome.
export function checkTrace(
  c: GateCase,
  program: string,
  err: unknown,
  logs: string[] | null,
) {
  requireGate(
    logs && !logs.some((line) => line.includes("Log truncated")),
    "Missing or truncated transaction log.",
  );
  requireGate(
    equal(
      err,
      c.error ? { InstructionError: ["2", { Custom: c.error }] } : null,
    ),
    "Unexpected transaction outcome.",
  );
  const failure = c.error
    ? "failed: custom program error: 0x" + BigInt(c.error).toString(16)
    : null;
  const stack: string[] = [];
  let swaps = 0,
    budgets = 0,
    rejectedSwap = false,
    finished = false;
  let event: ExecutionRecord | undefined;
  for (const line of logs) {
    const invoke = /^Program (\S+) invoke \[(\d+)\]$/.exec(line);
    if (invoke) {
      const id = invoke[1];
      requireGate(
        invoke[2] === String(stack.length + 1) &&
          !finished &&
          !event &&
          !rejectedSwap,
        "Unexpected invocation order or depth.",
      );
      if (!stack.length) {
        requireGate(
          id === program || (id === budget && ++budgets <= 2),
          "Unexpected top-level instruction.",
        );
      } else if (stack.length === 1) {
        requireGate(
          stack[0] === program &&
            id === CPMM_PROGRAM &&
            (swaps < c.successCount || c.name === "laterFailure"),
          "Unexpected CPI under FolioCash.",
        );
      } else {
        requireGate(
          stack[1] === CPMM_PROGRAM && id === TOKEN_PROGRAM,
          "Unexpected Raydium CPI.",
        );
      }
      stack.push(id);
      continue;
    }
    const returned = /^Program (\S+) (success|failed: .+)$/.exec(line);
    if (returned) {
      const id = returned[1],
        outcome = returned[2];
      requireGate(stack.pop() === id, "Unmatched program return.");
      if (id === program) {
        requireGate(
          outcome === (failure ?? "success") &&
            swaps === c.successCount &&
            rejectedSwap === (c.name === "laterFailure") &&
            Boolean(event) === !c.error,
          "Wrong terminal status, swap count or receipt.",
        );
        finished = true;
      } else if (id === CPMM_PROGRAM && outcome !== "success") {
        requireGate(
          c.name === "laterFailure" &&
            swaps === c.successCount &&
            outcome === failure,
          "Expected a Raydium slippage failure after a successful swap.",
        );
        rejectedSwap = true;
      } else {
        requireGate(outcome === "success", "Unexpected inner program failure.");
        if (id === CPMM_PROGRAM) swaps++;
      }
      continue;
    }
    requireGate(
      !/^Program \S+ (?:invoke|success|failed)\b/.test(line),
      "Malformed runtime trace.",
    );
    if (!line.startsWith("Program data: ")) continue;
    const fields = line.slice("Program data: ".length).split(" ");
    for (const field of fields) {
      const data = base64.decode(field);
      if (Buffer.from(data.subarray(0, 8)).toString() !== "FLCRCP01") continue;
      requireGate(
        !c.error &&
          !event &&
          fields.length === 1 &&
          stack.length === 1 &&
          stack[0] === program &&
          swaps === c.successCount,
        "Ambiguous, premature or unattributed receipt.",
      );
      event = decodeExecutionRecord(data);
      requireGate(
        event.kind === c.kind && event.legs.length === swaps,
        "Unexpected execution receipt shape.",
      );
    }
  }
  requireGate(
    finished && stack.length === 0,
    "Missing complete FolioCash trace.",
  );
  return event;
}

// Run against both the unsigned proposal and the exact signed bytes. The gate
// needs an active Partial for the next probe, even though a user Partial may finish.
export function checkSimulation(
  c: GateCase,
  program: string,
  s: SimulationResult,
  m: MandateView,
  p: ExecuteBatchParams,
) {
  requireGate(
    s.unitsConsumed !== null &&
      BigInt(s.unitsConsumed) > 0n &&
      BigInt(s.unitsConsumed) <= 400000n &&
      BigInt(s.contextSlot) <= BigInt(p.validUntilSlot),
    "Invalid compute estimate or expired simulation.",
  );
  requireGate(
    program === m.programAddress &&
      c.kind === p.kind &&
      m.accounting.lifecycle === "active" &&
      m.accounting.sequence === c.sequence &&
      p.expectedSequence === (c.name === "stale" ? "0" : c.sequence) &&
      m.terms.mode ===
        (c.mandate === "completeOnly" ? "complete_only" : "patient"),
    "Simulation does not match the expected mandate or case.",
  );
  const event = checkTrace(c, program, s.err, s.logs);
  if (!event) return; // Rejection already attributed to the expected invocation.
  requireGate(
    event.mandate === m.address &&
      event.sequenceBefore === m.accounting.sequence &&
      event.raisedBefore === m.accounting.raised &&
      event.legs.length <= p.legs.length,
    "Simulation receipt differs from the mandate pre-state.",
  );
  const target = BigInt(m.terms.target);
  let raised = BigInt(m.accounting.raised);
  for (const [i, leg] of event.legs.entries()) {
    const index = leg.sourceIndex,
      signed = p.legs[i];
    requireGate(
      raised < target &&
        signed.sourceIndex === index &&
        signed.amountIn === leg.debit &&
        BigInt(leg.credit) >= BigInt(signed.minOut) &&
        BigInt(leg.credit) >=
          BigInt(minimumReceipt(leg.debit, m.terms.floors[index])) &&
        BigInt(m.accounting.spent[index]) + BigInt(leg.debit) <=
          BigInt(m.terms.caps[index]),
      "Simulated leg violates the signed prefix, floor, stop rule or source cap.",
    );
    raised += BigInt(leg.credit);
  }
  requireGate(
    raised <= target + BigInt(m.terms.surplus) &&
      (c.kind === "complete"
        ? raised >= target
        : raised < target && event.legs.length === p.legs.length),
    "Simulated cash total would invalidate the gate sequence.",
  );
}

export const tokenBalances = z.array(
  z.object({
    accountIndex: U64Schema,
    mint: AddressSchema,
    owner: AddressSchema,
    programId: z.literal(TOKEN_PROGRAM),
    uiTokenAmount: z.object({ amount: U64Schema, decimals: z.literal("6") }),
  }),
);

export function checkExecutionEffects(
  meta: Confirmed["meta"],
  bytes: Uint8Array,
  m: MandateView,
  r: RegistryView,
  p: ExecuteBatchParams,
  payer: string,
) {
  const { message } = decodeTransaction(bytes);
  const keys = message.staticAccountKeys.map((k) => k.toBase58());
  const count =
    keys.length +
    message.addressTableLookups.reduce(
      (n, t) => n + t.writableIndexes.length + t.readonlyIndexes.length,
      0,
    );
  requireGate(
    message.header.numRequiredSignatures === 2 &&
      keys[0] === payer &&
      keys[1] === m.planner &&
      meta.preBalances.length === count &&
      meta.postBalances.length === count &&
      BigInt(meta.fee) > 0n &&
      BigInt(meta.preBalances[0]) - BigInt(meta.postBalances[0]) ===
        BigInt(meta.fee) &&
      equal(meta.preBalances.slice(1), meta.postBalances.slice(1)),
    "Execution must debit only the relayer's exact network fee.",
  );
  // readExecutionReceipt checks every successful balance delta and resolves the
  // three-leg lookup table. All negative probes use only static account keys.
  if (meta.err === null) return;
  requireGate(
    !message.addressTableLookups.length &&
      (meta.loadedAddresses === undefined ||
        equal(meta.loadedAddresses, { writable: [], readonly: [] })),
    "Rollback requires a static account list.",
  );
  const expected = new Map<string, { mint: string; owner: string }>();
  function expectAccount(address: string, mint: string, owner: string) {
    const index = keys.indexOf(address);
    requireGate(
      index >= 0 &&
        !expected.has(String(index)) &&
        BigInt(meta.preBalances[index]) > 0n &&
        BigInt(meta.postBalances[index]) > 0n,
      "Missing, aliased or unfunded rollback account.",
    );
    expected.set(String(index), { mint, owner });
  }
  expectAccount(m.recipientAta, r.settlementMint, m.recipient);
  for (const leg of p.legs) {
    const s = r.sources[leg.sourceIndex];
    expectAccount(deriveAta(m.address, s.mint), s.mint, m.address);
    expectAccount(s.sourceVault, s.mint, r.cpmmAuthority);
    expectAccount(s.settlementVault, r.settlementMint, r.cpmmAuthority);
  }
  function amounts(rows: unknown[]) {
    const balances = new Map<string, string>();
    for (const row of tokenBalances.parse(rows)) {
      const binding = expected.get(row.accountIndex);
      requireGate(
        binding &&
          binding.owner === row.owner &&
          binding.mint === row.mint &&
          !balances.has(row.accountIndex),
        "Invalid or duplicate rollback token balance.",
      );
      balances.set(row.accountIndex, row.uiTokenAmount.amount);
    }
    requireGate(
      balances.size === expected.size,
      "Missing rollback token balance.",
    );
    return balances;
  }
  requireGate(
    equal(amounts(meta.preTokenBalances), amounts(meta.postTokenBalances)),
    "Token balances changed in a failed execution.",
  );
}
