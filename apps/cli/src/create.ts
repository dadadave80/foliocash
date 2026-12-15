import { randomBytes } from "node:crypto";
import {
  CreateMandateParamsSchema,
  MandateTermsSchema,
  U64Schema,
  type CreateMandateParams,
  type RegistryView,
} from "@foliocash/contracts";
import { sdk } from "@foliocash/sdk";
import {
  chainClock,
  check,
  exactAddress,
  jsonFile,
  loadRegistry,
  type Context,
} from "./common";
import { transact } from "./transaction";

export async function readTerms(ctx: Context, unix: bigint) {
  const raw = await jsonFile(ctx.args.terms, "--terms");
  check(
    raw &&
      typeof raw === "object" &&
      "durationSeconds" in raw &&
      !("expiresAtUnixSeconds" in raw),
    "Use a durationSeconds string in the unsigned terms template.",
  );
  const { durationSeconds, ...terms } = raw;
  const duration = BigInt(U64Schema.parse(durationSeconds));
  check(duration > 0n, "Choose a positive duration.");
  return MandateTermsSchema.parse({
    ...terms,
    expiresAtUnixSeconds: String(unix + duration),
  });
}

/** Resolve relative duration once, then review and sign the identical absolute terms. */
export async function prepare(ctx: Context): Promise<CreateMandateParams> {
  const owner = exactAddress(ctx.args.owner, "owner");
  const { unix } = await chainClock(ctx.rpc);
  return CreateMandateParamsSchema.parse({
    owner,
    planner: exactAddress(ctx.args.planner, "planner"),
    recipient: ctx.args.recipient ?? owner,
    nonceHex: randomBytes(16).toString("hex"),
    terms: await readTerms(ctx, unix),
  });
}

export async function readIntent(ctx: Context) {
  return CreateMandateParamsSchema.parse(
    await jsonFile(ctx.args.intent, "--intent"),
  );
}
export async function create(
  ctx: Context,
  intent: CreateMandateParams,
  validateFunding?: (registry: RegistryView) => void,
) {
  const registry = await loadRegistry(ctx);
  const { slot, unix } = await chainClock(ctx.rpc);
  check(
    BigInt(intent.terms.expiresAtUnixSeconds) > unix,
    "The reviewed expiry has passed.",
  );
  const address = sdk.deriveMandateAddress(
    registry.programAddress,
    intent.owner,
    intent.nonceHex,
  );
  const prior = await ctx.rpc.getAccount(address, {
    commitment: "confirmed",
    minContextSlot: slot,
  });
  check(
    !prior ||
      (prior.data.length === 0 &&
        !prior.executable &&
        prior.owner === "11111111111111111111111111111111"),
    "This mandate already exists. Inspect status or reconcile the original transaction.",
  );
  return transact(
    ctx,
    {
      kind: "create",
      registry,
      intent,
      ...(validateFunding ? { demo: true as const } : {}),
    },
    slot,
    validateFunding ? () => validateFunding(registry) : undefined,
  );
}
