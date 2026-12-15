import { expect, test, afterEach } from "bun:test";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, type AccountRead } from "@foliocash/contracts";
import {
  DevnetRpc,
  verifySignedTransaction,
  MAX_TRANSACTION_BYTES,
} from "@foliocash/sdk";
import {
  deploymentArgs,
  deploymentRoles,
  quoteUpload,
  checkUploadStep,
} from "../deploy-program";
import { BootstrapJournal, Operator } from "../bootstrap/journal";
import {
  uploadSteps,
  uploadMessage,
  LOADER_V3,
  programDataAddress,
} from "../bootstrap/loader";
import {
  auditUpload,
  checkSchedule,
  uploadVerifier,
  verifyDeploymentReceipt,
} from "../bootstrap/upload-history";
import { InputSchema } from "../bootstrap/input";

const id = () => Keypair.generate().publicKey.toBase58();
const payer = Keypair.generate(),
  buffer = Keypair.generate(),
  program = Keypair.generate();
const input = InputSchema.parse({
  genesisHash: DEVNET_GENESIS_HASH,
  programAddress: program.publicKey.toBase58(),
  programSha256: "1".repeat(64),
  bootstrapAuthority: id(),
  upgradeAuthority: payer.publicKey.toBase58(),
  mintAuthority: id(),
  liquidityAuthority: id(),
  planner: id(),
  relayer: id(),
  grantTreasury: id(),
  testReserveOwner: id(),
  claimLimit: "50",
  testReservePerSource: "5000000000",
  relayerBudgetLamports: "5000000",
  maxAttemptFeeLamports: "10000",
  ammConfigIndex: 0,
});
const roles = deploymentRoles(input, buffer.publicKey.toBase58());
const elf = Buffer.alloc(67024, 7);
elf.set([127, 69, 76, 70]);
const rent = { program: "422300", buffer: "173011675" };
const steps = uploadSteps(roles, elf, rent);
const paths: string[] = [];
function dbFile() {
  const path = mkdtempSync(join(tmpdir(), "folio-upload-"));
  paths.push(path);
  return join(path, "deploy.sqlite");
}
afterEach(() => {
  for (const p of paths.splice(0)) rmSync(p, { recursive: true, force: true });
});

test("launch input enforces both relayer ceilings before quotation or deployment", () => {
  expect(InputSchema.safeParse(input).success).toBeTrue();
  for (const patch of [
    { relayerBudgetLamports: "5000001" },
    { maxAttemptFeeLamports: "10001" },
    { maxAttemptFeeLamports: "1e4" },
    { relayerBudgetLamports: "not a number" },
    { relayerBudgetLamports: "9999" },
  ])
    expect(InputSchema.safeParse({ ...input, ...patch }).success).toBeFalse();
});

test("only explicit preview, bound initial upload or intentional resume is allowed", () => {
  const args = [
    "--apply",
    "--sha256",
    input.programSha256,
    "--max-lamports",
    "346836250",
  ];
  expect(deploymentArgs(["--", "--dry-run"])).toEqual({ mode: "preview" });
  expect(deploymentArgs(args)).toEqual({
    mode: "initial",
    hash: input.programSha256,
    max: 346836250n,
  });
  expect(deploymentArgs(["--resume", ...args.slice(1)]).mode).toBe("resume");
  for (const bad of [
    [],
    ["--apply"],
    args.slice(0, 4),
    [...args, "--resume"],
    ["--dry-run", ...args],
    [...args.slice(0, -1), "0"],
    [...args.slice(0, -1), "1e9"],
    [...args.slice(0, 2), "not-a-hash", ...args.slice(3)],
  ]) {
    expect(() => deploymentArgs(bad)).toThrow();
  }
  for (const address of [
    undefined,
    input.planner,
    input.testReserveOwner,
    roles.program,
    roles.authority,
    input.bootstrapAuthority,
  ])
    expect(() => deploymentRoles(input, address)).toThrow();
  expect(() =>
    uploadSteps(
      { ...roles, program: programDataAddress(roles.program).toBase58() },
      elf,
      rent,
    ),
  ).toThrow();
  expect(() => uploadSteps(roles, Buffer.alloc(256), rent)).toThrow();
});

