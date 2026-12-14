import { check, mandateAt, type Context } from "./common";
import { transact } from "./transaction";

export async function cancel(ctx: Context, address: string) {
  const mandate = await mandateAt(ctx, address);
  check(
    mandate.accounting.lifecycle === "active",
    "Only an active mandate can be cancelled.",
  );
  return transact(ctx, { kind: "cancel", mandate }, "0");
}
