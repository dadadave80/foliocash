import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Keypair,
  PublicKey,
  SystemInstruction,
  TransactionMessage,
} from "@solana/web3.js";
import { decodeTransferCheckedInstruction } from "@solana/spl-token";
import {
  ATA_PROGRAM,
  DEVNET_GENESIS_HASH,
  DevnetConfigSchema,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
} from "@foliocash/contracts";
import {
  DevnetRpc,
  decodeTransaction,
  deriveAta,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { bindRuntime, manifestHash } from "@foliocash/service-auth";
import { attest } from "../bootstrap/audit";
import {
  budgetFor,
  identities,
  InputSchema,
  launchInputSha256,
} from "../bootstrap/input";
import {
  fundDemo,
  planDemoFunding,
  verifyDemoFundingJournal,
} from "../demo/funding";

const root = process.cwd();
const dirs: string[] = [];
afterEach(() => {
  process.chdir(root);
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const address = () => Keypair.generate().publicKey.toBase58();
const native = (lamports: bigint) => ({
  lamports: String(lamports),
  executable: false,
  owner: SYSTEM_PROGRAM,
  data: ["", "base64"],
});
function token(mint: string, owner: string, amount: bigint) {
  const data = Buffer.alloc(165);
  data.set(new PublicKey(mint).toBytes());
  data.set(new PublicKey(owner).toBytes(), 32);
  data.writeBigUInt64LE(amount, 64);
  data[108] = 1;
  return {
    ...native(754475n),
    owner: TOKEN_PROGRAM,
    data: [data.toString("base64"), "base64"],
  };
}

// A disposable synthetic launch and payer. All RPC calls go to this in-memory bank.
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "folio-demo-test-"));
  dirs.push(dir);
  const project = join(dir, "project");
  mkdirSync(join(project, "config"), { recursive: true });
  process.chdir(project);
  const owner = Keypair.generate(),
    bootstrap = Keypair.generate();
  const sender = owner.publicKey.toBase58();
  const keyPath = join(dir, "payer.json"),
    journalPath = join(dir, "funding.sqlite");
  writeFileSync(keyPath, JSON.stringify([...owner.secretKey]), { mode: 0o600 });
  const input = InputSchema.parse({
    genesisHash: DEVNET_GENESIS_HASH,
    programAddress: address(),
    programSha256: "a".repeat(64),
    testReserveOwner: sender,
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
  writeFileSync(
    join(project, "config/launch-input.json"),
    JSON.stringify(input),
  );
  const { registry } = await identities(input);
  const config = DevnetConfigSchema.parse({
    genesisHash: input.genesisHash,
    registry: {
      ...registry,
      clientMetadata: { lookupTableAddress: address() },
    },
    planner: input.planner,
  });
  const costs = {
    contextSlot: "10",
    baseFee: "5000",
    mint: "540750",
    ata: "754475",
    mandate: "1328700",
    registry: "2443675",
    pool: "1969875",
    observation: "10822725",
    alt: "2369000",
    walletRent: "329600",
    metadataRent: "1892625",
    lifecycleLamports: "6635025",
    grantLamports: "9952538",
    grantFeeAndRentLamports: "3022900",
  };
  const original = budgetFor(input, registry, costs),
    benchmarks = {};
  const report = bindRuntime(
    attest(
      {
        inputHash: launchInputSha256(input),
        genesisHash: input.genesisHash,
        costs,
        registryHash: registry.registryHash,
        registry: registry.address,
        configHash: manifestHash(config),
        budgetHash: manifestHash(original),
        benchmarkHash: manifestHash(benchmarks),
      },
      bootstrap,
    ),
    config,
    original,
    benchmarks,
    input,
  );
  const launch = { report, config, budget: original, benchmarks };
  const grantTreasury = address(),
    relayer = address();
  const budget = {
    ...original,
    grantTreasury,
    relayer,
    claimLimit: "1",
    grantBudgetLamports: "12975438",
    relayerBudgetLamports: "30000",
    sourceBudgets: original.sourceAmounts,
  };
  const mints = registry.sources.map((s) => s.mint);
  const keys = [
    sender,
    grantTreasury,
    relayer,
    ...mints.map((m) => deriveAta(sender, m)),
    ...mints.map((m) => deriveAta(grantTreasury, m)),
  ];
  const state = {
    fault: "",
    journaled: false,
    readback: false,
    simulations: [] as string[],
    sent: [] as string[],
    history: [] as string[],
  };
  const row = () => {
    const db = new Database(journalPath, { readonly: true, create: false });
    try {
      return db
        .query<
          {
            state: string;
            bytes: Uint8Array;
            cost: string;
            last_height: string;
            signature: string;
          },
          []
        >("SELECT * FROM steps")
        .get();
    } finally {
      db.close();
    }
  };
  const bank = (post: boolean, bad = false) => [
    native(
      post ? 329600n : state.fault === "rent-short" ? 16262662n : 16262663n,
    ),
    post ? native(13305038n) : state.fault === "used" ? native(1n) : null,
    post ? native(359600n) : null,
    ...mints.map((m, i) =>
      token(
        m,
        state.fault === "authority" ? grantTreasury : sender,
        post
          ? BigInt(i)
          : state.fault === "short"
            ? 499999999n
            : 500000000n + BigInt(i),
      ),
    ),
    ...mints.map((m) =>
      post
        ? token(m, grantTreasury, bad ? 499999999n : 500000000n)
        : state.fault === "funded-ata"
          ? native(1n)
          : null,
    ),
  ];
  const rpc = new DevnetRpc("https://demo.invalid", {
    fetch: (async (_url: unknown, init: RequestInit) => {
      const { method, params, id } = JSON.parse(String(init.body));
      const reply = (result: unknown) =>
        Response.json({ jsonrpc: "2.0", id, result });
      const context = (value: unknown, slot = 100) =>
        reply({ context: { slot }, value });
      const { fault, sent } = state;
      const rejected = fault.startsWith("rejected");
      const err = rejected
        ? { InstructionError: [4, "AccountAlreadyInitialized"] }
        : null;
      switch (method) {
        case "getGenesisHash":
          return reply(fault === "cluster" ? address() : DEVNET_GENESIS_HASH);
        case "getLatestBlockhash":
          return context({ blockhash: address(), lastValidBlockHeight: 130 });
        case "getMinimumBalanceForRentExemption":
          return reply(
            fault === "rent-" + params[0]
              ? "1"
              : params[0] === 0
                ? "329600"
                : params[0] === 165
                  ? "754475"
                  : "1328700",
          );
        case "getFeeForMessage":
          return context(fault === "fee" ? 5001 : 5000);
        case "getBlockHeight":
          return reply(fault === "expired" ? 131 : 110);
        case "getSignaturesForAddress": {
          const label = params[0] + "-" + params[1].commitment;
          state.history.push(label);
          return reply(fault === label ? [{}] : []);
        }
        case "getMultipleAccounts": {
          if (params[0].join() !== keys.join()) throw Error("Unexpected bank");
          if (sent.length) {
            state.readback =
              params[1].commitment === "finalized" &&
              params[1].minContextSlot === 105;
            if (rejected) {
              const rollback = bank(false);
              rollback[0] = native(16257663n);
              return context(rollback, 106);
            }
            return context(bank(true, fault === "readback"), 106);
          }
          return context(bank(false));
        }
        case "simulateTransaction": {
          const [bytes, { sigVerify, accounts }] = params;
          if (accounts.addresses.join() !== keys.join())
            throw Error("Unexpected simulated accounts");
          state.simulations.push(bytes);
          if (sigVerify)
            await verifySignedTransaction(Buffer.from(bytes, "base64"));
          return context({
            err: null,
            logs: [],
            unitsConsumed: 73200,
            accounts: bank(true, fault === (sigVerify ? "signed" : "unsigned")),
          });
        }
        case "sendTransaction": {
          const bytes = Buffer.from(params[0], "base64");
          const signature = await verifySignedTransaction(bytes);
          const saved = row();
          state.journaled =
            saved?.state === "submitted" &&
            saved.cost === "15933063" &&
            saved.last_height === "130" &&
            saved.signature === signature &&
            bytes.equals(saved.bytes) &&
            params[1].maxRetries === 0;
          sent.push(params[0]);
          return reply(signature);
        }
        case "getSignatureStatuses":
          if (sent.length && fault === "interrupted")
            throw Error("Connection lost");
          return context(
            [
              sent.length
                ? { confirmationStatus: "finalized", slot: 105, err }
                : null,
            ],
            106,
          );
        case "getTransaction": {
          const addresses = decodeTransaction(
            Buffer.from(sent[0], "base64"),
          ).message.staticAccountKeys.map((k) => k.toBase58());
          const lamports = (post: boolean) =>
            addresses.map((k) => bank(post)[keys.indexOf(k)]?.lamports ?? "0");
          const tokenRows = (post: boolean) =>
            keys.slice(3, post ? 9 : 6).map((key, i) => ({
              accountIndex: addresses.indexOf(key),
              owner: i < 3 ? sender : grantTreasury,
              mint: mints[i % 3],
              programId: TOKEN_PROGRAM,
              uiTokenAmount: {
                decimals: 6,
                amount:
                  i < 3
                    ? String(BigInt(i) + (post ? 0n : 500000000n))
                    : fault === "token"
                      ? "500000001"
                      : "500000000",
              },
            }));
          const postBalances = lamports(!rejected);
          if (rejected)
            postBalances[0] =
              fault === "rejected-debit" ? "16257662" : "16257663";
          if (fault === "debit") postBalances[0] = "329599";
          const postTokenBalances = tokenRows(!rejected);
          if (fault === "rejected-tokens")
            postTokenBalances[0].uiTokenAmount.amount = "499999999";
          return reply({
            slot: 105,
            transaction: [fault === "bytes" ? "AAAA" : sent[0], "base64"],
            meta: {
              err,
              fee: fault === "landed-fee" ? 5001 : 5000,
              preBalances: lamports(false),
              postBalances,
              preTokenBalances: tokenRows(false),
              postTokenBalances,
            },
          });
        }
        default:
          throw Error("Unexpected RPC " + method);
      }
    }) as typeof fetch,
  });
  const substitute = (bytes: Uint8Array, blockhashOnly = false) => {
    const tx = decodeTransaction(bytes);
    if (blockhashOnly) tx.message.recentBlockhash = address();
    else tx.message.staticAccountKeys[1] = Keypair.generate().publicKey;
    tx.sign([owner]);
    return tx.serialize();
  };
  const simulate = rpc.simulate.bind(rpc);
  rpc.simulate = async (bytes, options) => {
    const result = await simulate(bytes, options);
    if (options?.sigVerify && state.fault.startsWith("swap-"))
      bytes.set(substitute(bytes, state.fault === "swap-blockhash"));
    return result;
  };
  const plan = () => planDemoFunding(rpc, launch, sender, budget);
  const audit = ({ approvalSha256 }: { approvalSha256: string }) =>
    verifyDemoFundingJournal(launch, sender, budget, {
      approvalSha256,
      journalPath,
    });
  const fund = (approval: { approvalSha256: string; maxLamports: string }) =>
    fundDemo(rpc, launch, sender, budget, {
      ...approval,
      keyPath,
      journalPath,
    });
  return {
    plan,
    fund,
    audit,
    substitute,
    keys,
    launch,
    budget,
    rpc,
    state,
    journalPath,
    row,
    mints,
  };
}

test("a dry run commits to exactly two native transfers and three checked source deposits, never cash", async () => {
  const f = await fixture();
  const result = await f.plan();
  expect(result).toMatchObject({
    maxLamports: "15933063",
    reserveAfterLamports: "329600",
    feeLamports: "5000",
    transfers: [
      { address: f.keys[1], lamports: "13305038" },
      { address: f.keys[2], lamports: "359600" },
    ],
    simulationSlot: "100",
    unitsConsumed: "73200",
  });
  expect(result.approvalSha256).toMatch(/^[0-9a-f]{64}$/);
  expect((await f.plan()).approvalSha256).toBe(result.approvalSha256);
  expect(result).not.toHaveProperty("signature");
  expect(existsSync(f.journalPath)).toBeFalse();
  expect(f.state.sent).toHaveLength(0);
  expect(f.state.history.slice(0, 4)).toEqual(
    ["finalized", "confirmed"].flatMap((c) =>
      f.keys.slice(1, 3).map((k) => k + "-" + c),
    ),
  );
  const bytes = Buffer.from(f.state.simulations[0], "base64");
  const tx = decodeTransaction(bytes);
  expect(result.transactionBytes).toBe(bytes.length);
  expect(bytes.length).toBe(746);
  tx.message.recentBlockhash = SYSTEM_PROGRAM;
  expect(result.messageTemplateSha256).toBe(
    createHash("sha256").update(tx.message.serialize()).digest("hex"),
  );
  expect(tx.signatures).toHaveLength(1);
  expect(tx.signatures[0].every((b) => b === 0)).toBeTrue();
  expect(tx.message.staticAccountKeys.map((k) => k.toBase58())).not.toContain(
    f.launch.config.registry.settlementMint,
  );
  const ix = TransactionMessage.decompile(tx.message).instructions;
  expect(ix).toHaveLength(10);
  expect(
    ix.slice(2, 4).map((i) => SystemInstruction.decodeTransfer(i).lamports),
  ).toEqual([13305038n, 359600n]);
  for (const i of [0, 1, 2]) {
    const create = ix[4 + 2 * i],
      transfer = decodeTransferCheckedInstruction(ix[5 + 2 * i]);
    expect(create.programId.toBase58()).toBe(ATA_PROGRAM);
    expect(create.data.length).toBe(0);
    expect(create.keys.slice(0, 4).map((k) => k.pubkey.toBase58())).toEqual([
      f.keys[0],
      f.keys[6 + i],
      f.keys[1],
      f.mints[i],
    ]);
    expect(transfer.data).toMatchObject({ amount: 500000000n, decimals: 6 });
    expect(
      [
        transfer.keys.source,
        transfer.keys.mint,
        transfer.keys.destination,
        transfer.keys.owner,
      ].map((k) => k.pubkey.toBase58()),
    ).toEqual([f.keys[3 + i], f.mints[i], f.keys[6 + i], f.keys[0]]);
  }
});

test("a substituted launch, reserve, hosted signer, claim budget or approval cannot authorize a transfer", async () => {
  const f = await fixture();
  const result = await f.plan();
  await expect(
    planDemoFunding(f.rpc, f.launch, address(), f.budget),
  ).rejects.toThrow();
  for (const change of [
    { grantTreasury: f.launch.budget.grantTreasury },
    { relayer: f.launch.budget.relayer },
    { relayer: f.keys[0] },
    { relayerBudgetLamports: "30001" },
    { grantBudgetLamports: "12975439" },
    { sourceBudgets: ["500000001", "500000000", "500000000"] },
  ])
    await expect(
      planDemoFunding(
        f.rpc,
        f.launch,
        f.keys[0],
        Object.assign({}, f.budget, change),
      ),
    ).rejects.toThrow();
  await expect(
    f.fund({ ...result, approvalSha256: "0".repeat(64) }),
  ).rejects.toThrow("approval");
  await expect(f.fund({ ...result, maxLamports: "15933064" })).rejects.toThrow(
    "approval",
  );
  f.launch.report.inputHash = "a".repeat(64);
  await expect(f.plan()).rejects.toThrow("signed launch");
  expect(existsSync(f.journalPath)).toBeFalse();
  expect(f.state.sent).toHaveLength(0);
});

test("requires devnet, both empty histories, fresh destinations, exact fees, balances and retained rent", async () => {
  const f = await fixture();
  for (const fault of [
    "cluster",
    "used",
    "funded-ata",
    "fee",
    "rent-0",
    "rent-165",
    "rent-388",
    "rent-short",
    "short",
    "authority",
    "unsigned",
    ...["confirmed", "finalized"].flatMap((c) =>
      f.keys.slice(1, 3).map((k) => k + "-" + c),
    ),
  ]) {
    f.state.fault = fault;
    await expect(f.plan()).rejects.toThrow();
  }
  expect(f.state.sent).toHaveLength(0);
});

test("one concurrent writer persists exact signed bytes and budget before send, then checks finalized effects", async () => {
  const f = await fixture(),
    result = await f.plan();
  const outcomes = await Promise.allSettled([f.fund(result), f.fund(result)]);
  const success = outcomes.filter((r) => r.status === "fulfilled");
  expect(success).toHaveLength(1);
  expect(f.state.sent).toHaveLength(1);
  expect(f.state.journaled).toBeTrue();
  expect(f.state.readback).toBeTrue();
  expect(f.row()?.state).toBe("finalized");
  expect(f.state.simulations.at(-1)).toBe(f.state.sent[0]);
  const signed = decodeTransaction(Buffer.from(f.state.sent[0], "base64"));
  signed.message.recentBlockhash = SYSTEM_PROGRAM;
  expect(
    createHash("sha256").update(signed.message.serialize()).digest("hex"),
  ).toBe(result.messageTemplateSha256);
  expect(success[0].value).toMatchObject({
    ...result,
    status: "finalized",
    slot: "105",
    signature: f.row()!.signature,
  });
  await expect(f.fund(result)).rejects.toThrow("journal");
});

for (const fault of ["swap-template", "swap-blockhash"]) {
  test(
    "a validly signed replacement is refused before dispatch, " + fault,
    async () => {
      const f = await fixture(),
        result = await f.plan();
      f.state.fault = fault;
      await expect(f.fund(result)).rejects.toThrow(
        fault === "swap-template" ? "template" : "journal",
      );
      expect(f.state.sent).toHaveLength(0);
      expect(f.row()?.state).toBe("prepared");
      await expect(f.audit(result)).rejects.toThrow();
    },
  );
}

test("the read-only funding audit requires the approved identity, slot, template and signed bytes", async () => {
  const f = await fixture(),
    result = await f.plan();
  await expect(f.audit(result)).rejects.toThrow();
  expect(existsSync(f.journalPath)).toBeFalse();
  const { signature, slot } = await f.fund(result);
  const original = f.row()!;
  await expect(f.audit({ approvalSha256: "f".repeat(64) })).rejects.toThrow(
    "approval",
  );
  expect(await f.audit(result)).toEqual({ signature, slot });
  expect(f.row()).toEqual(original);
  const db = new Database(f.journalPath, { create: false });
  try {
    db.query("UPDATE steps SET slot='106'").run();
    await expect(f.audit(result)).rejects.toThrow("verified");
    db.query("UPDATE steps SET slot=?,bytes=?").run(
      slot,
      f.substitute(original.bytes),
    );
    await expect(f.audit(result)).rejects.toThrow("template");
    const invalid = Buffer.from(original.bytes);
    invalid[1] ^= 1;
    db.query("UPDATE steps SET bytes=?").run(invalid);
    await expect(f.audit(result)).rejects.toThrow();
    db.query("UPDATE steps SET bytes=?").run(original.bytes);
    db.query("DELETE FROM meta WHERE key='verified'").run();
    await expect(f.audit(result)).rejects.toThrow("verified");
  } finally {
    db.close();
  }
  expect(f.state.sent).toHaveLength(1);
});

for (const fault of ["rejected", "rejected-debit", "rejected-tokens"]) {
  test(
    "only a proved fee-only rejection may be recorded as failed, " + fault,
    async () => {
      const f = await fixture(),
        result = await f.plan();
      f.state.fault = fault;
      await expect(f.fund(result)).rejects.toThrow();
      expect(f.row()?.state).toBe(
        fault === "rejected" ? "failed" : "submitted",
      );
      await expect(f.audit(result)).rejects.toThrow();
      await expect(f.fund(result)).rejects.toThrow("journal");
      expect(f.state.sent).toHaveLength(1);
    },
  );
}

for (const fault of [
  "signed",
  "expired",
  "interrupted",
  "bytes",
  "debit",
  "token",
  "landed-fee",
  "readback",
]) {
  test("no success or replacement after " + fault, async () => {
    const f = await fixture(),
      result = await f.plan();
    f.state.fault = fault;
    await expect(f.fund(result)).rejects.toThrow();
    const sent = !["signed", "expired"].includes(fault);
    expect(f.row()?.state).toBe(sent ? "submitted" : "prepared");
    await expect(f.audit(result)).rejects.toThrow();
    f.state.fault = "";
    await expect(f.fund(result)).rejects.toThrow("journal");
    expect(f.state.sent).toHaveLength(sent ? 1 : 0);
  });
}
