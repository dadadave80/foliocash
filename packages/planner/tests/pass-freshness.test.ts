import { expect, test } from "bun:test";
import type { MultipleAccounts } from "@foliocash/sdk";
import { assertFresh, loadSnapshot } from "../src";
import { contextSlot, marketFixture } from "./market";
import { series } from "./references";

function grouped(
  readStartedAt: number,
  edit?: (batch: MultipleAccounts) => void,
) {
  const { input } = marketFixture({ funded: true });
  const read = input.rpc.getMultipleAccounts;
  input.rpc.getMultipleAccounts = async (...args) => {
    const batch = { ...(await read(...args)), readStartedAt };
    edit?.(batch);
    return batch;
  };
  return input;
}

test("a reused read expires five seconds after its original start", async () => {
  const start = Date.now() - 1_000;
  const market = await loadSnapshot(grouped(start));
  expect(market.snapshot.fetchedAt).toBe(start);
  expect(() => assertFresh(market, start + 5_000)).not.toThrow();
  expect(() => assertFresh(market, start + 5_001)).toThrow(/expired/);
  await expect(loadSnapshot(grouped(Date.now() - 5_001))).rejects.toMatchObject(
    {
      code: "SNAPSHOT_STALE",
    },
  );

  const direct = marketFixture();
  const before = Date.now();
  expect((await direct.load()).snapshot.fetchedAt).toBeGreaterThanOrEqual(
    before,
  );
});

test("invalid or future pass times cannot refresh the original read", async () => {
  const now = Date.now();
  for (const value of [
    -1,
    now - 0.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    now + 60_000,
    null,
    String(now),
  ]) {
    await expect(loadSnapshot(grouped(value as number))).rejects.toMatchObject({
      code: "MARKET_UNAVAILABLE",
    });
  }
});

test("a fresh pass cannot repair incomplete accounts, mixed slots or stale references", async () => {
  const now = Date.now();
  for (const edit of [
    ({ accounts }: MultipleAccounts) => accounts.pop(),
    ({ accounts }: MultipleAccounts) => {
      accounts[0] = null;
    },
    ({ accounts }: MultipleAccounts) => {
      accounts[1]!.contextSlot = String(BigInt(contextSlot) + 1n);
    },
    ({ accounts }: MultipleAccounts) => {
      [accounts[1], accounts[2]] = [accounts[2], accounts[1]];
    },
  ]) {
    await expect(loadSnapshot(grouped(now, edit))).rejects.toMatchObject({
      code: "MARKET_UNAVAILABLE",
    });
  }
  const input = grouped(now);
  await expect(
    loadSnapshot({ ...input, references: input.references.slice(1) }),
  ).rejects.toMatchObject({
    code: "REFERENCE_MISSING",
  });
  const mints = input.registry.sources.map((s) => s.mint);
  await expect(
    loadSnapshot({
      ...input,
      references: series(mints, undefined, now - 121_000),
    }),
  ).rejects.toMatchObject({
    code: "REFERENCE_STALE",
  });

  const market = await loadSnapshot({
    ...input,
    references: series(mints, undefined, now - 116_000),
  });
  expect(() => assertFresh(market, now + 5_000)).toThrow(/CoinGecko/);
});
