import { SOURCE_INDICES } from "@foliocash/contracts";
import {
  check,
  chainClock,
  mandateAt,
  registryFor,
  vaultBalance,
  type Context,
} from "./common";
import { transact, type Result } from "./transaction";

export async function recover(
  ctx: Context,
  address: string,
  source: string,
  minContextSlot?: string,
) {
  check(
    ["0", "1", "2", "all"].includes(source),
    "Choose --source 0, 1, 2 or all.",
  );
  const clock = await chainClock(ctx.rpc, minContextSlot);
  const mandate = await mandateAt(ctx, address, clock.slot);
  check(
    mandate.accounting.lifecycle !== "active" ||
      clock.unix >= BigInt(mandate.terms.expiresAtUnixSeconds),
    "Cancel first or wait for completion or expiry.",
  );
  const registry = await registryFor(ctx, mandate);
  const results: Result[] = [];
  for (const sourceIndex of SOURCE_INDICES) {
    if (source !== "all" && source !== String(sourceIndex)) continue;
    const amount = await vaultBalance(
      ctx.rpc,
      registry,
      mandate,
      sourceIndex,
      clock.slot,
    );
    if (amount === null || (amount === "0" && !ctx.args["close-empty"])) {
      results.push({
        action: "recover",
        mandate: address,
        stage: "skipped",
        details: {
          sourceIndex,
          reason:
            amount === null ? "No initialized vault" : "Empty vault retained",
        },
      });
      continue;
    }
    const result = await transact(
      ctx,
      {
        kind: "recover",
        registry,
        mandate,
        sourceIndex,
        closeEmpty: ctx.args["close-empty"] ?? false,
      },
      clock.slot,
    );
    results.push(result);
    if (
      ctx.args.apply &&
      result.stage !== "confirmed" &&
      result.stage !== "finalized"
    )
      break;
  }
  return results;
}
