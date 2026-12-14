import { z } from "zod";
import {
  WALLET_HEADER,
  SOURCE_INDICES,
  ApiErrorSchema,
  AddressSchema,
  PortfolioSchema,
  HealthSchema,
  PlanRequestSchema,
  MandateTermsSchema,
  PlanResponseSchema,
  BuildRequestSchema,
  BuildResponseSchema,
  AttemptsResponseSchema,
  GrantStatusSchema,
  MandateStatusSchema,
  DevnetConfigSchema,
  ResearchPanelSchema,
  type MandateTerms,
  type CreateMandateParams,
  type SourceIndex,
  type DevnetConfig,
  type PlanResponse,
  type StoredReferenceObservation,
} from "@foliocash/contracts";
import { verifyMandate, verifyRegistry } from "@foliocash/sdk";
import { OwnerIssue, ensure } from "./draft";
import { assets, positiveDifference } from "./format";
import { checkSelected, type Account } from "./session";

async function request<T>(
  path: string,
  schema: z.ZodType<T>,
  account?: Account,
  body?: unknown,
) {
  const headers = new Headers({ Accept: "application/json" });
  if (account) {
    checkSelected(account);
    const token = await account.token();
    checkSelected(account);
    ensure(token, "Your session expired. Sign in again.");
    headers.set("Authorization", "Bearer " + token);
    headers.set(WALLET_HEADER, account.address);
  }
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const res = await fetch("/api/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers,
    cache: "no-store",
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
    redirect: "error",
    credentials: "same-origin",
  });
  const data: unknown = await res.json();
  if (account) checkSelected(account);
  if (!res.ok) {
    const parsed = ApiErrorSchema.safeParse(data);
    throw new OwnerIssue(
      parsed.success
        ? parsed.data.message
        : "The service is unavailable. Try again shortly.",
    );
  }
  const parsed = schema.safeParse(data);
  ensure(
    parsed.success,
    "The service returned an incomplete response. Please refresh.",
  );
  return parsed.data;
}
export function sameDeployment(first: DevnetConfig, next: DevnetConfig) {
  return (
    first.planner === next.planner &&
    first.registry.programAddress === next.registry.programAddress &&
    first.registry.registryHash === next.registry.registryHash &&
    first.registry.address === next.registry.address &&
    first.registry.clientMetadata?.lookupTableAddress ===
      next.registry.clientMetadata?.lookupTableAddress
  );
}
export function assertSameDeployment(first: DevnetConfig, next: DevnetConfig) {
  ensure(
    sameDeployment(first, next),
    "The launch configuration has changed. Reopen your draft.",
  );
}
export function assertSeries(
  config: DevnetConfig,
  rows: StoredReferenceObservation[],
) {
  ensure(
    rows.length === 3 &&
      rows.every(
        (row, i) =>
          row.sourceMint === config.registry.sources[i].mint &&
          row.referenceMint === assets[i].referenceMint &&
          row.endpoint ===
            "https://pro-api.coingecko.com/api/v3/simple/token_price/solana" &&
          row.mappingVersion === rows[0].mappingVersion,
      ),
    "References do not match this launch. Refresh prices before comparing.",
  );
}
export function assertPlan(
  config: DevnetConfig,
  owner: string,
  terms: MandateTerms,
  plan: PlanResponse,
) {
  ensure(
    plan.owner === owner &&
      JSON.stringify(MandateTermsSchema.parse(plan.terms)) ===
        JSON.stringify(MandateTermsSchema.parse(terms)),
    "The quote belongs to a different wallet or different sale limits.",
  );
  const snapshot = plan.result.snapshot;
  if (snapshot) {
    ensure(
      snapshot.registryHash === config.registry.registryHash &&
        snapshot.referenceObservationIds.length === 3 &&
        snapshot.referenceObservationIds.every(
          (id, i) => id === plan.references[i].id,
        ),
      "Quote and reference observations are inconsistent. Please refresh.",
    );
  }
  assertSeries(config, plan.references);
  const feasible = plan.result.candidates.filter(
    (c) => c.feasibility === "feasible",
  );
  ensure(
    new Set(plan.details.map((d) => d.id)).size === plan.details.length &&
      plan.details.every((q, i) => {
        const c = feasible[i];
        if (
          !c ||
          c.id !== q.id ||
          q.requiredCash !== c.requiredCash ||
          q.requiredCash !== plan.details[0].requiredCash ||
          BigInt(q.quotedNet) > BigInt(terms.target) + BigInt(terms.surplus) ||
          q.remainingCash !== positiveDifference(terms.target, q.quotedNet) ||
          q.finalSurplus !== positiveDifference(q.quotedNet, terms.target) ||
          q.fees.length !== c.legs.length ||
          q.fees.reduce((sum, f) => sum + BigInt(f.netOut), 0n) !==
            BigInt(q.quotedNet)
        )
          return false;
        if (
          c.kind === "complete"
            ? c.requiredCash !== terms.target
            : terms.mode !== "patient" ||
              BigInt(c.requiredCash) >= BigInt(terms.target)
        )
          return false;
        return SOURCE_INDICES.every((j) => {
          const leg = c.legs.find((l) => l.sourceIndex === j);
          const quoted = q.fees.find((f) => f.sourceIndex === j);
          if (!leg) return !quoted && q.remainingCaps[j] === terms.caps[j];
          const floor = terms.floors[j];
          return (
            !!quoted &&
            leg.amountIn === quoted.amountIn &&
            leg.minOut === quoted.netOut &&
            BigInt(leg.amountIn) + BigInt(q.remainingCaps[j]) ===
              BigInt(terms.caps[j]) &&
            BigInt(leg.minOut) * BigInt(floor.den) >=
              BigInt(leg.amountIn) * BigInt(floor.num)
          );
        });
      }),
    "The comparison includes inconsistent goals, charges or sale limits. Refresh and compare again.",
  );
}
export const proofInProgress = "Verification in progress.";
export const verifiedCore =
  "Lean-checked properties of the translated Rust accounting core.";
