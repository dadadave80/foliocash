/**
 * Offline integration harness only. This file accepts no RPC URL, wallet file,
 * cluster, or launch credentials. It starts its own loopback-only validator.
 */
import assert from "node:assert/strict";
import { createHash, randomInt } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  AddressLookupTableProgram,
  PublicKey,
  type Keypair,
  type AddressLookupTableAccount,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  CPMM_PROGRAM,
  registryRoles,
  DEVNET_GENESIS_HASH,
  SYSTEM_PROGRAM,
  type AccountRead,
  type InstructionPlan,
} from "@foliocash/contracts";
import {
  DevnetRpc,
  buildInitializeRegistryInstruction,
  buildTransaction,
  decodeExecutionRecord,
  parseRpcJson,
  verifyLookupTableAccount,
  verifyMandateAccount,
  verifyRegistryAccount,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { fixture, type FixtureOptions } from "./fixtures";
import { CPMM_SHA256 } from "./gate-evidence";
import { validatorBinary } from "./validator-binary";

export type LoopbackOptions = FixtureOptions & { freezeTable?: boolean };

/** For a test subprocess attached to the same ephemeral child. */
export async function connectLocalValidator(
  url: string,
  genesis: string,
  alive?: () => void,
): Promise<DevnetRpc> {
  assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]{4,5}$/);
  assert.equal(new URL(url).origin, url);
  assert(genesis && genesis !== DEVNET_GENESIS_HASH);
  const localOrigin = "https://127.0.0.1:" + new URL(url).port;
  class IsolatedRpc extends DevnetRpc {
    constructor() {
      super(localOrigin, {
        // The SDK insists on an HTTPS configured URL. Route every request
        // directly to this child process's loopback socket, never a redirect.
        fetch: async (target, init) => {
          alive?.();
          assert.equal(new URL(target).origin, localOrigin);
          return fetch(url, { ...init, redirect: "error" });
        },
      });
    }
    override async assertDevnet() {
      // The contract's network byte remains devnet for the deployed ABI.
      // This test-only client instead rejects the live devnet genesis.
      assert.equal(await this.request("getGenesisHash"), genesis);
    }
  }
  const client = new IsolatedRpc();
  await client.assertDevnet();
  return client;
}
async function createHarness(options: LoopbackOptions, tmp: string) {
  const sha = (d: Uint8Array | string) =>
    createHash("sha256").update(d).digest("hex");
  const cpmm = resolve(
    process.env.FOLIOCASH_CPMM_ELF || ".tools/program-data/raydium-devnet.so",
  );
  const program = resolve(
    options.launchCopy
      ? "target/deploy/foliocash.so"
      : "target/test-program/fixture/foliocash.so",
  );
  const cpmmHash = sha(await readFile(cpmm)),
    programHash = sha(await readFile(program));
  if (options.launchCopy)
    assert.equal(
      programHash,
      options.launchCopy.programSha256,
      "FolioCash executable does not match the signed launch",
    );
  assert.equal(cpmmHash, CPMM_SHA256, "Run bash tools/fetch-cpmm.sh");
  const genesisDir = join(tmp, "genesis");
  const actors = await fixture(genesisDir, options);
  const { registry, owner, planner, bootstrap } = actors;
  const ownerId = owner.publicKey.toBase58(),
    plannerId = planner.publicKey.toBase58();
  const port = randomInt(20000, 39000);
  const url = "http://127.0.0.1:" + port;
  const validator = await validatorBinary();
  const child = Bun.spawn(
    [
      validator.path,
      "--log",
      "--ledger",
      join(tmp, "ledger"),
      "--url",
      url,
      "--bind-address",
      "127.0.0.1",
      "--rpc-port",
      String(port),
      "--faucet-port",
      String(port + 2),
      "--gossip-port",
      String(port + 3),
      "--dynamic-port-range",
      port + 4 + "-" + (port + 204),
      "--mint",
      bootstrap.publicKey.toBase58(),
      "--bpf-program",
      registry.programAddress,
      program,
      "--bpf-program",
      CPMM_PROGRAM,
      cpmm,
      "--account-dir",
      genesisDir,
    ],
    {
      cwd: tmp,
      env: { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  let genesis = "";
  async function rpc<T>(
    method: string,
    params: readonly unknown[],
    schema: z.ZodType<T>,
  ): Promise<T> {
    assert.equal(child.exitCode, null, "Local validator exited");
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(8000),
      redirect: "error",
    });
    assert.equal(r.status, 200);
    const v = z
      .object({ result: z.unknown(), error: z.unknown().optional() })
      .parse(parseRpcJson(await r.text()));
    assert(!v.error, method + " failed: " + JSON.stringify(v.error));
    return schema.parse(v.result);
  }
  const opts = { commitment: "confirmed", encoding: "base64" };
  const value = z.object({
    owner: z.string(),
    executable: z.boolean(),
    lamports: z.string(),
    data: z.tuple([z.string(), z.literal("base64")]),
  });
  const multiple = z.object({
    context: z.object({ slot: z.string() }),
    value: z.array(value.nullable()),
  });
  async function read(keys: string[]) {
    const { context, value } = await rpc(
      "getMultipleAccounts",
      [keys, opts],
      multiple,
    );
    return value.map((v, i): AccountRead | null =>
      v
        ? {
            ...v,
            address: keys[i],
            contextSlot: context.slot,
            data: Buffer.from(v.data[0], "base64"),
          }
        : null,
    );
  }
  async function account(address: string) {
    const [a] = await read([address]);
    assert(a, "Missing fixture account " + address);
    return a;
  }
  async function state(address: string) {
    return verifyMandateAccount(await account(address), address, registry);
  }
  const slot = () =>
    rpc("getSlot", [{ commitment: "confirmed" }], z.string()).then(BigInt);
  const proof = z.looseObject({
    slot: z.string(),
    transaction: z.tuple([z.string(), z.literal("base64")]),
    meta: z.looseObject({
      err: z.unknown(),
      fee: z.string(),
      computeUnitsConsumed: z.string(),
      logMessages: z.array(z.string()),
    }),
  });
  const rows: Record<string, unknown>[] = [];
  async function submit(
    name: string,
    payer: Keypair,
    more: Keypair[],
    ix: InstructionPlan | TransactionInstruction,
    table?: AddressLookupTableAccount,
    expected?: string,
  ) {
    assert(
      genesis &&
        genesis !== DEVNET_GENESIS_HASH &&
        genesis === (await rpc("getGenesisHash", [], z.string())),
    );
    const h = await rpc(
      "getLatestBlockhash",
      [{ commitment: "confirmed" }],
      z.object({ value: z.object({ blockhash: z.string() }) }),
    );
    const tx = buildTransaction({
      feePayer: payer.publicKey.toBase58(),
      instructions: [ix],
      blockhash: h.value.blockhash,
      lookupTable: table,
      computeUnitLimit: 400000,
      priorityFeeMicroLamports: 0n,
    });
    tx.sign([payer, ...more]);
    const bytes = tx.serialize(),
      signature = await verifySignedTransaction(bytes);
    const base64 = Buffer.from(bytes).toString("base64");
    const sent = await rpc(
      "sendTransaction",
      [base64, { encoding: "base64", skipPreflight: true, maxRetries: 0 }],
      z.string(),
    );
    assert.equal(sent, signature);
    for (let i = 0; i < 160; i++) {
      const result = await rpc(
        "getTransaction",
        [signature, { ...opts, maxSupportedTransactionVersion: 0 }],
        proof.nullable(),
      );
      if (!result) {
        await Bun.sleep(160);
        continue;
      }
      assert.equal(result.transaction[0], base64);
      const { err, fee, computeUnitsConsumed, logMessages: logs } = result.meta;
      if (expected) {
        assert.deepEqual(
          err,
          { InstructionError: ["2", { Custom: expected }] },
          name + " " + JSON.stringify({ err, logs }),
        );
      } else
        assert.equal(err, null, name + " " + JSON.stringify({ err, logs }));
      const swaps = logs.filter(
        (l) => l === "Program " + CPMM_PROGRAM + " success",
      ).length;
      const events = logs
        .filter((l) => l.startsWith("Program data: "))
        .map((l) => Buffer.from(l.slice(14), "base64"))
        .filter((b) => b.subarray(0, 8).toString() === "FLCRCP01");
      if (expected) assert.equal(events.length, 0);
      assert(events.length <= 1);
      const record = events.length ? decodeExecutionRecord(events[0]) : null;
      rows.push({
        name,
        signature,
        localSlot: result.slot,
        bytes: bytes.length,
        signatures: tx.signatures.length,
        feeLamports: fee,
        computeUnits: computeUnitsConsumed,
        expectedError: expected ?? null,
        successfulSwapCpis: swaps,
        credited: record?.legs.map((l) => l.credit) ?? [],
        lookupTable: !!table,
      });
      console.error(
        "loopback",
        name,
        bytes.length,
        "bytes",
        computeUnitsConsumed,
        "CU",
        expected ? "rejected as expected" : "confirmed",
      );
      return { record, swaps, logs, signature, transaction: result };
    }
    throw Error("Local result timed out for " + name);
  }
  async function lookup() {
    const authority = bootstrap.publicKey;
    const recentSlot = await slot();
    const [create, key] = AddressLookupTableProgram.createLookupTable({
      authority,
      payer: authority,
      recentSlot,
    });
    await submit("create-table", bootstrap, [], create);
    const addresses = [
      ...new Set(
        buildInitializeRegistryInstruction(registry, authority.toBase58())
          .accounts.slice(1)
          .map((x) => x.address),
      ),
    ];
    for (let i = 0; i < addresses.length; i += 16) {
      await submit(
        "extend-table-" + i,
        bootstrap,
        [],
        AddressLookupTableProgram.extendLookupTable({
          lookupTable: key,
          authority,
          payer: authority,
          addresses: addresses.slice(i, i + 16).map((s) => new PublicKey(s)),
        }),
      );
    }
    if (options.freezeTable)
      await submit(
        "freeze-table",
        bootstrap,
        [],
        AddressLookupTableProgram.freezeLookupTable({
          lookupTable: key,
          authority,
        }),
      );
    const last = await slot();
    for (let i = 0; i < 50 && (await slot()) <= last; i++) await Bun.sleep(100);
    return verifyLookupTableAccount(
      await account(key.toBase58()),
      key.toBase58(),
      addresses,
    );
  }
  async function ready() {
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null) throw Error("Validator failed to start");
      try {
        genesis = await rpc("getGenesisHash", [], z.string());
        if ((await slot()) > 1n) break;
      } catch {
        /* RPC has not started yet. */
      }
      await Bun.sleep(200);
    }
    assert(genesis && genesis !== DEVNET_GENESIS_HASH && (await slot()) > 1n);
    if (options.ownerLamports !== 0n)
      assert.equal((await account(ownerId)).owner, SYSTEM_PROGRAM);
    for (const id of [registry.programAddress, CPMM_PROGRAM])
      assert((await account(id)).executable);
    const copy = options.launchCopy;
    const table = copy
      ? verifyLookupTableAccount(
          await account(copy.tableAddress),
          copy.tableAddress,
          [registry.address, ...registryRoles(registry)],
        )
      : await lookup();
    if (!copy)
      await submit(
        "initialize",
        bootstrap,
        [],
        buildInitializeRegistryInstruction(
          registry,
          bootstrap.publicKey.toBase58(),
        ),
        table,
      );
    assert.deepEqual(
      verifyRegistryAccount(
        await account(registry.address),
        registry.address,
        registry.programAddress,
      ),
      registry,
    );

    if (options.freezeTable) assert(!table.state.authority);
    const client = await connectLocalValidator(url, genesis, () =>
      assert.equal(child.exitCode, null, "Local validator exited"),
    );
    const deployedRegistry = {
      ...registry,
      clientMetadata: { lookupTableAddress: table.key.toBase58() },
    };
    return {
      ...actors,
      registry: deployedRegistry,
      genesis,
      ownerId,
      plannerId,
      submit,
      slot,
      account,
      state,
      read,
      rows,
      table,
      rpc: client,
      url,
      tmp,
      programHash,
      cpmmHash,
      validatorSha256: validator.sha256,
    };
  }
  async function shutdown() {
    if (child.exitCode === null) child.kill("SIGINT");
    await Promise.race([child.exited, Bun.sleep(5000)]);
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    await Promise.all([stdout, stderr]);
  }
  return {
    ready,
    shutdown,
    diagnostics: async () => {
      if (child.exitCode !== null)
        console.error((await stdout).slice(-2500), (await stderr).slice(-2500));
    },
  };
}
export type LocalValidator = Awaited<
  ReturnType<Awaited<ReturnType<typeof createHarness>>["ready"]>
>;
/** Fresh fixture, actual programs and a single ephemeral validator. No caller-supplied URL or key file. */
export async function withLocalValidator<T>(
  options: LoopbackOptions,
  use: (h: LocalValidator) => Promise<T>,
): Promise<T> {
  const tmp = await mkdtemp(join(tmpdir(), "foliocash-svm-"));
  try {
    const h = await createHarness(options, tmp);
    try {
      return await use(await h.ready());
    } catch (error) {
      await h.diagnostics();
      throw error;
    } finally {
      await h.shutdown();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
