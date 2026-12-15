import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import {
  ATA_PROGRAM,
  DEVNET_GENESIS_HASH,
  DevnetConfigSchema,
  encodeRegistry,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
} from "@foliocash/contracts";
import {
  decodeTransaction,
  DevnetRpc,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { manifestHash } from "@foliocash/service-auth";
import { attest } from "../bootstrap/audit";
import {
  budgetFor,
  identities,
  InputSchema,
  launchInputSha256,
} from "../bootstrap/input";
import { LOADER_V3, programDataAddress } from "../bootstrap/loader";
import { cliFundingArgs, fundCli, verifyCliFunding } from "../fund-cli";
import { fundDevnet } from "../fund-devnet";

const originalFetch = globalThis.fetch;
const temp: string[] = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const dir of temp.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const address = () => Keypair.generate().publicKey.toBase58();
const roles = (planner: string, relayer: string) => [
  "--planner",
  planner,
  "--relayer",
  relayer,
];
const flags = (hash: string, mode = "--apply") => [
  mode,
  "--approval-sha256",
  hash,
  "--max-lamports",
  "434600",
];
const account = (
  owner: string,
  data = Buffer.alloc(0),
  executable = false,
  lamports = 1n,
) => ({
  owner,
  data: [data.toString("base64"), "base64"],
  executable,
  lamports: String(lamports),
});
const native = (amount: bigint) =>
  account(SYSTEM_PROGRAM, Buffer.alloc(0), false, amount);

/** Synthetic launch, loader, RPC bank, owner and bootstrap identities. */
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "folio-cli-funding-"));
  temp.push(dir);
  const write = (name: string, data: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
    return path;
  };
  const owner = Keypair.generate(),
    bootstrap = Keypair.generate();
  const code = Buffer.alloc(64, 7);
  const input = InputSchema.parse({
    genesisHash: DEVNET_GENESIS_HASH,
    programAddress: address(),
    programSha256: createHash("sha256").update(code).digest("hex"),
    testReserveOwner: owner.publicKey.toBase58(),
    upgradeAuthority: address(),
    bootstrapAuthority: bootstrap.publicKey.toBase58(),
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
  });
  const { registry, assets, allocation } = await identities(input);
  const planner = address(),
    relayer = address(),
    table = address();
  const config = DevnetConfigSchema.parse({
    genesisHash: input.genesisHash,
    registry: { ...registry, clientMetadata: { lookupTableAddress: table } },
    planner: input.planner,
  });
  const costs = {
    contextSlot: "80",
    baseFee: "5000",
    mint: "500000",
    ata: "700000",
    mandate: "1000000",
    registry: "2000000",
    pool: "2000000",
    observation: "10000000",
    alt: "2000000",
    walletRent: "329600",
    metadataRent: "1500000",
    lifecycleLamports: "5925000",
    grantLamports: "8887500",
    grantFeeAndRentLamports: "2805000",
  };
  const budget = budgetFor(input, registry, costs);
  const benchmarks = { fixture: "offline" };
  const dataAddress = programDataAddress(input.programAddress);
  const report = {
    inputHash: launchInputSha256(input),
    genesisHash: input.genesisHash,
    configHash: manifestHash(config),
    budgetHash: manifestHash(budget),
    benchmarkHash: manifestHash(benchmarks),
    registry: registry.address,
    registryHash: registry.registryHash,
    lookupTable: table,
    allocation,
    mints: assets.map((a, i) => ({
      address: a.mint.toBase58(),
      decimals: 6,
      supply: [...allocation.sources, allocation.settlement][i].supply,
      mintAuthority: null,
      name: a.name,
      symbol: a.symbol,
      metadata: a.metadata.toBase58(),
      freezeAuthority: null,
    })),
    executable: {
      address: input.programAddress,
      programData: dataAddress.toBase58(),
      upgradeAuthority: input.upgradeAuthority,
      slot: "70",
      bytes: code.length,
      sha256: input.programSha256,
    },
    costs,
  };
  const env = {
    FOLIOCASH_BOOTSTRAP_INPUT_PATH: write("launch", input),
    FOLIOCASH_BOOTSTRAP_AUTHORITY: input.bootstrapAuthority,
    FOLIOCASH_PROGRAM_ID: input.programAddress,
    FOLIOCASH_TEST_RESERVE_OWNER: input.testReserveOwner,
    FOLIOCASH_UPGRADE_AUTHORITY: input.upgradeAuthority,
    FOLIOCASH_LIQUIDITY_AUTHORITY: input.liquidityAuthority,
    FOLIOCASH_BUFFER_ADDRESS: address(),
    FOLIOCASH_BENCHMARKS_PATH: write("mapping", benchmarks),
    FOLIOCASH_LAUNCH_BUDGET_PATH: write("budget", budget),
    FOLIOCASH_REGISTRY_PATH: write("config", config),
    FOLIOCASH_MANIFEST_PATH: write("report", attest(report, bootstrap)),
    OWNER_KEYPAIR_PATH: write("owner", [...owner.secretKey]),
    SOLANA_RPC_URL: "https://rpc.invalid/?token=fixture",
  };
  const program = Buffer.alloc(36),
    data = Buffer.alloc(45 + code.length);
  program.writeUInt32LE(2);
  program.set(dataAddress.toBytes(), 4);
  data.writeUInt32LE(3);
  data.writeBigUInt64LE(70n, 4);
  data[12] = 1;
  data.set(new PublicKey(input.upgradeAuthority).toBytes(), 13);
  data.set(code, 45);
  const journal = join(dir, "fund-cli-" + input.programAddress + ".sqlite");
  const row = () => {
    const db = new Database(journal, { readonly: true, create: false });
    try {
      return db
        .query<
          { state: string; cost: string; signature: string; bytes: Uint8Array },
          []
        >("SELECT state,cost,signature,bytes FROM steps WHERE name='fund-cli'")
        .get();
    } finally {
      db.close();
    }
  };
  const state = {
    fault: "",
    owner: 2_000_000n,
    fee: 5000n,
    height: 100,
    historyAt: 0,
    reads: 0,
    mintReads: 0,
    mintAt: 0,
    landed: true,
    journaled: false,
  };
  const blockhash = address();
  const sent: string[] = [],
    quotes: string[] = [],
    simulations: { signed: boolean; bytes: string }[] = [];
  const history: string[] = [];
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    const { method, id, params } = JSON.parse(String(init.body));
    const result = (value: unknown) =>
      Response.json({ id, jsonrpc: "2.0", result: value });
    const context = (value: unknown, slot = 100) =>
      result({ context: { slot }, value });
    const fault = state.fault;
    const landed = sent.length > 0 && state.landed;
    const err =
      fault === "failure"
        ? { InsufficientFundsForRent: { account_index: 1 } }
        : fault === "malformed-error"
          ? { InsufficientFundsForRent: {} }
          : null;
    switch (method) {
      case "getGenesisHash":
        return result(fault === "network" ? address() : DEVNET_GENESIS_HASH);
      case "getAccountInfo":
        if (params[0] === input.programAddress)
          return context(account(LOADER_V3.toBase58(), program, true));
        if (params[0] === dataAddress.toBase58())
          return context(
            account(
              LOADER_V3.toBase58(),
              fault === "loader" ? Buffer.alloc(109) : data,
            ),
          );
        throw Error("Unknown program");
      case "getMinimumBalanceForRentExemption":
        return result(
          fault === "rent-" + params[1].commitment ? "329599" : "329600",
        );
      case "getLatestBlockhash":
        return context({ blockhash, lastValidBlockHeight: 120 });
      case "getFeeForMessage":
        quotes.push(params[0]);
        return context(String(state.fee));
      case "getMultipleAccounts": {
        const commitment = params[1].commitment;
        if (commitment === "finalized") {
          if (params[0][0] === input.testReserveOwner) state.reads++;
          else {
            if (
              params[0].join() !== report.mints.map((m) => m.address).join() ||
              params[1].minContextSlot !== 100
            )
              throw Error("Unbound finalized mint read");
            state.mintReads++;
          }
        }
        return context(
          params[0].map((key: string) => {
            if (key === input.testReserveOwner) return native(state.owner);
            if (fault === "before-deployment") return null;
            if (key === relayer)
              return fault === "used-" + commitment ? native(1n) : null;
            if (key === registry.address)
              return fault === "registry"
                ? null
                : account(
                    input.programAddress,
                    Buffer.from(encodeRegistry(registry)),
                  );
            if (
              [input.programAddress, TOKEN_PROGRAM, ATA_PROGRAM].includes(key)
            )
              return account(LOADER_V3.toBase58(), Buffer.alloc(0), true);
            const asset = report.mints.find((m) => m.address === key);
            if (!asset) throw Error("Unknown mint");
            const mint = Buffer.alloc(82);
            mint[44] = 6;
            mint[45] = 1;
            let supply = BigInt(asset.supply);
            if (
              commitment === "finalized" &&
              (!state.mintAt || state.mintReads === state.mintAt)
            ) {
              if (fault === "burn") supply--;
              if (asset === report.mints[3]) {
                if (fault === "missing-mint") return null;
                if (fault === "minted") supply++;
                if (fault === "active-mint") mint.writeUInt32LE(1);
                if (fault === "freeze") mint.writeUInt32LE(1, 46);
                if (fault === "decimals") mint[44] = 9;
                if (fault === "token-program")
                  return account(SYSTEM_PROGRAM, mint);
              }
            }
            mint.writeBigUInt64LE(supply, 36);
            return account(TOKEN_PROGRAM, mint);
          }),
        );
      }
      case "getSignaturesForAddress": {
        const [recipient, { commitment, minContextSlot, limit }] = params;
        if (recipient !== relayer || minContextSlot !== 100 || limit !== 1)
          throw Error("Unbound history request");
        history.push(commitment);
        if (fault === "malformed") return result(null);
        return result(
          fault === "history-" + commitment || state.historyAt === state.reads
            ? [{}]
            : [],
        );
      }
      case "simulateTransaction": {
        const [bytes, { sigVerify: signed, accounts }] = params;
        if (
          accounts.addresses.join() !== [input.testReserveOwner, relayer].join()
        )
          throw Error("Expected both funding accounts");
        simulations.push({ signed, bytes });
        const mismatch = fault === (signed ? "signed" : "unsigned");
        return context({
          err: null,
          logs: [],
          accounts: [
            native(
              state.owner -
                429600n -
                state.fee +
                (fault === "simulation-debit" ? 1n : 0n),
            ),
            native(mismatch ? 429599n : 429600n),
          ],
        });
      }
      case "getBlockHeight":
        return result(state.height);
      case "getSignatureStatuses":
        if (sent.length && fault === "interrupt") throw Error("interrupted");
        return context(
          [landed ? { slot: 105, confirmationStatus: "finalized", err } : null],
          fault === "future-slot" ? 104 : 106,
        );
      case "sendTransaction": {
        const raw = Buffer.from(params[0], "base64");
        const signature = await verifySignedTransaction(raw),
          record = row();
        state.journaled =
          record?.state === "submitted" &&
          record.signature === signature &&
          record.cost === String(429600n + state.fee) &&
          raw.equals(record.bytes);
        sent.push(params[0]);
        return result(signature);
      }
      case "getTransaction": {
        if (!landed) return result(null);
        const keys = decodeTransaction(
          Buffer.from(sent[0], "base64"),
        ).message.staticAccountKeys.map((k) => k.toBase58());
        return result({
          slot: 105,
          transaction: [fault === "bytes" ? "AAAA" : sent[0], "base64"],
          meta: {
            ...(fault === "status" ? { status: { Err: "invalid" } } : {}),
            err,
            fee: String(state.fee + (fault === "fee" ? 1n : 0n)),
            preBalances: keys.map((k, i) =>
              i === 0
                ? String(state.owner)
                : k === relayer && fault !== "pre"
                  ? "0"
                  : "1",
            ),
            postBalances: keys.map((k, i) =>
              i === 0
                ? String(
                    state.owner -
                      429600n -
                      state.fee +
                      (fault === "debit" ? 1n : 0n),
                  )
                : k === relayer
                  ? fault === "credit"
                    ? "429599"
                    : "429600"
                  : "1",
            ),
          },
        });
      }
      default:
        throw Error("Unexpected method");
    }
  }) as typeof fetch;
  const run = (tail: string[], prefix = roles(planner, relayer)) =>
    fundCli([...prefix, ...tail], env, dir);
  const dry = () => run(["--dry-run"]);
  const approve = async () => (await dry()).approvalSha256;
  return {
    dir,
    run,
    dry,
    approve,
    write,
    state,
    journal,
    row,
    input,
    env,
    planner,
    relayer,
    report,
    bootstrap,
    simulations,
    quotes,
    history,
    sent,
  };
}

