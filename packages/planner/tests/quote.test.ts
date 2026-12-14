import { test, expect } from "bun:test";
import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { U64_MAX, TOKEN_PROGRAM, CPMM_PROGRAM } from "@foliocash/contracts";
import { deriveAta } from "@foliocash/sdk";
import {
  assertFresh,
  isOpen,
  loadPools,
  loadSnapshot,
  PlannerError,
  quote,
  validUntilSlot,
  type PoolSnapshot,
} from "../src";
import { contextSlot, marketFixture, units } from "./market";

// Independent assertions mirror the documented Raydium integer rounding rules.
function manual(
  raw: bigint,
  p: PoolSnapshot,
  onInput: boolean,
  creatorEnabled: boolean,
) {
  const d = 1_000_000n;
  const ceil = (x: bigint) => (x + d - 1n) / d;
  const trade = 2500n,
    creator = creatorEnabled ? 1000n : 0n;
  const rate = trade + (onInput ? creator : 0n);
  const combined = ceil(raw * rate);
  const actualInput = raw - combined;
  const gross =
    (actualInput * BigInt(p.settlementReserve)) /
    (BigInt(p.sourceReserve) + actualInput);
  const creatorFee = onInput
    ? (combined * creator) / rate
    : ceil(gross * creator);
  const tradeFee = combined - (onInput ? creatorFee : 0n);
  return {
    amountIn: String(raw),
    netOut: String(gross - (onInput ? 0n : creatorFee)),
    tradeFee: String(tradeFee),
    protocolFee: String((tradeFee * 120_000n) / d),
    fundFee: String((tradeFee * 40_000n) / d),
    creatorFee: String(creatorFee),
    creatorFeeSide: onInput ? ("source" as const) : ("settlement" as const),
  };
}

test("all fee directions and disabled fees agree with independent integer boundaries", async () => {
  for (const feeOn of [0, 1, 2] as const)
    for (const creator of [true, false]) {
      const m = await marketFixture({ feeOn, creator }).load();
      for (const [i, p] of m.pools.entries()) {
        const onInput =
          feeOn === 0 || (feeOn === 1 && i !== 1) || (feeOn === 2 && i === 1);
        expect(p.sourceReserve).toBe(
          units([5_000_000n, 1_000_000n, 5_000n][i]),
        );
        expect(p.sourceAccrued).toEqual({
          protocol: "500",
          fund: "500",
          creator: "500",
        });
        expect(p.settlementAccrued).toEqual({
          protocol: "1234",
          fund: "1234",
          creator: "1234",
        });
        for (const input of [
          1n,
          2n,
          285n,
          286n,
          400n,
          401n,
          1234567n,
          9_007_199_254_740_993n,
        ]) {
          expect(quote(p, String(input))).toEqual(
            manual(input, p, onInput, creator),
          );
        }
      }
    }
});
test("the raw vault balance never substitutes for effective reserves", async () => {
  const { pools } = await marketFixture({
    reserves: ["5000", "1000000", "5000"],
  }).load();
  const p = pools[0];
  expect(quote(p, "5000").netOut).toBe("2496");
  expect(quote(p, "5000").netOut).not.toBe(
    String((4987n * 8702n) / (6500n + 4987n)),
  );
  for (const patch of [
    { tradeFeeRate: "1000000" },
    { protocolFeeRate: "960001" },
    { sourceBalance: "0" },
    { creatorFeeRate: "999999", enableCreatorFee: true },
    { settlementReserve: "1" },
    { creatorFeeShareRate: "1000001" },
    { sourceReserve: "01" },
    { feeOn: 3 as never },
  ])
    expect(() => quote({ ...p, ...patch }, "10")).toThrow(PlannerError);
  expect(() => quote(p, String(U64_MAX))).toThrow(PlannerError);
  expect(() => quote(p, 1 as never)).toThrow();
  expect(isOpen({ ...p, status: 4 }, "10000")).toBe(false);
  expect(isOpen({ ...p, openTime: "101" }, "100")).toBe(false);
  expect(isOpen({ ...p, openTime: "101" }, "101")).toBe(true);
});