test("all 70 writes serialize with both budget instructions and valid disposable signatures, without gaps or extra payload", async () => {
  const actual: Buffer[] = [];
  let signatures = 0,
    largest = 0;
  expect(steps).toHaveLength(72);
  for (const step of steps) {
    const tx = uploadMessage(step, roles, id());
    const extra =
      step.extra === "program"
        ? [program]
        : step.extra === "buffer"
          ? [buffer]
          : [];
    tx.sign([payer, ...extra]);
    const signed = tx.serialize();
    await verifySignedTransaction(signed);
    signatures += tx.signatures.length;
    largest = Math.max(largest, signed.length);
    expect(signed.length).toBeLessThanOrEqual(MAX_TRANSACTION_BYTES);
    if (!step.extra) {
      const ix = step.instructions[0];
      expect(ix.programId.equals(LOADER_V3)).toBe(true);
      expect(ix.data.readUInt32LE(0)).toBe(1);
      expect(ix.data.readUInt32LE(4)).toBe(actual.length * 960);
      expect(ix.data.readBigUInt64LE(8)).toBe(BigInt(ix.data.length - 16));
      actual.push(ix.data.subarray(16));
    }
  }
  expect(signatures).toBe(74);
  expect(largest).toBe(1232);
  expect(Buffer.concat(actual)).toEqual(elf);
});

test("read-only upload quote checks genesis and charges all messages, including two two-signer transactions", async () => {
  const calls: string[] = [];
  const rpc = new DevnetRpc("https://fixture.invalid", {
    fetch: async (_target, init) => {
      const { id: request, method, params } = JSON.parse(String(init.body));
      calls.push(method);
      let result: unknown;
      if (method === "getGenesisHash") result = DEVNET_GENESIS_HASH;
      else if (method === "getMinimumBalanceForRentExemption")
        result = String((params[0] + 128) * 2575);
      else if (method === "getLatestBlockhash")
        result = {
          context: { slot: 110 },
          value: { blockhash: id(), lastValidBlockHeight: 177 },
        };
      else if (method === "getFeeForMessage")
        result = {
          context: { slot: 111 },
          value: Buffer.from(params[0], "base64")[0] * 5000,
        };
      else throw Error("Unexpected RPC");
      return Response.json({ id: request, jsonrpc: "2.0", result });
    },
  });
  const { summary, amounts } = await quoteUpload(rpc, roles, elf);
  expect(calls[0]).toBe("getGenesisHash");
  expect(calls.filter((m) => m === "getFeeForMessage").length).toBe(72);
  expect(amounts).toEqual(rent);
  expect(summary.quotedFeesLamports).toBe("370000");
  expect(summary.grossLimitRequired).toBe("346836250");
  expect(summary.requiredWorkingLamports).toBe("347165850");
});

function stored(prefix: number): AccountRead {
  const data = Buffer.alloc(37 + elf.length);
  data.writeUInt32LE(1);
  data[4] = 1;
  payer.publicKey.toBuffer().copy(data, 5);
  elf.copy(data, 37, 0, prefix);
  return {
    owner: LOADER_V3.toBase58(),
    executable: false,
    address: roles.buffer,
    contextSlot: "23",
    data,
    lamports: rent.buffer,
  };
}

test("every step checks the precise previous prefix, zero tail, authority, rent and empty target", () => {
  const step = steps[2];
  const valid = stored(step.prefix);
  const check = (a: AccountRead | null, unused = true, at = step) =>
    checkUploadStep({ unused, buffer: a }, at, roles, rent, elf);
  check(null, true, steps[0]);
  check(valid);
  check(stored(elf.length), true, steps.at(-1)!);
  expect(() => check(valid, true, steps[0])).toThrow();
  expect(() => check(valid, false)).toThrow();
  for (const a of [
    null,
    { ...valid, address: id() },
    { ...valid, owner: id() },
    { ...valid, executable: true },
    { ...valid, lamports: "1" },
    stored(step.prefix - 1),
    stored(step.prefix + 1),
    { ...valid, data: valid.data.slice(1) },
  ])
    expect(() => check(a)).toThrow();
  for (const i of [0, 4, 5, 36, 37, 996, 997, elf.length + 36]) {
    const row = stored(step.prefix);
    row.data[i] ^= 1;
    expect(() => check(row)).toThrow();
  }
});

