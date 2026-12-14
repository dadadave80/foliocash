import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PublicKey } from "@solana/web3.js";
import {
  CPMM_PROGRAM,
  DEVNET_GENESIS_HASH,
  MandateViewSchema,
} from "@foliocash/contracts";
import example from "./devnet-gates.example.json";
import local from "../../artifacts/program-local.json";
import { GateInput, cases, options, paramsFor } from "./gate-input";
import { GateJournal, type Attempt } from "./gate-journal";
import { checkTrace, checkRollback, type Confirmed } from "./gate-evidence";
import { connectLocalValidator } from "./loopback";

const id = (i: number) => new PublicKey(Buffer.alloc(32, i)).toBase58();
const binding = (i: number) => ({
  address: id(i + 5),
  creation: local.rows[i].signature,
});
const input = GateInput.parse({
  ...example,
  registryHash: "0a".repeat(32),
  programAddress: id(1),
  owner: id(2),
  planner: id(3),
  relayer: id(4),
  mandates: {
    patient: binding(0),
    completeOnly: binding(1),
    prefix: binding(2),
  },
});
const mandate = MandateViewSchema.parse({
  owner: input.owner,
  recipient: input.owner,
  planner: input.planner,
  nonceHex: "01".repeat(16),
  programAddress: input.programAddress,
  address: input.mandates.patient.address,
  bump: 255,
  recipientAta: id(8),
  registryAddress: id(9),
  registryHash: input.registryHash,
  terms: {
    mode: "patient",
    caps: ["500000000", "500000000", "500000000"],
    target: "750000000",
    surplus: "10000000",
    expiresAtUnixSeconds: "1800000000",
    floors: Array.from({ length: 3 }, () => ({ num: "9", den: "10" })),
  },
  accounting: {
    sequence: "0",
    spent: ["0", "0", "0"],
    raised: "0",
    lifecycle: "active",
  },
});
const pre = {
  slot: "12",
  mandate,
  accounts: { [mandate.address]: "ab".repeat(32) },
};
const attempt: Attempt = {
  bytes: Uint8Array.of(12, 23, 34),
  signature: local.rows[7].signature,
  fee: "10000",
  validity: {
    contextSlot: "12",
    blockhash: id(10),
    lastValidBlockHeight: "333",
  },
  pre,
  params: paramsFor(input, cases[0], mandate, "12"),
};
const flags = ["--case", "batch-gates"];
test("loopback test transport rejects remote endpoints and live genesis before access", async () => {
  for (const url of [
    "https://example.invalid",
    "http://127.0.0.1:8899/redirect",
    "http://127.0.0.1:8899@example.invalid",
    "http://localhost:8899",
  ]) {
    await expect(connectLocalValidator(url, id(19))).rejects.toThrow();
  }
  await expect(
    connectLocalValidator("http://127.0.0.1:8899", DEVNET_GENESIS_HASH),
  ).rejects.toThrow();
});
test("gate flags require a fee ceiling and explicit authorization of expected failures", () => {
  expect(options(flags).apply).toBe(false);
  for (const args of [
    ["--apply"],
    ["--submit-negative-probes"],
    ["--rebroadcast"],
    ["--network", "mainnet"],
    ["--apply", "--budget-lamports", "10"],
    ["--apply", "--submit-negative-probes", "--budget-lamports", "0"],
  ]) {
    expect(() => options([...flags, ...args])).toThrow();
  }
  expect(
    options([
      "--",
      ...flags,
      "--apply",
      "--submit-negative-probes",
      "--budget-lamports",
      "80000",
    ]).budget,
  ).toBe(80000n);
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "tools/devnet-execution-gates.ts",
      ...flags,
    ],
    { env: { PATH: process.env.PATH } },
  );
  expect(child.exitCode).toBe(1);
  expect(child.stderr.toString()).toContain('"status":"blocked"');
});
test("sanitized template cannot run and shared identities, unsafe minima and malformed amounts fail", () => {
  expect(GateInput.safeParse(example).success).toBe(false);
  for (const edit of [
    { genesisHash: id(12) },
    { planner: input.relayer },
    { maxFeeLamports: "1e4" },
    { mandates: { ...input.mandates, prefix: input.mandates.patient } },
    { legs: { ...input.legs, laterFailure: input.legs.completeShortfall } },
    {
      legs: {
        ...input.legs,
        patientOne: [{ ...input.legs.patientOne[0], amountIn: 0 }],
      },
    },
  ])
    expect(GateInput.safeParse({ ...input, ...edit }).success).toBe(false);
  expect(() => paramsFor(input, cases[1], mandate, "13")).toThrow();
  const advanced = {
    ...mandate,
    accounting: { ...mandate.accounting, sequence: "1" },
  };
  expect(paramsFor(input, cases[1], advanced, "14").expectedSequence).toBe("0");
  expect(() =>
    paramsFor(input, cases[1], { ...advanced, recipient: id(22) }, "14"),
  ).toThrow();
});
test("only the exact landed identity can advance a durable campaign", () => {
  const dir = mkdtempSync(join(tmpdir(), "fc-gates-"));
  const path = join(dir, "gates.sqlite");
  try {
    expect(() => new GateJournal(path, input, false)).toThrow();
    let journal = new GateJournal(path, input, true);
    expect(() => journal.prepare(cases[0], attempt, 9999n)).toThrow();
    expect(() =>
      journal.prepare(cases[0], { ...attempt, fee: "10001" }, 80000n),
    ).toThrow();
    expect(journal.reserved()).toBe(0n);
    journal.prepare(cases[0], attempt, 80000n);
    journal.transition(attempt.signature, "submitted");
    journal.transition(attempt.signature, "unknown");
    journal.close();
    journal = new GateJournal(path, input, false);
    expect(journal.get(cases[0])).toEqual({
      ...attempt,
      stage: "unknown",
      post: null,
    });
    expect(journal.reserved()).toBe(10000n);
    const other = { ...attempt, signature: local.rows[8].signature };
    expect(() => journal.prepare(cases[0], other, 80000n)).toThrow();
    expect(() => journal.prepare(cases[1], other, 80000n)).toThrow();
    expect(() => journal.verified(attempt.signature, pre, {})).toThrow();
    journal.landed(attempt.signature, "16", "10000", null);
    expect(() => journal.transition(attempt.signature, "submitted")).toThrow();
    expect(() => journal.prepare(cases[1], other, 80000n)).toThrow();
    journal.verified(attempt.signature, pre, {});
    expect(journal.get(cases[0])?.stage).toBe("verified");
    expect(() => journal.prepare(cases[1], other, 19999n)).toThrow();
    expect(journal.reserved()).toBe(10000n);
    journal.close();
    expect(
      () => new GateJournal(path, { ...input, relayer: id(18) }, true),
    ).toThrow();
    expect(
      () =>
        new GateJournal(path, { ...input, budgetLamports: "1000000" }, true),
    ).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("rollback rejects changed reserves, token deltas and non-fee lamport movement", () => {
  const meta: Confirmed["meta"] = {
    err: { InstructionError: ["2", { Custom: "6113" }] },
    fee: "10",
    computeUnitsConsumed: "100",
    logMessages: [],
    preBalances: ["100", "10"],
    postBalances: ["90", "10"],
    preTokenBalances: [{ amount: "20" }],
    postTokenBalances: [{ amount: "20" }],
  };
  checkRollback(meta, pre, { ...pre, slot: "15" });
  expect(() =>
    checkRollback(meta, pre, {
      ...pre,
      accounts: { ...pre.accounts, [id(42)]: "ac".repeat(32) },
    }),
  ).toThrow();
  expect(() =>
    checkRollback({ ...meta, postBalances: ["90", "11"] }, pre, pre),
  ).toThrow();
  expect(() =>
    checkRollback({ ...meta, postTokenBalances: [{ amount: "19" }] }, pre, pre),
  ).toThrow();
  expect(() => checkRollback({ ...meta, fee: "11" }, pre, pre)).toThrow();
});
test("expected custom codes require the correct failing program and CPI order", () => {
  const program = input.programAddress,
    cpmm = "Program " + CPMM_PROGRAM;
  const enter = "Program " + program + " invoke [1]";
  const failure = (n: number) =>
    " failed: custom program error: 0x" + n.toString(16);
  const err = (n: number) => ({
    InstructionError: ["2", { Custom: String(n) }],
  });
  const mode = [enter, "Program " + program + failure(6113)];
  checkTrace(cases[4], program, err(6113), mode);
  expect(() =>
    checkTrace(cases[4], program, err(6113), [
      enter,
      "Program " + id(33) + " invoke [2]",
      mode[1],
    ]),
  ).toThrow();
  const dex = [
    enter,
    cpmm + " invoke [2]",
    cpmm + " success",
    cpmm + " invoke [2]",
    cpmm + failure(6005),
    "Program " + program + failure(6005),
  ];
  checkTrace(cases[3], program, err(6005), dex);
  expect(() =>
    checkTrace(
      cases[3],
      program,
      err(6005),
      dex.filter((_, i) => i !== 4),
    ),
  ).toThrow();
  expect(() =>
    checkTrace(cases[3], program, err(6005), [
      dex[0],
      dex[1],
      dex[4],
      dex[3],
      dex[2],
      dex[5],
    ]),
  ).toThrow();
  expect(() =>
    checkTrace(cases[3], program, err(6005), [...dex, "Log truncated"]),
  ).toThrow();
});