test("the gate reconstructs the approved public transfer without trusting a journal or signer", async () => {
  const f = await fixture();
  const { approvalSha256: hash, intent } = await f.dry();
  await f.run(flags(hash));
  const signature = f.row()!.signature;
  const env = {
    ...f.env,
    OWNER_KEYPAIR_PATH: "absent",
    FOLIOCASH_CLI_FUNDING_SHA256: hash,
  };
  const rpc = new DevnetRpc(env.SOLANA_RPC_URL);
  const binding = {
    owner: f.input.testReserveOwner,
    relayer: f.relayer,
    planner: f.planner,
    fundingSignature: signature,
  };
  expect(await verifyCliFunding(rpc, env, binding)).toEqual({
    slot: "105",
    credit: "429600",
    retained: "329600",
  });
  for (const change of [
    { planner: address() },
    { owner: address() },
    { relayer: address() },
    {
      fundingSignature:
        signature.slice(0, -1) + (signature.endsWith("1") ? "2" : "1"),
    },
  ])
    await expect(
      verifyCliFunding(rpc, env, { ...binding, ...change }),
    ).rejects.toThrow();
  for (const change of [
    { FOLIOCASH_CLI_FUNDING_SHA256: "" },
    { FOLIOCASH_BUFFER_ADDRESS: f.planner },
    { FOLIOCASH_LIQUIDITY_AUTHORITY: address() },
  ])
    await expect(
      verifyCliFunding(rpc, { ...env, ...change }, binding),
    ).rejects.toThrow();
  // A valid digest for a *different* recipient cannot make the original
  // signature authorize that transfer, even if an RPC reused the metadata.
  const other = address();
  const otherHash = createHash("sha256")
    .update(
      JSON.stringify({
        ...intent,
        relayer: other,
        transfers: [{ ...intent.transfers[0], address: other }],
      }),
    )
    .digest("hex");
  await expect(
    verifyCliFunding(
      rpc,
      { ...env, FOLIOCASH_CLI_FUNDING_SHA256: otherHash },
      { ...binding, relayer: other },
    ),
  ).rejects.toThrow("Wallet changed the reviewed message");
  for (const fault of [
    "fee",
    "debit",
    "pre",
    "credit",
    "status",
    "failure",
    "bytes",
  ]) {
    f.state.fault = fault;
    await expect(verifyCliFunding(rpc, env, binding)).rejects.toThrow();
  }
  f.state.landed = false;
  await expect(verifyCliFunding(rpc, env, binding)).rejects.toThrow();
  expect(f.sent).toHaveLength(1);
});

