import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base58 } from "@scure/base";
import { PublicKey, type Keypair } from "@solana/web3.js";
import {
  DEVNET_GENESIS_HASH,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  type AccountRead,
  type ReadOptions,
} from "@foliocash/contracts";
import type { DevnetRpc } from "@foliocash/sdk";
import {
  BootstrapOperator,
  guardBootstrapStep,
  requireLaunchEvidence,
} from "../bootstrap/bootstrap-guards";
import { InputSchema } from "../bootstrap/input";
import { BootstrapJournal } from "../bootstrap/journal";
import { deriveMint } from "../bootstrap/mints";

const addresses = Array.from({ length: 64 }, (_, i) =>
  base58.encode(new Uint8Array(32).fill(i + 1)),
).filter((key) => PublicKey.isOnCurve(key));
const x = InputSchema.parse({
  genesisHash: DEVNET_GENESIS_HASH,
  programAddress: addresses[0],
  programSha256: "e".repeat(64),
  upgradeAuthority: addresses[1],
  bootstrapAuthority: addresses[2],
  mintAuthority: addresses[3],
  liquidityAuthority: addresses[4],
  grantTreasury: addresses[5],
  relayer: addresses[6],
  planner: addresses[7],
  testReserveOwner: addresses[8],
  claimLimit: "50",
  testReservePerSource: "5000000000",
  relayerBudgetLamports: "5000000",
  maxAttemptFeeLamports: "10000",
  ammConfigIndex: 0,
});
const steps = [
  "mint-0",
  "supply-0",
  "mint-1",
  "supply-1",
  "mint-2",
  "supply-2",
  "mint-3",
  "supply-3",
  "pool-0",
  "pool-1",
  "pool-2",
  "prefund",
  "revoke-0",
  "revoke-1",
  "revoke-2",
  "revoke-3",
  "lookup-create",
  "lookup-extend-0",
  "lookup-extend-16",
  "lookup-freeze",
  "registry",
];
const tx = (i: number) => ({
  signature: base58.encode(new Uint8Array(64).fill(i + 1)),
  slot: String(i + 100),
  err: null,
});
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function fixture(next: number) {
  const dir = mkdtempSync(join(tmpdir(), "folio-launch-guard-"));
  const journal = new BootstrapJournal(join(dir, "steps.sqlite"), x, 21n);
  cleanup.push(() => {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const record = (i: number, state = "finalized") => {
    journal.record({
      name: steps[i],
      signature: tx(i).signature,
      // The guard checks the journal index and observations only. Operator
      // validates actual signed bytes separately during reconciliation.
      bytes: new Uint8Array([i]),
      last_height: "200",
      cost: "1",
    });
    if (state !== "prepared")
      journal.db
        .query("UPDATE steps SET state=?,slot=? WHERE name=?")
        .run(state, state === "submitted" ? null : tx(i).slot, steps[i]);
  };
  for (let i = 0; i < next; i++) record(i);
  const data = Buffer.alloc(82);
  data.writeUInt32LE(1);
  data.set(new PublicKey(x.mintAuthority).toBytes(), 4);
  data[44] = 6;
  data[45] = 1;
  const payerHistory = steps
    .slice(0, next)
    .map((_, i) => tx(i))
    .reverse();
  const history = new Map<string, unknown>([
    [x.bootstrapAuthority, payerHistory],
    [x.grantTreasury, [tx(5), tx(3), tx(1)]],
    [x.relayer, []],
  ]);
  const reads: { keys: readonly string[]; options: ReadOptions }[] = [];
  const state = {
    supply: 0n,
    funded: "",
    missing: false,
    context: "151",
  };
  const rpc: Pick<DevnetRpc, "getMultipleAccounts" | "request"> = {
    async getMultipleAccounts(keys, options) {
      if (!options) throw Error("Missing commitment");
      reads.push({ keys, options });
      const confirmed = options.commitment === "confirmed";
      const contextSlot = confirmed ? state.context : "150";
      const accounts = keys.map((address): AccountRead | null => {
        const fields = {
          address,
          contextSlot,
          executable: false,
          lamports: "1",
        };
        if (keys.length === 2)
          return confirmed && address === state.funded
            ? { ...fields, owner: SYSTEM_PROGRAM, data: new Uint8Array() }
            : null;
        if (state.missing) return null;
        const bytes = Buffer.from(data);
        if (confirmed) bytes.writeBigUInt64LE(state.supply, 36);
        return { ...fields, owner: TOKEN_PROGRAM, data: bytes };
      });
      return { accounts, contextSlot };
    },
    async request(method, params) {
      if (method !== "getSignaturesForAddress" || !params)
        throw Error("Unexpected request");
      const [address, config] = params;
      const payer = address === x.bootstrapAuthority;
      expect(config).toEqual({
        commitment: "confirmed",
        minContextSlot: BigInt(
          reads.length ? state.context : tx(next - 1).slot,
        ),
        limit: payer ? next : address === x.grantTreasury ? 4 : 1,
      });
      return history.get(String(address));
    },
  };
  const guard = (name = steps[next]) =>
    guardBootstrapStep(rpc, journal, x, name);
  const operator = (authority = x.bootstrapAuthority) =>
    new BootstrapOperator(
      rpc as DevnetRpc,
      journal,
      {
        publicKey: new PublicKey(authority),
      } as Keypair,
      x,
    );
  return { journal, data, state, reads, history, guard, record, operator };
}

test("bootstrap guard accepts exactly the 21-step prefix on first sign and prepared or submitted replay", async () => {
  for (const [i, name] of steps.entries()) {
    const f = fixture(i);
    f.operator();
    await f.guard();
    f.record(i, i % 2 ? "prepared" : "submitted");
    await f.guard();
    if (name.startsWith("supply-") || name === "prefund") {
      const keys =
        name === "prefund"
          ? [x.grantTreasury, x.relayer]
          : [
              (
                await deriveMint(
                  x.programAddress,
                  new PublicKey(x.mintAuthority),
                  (i - 1) / 2,
                )
              ).mint.toBase58(),
            ];
      const checks: typeof f.reads = [
        {
          keys,
          options: { commitment: "finalized", minContextSlot: tx(i - 1).slot },
        },
        { keys, options: { commitment: "confirmed", minContextSlot: "150" } },
      ];
      expect(f.reads).toEqual([...checks, ...checks]);
    }
  }
  const complete = fixture(21);
  await expect(complete.guard("registry")).rejects.toThrow(
    "next bootstrap step",
  );
});

test("bootstrap guard rejects a different payer, gaps, failed steps and attempts to skip pending rows", async () => {
  const f = fixture(10);
  expect(() => f.operator(x.liquidityAuthority)).toThrow("fee payer");
  await expect(f.guard("prefund")).rejects.toThrow("next bootstrap step");
  f.record(10, "submitted");
  await expect(f.guard("prefund")).rejects.toThrow("next bootstrap step");
  f.journal.db.exec("DELETE FROM steps WHERE name='supply-1'");
  expect(() => f.operator()).toThrow("journal sequence");
  const failed = fixture(1);
  failed.record(1, "failed");
  expect(() => failed.operator()).toThrow("journal sequence");
});

test("bootstrap guard blocks resampling after a signed mint or prefund when the original journal evidence is missing", () => {
  const first = fixture(0);
  requireLaunchEvidence(first.journal);
  first.record(0, "prepared");
  const pooled = fixture(11);
  for (const key of ["costs", "feeConfig", "benchmarks"]) {
    expect(() => requireLaunchEvidence(first.journal)).toThrow(
      "original launch evidence",
    );
    first.journal.freeze(key, { recorded: true });
    pooled.journal.freeze(key, { recorded: true });
  }
  requireLaunchEvidence(first.journal);
  requireLaunchEvidence(pooled.journal);
  pooled.record(11, "submitted");
  expect(() => requireLaunchEvidence(pooled.journal)).toThrow(
    "original launch evidence",
  );
  pooled.journal.freeze("launchCapacity", { recorded: true });
  requireLaunchEvidence(pooled.journal);
});

test("bootstrap guard refuses a second allocation and invalid mint state on either side of signing", async () => {
  const f = fixture(1);
  f.state.missing = true;
  await expect(f.guard()).rejects.toThrow("unissued mint");
  f.state.missing = false;
  f.data.writeUInt32LE(0);
  await expect(f.guard()).rejects.toThrow("unissued mint");
  f.data.writeUInt32LE(1);
  f.data.set(new PublicKey(x.planner).toBytes(), 4);
  await expect(f.guard()).rejects.toThrow("unissued mint");
  f.data.set(new PublicKey(x.mintAuthority).toBytes(), 4);
  f.data.writeBigUInt64LE(1n, 36);
  await expect(f.guard()).rejects.toThrow("unissued mint");
  f.data.writeBigUInt64LE(0n, 36);
  f.data.writeUInt32LE(1, 46);
  await expect(f.guard()).rejects.toThrow("freeze authority");
  f.data.writeUInt32LE(0, 46);
  f.state.context = "149";
  await expect(f.guard()).rejects.toThrow("stale launch accounts");
  f.state.context = "151";
  await f.guard();
  f.record(1, "prepared");
  f.state.supply = 1n;
  await expect(f.guard()).rejects.toThrow("unissued mint");
});

test("bootstrap guard permits grant ATA ownership only and detects spent, funded or reused wallets", async () => {
  const f = fixture(11);
  await f.guard();
  f.record(11, "submitted");
  for (const wallet of [x.grantTreasury, x.relayer]) {
    f.state.funded = wallet;
    await expect(f.guard()).rejects.toThrow("unused fee-payer");
  }
  f.state.funded = "";
  for (const entries of [
    [tx(11)],
    [tx(7)],
    [tx(1), tx(1)],
    [{ ...tx(1), slot: "130" }],
  ]) {
    f.history.set(x.grantTreasury, entries);
    await expect(f.guard()).rejects.toThrow("treasury history");
  }
  f.history.set(x.grantTreasury, []);
  f.history.set(x.relayer, [tx(11)]);
  await expect(f.guard()).rejects.toThrow("relayer history");
});

test("bootstrap guard rejects stale, pruned and conflicting payer histories before repeating lookup creation or extension", async () => {
  for (const i of [16, 17, 18]) {
    const f = fixture(i);
    const rows = f.history.get(x.bootstrapAuthority) as ReturnType<typeof tx>[];
    for (const stale of [
      null,
      rows.slice(1),
      [tx(i), ...rows.slice(0, -1)],
      [{ ...rows[0], err: {} }, ...rows.slice(1)],
      [...rows.slice(0, -1), tx(1)],
    ]) {
      f.history.set(x.bootstrapAuthority, stale);
      await expect(f.guard()).rejects.toThrow("history");
    }
  }
});
