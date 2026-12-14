import { test, expect } from "bun:test";
import { type Triple } from "@foliocash/contracts";
import {
  defaults,
  withTarget,
  readCash,
  initialLimits,
  mandateTerms,
  operationNonce,
  floorInput,
  floorText,
  freshReferences,
} from "../lib/draft";
import { deadline, units, ratioPreview } from "../lib/format";
import { checkSelected, linkedWallets, selectWallet } from "../lib/session";
import { phase } from "../lib/owner/chain";
import { portfolio, params, mandate, key } from "./fixtures";

test("only the selected, connected, Privy-linked Solana wallet can operate", () => {
  const a = { address: params.owner, name: "Phantom" },
    b = { address: key("second"), name: "Solflare" },
    stranger = { address: key("third"), name: "Other" };
  const eligible = linkedWallets([a, a, b, stranger], [a.address, b.address]);
  expect(eligible).toEqual([a, b]);
  expect(selectWallet(eligible)).toBeNull();
  expect(selectWallet(eligible, undefined, a.address)).toEqual(a);
  expect(selectWallet([b], a.address)).toBeNull();
  expect(selectWallet([b])).toEqual(b);
  expect(selectWallet([], a.address)).toBeNull();
  expect(() =>
    checkSelected({
      address: a.address,
      active: () => false,
      token: async () => null,
      sign: async (b) => b,
    }),
  ).toThrow("changed");
});
test("draft survives sign-in without inventing a balance or adding existing cash", () => {
  const p = portfolio();
  const draft = withTarget(defaults, "892.123456");
  expect(draft.surplus).toBe("8.921234");
  expect(readCash(draft)).toEqual({
    target: "892123456",
    surplus: "8921234",
    maximum: "901044690",
  });
  expect(withTarget({ ...draft, autoSurplus: false }, "100").surplus).toBe(
    draft.surplus,
  );
  const limits = initialLimits(p);
  limits[0] = { ...limits[0], cap: "250.000001" };
  limits[1] = { protected: true, cap: "bad", floor: "bad" };
  limits[2].floor = "2/3";
  const terms = mandateTerms({ ...draft, mode: "complete_only" }, limits, p);
  expect(terms.target).toBe("892123456");
  expect(terms.surplus).toBe("8921234");
  expect(terms.mode).toBe("complete_only");
  expect(terms.caps).toEqual(["250000001", "0", "500000000"]);
  expect(terms.floors).toEqual([
    { num: "19", den: "20" },
    { num: "0", den: "1" },
    { num: "2", den: "3" },
  ]);
  expect(terms.expiresAtUnixSeconds).toBe("1800003600");
  expect(operationNonce()).toMatch(/^[a-f0-9]{32}$/);
  expect(operationNonce()).not.toBe(operationNonce());
});
test("invalid precision, permissive floors, overflows and stale prices block comparison", () => {
  const p = portfolio(),
    limits = initialLimits(p);
  for (const target of [
    "0",
    "-0",
    "00.1",
    "0.0000001",
    "1e3",
    "18446744073709.551616",
  ]) {
    expect(() => readCash({ ...defaults, target })).toThrow();
  }
  expect(() =>
    readCash({
      ...defaults,
      target: "18446744073709.551615",
      surplus: "0.000001",
    }),
  ).toThrow("limit");
  expect(
    readCash({ ...defaults, target: "18446744073709.551615", surplus: "0" })
      .maximum,
  ).toBe("18446744073709551615");
  expect(units("18446744073709551615")).toBe("18,446,744,073,709.551615");
  for (const rate of [
    "0",
    "0.0",
    "01",
    "1e0",
    "0/1",
    "1/0",
    "18446744073709551616/1",
    "0.00000000000000000001",
  ]) {
    expect(() => floorInput(rate)).toThrow();
  }
  expect(floorText(floorInput("1/3"))).toBe("1/3");
  expect(floorInput("0.123456789012345678")).toEqual({
    num: "61728394506172839",
    den: "500000000000000000",
  });
  expect(ratioPreview(floorInput("2/3"))).toBe("≈0.666666");
  expect(ratioPreview(floorInput("1/18446744073709551615"))).toBe("<0.000001");
  expect(floorText(floorInput("0.999999"))).toBe("0.999999");
  const ts = p.references![0].providerUpdatedAt * 1000;
  expect(freshReferences(p.references, ts + 120_000)).toBeTrue();
  expect(freshReferences(p.references, ts + 120_001)).toBeFalse();
  expect(freshReferences(p.references, ts - 1)).toBeFalse();
  expect(() => mandateTerms(defaults, limits, p, ts + 120_001)).toThrow(
    "prices",
  );
  limits[2].cap = "500.000001";
  expect(() => mandateTerms(defaults, limits, p)).toThrow("exceeds");
  const protectedOnly = limits.map((l) => ({
    ...l,
    protected: true,
  })) as Triple<(typeof limits)[0]>;
  expect(() => mandateTerms(defaults, protectedOnly, p)).toThrow(
    "at least one",
  );
});
test("Clock expiry is exclusive and remains derived", () => {
  const m = mandate();
  expect(phase(m, String(BigInt(m.terms.expiresAtUnixSeconds) - 1n))).toBe(
    "active",
  );
  expect(phase(m, m.terms.expiresAtUnixSeconds)).toBe("expired");
  expect(m.accounting.lifecycle).toBe("active");
  m.accounting.lifecycle = "cancelled";
  expect(phase(m, m.terms.expiresAtUnixSeconds)).toBe("cancelled");
  expect(deadline("0")).toBe("1970-01-01 · 00:00:00 UTC");
  expect(deadline("951827696")).toBe("2000-02-29 · 12:34:56 UTC");
  expect(deadline("253402300799")).toBe("9999-12-31 · 23:59:59 UTC");
  expect(deadline("9223372036854775807")).toBe(
    "9223372036854775807 Unix seconds",
  );
});
