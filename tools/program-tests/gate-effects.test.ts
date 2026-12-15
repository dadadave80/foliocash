import { expect, test } from "bun:test";
import { ComputeBudgetProgram, PublicKey } from "@solana/web3.js";
import {
  CPMM_PROGRAM,
  TOKEN_PROGRAM,
  type ExecuteBatchParams,
  type MandateView,
} from "@foliocash/contracts";
import {
  buildExecuteBatchInstruction,
  buildTransaction,
  decodeMandate,
  decodeRegistry,
  deriveAta,
  type SimulationResult,
} from "@foliocash/sdk";
import vectors from "../../test-vectors/wire/v1.json";
import { cases } from "./gate-input";
import {
  checkExecutionEffects,
  checkSimulation,
  checkTrace,
  resultFor,
  type Confirmed,
} from "./gate-evidence";

// Public codec fixtures and unsigned messages only.
const r = decodeRegistry(
  vectors.registry,
  Buffer.from(vectors.accounts.registry, "hex"),
);
const m: MandateView = decodeMandate(
  vectors.mandate,
  Buffer.from(vectors.accounts.active, "hex"),
);
m.terms.mode = "patient";
m.terms.caps = ["70", "70", "70"];
m.terms.floors = [
  { num: "2", den: "3" },
  { num: "2", den: "3" },
  { num: "2", den: "3" },
];
m.accounting.sequence = "0";
const first: ExecuteBatchParams = {
  kind: "partial",
  expectedSequence: "0",
  validUntilSlot: "105",
  legs: [{ sourceIndex: 0, amountIn: "31", minOut: "20" }],
};
const second = { sourceIndex: 1 as const, amountIn: "31", minOut: "20" };
const folio = "Program " + r.programAddress;
const dex = "Program " + CPMM_PROGRAM;
const token = "Program " + TOKEN_PROGRAM;
const budget = "Program " + ComputeBudgetProgram.programId.toBase58();
const enter = folio + " invoke [1]";
const success = folio + " success";
const swap = [
  dex + " invoke [2]",
  "Program data: AQIDBA==",
  token + " invoke [3]",
  token + " success",
  dex + " success",
];
function receipt(p: ExecuteBatchParams, credits: bigint[], pre = m) {
  const buf = Buffer.alloc(58 + 17 * credits.length);
  buf.write("FLCRCP01");
  buf.set(new PublicKey(pre.address).toBytes(), 8);
  buf.writeBigUInt64LE(BigInt(pre.accounting.sequence), 40);
  buf.writeBigUInt64LE(BigInt(pre.accounting.raised), 48);
  buf[56] = p.kind === "complete" ? 1 : 0;
  buf[57] = credits.length;
  credits.forEach((credit, i) => {
    const off = 58 + 17 * i;
    buf[off] = p.legs[i].sourceIndex;
    buf.writeBigUInt64LE(BigInt(p.legs[i].amountIn), off + 1);
    buf.writeBigUInt64LE(credit, off + 9);
  });
  return "Program data: " + buf.toString("base64");
}
function simulation(p = first, credits = [21n], pre = m): SimulationResult {
  return {
    contextSlot: "104",
    unitsConsumed: "400000",
    err: null,
    logs: [
      budget + " invoke [1]",
      budget + " success",
      budget + " invoke [1]",
      budget + " success",
      enter,
      ...credits.flatMap(() => swap),
      receipt(p, credits, pre),
      success,
    ],
  };
}

test("only a single top-level receipt after paired Raydium calls counts", () => {
  const event = receipt(first, [21n]);
  const check = (logs: string[]) =>
    checkTrace(cases[0], r.programAddress, null, logs);
  expect(check([enter, ...swap, event, success])?.raisedAfter).toBe("21");
  for (const logs of [
    [enter, swap[0], event, ...swap.slice(1), success],
    [enter, ...swap, success, event],
    [enter, ...swap, event, event, success],
    [enter, ...swap, event + " AQIDBA==", success],
    [enter, event, ...swap, success],
    [enter, swap[0], swap[2], swap[4], swap[3], event, success],
    [enter, swap[0], token + " invoke [4]", swap[3], swap[4], event, success],
    [enter, ...swap, event, success, enter, success],
    [enter, ...swap, event, success, swap[4]],
    [enter, ...swap, event, success, "Log truncated"],
    [...swap, enter, event, success],
  ])
    expect(() => check(logs)).toThrow();
});

