import { expect, spyOn, test } from "bun:test";
import { HeliusPacer, pacerFor } from "../src/rpc-pacing";
import { base58, base64 } from "@scure/base";
import {
  ATA_PROGRAM,
  DEVNET_GENESIS_HASH,
  TOKEN_PROGRAM,
  U64_MAX,
  type AccountRead,
} from "@foliocash/contracts";
import {
  account,
  registry,
  mandate,
  key,
  create,
  owner,
  blockhash,
} from "./fixtures";
import {
  DevnetRpc,
  SdkError,
  isTransactionFailure,
  verifyDeployment,
  parseRpcJson,
  sdk,
  readRegistry,
  encodeMandate,
  encodeRegistry,
  validateMint,
  validateTokenAccount,
  deriveAta,
  buildTransaction,
  verifySignedTransaction,
  type RpcFetch,
} from "../src";

test("only recognized lossless RPC errors at signed instruction and account indices can release a reservation", () => {
  const valid = (failure: unknown) => isTransactionFailure(failure, 3, 19);
  for (const failure of [
    "AccountInUse",
    { DuplicateInstruction: "2" },
    { InsufficientFundsForRent: { account_index: "18" } },
    { ProgramExecutionTemporarilyRestricted: { account_index: "0" } },
    { InstructionError: ["0", "InvalidAccountData"] },
    { InstructionError: ["2", { Custom: "4294967295" }] },
    parseRpcJson('{"InstructionError":[2,{"Custom":6110}]}'),
  ])
    expect(valid(failure)).toBe(true);
  for (const failure of [
    null,
    undefined,
    [],
    false,
    true,
    "Success",
    "Err",
    "Rejected",
    "InstructionError",
    "Ok",
    { Ok: null },
    { Err: "AccountInUse" },
    { Unknown: null },
    { InstructionError: null },
    { InstructionError: ["2", { Custom: "6107" }], Ok: null },
    { DuplicateInstruction: "3" },
    { DuplicateInstruction: "02" },
    { InsufficientFundsForRent: { account_index: "19" } },
    {
      ProgramExecutionTemporarilyRestricted: {
        account_index: "1",
        extra: false,
      },
    },
    { InstructionError: ["3", "InvalidArgument"] },
    { InstructionError: ["2"] },
    { InstructionError: ["2", "Custom"] },
    { InstructionError: ["2", "Success"] },
    { InstructionError: [2, "InvalidArgument"] },
    { InstructionError: ["02", { Custom: "123" }] },
    ...[
      "-1",
      "-0",
      "1.1",
      "1e4",
      "02",
      "4294967296",
      4294967295,
      {},
      undefined,
    ].map((Custom) => ({ InstructionError: ["0", { Custom }] })),
    { InstructionError: ["0", { Custom: "0", reason: "extra" }] },
  ])
    expect(valid(failure)).toBe(false);
  for (const invalid of [0, -1, 1.5, 257, NaN, Infinity]) {
    expect(isTransactionFailure("AccountInUse", invalid, 1)).toBe(false);
    expect(isTransactionFailure("AccountInUse", 1, invalid)).toBe(false);
  }
});

const r = registry(),
  m = mandate(r);
const jsonReply = (result: string, id = "1") =>
  Response.json({ jsonrpc: "2.0", id, result: JSON.parse(result) });
const reply = (result: string, id = "1") =>
  new Response('{"jsonrpc":"2.0","id":"' + id + '","result":' + result + "}");
const token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const rpc = (fetch: RpcFetch) =>
  new DevnetRpc("https://example.invalid/private?key=do-not-log", { fetch });

