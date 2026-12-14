import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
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
import { confirmEffects } from "../src/effects";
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
function tokenAccount(authority: string, mint: string, amount: bigint) {
  const d = new Uint8Array(165);
  d.set(new PublicKey(mint).toBytes());
  d.set(new PublicKey(authority).toBytes(), 32);
  d[108] = 1;
  new DataView(d.buffer).setBigUint64(64, amount, true);
  return { ...account(deriveAta(authority, mint), d), lamports: "200000" };
}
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
    wrongBytes: false,
    historyMissing: false,
    historySlot: "100",
    historyCommitments: [] as string[],
    metaPatch: {} as Record<string, unknown>,
    wrongOwner: false,
    err: null as unknown,
    blockHeight: "301",
    finalizedHeight: undefined as string | undefined,
    heightCommitments: [] as string[],
    ataRent: "200000",
    tokenReadSlot: undefined as string | undefined,
  };
  let meta: Record<string, unknown> = { err: null };
  const rpc: CliRpc = {
    assertDevnet: async () => {},
    async getAccount(address) {
      reads.push(address);
      return accounts.get(address) ?? null;
    },
    async getMultipleAccounts(addresses, options) {
      state.tokenReadSlot = options?.minContextSlot;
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
      if (method === "getBlockHeight") {
        const { commitment } = params?.[0] as { commitment: string };
        state.heightCommitments.push(commitment);
        return commitment === "finalized"
          ? (state.finalizedHeight ?? state.blockHeight)
          : state.blockHeight;
      }
      if (method === "getMinimumBalanceForRentExemption")
        return params?.[0] === 388 ? "100000" : state.ataRent;
      if (method === "getTransaction") {
        state.historyCommitments.push(
          (params?.[1] as { commitment: string }).commitment,
        );
        if (state.historyMissing || sends.length === 0) return null;
        const bytes = sends.at(-1)!;
        const size = decodeTransaction(bytes).message.staticAccountKeys.length;
        const preBalances = Array<string>(size).fill("0");
        preBalances[0] = "1000000";
        const postBalances = [...preBalances];
        postBalances[0] = "995000";
        const encoded = Buffer.from(bytes);
        if (state.wrongBytes) encoded[0] ^= 1;
        return {
          slot: state.historySlot,
          meta: {
            fee: "5000",
            preBalances,
            postBalances,
            ...meta,
            ...state.metaPatch,
            ...(state.badEvidence ? { err: "invalid" } : {}),
          },
          transaction: [encoded.toString("base64"), "base64"],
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
        uiTokenAmount: { amount, decimals: "6" },
      });
      if (ix.tag === "cancel") {
        m.accounting.lifecycle = "cancelled";
        writeMandate();
      } else if (ix.tag === "recover") {
        const mint = r.sources[ix.sourceIndex].mint;
        const vault = deriveAta(m.address, mint);
        const destination = deriveAta(m.owner, mint);
        const existing = accounts.get(destination);
        const prior = existing
          ? new DataView(existing.data.buffer).getBigUint64(64, true)
          : 0n;
        const amount = new DataView(
          accounts.get(vault)!.data.buffer,
        ).getBigUint64(64, true);
        const preBalances = msg.staticAccountKeys.map(
          (k) => accounts.get(k.toBase58())?.lamports ?? "0",
        );
        const postBalances = [...preBalances];
        const refund = ix.closeEmpty
          ? BigInt(accounts.get(vault)!.lamports)
          : 0n;
        postBalances[0] = String(
          BigInt(preBalances[0]) - 5000n + refund - (existing ? 0n : 200000n),
        );
        postBalances[Number(index(destination))] = "200000";
        if (ix.closeEmpty) postBalances[Number(index(vault))] = "0";
        meta = {
          err: null,
          preBalances,
          postBalances,
          preTokenBalances: [
            row(mint, m.address, String(amount)),
            ...(existing ? [row(mint, m.owner, String(prior))] : []),
          ],
          postTokenBalances: [
            row(mint, m.owner, String(amount + prior)),
            ...(ix.closeEmpty ? [] : [row(mint, m.address, "0")]),
          ],
        };
        if (ix.closeEmpty) accounts.delete(vault);
        else set(tokenAccount(m.address, mint, 0n));
        set(tokenAccount(m.owner, mint, amount + prior));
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
  set(tokenAccount(m.address, source.mint, 500000777n));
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
    feesLamports: "5000",
    destinationDepositLamports: "200000",
    vaultRefundLamports: "200000",
  });
  expect(sends).toHaveLength(2);
  expect(keys).toEqual(["owner", "owner"]);
  expect(reads).not.toContain(m.planner);
  expect(reads).not.toContain(r.cpmmProgram);
  expect(ctx.journal!.pending()).toEqual([]);
  ctx.journal!.close();
});

