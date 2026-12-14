import { DecimalSchema } from "@foliocash/contracts";
import { PlannerError } from "./provenance";

export type Ratio = { num: bigint; den: bigint };

function invalid(): never {
  throw new PlannerError(
    "REFERENCE_INVALID",
    "CoinGecko returned an unsupported decimal.",
  );
}

/** Convert the provider's original JSON number token before any IEEE-754 parsing. */
export function plainDecimal(token: string): string {
  if (typeof token !== "string" || token.length > 256) invalid();
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[Ee]([+-]?\d{1,3}))?$/.exec(
    token,
  );
  if (!match) invalid();
  let integer = match[1],
    frac = match[2] ?? "";
  let exp = BigInt(match[3] ?? "0");
  if (exp > 128n || exp < -128n) invalid();
  while (exp > 0n) {
    integer += frac[0] ?? "0";
    frac = frac.slice(1);
    exp--;
  }
  while (exp < 0n) {
    frac = (integer.slice(-1) || "0") + frac;
    integer = integer.slice(0, -1);
    exp++;
  }
  integer = integer.replace(/^0+(?=\d)/, "") || "0";
  return integer + (frac ? "." + frac : "");
}

export function gcd(a: bigint, b: bigint): bigint {
  if (a < 0n) a = -a;
  while (b !== 0n) {
    const r = a % b;
    a = b;
    b = r;
  }
  return a;
}
export function reduce(num: bigint, den: bigint): Ratio {
  if (den <= 0n) invalid();
  const common = gcd(num, den);
  return { num: num / common, den: den / common };
}

export function parseDecimal(value: string): Ratio {
  if (!DecimalSchema.safeParse(value).success) invalid();
  const [integer, frac = ""] = value.split(".");
  return reduce(BigInt(integer + frac), 10n ** BigInt(frac.length));
}

/** Nonterminating ratios are only truncated for display. Sorting uses integers. */
export function displayDecimal({ num, den }: Ratio): string {
  if (den <= 0n) invalid();
  ({ num, den } = reduce(num, den));
  const n = num < 0n ? -num : num,
    sign = num < 0n ? "-" : "";
  const whole = String(n / den);
  let rem = n % den,
    frac = "";
  // Emit terminating decimals exactly. A repeated decimal has no finite string,
  // so preserve 36 significant fractional digits alongside the exact score.
  let nonDecimalFactor = den;
  for (const factor of [2n, 5n])
    while (nonDecimalFactor % factor === 0n) nonDecimalFactor /= factor;
  const terminating = nonDecimalFactor === 1n;
  let significant = 0;
  while (rem !== 0n && (terminating || significant < 36) && frac.length < 512) {
    rem *= 10n;
    const digit = rem / den;
    frac += String(digit);
    rem %= den;
    if (significant || digit !== 0n) significant++;
  }
  frac = frac.replace(/0+$/, "");
  const result = sign + whole + (frac ? "." + frac : "");
  if (
    result.length > 512 ||
    (terminating && rem !== 0n) ||
    (num !== 0n && whole === "0" && !frac)
  )
    throw new PlannerError(
      "DECIMAL_RANGE",
      "Benchmark is outside the supported display range.",
    );
  return result;
}
