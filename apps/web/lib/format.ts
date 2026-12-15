import {
  type FloorRatio,
  type SourceIndex,
  type Triple,
  SOURCE_INDICES,
} from "@foliocash/contracts";
import { formatUnits } from "@foliocash/sdk";

export const assets = [
  {
    name: "FolioCash Test A",
    short: "Test A",
    letter: "A",
    reference: "JUP",
    referenceMint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  },
  {
    name: "FolioCash Test B",
    short: "Test B",
    letter: "B",
    reference: "JTO",
    referenceMint: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL",
  },
  {
    name: "FolioCash Test C",
    short: "Test C",
    letter: "C",
    reference: "BONK",
    referenceMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  },
] as const;

export function three<T>(fn: (index: SourceIndex) => T): Triple<T> {
  return SOURCE_INDICES.map(fn) as Triple<T>;
}
export function shorten(address: string, count = 5) {
  return address.length > count * 2 + 1
    ? address.slice(0, count) + "…" + address.slice(-count)
    : address;
}
export function accountURL(address: string) {
  return (
    "https://explorer.solana.com/address/" +
    encodeURIComponent(address) +
    "?cluster=devnet"
  );
}
export function signatureURL(signature: string) {
  return (
    "https://explorer.solana.com/tx/" +
    encodeURIComponent(signature) +
    "?cluster=devnet"
  );
}
export function group(value: string) {
  const [whole, fraction] = value.split(".");
  return (
    whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") +
    (fraction ? "." + fraction : "")
  );
}
export function units(minor: string, decimals = 6) {
  return group(formatUnits(minor, decimals));
}
export function depositList(caps: Triple<string>) {
  const parts = SOURCE_INDICES.filter((i) => caps[i] !== "0").map(
    (i) => units(caps[i]) + " " + assets[i].short,
  );
  return new Intl.ListFormat("en", { type: "conjunction" }).format(parts);
}
export function positiveDifference(a: string, b: string) {
  const diff = BigInt(a) - BigInt(b);
  return diff > 0n ? String(diff) : "0";
}
export function decimalPreview(value: string, places = 5) {
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length <= places) return group(value);
  const a = fraction.slice(0, places).replace(/0+$/, "");
  if ((whole === "0" || whole === "-0") && !a && /[1-9]/.test(fraction))
    return (
      (whole.startsWith("-") ? "−" : "") + "<0." + "0".repeat(places - 1) + "1"
    );
  return "≈" + group(whole + (a ? "." + a : ""));
}
export function ratioPreview(r: FloorRatio, places = 6) {
  const { num, den } = r,
    scale = 10n ** BigInt(places);
  const scaled = BigInt(num) * scale,
    exact = scaled % BigInt(den) === 0n;
  if (scaled > 0n && scaled < BigInt(den))
    return "<0." + "0".repeat(places - 1) + "1";
  const digits = (scaled / BigInt(den)).toString().padStart(places + 1, "0");
  const fractional = digits.slice(-places).replace(/0+$/, "");
  const whole = digits.slice(0, -places);
  return (
    (exact ? "" : "≈") + group(whole + (fractional ? "." + fractional : ""))
  );
}
// Progress metadata is supplied as milliseconds. Signed expiry stays an i64
// throughout, including the calendar conversion for the approval review.
export function moment(ms: number) {
  const value = new Date(ms);
  return Number.isFinite(value.getTime())
    ? value.toISOString().slice(0, 19).replace("T", " · ") + " UTC"
    : "Timestamp unavailable";
}
export function deadline(unixSeconds: string) {
  const t = BigInt(unixSeconds);
  if (t < 0n || t > 253402300799n) return unixSeconds + " Unix seconds";
  // Gregorian calendar with March as the first month and a 400-year cycle.
  const z = t / 86400n + 719468n,
    era = z / 146097n,
    doe = z % 146097n;
  const yoe = (doe - doe / 1460n + doe / 36524n - doe / 146096n) / 365n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n,
    day = doy - (153n * mp + 2n) / 5n + 1n;
  const month = mp < 10n ? mp + 3n : mp - 9n;
  const year = yoe + era * 400n + (month <= 2n ? 1n : 0n);
  const pad = (n: bigint) => String(n).padStart(2, "0");
  return `${year}-${pad(month)}-${pad(day)} · ${pad((t / 3600n) % 24n)}:${pad((t / 60n) % 60n)}:${pad(t % 60n)} UTC`;
}