test("the shared transfer code preserves the pre-deployment approval format and separates journals", async () => {
  const f = await fixture();
  f.state.fault = "before-deployment";
  f.state.owner = 2_000_000_000n;
  const original = {
    purpose: "foliocash-devnet-funding-v1",
    genesisHash: DEVNET_GENESIS_HASH,
    programAddress: f.input.programAddress,
    buffer: f.env.FOLIOCASH_BUFFER_ADDRESS,
    launchInputSha256: launchInputSha256(f.input),
    payer: f.input.testReserveOwner,
    transfers: [
      {
        role: "upgradeAuthority",
        address: f.input.upgradeAuthority,
        lamports: "350000000",
      },
      {
        role: "bootstrapAuthority",
        address: f.input.bootstrapAuthority,
        lamports: "720000000",
      },
      {
        role: "liquidityAuthority",
        address: f.input.liquidityAuthority,
        lamports: "500000000",
      },
    ],
    maxLamports: "1570005000",
    computeUnitLimit: 1_400_000,
    priorityFeeMicroLamports: "0",
  };
  f.write("fund-devnet-" + f.input.programAddress + ".sqlite", {});
  expect(await fundDevnet(["--dry-run"], f.env, f.dir)).toMatchObject({
    journalPresent: true,
    approvalSha256: manifestHash(original),
    debitLamports: "1570005000",
    intent: original,
  });
  f.state.fault = "";
  expect(await f.dry()).toMatchObject({ journalPresent: false });
  await expect(f.run(flags(manifestHash(original)))).rejects.toThrow(
    "approval",
  );
  expect(f.sent).toHaveLength(0);
});