test("a Complete shortfall must reject outside both successful swaps", () => {
  const fail = " failed: custom program error: 0x" + 6128n.toString(16);
  const err = { InstructionError: ["2", { Custom: "6128" }] };
  const check = (logs: string[]) =>
    checkTrace(cases[2], r.programAddress, err, logs);
  expect(check([enter, ...swap, ...swap, folio + fail])).toBeUndefined();
  for (const logs of [
    [enter, ...swap, folio + fail, ...swap],
    [enter, ...swap, dex + " success", folio + fail],
    [enter, ...swap, dex + " invoke [2]", dex + fail, folio + fail],
    [enter, ...swap, ...swap, receipt(first, [21n]), folio + fail],
    [enter, ...swap, ...swap, folio + fail, success],
  ])
    expect(() => check(logs)).toThrow();
});

test("simulation binds the exact mandate, sequence, signed prefix, floor, cap and live slot", () => {
  const check = (s = simulation(), pre = m, p = first) =>
    checkSimulation(cases[0], r.programAddress, s, pre, p);
  expect(() => check()).not.toThrow();
  const cap = structuredClone(m);
  cap.terms.caps[0] = "31";
  expect(() => check(simulation(), cap)).not.toThrow();
  cap.terms.caps[0] = "30";
  expect(() => check(simulation(), cap)).toThrow();
  for (const s of [
    { ...simulation(), contextSlot: "106" },
    { ...simulation(), unitsConsumed: "400001" },
    { ...simulation(), unitsConsumed: "0" },
    { ...simulation(), unitsConsumed: null },
    simulation(first, [20n]), // ceil(31 * 2 / 3) is 21
    simulation(first, [100n]), // a legal user sale would terminate the test sequence
    simulation(first, [21n], { ...m, address: m.owner }),
    simulation(first, [21n], {
      ...m,
      accounting: { ...m.accounting, sequence: "1" },
    }),
    simulation(first, [21n], {
      ...m,
      accounting: { ...m.accounting, raised: "1" },
    }),
  ])
    expect(() => check(s)).toThrow();
  for (const leg of [
    { ...first.legs[0], amountIn: "30" },
    { ...first.legs[0], minOut: "22" },
    { ...first.legs[0], sourceIndex: 1 as const },
  ])
    expect(() => check(simulation(), m, { ...first, legs: [leg] })).toThrow();
  expect(() =>
    check(simulation(), m, { ...first, legs: [...first.legs, second] }),
  ).toThrow();
});

test("all three Complete swaps must precede the first target crossing", () => {
  const pre = structuredClone(m);
  pre.terms.mode = "complete_only";
  const p: ExecuteBatchParams = {
    ...first,
    kind: "complete",
    legs: [...first.legs, second, { ...second, sourceIndex: 2 }],
  };
  const check = (credits: bigint[]) =>
    checkSimulation(
      cases[5],
      r.programAddress,
      simulation(p, credits, pre),
      pre,
      p,
    );
  expect(() => check([31n, 32n, 37n])).not.toThrow();
  expect(() => check([31n, 32n, 36n])).toThrow();
  // Generous surplus still cannot authorize an extra swap after reaching target.
  pre.terms.surplus = "100";
  expect(() => check([50n, 50n, 21n])).toThrow();
});