test("one coherent read binds the exact slot, inventory, Clock and all listed pools", async () => {
  const f = marketFixture({ funded: true });
  const m = await f.load();
  expect(f.calls).toEqual(["genesis", "accounts"]);
  expect(m.snapshot.contextSlot).toBe(contextSlot);
  expect(validUntilSlot(m)).toBe("9007199254741068");
  expect(m.snapshot.referenceObservationIds).toEqual(
    m.references.map((r) => r.id),
  );
  expect(m.mandate?.address).toBe(f.mandate.address);
  expect(m.balances).toEqual([units(500n), units(500n), units(500n)]);
  assertFresh(m, m.snapshot.fetchedAt + 5000);
  expect(() => assertFresh(m, m.snapshot.fetchedAt + 5001)).toThrow(
    PlannerError,
  );
  const edited = structuredClone(m);
  edited.pools[1].tradeFeeRate = "5";
  expect(() => assertFresh(edited)).toThrow(PlannerError);
  const other = await marketFixture({
    funded: true,
    prices: ["2", "4", "0.00002"],
  }).load();
  expect(() => assertFresh({ ...m, references: other.references })).toThrow(
    PlannerError,
  );
  expect(() => assertFresh({ ...m, balances: ["1", "2", "3"] })).toThrow(
    PlannerError,
  );
  await expect(
    loadSnapshot({ ...f.input, minContextSlot: "9007199254740994" }),
  ).rejects.toThrow(PlannerError);
});
test("bootstrap inspects actual pools without a registry account, trading requires it", async () => {
  const f = marketFixture();
  f.records.delete(f.registry.address);
  f.records.delete(f.registry.programAddress);
  const before = await loadPools(f.input.rpc, f.registry);
  expect(before.pools).toHaveLength(3);
  expect(before.contextSlot).toBe(contextSlot);
  await expect(f.load()).rejects.toThrow(PlannerError);
});
test("pool, owner, program, direction, vault authority, mint and Clock substitutions fail closed", async () => {
  const f = marketFixture({ funded: true }),
    s = f.registry.sources[0];
  const changes: [string, number][] = [
    [s.pool, 0],
    [s.pool, 8],
    [s.pool, 72],
    [s.pool, 168],
    [s.pool, 232],
    [s.pool, 296],
    [s.pool, 328],
    [s.pool, 331],
    [s.pool, 389],
    [s.pool, 390],
    [s.ammConfig, 8],
    [s.ammConfig, 10],
    [s.ammConfig, 9],
    [s.sourceVault, 32],
    [s.settlementVault, 0],
    [s.settlementVault, 72],
    [s.settlementVault, 108],
    [s.settlementVault, 129],
    [s.mint, 44],
    [s.mint, 46],
    [s.observation, 0],
    [s.observation, 11],
    [s.observation, 8],
    [f.registry.address, 42],
    [SYSVAR_CLOCK_PUBKEY.toBase58(), 0],
    [f.mandate.address, 218],
  ];
  for (const [address, offset] of changes) {
    const account = f.records.get(address)!;
    account.data[offset] ^= 255;
    await expect(f.load()).rejects.toThrow(PlannerError);
    account.data[offset] ^= 255;
  }
  for (const address of [
    s.pool,
    s.mint,
    s.observation,
    s.ammConfig,
    s.sourceVault,
    s.settlementVault,
    f.registry.address,
  ]) {
    const account = f.records.get(address)!;
    const owner = account.owner;
    account.owner = f.owner;
    await expect(f.load()).rejects.toThrow(PlannerError);
    account.owner = owner;
    account.contextSlot = "5";
    await expect(f.load()).rejects.toThrow(PlannerError);
    account.contextSlot = contextSlot;
  }
  for (const address of [
    f.registry.programAddress,
    TOKEN_PROGRAM,
    CPMM_PROGRAM,
  ]) {
    const a = f.records.get(address)!;
    a.executable = false;
    await expect(f.load()).rejects.toThrow(PlannerError);
    a.executable = true;
  }
  f.records.delete(deriveAta(f.mandate.address, s.mint));
  await expect(f.load()).rejects.toThrow(PlannerError);
});
test("a genuinely absent wallet ATA is zero inventory, while unavailable chain reads stay unknown", async () => {
  const f = marketFixture();
  f.records.delete(deriveAta(f.owner, f.registry.sources[0].mint));
  expect((await f.load()).balances[0]).toBe("0");
  f.input.rpc.assertDevnet = async () => {
    throw Error("secret http endpoint");
  };
  await expect(f.load()).rejects.toThrow(/devnet accounts/);
});
