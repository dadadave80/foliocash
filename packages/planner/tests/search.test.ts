import { test, expect, spyOn } from "bun:test";
import type { MandateTerms } from "@foliocash/contracts";
import {
  plan,
  matchesRecordedPlan,
  chooseForExecution,
  quote,
  explainCandidate,
  type MarketSnapshot,
} from "../src";
import { marketFixture, terms, units } from "./market";
import { series } from "./references";

const protect = { num: "0", den: "1" },
  floor = { num: "19", den: "20" };
const onlyA = (cap: string, patch: Partial<MandateTerms> = {}) =>
  terms({ caps: [cap, "0", "0"], floors: [floor, protect, protect], ...patch });

function checkFeasible(m: MarketSnapshot, t: MandateTerms) {
  const result = plan(m, t);
  expect(result.feasibility).toBe("feasible");
  expect(result.candidates.length).toBeGreaterThan(0);
  expect(result.evaluated).toBeLessThanOrEqual(2048 + 256 * 4);
  for (const c of result.candidates) {
    expect(c.requiredCash).toBe(result.candidates[0].requiredCash);
    expect(new Set(c.legs.map((l) => l.sourceIndex)).size).toBe(c.legs.length);
    let net = 0n;
    const before = BigInt(m.mandate?.accounting.raised ?? "0");
    for (const l of c.legs) {
      expect(before + net).toBeLessThan(BigInt(t.target));
      const i = l.sourceIndex,
        x = BigInt(l.amountIn),
        f = t.floors[i];
      expect(x).toBeGreaterThan(0n);
      expect(x).toBeLessThanOrEqual(BigInt(m.balances[i]));
      expect(
        x + BigInt(m.mandate?.accounting.spent[i] ?? "0"),
      ).toBeLessThanOrEqual(BigInt(t.caps[i]));
      const output = BigInt(quote(m.pools[i], l.amountIn).netOut);
      expect(String(output)).toBe(l.minOut);
      expect(output * BigInt(f.den)).toBeGreaterThanOrEqual(x * BigInt(f.num));
      net += output;
    }
    expect(net).toBeGreaterThanOrEqual(BigInt(c.requiredCash));
    expect(String(net)).toBe(c.quotedNet);
    expect(before + net).toBeLessThanOrEqual(
      BigInt(t.target) + BigInt(t.surplus),
    );
    if (c.kind === "complete")
      expect(before + net).toBeGreaterThanOrEqual(BigInt(t.target));
    else expect(t.mode).toBe("patient");
  }
  return result;
}

test("full mixed plan, protection, immutable caps and no silent floor relaxation", async () => {
  const m = await marketFixture().load();
  const full = checkFeasible(m, terms({ mode: "complete_only" }));
  expect(full.candidates[0].kind).toBe("complete");
  expect(full.candidates[0].legs.length).toBeGreaterThanOrEqual(2);
  const protectedTerms = terms({
    target: units(650n),
    floors: [protect, floor, floor],
    caps: ["0", units(500n), units(500n)],
  });
  const shallow = checkFeasible(m, protectedTerms);
  expect(shallow.candidates[0].legs.map((l) => l.sourceIndex)).toEqual([1, 2]);
  const blocked = plan(m, {
    ...protectedTerms,
    mode: "complete_only",
    target: units(900n),
  });
  expect(blocked.feasibility).toBe("no_plan_found");
  expect(blocked.reasons.join(" ")).toMatch(/floor/);
  expect(chooseForExecution(blocked)).toBeNull();
  expect(
    plan(
      m,
      terms({
        floors: [
          { num: "2", den: "1" },
          { num: "2", den: "1" },
          { num: "2", den: "1" },
        ],
      }),
    ).feasibility,
  ).toBe("no_plan_found");
  expect(
    plan(
      m,
      terms({
        caps: [units(501n), "0", "0"],
        floors: [floor, protect, protect],
      }),
    ).feasibility,
  ).toBe("constraint_violation");
});

