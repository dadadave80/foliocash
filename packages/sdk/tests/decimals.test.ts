import { expect, test } from "bun:test";
import { U64_MAX } from "@foliocash/contracts";
import { formatUnits, minimumReceipt, parseUnits } from "../src";

test("exact human amounts and maximum u64", () => {
  expect(parseUnits("18446744073709.551615")).toBe(String(U64_MAX));
  expect(parseUnits("0.000001")).toBe("1");
  expect(parseUnits("2.0")).toBe("2000000");
  expect(formatUnits("1000000")).toBe("1");
  expect(formatUnits("1")).toBe("0.000001");
  expect(parseUnits("3", 0)).toBe("3");
  expect(formatUnits("999", 0)).toBe("999");
  for (const x of [
    "1e6",
    "-0",
    "-0.1",
    " 1",
    "+4",
    "0.0000000",
    "1.2345678",
    "18446744073709.551616",
    "001.0",
    "2.",
    "",
    1n,
    0.23,
    NaN,
  ]) {
    expect(() => parseUnits(x as string)).toThrow();
  }
  for (const x of ["-1", "1.0", "1e3", "01", "18446744073709551616", 1n, 1])
    expect(() => formatUnits(x as string)).toThrow();
});
test("deterministic round trips for 0–18 decimal scales", () => {
  let x = 8237498723498729844n;
  for (let i = 0; i < 256; i++) {
    x = (x * 6364136223846793005n + 1442695040888963407n) & U64_MAX;
    const decimals = i % 19;
    expect(parseUnits(formatUnits(String(x), decimals), decimals)).toBe(
      String(x),
    );
  }
});
test("minimum receipt is the least integral credit satisfying the rational floor", () => {
  const floor = { num: "2", den: "3" };
  expect(minimumReceipt("3", floor)).toBe("2");
  expect(minimumReceipt("2", floor)).toBe("2");
  expect(minimumReceipt("1", { num: "0", den: "1" })).toBe("0");
  const max = String(U64_MAX);
  expect(minimumReceipt(max, { num: max, den: max })).toBe(max);
  expect(() => minimumReceipt(max, { num: max, den: "1" })).toThrow();
  expect(() => minimumReceipt("1", { num: "1", den: "0" })).toThrow();
  for (let i = 1n; i < 64n; i++) {
    const amount = U64_MAX - i,
      div = 2n * i + 1n;
    const q = BigInt(
      minimumReceipt(String(amount), { num: String(i), den: String(div) }),
    );
    expect(q * div >= amount * i && (q - 1n) * div < amount * i).toBe(true);
  }
});
