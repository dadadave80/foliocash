import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressLookupTableProgram, Keypair } from "@solana/web3.js";
import { buildTransaction, verifySignedTransaction } from "@foliocash/sdk";
import { BootstrapJournal, type OperatorRow } from "../bootstrap/journal";
import {
  archiveExtension,
  extensionName,
  readExtensionArchive,
  requireReplacementSlot,
  verifyExtensionArchive,
} from "../bootstrap/extension-archive";
import { extensionArgs } from "../bootstrap/recover-extension";

const random = () => Keypair.generate().publicKey;
async function preparation() {
  const payer = Keypair.generate();
  const authority = payer.publicKey;
  const [create, lookupTable] = AddressLookupTableProgram.createLookupTable({
    authority,
    payer: authority,
    recentSlot: 90,
  });
  const addresses = Array.from({ length: 16 }, random);
  const append = (addressesInOrder = addresses) =>
    AddressLookupTableProgram.extendLookupTable({
      authority,
      payer: authority,
      lookupTable,
      addresses: addressesInOrder,
    });
  const signed = async (
    ix: typeof create,
    name: string,
    last_height: string,
    slot: string | null,
  ) => {
    const tx = buildTransaction({
      feePayer: authority.toBase58(),
      blockhash: random().toBase58(),
      computeUnitLimit: 1_400_000,
      priorityFeeMicroLamports: 0n,
      instructions: [ix],
    });
    tx.sign([payer]);
    const bytes = tx.serialize();
    return {
      name,
      bytes,
      signature: await verifySignedTransaction(bytes),
      state: slot ? "finalized" : "prepared",
      slot,
      last_height,
      cost: "1323400",
    } satisfies OperatorRow;
  };
  const first = await signed(create, "lookup-create", "140", "92");
  const old = await signed(append(), extensionName, "150", null);
  const active = await signed(append(), extensionName, "320", "192");
  const altered = await signed(
    append([...addresses].reverse()),
    extensionName,
    "320",
    "192",
  );
  const bank = {
    slot: "180",
    height: "170",
    blockhashSlot: "180",
    confirmedSlot: "183",
    accountsSlot: "181",
    statusSlot: "184",
    payerLamports: "6400000",
    tableLamports: "473800",
  };
  const record = {
    ...old,
    name: extensionName,
    table: lookupTable.toBase58(),
    state: "prepared",
    slot: null,
    bytes: Buffer.from(old.bytes).toString("base64"),
    configured: bank,
    publicDevnet: { ...bank, accountsSlot: "184" },
    replacement: active.signature,
    replacementHeight: active.last_height,
    replacementContextSlot: "190",
  } as const;
  const requests: string[] = [];
  const rpc = {
    request: async (method: string, args: readonly unknown[] = []) => {
      requests.push(method);
      if (method === "getSignatureStatuses") {
        expect(args).toEqual([
          [old.signature],
          { searchTransactionHistory: true },
        ]);
        return { context: { slot: "200" }, value: [null] };
      }
      if (method === "getTransaction") {
        expect(args[0]).toBe(old.signature);
        return null;
      }
      throw Error("Unapproved method");
    },
  };
  return { rpc, requests, first, old, active, altered, record };
}
test("recovery requires exactly an expired signature, reviewed input and positive cap", async () => {
  const { old } = await preparation();
  const args = [
    "--expired",
    old.signature,
    "--input-sha256",
    "a".repeat(64),
    "--max-lamports",
    "1213492350",
  ];
  expect(extensionArgs(["--", ...args])).toEqual({
    expired: old.signature,
    hash: "a".repeat(64),
    max: 1213492350n,
  });
  for (const invalid of [
    args.slice(2),
    [...args, "--apply"],
    ["--resume", ...args.slice(1)],
    args.map((v) => (v === old.signature ? "x" : v)),
    [...args.slice(0, -1), "0"],
  ])
    expect(() => extensionArgs(invalid)).toThrow();
});
test("a retired signature binds to the original ordered table addresses and only one fresh message", async () => {
  const { rpc, requests, first, old, active, altered, record } =
    await preparation();
  expect(await verifyExtensionArchive(rpc, record, [first, active])).toEqual({
    name: extensionName,
    signature: old.signature,
    replacement: active.signature,
  });
  expect(requests).toEqual(["getSignatureStatuses", "getTransaction"]);
  await expect(
    verifyExtensionArchive(rpc, { ...record, replacement: altered.signature }, [
      first,
      altered,
    ]),
  ).rejects.toThrow();
  await expect(
    verifyExtensionArchive(rpc, { ...record, table: random().toBase58() }, [
      first,
      active,
    ]),
  ).rejects.toThrow("table");
  await expect(
    verifyExtensionArchive(rpc, record, [
      first,
      { ...active, cost: "1323399" },
    ]),
  ).rejects.toThrow("Unbound");
  await expect(
    verifyExtensionArchive(
      rpc,
      { ...record, configured: { ...record.configured, height: "150" } },
      [first, active],
    ),
  ).rejects.toThrow("expiry");
  await expect(
    verifyExtensionArchive(
      rpc,
      {
        ...record,
        publicDevnet: { ...record.publicDevnet, payerLamports: "6399999" },
      },
      [first, active],
    ),
  ).rejects.toThrow("Unbound");
  expect(requests.length).toBe(2);
});
test("neither stale absence nor a contradictory receipt can retire a prepared signature", async () => {
  const { first, active, record } = await preparation();
  for (const [slot, status, landed] of [
    ["183", null, null],
    ["201", {}, null],
    ["201", null, {}],
  ]) {
    await expect(
      verifyExtensionArchive(
        {
          request: async (method) =>
            method === "getSignatureStatuses"
              ? { context: { slot }, value: [status] }
              : landed,
        },
        record,
        [first, active],
      ),
    ).rejects.toThrow();
  }
  for (const slot of ["184", "189"])
    expect(() => requireReplacementSlot(record, slot)).toThrow("predates");
  expect(() => requireReplacementSlot(record, "190")).not.toThrow();
});
test("the original bytes and digest survive reopening, reject duplicates and catch partial corruption", async () => {
  const { record } = await preparation();
  const dir = mkdtempSync(join(tmpdir(), "folio-extension-archive-"));
  const path = join(dir, "fixture.sqlite");
  const open = () =>
    new BootstrapJournal(path, { only: "fixture" }, 2_000_000n);
  let j = open();
  try {
    expect(() =>
      j.db
        .transaction(() => {
          archiveExtension(j, record);
          throw Error("interrupt");
        })
        .immediate(),
    ).toThrow("interrupt");
    expect(readExtensionArchive(j)).toBeUndefined();
    j.db.transaction(() => archiveExtension(j, record)).immediate();
    j.close();
    j = open();
    expect(readExtensionArchive(j)).toEqual(record);
    expect(() => archiveExtension(j, record)).toThrow();
    j.db
      .query("UPDATE meta SET value=? WHERE key=?")
      .run(JSON.stringify({ ...record, cost: "1" }), "expired-first-extension");
    expect(() => readExtensionArchive(j)).toThrow("Damaged");
  } finally {
    j.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
