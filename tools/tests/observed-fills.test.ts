import { expect, test } from "bun:test";
import rehearsal from "../../artifacts/launch-rehearsal-local.json";
import execution from "../../artifacts/devnet/execution.json";
import exits from "../../artifacts/devnet/owner-exits.json";
import { observedFills } from "../evidence/observed-fills";
import { launchPins } from "../program-tests/launch-copy";

// Authenticate the checked-in launch bundle. No private settings, history
// queries, mutable pool reads or wall clock are needed for this comparison.
const pins = await launchPins();
const inputs = { rehearsal, execution, exits, pins };
type Inputs = typeof inputs;
const compare = (v: Inputs) =>
  observedFills(v.rehearsal, v.execution, v.exits, v.pins);

test("the fee-aware historical replay matches seven committed legs and all terminal accounts exactly", () => {
  const copy = structuredClone(inputs);
  const result = compare(copy);
  expect(copy).toEqual(inputs);
  expect(result.receiptCount).toBe(4);
  expect(
    result.legs.map(
      ({ probe, sourceIndex, debit, projectedNet, credited, difference }) => [
        probe,
        sourceIndex,
        debit,
        projectedNet,
        credited,
        difference,
      ],
    ),
  ).toEqual([
    ["patientOne", 0, "2000000", "1994999", "1994999", "0"],
    ["completeThree", 0, "4000000", "3989993", "3989993", "0"],
    ["completeThree", 1, "4000000", "3989984", "3989984", "0"],
    ["completeThree", 2, "2050000", "2044039", "2044039", "0"],
    ["patientTwo", 1, "1000000", "997491", "997491", "0"],
    ["patientTwo", 2, "1000000", "996485", "996485", "0"],
    ["completePrefix", 0, "2025000", "2019931", "2019931", "0"],
  ]);
  expect(result.projectedCredit).toBe("16032922");
  expect(result.observedCredit).toBe(result.projectedCredit);
  expect(result.terminalCredit).toBe(result.observedCredit);
  expect(result.mandates.map((m) => m.raised)).toEqual([
    "1994999",
    "10024016",
    "4013907",
  ]);
  expect(result.sold).toEqual(["8025000", "5000000", "3050000"]);
  expect(result.recovered).toEqual(["1175000", "2700000", "2150000"]);
  expect(result.prefixStop).toEqual({
    before: "1993976",
    after: "4013907",
    skipped: { sourceIndex: 1, amountIn: "500000", minOut: "475000" },
  });
  expect(
    result.failures.map(({ probe, error, successfulSwapCpis, credited }) => [
      probe,
      error,
      successfulSwapCpis,
      credited,
    ]),
  ).toEqual([
    ["stale", "6110", 0, "0"],
    ["completeShortfall", "6128", 2, "0"],
    ["laterFailure", "6005", 1, "0"],
    ["modeRejected", "6113", 0, "0"],
  ]);
});

test("the rehearsal sample, copied devnet bank, actual landing slots and readback times remain distinct", () => {
  const result = compare(inputs);
  expect(result.timing).toMatchObject({
    initialPoolSlot: "533265247",
    copiedDevnetSlot: "533289113",
    rehearsalLocalSlot: "2",
    rehearsalSampledAt: "2026-12-15T10:21:10.168Z",
    rehearsalObservedAt: rehearsal.observedAt,
    firstExecutionSlot: "533311655",
    lastExecutionSlot: "533311878",
    executionObservedAt: execution.observedAt,
    terminalObservedAt: exits.observedAt,
    terminalSlot: exits.contextSlot,
  });
  expect(result.mandates.map((m) => m.expiresAtUnixSeconds)).toEqual(
    exits.mandates.map(({ mandate }) => mandate.terms.expiresAtUnixSeconds),
  );
  expect(
    result.mandates.every((m) => m.templateDurationSeconds === "3600"),
  ).toBeTrue();
  expect(result.scope).toContain("Historical manual");
});

