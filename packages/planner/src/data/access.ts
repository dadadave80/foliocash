import { PositiveU64Schema } from "@foliocash/contracts";
import { z } from "zod";
import { PlannerError } from "./provenance";

const source = "long-tail-2026";
const attestation = "operator-confirmed-long-tail-2026";
// The sponsor gives a final calendar date, without a time zone. Recheck
// access at the start of that day UTC before making further requests.
export const SPONSOR_REVIEW_AT = Date.parse("2026-12-31T00:00:00Z");

export function isSponsoredAccess(value: string | undefined, at: number) {
  if (!value) return false;
  if (value !== source || !Number.isSafeInteger(at) || at >= SPONSOR_REVIEW_AT)
    throw new PlannerError(
      "PROVIDER_CREDENTIALS",
      "Confirm current CoinGecko access and the server's COINGECKO_ACCESS_SOURCE setting.",
    );
  return true;
}

const analyst = z.string().regex(/^analyst$/i);
const fields = {
  rate_limit_request_per_minute: PositiveU64Schema,
  monthly_call_credit: PositiveU64Schema,
  current_remaining_monthly_calls: PositiveU64Schema,
};
const direct = z.strictObject({ plan: analyst, ...fields });
const sponsored = z.strictObject({
  plan: z.union([z.literal("Other"), analyst]),
  accessSource: z.literal(attestation),
  rate_limit_request_per_minute: z.literal("500"),
  monthly_call_credit: z.literal("500000"),
  current_remaining_monthly_calls: PositiveU64Schema,
});
export const AnalystQuotaSchema = z
  .union([direct, sponsored])
  .refine(
    ({ current_remaining_monthly_calls: left, monthly_call_credit: total }) =>
      left.length < total.length ||
      (left.length === total.length && left <= total),
  );
export type AnalystQuota = z.infer<typeof AnalystQuotaSchema>;

const response = z.object({ plan: z.string(), ...fields });
export function analystQuota(
  raw: unknown,
  accessSource: string | undefined,
  now: number,
): AnalystQuota {
  const sponsored = isSponsoredAccess(accessSource, now);
  // Only the operator can attest how the key was issued. Strip provider
  // extras before adding the attestation. Preserve the literal plan label.
  const parsed = response.safeParse(raw);
  if (parsed.success) {
    const checked = AnalystQuotaSchema.safeParse(
      sponsored ? { ...parsed.data, accessSource: attestation } : parsed.data,
    );
    if (checked.success) return checked.data;
  }
  throw new PlannerError(
    "PROVIDER_CREDENTIALS",
    "Verify Analyst access, confirmed sponsorship if applicable, and remaining CoinGecko credits.",
  );
}

export function checkQuotaPeriod(row: AnalystQuota, at: number) {
  if ("accessSource" in row) isSponsoredAccess(source, at);
}
