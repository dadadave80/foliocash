import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  realpathSync,
} from "node:fs";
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
import {
  GateInput,
  campaignHash,
  cases,
  options,
  paramsFor,
} from "./gate-input";
import { checkPayerHistory, checkProbeBalance } from "./gate-history";
import { deadlineGuard } from "./gate-runner";
import {
  GateJournal,
  claimSigningPosition,
  checkContinuity,
  type Attempt,
} from "./gate-journal";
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
  fundingSignature: local.rows[6].signature,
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
test("probe balance reserves the exact receipt, rent and two independent CLI fees even after failed cases", () => {
  const opening = { credit: "429600", retained: "329600", slot: "4" };
  const prior = cases.slice(0, 7).map((c) => ({
    name: c.name,
    attempt: { ...attempt, stage: "verified" as const, post: pre },
  }));
  const payer = {
    address: input.relayer,
    contextSlot: "32",
    owner: "11111111111111111111111111111111",
    lamports: "359600",
    executable: false,
    data: new Uint8Array(),
  };
  const check = (
    p = payer,
    fee = "10000",
    r = "329600",
    i = input,
    o = opening,
    history = prior,
  ) => checkProbeBalance(i, o, history, p, r, fee, "32");
  expect(() => check()).not.toThrow();
  expect(() =>
    check(
      { ...payer, lamports: "359601" },
      "9999",
      "329600",
      input,
      opening,
      prior.map((r, index) =>
        index ? r : { ...r, attempt: { ...r.attempt, fee: "9999" } },
      ),
    ),
  ).not.toThrow();
  for (const change of [
    { lamports: "359599" },
    { lamports: "359601" },
    { contextSlot: "31" },
    { address: input.planner },
    { executable: true },
    { data: Uint8Array.of(1) },
    { owner: input.planner },
  ]) {
    expect(() => check({ ...payer, ...change })).toThrow();
  }
  expect(() => check(payer, "10001")).toThrow();
  expect(() => check(payer, "10000", "329601")).toThrow();
  expect(() =>
    check(payer, "10000", "329600", { ...input, budgetLamports: "80001" }),
  ).toThrow();
  expect(() =>
    check(payer, "10000", "329600", { ...input, maxFeeLamports: "10001" }),
  ).toThrow();
  expect(() =>
    check({ ...payer, lamports: "359599" }, "10000", "329600", input, {
      ...opening,
      credit: "429599",
    }),
  ).toThrow();
  expect(() =>
    check(payer, "10000", "329600", input, opening, prior.toReversed()),
  ).toThrow();
});
test("clock headroom is checked before signing and after queued dispatch", async () => {
  let t = 0;
  const guard = (
    stage: "sign" | "send",
    absoluteSlot: string,
    blockHeight = "300",
    delta = 0,
  ) =>
    deadlineGuard(
      {
        request: async (method, params) => {
          expect(method).toBe("getEpochInfo");
          expect(params).toEqual([
            { commitment: "confirmed", minContextSlot: 14n },
          ]);
          t += delta;
          return { absoluteSlot, blockHeight };
        },
      },
      attempt.validity,
      attempt.params,
      "14",
      stage,
      () => t,
    );
  const sign = await guard("sign", "62", "308");
  expect(sign()).toBeUndefined();
  await expect(guard("sign", "63")).rejects.toThrow();
  await expect(guard("sign", "62", "309")).rejects.toThrow();
  await expect(guard("send", "13")).rejects.toThrow();
  await expect(guard("send", "78")).rejects.toThrow();
  await expect(guard("send", "77", "324")).rejects.toThrow();
  const send = await guard("send", "77", "323", 2999);
  expect(send()).toBeUndefined();
  t++;
  expect(send).toThrow();
  t = -1;
  expect(sign).toThrow();
});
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
    ["--apply", "--submit-negative-probes", "--budget-lamports", "80000"],
    [
      "--review",
      "--apply",
      "--approval-sha256",
      campaignHash(input),
      "--submit-negative-probes",
      "--budget-lamports",
      "80000",
    ],
    ["--approval-sha256", campaignHash(input)],
  ]) {
    expect(() => options([...flags, ...args])).toThrow();
  }
  expect(
    options([
      "--",
      ...flags,
      "--apply",
      "--approval-sha256",
      campaignHash(input),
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
test("review is offline and binds all future orders, identities and fee ceilings", () => {
  const dir = mkdtempSync(join(tmpdir(), "fc-review-"));
  try {
    const path = join(dir, "test.json");
    writeFileSync(path, JSON.stringify(input));
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "tools/devnet-execution-gates.ts",
        ...flags,
        "--review",
      ],
      {
        env: { PATH: process.env.PATH, FOLIOCASH_GATE_INPUT_PATH: path },
      },
    );
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      mode: "review",
      submitted: false,
      signed: false,
      chainChecks: "not_checked",
      approvalSha256: campaignHash(input),
      input,
    });
    const db = join(dir, "review.sqlite");
    new GateJournal(db, input, true).close();
    const later = structuredClone(input);
    later.legs.completePrefix[1].minOut = "1";
    for (const changed of [
      later,
      { ...input, fundingSignature: local.rows[8].signature },
      { ...input, maxFeeLamports: "9999" },
      { ...input, planner: id(22) },
    ]) {
      expect(campaignHash(changed)).not.toBe(campaignHash(input));
      expect(() => new GateJournal(db, changed, true)).toThrow();
    }
    expect(campaignHash({ ...input, legs: { ...input.legs } })).toEqual(
      campaignHash(input),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("reopening refuses incoherent signature, fee, state or case order", () => {
  const dir = mkdtempSync(join(tmpdir(), "fc-integrity-"));
  try {
    for (const [i, edit] of [
      "fee='1'",
      "signature='changed'",
      "name='laterFailure'",
      "stage='verified'",
      "post='{}'",
      "fee='80001',attempt=json_set(attempt,'$.fee','80001')",
    ].entries()) {
      const path = join(dir, "gate-" + i + ".sqlite");
      const j = new GateJournal(path, input, true);
      expect(() => j.prepare(cases[2], attempt, 80000n)).toThrow();
      j.prepare(cases[0], attempt, 80000n);
      j.close();
      const db = new Database(path);
      db.exec("UPDATE gate_attempts SET " + edit);
      db.close();
      expect(() => new GateJournal(path, input, false)).toThrow();
    }
    const empty = join(dir, "orphan.sqlite");
    writeFileSync(empty, "", { mode: 0o600 });
    expect(() => new GateJournal(empty, input, true)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("an interrupted signing position cannot be acquired twice by changing the journal or approved hash", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fc-marker-")));
  try {
    const marks = join(dir, "markers");
    claimSigningPosition(marks, input, cases[0], attempt.bytes, attempt.fee);
    const marker = join(marks, input.relayer + "-patientOne.json");
    const before = readFileSync(marker, "utf8");
    expect(JSON.parse(before).campaign).toBe(campaignHash(input));
    expect(() =>
      claimSigningPosition(marks, input, cases[0], attempt.bytes, attempt.fee),
    ).toThrow();
    expect(() =>
      claimSigningPosition(
        marks,
        { ...input, planner: id(28) },
        cases[0],
        Uint8Array.of(14),
        attempt.fee,
      ),
    ).toThrow();
    expect(readFileSync(marker, "utf8")).toEqual(before);
    claimSigningPosition(marks, input, cases[1], attempt.bytes, attempt.fee);
    expect(() =>
      claimSigningPosition(marks, input, cases[2], attempt.bytes, "10001"),
    ).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("rejected probes cannot invent earlier proceeds or move before a finalized observation", () => {
  checkContinuity(pre, cases[0], []);
  const advanced = {
    ...pre,
    slot: "14",
    mandate: {
      ...mandate,
      accounting: { ...mandate.accounting, raised: "10", sequence: "1" },
    },
  };
  const prior = [
    {
      name: cases[0].name,
      attempt: { ...attempt, stage: "verified" as const, post: advanced },
    },
  ];
  checkContinuity(advanced, cases[1], prior);
  expect(() => checkContinuity(advanced, cases[0], [])).toThrow();
  expect(() =>
    checkContinuity({ ...advanced, slot: "13" }, cases[1], prior),
  ).toThrow();
  const changed = structuredClone(advanced);
  changed.mandate.accounting.spent[1] = "1";
  expect(() => checkContinuity(changed, cases[1], prior)).toThrow();
  expect(() => checkContinuity(advanced, cases[2], prior)).toThrow();
});
test("payer history must include exactly the funding and every prior fee, including rejections", async () => {
  const funding = {
    signature: input.fundingSignature,
    slot: "4",
    confirmationStatus: "finalized",
    err: null,
  };
  const sale = { ...funding, signature: attempt.signature, slot: "15" };
  const failed = {
    ...funding,
    signature: local.rows[8].signature,
    slot: "20",
    err: { InstructionError: ["2", { Custom: "6110" }] },
  };
  const prior = [cases[0], cases[1]].map((c, i) => ({
    name: c.name,
    attempt: {
      ...attempt,
      signature: i === 0 ? sale.signature : failed.signature,
      stage: "verified" as const,
      post: { ...pre, slot: i === 0 ? "16" : "21" },
    },
  }));
  const state = [failed, sale, funding];
  const rpc = { request: async () => state };
  await checkPayerHistory(rpc, input, prior, cases[2], "21", "4");
  await expect(
    checkPayerHistory(rpc, input, prior, cases[2], "21", "3"),
  ).rejects.toThrow(/payer history/);
  await expect(
    checkPayerHistory(rpc, input, prior.slice(0, 1), cases[1], "21", "4"),
  ).rejects.toThrow(/payer history/);
  for (const rows of [
    [sale, funding],
    [sale, failed, funding],
    [{ ...failed, err: null }, sale, funding],
    [{ ...failed, confirmationStatus: "confirmed" }, sale, funding],
    [{ ...failed, slot: "33" }, sale, funding],
    [failed, { ...sale, slot: "14" }, funding],
    [failed, sale, { ...funding, slot: "17" }],
  ]) {
    let calls = 0;
    await expect(
      checkPayerHistory(
        { request: async () => (++calls === 1 ? state : rows) },
        input,
        prior,
        cases[2],
        "21",
        "4",
      ),
    ).rejects.toThrow(/payer history/);
    expect(calls).toBe(2);
  }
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
