/** Finalized upload evidence. No operator signer, send, simulation or new fee quote. */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  PositiveU64Schema as positive,
  U64Schema as u64,
} from "@foliocash/contracts";
import {
  decodeTransaction,
  verifySignedTransaction,
  type DevnetRpc,
} from "@foliocash/sdk";
import { BootstrapJournal, type OperatorRow } from "./journal";
import {
  barrier,
  readWriteArchives,
  verifyWriteArchives,
} from "./upload-recovery";
import {
  programDataAddress,
  uploadMessage,
  uploadSteps,
  type UploadStep,
  type UploadRent,
  type UploadRoles,
} from "./loader";

const schedule = z.strictObject({
  amounts: z.strictObject({ program: positive, buffer: positive }),
  accountRent: positive,
  fees: z.array(positive).min(3),
});
export type UploadSchedule = z.infer<typeof schedule>;
export function checkSchedule(
  journal: BootstrapJournal,
  expected: UploadSchedule,
  initial: boolean,
) {
  const actual = schedule.parse(
    initial ? journal.freeze("schedule", expected) : journal.value("schedule"),
  );
  if (!isDeepStrictEqual(actual, expected))
    throw Error("Upload fee or rent schedule changed");
}

const history = z.object({
  slot: positive,
  transaction: z.tuple([z.string(), z.literal("base64")]),
  meta: z.object({
    err: z.union([
      z.null(),
      z.string().min(1),
      z.record(z.string(), z.unknown()),
    ]),
    fee: positive,
    preBalances: z.array(u64),
    postBalances: z.array(u64),
  }),
});

type NativeEffects = {
  err: unknown;
  fee: string;
  preBalances: string[];
  postBalances: string[];
};

function checkEffects(
  keys: string[],
  meta: NativeEffects,
  expected: Map<string, [string, string]>,
  debit: bigint,
) {
  const { preBalances: pre, postBalances: post } = meta;
  if (
    keys.length !== pre.length ||
    keys.length !== post.length ||
    BigInt(u64.parse(pre[0])) - BigInt(u64.parse(post[0])) !== debit
  )
    throw Error("Unexpected upload payer debit");
  for (const [i, key] of keys.entries()) {
    if (!i) continue;
    const change = expected.get(key);
    if (
      change
        ? pre[i] !== change[0] || post[i] !== change[1]
        : pre[i] !== post[i]
    )
      throw Error("Unexpected upload balance effect");
    expected.delete(key);
  }
  if (expected.size) throw Error("Missing deployment account");
}

/** Reconstruct the exact initial activation and its balance effects, including
 * the buffer funds reclaimed by the loader. An upgrade cannot match. */
export async function verifyDeploymentReceipt(
  roles: UploadRoles,
  elf: Uint8Array,
  bytes: Uint8Array,
  meta: NativeEffects,
) {
  const msg = decodeTransaction(bytes).message;
  const keys = msg.staticAccountKeys.map((k) => k.toBase58());
  const data = programDataAddress(roles.program).toBase58();
  const rent: UploadRent = {
    program: positive.parse(meta.postBalances[keys.indexOf(roles.program)]),
    buffer: positive.parse(meta.preBalances[keys.indexOf(roles.buffer)]),
  };
  const dataRent = positive.parse(meta.postBalances[keys.indexOf(data)]);
  if (meta.err !== null) throw Error("Unsuccessful deployment");
  const step = uploadSteps(roles, elf, rent).at(-1)!;
  const expected = uploadMessage(step, roles, msg.recentBlockhash);
  await verifySignedTransaction(bytes, expected.message.serialize());
  const accountRent = BigInt(rent.program) + BigInt(dataRent);
  const debit =
    BigInt(positive.parse(meta.fee)) + accountRent - BigInt(rent.buffer);
  if (debit <= 0n) throw Error("Invalid deployment debit");
  checkEffects(
    keys,
    meta,
    new Map([
      [roles.program, ["0", rent.program]],
      [roles.buffer, [rent.buffer, "0"]],
      [data, ["0", dataRent]],
    ]),
    debit,
  );
  return { ...rent, accountRent: String(accountRent), debit: String(debit) };
}

/** Apply the same fee and native effect checks before the next signature
 * and in a later, completely independent review of the private journal. */
