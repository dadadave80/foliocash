import { expect, test } from "bun:test";
import { TOKEN_PROGRAM, type MandateView } from "@foliocash/contracts";
import execution from "../../artifacts/devnet/execution.json";
import exits from "../../artifacts/devnet/owner-exits.json";
import demo from "../../artifacts/devnet/cli.json";
import { fixedVaultHistory } from "../evidence/fixed-vaults";
import { launchPins } from "../program-tests/launch-copy";
import { checkDemoFile } from "../verify-cli-journey";
import { ownerExitPlan } from "../verify-owner-exits";

const {
  launch: { config, budget, report },
} = await launchPins();
const r = config.registry;
const {
  rows,
  exits: { mandates },
} = ownerExitPlan(config, budget, report.costs, execution, exits);
const {
  record: { cli },
} = checkDemoFile(demo, report.costs);

// Only the vault rows are synthetic here. The history checker runs after
// signatures, token identities and traces have already been authenticated.
function history(m: MandateView) {
  const { observe, finish } = fixedVaultHistory(m, r);
  function step(
    row: Pick<(typeof rows)[number], "params" | "receipt">,
    before: string[],
    after = before,
  ) {
    const balances = (amounts: string[]) =>
      amounts.map((amount, i) => ({
        accountIndex: String(i + 3),
        owner: m.address,
        mint: r.sources[row.params.legs[i].sourceIndex].mint,
        programId: TOKEN_PROGRAM,
        uiTokenAmount: { amount, decimals: "6" },
      }));
    observe(
      {
        err: row.receipt
          ? null
          : { InstructionError: ["2", { Custom: "6110" }] },
        preTokenBalances: balances(before),
        postTokenBalances: balances(after),
      },
      row.params,
      row.receipt ?? undefined,
    );
  }
  return { step, finish };
}

test("Patient stale replay must retain exactly one million after the two-million-unit fill", () => {
  const { mandate, recoveries } = mandates[0],
    { step, finish } = history(mandate);
  step(rows[0], ["3000000"], ["1000000"]);
  for (const altered of ["0", "999999", "1000001", "3000000"])
    expect(() => step(rows[1], [altered])).toThrow("FIXED_VAULT_BALANCE");
  step(rows[1], ["1000000"]);
  finish(recoveries);
  const changed = structuredClone(recoveries);
  changed[0].returned = "1000001";
  expect(() => finish(changed)).toThrow("FIXED_VAULT_RETURN");
});

test("CLI stale replay cannot show even one remaining unit after a complete source debit", () => {
  const m = structuredClone(mandates[0].mandate);
  m.address = cli.mandate;
  m.terms.caps = ["3000000", "3000000", "0"];
  m.accounting.spent = ["3000000", "0", "0"];
  m.accounting.raised = cli.fills[0].raisedAfter;
  const params = structuredClone(rows[0].params);
  params.legs[0].amountIn = "3000000";
  params.legs[0].minOut = "2850000";
  const { step, finish } = history(m);
  step({ params, receipt: cli.fills[0] }, ["3000000"], ["0"]);
  const stale = { params, receipt: null };
  expect(() => step(stale, ["1"])).toThrow("FIXED_VAULT_BALANCE");
  step(stale, ["0"]);
  finish(cli.recoveries);
  expect(() => finish(cli.recoveries.slice(1))).toThrow("FIXED_VAULT_HISTORY");
});

test("Complete failures preserve full starting balances even after a successful inner swap", () => {
  const { mandate, recoveries } = mandates[1],
    { step, finish } = history(mandate);
  for (const row of [rows[2], rows[3]]) {
    expect(() => step(row, ["4100000", "2099999"])).toThrow(
      "FIXED_VAULT_BALANCE",
    );
    step(row, ["4100000", "2100000"]);
  }
  expect(() => step(rows[4], ["100000"])).toThrow("FIXED_VAULT_BALANCE");
  step(rows[4], ["4100000"]);
  step(
    rows[5],
    ["4100000", "4100000", "2100000"],
    ["100000", "100000", "50000"],
  );
  finish(recoveries);
});

test("the authenticated prefix leaves the skipped source untouched and binds the ultimate returns", () => {
  const { mandate, recoveries } = mandates[2],
    { step, finish } = history(mandate);
  expect(() =>
    step(rows[7], ["2100000", "600000"], ["75000", "600000"]),
  ).toThrow("FIXED_VAULT_SEQUENCE");
  step(rows[6], ["1600000", "1100000"], ["600000", "100000"]);
  expect(() =>
    step(rows[7], ["2100000", "600000"], ["75000", "100000"]),
  ).toThrow("FIXED_VAULT_BALANCE");
  step(rows[7], ["2100000", "600000"], ["75000", "600000"]);
  finish(recoveries);
});
