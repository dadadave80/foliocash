/** A submitted Loader V3 write can be replaced only after explicit review.
 * No other instruction, ordinary resume, timeout or single RPC can opt in. */
import { base58 } from "@scure/base";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  PositiveU64Schema as positive,
  SignatureSchema as signature,
} from "@foliocash/contracts";
import {
  decodeTransaction,
  DevnetRpc,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { nativeBalance } from "../../apps/worker/src/chain";
import type { BootstrapJournal, Operator, OperatorRow } from "./journal";
import {
  uploadMessage,
  verifyBuffer,
  programDataAddress,
  type UploadRoles,
  type UploadStep,
  type UploadRent,
} from "./loader";

const publicHost = "api.devnet.solana.com";
export function recoveryWitness(primaryUrl: string) {
  if (new URL(primaryUrl).hostname.replace(/\.$/, "") === publicHost)
    throw Error("Recovery needs a separate devnet reader");
  return new DevnetRpc("https://" + publicHost);
}
const maxReplacements = 3;
const keyPrefix = "expired-write:";
const observation = z.strictObject({
  height: positive,
  slot: positive,
  blockhashSlot: positive,
  confirmedSlot: positive,
  statusSlot: positive,
  accountsSlot: positive,
  payerLamports: positive,
});
const archive = z.strictObject({
  name: z.string().regex(/^write-[0-9]+$/),
  state: z.literal("submitted"),
  slot: z.null(),
  last_height: positive,
  cost: positive,
  signature,
  bytes: z.base64().max(1644),
  configured: observation,
  publicDevnet: observation,
  replacement: signature,
  replacementHeight: positive,
});
export type WriteArchive = z.infer<typeof archive>;

const archiveHead = (records: WriteArchive[]) =>
  createHash("sha256").update(JSON.stringify(records)).digest("hex");
export function readWriteArchives(journal: BootstrapJournal): WriteArchive[] {
  const keys = journal.db
    .query<
      { key: string },
      []
    >("SELECT key FROM meta WHERE key LIKE 'expired-write:%' ORDER BY key")
    .all();
  if (keys.length > maxReplacements) throw Error("Too many write archives");
  const records = keys.map(({ key }, i) => {
    if (key !== keyPrefix + (i + 1)) throw Error("Missing write archive");
    return archive.parse(journal.value(key));
  });
  const head = journal.value("writeArchiveHead");
  if ((records.length || head !== undefined) && head !== archiveHead(records))
    throw Error("Write archive digest mismatch");
  return records;
}

function requireRecovery(
  condition: boolean,
  detail: string,
): asserts condition {
  if (!condition) throw Error("Write recovery blocked: " + detail);
}

export function barrier(record: WriteArchive) {
  return String(
    [record.configured, record.publicDevnet].reduce(
      (s, o) => (BigInt(o.accountsSlot) > s ? BigInt(o.accountsSlot) : s),
      0n,
    ),
  );
}

async function checkSignedWrite(
  roles: UploadRoles,
  step: UploadStep,
  bytes: Uint8Array,
  expected: string,
) {
  const message = decodeTransaction(bytes).message;
  requireRecovery(
    !step.extra &&
      step.name.startsWith("write-") &&
      (await verifySignedTransaction(
        bytes,
        uploadMessage(step, roles, message.recentBlockhash).message.serialize(),
      )) === expected,
    "not the original signed write",
  );
  return message.recentBlockhash;
}

export async function verifyWriteArchives(
  rpc: DevnetRpc,
  records: WriteArchive[],
  rows: OperatorRow[],
  roles: UploadRoles,
  steps: UploadStep[],
) {
  const seen = new Set(rows.map((r) => r.signature));
  let lastIndex = 0;
  for (const [n, a] of records.entries()) {
    const i = rows.findIndex((r) => r.name === a.name);
    const next = records[n + 1]?.name === a.name ? records[n + 1] : rows[i];
    requireRecovery(
      i > 0 &&
        i >= lastIndex &&
        steps[i]?.name === a.name &&
        rows[i - 1].state === "finalized" &&
        !seen.has(a.signature) &&
        a.replacement === next.signature &&
        a.replacementHeight === next.last_height &&
        BigInt(a.replacementHeight) > BigInt(a.last_height) &&
        a.cost === next.cost &&
        a.configured.payerLamports === a.publicDevnet.payerLamports,
      "broken replacement chain",
    );
    lastIndex = i;
    seen.add(a.signature);
    for (const o of [a.configured, a.publicDevnet])
      requireRecovery(
        BigInt(o.height) > BigInt(a.last_height) &&
          BigInt(a.replacementHeight) > BigInt(o.height) &&
          BigInt(a.last_height) >= BigInt(rows[i - 1].last_height) &&
          BigInt(o.slot) > BigInt(rows[i - 1].slot!) &&
          (n === 0 || BigInt(o.slot) >= BigInt(barrier(records[n - 1]))) &&
          BigInt(o.blockhashSlot) >= BigInt(o.slot) &&
          BigInt(o.confirmedSlot) >= BigInt(o.slot) &&
          BigInt(o.statusSlot) >= BigInt(o.slot) &&
          BigInt(o.accountsSlot) >= BigInt(o.slot) &&
          (!rows[i].slot || BigInt(rows[i].slot!) > BigInt(o.accountsSlot)),
        "invalid archived finality observations",
      );
    await checkSignedWrite(
      roles,
      steps[i],
      Buffer.from(a.bytes, "base64"),
      a.signature,
    );
    await absent(rpc, a.signature, barrier(a));
  }
}

// Read expiry first. Never treat an RPC error, a lagging bank, or a missing
// receipt alone as evidence that a previously signed message cannot land.
async function absent(rpc: DevnetRpc, sig: string, min: string) {
  const state = z
    .object({
      context: z.object({ slot: positive }),
      value: z.tuple([z.null()]),
    })
    .parse(
      await rpc.request("getSignatureStatuses", [
        [sig],
        { searchTransactionHistory: true },
      ]),
    );
  requireRecovery(
    BigInt(state.context.slot) >= BigInt(min) &&
      (await rpc.request("getTransaction", [
        sig,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ])) === null,
    "signature history is stale or nonempty",
  );
  return state.context.slot;
}

type RecoveryInput = {
  registryAddress: string;
  roles: UploadRoles;
  steps: UploadStep[];
  rent: UploadRent;
  elf: Uint8Array;
  previousBalance: string;
  expectedSignature: string;
  operator: Operator;
  witness: DevnetRpc;
  guard: (debit: bigint, message: Uint8Array, minSlot: string) => Promise<void>;
};

async function observe(
  rpc: DevnetRpc,
  input: RecoveryInput,
  rows: OperatorRow[],
  blockhash: string,
) {
  const { roles, registryAddress, elf, steps, rent, previousBalance } = input;
  const pending = rows.at(-1)!;
  await rpc.assertDevnet();
  const { blockHeight: height, absoluteSlot: slot } = z
    .object({
      blockHeight: positive,
      absoluteSlot: positive,
    })
    .parse(await rpc.request("getEpochInfo", [{ commitment: "finalized" }]));
  requireRecovery(
    BigInt(height) > BigInt(pending.last_height) &&
      BigInt(slot) > BigInt(rows.at(-2)!.slot!),
    "write is not past finalized expiry",
  );
  const config = { commitment: "finalized", minContextSlot: BigInt(slot) };
  const valid = z
    .object({
      context: z.object({ slot: positive }),
      value: z.literal(false),
    })
    .parse(await rpc.request("isBlockhashValid", [blockhash, config]));
  requireRecovery(
    BigInt(valid.context.slot) >= BigInt(slot),
    "stale blockhash check",
  );
  const {
    context: { slot: confirmedSlot },
  } = z
    .object({
      context: z.object({ slot: positive }),
      value: z.literal(false),
    })
    .parse(
      await rpc.request("isBlockhashValid", [
        blockhash,
        { ...config, commitment: "confirmed" },
      ]),
    );
  requireRecovery(
    BigInt(confirmedSlot) >= BigInt(slot),
    "stale confirmed blockhash check",
  );
  const statusSlot = await absent(rpc, pending.signature, slot);
  const { accounts, contextSlot: accountsSlot } = await rpc.getMultipleAccounts(
    [
      roles.buffer,
      roles.authority,
      roles.program,
      programDataAddress(roles.program).toBase58(),
      registryAddress,
    ],
    { commitment: "finalized", minContextSlot: slot },
  );
  const payerLamports = nativeBalance(accounts[1], roles.authority);
  requireRecovery(
    BigInt(accountsSlot) >= BigInt(slot) &&
      accounts.length === 5 &&
      accounts.slice(2).every((a) => a === null) &&
      payerLamports === previousBalance,
    "unexpected account state or payer debit",
  );
  const step = steps[rows.length - 1];
  verifyBuffer(accounts[0], roles, rent, elf, step.prefix);
  // A zero-only write would not be distinguishable by buffer reads.
  requireRecovery(
    elf.subarray(step.prefix, steps[rows.length].prefix).some((b) => b !== 0),
    "ambiguous all-zero payload",
  );
  const prefix = rows.slice(0, -1).reverse();
  for (const address of [roles.buffer, roles.authority]) {
    const history = z
      .array(
        z.object({
          signature,
          slot: positive,
          err: z.null(),
          confirmationStatus: z.literal("finalized"),
        }),
      )
      .parse(
        await rpc.request("getSignaturesForAddress", [
          address,
          {
            ...config,
            minContextSlot: BigInt(accountsSlot),
            limit: rows.length,
          },
        ]),
      );
    requireRecovery(
      history.length >= prefix.length &&
        history.length <= rows.length &&
        (address !== roles.buffer || history.length === prefix.length) &&
        !history.some((v) => v.signature === pending.signature) &&
        prefix.every(
          (r, i) =>
            r.signature === history[i].signature && r.slot === history[i].slot,
        ),
      "unexpected payer or buffer history",
    );
  }
  return observation.parse({
    height,
    slot,
    blockhashSlot: valid.context.slot,
    confirmedSlot,
    statusSlot,
    accountsSlot,
    payerLamports,
  });
}

export function recoverySnapshot(journal: BootstrapJournal) {
  return {
    rows: journal.summary().map((r) => journal.get(r.name)!),
    archives: readWriteArchives(journal),
    identity: journal.value("identity"),
    schedule: journal.value("schedule"),
  };
}

/** Only called after every earlier finalized receipt has been authenticated.
 * The synchronous SQLite write lock covers the signature and both records. */
export async function recoverExpiredWrite(
  input: RecoveryInput,
  snapshot: ReturnType<typeof recoverySnapshot>,
) {
  const {
    operator: op,
    roles,
    steps,
    witness,
    expectedSignature,
    guard,
  } = input;
  const { journal, rpc } = op;
  const { rows, archives } = snapshot;
  journal.checkSequence(steps.map((s) => s.name));
  const old = rows.at(-1),
    step = steps[rows.length - 1];
  requireRecovery(
    !!old &&
      rows.length >= 2 &&
      old.state === "submitted" &&
      old.slot === null &&
      old.signature === expectedSignature &&
      old.name === step?.name &&
      !step.extra &&
      BigInt(old.last_height) >= BigInt(rows.at(-2)!.last_height) &&
      archives.length < maxReplacements &&
      witness !== rpc &&
      op.payer.publicKey.toBase58() === roles.authority &&
      isDeepStrictEqual(recoverySnapshot(journal), snapshot),
    "wrong pending write, reader or replacement count",
  );
  const hash = await checkSignedWrite(
    roles,
    step,
    old.bytes,
    expectedSignature,
  );
  const configured = await observe(rpc, input, rows, hash);
  const publicDevnet = await observe(witness, input, rows, hash);
  const minSlot =
    BigInt(configured.accountsSlot) > BigInt(publicDevnet.accountsSlot)
      ? configured.accountsSlot
      : publicDevnet.accountsSlot;
  const prior = archives.at(-1);
  if (prior)
    requireRecovery(
      [configured, publicDevnet].every(
        (o) => BigInt(o.slot) >= BigInt(barrier(prior)),
      ),
      "observation predates prior replacement",
    );
  const fresh = await rpc.getLatestBlockhash({
    commitment: "confirmed",
    minContextSlot: minSlot,
  });
  requireRecovery(
    BigInt(fresh.contextSlot) >= BigInt(minSlot) &&
      BigInt(fresh.lastValidBlockHeight) > BigInt(configured.height) &&
      BigInt(fresh.lastValidBlockHeight) > BigInt(publicDevnet.height) &&
      fresh.blockhash !== hash,
    "no new valid blockhash",
  );
  const tx = uploadMessage(step, roles, fresh.blockhash);
  const debit = await op.simulateDebit(
    tx.serialize(),
    [op.payer],
    false,
    fresh.contextSlot,
  );
  requireRecovery(String(debit) === old.cost, "changed fee");
  await guard(debit, tx.message.serialize(), minSlot);
  const replacement = journal.db
    .transaction(() => {
      requireRecovery(
        isDeepStrictEqual(recoverySnapshot(journal), snapshot),
        "journal changed before signing",
      );
      tx.sign([op.payer]);
      const next = signature.parse(base58.encode(tx.signatures[0]));
      requireRecovery(
        next !== old.signature && !archives.some((a) => a.signature === next),
        "signature reused",
      );
      const record = archive.parse({
        ...old,
        bytes: Buffer.from(old.bytes).toString("base64"),
        configured,
        publicDevnet,
        replacement: next,
        replacementHeight: fresh.lastValidBlockHeight,
      });
      journal.db
        .query("INSERT INTO meta(key,value) VALUES (?,?)")
        .run(keyPrefix + (archives.length + 1), JSON.stringify(record));
      journal.db
        .query(
          "INSERT INTO meta(key,value) VALUES ('writeArchiveHead',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(JSON.stringify(archiveHead([...archives, record])));
      const changed = journal.db
        .query(
          "UPDATE steps SET bytes=?,signature=?,last_height=?,state='prepared' WHERE name=? AND signature=? AND state='submitted' AND slot IS NULL",
        )
        .run(
          tx.serialize(),
          next,
          fresh.lastValidBlockHeight,
          old.name,
          old.signature,
        );
      requireRecovery(changed.changes === 1, "lost original write");
      return record;
    })
    .immediate();
  await checkSignedWrite(roles, step, tx.serialize(), replacement.replacement);
  return replacement;
}
