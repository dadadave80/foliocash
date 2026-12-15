import { expect, test } from "bun:test";
import { U64_MAX } from "@foliocash/contracts";
import { MAX_SNAPSHOT_AGE_MS } from "@foliocash/planner";
import { probeCosts, projectProbes } from "../price-probes";

async function sample() {
  const data = await Bun.file("artifacts/devnet/planner.json").json();
  const market = {
    ...data.snapshot,
    pools: data.pools,
    unixTimestamp: data.unixTimestamp,
  };
  return { market, balances: data.balances, now: market.fetchedAt };
}
test("manual probe sizes advance the pool only on a committed prefix and leave nine recoverable balances", async () => {
  const { market, balances, now } = await sample();
  const prior = structuredClone(market);
  const p = projectProbes(market, balances, now);
  expect(market).toEqual(prior);
  expect(
    p.projection.map((c) => [
      c.name,
      c.expectedError,
      c.projectedCredit,
      c.raisedAfter,
    ]),
  ).toEqual([
    ["patientOne", null, "1994999", "1994999"],
    ["stale", "6110", "0", "1994999"],
    ["completeShortfall", "6128", "0", "1994999"],
    ["laterFailure", "6005", "0", "1994999"],
    ["modeRejected", "6113", "0", "0"],
    ["completeThree", null, "10024016", "10024016"],
    ["patientTwo", null, "1993976", "1993976"],
    ["completePrefix", null, "2019931", "4013907"],
  ]);
  expect(p.projectedCredit).toBe("16032922");
  expect(p.locked).toEqual(["9200000", "7700000", "5200000"]);
  expect(p.sold).toEqual(["8025000", "5000000", "3050000"]);
  expect(p.recoverable).toEqual(["1175000", "2700000", "2150000"]);
  expect(p.projection.map((c) => c.quotedLegs.length)).toEqual([
    1, 0, 2, 1, 0, 3, 2, 1,
  ]);
  expect(p.projection[2].quotedLegs[0]).toEqual(p.projection[3].quotedLegs[0]);
  expect(p.projection[6].quotedLegs[0].netOut).toBe("997491");
  expect(p.legs.laterFailure[1].minOut).toBe(String(U64_MAX));
  expect(p.legs.completePrefix).toHaveLength(2);
  for (const terms of Object.values(p.templates)) {
    expect(terms.durationSeconds).toBe("3600");
    expect(BigInt(terms.surplus) * 100n).toBe(BigInt(terms.target));
    for (const floor of terms.floors)
      expect(floor).toEqual({ num: "19", den: "20" });
  }
});
test("probe estimate fails closed on stale or paused markets, inventory shortfalls and changed prices", async () => {
  const { market, balances, now } = await sample();
  expect(() =>
    projectProbes(market, balances, now + MAX_SNAPSHOT_AGE_MS),
  ).not.toThrow();
  for (const observed of [now - 1, now + MAX_SNAPSHOT_AGE_MS + 1])
    expect(() => projectProbes(market, balances, observed)).toThrow("Stale");
  expect(() =>
    projectProbes({ ...market, unixTimestamp: "1" }, balances, now),
  ).toThrow("Stale");
  expect(() =>
    projectProbes(market, ["9199999", "7700000", "5200000"], now),
  ).toThrow("inventory");
  const p = market.pools[0],
    initialStatus = p.status;
  p.status |= 4;
  expect(() => projectProbes(market, balances, now)).toThrow("unavailable");
  p.status = initialStatus;
  for (const [value, error] of [
    ["4500000000000", "minimum"],
    ["4950000000000", "Expected outcome"],
    ["5200000000000", "Surplus"],
  ]) {
    p.settlementReserve = p.settlementBalance = value;
    expect(() => projectProbes(market, balances, now)).toThrow(error);
  }
});
test("three setups, one cancellation and nine recoveries budget worst-case deposits separately from eight execution fees", () => {
  expect(probeCosts(5000n, 1328700n, 754475n)).toEqual({
    create: "4351600",
    cancel: "5000",
    recover: "759475",
    ownerGross: "19895075",
    separateExecutionFees: "80000",
  });
  for (const fee of [0n, 5001n])
    expect(() => probeCosts(fee, 1328700n, 754475n)).toThrow();
  expect(() => probeCosts(5000n, 1328700n, 0n)).toThrow();
});