const VerificationSchema = z
  .strictObject({
    label: z.enum([proofInProgress, verifiedCore]),
    checkedAt: z.iso.datetime({ offset: true }).nullable(),
    sourceCommit: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable(),
    theoremCount: z.int().nonnegative(),
    upgradeAuthority: AddressSchema.nullable(),
  })
  .refine(
    (v) =>
      v.label === proofInProgress ||
      (!!v.checkedAt && !!v.sourceCommit && v.theoremCount > 0),
  );
export const api = {
  verification: () => request("verification", VerificationSchema),
  health: () => request("status", HealthSchema),
  config: async () => {
    const config = await request("config", DevnetConfigSchema);
    verifyRegistry(config.registry);
    return config;
  },
  portfolio: async (account: Account) => {
    const p = await request("portfolio", PortfolioSchema, account);
    ensure(
      p.owner === account.address,
      "These holdings belong to another wallet. Refresh after switching accounts.",
    );
    verifyRegistry(p.config.registry);
    p.mandates.forEach((m) => verifyMandate(m, p.config.registry));
    if (p.references) assertSeries(p.config, p.references);
    return p;
  },
  grant: async (account: Account, config: DevnetConfig, id?: string) => {
    const result = await request(
      "grants/" + (id ? encodeURIComponent(id) : "starter"),
      GrantStatusSchema,
      account,
      id ? undefined : {},
    );
    ensure(
      result.owner === account.address &&
        result.registryHash === config.registry.registryHash &&
        (!id || id === result.idempotencyKey),
      "This claim could not be matched to your wallet. Refresh the claim before trying again.",
    );
    return result;
  },
  plans: async (
    account: Account,
    config: DevnetConfig,
    terms: MandateTerms,
  ) => {
    const r = await request(
      "plans",
      PlanResponseSchema,
      account,
      PlanRequestSchema.parse({ terms }),
    );
    assertPlan(config, account.address, terms, r);
    return r;
  },
  build: async (account: Account, params: CreateMandateParams) => {
    ensure(
      params.owner === account.address,
      "Use your selected owner wallet to fund this mandate.",
    );
    return request(
      "mandates/build",
      BuildResponseSchema,
      account,
      BuildRequestSchema.parse({ params }),
    );
  },
  status: async (account: Account, address: string) => {
    const r = await request(
      "mandates/" + encodeURIComponent(address),
      MandateStatusSchema,
      account,
    );
    ensure(
      r.mandate.owner === account.address && r.mandate.address === address,
      "The mandate belongs to another wallet.",
    );
    return r;
  },
  attempts: async (account: Account, address: string) => {
    const r = await request(
      "mandates/" + encodeURIComponent(address) + "/attempts",
      AttemptsResponseSchema,
      account,
    );
    ensure(
      r.mandate === address,
      "The attempt history is for a different mandate.",
    );
    return r;
  },
  research: (account: Account, sourceIndex: SourceIndex) =>
    request("research/" + sourceIndex, ResearchPanelSchema, account),
};