test("only explicit CLI identities, one mode and the exact canonical cap are accepted", () => {
  const planner = address(),
    relayer = address();
  const prefix = roles(planner, relayer),
    good = flags("a".repeat(64));
  for (const args of [
    [],
    good,
    prefix,
    [...prefix, "--apply"],
    [...prefix, ...flags("bad")],
    [...prefix, "--dry-run", ...good],
    [...prefix, ...good, "--resume"],
    ...["434599", "0434600", "434601"].map((n) => [
      ...prefix,
      ...good.slice(0, -1),
      n,
    ]),
    [...roles(planner, planner), "--dry-run"],
    [...roles(programDataAddress(planner).toBase58(), relayer), "--dry-run"],
  ])
    expect(() => cliFundingArgs(args)).toThrow();
  expect(cliFundingArgs(["--", ...prefix, "--dry-run"])).toEqual({
    planner,
    relayer,
    mode: "dry-run",
  });
});

test("unsigned dry run verifies signed launch, deployment and exact one-recipient message without a signer or journal", async () => {
  const f = await fixture();
  f.env.OWNER_KEYPAIR_PATH = "absent";
  const result = await f.dry();
  expect(result).toMatchObject({
    signed: false,
    submitted: false,
    funded: true,
    journalPresent: false,
    feeLamports: "5000",
    debitLamports: "434600",
    retainedLamports: "329600",
    intent: {
      genesisHash: DEVNET_GENESIS_HASH,
      launchInputSha256: launchInputSha256(f.input),
      attestedReportHash: manifestHash(f.report),
      payer: f.input.testReserveOwner,
      planner: f.planner,
      relayer: f.relayer,
      retainedLamports: "329600",
      executionBudgetLamports: "100000",
      maxFeeLamports: "5000",
      maxLamports: "434600",
      transfers: [
        { role: "cliRelayer", address: f.relayer, lamports: "429600" },
      ],
    },
  });
  expect(result.approvalSha256).toBe(manifestHash(result.intent));
  expect(JSON.stringify(result)).not.toContain(f.env.SOLANA_RPC_URL);
  expect(f.history.sort()).toEqual(["confirmed", "finalized"]);
  expect(f.simulations.map((s) => s.signed)).toEqual([false]);
  const tx = decodeTransaction(Buffer.from(f.simulations[0].bytes, "base64"));
  expect(tx.signatures).toEqual([new Uint8Array(64)]);
  expect(f.quotes).toEqual([
    Buffer.from(tx.message.serialize()).toString("base64"),
  ]);
  const keys = tx.message.staticAccountKeys;
  const expected = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0n }),
    SystemProgram.transfer({
      fromPubkey: new PublicKey(f.input.testReserveOwner),
      toPubkey: new PublicKey(f.relayer),
      lamports: 429600n,
    }),
  ];
  expect(tx.message.compiledInstructions).toHaveLength(3);
  for (const [i, ix] of tx.message.compiledInstructions.entries()) {
    expect(keys[ix.programIdIndex]).toEqual(expected[i].programId);
    expect(ix.accountKeyIndexes.map((k) => keys[k])).toEqual(
      expected[i].keys.map((k) => k.pubkey),
    );
    expect(Buffer.from(ix.data).equals(expected[i].data)).toBeTrue();
  }
  expect(existsSync(f.journal)).toBeFalse();
  expect(f.sent).toHaveLength(0);
});

