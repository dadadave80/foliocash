import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  PositiveU64Schema,
  MAX_ATTEMPT_FEE_LAMPORTS,
  SYSTEM_PROGRAM,
  type AccountRead,
  SignatureSchema,
  decodeInstruction,
  distinct,
  type RegistryView,
  type ExecuteBatchParams,
} from "@foliocash/contracts";
import {
  buildTransaction,
  buildExecuteBatchInstruction,
  readMandate,
  decodeTransaction,
  verifySignedTransaction,
  type DevnetRpc,
} from "@foliocash/sdk";
import { checkExecutionEffects, checkTrace, resultFor } from "./gate-evidence";
import {
  cases,
  requireGate,
  type GateCase,
  type GateInput,
} from "./gate-input";
import type { GateJournal } from "./gate-journal";

export type PayerOpening = { slot: string; credit: string; retained: string };

export function checkProbeCeilings(input: GateInput) {
  requireGate(
    BigInt(input.maxFeeLamports) <= MAX_ATTEMPT_FEE_LAMPORTS &&
      BigInt(input.budgetLamports) <=
        BigInt(cases.length) * MAX_ATTEMPT_FEE_LAMPORTS,
    "The eight probes cannot consume the independent CLI allocation.",
  );
}

/** Reject unaccounted native activity, including a single missing lamport.
 * Two more fee positions belong to the separate CLI payment and replay. */
export function checkProbeBalance(
  input: GateInput,
  opening: PayerOpening,
  prior: ReturnType<GateJournal["prefix"]>,
  payer: AccountRead | null,
  rent: string,
  fee: string,
  minSlot: string,
) {
  checkProbeCeilings(input);
  const spent = prior.reduce(
    (sum, row) => sum + BigInt(PositiveU64Schema.parse(row.attempt.fee)),
    0n,
  );
  const retained = BigInt(PositiveU64Schema.parse(opening.retained));
  const needed =
    retained +
    2n * MAX_ATTEMPT_FEE_LAMPORTS +
    BigInt(input.budgetLamports) -
    spent;
  const total = BigInt(PositiveU64Schema.parse(opening.credit));
  requireGate(
    prior.every(
      (row, i) =>
        row.name === cases[i]?.name &&
        row.attempt.stage === "verified" &&
        BigInt(row.attempt.fee) <= BigInt(input.maxFeeLamports),
    ) &&
      prior.length < cases.length &&
      payer &&
      payer.address === input.relayer &&
      payer.owner === SYSTEM_PROGRAM &&
      !payer.executable &&
      payer.data.length === 0 &&
      BigInt(payer.contextSlot) >= BigInt(minSlot) &&
      BigInt(payer.contextSlot) >= BigInt(opening.slot) &&
      BigInt(PositiveU64Schema.parse(rent)) === retained &&
      BigInt(payer.lamports) === total - spent &&
      BigInt(payer.lamports) >= needed &&
      BigInt(PositiveU64Schema.parse(fee)) <= BigInt(input.maxFeeLamports) &&
      spent + BigInt(fee) <= BigInt(input.budgetLamports),
    "The dedicated payer balance, rent or fee differs from the approved allocation.",
  );
}

const entry = z.object({
  signature: SignatureSchema,
  slot: PositiveU64Schema,
  confirmationStatus: z.literal("finalized"),
  err: z.unknown(),
});