test("existing owner ATA permits fee-only liquidity while the full rent budget remains reserved", async () => {
  const { ctx, m, accounts, set, keys, sends, state, writeMandate } =
    context(temp());
  m.accounting.lifecycle = "cancelled";
  writeMandate();
  const mint = r.sources[0].mint;
  const amount = 9007199254740993n;
  set(tokenAccount(m.address, mint, amount));
  const wallet = accounts.get(m.owner)!;
  wallet.lamports = "5000";
  const flags = [...local, "--source", "0", "--close-empty"];
  ctx.args = option("recover", ...flags);
  await expect(run(ctx)).rejects.toThrow("Insufficient");
  const destination = tokenAccount(m.owner, mint, 12n);
  const malformed = { ...destination, data: destination.data.slice() };
  malformed.data.set(planner.publicKey.toBytes(), 32);
  set(malformed);
  await expect(run(ctx)).rejects.toThrow();
  set(destination);
  state.ataRent = "0";
  await expect(run(ctx)).rejects.toThrow("deposit estimate");
  state.ataRent = "200000";
  wallet.lamports = "4999";
  await expect(run(ctx)).rejects.toThrow("Insufficient");
  wallet.lamports = "5000";
  expect(((await run(ctx)) as Result[])[0]).toMatchObject({
    stage: "simulated",
    reservedLamports: "205000",
    details: { requiredBalanceLamports: "5000", networkFee: "5000" },
  });
  ctx.args = option("recover", ...flags, ...apply);
  ctx.remaining = 204999n;
  await expect(run(ctx)).rejects.toThrow("budget-lamports");
  ctx.remaining = 205000n;
  state.err = "simulation failed";
  await expect(run(ctx)).rejects.toThrow("simulation");
  expect(keys).toHaveLength(0);
  state.err = null;
  const [result] = (await run(ctx)) as Result[];
  expect(result).toMatchObject({
    stage: "confirmed",
    reservedLamports: "205000",
    evidence: {
      returned: String(amount),
      feesLamports: "5000",
      vaultRefundLamports: "200000",
      destinationDepositLamports: "0",
    },
  });
  expect(ctx.remaining).toBe(0n);
  expect(state.tokenReadSlot).toBe("100");
  expect(ctx.journal!.get(result.signature!).reservedLamports).toBe("205000");
  // A later donation can recreate the same ATA. Confirm this transaction's refund.
  set(tokenAccount(m.address, mint, 42n));
  state.status = { confirmationStatus: "finalized", slot: "100", err: null };
  expect((await reconcile(ctx, result.signature!)).stage).toBe("finalized");
  expect(keys).toEqual(["owner"]);
  expect(sends).toHaveLength(1);
  ctx.journal!.close();
});