test("Complete explains the exact net gap only when every requested cap is quotable", async () => {
  const m = await marketFixture().load();
  const draft = terms({
    mode: "complete_only",
    target: units(100n),
    surplus: "500000",
    caps: [units(20n), units(20n), units(20n)],
  });
  const explain = { explainDraftShortfall: true };
  const result = plan(m, draft, explain);
  expect(result.feasibility).toBe("no_plan_found");
  expect(result.candidates).toHaveLength(0);
  expect(result.reasons).toEqual([
    "Selling at your limits would bring in an estimated 59.770237 Test USD after fees. That leaves 40.229763 Test USD to reach your target of 100.",
  ]);
  expect(chooseForExecution(result)).toBeNull();
  const feasible = plan(m, { ...draft, target: units(50n) }, explain);
  expect(feasible.candidates[0]?.quotedNet).toBe(units(50n));
  expect(feasible.reasons.join(" ")).not.toContain("Selling at your limits");
  const oneShort = plan(m, { ...draft, target: "59770238" }, explain);
  expect(oneShort.reasons.join(" ")).toContain("0.000001 Test USD");
  const constrained = plan(
    m,
    { ...draft, floors: [floor, floor, { num: "2", den: "1" }] },
    explain,
  );
  expect(constrained.feasibility).toBe("no_plan_found");
  expect(constrained.reasons.join(" ")).not.toContain("Selling at your limits");
  const timedOut = plan(m, draft, { ...explain, budgetMs: 0 });
  expect(timedOut.feasibility).toBe("unknown");
  expect(timedOut.reasons.join(" ")).not.toContain("Selling at your limits");
  const funded = await marketFixture({ terms: draft, funded: true }).load();
  expect(plan(funded, draft, explain).reasons.join(" ")).not.toContain(
    "Selling at your limits",
  );
  const patient = { ...draft, mode: "patient" as const };
  expect(plan(m, patient, explain).reasons).toEqual(plan(m, patient).reasons);
  const recorded = plan(m, draft);
  expect(recorded.reasons).toEqual([
    "The observed limits, liquidity and floors leave a shortfall at the evaluated sale boundaries.",
    "No qualifying plan was found in the bounded search.",
  ]);
  expect(matchesRecordedPlan(m, draft, recorded)).toBe(true);
  expect(matchesRecordedPlan(m, draft, result)).toBe(false);
});

test("Patient discovers sub-eighth opportunity, largest slice, operational dust threshold", async () => {
  const m = await marketFixture().load();
  const small = checkFeasible(m, onlyA(units(60n)));
  const winner = chooseForExecution(small);
  expect(winner?.quotedNet).toBe("59849283");
  expect(winner?.requiredCash).toBe("59849283");
  expect(winner?.kind).toBe("partial");
  const full = plan(m, onlyA(units(60n), { mode: "complete_only" }));
  expect(full.feasibility).toBe("no_plan_found");
  const dust = checkFeasible(m, onlyA("900000"));
  expect(BigInt(dust.candidates[0].quotedNet)).toBeLessThan(1_000_000n);
  expect(dust.reasons.join(" ")).toMatch(/unattended minimum/);
  expect(chooseForExecution(dust)).toBeNull();
  const combined = checkFeasible(
    m,
    terms({ caps: [units(120n), units(100n), units(110n)] }),
  );
  expect(BigInt(combined.candidates[0].requiredCash)).toBeGreaterThan(
    320_000_000n,
  );
});

