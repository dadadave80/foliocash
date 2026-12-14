import { expect, test } from "bun:test";
import {
  SOURCE_INDICES,
  ATA_PROGRAM,
  SYSTEM_PROGRAM,
  CPMM_PROGRAM,
  CPMM_AUTHORITY,
  TOKEN_PROGRAM,
  type AccountMeta,
} from "@foliocash/contracts";
import { create, registry, execute, mandate, key } from "./fixtures";
import {
  sdk,
  deriveAta,
  decodeInstruction,
  verifyMandate,
  verifyRegistry,
} from "../src";

const r = registry(),
  m = mandate(r);
function flags(accounts: AccountMeta[]) {
  return accounts
    .map((a) =>
      a.signer ? (a.writable ? "WS" : "RS") : a.writable ? "W" : "R",
    )
    .join(" ");
}
test("creation binds all 19 positions including canonical protected ATAs", () => {
  const p = structuredClone(create);
  p.terms.caps[1] = "0";
  p.terms.floors[1] = { num: "0", den: "1" };
  p.recipient = p.owner;
  const ix = sdk.buildCreateAndFundInstruction(r, p);
  expect(ix.programAddress).toBe(r.programAddress);
  expect(ix.data.length).toBe(115);
  expect(decodeInstruction(ix.data)).toEqual({
    tag: "create",
    params: { nonceHex: p.nonceHex, terms: p.terms },
  });
  expect(flags(ix.accounts)).toBe("WS R R R W R W R R R R W W R W W R W W");
  expect(ix.accounts.map((a) => a.address)).toEqual([
    p.owner,
    p.planner,
    p.owner,
    r.address,
    m.address,
    r.settlementMint,
    deriveAta(p.owner, r.settlementMint),
    TOKEN_PROGRAM,
    ATA_PROGRAM,
    SYSTEM_PROGRAM,
    ...r.sources.flatMap((s) => [
      s.mint,
      deriveAta(p.owner, s.mint),
      deriveAta(m.address, s.mint),
    ]),
  ]);
  expect(() =>
    sdk.buildCreateAndFundInstruction(r, {
      ...p,
      planner: r.sources[2].sourceVault,
    }),
  ).toThrow();
  expect(() =>
    sdk.buildCreateAndFundInstruction(r, {
      ...p,
      recipient: deriveAta(p.owner, r.sources[0].mint),
    }),
  ).toThrow();
  expect(
    sdk.buildCreateAndFundInstruction(r, { ...p, planner: p.owner }).accounts[1]
      .address,
  ).toBe(p.owner);
});
test("execution preserves signed order and allows intentional stale requests for program tests", () => {
  const p = execute();
  p.legs.reverse();
  p.expectedSequence = "400";
  const ix = sdk.buildExecuteBatchInstruction(r, m, p);
  expect(decodeInstruction(ix.data)).toEqual({ tag: "execute", params: p });
  expect(flags(ix.accounts)).toBe(
    "RS R W W R R R R" + " R W W R W W W".repeat(3),
  );
  expect(ix.accounts.map((a) => a.address)).toEqual([
    m.planner,
    r.address,
    m.address,
    m.recipientAta,
    TOKEN_PROGRAM,
    CPMM_PROGRAM,
    CPMM_AUTHORITY,
    r.settlementMint,
    ...p.legs.flatMap((l) => {
      const s = r.sources[l.sourceIndex];
      return [
        s.mint,
        deriveAta(m.address, s.mint),
        s.pool,
        s.ammConfig,
        s.sourceVault,
        s.settlementVault,
        s.observation,
      ];
    }),
  ]);
  p.legs[1] = p.legs[0];
  expect(() => sdk.buildExecuteBatchInstruction(r, m, p)).toThrow();
});
test("owner-only cancellation and recovery omit all planner and pool dependencies", () => {
  const cancel = sdk.buildCancelInstruction(m);
  expect(cancel.accounts.map((a) => a.address)).toEqual([m.owner, m.address]);
  expect(flags(cancel.accounts)).toBe("RS W");
  expect([...cancel.data]).toEqual([2, 1]);
  for (const i of SOURCE_INDICES) {
    const ix = sdk.buildRecoverInstruction(r, m, i, true),
      mint = r.sources[i].mint;
    expect(flags(ix.accounts)).toBe("WS R R R W W R R R");
    expect(ix.accounts.map((a) => a.address)).toEqual([
      m.owner,
      r.address,
      m.address,
      mint,
      deriveAta(m.address, mint),
      deriveAta(m.owner, mint),
      TOKEN_PROGRAM,
      ATA_PROGRAM,
      SYSTEM_PROGRAM,
    ]);
    expect([...ix.data]).toEqual([3, 1, i, 1]);
  }
  expect(() => sdk.buildRecoverInstruction(r, m, 3 as never, true)).toThrow();
  expect(() => sdk.buildRecoverInstruction(r, m, 0, 1 as never)).toThrow();
});
test("registry initialization is one canonical 749-byte instruction", () => {
  const bootstrap = key("bootstrap-address");
  const ix = sdk.buildInitializeRegistryInstruction(r, bootstrap);
  expect(ix.data.length).toBe(749);
  expect(flags(ix.accounts)).toBe("WS W" + " R".repeat(24));
  expect(ix.accounts.map((a) => a.address)).toEqual([
    bootstrap,
    r.address,
    SYSTEM_PROGRAM,
    TOKEN_PROGRAM,
    ATA_PROGRAM,
    CPMM_PROGRAM,
    CPMM_AUTHORITY,
    r.settlementMint,
    ...r.sources.flatMap((s) => [
      s.mint,
      s.pool,
      s.ammConfig,
      s.sourceVault,
      s.settlementVault,
      s.observation,
    ]),
  ]);
  const alt = sdk.buildInitializeRegistryInstruction(
    { ...r, clientMetadata: { lookupTableAddress: key("table") } },
    bootstrap,
  );
  expect(alt).toEqual(ix);
});
test("each immutable binding and alias is revalidated in the builder", () => {
  for (const patch of [
    { address: key("pda") },
    { bump: (m.bump + 1) % 256 },
    { recipientAta: key("payout") },
    { owner: key("owner") },
    { registryHash: "0".repeat(64) },
    { registryAddress: key("registry") },
    { programAddress: key("program") },
    { planner: m.address },
  ]) {
    expect(() => verifyMandate({ ...m, ...patch }, r)).toThrow();
    expect(() =>
      sdk.buildExecuteBatchInstruction(r, { ...m, ...patch }, execute(1)),
    ).toThrow();
    expect(() =>
      sdk.buildRecoverInstruction(r, { ...m, ...patch }, 0, false),
    ).toThrow();
  }
  for (const patch of [
    { bump: (r.bump + 1) % 256 },
    { registryHash: "0".repeat(64) },
    { address: key("other") },
    { cpmmProgram: key("fake") },
  ]) {
    expect(() => verifyRegistry({ ...r, ...patch } as typeof r)).toThrow();
    expect(() =>
      sdk.buildCreateAndFundInstruction({ ...r, ...patch } as typeof r, create),
    ).toThrow();
  }
});
