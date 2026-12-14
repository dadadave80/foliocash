// Synthetic markets are deliberately historical. The final replay test uses
// observed local validator swaps, never a public devnet transaction.
import { expect, test } from "bun:test";
import {
  DEVNET_GENESIS_HASH,
  LaunchBudgetSchema,
  SOURCE_INDICES,
  STARTER_AMOUNTS,
} from "@foliocash/contracts";
import {
  createBenchmarks,
  digest,
  loadPools,
  parsePrices,
  plan,
  quote,
  reserve,
  type PoolSnapshot,
} from "@foliocash/planner";
import { key } from "../../packages/sdk/tests/fixtures";
import { marketFixture } from "../../packages/planner/tests/market";
import {
  NOW,
  rawResponse,
  series,
} from "../../packages/planner/tests/references";
import validator from "../../artifacts/program-local.json";
import {
  projectedPool,
  studyCapacity,
  verifyCapacity,
} from "../bootstrap/stress";

async function fixture(claimLimit = "2") {
  const { registry, input } = marketFixture({ now: NOW });
  const budget = LaunchBudgetSchema.parse({
    version: 1,
    genesisHash: DEVNET_GENESIS_HASH,
    registryHash: registry.registryHash,
    planner: key("planner"),
    grantTreasury: key("grants"),
    relayer: key("relayer"),
    bootstrapAuthority: key("bootstrap"),
    mintAuthority: key("mint"),
    upgradeAuthority: key("upgrade"),
    liquidityAuthority: key("lp"),
    claimLimit,
    sourceAmounts: STARTER_AMOUNTS,
    sourceBudgets: STARTER_AMOUNTS.map((x) =>
      String(BigInt(x) * BigInt(claimLimit)),
    ),
    lifecycleLamports: "6635025",
    grantLamports: "9952538",
    grantFeeAndRentLamports: "3022900",
    grantBudgetLamports: String(12975438n * BigInt(claimLimit)),
    maxAttemptFeeLamports: "10000",
    relayerBudgetLamports: "10000000",
  });
  const mints = registry.sources.map((s) => s.mint);
  const t0 = NOW - 60000;
  const benchmarks = createBenchmarks(
    mints,
    parsePrices(rawResponse(undefined, t0), t0),
    t0,
  );
  const initialPools = {
    ...(await loadPools(input.rpc, registry)),
    fetchedAt: NOW,
  };
  return {
    registry,
    budget,
    benchmarks,
    initialPools,
    references: input.references,
    observedAt: NOW,
  };
}

test("serial wallet projections preserve exact caps, floors, surplus and fees without resetting reserves", async () => {
  const inputs = await fixture("50");
  const original = structuredClone(inputs);
  const report = studyCapacity(inputs);
  expect(report.status).toBe("complete");
  expect(inputs).toEqual(original);
  expect(report.initialPoolsHash).toBe(digest(inputs.initialPools));
  expect(report.claimLimit).toBe("50");
  const { allSources, shallowPressure } = report.scenarios;
  expect(allSources.completedWallets).toBe("50");
  expect(allSources.projectedNet).toBe("37500000000");
  expect(allSources.stop).toBeNull();
  expect(shallowPressure.completedWallets).toBe("2");
  expect(shallowPressure.projectedNet).toBe("1500000000");
  expect(shallowPressure.stop?.feasibility).toBe("no_plan_found");
  expect(shallowPressure.stop?.searchTruncated).toBe(false);
  expect(shallowPressure.stop?.wallet).toBe(
    String(shallowPressure.steps.length + 1),
  );
  for (const result of [allSources, shallowPressure]) {
    const { terms } = result;
    expect(terms.mode).toBe("complete_only");
    expect(terms.target).toBe("750000000");
    expect(terms.surplus).toBe("7500000");
    for (const floor of terms.floors)
      expect(floor).toEqual({ num: "19", den: "20" });
    let total = 0n;
    const debits = [0n, 0n, 0n];
    const pools = structuredClone(inputs.initialPools.pools);
    for (const [n, step] of result.steps.entries()) {
      expect(step.wallet).toBe(String(n + 1));
      expect(step.evaluated).toBeLessThanOrEqual(2048);
      expect(new Set(step.fees.map((q) => q.sourceIndex)).size).toBe(
        step.fees.length,
      );
      let net = 0n;
      for (const leg of step.fees) {
        const { sourceIndex: i, ...quoted } = leg;
        expect(net).toBeLessThan(BigInt(terms.target));
        expect(quote(pools[i], leg.amountIn)).toEqual(quoted);
        expect(BigInt(leg.amountIn)).toBeLessThanOrEqual(BigInt(terms.caps[i]));
        expect(BigInt(leg.netOut) * 20n).toBeGreaterThanOrEqual(
          BigInt(leg.amountIn) * 19n,
        );
        net += BigInt(leg.netOut);
        debits[i] += BigInt(leg.amountIn);
        pools[i] = projectedPool(pools[i], quoted);
      }
      expect(net).toBeGreaterThanOrEqual(BigInt(terms.target));
      expect(net).toBeLessThanOrEqual(
        BigInt(terms.target) + BigInt(terms.surplus),
      );
      expect(String(net)).toBe(step.quotedNet);
      total += net;
    }
    expect(String(total)).toBe(result.projectedNet);
    expect(debits.map(String)).toEqual(result.projectedSourceDebits);
    expect(pools).toEqual(result.projectedPools);
    for (const i of SOURCE_INDICES)
      expect(debits[i]).toBeLessThanOrEqual(
        BigInt(inputs.budget.sourceBudgets[i]),
      );
    expect(
      inputs.initialPools.pools.reduce(
        (n, p, i) =>
          n + BigInt(p.settlementBalance) - BigInt(pools[i].settlementBalance),
        0n,
      ),
    ).toBe(total);
  }
});

