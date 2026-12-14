import { expect, test } from "bun:test";
import { CREATE_COMPUTE_LIMIT } from "@foliocash/contracts";
import { measureCapacity } from "../../../tools/measure-capacity";
import expected from "../../../artifacts/transaction-capacity.json";
import {
  registry,
  mandate,
  create,
  execute,
  lookup,
  lookupFixture,
  blockhash,
  planner,
  payer,
  owner,
  key,
} from "./fixtures";
import {
  sdk,
  buildTransaction,
  verifySignedTransaction,
  verifyLookupTableAccount,
  transactionSize,
} from "../src";

test("signed matrix reproduces every byte and resolved role, including setup, init, one/two/three legs", async () => {
  const result = await measureCapacity();
  expect<unknown>(result).toEqual(expected);
  expect(result.rows.length).toBe(34);
  expect(result.rejectedBeforeSigning).toEqual(
    [1, 3].map((ammConfigs) => ({
      action: "initialize",
      version: "v0",
      ammConfigs,
      requiredBytes: ammConfigs === 1 ? 1735 : 1799,
      error: "CAPACITY_EXCEEDED",
    })),
  );
  for (const row of result.rows) {
    expect(row.fits).toBe(
      row.version === "v0+lookup" ||
        !["initialize", "execute-3"].includes(row.action),
    );
    expect(row.signatures).toBe(row.action.startsWith("execute-") ? 2 : 1);
    expect(row.lookupKeys > 0).toBe(row.version === "v0+lookup");
    if (row.action.startsWith("create-")) {
      expect(row.computeUnitLimit).toBe(CREATE_COMPUTE_LIMIT);
      if (row.version === "v0")
        expect(row.bytes).toBe(
          row.action === "create-owner-recipient" ? 901 : 933,
        );
    }
  }
  const complete = result.rows.filter(
    (r) => r.action === "execute-3" && r.ammConfigs === 1,
  );
  expect(complete.map((r) => [r.version, r.bytes, r.fits])).toEqual([
    ["legacy", 1249, false],
    ["v0", 1251, false],
    ["v0+lookup", 634, true],
  ]);
});
test("complete is never silently split and signatures cover the whole transaction", async () => {
  const r = registry();
  const options = {
    feePayer: payer.publicKey.toBase58(),
    blockhash,
    instructions: [sdk.buildExecuteBatchInstruction(r, mandate(r), execute())],
    computeUnitLimit: 1_400_000,
    priorityFeeMicroLamports: 0n,
  };
  expect(() => buildTransaction(options)).toThrow("1249");
  expect(() => buildTransaction({ ...options, version: 0 })).toThrow("1251");
  const tx = buildTransaction({ ...options, lookupTable: lookup(r) });
  const message = tx.message.serialize();
  tx.sign([planner]);
  await expect(verifySignedTransaction(tx.serialize())).rejects.toThrow();
  tx.sign([payer]);
  expect(transactionSize(tx.message)).toBe(tx.serialize().length);
  expect(
    (await verifySignedTransaction(tx.serialize(), message)).length,
  ).toBeGreaterThan(80);
  const altered = tx.serialize();
  altered[128] ^= 1;
  await expect(verifySignedTransaction(altered)).rejects.toThrow();
  await expect(
    verifySignedTransaction(tx.serialize(), new Uint8Array()),
  ).rejects.toThrow();
  await expect(
    verifySignedTransaction(Uint8Array.of(...tx.serialize(), 0)),
  ).rejects.toThrow();
  const creation = buildTransaction({
    feePayer: create.owner,
    blockhash,
    instructions: [sdk.buildCreateAndFundInstruction(r, create)],
  });
  expect(creation.signatures.length).toBe(1);
  creation.sign([owner]);
  await verifySignedTransaction(creation.serialize());
});
test("lookup tables reject wrong owner, unusable slots, wrong contents and deactivation", () => {
  const r = registry(),
    a = lookupFixture(r);
  expect(() =>
    verifyLookupTableAccount({ ...a, owner: key("evil") }, a.address),
  ).toThrow();
  expect(() => verifyLookupTableAccount(a, key("wrong"))).toThrow();
  expect(() =>
    verifyLookupTableAccount({ ...a, contextSlot: "30" }, a.address),
  ).toThrow();
  expect(() =>
    verifyLookupTableAccount(a, a.address, [key("missing")]),
  ).toThrow();
  a.data[4] = 0;
  expect(() => verifyLookupTableAccount(a, a.address)).toThrow();
});
