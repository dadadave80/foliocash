import { test, expect } from "bun:test";
import { recordCases } from "../../../tools/record-planner-cases";
import { marketFixture } from "./market";

test("all four case definitions preserve original results and record same-vector sensitivity", async () => {
  const m = await marketFixture().load();
  const cases = recordCases(m, m.references);
  expect(cases.map((c) => c.name)).toEqual([
    "mixed",
    "protected_shallow",
    "complete_shortfall",
    "patient_small",
  ]);
  expect(cases.map((c) => c.expectedOutcomeObserved)).toEqual([
    true,
    true,
    true,
    true,
  ]);
  for (const c of cases) {
    expect(c.sensitivity.current).toEqual(c.sensitivity.atLaunch);
    expect(c.sensitivity.topSetChanged).toBe(
      c.result.candidates.length ? false : null,
    );
    expect(c.details.length).toBe(c.result.candidates.length);
    if (c.result.candidates.length)
      expect(c.sensitivity.current.tiedWinners).toContain(
        c.result.candidates[0].id,
      );
  }
  const empty = await marketFixture({ inventory: ["0", "0", "0"] }).load();
  const failed = recordCases(empty, empty.references);
  expect(failed.every((c) => !c.expectedOutcomeObserved)).toBe(true);
  expect(
    failed.every((c) => c.result.feasibility === "constraint_violation"),
  ).toBe(true);
});