test("receipt reconstructs initial deployment and verifies fee, buffer drain, new ProgramData and signed bytes", async () => {
  const tx = uploadMessage(steps.at(-1)!, roles, id());
  tx.sign([payer, program]);
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const p = keys.indexOf(roles.program),
    b = keys.indexOf(roles.buffer),
    d = keys.indexOf(programDataAddress(roles.program).toBase58());
  const pre = keys.map(() => "0"),
    post = pre.slice();
  pre[0] = "200000000";
  pre[b] = rent.buffer;
  post[p] = rent.program;
  post[d] = "173032275";
  post[0] = "199547100";
  const meta = {
    preBalances: pre,
    postBalances: post,
    err: null,
    fee: "10000",
  };
  const check = () => verifyDeploymentReceipt(roles, elf, tx.serialize(), meta);
  await check();
  for (const [rows, i] of [
    [pre, p],
    [pre, d],
    [post, p],
    [post, b],
    [post, d],
    [post, 0],
  ] as const) {
    const before = rows[i];
    rows[i] = String(BigInt(before) + 1n);
    await expect(check()).rejects.toThrow();
    rows[i] = before;
  }
  await expect(
    verifyDeploymentReceipt(
      { ...roles, buffer: id() },
      elf,
      tx.serialize(),
      meta,
    ),
  ).rejects.toThrow();
  await expect(
    verifyDeploymentReceipt(
      roles,
      elf.subarray(0, elf.length - 1),
      tx.serialize(),
      meta,
    ),
  ).rejects.toThrow();
  tx.signatures[0][0] ^= 1;
  await expect(check()).rejects.toThrow();
  const other = uploadMessage(
    {
      ...steps.at(-1)!,
      instructions: [
        ...steps.at(-1)!.instructions,
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: new PublicKey(roles.program),
          lamports: 1n,
        }),
      ],
    },
    roles,
    id(),
  );
  other.sign([payer, program]);
  await expect(
    verifyDeploymentReceipt(roles, elf, other.serialize(), meta),
  ).rejects.toThrow();
});

test("explicit resume cannot create a missing, empty or unrelated journal, adopt another budget, or skip a step", async () => {
  const missing = dbFile(),
    empty = dbFile();
  writeFileSync(empty, "", { mode: 0o600 });
  for (const path of [missing, empty])
    expect(() => new BootstrapJournal(path, roles, 100n, "resume")).toThrow();
  const file = dbFile();
  const journal = new BootstrapJournal(file, roles, 100n, "initial");
  expect(() => new BootstrapJournal(file, roles, 100n, "initial")).toThrow();
  const tx = uploadMessage(steps[1], roles, id());
  tx.sign([payer]);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes);
  journal.record({
    name: steps[1].name,
    signature,
    bytes,
    last_height: "100",
    cost: "10",
  });
  journal.close();
  expect(() => new BootstrapJournal(file, roles, 101n, "resume")).toThrow();
  expect(
    () =>
      new BootstrapJournal(file, { ...roles, program: id() }, 100n, "resume"),
  ).toThrow();
  const resumed = new BootstrapJournal(file, roles, 100n, "resume");
  expect(() => resumed.checkSequence(steps.map((s) => s.name))).toThrow();
  resumed.close();
});

test("prepared and submitted releases recheck the buffer before revealing signed bytes and reconcile a landed row without another send", async () => {
  for (const state of ["prepared", "submitted"]) {
    const path = dbFile(),
      step = steps.at(-1)!;
    const tx = uploadMessage(step, roles, id());
    tx.sign([payer, program]);
    const bytes = tx.serialize(),
      signature = await verifySignedTransaction(bytes);
    const original = new BootstrapJournal(path, roles, 500000n, "initial");
    original.record({
      name: step.name,
      signature,
      bytes,
      last_height: "125",
      cost: "452900",
    });
    original.db.query("UPDATE steps SET state=?").run(state);
    original.close();
    let landed = false,
      calls = 0,
      disclosed = false;
    const rpc = {
      assertDevnet: async () => {},
      getSignatureStatus: async () => null,
      request: async (method: string) =>
        method === "getBlockHeight"
          ? "120"
          : landed
            ? {
                slot: "111",
                transaction: [Buffer.from(bytes).toString("base64"), "base64"],
                meta: {
                  err: null,
                  preBalances: ["200000000", "0"],
                  postBalances: ["199547100", rent.program],
                },
              }
            : null,
      simulate: async () => {
        disclosed = true;
        throw Error("unexpected signed simulation");
      },
      send: async () => {
        disclosed = true;
        throw Error("unexpected send");
      },
    } as unknown as DevnetRpc;
    const journal = new BootstrapJournal(path, roles, 500000n, "resume");
    const op = new Operator(rpc, journal, payer);
    const attempt = () =>
      op.perform(
        step.name,
        { instructions: step.instructions },
        [program],
        async () => {
          calls++;
          checkUploadStep(
            { unused: true, buffer: stored(elf.length - 1) },
            step,
            roles,
            rent,
            elf,
          );
        },
      );
    await expect(attempt()).rejects.toThrow("buffer");
    expect(disclosed).toBe(false);
    expect(calls).toBe(1);
    if (state === "submitted") {
      landed = true;
      expect((await attempt()).signature).toBe(signature);
      expect(journal.get(step.name)?.state).toBe("finalized");
      expect(calls).toBe(1);
      expect(disclosed).toBe(false);
    }
    journal.close();
  }
});