test("a signed launch, independent pins, original approval and disjoint roles are required before funding", async () => {
  const f = await fixture(),
    approval = flags(await f.approve());
  for (const recipient of [
    f.input.testReserveOwner,
    f.input.planner,
    f.input.relayer,
    f.input.grantTreasury,
    f.input.mintAuthority,
    f.input.upgradeAuthority,
    f.input.bootstrapAuthority,
    f.env.FOLIOCASH_BUFFER_ADDRESS,
    f.report.lookupTable,
  ])
    await expect(
      f.run(["--dry-run"], roles(f.planner, recipient)),
    ).rejects.toThrow();
  for (const pair of [roles(f.planner, address()), roles(address(), f.relayer)])
    await expect(f.run(approval, pair)).rejects.toThrow("approval");
  const pins = { ...f.env };
  for (const pin of [
    "FOLIOCASH_PROGRAM_ID",
    "FOLIOCASH_TEST_RESERVE_OWNER",
    "FOLIOCASH_BOOTSTRAP_AUTHORITY",
    "FOLIOCASH_LIQUIDITY_AUTHORITY",
    "FOLIOCASH_UPGRADE_AUTHORITY",
    "FOLIOCASH_BUFFER_ADDRESS",
  ] as const) {
    f.env[pin] = address();
    await expect(f.run(approval)).rejects.toThrow();
    f.env[pin] = pins[pin];
  }
  f.write("report", attest({ ...f.report, changed: true }, f.bootstrap));
  await expect(f.run(approval)).rejects.toThrow("approval");
  f.write("report", { ...attest(f.report, f.bootstrap), corrupted: true });
  await expect(f.dry()).rejects.toThrow("signature");
  f.write(
    "report",
    attest({ ...f.report, inputHash: "1".repeat(64) }, f.bootstrap),
  );
  await expect(f.dry()).rejects.toThrow("signed launch");
  f.write("report", attest(f.report, f.bootstrap));
  f.write("launch", { ...f.input, testReservePerSource: "1" });
  await expect(f.dry()).rejects.toThrow("signed launch");
  expect(existsSync(f.journal)).toBeFalse();
  expect(f.sent).toHaveLength(0);
});

