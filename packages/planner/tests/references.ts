import { decodeRegistry } from "@foliocash/contracts";
import vector from "../../../test-vectors/wire/v1.json";
import {
  createBenchmarks,
  observePrices,
  parsePrices,
  REFERENCES,
} from "../src";

export const NOW = 1_700_000_010_000;
export const allowance = () =>
  Response.json({
    plan: "Analyst",
    rate_limit_request_per_minute: 30,
    monthly_call_credit: 300,
    current_remaining_monthly_calls: 100,
  });
export const registry = decodeRegistry(
  vector.registry,
  Buffer.from(vector.accounts.registry, "hex"),
);
export const sources = registry.sources.map((s) => s.mint);
export function rawResponse(prices = ["1", "2", "0.00001"], time = NOW) {
  return (
    "{" +
    prices
      .map(
        (price, i) =>
          JSON.stringify(REFERENCES[i].mint) +
          ':{"usd":' +
          price +
          ',"last_updated_at":' +
          String(Math.floor(time / 1000)) +
          "}",
      )
      .join(",") +
    "}"
  );
}
export function series(mints = sources, prices?: string[], now = NOW) {
  const t0 = parsePrices(rawResponse(undefined, now - 60_000), now - 60_000);
  const launch = createBenchmarks(mints, t0, now - 60_000);
  return observePrices(launch, parsePrices(rawResponse(prices, now), now), now);
}