const small = elf.subarray(0, 64);
const smallRent = { buffer: "589675", program: "422300" };
const smallTerms = {
  amounts: smallRent,
  accountRent: "1032575",
  fees: ["10000", "5000", "10000"],
};
const max = 2000000n;
async function recordedUpload(count = 3, lastState = "finalized") {
  const path = dbFile();
  const items = uploadSteps(roles, small, smallRent);
  const journal = new BootstrapJournal(path, roles, max, "initial");
  checkSchedule(journal, smallTerms, true);
  const rows = [] as {
    slot: string;
    transaction: [string, string];
    meta: {
      err: unknown;
      fee: string;
      preBalances: string[];
      postBalances: string[];
    };
  }[];
  const signatures: string[] = [];
  let liquid = 5000000n;
  for (const [i, step] of items.slice(0, count).entries()) {
    const tx = uploadMessage(step, roles, id());
    tx.sign(
      step.extra
        ? [payer, step.extra === "buffer" ? buffer : program]
        : [payer],
    );
    const bytes = tx.serialize();
    const signature = await verifySignedTransaction(bytes);
    signatures.push(signature);
    const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
    const pre = keys.map(() => "0");
    pre[0] = String(liquid);
    const b = keys.indexOf(roles.buffer);
    if (i > 0) pre[b] = smallRent.buffer;
    const post = pre.slice();
    const cost = [599675n, 5000n, 452900n][i];
    post[0] = String(liquid - cost);
    post[b] = i === 2 ? "0" : smallRent.buffer;
    if (i === 2) {
      post[keys.indexOf(roles.program)] = smallRent.program;
      post[keys.indexOf(programDataAddress(roles.program).toBase58())] =
        "610275";
    }
    const slot = String(120 + i);
    const state = i === count - 1 ? lastState : "finalized";
    journal.record({
      name: step.name,
      signature,
      bytes,
      last_height: "170",
      cost: String(cost),
    });
    journal.db
      .query("UPDATE steps SET state=?,slot=? WHERE name=?")
      .run(
        state,
        ["finalized", "failed"].includes(state) ? slot : null,
        step.name,
      );
    rows.push({
      slot,
      transaction: [Buffer.from(bytes).toString("base64"), "base64"],
      meta: {
        err: null,
        fee: smallTerms.fees[i],
        preBalances: pre,
        postBalances: post,
      },
    });
    liquid -= cost;
  }
  const snapshot = journal.summary();
  journal.close();
  const rpc = {
    assertDevnet: async () => {},
    request: async (method: string, params: unknown[]) => {
      const i = signatures.indexOf(String(params[0]));
      expect(method).toBe("getTransaction");
      expect(i).toBeGreaterThanOrEqual(0);
      expect(params[1]).toEqual({
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      });
      return rows[i] ?? null;
    },
  } as unknown as DevnetRpc;
  const read = () => auditUpload(rpc, path, roles, max, roles, small);
  const unchanged = () => {
    const journal = new BootstrapJournal(path, roles, max, "audit");
    expect(journal.summary()).toEqual(snapshot);
    expect(() => journal.freeze("unexpected", true)).toThrow();
    journal.close();
  };
  return { path, rows, read, unchanged, signatures, rpc };
}