test("a retained vault cannot generate a rent refund, and a later recovery respects pending rent", async () => {
  const { ctx, m, set, accounts, state, writeMandate, sends } = context(temp());
  m.accounting.lifecycle = "cancelled";
  writeMandate();
  for (const i of [0, 1]) {
    const mint = r.sources[i].mint;
    set(tokenAccount(m.address, mint, 3n));
    set(tokenAccount(m.owner, mint, 12n));
  }
  const wallet = accounts.get(m.owner)!;
  wallet.lamports = "209999";
  ctx.args = option("recover", ...local, "--source", "0", ...apply);
  state.timeout = true;
  state.historyMissing = true;
  const [result] = (await run(ctx)) as Result[];
  expect(result.stage).toBe("unknown");
  ctx.args = option("recover", ...local, "--source", "1", ...apply);
  await expect(run(ctx)).rejects.toThrow("pending reservations");
  expect(sends).toHaveLength(1);
  state.historyMissing = false;
  state.status = { confirmationStatus: "finalized", slot: "100", err: null };
  state.metaPatch = {
    preBalances: decodeTransaction(sends[0]).message.staticAccountKeys.map(
      (k) =>
        k.toBase58() === m.owner
          ? "209998"
          : (accounts.get(k.toBase58())?.lamports ?? "0"),
    ),
  };
  expect((await reconcile(ctx, result.signature!)).stage).toBe("unknown");
  state.metaPatch = {};
  expect(await reconcile(ctx, result.signature!)).toMatchObject({
    stage: "finalized",
    evidence: { returned: "3", closed: false, vaultRefundLamports: "0" },
  });
  ctx.journal!.close();
});
test("crash after broadcast, restart and claim of a fresh identity cannot duplicate the transaction", async () => {
  const path = temp(),
    { ctx, state, m, sends, keys } = context(path);
  state.timeout = true;
  state.historyMissing = true;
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
  state.historyMissing = false;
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
async function prepareCancellation(
  ctx: Context,
  m: ReturnType<typeof mandate>,
) {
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
  expect(() => ctx.journal!.prepare(prepared, 4999n, 4999n)).toThrow("liquid");
  ctx.journal!.prepare(prepared, 5000n);
  return prepared;
}
test("prepared-only crash requires deliberate identical-byte rebroadcast while still valid", async () => {
  const path = temp(),
    { ctx, m, sends, keys, state } = context(path);
  const prepared = await prepareCancellation(ctx, m);
  const { signature, bytes } = prepared;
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
  state.status = { confirmationStatus: "finalized", slot: "100", err: null };
  expect(((await run(ctx)) as Result).stage).toBe("finalized");
  expect(state.historyCommitments).toEqual([
    "finalized",
    "finalized",
    "finalized",
    "confirmed",
    "confirmed",
    "finalized",
  ]);
  state.status = null;
  expect(((await run(ctx)) as Result).stage).toBe("finalized");
  expect(state.historyCommitments).toHaveLength(6);
  expect(sends).toHaveLength(1);
  ctx.journal.close();
});

test("only an expired preparation never sent can release its reservation with absent finalized history", async () => {
  const { ctx, m, sends, state } = context(temp());
  const { signature, bytes } = await prepareCancellation(ctx, m);
  const journal = ctx.journal!;
  state.historyMissing = true;
  state.blockHeight = "306";
  expect((await reconcile(ctx, signature)).stage).toBe("prepared");
  expect(() => journal.expirePrepared(signature, "306")).toThrow("expired");
  expect(journal.pending()).toHaveLength(1);
  state.blockHeight = "307";
  expect(await reconcile(ctx, signature)).toMatchObject({
    stage: "failed",
    slot: null,
    evidence: { error: "UNSENT_EXPIRED", finalizedHeight: "307" },
  });
  expect(state.historyCommitments).toEqual(["finalized", "finalized"]);
  expect(journal.get(signature).bytes).toEqual(bytes);
  expect(journal.get(signature).firstBroadcastAt).toBeNull();
  expect(journal.pending()).toHaveLength(0);
  expect(sends).toHaveLength(0);
  journal.close();
});

test("a prepared signature seen in status or history cannot be released as unsent by a lagging node", async () => {
  for (const observation of ["processed", "history"]) {
    const { ctx, m, state, sends } = context(temp());
    const { signature, bytes } = await prepareCancellation(ctx, m);
    const journal = ctx.journal!;
    state.blockHeight = "307";
    if (observation === "processed")
      state.status = {
        slot: "100",
        confirmationStatus: "processed",
        err: null,
      };
    else sends.push(bytes);
    expect((await reconcile(ctx, signature)).stage).toBe("unknown");
    state.status = null;
    state.historyMissing = true;
    expect((await reconcile(ctx, signature)).stage).toBe("unknown");
    expect(() => journal.expirePrepared(signature, "307")).toThrow(
      "never-broadcast",
    );
    expect(journal.pending()).toHaveLength(1);
    journal.close();
  }
});

test("an expired submitted identity remains reserved until a verified outcome, even after a provisional error", async () => {
  const { ctx, sends, state } = context(temp());
  state.timeout = true;
  state.historyMissing = true;
  const { signature } = (await run(ctx)) as Result;
  state.blockHeight = "307";
  const journal = ctx.journal!;
  expect((await reconcile(ctx, signature!)).stage).toBe("unknown");
  expect(() => journal.expirePrepared(signature!, "307")).toThrow(
    "never-broadcast",
  );
  state.status = {
    slot: "100",
    confirmationStatus: "confirmed",
    err: { InstructionError: ["2", "InvalidArgument"] },
  };
  expect((await reconcile(ctx, signature!)).stage).toBe("unknown");
  expect(state.historyCommitments).toEqual(["finalized", "finalized"]);
  expect(journal.pending()).toHaveLength(1);
  state.historyMissing = false;
  state.status = { slot: "100", confirmationStatus: "finalized", err: null };
  expect((await reconcile(ctx, signature!)).stage).toBe("finalized");
  expect(journal.pending()).toHaveLength(0);
  expect(sends).toHaveLength(1);
  journal.close();
});

test("a failed status needs finalized matching bytes, slot, error and bounded fee debit", async () => {
  const { ctx, m, state, sends } = context(temp());
  const { signature, bytes } = await prepareCancellation(ctx, m);
  const journal = ctx.journal!;
  journal.broadcast(signature);
  sends.push(bytes);
  const err = { InstructionError: ["0", { Custom: "6107" }] };
  state.status = { slot: "100", confirmationStatus: "finalized", err };
  state.historyMissing = true;
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  state.historyMissing = false;
  // A null transaction error contradicts the signature status.
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  state.metaPatch = { err };
  state.wrongBytes = true;
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  state.wrongBytes = false;
  state.status.slot = "101";
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  state.status.slot = "100";
  state.metaPatch = { err, fee: "5001", postBalances: ["994999"] };
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  state.metaPatch = { err, postBalances: ["994999"] };
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  expect(journal.pending()).toHaveLength(1);
  state.metaPatch = { err };
  expect(await reconcile(ctx, signature)).toMatchObject({
    stage: "failed",
    slot: "100",
    evidence: { error: "TRANSACTION_REJECTED", feesLamports: "5000" },
  });
  expect(journal.pending()).toHaveLength(0);
  expect(sends).toHaveLength(1);
  journal.close();
});
test("missing signature status reconciles finalized effects after restart before any explicit resend", async () => {
  const path = temp();
  const { ctx, m, state, sends, keys, writeMandate } = context(path);
  state.timeout = true;
  state.historyMissing = true;
  const result = (await run(ctx)) as Result;
  expect(result.stage).toBe("unknown");
  const signature = result.signature!;
  ctx.journal!.close();
  const journal = (ctx.journal = new Journal(path));
  ctx.args = option(
    "reconcile",
    "--signature",
    signature,
    "--rebroadcast",
    ...apply,
  );
  state.historyMissing = false;
  state.wrongBytes = true;
  expect(((await run(ctx)) as Result).stage).toBe("unknown");
  state.wrongBytes = false;
  for (const slot of ["099", "99", "18446744073709551616"]) {
    state.historySlot = slot;
    expect(((await run(ctx)) as Result).stage).toBe("unknown");
  }
  state.historySlot = "100";
  for (const patch of [
    { err: undefined },
    { err: false },
    { err: "invalid" },
    { err: {} },
    { status: { Err: "AccountInUse" } },
    { fee: "5001", postBalances: ["994999"] },
    { postBalances: ["994999"] },
  ]) {
    state.metaPatch = patch;
    expect(((await run(ctx)) as Result).stage).toBe("unknown");
  }
  state.metaPatch = {};
  m.accounting.lifecycle = "active";
  writeMandate();
  expect(((await run(ctx)) as Result).stage).toBe("unknown");
  expect(journal.pending()).toHaveLength(1);
  m.accounting.lifecycle = "cancelled";
  writeMandate();
  const reads = state.historyCommitments.length;
  expect(await run(ctx)).toMatchObject({
    stage: "finalized",
    slot: "100",
    signature,
    evidence: { lifecycle: "cancelled", feesLamports: "5000" },
  });
  expect(state.historyCommitments).toHaveLength(reads + 1);
  expect(new Set(state.historyCommitments)).toEqual(new Set(["finalized"]));
  expect(journal.pending()).toHaveLength(0);
  expect(journal.get(signature).bytes).toEqual(sends[0]);
  expect(sends).toHaveLength(1);
  expect(keys).toEqual(["owner"]);
  journal.close();
});
test("a submitted transaction can reconcile a finalized rejection from history when status is unavailable", async () => {
  for (const unavailable of [false, true]) {
    const { ctx, m, state, sends } = context(temp());
    const { signature, bytes } = await prepareCancellation(ctx, m);
    const journal = ctx.journal!;
    journal.broadcast(signature);
    sends.push(bytes);
    if (unavailable)
      ctx.rpc.getSignatureStatus = async () => {
        throw Error("status unavailable");
      };
    const err = { InstructionError: ["0", { Custom: "6107" }] };
    state.metaPatch = { err, status: { Err: err } };
    expect(await reconcile(ctx, signature)).toMatchObject({
      stage: "failed",
      slot: "100",
      signature,
      evidence: {
        error: "TRANSACTION_REJECTED",
        transactionError: err,
        feesLamports: "5000",
      },
    });
    expect(state.historyCommitments).toEqual(["finalized"]);
    expect(journal.pending()).toHaveLength(0);
    expect(sends).toHaveLength(1);
    journal.close();
  }
});
test("an unavailable status endpoint and absent history permit neither rebroadcast nor release", async () => {
  const { ctx, m, state, sends } = context(temp());
  const { signature } = await prepareCancellation(ctx, m);
  ctx.rpc.getSignatureStatus = async () => {
    throw Error("unavailable");
  };
  ctx.args = option(
    "reconcile",
    "--signature",
    signature,
    "--rebroadcast",
    ...apply,
  );
  await expect(run(ctx)).rejects.toThrow("Signature status unavailable");
  state.blockHeight = "307";
  ctx.args = option("reconcile", "--signature", signature);
  await expect(run(ctx)).rejects.toThrow("Signature status unavailable");
  expect(ctx.journal!.get(signature).stage).toBe("prepared");
  expect(ctx.journal!.pending()).toHaveLength(1);
  expect(sends).toHaveLength(0);
  ctx.journal!.close();
});
test("the initial broadcast rechecks block height after durable preparation and waits for finalized expiry", async () => {
  for (const finalizedHeight of ["306", "307"]) {
    const { ctx, state, keys, sends } = context(temp());
    const journal = ctx.journal!;
    state.finalizedHeight = finalizedHeight;
    ctx.report = (value) => {
      const { signature } = value as Result;
      expect(journal.get(signature!).stage).toBe("prepared");
      expect(state.heightCommitments).toEqual([]);
      state.blockHeight = "307";
    };
    const result = (await run(ctx)) as Result;
    const signature = result.signature!;
    expect(state.heightCommitments).toEqual(["confirmed", "finalized"]);
    expect(journal.get(signature).firstBroadcastAt).toBeNull();
    expect(await verifySignedTransaction(journal.get(signature).bytes)).toBe(
      signature,
    );
    if (finalizedHeight === "306") {
      expect(result.stage).toBe("prepared");
      expect(journal.pending()).toHaveLength(1);
      state.finalizedHeight = "307";
      await reconcile(ctx, signature);
    }
    expect(journal.get(signature)).toMatchObject({
      stage: "failed",
      slot: null,
      evidence: { error: "UNSENT_EXPIRED", finalizedHeight: "307" },
    });
    expect(journal.pending()).toHaveLength(0);
    expect(keys).toEqual(["owner"]);
    expect(sends).toHaveLength(0);
    journal.close();
  }
});
test("the last valid block height is inclusive for an initial send", async () => {
  const { ctx, state, sends } = context(temp());
  ctx.report = () => {
    state.blockHeight = "306";
  };
  expect(((await run(ctx)) as Result).stage).toBe("confirmed");
  expect(state.heightCommitments).toEqual(["confirmed"]);
  expect(sends).toHaveLength(1);
  ctx.journal!.close();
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
function executionAction(
  m: ReturnType<typeof mandate>,
): Extract<Action, { kind: "execute" }> {
  return {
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
}

function executionRows(
  bytes: Uint8Array,
  m: ReturnType<typeof mandate>,
  post: boolean,
) {
  const keys = decodeTransaction(bytes).message.staticAccountKeys.map((k) =>
    k.toBase58(),
  );
  const balance = (
    address: string,
    mint: string,
    owner: string,
    start: bigint,
    delta: bigint,
  ) => ({
    accountIndex: String(keys.indexOf(address)),
    mint,
    owner,
    programId: TOKEN_PROGRAM,
    uiTokenAmount: {
      amount: String(start + (post ? delta : 0n)),
      decimals: "6",
    },
  });
  const s = r.sources[0];
  return [
    balance(
      m.recipientAta,
      r.settlementMint,
      m.recipient,
      9007199254740993n,
      250000000n,
    ),
    balance(
      deriveAta(m.address, s.mint),
      s.mint,
      m.address,
      500000000n,
      -260000000n,
    ),
    balance(s.sourceVault, s.mint, r.cpmmAuthority, 1840000000n, 260000000n),
    balance(
      s.settlementVault,
      r.settlementMint,
      r.cpmmAuthority,
      2010000000n,
      -250000000n,
    ),
  ];
}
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
  const action = executionAction(m);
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
test("execution reconciliation passes the journaled payer and fee ceiling to the SDK", async () => {
  const { ctx, m, state, sends } = context(temp());
  const feePayer = payer.publicKey.toBase58();
  ctx.args = option(
    "execute",
    "--mandate",
    m.address,
    "--fee-payer",
    feePayer,
    ...apply,
  );
  state.timeout = true;
  const result = await transact(ctx, executionAction(m), "100");
  const journal = ctx.journal!;
  const entry = journal.get(result.signature!);
  expect(entry.reservedLamports).toBe("5000");
  const status = {
    slot: "100",
    err: null,
    confirmationStatus: "finalized",
  } as const;
  state.metaPatch = { fee: "5001", postBalances: ["994999"] };
  await expect(confirmEffects(ctx.rpc, entry, status)).rejects.toThrow(
    "relayer fee",
  );
  state.metaPatch = { postBalances: ["994999"] };
  await expect(confirmEffects(ctx.rpc, entry, status)).rejects.toThrow(
    "relayer fee",
  );
  state.metaPatch = {};
  await expect(
    confirmEffects(ctx.rpc, { ...entry, feePayer: m.owner }, status),
  ).rejects.toThrow("relayer fee");
  expect(journal.pending()).toHaveLength(1);
  expect(sends).toHaveLength(1);
  journal.close();
});
test("finalized history alone can settle an SDK-verified receipt only with matching token effects", async () => {
  const { ctx, m, state, sends, writeMandate } = context(temp());
  ctx.args = option(
    "execute",
    "--mandate",
    m.address,
    "--fee-payer",
    payer.publicKey.toBase58(),
    ...apply,
  );
  state.timeout = true;
  state.historyMissing = true;
  const result = await transact(ctx, executionAction(m), "100");
  expect(result.stage).toBe("unknown");
  const signature = result.signature!;
  const bytes = sends[0];
  m.accounting.sequence = "1";
  m.accounting.spent[0] = "260000000";
  m.accounting.raised = "250000000";
  writeMandate();
  const event = Buffer.alloc(75);
  event.write("FLCRCP01");
  event.set(new PublicKey(m.address).toBytes(), 8);
  event[57] = 1;
  event.writeBigUInt64LE(260000000n, 59);
  event.writeBigUInt64LE(250000000n, 67);
  const postTokenBalances = executionRows(bytes, m, true);
  state.metaPatch = {
    logMessages: [
      "Program " + r.programAddress + " invoke [1]",
      "Program " + r.cpmmProgram + " invoke [2]",
      "Program " + r.cpmmProgram + " success",
      "Program data: " + event.toString("base64"),
      "Program " + r.programAddress + " success",
    ],
    preTokenBalances: executionRows(bytes, m, false),
    postTokenBalances,
  };
  state.historyMissing = false;
  const credit = postTokenBalances[0].uiTokenAmount.amount;
  postTokenBalances[0].uiTokenAmount.amount = String(BigInt(credit) + 1n);
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  postTokenBalances[0].uiTokenAmount.amount = credit;
  expect(await reconcile(ctx, signature)).toMatchObject({
    stage: "finalized",
    slot: "100",
    signature,
    evidence: {
      receipt: { signature, raisedAfter: "250000000", sequenceAfter: "1" },
    },
  });
  expect(state.historyCommitments).toEqual([
    "finalized",
    "finalized",
    "finalized",
  ]);
  expect(ctx.journal!.pending()).toHaveLength(0);
  expect(sends).toHaveLength(1);
  ctx.journal!.close();
});
test("the deliberate stale-sequence probe requires finalized program rejection and unchanged balances", async () => {
  const { ctx, m, state, sends, writeMandate } = context(temp());
  m.accounting.sequence = "1";
  m.accounting.spent[0] = "260000000";
  m.accounting.raised = "250000000";
  writeMandate();
  const feePayer = payer.publicKey.toBase58();
  const params = execute(1);
  const tx = buildTransaction({
    feePayer,
    blockhash,
    instructions: [sdk.buildExecuteBatchInstruction(r, m, params)],
  });
  tx.sign([payer, planner]);
  const bytes = tx.serialize();
  const signature = await verifySignedTransaction(bytes);
  const journal = ctx.journal!;
  journal.prepare(
    {
      signature,
      bytes,
      feePayer,
      reservedLamports: "5000",
      action: { kind: "stale-probe", registry: r, mandate: m, params },
      validity: await ctx.rpc.getLatestBlockhash(),
    },
    5000n,
  );
  journal.broadcast(signature);
  sends.push(bytes);
  const err = {
    InstructionError: [
      String(tx.message.compiledInstructions.length - 1),
      { Custom: "6110" },
    ],
  };
  const logMessages = [
    "Program " + r.programAddress + " invoke [1]",
    "Program " +
      r.programAddress +
      " failed: custom program error: 0x" +
      (6110).toString(16),
  ];
  const rows = executionRows(bytes, m, true);
  state.status = { slot: "100", err, confirmationStatus: "confirmed" };
  state.metaPatch = {
    err,
    logMessages,
    preTokenBalances: rows,
    postTokenBalances: rows,
  };
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  state.status.confirmationStatus = "finalized";
  state.metaPatch = {
    err,
    logMessages,
    preTokenBalances: [],
    postTokenBalances: [],
  };
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  const changed = structuredClone(rows);
  changed[2].uiTokenAmount.amount = "2100000001";
  state.metaPatch = {
    err,
    logMessages,
    preTokenBalances: rows,
    postTokenBalances: changed,
  };
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  state.metaPatch.postTokenBalances = rows;
  state.metaPatch.logMessages = [];
  expect((await reconcile(ctx, signature)).stage).toBe("unknown");
  state.metaPatch.logMessages = logMessages;
  state.status = null;
  expect(await reconcile(ctx, signature)).toMatchObject({
    stage: "failed",
    evidence: {
      expectedRejection: "StaleSequence",
      customCode: 6110,
      feesLamports: "5000",
    },
  });
  expect(journal.pending()).toHaveLength(0);
  journal.close();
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
  set(tokenAccount(create.recipient, r.settlementMint, 0n));
  ctx.remaining = 904999n;
  await expect(
    transact(ctx, { kind: "create", registry: r, intent: create }, "100"),
  ).rejects.toThrow("budget-lamports");
  expect(keys).toEqual([]);
  expect(sends).toEqual([]);
  ctx.journal!.close();
});