test("signature history refuses contradictory legacy results, future slots and unknown errors", async () => {
  const signature = base58.encode(new Uint8Array(64).fill(11));
  const status = (fields: Record<string, unknown>) =>
    rpc(async (_, init) =>
      reply(
        JSON.stringify({
          context: { slot: 10 },
          value: [{ slot: 10, confirmationStatus: "finalized", ...fields }],
        }),
        JSON.parse(String(init.body)).id,
      ),
    ).getSignatureStatus(signature);
  const err = { InstructionError: [2, { Custom: 6110 }] };
  expect(await status({ err: null, status: { Ok: null } })).toEqual({
    slot: "10",
    confirmationStatus: "finalized",
    err: null,
  });
  expect((await status({ err, status: { Err: err } }))?.err).toEqual({
    InstructionError: ["2", { Custom: "6110" }],
  });
  for (const fields of [
    { err: null, slot: 11 },
    { err: null, status: { Err: err } },
    { err: null, status: { Ok: null, Err: err } },
    { err, status: { Ok: null } },
    { err, status: { Err: "AccountInUse" } },
    { err, status: null },
    { err: "Ok" },
    { err: { InstructionError: [256, "InvalidArgument"] } },
    { err: { InstructionError: [2, "Unknown"] } },
  ])
    await expect(status(fields)).rejects.toThrow();
});

