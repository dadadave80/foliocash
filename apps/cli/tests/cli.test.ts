import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  type AccountRead,
} from "@foliocash/contracts";
import {
  buildTransaction,
  decodeInstruction,
  decodeTransaction,
  deriveAta,
  encodeMandate,
  encodeRegistry,
  verifySignedTransaction,
  sdk,
  type SignatureStatus,
} from "@foliocash/sdk";
import {
  account,
  blockhash,
  create,
  execute,
  key,
  mandate,
  owner,
  payer,
  planner,
  registry,
} from "../../../packages/sdk/tests/fixtures";
import {
  options,
  type CliRpc,
  type Context,
  type KeyRole,
} from "../src/common";
import { run } from "../src/index";
import { Journal } from "../src/journal";
import { reconcile, transact, type Result } from "../src/transaction";
import type { Action } from "../src/actions";

const files: string[] = [];
function temp() {
  const path = mkdtempSync(join(tmpdir(), "folio-cli-test-"));
  files.push(path);
  return join(path, "journal.sqlite");
}
afterEach(() => {
  for (const f of files.splice(0)) rmSync(f, { recursive: true, force: true });
});
const r = registry();
function clock() {
  const d = new Uint8Array(40),
    v = new DataView(d.buffer);
  v.setBigUint64(0, 100n, true);
  v.setBigInt64(32, 1780000000n, true);
  return account(
    SYSVAR_CLOCK_PUBKEY.toBase58(),
    d,
    "Sysvar1111111111111111111111111111111111111",
  );
}
const apply = ["--apply", "--budget-lamports", "5000000"];
const option = (command: string, ...flags: string[]) =>
  options([command, "--network", "devnet", ...flags]);
