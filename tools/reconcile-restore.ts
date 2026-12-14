/**
 * Operator recovery rehearsal. No transaction can be submitted here.
 * Use only after every original worker and signer has stopped.
 */
import { z } from "zod";
import {
  DEVNET_GENESIS_HASH,
  HashSchema,
  SignatureSchema,
  U64Schema,
} from "@foliocash/contracts";
import {
  DevnetRpc,
  decodeTransaction,
  verifyDeployment,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { readLaunch } from "@foliocash/service-auth";
import { Jobs } from "../apps/worker/src/jobs";
import type { Chain } from "../apps/worker/src/chain";

const holdSchema = z.object({
  archiveSha256: HashSchema,
  restoredAt: z.int().nonnegative(),
});
const quarantineSchema = holdSchema.extend({
  blockhash: z.string(),
  lastValidBlockHeight: U64Schema,
  contextSlot: U64Schema,
});
const anchorSchema = z.object({
  name: z.literal("prefund"),
  signature: SignatureSchema,
  slot: U64Schema,
  state: z.literal("finalized"),
});
const signatureRow = z.object({
  signature: SignatureSchema,
  slot: U64Schema,
  confirmationStatus: z.literal("finalized"),
});
type Anchor = z.infer<typeof anchorSchema>;
type Reader = Pick<Chain, "assertDevnet" | "getLatestBlockhash" | "request">;
const auditPause = (code: string): never => {
  throw new RestoreError(code);
};
class RestoreError extends Error {}

function checkHold(jobs: Jobs, archive: string) {
  const held = holdSchema.parse(jobs.read("restoreHold"));
  if (held.archiveSha256 !== HashSchema.parse(archive))
    auditPause("DIFFERENT_ARCHIVE");
  return held;
}
// data_version covers a second process or connection. total_changes also
// catches a competing audit using this connection while RPC reads are pending.
function revision(jobs: Jobs) {
  const version = jobs.db
    .query<{ data_version: number }, []>("PRAGMA data_version")
    .get()!.data_version;
  const changes = jobs.db
    .query<{ count: number }, []>("SELECT total_changes() AS count")
    .get()!.count;
  return version + "/" + changes;
}
export async function beginAudit(jobs: Jobs, rpc: Reader, archive: string) {
  const start = revision(jobs);
  const hold = checkHold(jobs, archive);
  await rpc.assertDevnet();
  const valid = await rpc.getLatestBlockhash({ commitment: "confirmed" });
  const quarantine = quarantineSchema.parse({ ...hold, ...valid });
  jobs.db
    .transaction(() => {
      if (revision(jobs) !== start) auditPause("CONCURRENT_WRITER");
      if (checkHold(jobs, archive).restoredAt !== hold.restoredAt)
        auditPause("RESTART_QUARANTINE");
      jobs.checkpoint("restoreQuarantine", quarantine);
    })
    .immediate();
  return {
    status: "held",
    lastValidBlockHeight: quarantine.lastValidBlockHeight,
  };
}

async function verifyRole(
  jobs: Jobs,
  rpc: Reader,
  anchor: Anchor,
  role: "grant" | "attempt",
  minimum: string,
) {
  const wallet =
    role === "grant" ? jobs.budget.grantTreasury : jobs.budget.relayer;
  const records = jobs.db
    .query<
      { id: string; signature: string },
      [string]
    >("SELECT id,signature FROM jobs WHERE kind=? AND signature IS NOT NULL")
    .all(role);
  const bySignature = new Map(records.map((row) => [row.signature, row.id]));
  const seen = new Set<string>();
  let before: string | undefined,
    found = false;
  // Pagination must reach the signed launch funding transaction. A pruned
  // endpoint, repeated page or missing anchor is an inconclusive audit.
  for (let page = 0; !found && page < 50; page++) {
    const rows = z
      .array(signatureRow)
      .max(200)
      .parse(
        await rpc.request("getSignaturesForAddress", [
          wallet,
          {
            commitment: "finalized",
            minContextSlot: BigInt(minimum),
            limit: 200,
            ...(before ? { before } : {}),
          },
        ]),
      );
    if (!rows.length) break;
    for (const tx of rows) {
      if (tx.signature === anchor.signature) {
        if (tx.slot !== anchor.slot) auditPause("PREFUND_SLOT_MISMATCH");
        found = true;
        break;
      }
      if (seen.has(tx.signature) || BigInt(tx.slot) < BigInt(anchor.slot))
        auditPause("INCOMPLETE_HISTORY");
      const id = bySignature.get(tx.signature);
      // Conservatively stop on all unknown activity, including a transfer from
      // outside the service. A grant recipient cannot identify a lost user hash.
      if (!id) throw new RestoreError("ROLE_HISTORY_OUTSIDE_ARCHIVE");
      const j = jobs.get(id);
      if (
        !j.bytes ||
        !j.lastSendAt ||
        j.progress.stage === "prepared" ||
        j.kind !== role
      )
        throw new RestoreError("BROADCAST_RECORD_INCOMPLETE");
      if (
        (await verifySignedTransaction(j.bytes)) !== tx.signature ||
        decodeTransaction(j.bytes).message.staticAccountKeys[0].toBase58() !==
          wallet
      )
        auditPause("SIGNED_IDENTITY_MISMATCH");
      const data = z
        .object({
          slot: z.literal(tx.slot),
          transaction: z.tuple([
            z.literal(Buffer.from(j.bytes).toString("base64")),
            z.literal("base64"),
          ]),
          meta: z.object({
            err: z.unknown().refine((e) => e !== undefined),
            fee: U64Schema,
            preBalances: z.array(U64Schema).min(1),
            postBalances: z.array(U64Schema).min(1),
          }),
        })
        .parse(
          await rpc.request("getTransaction", [
            tx.signature,
            {
              commitment: "finalized",
              encoding: "base64",
              maxSupportedTransactionVersion: 0,
            },
          ]),
        );
      const { err, fee, preBalances, postBalances } = data.meta;
      const debit = BigInt(preBalances[0]) - BigInt(postBalances[0]);
      const min =
        BigInt(fee) +
        (role === "grant" && err === null
          ? BigInt(jobs.budget.grantLamports)
          : 0n);
      if (
        debit < min ||
        debit > BigInt(j.charge) ||
        ((err !== null || role === "attempt") && debit !== BigInt(fee)) ||
        ("slot" in j.progress &&
          j.progress.slot !== undefined &&
          (j.progress.slot !== tx.slot ||
            (j.progress.stage === "failed") !== (err !== null)))
      )
        auditPause("LANDED_EFFECT_MISMATCH");
      seen.add(tx.signature);
    }
    before = rows.at(-1)!.signature;
  }
  if (!found) auditPause("MISSING_PREFUND_ANCHOR");
  for (const row of records) {
    const j = jobs.get(row.id);
    if (j.progress.stage === "prepared")
      auditPause("RESTORED_PREPARED_NEEDS_REVIEW");
    if (
      "slot" in j.progress &&
      j.progress.slot !== undefined &&
      !seen.has(row.signature)
    )
      auditPause("MISSING_RECORDED_TRANSACTION");
  }
  return seen.size;
}
export async function releaseAudit(
  jobs: Jobs,
  rpc: Reader,
  archive: string,
  source: unknown,
) {
  const start = revision(jobs);
  const held = checkHold(jobs, archive);
  const anchor = anchorSchema.parse(source);
  const barrier = quarantineSchema.parse(jobs.read("restoreQuarantine"));
  if (
    held.archiveSha256 !== barrier.archiveSha256 ||
    held.restoredAt !== barrier.restoredAt
  )
    auditPause("RESTART_QUARANTINE");
  await rpc.assertDevnet();
  // Get height AND slot from one finalized bank. The RPC behind a later
  // request must be at least as current as that bank, even on a pooled URL.
  const { blockHeight: height, absoluteSlot } = z
    .object({
      blockHeight: U64Schema,
      absoluteSlot: U64Schema,
    })
    .parse(
      await rpc.request("getEpochInfo", [
        {
          commitment: "finalized",
          minContextSlot: BigInt(barrier.contextSlot),
        },
      ]),
    );
  if (BigInt(absoluteSlot) < BigInt(barrier.contextSlot))
    auditPause("STALE_FINALIZED_BANK");
  if (BigInt(height) <= BigInt(barrier.lastValidBlockHeight))
    auditPause("WAIT_FOR_FINALIZED_EXPIRY");
  const grants = await verifyRole(jobs, rpc, anchor, "grant", absoluteSlot);
  const attempts = await verifyRole(jobs, rpc, anchor, "attempt", absoluteSlot);
  const result = {
    status: "reconciled",
    archiveSha256: held.archiveSha256,
    finalizedHeight: height,
    finalizedSlot: absoluteSlot,
    grants,
    attempts,
    checkedAt: Date.now(),
  };
  jobs.db
    .transaction(() => {
      if (revision(jobs) !== start) auditPause("CONCURRENT_WRITER");
      const current = quarantineSchema.parse(jobs.read("restoreQuarantine"));
      if (
        checkHold(jobs, archive).restoredAt !== held.restoredAt ||
        JSON.stringify(current) !== JSON.stringify(barrier)
      )
        auditPause("RESTART_QUARANTINE");
      jobs.checkpoint("restoreReview", result);
      jobs.db.exec(
        "DELETE FROM checkpoints WHERE name IN ('restoreHold','restoreQuarantine','daily_backup')",
      );
    })
    .immediate();
  return result;
}
if (import.meta.main) {
  let jobs: Jobs | undefined;
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--") args.shift();
    const [command, flag, hash, ...rest] = args;
    if (
      !["--begin", "--release"].includes(command) ||
      flag !== "--archive-sha256" ||
      rest.length ||
      !HashSchema.safeParse(hash).success
    )
      auditPause("CHECK_COMMAND_AND_ARCHIVE_DIGEST");
    const env = process.env;
    const { config, budget, report } = await readLaunch(env, process.cwd());
    if (config.genesisHash !== DEVNET_GENESIS_HASH) auditPause("WRONG_CLUSTER");
    const rpc = new DevnetRpc(env.SOLANA_RPC_URL ?? "");
    await verifyDeployment(rpc, config);
    const prefund = z
      .array(z.unknown())
      .parse(report.transactions)
      .filter((t) => anchorSchema.safeParse(t).success);
    if (prefund.length !== 1) auditPause("MISSING_PREFUND_ANCHOR");
    jobs = new Jobs(env.DATABASE_PATH ?? "", budget);
    console.log(
      JSON.stringify(
        command === "--begin"
          ? await beginAudit(jobs, rpc, hash)
          : await releaseAudit(jobs, rpc, hash, prefund[0]),
      ),
    );
  } catch (e) {
    console.error(
      JSON.stringify({
        status: "held",
        reason:
          e instanceof RestoreError
            ? e.message
            : "CHECK_STORAGE_SIGNED_LAUNCH_AND_RPC_HISTORY",
      }),
    );
    process.exitCode = 1;
  } finally {
    jobs?.close();
  }
}
