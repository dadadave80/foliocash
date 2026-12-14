import { test, expect } from "bun:test";
import { z } from "zod";
import { base58, hex } from "@scure/base";
import * as c from "../src";
import f from "../../../test-vectors/wire/v1.json";
import schema from "../../../config/devnet.schema.json";

const m = c.decodeMandate(f.mandate, hex.decode(f.accounts.active));
const reg = c.decodeRegistry(f.registry, hex.decode(f.accounts.registry));
test("all wire lengths, negative corpus and roundtrips", () => {
  for (const data of Object.values(f.instructions)) {
    const bytes = hex.decode(data);
    const ix = c.decodeInstruction(bytes);
    const actual =
      ix.tag === "create"
        ? c.encodeCreate(ix.params)
        : ix.tag === "execute"
          ? c.encodeExecute(ix.params)
          : ix.tag === "cancel"
            ? c.encodeCancel()
            : ix.tag === "recover"
              ? c.encodeRecover(ix.sourceIndex, ix.closeEmpty)
              : c.encodeInitialize(ix.payload);
    expect(hex.encode(actual)).toBe(data);
    for (let i = 0; i < bytes.length; i++)
      expect(() => c.decodeInstruction(bytes.slice(0, i))).toThrow();
    expect(() => c.decodeInstruction(Uint8Array.from([...bytes, 0]))).toThrow();
  }
  for (const x of Object.values(f.invalid))
    expect(() => c.decodeInstruction(hex.decode(x))).toThrow();
  expect(
    c.decodeInstruction(hex.decode(f.instructions.createMinTime)),
  ).toMatchObject({
    params: { terms: { expiresAtUnixSeconds: "-9223372036854775808" } },
  });
});
test("mandate retention and accounting constraints", () => {
  for (const k of ["active", "completed", "cancelled"] as const) {
    const x = c.decodeMandate(f.mandate, hex.decode(f.accounts[k]));
    expect(x.accounting.lifecycle).toBe(k);
    expect(x.accounting.sequence).toBe(String(c.U64_MAX));
    expect(x.nonceHex).toBe(m.nonceHex);
    expect(hex.encode(c.encodeMandate(x))).toBe(f.accounts[k]);
    expect(() =>
      c.decodeMandate(f.mandate, hex.decode(f.accounts[k] + "00")),
    ).toThrow();
  }
  expect(() =>
    c.encodeMandate({ ...m, accounting: { ...m.accounting, raised: "100" } }),
  ).toThrow();
  expect(() =>
    c.encodeMandate({
      ...m,
      accounting: { ...m.accounting, spent: ["0", "1", "0"] },
    }),
  ).toThrow();
});
test("strict runtime types resist unknown keys, prototype enum names and number coercion", () => {
  for (const s of [
    0,
    2.5,
    -1,
    1e21,
    1n,
    "1e6",
    "-0",
    "00",
    "+2",
    "1.0",
    "18446744073709551616",
    "1\n",
    null,
  ]) {
    expect(c.U64Schema.safeParse(s).success).toBe(false);
  }
  for (const mode of ["toString", "constructor", "__proto__", 1, null]) {
    expect(() =>
      c.encodeCreate({
        nonceHex: m.nonceHex,
        terms: { ...m.terms, mode: mode as never },
      }),
    ).toThrow();
    expect(() =>
      c.encodeExecute({
        expectedSequence: "0",
        validUntilSlot: "0",
        kind: mode as never,
        legs: [{ amountIn: "1", minOut: "0", sourceIndex: 1 }],
      }),
    ).toThrow();
  }
  for (const x of ["-0", "9223372036854775808", "-9223372036854775809", "-01"])
    expect(c.I64Schema.safeParse(x).success).toBe(false);
  expect(c.MandateTermsSchema.safeParse({ ...m.terms, extra: 1 }).success).toBe(
    false,
  );
  expect(
    c.MandateTermsSchema.safeParse({ ...m.terms, target: String(c.U64_MAX) })
      .success,
  ).toBe(false);
  expect(
    c.MandateViewSchema.safeParse({
      ...m,
      owner: "111111111111111111111111111111111",
    }).success,
  ).toBe(false);
});
test("devnet configuration, shared config, registry aliases and metadata-independent hash", () => {
  expect<unknown>(z.toJSONSchema(c.DevnetConfigSchema)).toEqual(schema);
  const config: c.DevnetConfig = {
    genesisHash: c.DEVNET_GENESIS_HASH,
    registry: reg,
    planner: m.planner,
  };
  expect(c.DevnetConfigSchema.parse(config)).toEqual(config);
  expect(
    c.DevnetConfigSchema.safeParse({ ...config, genesisHash: "mainnet" })
      .success,
  ).toBe(false);
  expect(hex.encode(c.encodeRegistry(reg))).toBe(f.accounts.registry);
  expect(
    c.verifyRegistryHash({
      ...reg,
      clientMetadata: { label: "optional", lookupTableAddress: m.owner },
    }),
  ).toBe(true);
  expect(c.verifyRegistryHash({ ...reg, registryHash: "0".repeat(64) })).toBe(
    false,
  );
  const bad = structuredClone(reg);
  bad.sources[1].pool = bad.sources[0].sourceVault;
  expect(c.RegistryViewSchema.safeParse(bad).success).toBe(false);
  expect(
    c.RegistryViewSchema.safeParse({ ...reg, cpmmAuthority: m.owner }).success,
  ).toBe(false);
  expect<string>(reg.cpmmAuthority).toBe(f.authority);
});
test("the protocol and implementations agree on every stable rejection code", async () => {
  const root = import.meta.dir + "/../../../";
  const table = await Bun.file(root + "docs/protocol-v1.md").text();
  const source = (
    await Promise.all(
      ["mandate-core/src/types", "mandate-wire/src/error"].map((path) =>
        Bun.file(root + "crates/" + path + ".rs").text(),
      ),
    )
  ).join("\n");
  const pairs = [...table.matchAll(/\| (6\d{3}) \| (\w+) \|/g)].map(
    ([, n, name]) => [n, name],
  );
  expect(pairs.length).toBe(76);
  expect(c.PROGRAM_ERRORS).toEqual(Object.fromEntries(pairs));
  for (const [n, name] of pairs)
    expect(source).toContain(name + " = " + n + ",");
});
const signature = base58.encode(new Uint8Array(64).fill(42));
const signed = {
  createdAt: 1,
  updatedAt: 3,
  signature,
  blockhash: f.mandate,
  lastValidBlockHeight: "8",
};
const broadcast = { ...signed, submittedAt: 2 };
const progress = { ...broadcast, stage: "confirmed", slot: "6" };
const receipt = {
  signature,
  slot: "6",
  mandate: m.address,
  kind: "complete",
  sequenceBefore: "1",
  sequenceAfter: "2",
  raisedBefore: "4",
  raisedAfter: "104",
  legs: [{ sourceIndex: 2, debit: "4", credit: "100" }],
};
const snapshot = {
  id: "s",
  contextSlot: "3",
  accountDigest: f.registryHash,
  fetchedAt: 1,
  registryHash: f.registryHash,
  referenceObservationIds: ["ref"],
};
const attempt = {
  mandate: m.address,
  kind: "complete",
  expectedSequence: "1",
  validUntilSlot: "10",
  snapshot,
  legs: [
    { sourceIndex: 2, amountIn: "4", minOut: "99" },
    { sourceIndex: 0, amountIn: "1", minOut: "0" },
  ],
  progress,
  receipt,
};
test("receipt must be a signed prefix with exact sequence and cash delta", () => {
  expect<unknown>(c.AttemptStatusSchema.parse(attempt)).toEqual(attempt);
  for (const patch of [
    { raisedAfter: "105" },
    { sequenceAfter: "3" },
    { sequenceBefore: "0" },
    { kind: "partial" },
    { slot: "7" },
    { mandate: f.program },
    { legs: [{ sourceIndex: 0, debit: "1", credit: "100" }] },
  ]) {
    expect(
      c.AttemptStatusSchema.safeParse({
        ...attempt,
        receipt: { ...receipt, ...patch },
      }).success,
    ).toBe(false);
  }
  for (const p of [
    { stage: "created", createdAt: 1, updatedAt: 1 },
    { stage: "prepared", ...signed },
    { stage: "submitted", ...broadcast },
    {
      stage: "unknown",
      ...broadcast,
      error: {
        code: "OUTCOME_UNKNOWN",
        message: "Await reconciliation",
        retryable: false,
      },
    },
    {
      stage: "failed",
      createdAt: 1,
      updatedAt: 1,
      error: { code: "STALE", message: "Sequence advanced", retryable: false },
    },
  ]) {
    expect(
      c.AttemptStatusSchema.safeParse({
        ...attempt,
        progress: p,
        receipt: null,
      }).success,
    ).toBe(true);
    expect(
      c.AttemptStatusSchema.safeParse({ ...attempt, progress: p }).success,
    ).toBe(false);
  }
  expect(
    c.ProgressSchema.safeParse({ ...broadcast, stage: "unknown" }).success,
  ).toBe(false);
  expect(
    c.GrantStatusSchema.safeParse({
      idempotencyKey: "claim",
      owner: m.owner,
      registryHash: f.registryHash,
      sourceAmounts: ["1", "2", "3"],
      lamports: "1",
      progress,
    }).success,
  ).toBe(true);
});
test("reference and search uncertainty never become invented zeroes or a feasible shortfall", () => {
  const ref = {
    mappingVersion: "v1",
    sourceMint: reg.sources[0].mint,
    referenceMint: m.owner,
    priceUsdDecimal: "0.0000000000001",
    factorNum: "1".repeat(128),
    factorDen: "3",
    providerUpdatedAt: 2,
    fetchedAt: 3000,
    endpoint: "https://example.invalid/price",
  };
  expect(c.ReferenceObservationSchema.parse(ref)).toEqual(ref);
  for (const priceUsdDecimal of ["0", "0.000", "1e-8", 1, "+1"])
    expect(
      c.ReferenceObservationSchema.safeParse({ ...ref, priceUsdDecimal })
        .success,
    ).toBe(false);
  const unknown: c.PlanningResult = {
    feasibility: "unknown",
    candidates: [],
    reasons: ["no quote"],
    snapshot: null,
    evaluated: 0,
    elapsedMs: 1,
    searchTruncated: true,
  };
  expect(c.PlanningResultSchema.parse(unknown)).toEqual(unknown);
  expect(
    c.PlanningResultSchema.safeParse({
      ...unknown,
      feasibility: "no_plan_found",
    }).success,
  ).toBe(false);
  expect(
    c.CandidatePlanSchema.safeParse({
      id: "s",
      requiredCash: "3",
      kind: "complete",
      legs: attempt.legs,
      quotedNet: "2",
      benchmarkCostDecimal: "-1.2",
      feasibility: "feasible",
      reasons: [],
      snapshotId: "s",
      searchTruncated: false,
    }).success,
  ).toBe(false);
});