export function uploadVerifier(
  roles: UploadRoles,
  elf: Uint8Array,
  steps: UploadStep[],
  terms: UploadSchedule,
) {
  return async (
    i: number,
    row: Readonly<OperatorRow>,
    previousSlot: bigint,
    previousBalance?: string,
  ) => {
    if (steps[i]?.name !== row.name)
      throw Error("Unexpected deployment instruction");
    const step = steps[i];
    const tx = decodeTransaction(row.bytes);
    const expected = uploadMessage(step, roles, tx.message.recentBlockhash);
    if (
      (await verifySignedTransaction(
        row.bytes,
        expected.message.serialize(),
      )) !== row.signature
    )
      throw Error("Unrecognized signed upload");
    const fee = BigInt(terms.fees[i]);
    const rent = BigInt(terms.amounts.buffer);
    const debit =
      fee +
      (step.name === "initialize"
        ? rent
        : step.name === "deploy"
          ? BigInt(terms.accountRent) - rent
          : 0n);
    if (String(debit) !== row.cost)
      throw Error("Unexpected upload reservation");
    return async (raw: unknown) => {
      const { slot, transaction, meta } = history.parse(raw);
      if (
        transaction[0] !== Buffer.from(row.bytes).toString("base64") ||
        (row.slot !== null && row.slot !== slot) ||
        BigInt(slot) <= previousSlot ||
        (previousBalance !== undefined &&
          meta.preBalances[0] !== previousBalance) ||
        meta.fee !== terms.fees[i] ||
        (row.slot !== null &&
          (meta.err === null) !== (row.state === "finalized"))
      )
        throw Error("Conflicting deployment history");

      const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
      if (meta.err !== null) {
        checkEffects(keys, meta, new Map(), fee);
        return {
          slot,
          failed: true,
          debit: fee,
          payerAfter: meta.postBalances[0],
        };
      }
      if (step.name === "deploy") {
        const result = await verifyDeploymentReceipt(
          roles,
          elf,
          row.bytes,
          meta,
        );
        if (
          result.program !== terms.amounts.program ||
          result.buffer !== terms.amounts.buffer ||
          result.accountRent !== terms.accountRent ||
          result.debit !== row.cost
        )
          throw Error("Deployment rent mismatch");
      } else {
        checkEffects(
          keys,
          meta,
          new Map([
            [
              roles.buffer,
              [
                step.name === "initialize" ? "0" : terms.amounts.buffer,
                terms.amounts.buffer,
              ],
            ],
          ]),
          debit,
        );
      }
      return { slot, failed: false, debit, payerAfter: meta.postBalances[0] };
    };
  };
}

/** Read a consistent snapshot before the first network request. Preserve the
 * journal exactly, including rows whose RPC responses were lost. */
export async function auditUpload(
  rpc: DevnetRpc,
  path: string,
  identity: unknown,
  max: bigint,
  roles: UploadRoles,
  elf: Uint8Array,
) {
  const journal = new BootstrapJournal(path, identity, max, "audit");
  const read = journal.db.transaction(() => {
    const terms = schedule.parse(journal.value("schedule"));
    const steps = uploadSteps(roles, elf, terms.amounts);
    const gross =
      BigInt(terms.accountRent) +
      BigInt(terms.amounts.buffer) +
      terms.fees.reduce((s, v) => s + BigInt(v), 0n);
    if (terms.fees.length !== steps.length || gross > max)
      throw Error("Invalid upload schedule");
    journal.checkSequence(
      steps.map((s) => s.name),
      true,
    );
    const rows = journal.summary().map((r) => journal.get(r.name)!);
    if (!rows.length) throw Error("No signed deployment steps");
    return { rows, terms, steps, archives: readWriteArchives(journal) };
  });
  const { rows, terms, steps, archives } = (() => {
    try {
      return read.deferred();
    } finally {
      journal.close();
    }
  })();
  await rpc.assertDevnet();
  await verifyWriteArchives(rpc, archives, rows, roles, steps);
  let previousBalance: string | undefined;
  let total = 0n,
    previousSlot = 0n;
  const verified: {
    name: string;
    slot: string;
    signature: string;
    debitLamports: string;
  }[] = [];
  const summary = () => ({
    verified,
    expiredWrites: archives.map(({ name, signature, replacement }) => ({
      name,
      signature,
      replacement,
    })),
    expectedSteps: steps.length,
    observedDebitLamports: String(total),
  });
  const verify = uploadVerifier(roles, elf, steps, terms);
  for (const [i, row] of rows.entries()) {
    if (
      archives.some(
        (a) =>
          a.name === row.name && a.configured.payerLamports !== previousBalance,
      )
    )
      throw Error("Unexpected archived payer balance");
    for (const a of archives)
      if (a.name === row.name && BigInt(barrier(a)) > previousSlot)
        previousSlot = BigInt(barrier(a));
    const check = await verify(i, row, previousSlot, previousBalance);
    const raw = await rpc.request("getTransaction", [
      row.signature,
      {
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      },
    ]);
    if (raw === null && row.slot === null)
      return {
        ...summary(),
        status: "unknown" as const,
        unresolved: row.signature,
        lastValidBlockHeight: row.last_height,
        step: row.name,
      };
    const { slot, failed, debit, payerAfter } = await check(raw);
    previousBalance = payerAfter;
    previousSlot = BigInt(slot);
    if (failed) {
      total += debit;
      return {
        ...summary(),
        status: "failed" as const,
        step: row.name,
        signature: row.signature,
        slot,
      };
    }
    total += debit;
    verified.push({
      name: row.name,
      signature: row.signature,
      slot,
      debitLamports: row.cost,
    });
  }
  return verified.length === steps.length
    ? {
        ...summary(),
        status: "finalized" as const,
        activation: verified.at(-1)!,
      }
    : {
        ...summary(),
        status: "partial" as const,
        nextStep: steps[verified.length].name,
      };
}