test("fees, rational floor and favorable surplus are checked at one-unit boundaries", async () => {
  const m = await marketFixture().load();
  const cap = "50000000",
    out = quote(m.pools[0], cap).netOut;
  const exact = onlyA(cap, {
    target: out,
    surplus: "0",
    mode: "complete_only",
    floors: [{ num: out, den: cap }, protect, protect],
  });
  expect(checkFeasible(m, exact).candidates[0].quotedNet).toBe(out);
  expect(
    plan(m, {
      ...exact,
      floors: [{ num: String(BigInt(out) + 1n), den: cap }, protect, protect],
    }).feasibility,
  ).toBe("no_plan_found");
  const high = await marketFixture({
    outputs: [units(15_000_000n), units(1_000_000n), units(5000n)],
  }).load();
  const small = onlyA("4", {
    mode: "complete_only",
    target: "1",
    surplus: "1",
  });
  const allowed = checkFeasible(high, small);
  expect(allowed.candidates[0].quotedNet).toBe("2");
  expect(plan(high, { ...small, surplus: "0" }).feasibility).toBe(
    "no_plan_found",
  );
});

test("vault donations never raise permissions, previous receipts reduce only the remaining goal", async () => {
  const t = onlyA(units(500n));
  const m = await marketFixture({
    funded: true,
    terms: t,
    inventory: [units(9000n), units(5n), units(1n)],
    accounting: { raised: units(700n), spent: [units(400n), "0", "0"] },
  }).load();
  const result = checkFeasible(m, t);
  expect(result.candidates[0].requiredCash).toBe(units(50n));
  expect(result.candidates[0].kind).toBe("complete");
  expect(plan(m, { ...t, target: "1" }).feasibility).toBe(
    "constraint_violation",
  );
  const explanation = explainCandidate(m, result.candidates[0]);
  expect(BigInt(explanation.residualHoldings[0])).toBeGreaterThan(
    BigInt(explanation.remainingCaps[0]),
  );
  const near = await marketFixture({
    funded: true,
    terms: t,
    inventory: [units(9000n), "0", "0"],
    accounting: { spent: [units(499n), "0", "0"] },
  }).load();
  const candidate = checkFeasible(near, t).candidates[0];
  expect(candidate.legs[0].amountIn).toBe(units(1n));
});

test("references can expire during ranking while the devnet quote is still fresh", async () => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const time = spyOn(Date, "now").mockReturnValue(now);
  try {
    const fixture = marketFixture();
    fixture.input.references = series(
      fixture.registry.sources.map((s) => s.mint),
      undefined,
      now - 119_000,
    );
    const m = await fixture.load();
    let checks = 0;
    const result = plan(m, terms(), {
      clock: () => {
        if (++checks === 10) time.mockReturnValue(now + 1_001);
        return 0;
      },
    });
    expect(result.evaluated).toBeGreaterThan(0);
    expect(result.feasibility).toBe("unknown");
    expect(result.reasons.join(" ")).toContain("CoinGecko data is stale");
    expect(chooseForExecution(result)).toBeNull();
  } finally {
    time.mockRestore();
  }
});

test("freshness, terminal state, expiry, unsupported identity and search timeout remain distinct", async () => {
  const m = await marketFixture().load();
  expect(plan(null).feasibility).toBe("unknown");
  expect(
    plan(m, terms({ expiresAtUnixSeconds: m.unixTimestamp })).feasibility,
  ).toBe("constraint_violation");
  expect(
    plan({ ...m, snapshot: { ...m.snapshot, fetchedAt: 0 } }, terms())
      .feasibility,
  ).toBe("unknown");
  const changed = structuredClone(m);
  changed.references[1].sourceMint = m.references[0].sourceMint;
  expect(plan(changed, terms()).feasibility).toBe("unknown");
  const cancelled = await marketFixture({
    funded: true,
    accounting: { lifecycle: "cancelled" },
  }).load();
  expect(plan(cancelled).feasibility).toBe("constraint_violation");
  const timeout = plan(m, terms(), { budgetMs: 0 });
  expect(timeout.searchTruncated).toBe(true);
  expect(timeout.feasibility).toBe("unknown");
  expect(timeout.evaluated).toBe(0);
  let counter = 0;
  const partial = plan(m, terms(), { clock: () => counter++, budgetMs: 500 });
  expect(partial.searchTruncated).toBe(true);
  expect(partial.feasibility).toBe("feasible");
  expect(partial.candidates.every((c) => c.searchTruncated)).toBe(true);
  expect(partial.elapsedMs).toBeLessThan(510);
});