function mint(address: string) {
  const d = new Uint8Array(82);
  d[44] = 6;
  d[45] = 1;
  new DataView(d.buffer).setBigUint64(36, U64_MAX, true);
  return account(address, d);
}
test("account reader checks actual address, owner, executable flag, bump and context", async () => {
  const a = account(m.address, encodeMandate(m), m.programAddress);
  const reader = (value: AccountRead | null) => ({
    getAccount: async () => value,
  });
  expect(await sdk.readMandate(reader(a), a.address)).toEqual(m);
  expect(await sdk.readMandate(reader(null), a.address)).toBeNull();
  const invalid = structuredClone(a);
  invalid.data[9] ^= 1;
  for (const bad of [
    { ...a, address: r.address },
    { ...a, owner: r.address },
    { ...a, executable: true },
    invalid,
    { ...a, contextSlot: "99" },
  ]) {
    await expect(
      sdk.readMandate(reader(bad), a.address, {
        commitment: "confirmed",
        minContextSlot: "100",
      }),
    ).rejects.toThrow();
  }
  await expect(
    sdk.readMandate(reader(a), a.address, { commitment: "processed" } as never),
  ).rejects.toThrow();
  const reg = account(r.address, encodeRegistry(r), r.programAddress);
  expect(await readRegistry(reader(reg), r.address)).toEqual(r);
  reg.data[42] ^= 1;
  await expect(readRegistry(reader(reg), r.address)).rejects.toThrow();
});
test("mint and token-account validation binds six decimals and exact legacy custody", () => {
  const s = r.sources[0];
  const a = mint(s.mint);
  expect(validateMint(a, s.mint)).toEqual({
    address: s.mint,
    supply: String(U64_MAX),
    mintAuthority: null,
    decimals: 6,
  });
  for (const [i, value] of [
    [0, 2],
    [44, 9],
    [45, 0],
    [46, 1],
  ]) {
    const bad = structuredClone(a);
    bad.data[i] = value;
    expect(() => validateMint(bad, s.mint)).toThrow();
  }
  expect(() => validateMint({ ...a, owner: token2022 }, s.mint)).toThrow();
  const binding = {
    address: deriveAta(m.address, s.mint),
    mint: s.mint,
    authority: m.address,
  };
  const token = account(binding.address, new Uint8Array(165));
  token.data.set(base58.decode(s.mint));
  token.data.set(base58.decode(m.address), 32);
  new DataView(token.data.buffer).setBigUint64(64, U64_MAX, true);
  token.data[108] = 1;
  expect(validateTokenAccount(token, binding).amount).toBe(String(U64_MAX));
  for (const i of [0, 32, 72, 108, 109, 121, 129]) {
    const bad = structuredClone(token);
    bad.data[i] ^= 1;
    expect(() => validateTokenAccount(bad, binding)).toThrow();
  }
  expect(() =>
    validateTokenAccount({ ...token, owner: token2022 }, binding),
  ).toThrow();
  expect(() =>
    validateTokenAccount({ ...token, data: new Uint8Array(166) }, binding),
  ).toThrow();
});
test("deployment verification reads a coherent registry and executable programs, independent of DEX", async () => {
  const config = {
    genesisHash: DEVNET_GENESIS_HASH,
    planner: m.planner,
    registry: r,
  } as const;
  const executable = (address: string) => ({
    ...account(address, new Uint8Array(), key("loader")),
    executable: true,
  });
  const accounts = [
    executable(r.programAddress),
    account(r.address, encodeRegistry(r), r.programAddress),
    executable(TOKEN_PROGRAM),
    executable(ATA_PROGRAM),
    mint(r.settlementMint),
    ...r.sources.map((s) => mint(s.mint)),
  ];
  let genesis = false;
  const reader = {
    assertDevnet: async () => {
      genesis = true;
    },
    getMultipleAccounts: async (addresses: readonly string[]) => {
      expect(genesis).toBe(true);
      expect(addresses).toEqual(accounts.map((a) => a.address));
      return { contextSlot: "100", accounts };
    },
  };
  expect(await verifyDeployment(reader, config)).toEqual(r);
  accounts[0].executable = false;
  await expect(verifyDeployment(reader, config)).rejects.toThrow();
  accounts[0].executable = true;
  accounts[5].data[46] = 1;
  await expect(verifyDeployment(reader, config)).rejects.toThrow();
});
test("lossless RPC handles u64 across HTTP, exact minContextSlot, and no credential echo", async () => {
  const max = String(U64_MAX);
  const d = base64.encode(encodeMandate(m));
  const client = rpc(async (_, init) => {
    const raw = String(init.body);
    expect(raw).toContain('"minContextSlot":' + max);
    return reply(
      '{"context":{"slot":' +
        max +
        '},"value":[{"data":["' +
        d +
        '","base64"],"lamports":' +
        max +
        ',"executable":false,"owner":"' +
        m.programAddress +
        '"},null]}',
    );
  });
  const response = await client.getMultipleAccounts([m.address, r.address], {
    commitment: "confirmed",
    minContextSlot: max,
  });
  expect(response.contextSlot).toBe(max);
  expect(response.accounts[0]?.lamports).toBe(max);
  expect(response.accounts[1]).toBeNull();
  expect(parseRpcJson('{"price":0.000000000000000000123}')).toEqual({
    price: "0.000000000000000000123",
  });
  expect(() => parseRpcJson('{"slot":1,"slot":2}')).toThrow();
  const down = rpc(async (url) => {
    throw new Error("network error " + url);
  });
  await expect(down.assertDevnet()).rejects.toThrow(
    "RPC unavailable or malformed response",
  );
  await expect(client.request("sendTransaction", [])).rejects.toThrow();
  await expect(client.request("requestAirdrop", [])).rejects.toThrow();
});
test("status and simulation remain provisional; only devnet and exact signed bytes can be sent", async () => {
  const tx = buildTransaction({
    feePayer: m.owner,
    blockhash,
    instructions: [sdk.buildCreateAndFundInstruction(r, create)],
  });
  const unsigned = tx.serialize();
  tx.sign([owner]);
  const bytes = tx.serialize();
  const signature = await verifySignedTransaction(bytes);
  const methods: string[] = [];
  const client = rpc(async (_, init) => {
    const { method, params, id } = JSON.parse(String(init.body));
    methods.push(method);
    switch (method) {
      case "simulateTransaction":
        expect(params[0]).toBe(base64.encode(unsigned));
        expect(params[1]).toMatchObject({
          sigVerify: false,
          replaceRecentBlockhash: false,
        });
        return reply(
          '{"context":{"slot":1},"value":{"err":null,"logs":[],"unitsConsumed":183477}}',
          id,
        );
      case "getGenesisHash":
        return jsonReply(JSON.stringify(DEVNET_GENESIS_HASH), id);
      case "sendTransaction":
        expect(params[0]).toBe(base64.encode(bytes));
        expect(params[1].maxRetries).toBe(0);
        return jsonReply(JSON.stringify(signature), id);
      case "getSignatureStatuses":
        expect(params[1].searchTransactionHistory).toBe(true);
        return reply(
          '{"context":{"slot":11},"value":[{"slot":10,"confirmationStatus":"processed","err":null}]}',
          id,
        );
      default:
        throw Error("Unexpected method");
    }
  });
  expect((await client.simulate(unsigned)).unitsConsumed).toBe("183477");
  await expect(client.send(unsigned)).rejects.toThrow();
  expect(await client.send(bytes)).toBe(signature);
  expect(await client.getSignatureStatus(signature)).toEqual({
    slot: "10",
    confirmationStatus: "processed",
    err: null,
  });
  expect(methods).toEqual([
    "simulateTransaction",
    "getGenesisHash",
    "sendTransaction",
    "getSignatureStatuses",
  ]);
  const wrong = rpc(async () =>
    jsonReply(JSON.stringify(key("foreign-genesis"))),
  );
  await expect(wrong.send(bytes)).rejects.toThrow("devnet");
  const bad = rpc(async (_, init) => {
    const { id, method } = JSON.parse(String(init.body));
    return jsonReply(
      JSON.stringify(
        method === "getGenesisHash" ? DEVNET_GENESIS_HASH : "mismatch",
      ),
      id,
    );
  });
  await expect(bad.send(bytes)).rejects.toThrow(
    "Unexpected transaction signature",
  );
});

