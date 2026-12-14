import { expect, test } from "bun:test";
import type { Triple } from "@foliocash/contracts";
import { explainCandidate, plan, quote } from "../src";
import { scoreBasis } from "../src/score";
import { marketFixture, terms, units } from "./market";

test("equal-goal comparisons include all feasible baselines, deduplicate and never rank a baseline below an inferior winner", async () => {
  const t = terms({ target: units(120n), mode: "complete_only" });
  const m = await marketFixture({ creator: true, feeOn: 2 }).load();
  const result = plan(m, t);
  expect(result.feasibility).toBe("feasible");
  expect(result.searchTruncated).toBe(false);
  expect(result.evaluated).toBeLessThanOrEqual(2048);
  const labels = result.candidates.flatMap((c) => c.reasons).join(" ");
  for (const name of ["single", "greedy", "proportional"])
    expect(labels).toContain(name);
  const details = result.candidates.map((c) => explainCandidate(m, c, t));
  expect(
    new Set(result.candidates.map((c) => JSON.stringify(c.legs))).size,
  ).toBe(result.candidates.length);
  for (const line of details) {
    expect(line.requiredCash).toBe(t.target);
    expect(line.exactCost.den).toBe(details[0].exactCost.den);
    expect(BigInt(line.exactCost.num)).toBeGreaterThanOrEqual(
      BigInt(details[0].exactCost.num),
    );
    expect(line.fees.reduce((v, f) => v + BigInt(f.netOut), 0n)).toBe(
      BigInt(line.quotedNet),
    );
    expect(line.remainingCash).toBe("0");
  }
  for (const c of result.candidates.filter((c) => c.baseline === "single")) {
    expect(c.legs).toHaveLength(1);
    const l = c.legs[0];
    const prior = quote(
      m.pools[l.sourceIndex],
      String(BigInt(l.amountIn) - 1n),
    );
    expect(BigInt(prior.netOut)).toBeLessThan(BigInt(t.target));
  }
  expect(() =>
    explainCandidate(m, { ...result.candidates[0], quotedNet: "999999999" }, t),
  ).toThrow();
  expect(() =>
    explainCandidate(
      m,
      { ...result.candidates[0], benchmarkCostDecimal: "-99" },
      t,
    ),
  ).toThrow();
});

test("a changed reference reranks the same quotes without changing the approved floors", async () => {
  const t = terms({ target: units(120n), mode: "complete_only" });
  const saved = structuredClone(t);
  const now = Date.now();
  const a = await marketFixture({
    prices: ["1.5", "1", "0.00001"],
    now,
  }).load();
  const b = await marketFixture({
    prices: ["0.5", "3", "0.00001"],
    now,
  }).load();
  const first = plan(a, t),
    second = plan(b, t);
  expect(a.snapshot.accountDigest).toBe(b.snapshot.accountDigest);
  expect(a.snapshot.referenceObservationIds).not.toEqual(
    b.snapshot.referenceObservationIds,
  );
  expect(first.candidates[0].legs[0].sourceIndex).toBe(1);
  expect(second.candidates[0].legs[0].sourceIndex).toBe(0);
  const singles = (r: typeof first) =>
    r.candidates
      .filter((c) => c.baseline === "single")
      .map((c) => JSON.stringify(c.legs))
      .sort();
  expect(singles(first)).toEqual(singles(second));
  expect(t).toEqual(saved);
});

test("sub-float price differences are ranked exactly and deterministic ties are preserved", async () => {
  const reserve = units(1_000_000n);
  const t = terms({ target: "100", surplus: "0", mode: "complete_only" });
  const m = await marketFixture({
    prices: [
      "1.0000000000000000000000000000000000000000000007",
      "2",
      "0.00001",
    ],
    reserves: [reserve, reserve, reserve],
  }).load();
  const r = plan(m, t);
  const singles = r.candidates.filter((c) => c.baseline === "single");
  expect(singles).toHaveLength(3);
  const bySource = (i: number) =>
    BigInt(
      explainCandidate(m, singles.find((c) => c.legs[0].sourceIndex === i)!, t)
        .exactCost.num,
    );
  expect(bySource(0)).toBeGreaterThan(bySource(1));
  expect(bySource(1)).toBe(bySource(2));
  expect(r.candidates[0].legs[0].sourceIndex).not.toBe(0);
  expect(plan(m, t).candidates).toEqual(r.candidates);
});

test("seeded heterogeneous caps, creator fees and rational prices retain constraints and exact ranking", async () => {
  let seed = 578131n;
  function next() {
    seed = (seed * 48271n) % 2147483647n;
    return seed;
  }
  for (let j = 0; j < 32; j++) {
    const caps = Array.from({ length: 3 }, () =>
      units(5n + (next() % 495n)),
    ) as Triple<string>;
    const target = units(1n + (next() % 900n));
    const t = terms({
      target,
      caps,
      mode: j % 2 ? "patient" : "complete_only",
    });
    const prices = [
      String((next() % 3n) + 1n),
      String((next() % 4n) + 1n),
      "0.00000" + String((next() % 9n) + 1n),
    ];
    const m = await marketFixture({
      prices,
      creator: j % 3 !== 0,
      feeOn: (j % 3) as 0 | 1 | 2,
    }).load();
    const r = plan(m, t);
    expect(r.searchTruncated).toBe(false);
    expect(r.evaluated).toBeLessThanOrEqual(2048 + 4 * 256);
    if (r.feasibility !== "feasible") {
      expect(t.mode).toBe("complete_only");
      expect(r.feasibility).toBe("no_plan_found");
      continue;
    }
    const score = scoreBasis(m.references);
    let prior: bigint | undefined;
    for (const c of r.candidates) {
      const detail = explainCandidate(m, c, t);
      expect(c.requiredCash).toBe(r.candidates[0].requiredCash);
      expect(BigInt(c.quotedNet)).toBeGreaterThanOrEqual(
        BigInt(c.requiredCash),
      );
      const inputs: Triple<bigint> = [0n, 0n, 0n];
      for (const leg of c.legs) {
        const x = BigInt(leg.amountIn),
          i = leg.sourceIndex;
        expect(x).toBeLessThanOrEqual(BigInt(t.caps[i]));
        expect(BigInt(leg.minOut) * 20n).toBeGreaterThanOrEqual(19n * x);
        inputs[i] = x;
      }
      const cost = score.cost(inputs, BigInt(c.quotedNet));
      expect(String(cost)).toBe(detail.exactCost.num);
      if (prior !== undefined) expect(cost).toBeGreaterThanOrEqual(prior);
      prior = cost;
    }
  }
});
