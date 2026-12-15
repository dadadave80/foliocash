/** The signed supply transactions precede the single prefund. Any additional
 * entry, even a fee-only rejection, rules out an unused-journal transfer. */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  PositiveU64Schema,
  SignatureSchema,
  distinct,
} from "@foliocash/contracts";
import type { DevnetRpc } from "@foliocash/sdk";
import type { Launch } from "../../apps/worker/src/launch";
import { treasuryCoverage } from "../bootstrap/funding";
import { costsSchema } from "../bootstrap/audit";

const ref = z.object({ signature: SignatureSchema, slot: PositiveU64Schema });
const landed = ref.extend({
  confirmationStatus: z.literal("finalized"),
  err: z.null(),
});
const receipt = ref.extend({
  name: z.string().min(1),
  state: z.literal("finalized"),
});
type Opening = Awaited<ReturnType<typeof treasuryCoverage>>;

export async function verifyOpeningHistory(
  rpc: Pick<DevnetRpc, "request">,
  launch: Pick<Launch, "budget" | "report">,
  funds: Opening,
) {
  const { budget: b, report } = launch;
  const rent = BigInt(costsSchema.parse(report.costs).walletRent);
  const slot = PositiveU64Schema.parse(funds.contextSlot);
  if (
    !funds.fullyFunded ||
    funds.grantTreasury !== b.grantTreasury ||
    funds.relayer !== b.relayer ||
    funds.minimumRetainedPerWallet !== String(rent) ||
    funds.nativeLamports !== String(BigInt(b.grantBudgetLamports) + rent) ||
    funds.relayerLamports !== String(BigInt(b.relayerBudgetLamports) + rent) ||
    !isDeepStrictEqual(funds.sourceBalances, b.sourceBudgets) ||
    funds.remainingClaimCapacityByBalance !== b.claimLimit
  )
    throw Error("OPENING_BALANCE_MISMATCH");
  const signed = z.array(receipt).nonempty().parse(report.transactions);
  if (
    !distinct(signed.map((x) => x.name)) ||
    !distinct(signed.map((x) => x.signature)) ||
    signed.some((x) => BigInt(x.slot) > BigInt(slot))
  )
    throw Error("INVALID_LAUNCH_HISTORY");
  const expected = (names: string[]) =>
    names.map((name) => {
      const found = signed.find((r) => r.name === name);
      if (!found) throw Error("MISSING_LAUNCH_TRANSACTION");
      return ref.parse(found);
    });
  for (const [wallet, names] of [
    [b.grantTreasury, ["prefund", "supply-2", "supply-1", "supply-0"]],
    [b.relayer, ["prefund"]],
  ] as const) {
    const entries = expected([...names]);
    if (
      entries.some(
        (x, i) => i > 0 && BigInt(x.slot) >= BigInt(entries[i - 1].slot),
      )
    )
      throw Error("INVALID_OPENING_ORDER");
    for (const commitment of ["finalized", "confirmed"] as const) {
      const actual = z
        .array(landed)
        .length(entries.length)
        .parse(
          await rpc.request("getSignaturesForAddress", [
            wallet,
            {
              commitment,
              minContextSlot: BigInt(slot),
              limit: entries.length + 1,
            },
          ]),
        );
      if (
        !isDeepStrictEqual(
          actual.map((x) => ref.parse(x)),
          entries,
        )
      )
        throw Error("UNRECOGNIZED_PAYER_ACTIVITY");
    }
  }
  return {
    contextSlot: slot,
    claims: b.claimLimit,
    attemptBudgetLamports: b.relayerBudgetLamports,
  };
}

export async function checkOpening(rpc: DevnetRpc, launch: Launch) {
  const funds = await treasuryCoverage(rpc, launch.config, launch.budget);
  return verifyOpeningHistory(rpc, launch, funds);
}
