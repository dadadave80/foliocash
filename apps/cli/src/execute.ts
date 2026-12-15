import {
  SignatureSchema,
  MIN_UNATTENDED_RECEIPT,
  U64Schema,
  type CandidatePlan,
  type CreateMandateParams,
  type ExecuteBatchParams,
  type MandateTerms,
  type RegistryView,
} from "@foliocash/contracts";
import { readMandate } from "@foliocash/sdk";
import {
  check,
  chainClock,
  CliError,
  env,
  exactAddress,
  jsonFile,
  loadDeployment,
  loadRegistry,
  type Context,
} from "./common";
import { readTerms } from "./create";
import { finalizedExecution, transact } from "./transaction";

// Keep provider and planner dependencies off owner-only recovery paths.
async function loadPricing(ctx: Context) {
  const { CoinGeckoClient, parseBenchmarks } = await import(
    "@foliocash/planner"
  );
  const { registry, appPlanner } = await loadDeployment(ctx);
  const launch = parseBenchmarks(
    await jsonFile(env("FOLIOCASH_BENCHMARKS_PATH"), "benchmark manifest"),
    registry.sources.map((s) => s.mint),
  );
  const client = CoinGeckoClient.fromEnvironment(process.env);
  return {
    registry,
    appPlanner,
    launch,
    client,
    accessSource: process.env.COINGECKO_ACCESS_SOURCE,
  };
}

// The scheduler threshold applies to the actual selected batch. The full
// plan may clear it even when its first leg on its own would fall short.
export function firstPatientSale(
  terms: MandateTerms,
  chosen: CandidatePlan | null,
  raised = "0",
) {
  const first = chosen?.legs[0];
  if (
    terms.mode !== "patient" ||
    !first ||
    BigInt(first.minOut) < MIN_UNATTENDED_RECEIPT ||
    BigInt(first.minOut) + BigInt(raised) >= BigInt(terms.target)
  )
    return null;
  return first;
}

async function preview(
  ctx: Context,
  pricing: Awaited<ReturnType<typeof loadPricing>>,
  owner: string,
  fixedTerms?: MandateTerms,
) {
  const { loadSnapshot, plan, chooseForExecution, assertFresh } = await import(
    "@foliocash/planner"
  );
  const { registry, client, launch } = pricing;
  const references = await client.observations(launch);
  const market = await loadSnapshot({
    rpc: ctx.rpc,
    registry,
    owner,
    references,
  });
  const terms =
    fixedTerms ?? (await readTerms(ctx, BigInt(market.unixTimestamp)));
  const comparison = plan(market, terms);
  const firstSale = firstPatientSale(terms, chooseForExecution(comparison));
  assertFresh(market);
  return { market, terms, comparison, firstSale };
}

export async function quoteIntent(ctx: Context) {
  const owner = exactAddress(ctx.args.owner, "owner");
  const pricing = await loadPricing(ctx);
  const { market, terms, comparison, firstSale } = await preview(
    ctx,
    pricing,
    owner,
  );
  return {
    network: "devnet",
    stage: "quoted" as const,
    owner,
    terms,
    balances: market.balances,
    references: market.references,
    snapshot: market.snapshot,
    pools: market.pools,
    comparison,
    firstSale,
  };
}

export async function prepareDemoExecution(
  ctx: Context,
  intent: CreateMandateParams,
) {
  const { assertFresh, PlannerError } = await import("@foliocash/planner");
  try {
    const pricing = await loadPricing(ctx);
    const { client, registry, appPlanner } = pricing;
    check(
      intent.planner !== appPlanner && ctx.args["fee-payer"] !== appPlanner,
      "The demo needs an independent planner and fee payer outside the app.",
    );
    const { market, firstSale } = await preview(
      ctx,
      pricing,
      intent.owner,
      intent.terms,
    );
    check(
      firstSale,
      "Demo paused before funding. No qualifying first Patient sale of at least one Test USD below the target. Review the quote.",
    );
    // The demo may need another observation after the funding confirmation.
    client.requireCredit();
    return {
      program: registry.programAddress,
      validateFunding(current: RegistryView) {
        check(
          current.programAddress === registry.programAddress &&
            current.address === registry.address &&
            current.registryHash === registry.registryHash,
          "The deployment changed during the demo. Check the registry before funding.",
        );
        try {
          client.requireCredit();
          assertFresh(market);
          check(
            BigInt(intent.terms.expiresAtUnixSeconds) >
              BigInt(Math.floor(Date.now() / 1000)),
            "Expired terms.",
          );
        } catch {
          throw new CliError(
            "Demo paused before funding. Check for stale accounts, prices, expired terms or expired CoinGecko access.",
          );
        }
      },
      execute: (address: string, minContextSlot: string) =>
        executeWithPricing(ctx, address, true, pricing, minContextSlot),
    };
  } catch (error) {
    if (error instanceof PlannerError)
      throw new CliError(
        "Demo paused before funding. Check the benchmark mapping, CoinGecko access, available accounts and fresh prices.",
      );
    throw error;
  }
}

export async function execute(
  ctx: Context,
  address: string,
  partialPrefix = false,
) {
  return executeWithPricing(
    ctx,
    address,
    partialPrefix,
    await loadPricing(ctx),
  );
}

async function executeWithPricing(
  ctx: Context,
  address: string,
  partialPrefix: boolean,
  {
    registry,
    launch,
    client,
    accessSource,
  }: Awaited<ReturnType<typeof loadPricing>>,
  minContextSlot?: string,
) {
  const {
    isSponsoredAccess,
    loadSnapshot,
    plan,
    chooseForExecution,
    validUntilSlot,
    assertFresh,
  } = await import("@foliocash/planner");
  // Funding can take longer than the price lifetime. The shared client
  // rechecks the provider timestamps and refreshes expired cache entries.
  const references = await client.observations(launch);
  const market = await loadSnapshot({
    rpc: ctx.rpc,
    registry,
    references,
    mandateAddress: address,
    minContextSlot,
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
      firstPatientSale(mandate.terms, chosen, mandate.accounting.raised),
      "The partial demonstration requires a Patient first sale of at least one Test USD below the remaining target.",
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
    () => {
      isSponsoredAccess(accessSource, Date.now());
      assertFresh(market);
    },
  );
}

export async function staleProbe(ctx: Context, signature: string) {
  const { action: old, slot } = await finalizedExecution(
    ctx,
    SignatureSchema.parse(signature),
  );
  const registry = await loadRegistry(ctx);
  const clock = await chainClock(ctx.rpc);
  const mandate = await readMandate(ctx.rpc, old.mandate.address, {
    commitment: "finalized",
    minContextSlot: slot,
  });
  check(
    mandate &&
      mandate.programAddress === registry.programAddress &&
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