const edits: Record<string, (v: Inputs) => void> = {
  "an altered fee split even if net quotes stay the same": ({ rehearsal: r }) =>
    (r.launch.market.pools[0].protocolFeeRate = "120001"),
  "a substituted immutable pool identity": ({ rehearsal: r }) =>
    (r.launch.market.pools[1].sourceMint = r.launch.market.pools[2].sourceMint),
  "a false local genesis": ({ rehearsal: r }) =>
    (r.genesis = execution.genesisHash),
  "a historical copy taken after execution": ({ rehearsal: r }) =>
    (r.launch.slot = execution.rows.at(-1)!.slot),
  "a copy predating the signed registry": ({ rehearsal: r }) =>
    (r.launch.slot = "533268735"),
  "an observation preceding the rehearsal sample": ({ rehearsal: r }) =>
    (r.observedAt = "2026-12-15T10:20:59.000Z"),
  "an altered rehearsal-only minimum": ({ rehearsal: r }) =>
    (r.rows[0].params.legs[0].minOut = "1899999"),
  "wrong launch inventory": ({ pins: p }) =>
    (p.input.testReservePerSource = "9999999999"),
  "an unrelated approval": ({ execution: e }) =>
    (e.approvalSha256 = "1".repeat(64)),
  "a launch program substitution": ({ execution: e }) =>
    (e.executable.slot = "533262031"),
  "inflated setup fees": ({ execution: e }) =>
    (e.setup[0].feeLamports = "5001"),
  "a substituted setup with a valid-looking signature": ({ execution: e }) =>
    (e.setup[0].signature =
      rehearsal.launch.measured.ownerHistory[4].signature),
  "a stale blockhash context": ({ execution: e }) =>
    (e.rows[0].params.validUntilSlot = e.rows[0].slot),
  "discontinuous state between two same-mandate attempts": ({ execution: e }) =>
    (e.rows[1].preStateDigest = e.rows[1].postStateDigest =
      e.rows[0].preStateDigest),
  "a signed suffix change even though the leg never executed": ({
    execution: e,
  }) => (e.rows[7].params.legs[1].minOut = "474999"),
  "a changed reverted prefix": ({ execution: e }) =>
    (e.rows[2].params.legs[0].amountIn = "999999"),
  "a reclassified failed swap": ({ execution: e }) =>
    (e.rows[3].observedError = "6128"),
  "successful inner swaps presented as a receipt": ({ execution: e }) =>
    (e.rows[2].receipt = e.rows[0].receipt),
  "a lost rollback": ({ execution: e }) =>
    (e.rows[3].postStateDigest = e.rows[5].postStateDigest),
  "a one-unit shift between legs conserving total credit": ({
    execution: e,
  }) => {
    const legs = e.rows[5].receipt!.legs;
    legs[0].credit = "3989994";
    legs[1].credit = "3989983";
  },
  "a coordinated one-unit increase to receipt and terminal proceeds": ({
    execution: e,
    exits: x,
  }) => {
    const receipt = e.rows[0].receipt!;
    x.mandates[0].mandate.accounting.raised =
      receipt.raisedAfter =
      receipt.legs[0].credit =
        "1995000";
  },
  "a shifted immutable floor": ({ exits: x }) =>
    (x.mandates[1].mandate.terms.floors[1].num = "18"),
  "an increased ceiling": ({ exits: x }) =>
    (x.mandates[0].mandate.terms.caps[0] = "3000001"),
  "a lower target": ({ exits: x }) =>
    (x.mandates[2].mandate.terms.target = "3999999"),
  "a looser surplus": ({ exits: x }) =>
    (x.mandates[2].mandate.terms.surplus = "40001"),
  "an impossible draft window": ({ exits: x }) =>
    (x.mandates[2].mandate.terms.expiresAtUnixSeconds = "1"),
  "a terminal source mismatch": ({ exits: x }) =>
    (x.mandates[2].mandate.accounting.spent[1] = "1500000"),
  "a missing cancellation": ({ exits: x }) =>
    (x.mandates[0].cancellation = null),
  "a stale readback": ({ exits: x }) =>
    (x.contextSlot = x.mandates[1].recoveries[2].slot),
  "a recovery using a trade signature": ({ exits: x }) =>
    (x.mandates[2].recoveries[0].signature = execution.rows[2].signature),
  "a one-unit shift conserving aggregate returns": ({ exits: x }) => {
    x.mandates[0].recoveries[0].returned = "999999";
    x.mandates[1].recoveries[0].returned = "100001";
  },
};
for (const [reason, edit] of Object.entries(edits)) {
  test("historical comparison rejects " + reason, () => {
    const copy = structuredClone(inputs);
    edit(copy);
    expect(() => compare(copy)).toThrow();
  });
}
