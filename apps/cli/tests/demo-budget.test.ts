import { expect, test } from "bun:test";
import { U64_MAX } from "@foliocash/contracts";
import { CliError } from "../src/common";
import { demoBudget, requireDemoBudget } from "../src/demo-budget";

const costs = {
  networkFee: 5_000n,
  recordRent: 100_000n,
  ataRent: 11_000n,
  walletRent: 7_000n,
};

test("even one funded source reserves three recoveries and a cancellation", () => {
  for (const [caps, owner] of [
    [1, 180_000n],
    [2, 191_000n],
    [3, 202_000n],
  ] as const) {
    expect(demoBudget(caps, false, costs)).toEqual({
      owner,
      payer: 10_000n,
      total: owner + 10_000n,
      ownerBalance: owner + 7_000n,
      payerBalance: 17_000n,
    });
  }
  // Lower owner fees do not reduce either two-signature allowance.
  expect(demoBudget(1, true, { ...costs, networkFee: 1_000n })).toEqual({
    owner: 160_000n,
    payer: 20_000n,
    total: 180_000n,
    ownerBalance: 167_000n,
    payerBalance: 27_000n,
  });
});

test("the spending limit and each wallet's retained rent are independent", () => {
  const allowance = demoBudget(3, true, costs);
  const { total, ownerBalance, payerBalance } = allowance;
  const require = (limit: bigint, owner: bigint, payer: bigint) =>
    requireDemoBudget(allowance, limit, owner, payer);
  expect(() => require(total, ownerBalance, payerBalance)).not.toThrow();
  expect(() => require(total - 1n, U64_MAX, U64_MAX)).toThrow(
    /--budget-lamports/,
  );
  expect(() => require(U64_MAX, ownerBalance - 1n, U64_MAX)).toThrow(/owner/);
  expect(() => require(U64_MAX, U64_MAX, payerBalance - 1n)).toThrow(
    /fee payer/,
  );
  for (const invalid of [-1n, 0n, U64_MAX + 1n]) {
    expect(() => require(invalid, ownerBalance, payerBalance)).toThrow(
      CliError,
    );
    expect(() => require(total, invalid, payerBalance)).toThrow(CliError);
    expect(() => require(total, ownerBalance, invalid)).toThrow(CliError);
  }
});

test("the demo rejects invalid caps, noncanonical amounts and excessive signature fees", () => {
  for (const caps of [0, -1, 1.5, 4, NaN, Infinity])
    expect(() => demoBudget(caps, false, costs)).toThrow(CliError);
  expect(() => demoBudget(1, undefined as never, costs)).toThrow(CliError);
  for (const key of Object.keys(costs)) {
    for (const invalid of [0n, -1n, U64_MAX + 1n, 5_000, "5000", undefined]) {
      expect(() => demoBudget(1, false, { ...costs, [key]: invalid })).toThrow(
        CliError,
      );
    }
  }
  expect(() => demoBudget(1, false, { ...costs, networkFee: 5_001n })).toThrow(
    /fee limit/,
  );
});

test("the exact u64 total fits, while any overflowing cost or retained balance fails", () => {
  const edge = {
    networkFee: 1n,
    ataRent: 1n,
    walletRent: 1n,
    recordRent: U64_MAX - 10_010n,
  };
  const allowance = demoBudget(1, false, edge);
  expect(allowance.total).toBe(U64_MAX);
  expect(allowance.owner).toBe(U64_MAX - 10_000n);
  expect(() =>
    requireDemoBudget(
      allowance,
      U64_MAX,
      allowance.ownerBalance,
      allowance.payerBalance,
    ),
  ).not.toThrow();
  for (const change of [
    { recordRent: edge.recordRent + 1n },
    { recordRent: U64_MAX },
    { ataRent: U64_MAX },
    { walletRent: 10_001n },
    { recordRent: 1n, walletRent: U64_MAX - 9_999n },
  ]) {
    expect(() => demoBudget(1, false, { ...edge, ...change })).toThrow(
      /lamport range/,
    );
  }
});
