import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH } from "@foliocash/contracts";
import { buildTransaction, verifySignedTransaction } from "@foliocash/sdk";
import { createMint } from "../bootstrap/mints";
import { identities, InputSchema, launchInputSha256 } from "../bootstrap/input";
import { BootstrapJournal } from "../bootstrap/journal";
import { auditBootstrapHistory, auditOptions } from "../bootstrap/history";
import sample from "../../artifacts/public-devnet-probe.json";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const random = () => Keypair.generate().publicKey.toBase58();
async function fixture(wrongMint = false) {
  const dir = mkdtempSync(join(tmpdir(), "folio-market-history-"));
  dirs.push(dir);
  const path = join(dir, "market.sqlite");
  const payer = Keypair.generate(),
    issuer = Keypair.generate();
  const x = InputSchema.parse({
    genesisHash: DEVNET_GENESIS_HASH,
    programAddress: random(),
    programSha256: "c".repeat(64),
    upgradeAuthority: random(),
    bootstrapAuthority: payer.publicKey.toBase58(),
    mintAuthority: issuer.publicKey.toBase58(),
    liquidityAuthority: random(),
    testReserveOwner: random(),
    planner: random(),
    grantTreasury: random(),
    relayer: random(),
    claimLimit: "50",
    testReservePerSource: "5000000000",
    relayerBudgetLamports: "5000000",
    maxAttemptFeeLamports: "10000",
    ammConfigIndex: 0,
  });
  const hash = launchInputSha256(x),
    max = 14_000_000n;
  const { assets } = await identities(x);
  const tx = buildTransaction({
    feePayer: x.bootstrapAuthority,
    blockhash: random(),
    computeUnitLimit: 1_400_000,
    priorityFeeMicroLamports: 0n,
    instructions: createMint(
      payer.publicKey,
      issuer.publicKey,
      assets[wrongMint ? 1 : 0],
      sample.costs.mint,
    ),
  });
  tx.sign([payer, issuer]);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes);
  const journal = new BootstrapJournal(path, x, max);
  try {
    journal.freeze("costs", sample.costs);
    journal.freeze("feeConfig", sample.feeConfig);
    journal.freeze("benchmarks", { isolated: true });
    journal.record({
      name: "mint-0",
      signature,
      bytes,
      last_height: "120",
      cost: "12443375",
    });
    journal.db
      .query("UPDATE steps SET state='submitted' WHERE name='mint-0'")
      .run();
  } finally {
    journal.close();
  }
  const before: string[] = tx.message.staticAccountKeys.map((_, i) =>
    i === 0 ? "20000000" : "0",
  );
  const after = before.slice();
  after[0] = "7556625";
  const minted = assets[wrongMint ? 1 : 0];
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  after[keys.indexOf(minted.mint.toBase58())] = sample.costs.mint;
  after[keys.indexOf(minted.metadata.toBase58())] = String(
    BigInt(sample.costs.metadataRent) + 10000000n,
  );
  const landed = {
    transaction: [Buffer.from(bytes).toString("base64"), "base64"],
    slot: "101",
    meta: {
      err: null as unknown,
      fee: "10000",
      preBalances: before,
      postBalances: after,
    },
  };
  const tip = {
    signature,
    slot: "101",
    err: null as unknown,
    confirmationStatus: "finalized",
  };
  const calls: string[] = [];
  const response: { value: unknown; onRead?: () => void } = { value: landed };
  const reader = {
    assertDevnet: async () => {
      calls.push("genesis");
    },
    getAccount: async () => {
      throw Error("Unexpected account lookup");
    },
    request: async (method: string, params: readonly unknown[] = []) => {
      calls.push(method);
      if (method === "getTransaction") {
        expect(params[0]).toBe(signature);
        expect(params[1]).toMatchObject({
          commitment: "finalized",
          encoding: "base64",
        });
        return response.value;
      }
      if (method === "getSignaturesForAddress") {
        expect(params[0]).toBe(x.bootstrapAuthority);
        expect(params[1]).toMatchObject({
          commitment: "finalized",
          minContextSlot: 101n,
          limit: 1,
        });
        response.onRead?.();
        return [tip];
      }
      throw Error("Unexpected RPC call");
    },
  };
  const audit = (inputHash = hash, limit = max) =>
    auditBootstrapHistory(reader, path, x, inputHash, limit);
  const reopen = () => new BootstrapJournal(path, x, max, "audit");
  const revise = () => {
    const j = new BootstrapJournal(path, x, max, "resume");
    try {
      j.db.exec(
        "UPDATE steps SET state='finalized',slot='101' WHERE name='mint-0'",
      );
    } finally {
      j.close();
    }
  };
  return {
    hash,
    max,
    tip,
    landed,
    calls,
    response,
    audit,
    reopen,
    signature,
    revise,
  };
}
test("the history command has no signing or replacement flag and requires the original limit", () => {
  const args = ["--input-sha256", "1".repeat(64), "--max-lamports", "120"];
  expect(auditOptions(["--", ...args])).toEqual({ hash: args[1], max: 120n });
  for (const argv of [
    ["--apply", ...args],
    [...args, "--resume"],
    args.slice(0, 2),
    [...args.slice(0, 3), "0"],
    [...args.slice(0, 3), "0120"],
  ])
    expect(() => auditOptions(argv)).toThrow();
});
test("a missing receipt stays unknown and the original row stays submitted even after finality is observed", async () => {
  const f = await fixture();
  f.response.value = null;
  const unknown = await f.audit();
  expect(unknown).toMatchObject({
    status: "unknown",
    step: "mint-0",
    unresolved: f.signature,
    recordedLastValidBlockHeight: "120",
    checkedThroughSlot: null,
    reservedLamports: "12443375",
    observedDebitLamports: "0",
    verified: [],
  });
  f.response.value = f.landed;
  const found = await f.audit();
  expect(found).toMatchObject({
    status: "partial",
    nextStep: "supply-0",
    expectedSteps: 21,
    checkedThroughSlot: "101",
    observedDebitLamports: "12443375",
    observedFeesLamports: "10000",
  });
  expect(found.verified[0].signature).toBe(f.signature);
  expect(JSON.stringify(found)).not.toContain(f.landed.transaction[0]);
  const j = f.reopen();
  try {
    expect(j.summary()).toMatchObject([
      { signature: f.signature, state: "submitted", slot: null },
    ]);
  } finally {
    j.close();
  }
});
test("a failure charges only the actual fee and cannot advance the prefix", async () => {
  const f = await fixture();
  f.landed.meta.err = { InstructionError: [3, { Custom: 1 }] };
  f.tip.err = f.landed.meta.err;
  f.landed.meta.postBalances = f.landed.meta.preBalances.slice();
  f.landed.meta.postBalances[0] = "19990000";
  expect(await f.audit()).toMatchObject({
    status: "failed",
    step: "mint-0",
    slot: "101",
    observedDebitLamports: "10000",
    verified: [],
  });
  f.landed.meta.postBalances[2] = "1";
  await expect(f.audit()).rejects.toThrow("beyond its fee");
});
test("conflicting finalized bytes, fees, signer debits or newer payer history block the audit", async () => {
  const f = await fixture();
  const original = f.landed.transaction[0];
  f.landed.transaction[0] = Buffer.from("wrong").toString("base64");
  await expect(f.audit()).rejects.toThrow("Conflicting");
  f.landed.transaction[0] = original;
  f.landed.meta.fee = "9999";
  await expect(f.audit()).rejects.toThrow("Conflicting");
  f.landed.meta.fee = "10000";
  f.landed.meta.postBalances[0] = "7556624";
  await expect(f.audit()).rejects.toThrow("Conflicting");
  f.landed.meta.postBalances[0] = "7556625";
  f.tip.slot = "102";
  await expect(f.audit()).rejects.toThrow("payer history");
  f.tip.slot = "101";
  f.tip.confirmationStatus = "confirmed";
  await expect(f.audit()).rejects.toThrow();
  f.tip.confirmationStatus = "finalized";
  f.tip.err = "AccountInUse";
  await expect(f.audit()).rejects.toThrow("payer history");
});
test("a fee-only success, missing native credit or concurrent journal revision cannot pass", async () => {
  const f = await fixture();
  const { meta } = f.landed;
  const original = meta.postBalances.slice();
  meta.postBalances = meta.preBalances.slice();
  meta.postBalances[0] = "19990000";
  await expect(f.audit()).rejects.toThrow("native effects");
  meta.postBalances = original.slice();
  meta.postBalances[2] = "0";
  await expect(f.audit()).rejects.toThrow("native effects");
  meta.postBalances = original;
  f.response.onRead = f.revise;
  await expect(f.audit()).rejects.toThrow("journal changed");
});
test("the correct signatures on another mint are insufficient and changed approval terms fail before RPC", async () => {
  const f = await fixture(true);
  await expect(f.audit("d".repeat(64))).rejects.toThrow("funding intent");
  await expect(f.audit(f.hash, f.max + 1n)).rejects.toThrow(
    "identity or debit",
  );
  expect(f.calls).toEqual([]);
  await expect(f.audit()).rejects.toThrow();
  expect(f.calls).toEqual(["genesis"]);
});