test("only healthy eligible pools can yield an unfilled waiting review in either mode", async () => {
  for (const mode of ["patient", "complete_only"] as const) {
    const fixture = marketFixture();
    const t = onlyA(units(500n), {
      mode,
      floors: [{ num: "2", den: "1" }, protect, protect],
    });
    const market = await fixture.load();
    expect(plan(market, t).feasibility).toBe("no_plan_found");
    fixture.records.get(fixture.registry.sources[2].pool)!.data[329] = 4;
    expect(plan(await fixture.load(), t).feasibility).toBe("no_plan_found");
    fixture.records.get(fixture.registry.sources[0].pool)!.data[329] = 4;
    const blocked = plan(await fixture.load(), t);
    expect(blocked.feasibility).toBe("unknown");
    expect(blocked.reasons.join(" ")).toContain("closed");
    expect(chooseForExecution(blocked)).toBeNull();
  }
});
test("a quick RPC response cannot conceal an old or future chain Clock", async () => {
  const { SYSVAR_CLOCK_PUBKEY } = await import("@solana/web3.js");
  for (const seconds of [
    1234567890n,
    BigInt(Math.floor(Date.now() / 1000)) + 60n,
  ]) {
    const fixture = marketFixture();
    const account = fixture.records.get(SYSVAR_CLOCK_PUBKEY.toBase58())!;
    new DataView(
      account.data.buffer,
      account.data.byteOffset,
      account.data.byteLength,
    ).setBigInt64(32, seconds, true);
    await expect(fixture.load()).rejects.toThrow("out of sync");
  }
});

test("a sub-minimum quote cannot authorize waiting when another eligible pool is closed", async () => {
  for (const mode of ["patient", "complete_only"] as const) {
    const f = marketFixture();
    const t = terms({
      mode,
      caps: ["900000", "500000000", "0"],
      floors: [floor, floor, protect],
      ...(mode === "complete_only"
        ? { target: "500000", surplus: "5000" }
        : {}),
    });
    f.records.get(f.registry.sources[1].pool)!.data[329] = 4;
    const m = await f.load();
    const result = plan(m, t);
    expect(result.feasibility).toBe("unknown");
    expect(result.reasons.join(" ")).toContain("closed");
    expect(result.reasons.join(" ")).toContain("unattended minimum");
    expect(chooseForExecution(result)).toBeNull();
    const healthy = plan(m, {
      ...t,
      caps: ["900000", "0", "0"],
      floors: [floor, protect, protect],
    });
    expect(healthy.feasibility).toBe("feasible");
    expect(BigInt(healthy.candidates[0].quotedNet)).toBeLessThan(1_000_000n);
    expect(chooseForExecution(healthy)).toBeNull();
  }
});

test("an incomplete search with a tiny best result cannot authorize a wait", async () => {
  for (const mode of ["patient", "complete_only"] as const) {
    const m = await marketFixture().load(),
      t = onlyA("900000", {
        mode,
        ...(mode === "complete_only"
          ? { target: "500000", surplus: "5000" }
          : {}),
      });
    let count = 0;
    const interrupted = plan(m, t, {
      clock: () => count++,
      budgetMs: mode === "patient" ? 750 : 25,
    });
    expect(interrupted.searchTruncated).toBeTrue();
    expect(interrupted.feasibility).toBe("unknown");
    expect(interrupted.reasons.join(" ")).toContain("unattended minimum");
    expect(chooseForExecution(interrupted)).toBeNull();
    const complete = plan(m, t);
    expect(complete.searchTruncated).toBeFalse();
    expect(complete.feasibility).toBe("feasible");
  }
});