test("a fresh stale-sequence simulation needs the old sequence and no inner invocation", () => {
  const pre = structuredClone(m);
  pre.accounting = {
    sequence: "1",
    lifecycle: "active",
    raised: "21",
    spent: ["31", "0", "0"],
  };
  const rejection =
    folio + " failed: custom program error: 0x" + 6110n.toString(16);
  const sim: SimulationResult = {
    contextSlot: "105",
    unitsConsumed: "2560",
    err: { InstructionError: ["2", { Custom: "6110" }] },
    logs: [enter, rejection],
  };
  const check = (s = sim, p = first) =>
    checkSimulation(cases[1], r.programAddress, s, pre, p);
  expect(() => check()).not.toThrow();
  expect(() => check(sim, { ...first, expectedSequence: "1" })).toThrow();
  expect(() => check({ ...sim, logs: [enter, ...swap, rejection] })).toThrow();
  expect(() =>
    check({ ...sim, err: { InstructionError: ["1", { Custom: "6110" }] } }),
  ).toThrow();
  expect(() =>
    check({ ...sim, logs: [enter, rejection, receipt(first, [21n])] }),
  ).toThrow();
});

test("Complete prefix stops at target and observes prior spend and one-unit surplus boundary", () => {
  const pre = structuredClone(m);
  pre.accounting = {
    sequence: "1",
    lifecycle: "active",
    raised: "78",
    spent: ["39", "40", "0"],
  };
  const p: ExecuteBatchParams = {
    ...first,
    kind: "complete",
    expectedSequence: "1",
    legs: [...first.legs, second],
  };
  const check = (credit: bigint) =>
    checkSimulation(
      cases[7],
      r.programAddress,
      simulation(p, [credit], pre),
      pre,
      p,
    );
  expect(() => check(22n)).not.toThrow();
  expect(() => check(27n)).not.toThrow();
  expect(() => check(21n)).toThrow();
  expect(() => check(28n)).toThrow();
  pre.accounting.spent[0] = "40";
  expect(() => check(22n)).toThrow();
});

const payer = new PublicKey(Buffer.alloc(32, 72)).toBase58();
function rollback() {
  const p: ExecuteBatchParams = {
    ...first,
    kind: "complete",
    expectedSequence: "1",
    legs: [...first.legs, second],
  };
  const tx = buildTransaction({
    instructions: [buildExecuteBatchInstruction(r, m, p)],
    feePayer: payer,
    blockhash: new PublicKey(Buffer.alloc(32, 73)).toBase58(),
    computeUnitLimit: 400000,
    priorityFeeMicroLamports: 0n,
  });
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const row = (address: string, mint: string, owner: string) => ({
    accountIndex: String(keys.indexOf(address)),
    mint,
    owner,
    programId: TOKEN_PROGRAM,
    uiTokenAmount: { amount: "9007199254740993", decimals: "6" },
  });
  const rows = [
    row(m.recipientAta, r.settlementMint, m.recipient),
    ...p.legs.flatMap((l) => {
      const s = r.sources[l.sourceIndex];
      return [
        row(deriveAta(m.address, s.mint), s.mint, m.address),
        row(s.sourceVault, s.mint, r.cpmmAuthority),
        row(s.settlementVault, r.settlementMint, r.cpmmAuthority),
      ];
    }),
  ];
  const meta: Confirmed["meta"] = {
    fee: "10000",
    computeUnitsConsumed: "125000",
    err: { InstructionError: ["2", { Custom: "6128" }] },
    logMessages: [],
    preBalances: keys.map(() => "24000"),
    postBalances: keys.map((_, i) => (i ? "24000" : "14000")),
    preTokenBalances: rows,
    postTokenBalances: rows,
  };
  const check = (data = meta, relayer = payer) =>
    checkExecutionEffects(data, tx.serialize(), m, r, p, relayer);
  return { meta, rows, check };
}
test("rollback requires exactly every expected recipient, source and pool token balance on both sides", () => {
  const { meta, rows, check } = rollback();
  expect(() => check()).not.toThrow();
  for (const bad of [
    [],
    ...rows.map((_, i) => rows.filter((_, k) => k !== i)),
    [...rows, rows[0]],
    [{ ...rows[0], owner: r.cpmmAuthority }, ...rows.slice(1)],
    [{ ...rows[0], mint: r.sources[0].mint }, ...rows.slice(1)],
    [{ ...rows[0], programId: r.programAddress }, ...rows.slice(1)],
    [{ ...rows[0], accountIndex: rows[1].accountIndex }, ...rows.slice(1)],
    [
      { ...rows[0], uiTokenAmount: { amount: "0", decimals: "9" } },
      ...rows.slice(1),
    ],
    [null, ...rows.slice(1)],
  ])
    expect(() =>
      check({ ...meta, preTokenBalances: bad, postTokenBalances: bad }),
    ).toThrow();
  const changed = structuredClone(rows);
  changed[5].uiTokenAmount.amount = "9007199254740992";
  expect(() => check({ ...meta, postTokenBalances: changed })).toThrow();
});