test("a valid launch signature cannot authorize substituted mint records or inflated allocation", async () => {
  const f = await fixture();
  const { mints, allocation } = f.report;
  for (const change of [
    { mints: mints.slice(0, 3) },
    { mints: [...mints].reverse() },
    { allocation: { ...allocation, settlement: { supply: "1" } } },
    ...[
      { address: address() },
      { metadata: address() },
      { supply: String(BigInt(mints[0].supply) + 1n) },
      { decimals: 9 },
      { mintAuthority: address() },
      { freezeAuthority: address() },
    ].map((patch) => ({
      mints: [{ ...mints[0], ...patch }, ...mints.slice(1)],
    })),
  ]) {
    f.write("report", attest({ ...f.report, ...change }, f.bootstrap));
    await expect(f.dry()).rejects.toThrow("mint identities");
  }
  expect(f.state.mintReads).toBe(0);
  expect(f.simulations).toHaveLength(0);
  expect(existsSync(f.journal)).toBeFalse();
});

test("finalized checks reject a missing mint, changed program or decimals, retained authorities and a single extra unit", async () => {
  const f = await fixture();
  for (const fault of [
    "missing-mint",
    "token-program",
    "decimals",
    "active-mint",
    "freeze",
    "minted",
  ]) {
    f.state.fault = fault;
    await expect(f.dry()).rejects.toThrow();
  }
  expect(f.state.mintReads).toBe(6);
  expect(f.simulations).toHaveLength(0);
  expect(f.sent).toHaveLength(0);
});

for (const [stage, at] of [
  ["apply", 2],
  ["before signing", 3],
  ["before signed simulation", 4],
] as const) {
  test("unexpected minting blocks CLI funding " + stage, async () => {
    const f = await fixture(),
      hash = await f.approve();
    f.state.fault = "minted";
    f.state.mintAt = at;
    await expect(f.run(flags(hash))).rejects.toThrow("supply or authority");
    expect(f.state.mintReads).toBe(at);
    expect(f.simulations.some((s) => s.signed)).toBeFalse();
    expect(f.sent).toHaveLength(0);
    if (at === 2) expect(existsSync(f.journal)).toBeFalse();
    else if (at === 3) expect(f.row()).toBeNull();
    else expect(f.row()?.state).toBe("prepared");
  });
}

test("a holder burn below each attested supply still permits funding", async () => {
  const f = await fixture(),
    hash = await f.approve();
  f.state.fault = "burn";
  expect(await f.run(flags(hash))).toMatchObject({ status: "finalized" });
  expect(f.state.mintReads).toBe(4);
  expect(f.sent).toHaveLength(1);
});

test("unused wallet, devnet, current code, stable rent, exact fee ceiling and owner rent are mandatory", async () => {
  const f = await fixture(),
    hash = await f.approve();
  for (const fault of [
    "network",
    "registry",
    "loader",
    "malformed",
    "history-finalized",
    "history-confirmed",
    "used-confirmed",
    "used-finalized",
    "rent-finalized",
    "rent-confirmed",
  ]) {
    f.state.fault = fault;
    await expect(f.run(flags(hash))).rejects.toThrow();
  }
  f.state.fault = "";
  f.state.fee++;
  await expect(f.run(flags(hash))).rejects.toThrow("fee");
  f.state.fee--;
  f.state.owner = 764199n;
  expect(await f.dry()).toMatchObject({
    funded: false,
    shortfallLamports: "1",
  });
  await expect(f.run(flags(hash))).rejects.toThrow("Insufficient");
  f.state.owner++;
  chmodSync(f.env.OWNER_KEYPAIR_PATH, 0o644);
  await expect(f.run(flags(hash))).rejects.toThrow("private");
  chmodSync(f.env.OWNER_KEYPAIR_PATH, 0o600);
  f.write("owner", [...Keypair.generate().secretKey]);
  await expect(f.run(flags(hash))).rejects.toThrow("mismatch");
  expect(existsSync(f.journal)).toBeFalse();
  expect(f.sent).toHaveLength(0);
});

