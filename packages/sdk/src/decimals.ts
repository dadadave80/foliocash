import {
  FloorRatioSchema,
  U64_MAX,
  U64Schema,
  type FloorRatio,
} from "@foliocash/contracts";
import { invariant } from "./errors";

function checkDecimals(decimals: number) {
  invariant(
    Number.isInteger(decimals) && decimals >= 0 && decimals <= 255,
    "INVALID_AMOUNT",
    "Invalid mint precision",
  );
}

/** Never round an approval or convert a balance through floating point. */
export function parseUnits(human: string, decimals = 6): string {
  checkDecimals(decimals);
  invariant(
    typeof human === "string" &&
      human.length <= 21 + decimals &&
      /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(human),
    "INVALID_AMOUNT",
    "Expected a nonnegative plain decimal",
  );
  const [whole, fraction = ""] = human.split(".");
  invariant(
    fraction.length <= decimals,
    "INVALID_AMOUNT",
    "Excess decimal places",
  );
  const value = BigInt(whole + fraction.padEnd(decimals, "0"));
  invariant(value <= U64_MAX, "INVALID_AMOUNT", "Amount exceeds u64");
  return value.toString();
}

export function formatUnits(minor: string, decimals = 6): string {
  checkDecimals(decimals);
  const digits = U64Schema.parse(minor).padStart(decimals + 1, "0");
  if (decimals === 0) return digits;
  const whole = digits.slice(0, -decimals),
    fraction = digits.slice(-decimals).replace(/0+$/, "");
  return fraction ? whole + "." + fraction : whole;
}

export function minimumReceipt(amountIn: string, floor: FloorRatio): string {
  const amount = BigInt(U64Schema.parse(amountIn));
  const { num, den } = FloorRatioSchema.parse(floor);
  const product = amount * BigInt(num),
    denominator = BigInt(den);
  const result =
    product / denominator + (product % denominator === 0n ? 0n : 1n);
  invariant(result <= U64_MAX, "INVALID_AMOUNT", "Minimum receipt exceeds u64");
  return result.toString();
}