test("rejected static executions require funded accounts and consistent lookup metadata", () => {
  const { meta, rows, check } = rollback();
  expect(() =>
    check({ ...meta, loadedAddresses: { writable: [], readonly: [] } }),
  ).not.toThrow();
  for (const loadedAddresses of [
    { writable: [payer], readonly: [] },
    { writable: [], readonly: [payer] },
    { writable: [] },
    { writable: [], readonly: [], extra: [] },
    null,
  ])
    expect(() => check({ ...meta, loadedAddresses })).toThrow(
      "static account list",
    );
  for (const row of rows) {
    const preBalances = [...meta.preBalances];
    const postBalances = [...meta.postBalances];
    const index = Number(row.accountIndex);
    preBalances[index] = postBalances[index] = "0";
    expect(() => check({ ...meta, preBalances, postBalances })).toThrow(
      "unfunded",
    );
  }
});

test("success and failure allow only the exact fee debit from the designated payer", () => {
  const { meta, check } = rollback();
  for (const err of [meta.err, null]) {
    const good = { ...meta, err };
    expect(() => check(good)).not.toThrow();
    expect(() => check(good, m.planner)).toThrow();
    expect(() => check({ ...good, fee: "9999" })).toThrow();
    expect(() =>
      check({ ...good, postBalances: meta.postBalances.slice(1) }),
    ).toThrow();
    expect(() =>
      check({
        ...good,
        postBalances: ["14000", "24001", ...meta.postBalances.slice(2)],
      }),
    ).toThrow();
  }
});

test("a missing finalized transaction is not confirmation", async () => {
  const calls: unknown[] = [];
  const result = await resultFor(
    {
      request: async (method, params) => {
        calls.push([method, params]);
        return null;
      },
    },
    "synthetic",
  );
  expect(result).toBeNull();
  expect(calls).toEqual([
    [
      "getTransaction",
      [
        "synthetic",
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ],
    ],
  ]);
});

test("finalized readback rejects conflicting status, malformed encoding and impossible compute", async () => {
  const { meta } = rollback();
  const read = (metadata: Confirmed["meta"], bytes = "AQI=") =>
    resultFor(
      {
        request: async () => ({
          slot: "145",
          meta: metadata,
          transaction: [bytes, "base64"],
        }),
      },
      "synthetic",
    );
  expect((await read({ ...meta, status: { Err: meta.err } }))?.slot).toBe(
    "145",
  );
  expect((await read({ ...meta, err: null, status: { Ok: null } }))?.slot).toBe(
    "145",
  );
  await expect(read({ ...meta, status: { Ok: null } })).rejects.toThrow();
  await expect(
    read({ ...meta, err: null, status: { Err: meta.err } }),
  ).rejects.toThrow();
  await expect(
    read({ ...meta, computeUnitsConsumed: "400001" }),
  ).rejects.toThrow();
  await expect(read({ ...meta, computeUnitsConsumed: "0" })).rejects.toThrow();
  await expect(read(meta, "AQI")).rejects.toThrow();
  await expect(read(meta, "AQI=*")).rejects.toThrow();
});
