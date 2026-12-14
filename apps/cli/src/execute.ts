import {
  SignatureSchema,
  U64Schema,
  type ExecuteBatchParams,
} from "@foliocash/contracts";
import {
  check,
  chainClock,
  env,
  jsonFile,
  loadRegistry,
  mandateAt,
  type Context,
} from "./common";
import { transact } from "./transaction";

export async function execute(
  ctx: Context,
  address: string,
  partialPrefix = false,
) {
  // Only this command depends on a market-data provider or a pool.
  const {
    CoinGeckoClient,
    parseBenchmarks,
    loadSnapshot,
    plan,
    chooseForExecution,
    validUntilSlot,
    assertFresh,
  } = await import("@foliocash/planner");
  const registry = await loadRegistry(ctx);
  const launch = parseBenchmarks(
    await jsonFile(env("FOLIOCASH_BENCHMARKS_PATH"), "benchmark manifest"),
    registry.sources.map((s) => s.mint),
  );
  const references = await new CoinGeckoClient(
    env("COINGECKO_PRO_API_KEY"),
  ).observations(launch);
  const market = await loadSnapshot({
    rpc: ctx.rpc,
    registry,
    references,
    mandateAddress: address,
  });
  const mandate = market.mandate;
  check(mandate, "Mandate unavailable in the verified snapshot.");
  const result = plan(market);
  const chosen = chooseForExecution(result);
  check(
    chosen,
    "No qualifying unattended trade in this bounded search. " +
      result.reasons.join(" "),
  );
  if (partialPrefix)
    check(
      mandate.terms.mode === "patient" &&
        BigInt(chosen.legs[0].minOut) + BigInt(mandate.accounting.raised) <
          BigInt(mandate.terms.target),
      "The partial demonstration requires a Patient mandate and a first leg below the target.",
    );
  const params: ExecuteBatchParams = {
    expectedSequence: mandate.accounting.sequence,
    validUntilSlot: validUntilSlot(market),
    kind: partialPrefix ? "partial" : chosen.kind,
    legs: partialPrefix ? chosen.legs.slice(0, 1) : chosen.legs,
  };
  return transact(
    ctx,
    {
      kind: "execute",
      registry,
      mandate,
      params,
      snapshot: market.snapshot,
      references,
    },
    market.snapshot.contextSlot,
    () => assertFresh(market),
  );
}

export async function staleProbe(ctx: Context, signature: string) {
  check(ctx.journal, "Open the independent CLI journal.");
  const previous = ctx.journal.get(SignatureSchema.parse(signature));
  check(
    previous.action.kind === "execute" &&
      (previous.stage === "confirmed" || previous.stage === "finalized"),
    "Supply the signature of a confirmed CLI execution.",
  );
  const old = previous.action;
  const registry = await loadRegistry(ctx);
  const clock = await chainClock(ctx.rpc);
  const mandate = await mandateAt(ctx, old.mandate.address, clock.slot);
  check(
    mandate.accounting.lifecycle === "active" &&
      BigInt(mandate.terms.expiresAtUnixSeconds) > clock.unix &&
      BigInt(mandate.accounting.sequence) > BigInt(old.params.expectedSequence),
    "A replay probe requires an active, unexpired mandate at a later sequence.",
  );
  check(
    old.params.legs.length <= 2,
    "Use a one- or two-leg Patient attempt for the legacy replay probe.",
  );
  const params = {
    ...old.params,
    validUntilSlot: U64Schema.parse(String(BigInt(clock.slot) + 75n)),
  };
  return transact(
    ctx,
    { kind: "stale-probe", registry, mandate, params },
    clock.slot,
  );
}