test("one exact signed transfer persists before send and reconciles without repeat or replacement", async () => {
  const f = await fixture(),
    hash = await f.approve();
  const resume = flags(hash, "--resume");
  await expect(f.run(resume)).rejects.toThrow("journal");
  f.state.owner = 764200n;
  const result = await f.run(flags(hash));
  expect(result).toMatchObject({
    mode: "initial",
    status: "finalized",
    feeLamports: "5000",
    debitLamports: "434600",
    payerAfterLamports: "329600",
    slot: "105",
    signature: await verifySignedTransaction(Buffer.from(f.sent[0], "base64")),
  });
  expect(f.state.journaled).toBeTrue();
  expect(f.simulations.map((s) => s.signed)).toEqual([false, false, true]);
  expect(f.simulations[2].bytes).toBe(f.sent[0]);
  expect(f.row()?.state).toBe("finalized");
  await expect(f.run(flags(hash))).rejects.toThrow("journal");
  f.state.fault = "used-finalized";
  expect(await f.run(resume)).toMatchObject({
    status: "finalized",
    signature: f.row()!.signature,
  });
  expect(f.sent).toHaveLength(1);
});

for (const fault of [
  "unsigned",
  "simulation-debit",
  "signed",
  "history-before-sign",
  "history-before-send",
]) {
  test("stops before send when " + fault + " disagrees", async () => {
    const f = await fixture(),
      hash = await f.approve();
    f.state.fault = fault;
    f.state.historyAt =
      fault === "history-before-sign"
        ? 3
        : fault === "history-before-send"
          ? 4
          : 0;
    await expect(f.run(flags(hash))).rejects.toThrow();
    const row = f.row();
    expect(f.sent).toHaveLength(0);
    await expect(f.run(flags(hash))).rejects.toThrow("journal");
    const resume = flags(hash, "--resume");
    if (fault === "signed" || fault === "history-before-send") {
      expect(row?.state).toBe("prepared");
      f.state.fault = "";
      f.state.historyAt = 0;
      f.state.fee--;
      await expect(f.run(resume)).rejects.toThrow("observation");
      f.state.fee++;
      expect(await f.run(resume)).toMatchObject({
        status: "finalized",
        signature: row!.signature,
      });
      expect(f.sent).toEqual([Buffer.from(row!.bytes).toString("base64")]);
    } else {
      expect(row).toBeNull();
      await expect(f.run(resume)).rejects.toThrow("Missing prior");
    }
  });
}

test("unresolved or expired submissions can only reconcile the recorded identity", async () => {
  const f = await fixture(),
    hash = await f.approve(),
    resume = flags(hash, "--resume");
  f.state.fault = "interrupt";
  await expect(f.run(flags(hash))).rejects.toThrow();
  const first = f.row()!;
  expect(first.state).toBe("submitted");
  f.state.fault = "";
  f.state.landed = false;
  f.state.height = 121;
  await expect(f.run(resume)).rejects.toThrow("Expired");
  const replacement = roles(address(), f.relayer);
  const alt = await f.run(["--dry-run"], replacement);
  await expect(
    f.run(flags(alt.approvalSha256, "--resume"), replacement),
  ).rejects.toThrow("identity");
  f.state.landed = true;
  expect(await f.run(resume)).toMatchObject({
    status: "finalized",
    signature: first.signature,
  });
  expect(f.sent).toHaveLength(1);
});

for (const fault of [
  "failure",
  "malformed-error",
  "status",
  "future-slot",
  "fee",
  "bytes",
  "debit",
  "pre",
  "credit",
]) {
  test(
    "inconsistent finalized " +
      fault +
      " cannot yield a successful receipt or fresh send",
    async () => {
      const f = await fixture(),
        hash = await f.approve();
      f.state.fault = fault;
      await expect(f.run(flags(hash))).rejects.toThrow();
      expect(f.row()?.state).toBe(fault === "failure" ? "failed" : "submitted");
      await expect(f.run(flags(hash, "--resume"))).rejects.toThrow();
      expect(f.sent).toHaveLength(1);
    },
  );
}
