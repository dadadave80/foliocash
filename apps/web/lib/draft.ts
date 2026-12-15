import { z } from "zod";
import {
  FloorRatioSchema,
  MandateTermsSchema,
  PolicyModeSchema,
  U64_MAX,
  U64Schema,
  triple,
  type FloorRatio,
  type MandateTerms,
  type Portfolio,
  type Triple,
  type StoredReferenceObservation,
} from "@foliocash/contracts";
import { formatUnits, parseUnits } from "@foliocash/sdk";
import { three, assets } from "./format";

export const currentDraft = (address?: string) =>
  "foliocash.current." + (address || "visitor");
export const savedDraft = (address?: string) =>
  address ? "foliocash.draft." + address : "foliocash.draft";

export const durations = [
  ["900", "15 minutes"],
  ["1800", "30 minutes"],
  ["3600", "1 hour"],
  ["7200", "2 hours"],
  ["21600", "6 hours"],
  ["43200", "12 hours"],
  ["86400", "1 day"],
  ["259200", "3 days"],
  ["604800", "7 days"],
] as const;
export const DraftSchema = z.strictObject({
  target: z.string().max(28),
  surplus: z.string().max(28),
  autoSurplus: z.boolean(),
  duration: z.string().refine((d) => durations.some(([s]) => s === d)),
  mode: PolicyModeSchema,
});
export type Draft = z.infer<typeof DraftSchema>;
export const defaults: Draft = {
  target: "750",
  surplus: "7.5",
  autoSurplus: true,
  duration: "3600",
  mode: "patient",
};
const LimitSchema = z.strictObject({
  cap: z.string().max(28),
  floor: z.string().max(41),
  protected: z.boolean(),
});
export const LimitsSchema = triple(LimitSchema);
export type Limit = z.infer<typeof LimitSchema>;
export type Limits = Triple<Limit>;
export class OwnerIssue extends Error {}
export function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new OwnerIssue(message);
}
export function message(error: unknown, fallback: string) {
  return error instanceof OwnerIssue ? error.message : fallback;
}
export function unitsInput(human: string, label: string) {
  try {
    return parseUnits(human);
  } catch {
    throw new OwnerIssue(
      label + " must be a plain amount with up to six decimals.",
    );
  }
}
// The suggestion uses the greatest whole minor-unit allowance at or below 1%.
export function withTarget(current: Draft, target: string) {
  if (!current.autoSurplus) return { ...current, target };
  let surplus = "";
  try {
    surplus = formatUnits(String(BigInt(parseUnits(target)) / 100n));
  } catch {
    /* retain the user's draft while typing */
  }
  return { ...current, target, surplus };
}
export function readCash(draft: Draft) {
  const target = unitsInput(draft.target, "Cash target");
  ensure(target !== "0", "Enter a cash target greater than zero.");
  const surplus = unitsInput(draft.surplus, "Maximum surplus");
  const maximum = BigInt(target) + BigInt(surplus);
  ensure(
    maximum <= U64_MAX,
    "Target and surplus together exceed the supported limit.",
  );
  ensure(
    DraftSchema.safeParse(draft).success,
    "Check the execution mode and deadline.",
  );
  return { target, surplus, maximum: String(maximum) };
}

function reduced(num: bigint, den: bigint) {
  let a = num,
    b = den;
  while (b) {
    [a, b] = [b, a % b];
  }
  return { num: String(num / a), den: String(den / a) };
}
export function floorInput(text: string, name = "Minimum rate"): FloorRatio {
  let pair: unknown;
  const fraction = /^([1-9]\d{0,19})\/([1-9]\d{0,19})$/.exec(text);
  if (fraction) pair = { num: fraction[1], den: fraction[2] };
  else if (/^(0|[1-9]\d{0,19})(\.\d{1,20})?$/.test(text)) {
    const [whole, digits = ""] = text.split(".");
    pair = reduced(BigInt(whole + digits), 10n ** BigInt(digits.length));
  }
  const parsed = FloorRatioSchema.safeParse(pair);
  ensure(
    parsed.success && parsed.data.num !== "0",
    name + " needs a positive decimal or an exact fraction such as 9/10.",
  );
  return parsed.data;
}
export function floorText(ratio: FloorRatio) {
  const n = BigInt(ratio.num),
    d = BigInt(ratio.den);
  if (n % d === 0n) return String(n / d);
  let rem = n % d,
    decimal = "";
  while (rem && decimal.length < 12) {
    rem *= 10n;
    decimal += String(rem / d);
    rem %= d;
  }
  return rem ? ratio.num + "/" + ratio.den : String(n / d) + "." + decimal;
}
export function initialLimits(portfolio: Portfolio): Limits {
  return three((i) => ({
    protected: portfolio.balances[i] === "0",
    cap: formatUnits(portfolio.balances[i]),
    floor: portfolio.suggestedFloors
      ? floorText(portfolio.suggestedFloors[i])
      : "",
  }));
}
export function freshReferences(
  observations: StoredReferenceObservation[] | null,
  now = Date.now(),
) {
  return (
    !!observations &&
    observations.length === 3 &&
    observations.every((ref) => {
      const age = now - ref.providerUpdatedAt * 1000;
      return (
        ref.providerUpdatedAt > 0 &&
        ref.providerUpdatedAt * 1000 <= ref.fetchedAt &&
        ref.fetchedAt <= now &&
        age <= 120_000
      );
    })
  );
}
export function freshSnapshot(
  snapshot: { fetchedAt: number } | null,
  now = Date.now(),
) {
  return (
    !!snapshot && snapshot.fetchedAt <= now && now - snapshot.fetchedAt <= 5_000
  );
}
export function saleCaps(limits: Limits, p: Portfolio) {
  const caps = three((i) => {
    if (limits[i].protected) return "0";
    const value = unitsInput(limits[i].cap, assets[i].short + " maximum sale");
    ensure(
      BigInt(value) <= BigInt(p.balances[i]),
      assets[i].short + " exceeds your available wallet balance.",
    );
    ensure(
      value !== "0",
      "Set a positive cap for " + assets[i].short + " or protect it.",
    );
    return value;
  });
  ensure(
    caps.some((c) => c !== "0"),
    "Allow a sale from at least one holding.",
  );
  return caps;
}
export function mandateTerms(
  draft: Draft,
  limits: Limits,
  p: Portfolio,
  now = Date.now(),
): MandateTerms {
  const { target, surplus } = readCash(draft);
  ensure(
    p.health.ready,
    "New mandates are paused. Check service status before continuing.",
  );
  ensure(
    freshReferences(p.references, now),
    "Refresh prices to get current reference values.",
  );
  const caps = saleCaps(limits, p);
  const floors = three((i) =>
    limits[i].protected
      ? { num: "0", den: "1" }
      : floorInput(limits[i].floor, assets[i].short + " minimum rate"),
  );
  const expiresAtUnixSeconds = String(
    BigInt(p.unixTimestamp) + BigInt(draft.duration),
  );
  const result = MandateTermsSchema.safeParse({
    target,
    surplus,
    mode: draft.mode,
    caps,
    floors,
    expiresAtUnixSeconds,
  });
  ensure(result.success, "Check all limits and the deadline.");
  return result.data;
}
export function operationNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes)
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
}
export function readUnsigned(value: unknown) {
  return BigInt(U64Schema.parse(value));
}