function signedCancel() {
  const tx = buildTransaction({
    feePayer: m.owner,
    blockhash,
    instructions: [sdk.buildCancelInstruction(m)],
  });
  const unsigned = tx.serialize();
  tx.sign([owner]);
  return { unsigned, bytes: tx.serialize() };
}
const refused = {
  code: "INVALID_ARGUMENT",
  message: "Transaction dispatch blocked by the local guard.",
};

test("the dispatch guard runs once after pacing, in the same turn as the original signed payload", async () => {
  const { bytes } = signedCancel();
  const original = base64.encode(bytes);
  const signature = await verifySignedTransaction(bytes);
  const events: string[] = [];
  let now = 0;
  const pacer = new HeliusPacer(
    () => now,
    async (delay) => {
      events.push("wait");
      now += delay;
    },
  );
  const pacing = spyOn(
    pacerFor("devnet.helius-rpc.com")!,
    "run",
  ).mockImplementation((method, timeout, start) =>
    pacer.run(method, timeout, start),
  );
  try {
    const client = new DevnetRpc("https://devnet.helius-rpc.com/test", {
      fetch: async (_, init) => {
        const { method, params, id } = JSON.parse(String(init.body));
        events.push(method);
        if (method === "getGenesisHash")
          return jsonReply(JSON.stringify(DEVNET_GENESIS_HASH), id);
        expect(params).toEqual([
          original,
          {
            encoding: "base64",
            skipPreflight: false,
            preflightCommitment: "confirmed",
            maxRetries: 0,
          },
        ]);
        expect(init.redirect).toBe("error");
        expect(init.signal?.aborted).toBe(false);
        return jsonReply(JSON.stringify(signature), id);
      },
    });
    const copy = Uint8Array.from(bytes);
    const guard = (): undefined => {
      events.push("guard");
      copy.fill(0);
      queueMicrotask(() => events.push("next turn"));
    };
    expect(await client.send(copy, guard)).toBe(signature);
    expect(events).toEqual([
      "getGenesisHash",
      "wait",
      "guard",
      "sendTransaction",
      "next turn",
    ]);
    events.length = 0;
    await expect(client.send(bytes, guard)).rejects.toThrow("pacing limit");
    expect(events).toEqual(["wait", "getGenesisHash"]);
    events.length = 0;
    now = 2_000;
    await expect(
      client.send(bytes, () => {
        events.push("guard");
        if (now > 2_000) throw Error("Expired while queued");
      }),
    ).rejects.toMatchObject(refused);
    expect(events).toEqual(["getGenesisHash", "wait", "guard"]);
  } finally {
    pacing.mockRestore();
  }
});

test("signature verification and a successful devnet check must precede the guard", async () => {
  const { unsigned, bytes } = signedCancel();
  const events: string[] = [];
  let mode = "foreign";
  let fresh = true;
  const client = rpc(async (_, init) => {
    const { method, id } = JSON.parse(String(init.body));
    events.push(method);
    await Promise.resolve();
    fresh = false;
    if (mode === "malformed")
      return jsonReply(JSON.stringify(DEVNET_GENESIS_HASH), "wrong-id");
    return jsonReply(
      JSON.stringify(mode === "foreign" ? key("foreign") : DEVNET_GENESIS_HASH),
      id,
    );
  });
  const guard = (): undefined => {
    events.push("guard");
    if (!fresh) throw Error("Expired while checking genesis");
  };
  await expect(client.send(unsigned, guard)).rejects.toMatchObject({
    code: "BAD_SIGNATURE",
  });
  expect(events).toEqual([]);
  await expect(client.send(bytes, guard)).rejects.toMatchObject({
    code: "WRONG_CLUSTER",
  });
  mode = "malformed";
  await expect(client.send(bytes, guard)).rejects.toMatchObject({
    code: "MALFORMED_RPC",
  });
  expect(events).toEqual(["getGenesisHash", "getGenesisHash"]);
  mode = "delayed";
  fresh = true;
  events.length = 0;
  await expect(client.send(bytes, guard)).rejects.toMatchObject(refused);
  expect(events).toEqual(["getGenesisHash", "guard"]);
});

