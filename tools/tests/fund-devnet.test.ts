import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVNET_GENESIS_HASH, SYSTEM_PROGRAM } from "@foliocash/contracts";
import { decodeTransaction, verifySignedTransaction } from "@foliocash/sdk";
import {
  ComputeBudgetProgram,
  Keypair,
  Message,
  SystemProgram,
} from "@solana/web3.js";
import { fundDevnet, fundingArgs } from "../fund-devnet";
import { programDataAddress } from "../bootstrap/loader";

const savedFetch = globalThis.fetch;
const temp: string[] = [];
afterEach(() => {
  globalThis.fetch = savedFetch;
  for (const dir of temp.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const address = () => Keypair.generate().publicKey.toBase58();
const max = "1570005000";
const flags = (hash: string, mode = "--apply") => [
  mode,
  "--approval-sha256",
  hash,
  "--max-lamports",
  max,
];
const native = (n: bigint) => ({
  executable: false,
  owner: SYSTEM_PROGRAM,
  lamports: String(n),
  data: ["", "base64"],
});

/** Ephemeral fixture keys. All transport calls terminate in the in-memory RPC below. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "folio-test-funding-"));
  temp.push(dir);
  const payer = Keypair.generate(),
    ownerPath = join(dir, "test-owner.json");
  const input = {
    genesisHash: DEVNET_GENESIS_HASH,
    programAddress: address(),
    programSha256: "a".repeat(64),
    testReserveOwner: payer.publicKey.toBase58(),
    upgradeAuthority: address(),
    bootstrapAuthority: address(),
    liquidityAuthority: address(),
    planner: address(),
    relayer: address(),
    mintAuthority: address(),
    grantTreasury: address(),
    claimLimit: "50",
    testReservePerSource: "5000000000",
    relayerBudgetLamports: "5000000",
    maxAttemptFeeLamports: "10000",
    ammConfigIndex: 0,
  };
  const file = join(dir, "launch.json");
  const journal = join(dir, "fund-devnet-" + input.programAddress + ".sqlite");
  writeFileSync(ownerPath, JSON.stringify([...payer.secretKey]), {
    mode: 0o600,
  });
  writeFileSync(file, JSON.stringify(input));
  const env = {
    FOLIOCASH_BOOTSTRAP_INPUT_PATH: file,
    FOLIOCASH_BOOTSTRAP_AUTHORITY: input.bootstrapAuthority,
    FOLIOCASH_PROGRAM_ID: input.programAddress,
    FOLIOCASH_TEST_RESERVE_OWNER: input.testReserveOwner,
    FOLIOCASH_UPGRADE_AUTHORITY: input.upgradeAuthority,
    FOLIOCASH_LIQUIDITY_AUTHORITY: input.liquidityAuthority,
    FOLIOCASH_BUFFER_ADDRESS: address(),
    OWNER_KEYPAIR_PATH: ownerPath,
    SOLANA_RPC_URL: "https://rpc.invalid",
  };
  const state = {
    genesis: String(DEVNET_GENESIS_HASH),
    owner: 2_000_000_000n,
    rent: 329_600n,
    fee: 5000n,
    blockedRole: "",
    usedBufferAt: "",
    nonNative: false,
    finalizedReads: 0,
    blockhashSlot: 100,
    blockAtRead: 0,
    estimatedDebit: BigInt(max),
    signedDebit: BigInt(max),
    height: 50,
    interrupt: false,
    history: true,
    error: false,
    wrongCredit: "",
    wrongFee: false,
    wrongDebit: false,
    wrongBytes: false,
    journaled: false,
  };
  const calls: string[] = [],
    messages: string[] = [],
    sent: string[] = [];
  const simulations: boolean[] = [];
  const confirmed = address(),
    finalized = address();
  const keys = [
    input.upgradeAuthority,
    input.bootstrapAuthority,
    input.liquidityAuthority,
  ];
  const credits = new Map(
    keys.map((k, i) => [k, ["350000000", "720000000", "500000000"][i]]),
  );
  const row = () => {
    const db = new Database(journal, { readonly: true });
    try {
      return db
        .query<
          { bytes: Uint8Array; cost: string; state: string; signature: string },
          []
        >("SELECT bytes, cost, state, signature FROM steps")
        .get();
    } finally {
      db.close();
    }
  };
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    const { method, id, params } = JSON.parse(String(init.body));
    calls.push(method);
    const result = (value: unknown) =>
      Response.json({ jsonrpc: "2.0", id, result: value });
    const context = (value: unknown, slot = 100) =>
      result({ context: { slot }, value });
    const landed = sent.length > 0 && state.history;
    const err = state.error ? { InstructionError: [0, "Failed"] } : null;
    switch (method) {
      case "getGenesisHash":
        return result(state.genesis);
      case "getMinimumBalanceForRentExemption":
        return result(String(state.rent));
      case "getLatestBlockhash":
        return context(
          {
            blockhash:
              params[0].commitment === "finalized" ? finalized : confirmed,
            lastValidBlockHeight: 200,
          },
          state.blockhashSlot,
        );
      case "getFeeForMessage":
        messages.push(params[0]);
        return context(String(state.fee));
      case "getMultipleAccounts": {
        if (params[1].commitment === "finalized") state.finalizedReads++;
        return context(
          params[0].map((key: string) => {
            if (key === input.testReserveOwner)
              return state.nonNative
                ? { ...native(state.owner), owner: input.mintAuthority }
                : native(state.owner);
            if (
              key === env.FOLIOCASH_BUFFER_ADDRESS &&
              params[1].commitment === state.usedBufferAt
            )
              return native(0n);
            if (
              key === state.blockedRole ||
              (key === input.bootstrapAuthority &&
                state.blockAtRead === state.finalizedReads)
            )
              return native(1n);
            return null;
          }),
        );
      }
      case "getSignatureStatuses":
        if (sent.length && state.interrupt) throw Error("lost response");
        return context([
          landed ? { slot: 100, confirmationStatus: "finalized", err } : null,
        ]);
      case "getBlockHeight":
        return result(state.height);
      case "simulateTransaction":
        simulations.push(params[1].sigVerify);
        return context({
          err: null,
          logs: [],
          accounts: [
            native(
              state.owner -
                (params[1].sigVerify
                  ? state.signedDebit
                  : state.estimatedDebit),
            ),
          ],
        });
      case "sendTransaction": {
        const bytes = Buffer.from(params[0], "base64");
        const sig = await verifySignedTransaction(bytes);
        const stored = row();
        state.journaled =
          stored?.state === "submitted" &&
          stored.signature === sig &&
          stored.cost === max &&
          bytes.equals(stored.bytes);
        sent.push(params[0]);
        return result(sig);
      }
      case "getTransaction": {
        if (!landed) return result(null);
        const { message } = decodeTransaction(Buffer.from(sent[0], "base64"));
        const accounts = message.staticAccountKeys.map((k) => k.toBase58());
        const preBalances = accounts.map((k, i) =>
          i === 0 ? String(state.owner) : credits.has(k) ? "0" : "1",
        );
        const postBalances = accounts.map((k, i) =>
          i === 0
            ? String(state.owner - BigInt(max) + (state.wrongDebit ? 1n : 0n))
            : k === state.wrongCredit
              ? "1"
              : (credits.get(k) ?? "1"),
        );
        return result({
          slot: 100,
          transaction: [state.wrongBytes ? "AAAA" : sent[0], "base64"],
          meta: {
            err,
            fee: state.wrongFee ? "4999" : "5000",
            preBalances,
            postBalances,
          },
        });
      }
      default:
        throw Error("Unexpected RPC");
    }
  }) as typeof fetch;
  const run = (args: string[]) => fundDevnet(args, env, dir);
  const dry = () => run(["--dry-run"]);
  const approve = async () => (await dry()).approvalSha256;
  return {
    run,
    dry,
    approve,
    state,
    env,
    input,
    file,
    journal,
    row,
    simulations,
    sent,
    messages,
    calls,
    keys,
    confirmed,
    finalized,
  };
}

test("funding accepts one explicit mode, exact digest and exact total cap", () => {
  const args = flags("f".repeat(64));
  for (const argv of [
    [],
    ["--apply"],
    ["--resume"],
    ["--dry-run", ...args],
    flags("invalid"),
    [...args, "--resume"],
    [...args.slice(0, 4), "1570005001"],
    [...args.slice(0, 4), "01570005000"],
    [...args.slice(0, 4), "1570004999"],
  ])
    expect(() => fundingArgs(argv)).toThrow();
  expect(fundingArgs(["--", "--dry-run"])).toEqual({ mode: "dry-run" });
});

test("dry-run quotes the three exact transfers with both compute instructions, no key or journal", async () => {
  const f = fixture();
  f.env.OWNER_KEYPAIR_PATH = "absent";
  f.state.owner = BigInt(max) + f.state.rent - 1n;
  const result = await f.dry();
  expect(result).toMatchObject({
    mode: "dry-run",
    signed: false,
    submitted: false,
    feeLamports: "5000",
    funded: false,
    debitLamports: max,
    shortfallLamports: "1",
    retainedLamports: "329600",
    contextSlot: "100",
  });
  expect(JSON.stringify(result)).not.toContain(f.env.SOLANA_RPC_URL);
  const message = Message.from(Buffer.from(f.messages[0], "base64"));
  expect(message.recentBlockhash).toBe(f.finalized);
  expect(message.header.numRequiredSignatures).toBe(1);
  const keys = message.staticAccountKeys.map((k) => k.toBase58());
  expect(keys[0]).toBe(f.input.testReserveOwner);
  const ops = message.compiledInstructions;
  expect(ops.map((ix) => keys[ix.programIdIndex])).toEqual([
    ...Array(2).fill(ComputeBudgetProgram.programId.toBase58()),
    ...Array(3).fill(SYSTEM_PROGRAM),
  ]);
  expect(ops[0].data).toEqual(
    new Uint8Array(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }).data,
    ),
  );
  expect(ops[1].data).toEqual(
    new Uint8Array(
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0n }).data,
    ),
  );
  for (const [i, ix] of ops.slice(2).entries()) {
    expect(ix.accountKeyIndexes.map((n) => keys[n])).toEqual([
      f.input.testReserveOwner,
      f.keys[i],
    ]);
    expect(ix.data).toEqual(
      new Uint8Array(
        SystemProgram.transfer({
          fromPubkey: message.staticAccountKeys[0],
          toPubkey: message.staticAccountKeys[ix.accountKeyIndexes[1]],
          lamports: [350000000n, 720000000n, 500000000n][i],
        }).data,
      ),
    );
  }
  expect(f.state.finalizedReads).toBe(1);
  expect(f.calls.every((m) => m.startsWith("get"))).toBe(true);
  await expect(f.run(flags(result.approvalSha256))).rejects.toThrow(
    "Insufficient",
  );
  expect(existsSync(f.journal)).toBe(false);
});

test("approval binds launch input, destinations, authority pins and genesis before signing", async () => {
  const f = fixture(),
    args = flags(await f.approve());
  for (const patch of [
    { liquidityAuthority: address() },
    { programSha256: "b".repeat(64) },
    { grantTreasury: f.input.testReserveOwner },
    { upgradeAuthority: address() },
  ]) {
    writeFileSync(f.file, JSON.stringify({ ...f.input, ...patch }));
    await expect(f.run(args)).rejects.toThrow();
  }
  writeFileSync(f.file, JSON.stringify(f.input));
  f.state.genesis = address();
  await expect(f.run(args)).rejects.toThrow("devnet");
  expect(existsSync(f.journal)).toBe(false);
  expect(f.simulations).toEqual([]);
  expect(f.sent).toEqual([]);
});

test("a finalized account snapshot older than the quoted blockhash fails closed", async () => {
  const f = fixture();
  f.state.blockhashSlot = 101;
  await expect(f.dry()).rejects.toThrow("predates requested context");
  expect(existsSync(f.journal)).toBe(false);
  expect(f.sent).toEqual([]);
});

test("independent liquidity and unused buffer pins are mandatory, distinct and bound into approval", async () => {
  const f = fixture(),
    digest = await f.approve();
  const original = f.env.FOLIOCASH_BUFFER_ADDRESS;
  for (const buffer of [
    "",
    f.input.mintAuthority,
    f.input.testReserveOwner,
    f.input.liquidityAuthority,
    f.input.programAddress,
    programDataAddress(address()).toBase58(),
  ]) {
    f.env.FOLIOCASH_BUFFER_ADDRESS = buffer;
    await expect(f.dry()).rejects.toThrow();
  }
  f.env.FOLIOCASH_BUFFER_ADDRESS = address();
  expect(await f.approve()).not.toBe(digest);
  await expect(f.run(flags(digest))).rejects.toThrow("approval");
  f.env.FOLIOCASH_BUFFER_ADDRESS = original;
  for (const used of ["confirmed", "finalized"]) {
    f.state.usedBufferAt = used;
    await expect(f.run(flags(digest))).rejects.toThrow("deployment");
  }
  f.state.usedBufferAt = "";
  for (const pin of ["", address()]) {
    f.env.FOLIOCASH_LIQUIDITY_AUTHORITY = pin;
    await expect(f.dry()).rejects.toThrow("Liquidity");
  }
  expect(existsSync(f.journal)).toBe(false);
  expect(f.simulations).toEqual([]);
  expect(f.sent).toEqual([]);
});

test("rejects non-native owner, deployment, non-empty roles, excess fee and mismatched or readable signer", async () => {
  const f = fixture(),
    args = flags(await f.approve());
  for (const role of [
    ...f.keys,
    f.input.grantTreasury,
    f.input.relayer,
    f.input.programAddress,
  ]) {
    f.state.blockedRole = role;
    await expect(f.run(args)).rejects.toThrow();
  }
  f.state.blockedRole = "";
  f.state.nonNative = true;
  await expect(f.run(args)).rejects.toThrow("Invalid wallet");
  f.state.nonNative = false;
  f.state.fee++;
  await expect(f.run(args)).rejects.toThrow("fee");
  f.state.fee--;
  chmodSync(f.env.OWNER_KEYPAIR_PATH, 0o644);
  await expect(f.run(args)).rejects.toThrow("private");
  chmodSync(f.env.OWNER_KEYPAIR_PATH, 0o600);
  writeFileSync(
    f.env.OWNER_KEYPAIR_PATH,
    JSON.stringify([...Keypair.generate().secretKey]),
  );
  await expect(f.run(args)).rejects.toThrow("mismatch");
  expect(existsSync(f.journal)).toBe(false);
  expect(f.simulations).toEqual([]);
  expect(f.sent).toEqual([]);
});

for (const stage of ["before signing", "before signed simulation"]) {
  test("recipient change blocks funding " + stage, async () => {
    const f = fixture(),
      args = flags(await f.approve());
    f.state.blockAtRead = stage === "before signing" ? 3 : 4;
    await expect(f.run(args)).rejects.toThrow("empty");
    expect(f.simulations).toEqual([false]);
    expect(f.sent).toEqual([]);
    expect(f.row()?.state).toBe(
      stage === "before signing" ? undefined : "prepared",
    );
  });
}

test("signed simulation must reproduce the approved debit", async () => {
  const f = fixture(),
    args = flags(await f.approve());
  f.state.signedDebit--;
  await expect(f.run(args)).rejects.toThrow("simulation");
  expect(f.simulations).toEqual([false, true]);
  expect(f.sent).toEqual([]);
});

test("journals the original signature, prices the actual message and verifies all finalized effects only once", async () => {
  const f = fixture(),
    digest = await f.approve();
  await expect(f.run(flags(digest, "--resume"))).rejects.toThrow();
  expect(existsSync(f.journal)).toBe(false);
  const result = await f.run(flags(digest));
  expect(result).toMatchObject({
    status: "finalized",
    slot: "100",
    debitLamports: max,
    payerAfterLamports: "429995000",
    signature: await verifySignedTransaction(Buffer.from(f.sent[0], "base64")),
  });
  const msg = decodeTransaction(Buffer.from(f.sent[0], "base64")).message;
  expect(msg.recentBlockhash).toBe(f.confirmed);
  expect(f.messages.slice(-2)).toEqual(
    Array(2).fill(Buffer.from(msg.serialize()).toString("base64")),
  );
  expect(f.state.journaled).toBe(true);
  await expect(f.run(flags(digest))).rejects.toThrow();
  f.state.blockedRole = f.keys[0];
  expect(await f.run(flags(digest, "--resume"))).toMatchObject({
    status: "finalized",
  });
  expect(f.simulations).toEqual([false, true]);
  expect(f.sent).toHaveLength(1);
});

test("interrupted submission reconciles the durable identity, no replacement after expiry", async () => {
  const f = fixture(),
    digest = await f.approve(),
    resume = flags(digest, "--resume");
  f.state.interrupt = true;
  await expect(f.run(flags(digest))).rejects.toThrow();
  expect(f.row()?.state).toBe("submitted");
  f.state.interrupt = false;
  f.state.history = false;
  f.state.height = 201;
  await expect(f.run(resume)).rejects.toThrow("Expired");
  f.state.history = true;
  f.state.blockedRole = f.keys[0];
  expect(await f.run(resume)).toMatchObject({ status: "finalized" });
  expect(f.sent).toHaveLength(1);
});

test("a prepared transfer resumes only the exact reviewed, signed message after prices recover", async () => {
  const f = fixture(),
    digest = await f.approve();
  f.state.blockAtRead = 4;
  await expect(f.run(flags(digest))).rejects.toThrow("empty");
  const prepared = f.row()!;
  expect(prepared.state).toBe("prepared");
  f.state.blockAtRead = 0;
  f.state.fee--;
  await expect(f.run(flags(digest, "--resume"))).rejects.toThrow("observation");
  expect(f.sent).toEqual([]);
  f.state.fee++;
  expect(await f.run(flags(digest, "--resume"))).toMatchObject({
    status: "finalized",
    signature: prepared.signature,
  });
  expect(f.sent).toEqual([Buffer.from(prepared.bytes).toString("base64")]);
  expect(f.simulations).toEqual([false, true]);
});

test("resume rejects a changed launch, alien steps or loss of the recorded transaction", async () => {
  const f = fixture(),
    digest = await f.approve();
  f.state.interrupt = true;
  await expect(f.run(flags(digest))).rejects.toThrow();
  f.state.interrupt = false;
  const buffer = f.env.FOLIOCASH_BUFFER_ADDRESS;
  f.env.FOLIOCASH_BUFFER_ADDRESS = address();
  await expect(f.run(flags(await f.approve(), "--resume"))).rejects.toThrow(
    "identity",
  );
  f.env.FOLIOCASH_BUFFER_ADDRESS = buffer;
  const db = new Database(f.journal, { readwrite: true });
  try {
    db.exec("UPDATE steps SET name='other'");
    await expect(f.run(flags(digest, "--resume"))).rejects.toThrow("sequence");
    db.exec("DELETE FROM steps");
    await expect(f.run(flags(digest, "--resume"))).rejects.toThrow(
      "Missing prior",
    );
  } finally {
    db.close();
  }
  expect(f.sent).toHaveLength(1);
  expect(f.simulations).toEqual([false, true]);
});

for (const fault of [
  "wrongCredit",
  "wrongFee",
  "wrongDebit",
  "wrongBytes",
  "error",
] as const) {
  test(
    "refuses inconsistent finalized funding evidence and replay for " + fault,
    async () => {
      const f = fixture(),
        digest = await f.approve();
      if (fault === "wrongCredit") f.state.wrongCredit = f.keys[2];
      else f.state[fault] = true;
      await expect(f.run(flags(digest))).rejects.toThrow();
      await expect(f.run(flags(digest, "--resume"))).rejects.toThrow();
      expect(f.sent).toHaveLength(1);
    },
  );
}