const id = mandate(r).address;
const local = ["--mandate", id, "--program", r.programAddress];
function context(path?: string) {
  const m = structuredClone(mandate(r));
  const accounts = new Map<string, AccountRead>();
  function set(a: AccountRead) {
    accounts.set(a.address, a);
  }
  function writeMandate() {
    set(account(m.address, encodeMandate(m), r.programAddress));
  }
  set(account(m.owner, new Uint8Array(), SYSTEM_PROGRAM));
  set(account(payer.publicKey.toBase58(), new Uint8Array(), SYSTEM_PROGRAM));
  set(account(r.address, encodeRegistry(r), r.programAddress));
  writeMandate();
  set(clock());
  const reads: string[] = [],
    keys: KeyRole[] = [],
    sends: Uint8Array[] = [];
  const state = {
    status: null as SignatureStatus | null,
    timeout: false,
    badEvidence: false,
    wrongOwner: false,
    err: null as unknown,
    blockHeight: "301",
  };
  let meta: Record<string, unknown> = { err: null };
  const rpc: CliRpc = {
    assertDevnet: async () => {},
    async getAccount(address) {
      reads.push(address);
      return accounts.get(address) ?? null;
    },
    async getMultipleAccounts(addresses) {
      return {
        contextSlot: "100",
        accounts: addresses.map((k) => accounts.get(k) ?? null),
      };
    },
    async getLatestBlockhash() {
      return { contextSlot: "100", lastValidBlockHeight: "306", blockhash };
    },
    async getSignatureStatus() {
      return state.status;
    },
    async request(method, params) {
      if (method === "getFeeForMessage") return { value: "5000" };
      if (method === "getBlockHeight") return state.blockHeight;
      if (method === "getMinimumBalanceForRentExemption")
        return params?.[0] === 388 ? "100000" : "200000";
      if (method === "getTransaction") {
        const bytes = sends.at(-1)!;
        return {
          slot: "100",
          meta: state.badEvidence ? { ...meta, err: "invalid" } : meta,
          transaction: [Buffer.from(bytes).toString("base64"), "base64"],
        };
      }
      throw Error("unexpected read: " + method);
    },
    async simulate() {
      return {
        contextSlot: "100",
        unitsConsumed: "110000",
        logs: [],
        err: state.err,
      };
    },
    async send(bytes) {
      const signature = await verifySignedTransaction(bytes);
      const persisted = ctx.journal!.get(signature);
      expect(persisted.stage).toBe("submitted");
      expect(persisted.bytes).toEqual(bytes);
      expect(persisted.validity.blockhash).toBe(blockhash);
      sends.push(bytes);
      const msg = decodeTransaction(bytes).message;
      const ix = decodeInstruction(msg.compiledInstructions.at(-1)!.data);
      const index = (address: string) =>
        String(
          msg.staticAccountKeys.findIndex((k) => k.toBase58() === address),
        );
      const row = (mint: string, authority: string, amount: string) => ({
        accountIndex: index(deriveAta(authority, mint)),
        owner: authority,
        mint,
        programId: TOKEN_PROGRAM,
        uiTokenAmount: { amount },
      });
      if (ix.tag === "cancel") {
        m.accounting.lifecycle = "cancelled";
        writeMandate();
      } else if (ix.tag === "recover") {
        const mint = r.sources[ix.sourceIndex].mint;
        const vault = deriveAta(m.address, mint);
        const amount = new DataView(
          accounts.get(vault)!.data.buffer,
        ).getBigUint64(64, true);
        meta = {
          err: null,
          preTokenBalances: [
            row(mint, m.address, String(amount)),
            row(mint, m.owner, "12"),
          ],
          postTokenBalances: [row(mint, m.owner, String(amount + 12n))],
        };
        accounts.delete(vault);
      } else if (ix.tag === "create") {
        writeMandate();
        meta = {
          err: null,
          preTokenBalances: r.sources.flatMap((s) => [
            row(s.mint, m.owner, "500000000"),
            row(s.mint, m.address, "10"),
          ]),
          postTokenBalances: r.sources.flatMap((s) => [
            row(s.mint, m.owner, "0"),
            row(s.mint, m.address, "500000010"),
          ]),
        };
      }
      if (state.timeout) throw Error("RPC timed out after accepting bytes");
      state.status = {
        slot: "100",
        confirmationStatus: "confirmed",
        err: null,
      };
      return signature;
    },
    async sendStaleSequenceProbe() {
      throw Error("unexpected replay");
    },
  };
  const ctx: Context = {
    args: option("cancel", ...local, ...apply),
    rpc,
    remaining: 5000000n,
    pollLimit: 1,
    journal: path ? new Journal(path) : undefined,
    readKey: async (role) => {
      keys.push(role);
      return role === "owner"
        ? state.wrongOwner
          ? planner
          : owner
        : role === "planner"
          ? planner
          : payer;
    },
  };
  return { m, accounts, reads, keys, sends, state, ctx, set, writeMandate };
}

