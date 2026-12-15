import type { FloorRatio } from "@foliocash/contracts";
import { deadline, group, moment } from "./format";

const scale = 1_000_000n;
export const dash = "–";

// Round the original fraction once. Neither this display nor the percentage
// feeds back into the user's signed minimum.
function fixed(n: bigint, d: bigint, places: number) {
  const factor = 10n ** BigInt(places);
  const digits = ((n * factor + d / 2n) / d)
    .toString()
    .padStart(places + 1, "0");
  return digits.slice(0, -places) + "." + digits.slice(-places);
}

export const amount6 = (minor: string) => group(fixed(BigInt(minor), scale, 6));

export function cash(minor: string) {
  const value = BigInt(minor);
  if (value % scale === 0n) return group(String(value / scale));
  const rounded = fixed(value, scale, 2);
  return rounded === "0.00" ? "<0.01" : group(rounded);
}

export function barWidth(part: string, whole: string) {
  if (whole === "0" || part === "0") return "0%";
  const ratio = (BigInt(part) * 10_000n) / BigInt(whole);
  return ratio >= 10_000n ? "100%" : fixed(ratio, 100n, 2) + "%";
}

export function minimumPrice(floor: FloorRatio, places = 4) {
  return fixed(BigInt(floor.num), BigInt(floor.den), places);
}

export function salePrice(sold: string, received: string, floor: FloorRatio) {
  const debit = BigInt(sold),
    credit = BigInt(received);
  if (!debit || floor.num === "0") return null;
  const minimum = debit * BigInt(floor.num);
  const difference = credit * BigInt(floor.den) - minimum;
  if (difference < 0n) return null;
  return {
    price: fixed(credit, debit, 4),
    above: fixed(difference * 100n, minimum, 1),
  };
}

const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
function calendar(iso: string) {
  const [year, month, day] = iso.split("-");
  const monthWord = months.find(
    (_, i) => (i + 1).toString().padStart(2, "0") === month,
  );
  return monthWord ? [day.replace(/^0/, ""), monthWord, year].join(" ") : iso;
}

export function requestDeadline(seconds: string) {
  const [date, clock] = deadline(seconds).split(" · ");
  if (!clock) return { label: date, time: date };
  const time = clock.slice(0, 5) + " UTC";
  return { label: calendar(date) + ", " + time, time };
}

export function timestamp(ms: number | null) {
  if (ms === null) return dash;
  return moment(ms).replace(" · ", " ");
}

export function eventTime(ms: number | null) {
  const value = timestamp(ms);
  return value.endsWith(" UTC") ? value.slice(11) : dash;
}

export function requestDate(ms: number | null) {
  const value = timestamp(ms);
  return value.endsWith(" UTC") ? calendar(value.slice(0, 10)) : null;
}

export function duration(seconds: bigint, long = false) {
  const unit = (value: bigint, short: string, word: string) =>
    value + "\u00a0" + (long ? word + (value === 1n ? "" : "s") : short);
  if (seconds < 60n) return unit(seconds, "s", "second");
  const hours = seconds / 3600n,
    minutes = (seconds % 3600n) / 60n;
  return [
    hours && unit(hours, "h", "hour"),
    minutes && unit(minutes, "min", "minute"),
  ]
    .filter(Boolean)
    .join(" ");
}