test("historical replay agrees with a matching current search and never bypasses the operational freshness check", async () => {
  const input = await fixture("1");
  const study = studyCapacity(input);
  const current = await marketFixture().load();
  for (const scenario of Object.values(study.scenarios)) {
    const result = plan(current, {
      ...scenario.terms,
      expiresAtUnixSeconds: String(BigInt(current.unixTimestamp) + 3600n),
    });
    const first = result.candidates[0];
    expect(first.quotedNet).toBe(scenario.steps[0].quotedNet);
    expect(first.benchmarkCostDecimal).toBe(
      scenario.steps[0].benchmarkCostDecimal,
    );
    expect(first.legs).toEqual(
      scenario.steps[0].fees.map(({ sourceIndex, amountIn, netOut }) => ({
        sourceIndex,
        amountIn,
        minOut: netOut,
      })),
    );
    const stale = plan(
      { ...current, references: input.references },
      scenario.terms,
    );
    expect(stale.feasibility).toBe("unknown");
    expect(stale.candidates).toHaveLength(0);
  }
});

test("historical quote replay is deterministic and refuses altered projections, pool provenance or launch budgets", async () => {
  const inputs = await fixture();
  const report = studyCapacity(inputs);
  expect(report.scenarios.allSources.completedWallets).toBe("2");
  expect(verifyCapacity(JSON.parse(JSON.stringify(report)), inputs)).toEqual(
    report,
  );
  const changed = structuredClone(report);
  changed.scenarios.allSources.steps[0].fees[0].netOut = "1";
  expect(() => verifyCapacity(changed, inputs)).toThrow(/replay/);
  const priorSlot = structuredClone(inputs);
  priorSlot.initialPools.contextSlot = "55";
  expect(() => verifyCapacity(report, priorSlot)).toThrow(/replay/);
  const missing = structuredClone(inputs);
  missing.initialPools.accountDigest = "0".repeat(64);
  expect(() => verifyCapacity(report, missing)).toThrow(/replay/);
  const short = await fixture("1");
  expect(() => verifyCapacity(report, short)).toThrow(/replay/);
  const swapped = structuredClone(inputs);
  swapped.initialPools.pools.reverse();
  expect(() => studyCapacity(swapped)).toThrow(/registered pools/);
  const closed = structuredClone(inputs);
  closed.initialPools.pools[0].status = 4;
  expect(() => studyCapacity(closed)).toThrow(/open registered/);
  const wrong = structuredClone(inputs);
  wrong.budget.registryHash = "c".repeat(64);
  expect(() => studyCapacity(wrong)).toThrow(/matching budget/);
});