test("a deployment audit reads exact finalized bytes without credentials, quotes, journal writes or a new signature", async () => {
  expect(
    deploymentArgs([
      "--audit",
      "--sha256",
      input.programSha256,
      "--max-lamports",
      "2000000",
    ]),
  ).toEqual({
    mode: "audit",
    hash: input.programSha256,
    max,
  });
  const { read, rows, unchanged, signatures, path, rpc } = await recordedUpload(
    3,
    "submitted",
  );
  const out = await read();
  expect(out).toMatchObject({
    status: "finalized",
    observedDebitLamports: "1057575",
    expectedSteps: 3,
    activation: { signature: signatures[2], slot: "122" },
  });
  expect(out.verified.map((r) => r.signature)).toEqual(signatures);
  unchanged();
  await expect(
    auditUpload(rpc, path, roles, max - 1n, roles, small),
  ).rejects.toThrow();
  const altered = Buffer.from(small);
  altered[10] ^= 1;
  await expect(
    auditUpload(rpc, path, roles, max, roles, altered),
  ).rejects.toThrow();
  for (const change of [
    () => (rows[0].meta.postBalances[0] = "4400326"),
    () => (rows[0].meta.postBalances[1] = "589674"),
    () => (rows[1].meta.preBalances[1] = "0"),
    () => (rows[1].meta.fee = "5001"),
    () => (rows[1].slot = rows[0].slot),
    () => (rows[1].transaction[0] = rows[0].transaction[0]),
    () => (rows[2].meta.postBalances[0] = "3942426"),
    () => (rows[2].meta.err = "InstructionError"),
    () => rows.splice(0, rows.length),
  ]) {
    const before = structuredClone(rows);
    change();
    await expect(read()).rejects.toThrow();
    rows.splice(0, rows.length, ...before);
  }
  unchanged();
});

test("partial, unobserved and failed deployment history stay distinct and never update the journal", async () => {
  const partial = await recordedUpload(1);
  expect(await partial.read()).toMatchObject({
    status: "partial",
    nextStep: "write-0",
    observedDebitLamports: "599675",
  });
  partial.unchanged();
  for (const state of ["prepared", "submitted"]) {
    const pending = await recordedUpload(2, state);
    pending.rows.pop();
    expect(await pending.read()).toMatchObject({
      status: "unknown",
      unresolved: pending.signatures[1],
      lastValidBlockHeight: "170",
      observedDebitLamports: "599675",
    });
    pending.unchanged();
  }
  for (const state of ["submitted", "failed"]) {
    const failed = await recordedUpload(3, state);
    const meta = failed.rows[2].meta;
    meta.err = { InstructionError: [1, "InvalidAccountData"] };
    meta.postBalances = meta.preBalances.slice();
    meta.postBalances[0] = String(BigInt(meta.preBalances[0]) - 10000n);
    expect(await failed.read()).toMatchObject({
      status: "failed",
      step: "deploy",
      observedDebitLamports: "614675",
    });
    meta.postBalances[1] = "1";
    await expect(failed.read()).rejects.toThrow();
    failed.unchanged();
  }
  const empty = await recordedUpload(0);
  await expect(empty.read()).rejects.toThrow();
  empty.unchanged();
});

test("the loader cannot resume with a re-quoted schedule or a missing frozen estimate", async () => {
  const { path } = await recordedUpload(1);
  const journal = new BootstrapJournal(path, roles, max, "resume");
  checkSchedule(journal, structuredClone(smallTerms), false);
  for (const changed of [
    { ...smallTerms, fees: ["10001", "5000", "10000"] },
    { ...smallTerms, accountRent: "1032574" },
    { ...smallTerms, amounts: { ...smallRent, program: "422301" } },
  ])
    expect(() => checkSchedule(journal, changed, false)).toThrow();
  journal.db.exec("DELETE FROM meta WHERE key='schedule'");
  expect(() => checkSchedule(journal, smallTerms, false)).toThrow();
  journal.close();
});

test("operator reconciliation checks the complete prior effect before accepting an upload step", async () => {
  const { path, rows, rpc, signatures } = await recordedUpload(1);
  const journal = new BootstrapJournal(path, roles, max, "resume");
  const steps = uploadSteps(roles, small, smallRent);
  const verify = uploadVerifier(roles, small, steps, smallTerms);
  const op = new Operator(rpc, journal, payer, async (row, landed) => {
    const check = await verify(0, row, 0n);
    await check(landed);
  });
  const start = () =>
    op.perform("initialize", { instructions: steps[0].instructions }, [buffer]);
  try {
    const meta = rows[0].meta;
    meta.fee = "9999";
    await expect(start()).rejects.toThrow("history");
    meta.fee = "10000";
    meta.postBalances[1] = "99";
    await expect(start()).rejects.toThrow("balance");
    meta.postBalances[1] = smallRent.buffer;
    expect(await start()).toEqual({ signature: signatures[0], slot: "120" });
  } finally {
    journal.close();
  }
});