test("a thrown, malformed or asynchronous guard never sends or exposes caller data", async () => {
  const { bytes } = signedCancel();
  const methods: string[] = [];
  const client = rpc(async (_, init) => {
    const { method, id } = JSON.parse(String(init.body));
    methods.push(method);
    return jsonReply(JSON.stringify(DEVNET_GENESIS_HASH), id);
  });
  const invalid = [
    null,
    false,
    {},
    () => false,
    () => true,
    () => null,
    () => {
      throw new SdkError("RPC_REJECTED", "private marker");
    },
    async () => undefined,
    async () => {
      throw Error("private marker");
    },
  ];
  for (const guard of invalid)
    await expect(client.send(bytes, guard as never)).rejects.toMatchObject(
      refused,
    );
  expect(methods).toEqual(invalid.map(() => "getGenesisHash"));
});

test("a lost or malformed send response never invokes the guard or fetch a second time", async () => {
  const { bytes } = signedCancel();
  for (const lost of [true, false]) {
    const events: string[] = [];
    const client = rpc(async (url, init) => {
      const { method, id } = JSON.parse(String(init.body));
      events.push(method);
      if (method === "getGenesisHash")
        return jsonReply(JSON.stringify(DEVNET_GENESIS_HASH), id);
      if (lost) throw Error("lost " + url);
      return jsonReply(JSON.stringify("different-signature"), id);
    });
    await expect(
      client.send(bytes, () => {
        events.push("guard");
      }),
    ).rejects.toMatchObject(
      lost
        ? {
            code: "RPC_UNAVAILABLE",
            message: "RPC unavailable or malformed response",
          }
        : { code: "MALFORMED_RPC" },
    );
    expect(events).toEqual(["getGenesisHash", "guard", "sendTransaction"]);
  }
});

test("requested post-simulation accounts preserve their order, exact lamports and null entries", async () => {
  const tx = buildTransaction({
    feePayer: m.owner,
    blockhash,
    instructions: [sdk.buildCancelInstruction(m)],
  });
  const client = rpc(async (_, init) => {
    const { params } = JSON.parse(String(init.body));
    expect(params[1].accounts).toEqual({
      encoding: "base64",
      addresses: [m.address, r.address],
    });
    return reply(
      '{"context":{"slot":12},"value":{"err":null,"logs":[],"accounts":[{"owner":"' +
        m.programAddress +
        '","lamports":18446744073709551615,"executable":false,"data":["AQID","base64"]},null]}}',
    );
  });
  const result = await client.simulate(tx.serialize(), {
    accounts: [m.address, r.address],
  });
  expect(result.accounts?.[0]).toEqual({
    address: m.address,
    owner: m.programAddress,
    lamports: String(U64_MAX),
    contextSlot: "12",
    data: Uint8Array.of(1, 2, 3),
    executable: false,
  });
  expect(result.accounts?.[1]).toBeNull();
  const missing = rpc(async () =>
    reply('{"context":{"slot":12},"value":{"err":null,"logs":[]}}'),
  );
  await expect(
    missing.simulate(tx.serialize(), { accounts: [m.address] }),
  ).rejects.toThrow();
});