test("command requires explicit devnet, opt-in and finite canonical lamport budgets", () => {
  expect(() => options(["create"])).toThrow();
  expect(() => options(["cancel", "--network", "mainnet-beta"])).toThrow();
  expect(() => option("status", ...apply)).toThrow();
  expect(() => option("create", "--apply")).toThrow();
  for (const amount of ["0", "1e6", "-1", "0001", "18446744073709551616"]) {
    expect(() =>
      option("cancel", "--apply", "--budget-lamports", amount),
    ).toThrow();
  }
  expect(() => option("stale-probe", ...apply)).toThrow();
  expect(() => option("reconcile", "--rebroadcast")).toThrow();
  expect(() => option("cancel", "--other")).toThrow();
});
test("prepare freezes a random nonce and chain-relative expiry once. Dry-run needs no private keys", async () => {
  const { ctx, keys, sends } = context();
  ctx.args = option(
    "prepare",
    "--owner",
    create.owner,
    "--planner",
    create.planner,
    "--terms",
    join(import.meta.dir, "../../../examples/cli/mandate.example.json"),
  );
  const first = (await run(ctx)) as typeof create,
    second = (await run(ctx)) as typeof create;
  expect(first.terms.expiresAtUnixSeconds).toBe("1780003600");
  expect(first.recipient).toBe(create.owner);
  expect(first.nonceHex).toHaveLength(32);
  expect(first.nonceHex).not.toBe(second.nonceHex);
  ctx.args = option("cancel", ...local);
  expect(((await run(ctx)) as Result).stage).toBe("simulated");
  expect(keys).toHaveLength(0);
  expect(sends).toHaveLength(0);
});
test("owner-funded creation verifies pre-existing vault donations separately", async () => {
  const { ctx, keys, sends, accounts } = context(temp());
  accounts.delete(id);
  const result = await transact(
    ctx,
    { kind: "create", registry: r, intent: create },
    "100",
  );
  expect(result.reservedLamports).toBe("905000");
  expect(result.stage).toBe("confirmed");
  expect(result.evidence).toMatchObject({ fundedCaps: create.terms.caps });
  expect(keys).toEqual(["owner"]);
  expect(sends).toHaveLength(1);
  ctx.journal!.close();
});
test("cancel and recovery pay only the owner, need no provider or planner, and include excess tokens", async () => {
  const { ctx, m, set, keys, reads, sends } = context(temp());
  const cancelled = (await run(ctx)) as Result;
  expect(cancelled.stage).toBe("confirmed");
  expect([...new Set(reads)].sort()).toEqual([m.owner, m.address].sort());
  const source = r.sources[1];
  const d = new Uint8Array(165);
  const { PublicKey } = await import("@solana/web3.js");
  d.set(new PublicKey(source.mint).toBytes());
  d.set(new PublicKey(m.address).toBytes(), 32);
  d[108] = 1;
  new DataView(d.buffer).setBigUint64(64, 500000777n, true);
  set(account(deriveAta(m.address, source.mint), d));
  ctx.args = option(
    "recover",
    ...local,
    "--source",
    "all",
    "--close-empty",
    ...apply,
  );
  const recovered = (await run(ctx)) as Result[];
  expect(recovered.map((row) => row.stage)).toEqual([
    "skipped",
    "confirmed",
    "skipped",
  ]);
  expect(recovered[1].evidence).toMatchObject({
    sourceIndex: 1,
    returned: "500000777",
    closed: true,
  });
  expect(sends).toHaveLength(2);
  expect(keys).toEqual(["owner", "owner"]);
  expect(reads).not.toContain(m.planner);
  expect(reads).not.toContain(r.cpmmProgram);
  expect(ctx.journal!.pending()).toEqual([]);
  ctx.journal!.close();
});
test("crash after broadcast, restart and claim of a fresh identity cannot duplicate the transaction", async () => {
  const path = temp(),
    { ctx, state, m, sends, keys } = context(path);
  state.timeout = true;
  const result = (await run(ctx)) as Result;
  expect(result.stage).toBe("unknown");
  expect(sends).toHaveLength(1);
  const signature = result.signature!;
  ctx.journal!.close();
  ctx.journal = new Journal(path);
  expect(ctx.journal.get(signature).bytes).toEqual(sends[0]);
  await expect(
    transact(ctx, { kind: "cancel", mandate: m }, "100"),
  ).rejects.toThrow("unresolved");
  expect(keys).toHaveLength(1);
  state.status = { slot: "100", confirmationStatus: "processed", err: null };
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  state.status = { slot: "100", confirmationStatus: "finalized", err: null };
  state.badEvidence = true;
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  state.badEvidence = false;
  const final = await reconcile(ctx, signature);
  expect(final.stage).toBe("finalized");
  expect(final.signature).toBe(signature);
  expect(sends).toHaveLength(1);
  expect(ctx.journal.pending()).toEqual([]);
  ctx.journal.close();
});
test("prepared-only crash requires deliberate identical-byte rebroadcast while still valid", async () => {
  const path = temp(),
    { ctx, m, sends, keys, state } = context(path);
  const tx = buildTransaction({
    feePayer: m.owner,
    blockhash,
    instructions: [sdk.buildCancelInstruction(m)],
  });
  tx.sign([owner]);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes);
  const prepared = {
    signature,
    bytes,
    validity: await ctx.rpc.getLatestBlockhash(),
    feePayer: m.owner,
    reservedLamports: "5000",
    action: { kind: "cancel", mandate: m } as Action,
  };
  ctx.journal!.prepare(prepared, 5000n);
  expect(() => ctx.journal!.prepare(prepared, 50000n)).toThrow("Reconcile");
  ctx.journal!.close();
  ctx.journal = new Journal(path);
  ctx.args = option("reconcile", "--signature", signature);
  expect(((await run(ctx)) as Result).stage).toBe("prepared");
  expect(sends).toHaveLength(0);
  ctx.args = option(
    "reconcile",
    "--signature",
    signature,
    "--rebroadcast",
    ...apply,
  );
  state.blockHeight = "307";
  await expect(run(ctx)).rejects.toThrow("expired");
  state.blockHeight = "305";
  expect(((await run(ctx)) as Result).stage).toBe("confirmed");
  expect(sends).toEqual([bytes]);
  expect(keys).toHaveLength(0);
  expect(((await run(ctx)) as Result).stage).toBe("confirmed");
  expect(sends).toHaveLength(1);
  ctx.journal.close();
});
test("simulation, budget and signer errors fail before persistence and broadcast", async () => {
  const { ctx, state, keys, sends } = context(temp());
  state.err = "failed";
  await expect(run(ctx)).rejects.toThrow("simulation");
  state.err = null;
  ctx.remaining = 4999n;
  await expect(run(ctx)).rejects.toThrow("budget");
  expect(keys).toHaveLength(0);
  ctx.remaining = 5000n;
  state.wrongOwner = true;
  await expect(run(ctx)).rejects.toThrow("signer");
  expect(sends).toHaveLength(0);
  expect(ctx.journal!.pending()).toHaveLength(0);
  ctx.journal!.close();
});
test("a stale planner snapshot blocks signing even with valid planner and relayer files", async () => {
  const { ctx, keys, sends, m } = context(temp());
  ctx.args = option(
    "execute",
    ...apply,
    "--fee-payer",
    payer.publicKey.toBase58(),
    "--mandate",
    m.address,
  );
  const action: Action = {
    kind: "execute",
    registry: r,
    mandate: m,
    params: execute(1),
    snapshot: {
      id: "sdk-check",
      contextSlot: "100",
      accountDigest: "1".repeat(64),
      fetchedAt: 1,
      registryHash: r.registryHash,
      referenceObservationIds: [],
    },
    references: [],
  };
  let checks = 0;
  await expect(
    transact(ctx, action, "100", () => {
      if (++checks === 2) throw Error("stale snapshot");
    }),
  ).rejects.toThrow("stale");
  expect(keys).toEqual(["payer", "planner"]);
  expect(sends).toHaveLength(0);
  expect(ctx.journal!.pending()).toHaveLength(0);
  ctx.journal!.close();
});
test("ambiguous deployment, foreign network and active recovery are rejected", async () => {
  const { ctx, sends } = context(temp());
  ctx.args = option("recover", ...local, "--source", "2", ...apply);
  await expect(run(ctx)).rejects.toThrow("Cancel");
  ctx.args = option(
    "cancel",
    "--mandate",
    id,
    "--program",
    key("fake"),
    ...apply,
  );
  await expect(run(ctx)).rejects.toThrow("trusted program");
  ctx.rpc.assertDevnet = async () => {
    throw Error("foreign genesis");
  };
  await expect(run(ctx)).rejects.toThrow("foreign genesis");
  expect(sends).toHaveLength(0);
  ctx.journal!.close();
});

test("a recipient ATA can close after simulation, so the budget must cover recreation", async () => {
  const { ctx, keys, sends, accounts, set } = context(temp());
  accounts.delete(id);
  const { PublicKey } = await import("@solana/web3.js");
  const data = new Uint8Array(165);
  data.set(new PublicKey(r.settlementMint).toBytes());
  data.set(new PublicKey(create.recipient).toBytes(), 32);
  data[108] = 1;
  set(account(deriveAta(create.recipient, r.settlementMint), data));
  ctx.remaining = 904999n;
  await expect(
    transact(ctx, { kind: "create", registry: r, intent: create }, "100"),
  ).rejects.toThrow("budget-lamports");
  expect(keys).toEqual([]);
  expect(sends).toEqual([]);
  ctx.journal!.close();
});