// After the batch probes a separate CLI journey may pay for a fill and a
// stale-sequence check. A fee for one of these three mandates is never exempt.
type JourneyReader = {
  registry: RegistryView;
  reader: Pick<DevnetRpc, "getAccount">;
};
async function separateJourney(
  rpc: Pick<DevnetRpc, "request">,
  input: GateInput,
  history: z.infer<typeof entry>[],
  context: JourneyReader,
) {
  let first:
    | { mandate: string; blockhash: string; params: ExecuteBatchParams }
    | undefined;
  for (const [i, row] of history.toReversed().entries()) {
    const result = await resultFor(rpc, row.signature);
    requireGate(
      result && result.slot === row.slot,
      "Missing later finalized transaction.",
    );
    const bytes = Buffer.from(result.transaction[0], "base64");
    const { message, signatures } = decodeTransaction(bytes);
    const keys = message.staticAccountKeys.map((k) => k.toBase58());
    const ix = message.compiledInstructions.at(-1);
    const other = ix && keys[ix.accountKeyIndexes[2]];
    requireGate(
      ix &&
        other &&
        message.version === "legacy" &&
        signatures.length === 2 &&
        keys[0] === input.relayer &&
        keys[1] === input.planner &&
        keys[ix.programIdIndex] === input.programAddress &&
        !Object.values(input.mandates).some((m) => keys.includes(m.address)) &&
        BigInt(result.meta.fee) <= BigInt(input.maxFeeLamports) &&
        isDeepStrictEqual(row.err, result.meta.err) &&
        isDeepStrictEqual(
          row.err,
          i === 0 ? null : { InstructionError: ["2", { Custom: "6110" }] },
        ),
      "Unexpected later use of the gate payer.",
    );
    const decoded = decodeInstruction(ix.data);
    requireGate(
      decoded.tag === "execute" &&
        decoded.params.kind === "partial" &&
        decoded.params.legs.length === 1 &&
        decoded.params.expectedSequence === "0" &&
        BigInt(decoded.params.validUntilSlot) >= BigInt(row.slot),
      "Expected the separate CLI Patient prefix.",
    );
    const { params } = decoded;
    const blockhash = message.recentBlockhash;
    if (first)
      requireGate(
        first.mandate === other &&
          first.blockhash !== blockhash &&
          isDeepStrictEqual(
            { ...params, validUntilSlot: first.params.validUntilSlot },
            first.params,
          ),
        "Stale CLI transaction differs from the first fill.",
      );
    const m = await readMandate(context.reader, other, {
      commitment: "finalized",
      minContextSlot: row.slot,
    });
    requireGate(
      m &&
        m.terms.mode === "patient" &&
        m.owner === input.owner &&
        m.planner === input.planner &&
        distinct([input.owner, input.planner, input.relayer, m.recipient]),
      "Expected a different CLI recipient.",
    );
    const expected = buildTransaction({
      feePayer: input.relayer,
      blockhash,
      instructions: [buildExecuteBatchInstruction(context.registry, m, params)],
      computeUnitLimit: 400000,
      priorityFeeMicroLamports: 0n,
    });
    requireGate(
      (await verifySignedTransaction(bytes, expected.message.serialize())) ===
        row.signature,
      "Unexpected separate CLI message.",
    );
    checkTrace(
      cases[i],
      input.programAddress,
      result.meta.err,
      result.meta.logMessages,
    );
    checkExecutionEffects(
      result.meta,
      bytes,
      m,
      context.registry,
      params,
      input.relayer,
    );
    first = { mandate: other, blockhash, params };
  }
}

// A negative probe can consume a fee without moving the mandate sequence.
// Look for any other use of this payer before authorizing the next signature.
export async function checkPayerHistory(
  rpc: Pick<DevnetRpc, "request">,
  input: GateInput,
  prior: ReturnType<GateJournal["prefix"]>,
  next: GateCase | null,
  minContextSlot: string,
  fundingSlot: string,
  context?: JourneyReader,
) {
  requireGate(
    (next === null
      ? prior.length === cases.length
      : cases[prior.length]?.name === next.name) &&
      prior.every(
        (row, i) =>
          row.name === cases[i].name && row.attempt.stage === "verified",
      ),
    "Reconcile the complete finalized prefix before using the gate payer.",
  );
  const expected = [
    { signature: input.fundingSignature, err: null },
    ...prior.map(({ attempt }, i) => {
      const error = cases[i].error;
      return {
        signature: attempt.signature,
        err:
          error === null
            ? null
            : { InstructionError: ["2", { Custom: error }] },
      };
    }),
  ].reverse();
  let finalized: z.infer<typeof entry>[] | undefined;
  const additional = next === null ? 2 : 0;
  for (const commitment of ["finalized", "confirmed"] as const) {
    const history = z
      .array(entry)
      .min(expected.length)
      .max(expected.length + additional)
      .safeParse(
        await rpc.request("getSignaturesForAddress", [
          input.relayer,
          {
            commitment,
            minContextSlot: BigInt(
              commitment === "confirmed"
                ? minContextSlot
                : (prior.at(-1)?.attempt.validity.contextSlot ?? fundingSlot),
            ),
            limit: expected.length + additional + 1,
          },
        ]),
      );
    requireGate(
      history.success &&
        (!finalized || isDeepStrictEqual(finalized, history.data)) &&
        history.data.every(
          (row, i) =>
            i === 0 || BigInt(history.data[i - 1].slot) > BigInt(row.slot),
        ) &&
        history.data.slice(-expected.length).every((row, i) => {
          const previous = prior[prior.length - 1 - i]?.attempt;
          return (
            row.signature === expected[i].signature &&
            isDeepStrictEqual(row.err, expected[i].err) &&
            (!previous
              ? row.slot === fundingSlot
              : previous.post &&
                BigInt(previous.validity.contextSlot) <= BigInt(row.slot) &&
                BigInt(row.slot) <= BigInt(previous.post.slot))
          );
        }),
      "Dedicated payer history differs from the approved funding and journal. Reconcile before signing.",
    );
    finalized = history.data;
  }
  if (finalized && finalized.length > expected.length) {
    requireGate(
      context,
      "Review additional payer transactions against the signed registry.",
    );
    await separateJourney(
      rpc,
      input,
      finalized.slice(0, -expected.length),
      context,
    );
  }
}