test("dedicated negative probe requires an advanced active mandate and a signed top-level 6110 simulation", async () => {
  const { planner, payer, execute } = await import("./fixtures");
  const tx = buildTransaction({
    feePayer: payer.publicKey.toBase58(),
    blockhash,
    instructions: [sdk.buildExecuteBatchInstruction(r, m, execute(1))],
  });
  const unsigned = tx.serialize();
  tx.sign([payer, planner]);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes);
  const advanced = structuredClone(m);
  advanced.accounting.sequence = "1";
  advanced.accounting.raised = "200000000";
  advanced.accounting.spent[0] = "240000000";
  const logs = [
    "Program " + m.programAddress + " invoke [1]",
    "Program " + m.programAddress + " failed: custom program error: 0x17de",
  ];
  let sends = 0;
  let finalized = false;
  let switchAfterSimulation = false;
  const events: string[] = [];
  const client = rpc(async (_, init) => {
    const { method, params, id } = JSON.parse(String(init.body));
    events.push(method);
    if (
      method === "getGenesisHash" &&
      switchAfterSimulation &&
      events.at(-2) === "simulateTransaction"
    )
      return jsonReply(JSON.stringify(key("foreign")), id);
    if (method === "getGenesisHash")
      return jsonReply(JSON.stringify(DEVNET_GENESIS_HASH), id);
    if (method === "getAccountInfo") {
      expect(params[1].commitment).toBe("finalized");
      return jsonReply(
        JSON.stringify({
          context: { slot: 75 },
          value: {
            lamports: 222,
            owner: m.programAddress,
            executable: false,
            data: [
              base64.encode(encodeMandate(finalized ? advanced : m)),
              "base64",
            ],
          },
        }),
        id,
      );
    }
    if (method === "simulateTransaction") {
      expect(params[1].sigVerify).toBe(true);
      expect(params[1].minContextSlot).toBe(75);
      return jsonReply(
        JSON.stringify({
          context: { slot: 76 },
          value: { logs, err: { InstructionError: [0, { Custom: 6110 }] } },
        }),
        id,
      );
    }
    if (method === "sendTransaction") {
      expect(params[1].skipPreflight).toBe(true);
      sends++;
      return jsonReply(JSON.stringify(signature), id);
    }
    throw Error("unexpected method");
  });
  await expect(
    client.sendStaleSequenceProbe(bytes, m.programAddress),
  ).rejects.toThrow("advanced sequence");
  expect(sends).toBe(0);
  finalized = true;
  expect(await client.sendStaleSequenceProbe(bytes, m.programAddress)).toBe(
    signature,
  );
  const probe = (guard: () => undefined, raw = bytes) =>
    client.sendStaleSequenceProbe(raw, m.programAddress, guard);
  const guard = (): undefined => {
    events.push("guard");
  };
  const checks = [
    "getGenesisHash",
    "getAccountInfo",
    "simulateTransaction",
    "getGenesisHash",
  ];
  events.length = 0;
  await expect(probe(guard, unsigned)).rejects.toMatchObject({
    code: "BAD_SIGNATURE",
  });
  expect(events).toEqual([]);
  switchAfterSimulation = true;
  await expect(probe(guard)).rejects.toMatchObject({ code: "WRONG_CLUSTER" });
  expect(events).toEqual(checks);
  switchAfterSimulation = false;
  events.length = 0;
  await expect(
    probe(() => {
      guard();
      throw Error("private marker");
    }),
  ).rejects.toMatchObject(refused);
  expect(events).toEqual([...checks, "guard"]);
  events.length = 0;
  expect(await probe(guard)).toBe(signature);
  expect(events).toEqual([...checks, "guard", "sendTransaction"]);
  events.length = 0;
  logs.splice(1, 0, "Program " + r.cpmmProgram + " invoke [2]");
  await expect(probe(guard)).rejects.toThrow();
  expect(events).toEqual(checks.slice(0, 3));
  logs.splice(1, 1);
  advanced.accounting.sequence = "0";
  await expect(
    client.sendStaleSequenceProbe(bytes, m.programAddress),
  ).rejects.toThrow();
  await expect(
    client.sendStaleSequenceProbe(bytes, r.cpmmProgram),
  ).rejects.toThrow();
  const cancel = buildTransaction({
    feePayer: m.owner,
    blockhash,
    instructions: [sdk.buildCancelInstruction(m)],
  });
  cancel.sign([owner]);
  await expect(
    client.sendStaleSequenceProbe(cancel.serialize(), m.programAddress),
  ).rejects.toThrow();
  expect(sends).toBe(2);
});