test("fresh benchmark changes alter suggestions, while missing, stale or remapped inputs are rejected", async () => {
  const x = await fixture();
  const before = studyCapacity(x);
  const mints = x.registry.sources.map((s) => s.mint);
  const references = series(mints, ["1.5", "3", "0.000015"], NOW);
  const after = studyCapacity({ ...x, references });
  expect(after.status).toBe("complete");
  expect(after.mappingVersion).toBe(before.mappingVersion);
  expect(before.scenarios.allSources.terms.floors[1]).toEqual({
    num: "19",
    den: "20",
  });
  expect(after.scenarios.allSources.terms.floors[1]).toEqual({
    num: "57",
    den: "40",
  });
  for (const s of Object.values(after.scenarios)) {
    expect(s.completedWallets).toBe("0");
    expect(s.stop?.feasibility).toBe("no_plan_found");
    expect(s.projectedPools).toEqual(x.initialPools.pools);
    expect(s.projectedNet).toBe("0");
  }
  expect(() => studyCapacity({ ...x, observedAt: NOW + 5001 })).toThrow(
    /recent pool/,
  );
  const stale = {
    ...x,
    observedAt: NOW + 120001,
    initialPools: { ...x.initialPools, fetchedAt: NOW + 120000 },
  };
  expect(() => studyCapacity(stale)).toThrow(/stale/);
  const swapped = structuredClone(x);
  swapped.references.reverse();
  expect(() => studyCapacity(swapped)).toThrow();
  const missing = structuredClone(x);
  missing.references.pop();
  expect(() => studyCapacity(missing)).toThrow();
  const altered = structuredClone(x);
  const { id: _, ...obs } = altered.references[0];
  obs.factorDen = "99";
  altered.references[0] = { ...obs, id: digest(obs) };
  expect(() => studyCapacity(altered)).toThrow(/fixed launch mapping/);
});

test("a timeout does not establish exhaustion or allow incomplete launch evidence", async () => {
  const inputs = await fixture();
  const timedOut = studyCapacity(inputs, 0);
  expect(timedOut.status).toBe("incomplete");
  for (const s of Object.values(timedOut.scenarios)) {
    expect(s.stop?.feasibility).toBe("unknown");
    expect(s.stop?.searchTruncated).toBe(true);
    expect(s.stop?.evaluated).toBe(0);
    expect(s.projectedPools).toEqual(inputs.initialPools.pools);
  }
  expect(() => verifyCapacity(timedOut, inputs)).toThrow();
  expect(() =>
    verifyCapacity({ ...timedOut, status: "complete" }, inputs),
  ).toThrow(/replay/);
});

test("projection reproduces captured local CPMM balances and fee accruals on both fee sides", async () => {
  const { initialPools } = await fixture();
  expect(validator.genesis).not.toBe(DEVNET_GENESIS_HASH);
  const modes = new Set<string>();
  let legs = 0;
  for (const row of validator.rows) {
    for (const l of row.observedLegs ?? []) {
      expect(row.expectedError).toBeNull();
      const p = {
        ...initialPools.pools[l.sourceIndex],
        ...l,
        sourceReserve: reserve(l.sourceBalance, l.sourceAccrued),
        settlementReserve: reserve(l.settlementBalance, l.settlementAccrued),
      } as PoolSnapshot;
      const q = quote(p, l.amountIn);
      const next = projectedPool(p, q);
      expect(q.netOut).toBe(l.credit);
      expect(next.sourceBalance).toBe(l.sourceBalanceAfter);
      expect(next.settlementBalance).toBe(l.settlementBalanceAfter);
      expect(next.sourceAccrued).toEqual(l.sourceAccruedAfter);
      expect(next.settlementAccrued).toEqual(l.settlementAccruedAfter);
      expect(next.sourceReserve).toBe(
        reserve(l.sourceBalanceAfter, l.sourceAccruedAfter),
      );
      expect(next.settlementReserve).toBe(
        reserve(l.settlementBalanceAfter, l.settlementAccruedAfter),
      );
      modes.add(l.enableCreatorFee ? q.creatorFeeSide : "disabled");
      legs++;
    }
  }
  expect(legs).toBeGreaterThanOrEqual(7);
  expect([...modes].sort()).toEqual(["disabled", "settlement", "source"]);
});
