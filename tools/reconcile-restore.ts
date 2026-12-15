/**
 * Operator recovery rehearsal. No transaction can be submitted here.
 * Use only after every original worker and signer has stopped.
 */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  DEVNET_GENESIS_HASH,
  HashSchema,
  MAX_EXECUTION_ATTEMPTS,
  PositiveU64Schema,
  SignatureSchema,
  U64Schema,
  type RegistryView,
} from "@foliocash/contracts";
import {
  DevnetRpc,
  decodeTransaction,
  readExecutionReceipt,
  sameBytes,
  verifyDeployment,
  verifyRegistry,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { readLaunch } from "@foliocash/service-auth";
import { RETIRED } from "../apps/worker/src/db";
import { Jobs, type Job } from "../apps/worker/src/jobs";
import { grantTx, verifyGrant } from "../apps/worker/src/grants";
import { attemptTx } from "../apps/worker/src/relayer";
import { validateFailure } from "../apps/worker/src/reconcile";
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
  slot: PositiveU64Schema,
  state: z.literal("finalized"),
});
const signatureRow = z.object({
  signature: SignatureSchema,
  slot: PositiveU64Schema,
  confirmationStatus: z.literal("finalized"),
  err: z.unknown().refine((value) => value !== undefined),
});
type Anchor = z.infer<typeof anchorSchema>;
type Reader = Pick<Chain, "assertDevnet" | "getLatestBlockhash" | "request">;
type HistoryReader = Reader & Pick<Chain, "getAccount">;
const auditPause = (code: string): never => {
  throw new RestoreError(code);
};
class RestoreError extends Error {}

function checkHold(jobs: Jobs, archive: string) {
  if (jobs.read(RETIRED) !== undefined) auditPause("RETIRED_JOURNAL");
  const held = holdSchema.parse(jobs.read("restoreHold"));
  if (held.archiveSha256 !== HashSchema.parse(archive))
    auditPause("DIFFERENT_ARCHIVE");
  return held;
}

// A matching transaction cannot restore a lost user hash or repair the
// uniqueness indexes that prevent a second claim or repeated execution.
function checkReservations(jobs: Jobs) {
  const b = jobs.budget;
  const inconsistent = jobs.db
    .query(
      `
    SELECT j.id FROM jobs j
    LEFT JOIN grants g ON g.id=j.id
    LEFT JOIN attempts a ON a.id=j.id
    WHERE (j.kind='grant' AND (
      a.id IS NOT NULL OR g.id IS NULL OR g.owner!=j.owner
      OR g.registry_hash!=? OR length(g.user_hash)!=64 OR g.user_hash GLOB '*[^a-f0-9]*'
      OR g.source_a!=? OR g.source_b!=? OR g.source_c!=? OR g.lamports!=?
    )) OR (j.kind='attempt' AND (
      g.id IS NOT NULL OR a.id IS NULL
      OR a.mandate IS NOT json_extract(a.intent,'$.mandate.address')
      OR j.owner IS NOT json_extract(a.intent,'$.mandate.owner')
      OR a.sequence IS NOT json_extract(a.intent,'$.params.expectedSequence')
      OR a.live!=(j.stage NOT IN ('failed','finalized'))
      OR a.accepted!=(j.stage IN ('confirmed','finalized'))
    )) LIMIT 1
  `,
    )
    .get(b.registryHash, ...b.sourceAmounts, b.grantLamports);
  if (inconsistent) auditPause("INCONSISTENT_RESERVATIONS");
  // History only covers landed transactions. In particular a created grant
  // with a zeroed charge would otherwise free funds for a second wallet.
  for (const { id } of jobs.db
    .query<{ id: string }, []>("SELECT id FROM jobs")
    .all())
    checkJobReservation(jobs, jobs.get(id));
}
function checkJobReservation(jobs: Jobs, j: Job) {
  const p = j.progress,
    b = jobs.budget;
  const signature = "signature" in p ? p.signature : undefined;
  const submittedAt = "submittedAt" in p ? p.submittedAt : undefined;
  const broadcast = submittedAt !== undefined;
  const amount = BigInt(j.reserved);
  let charge = j.reserved;
  if (p.stage === "failed") {
    const code = p.error.code;
    if (broadcast) {
      if (code !== "CHAIN_REJECTION" || !p.slot)
        auditPause("INCONSISTENT_RESERVATIONS");
    } else {
      // Only an unsigned failure or an expired, never-submitted attempt
      // releases funds. Renewing an unsent grant retains its reservation.
      if (
        signature
          ? j.kind !== "attempt" || code !== "UNSENT_EXPIRED"
          : code !== "UNSIGNED_STALE" && code !== "UNSIGNED_PAUSED"
      )
        auditPause("INCONSISTENT_RESERVATIONS");
      charge = "0";
    }
  }
  if (
    (j.kind === "grant"
      ? amount !== BigInt(b.grantLamports) + BigInt(b.grantFeeAndRentLamports)
      : amount === 0n || amount > BigInt(b.maxAttemptFeeLamports)) ||
    j.charge !== charge ||
    (broadcast
      ? j.lastSendAt === null || j.lastSendAt < submittedAt
      : j.lastSendAt !== null)
  )
    auditPause("INCONSISTENT_RESERVATIONS");
  if (!signature) return;
  const signed = jobs.db
    .query<
      {
        bytes: Uint8Array;
        reserved: string;
        blockhash: string;
        last_valid_height: string;
      },
      [string, string]
    >(
      "SELECT bytes, reserved, blockhash, last_valid_height FROM signed_identities WHERE signature=? AND job_id=?",
    )
    .get(signature, j.id);
  if (
    !signed ||
    !j.bytes ||
    !sameBytes(signed.bytes, j.bytes) ||
    signed.blockhash !== decodeTransaction(j.bytes).message.recentBlockhash ||
    ("blockhash" in p &&
      (p.blockhash !== signed.blockhash ||
        p.lastValidBlockHeight !== signed.last_valid_height)) ||
    signed.reserved !== j.reserved
  )
    auditPause("SIGNED_IDENTITY_MISMATCH");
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

async function verifyLanded(
  jobs: Jobs,
  rpc: HistoryReader,
  registry: RegistryView,
  tx: z.infer<typeof signatureRow>,
  j: Job,
) {
  const b = jobs.budget;
  const p = j.progress;
  const bytes = j.bytes;
  if (
    !bytes ||
    j.lastSendAt === null ||
    !("submittedAt" in p) ||
    p.submittedAt === undefined ||
    p.signature !== tx.signature ||
    j.lastSendAt < p.submittedAt
  )
    throw new RestoreError("BROADCAST_RECORD_INCOMPLETE");
  const { message } = decodeTransaction(bytes);
  if (
    (p.stage !== "confirmed" &&
      p.stage !== "finalized" &&
      j.receipt !== null) ||
    ("slot" in p &&
      (p.slot !== tx.slot || (p.stage === "failed") !== (tx.err !== null)))
  )
    auditPause("LANDED_EFFECT_MISMATCH");

  const raw = await rpc.request("getTransaction", [
    tx.signature,
    {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: 0,
    },
  ]);
  const { meta } = z
    .object({
      slot: z.literal(tx.slot),
      transaction: z.tuple([
        z.literal(Buffer.from(bytes).toString("base64")),
        z.literal("base64"),
      ]),
      meta: z.looseObject({
        err: z.unknown(),
        fee: PositiveU64Schema,
      }),
    })
    .parse(raw);
  if (
    !isDeepStrictEqual(meta.err, tx.err) ||
    ("status" in meta &&
      !isDeepStrictEqual(
        meta.status,
        tx.err === null ? { Ok: null } : { Err: tx.err },
      ))
  )
    auditPause("LANDED_EFFECT_MISMATCH");

  // Verify the same finalized transaction observed above. Never refetch it
  // mid-audit or depend on a wallet, current vault or open token account.
  const snapshot: Pick<Chain, "getAccount" | "assertDevnet" | "request"> = {
    assertDevnet: () => rpc.assertDevnet(),
    getAccount: (address) =>
      rpc.getAccount(address, {
        commitment: "finalized",
        minContextSlot: tx.slot,
      }),
    async request(method, args) {
      if (
        method !== "getTransaction" ||
        args?.[0] !== tx.signature ||
        (args[1] as { commitment?: unknown }).commitment !== "finalized"
      )
        auditPause("UNEXPECTED_AUDIT_READ");
      return raw;
    },
  };
  const intent = j.intent;
  if (j.kind === "grant" && tx.err === null) {
    // The normal grant verifier also reconstructs the exact signed transfer.
    await verifyGrant(snapshot, registry, b, j, tx);
    return;
  }
  if (
    j.kind === "attempt" &&
    (!intent ||
      intent.mandate.owner !== j.owner ||
      intent.mandate.accounting.sequence !== intent.params.expectedSequence ||
      BigInt(intent.snapshot.contextSlot) > BigInt(tx.slot))
  )
    auditPause("SIGNED_IDENTITY_MISMATCH");
  const expected =
    j.kind === "grant"
      ? grantTx(j.owner, registry, b, message.recentBlockhash)
      : await attemptTx(
          snapshot,
          registry,
          b,
          intent!,
          message.recentBlockhash,
        );
  if (
    (await verifySignedTransaction(bytes, expected.message.serialize())) !==
    tx.signature
  )
    auditPause("SIGNED_IDENTITY_MISMATCH");
  if (tx.err !== null) {
    validateFailure(
      bytes,
      meta,
      tx.err,
      j.kind === "grant" ? b.grantFeeAndRentLamports : j.reserved,
      j.kind === "grant" ? b.grantTreasury : b.relayer,
      registry,
      j,
    );
    return;
  }
  if (!intent) throw new RestoreError("SIGNED_IDENTITY_MISMATCH");
  const receipt = await readExecutionReceipt(snapshot, {
    signature: tx.signature,
    registry,
    mandate: intent.mandate,
    params: intent.params,
    transactionBytes: bytes,
    feeLimit: { payer: b.relayer, maxLamports: j.reserved },
    commitment: "finalized",
  });
  if (
    !receipt ||
    receipt.slot !== tx.slot ||
    ((p.stage === "confirmed" || p.stage === "finalized") &&
      !isDeepStrictEqual(receipt, j.receipt))
  )
    auditPause("LANDED_EFFECT_MISMATCH");
}

async function verifyRole(
  jobs: Jobs,
  rpc: HistoryReader,
  registry: RegistryView,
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
    lastSlot: bigint | undefined,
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
    for (const { slot } of rows) {
      if (lastSlot !== undefined && BigInt(slot) > lastSlot)
        auditPause("INCOMPLETE_HISTORY");
      lastSlot = BigInt(slot);
    }
    for (const tx of rows) {
      if (tx.signature === anchor.signature) {
        if (tx.slot !== anchor.slot) auditPause("PREFUND_SLOT_MISMATCH");
        if (tx.err !== null) auditPause("PREFUND_RESULT_MISMATCH");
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
      if (j.kind !== role) auditPause("BROADCAST_RECORD_INCOMPLETE");
      await verifyLanded(jobs, rpc, registry, tx, j);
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
  rpc: HistoryReader,
  archive: string,
  source: unknown,
  registry: RegistryView,
) {
  const start = revision(jobs);
  const held = checkHold(jobs, archive);
  const anchor = anchorSchema.parse(source);
  const r = verifyRegistry(registry);
  if (r.registryHash !== jobs.budget.registryHash)
    auditPause("DIFFERENT_DEPLOYMENT");
  const grantsUsed = jobs.usage("grant"),
    attemptsUsed = jobs.usage("attempt");
  if (
    grantsUsed.total > BigInt(jobs.budget.grantBudgetLamports) ||
    grantsUsed.count > BigInt(jobs.budget.claimLimit) ||
    attemptsUsed.total > BigInt(jobs.budget.relayerBudgetLamports) ||
    attemptsUsed.signedOrReserved > MAX_EXECUTION_ATTEMPTS
  )
    auditPause("ARCHIVE_OVER_BUDGET");
  checkReservations(jobs);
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
  const grants = await verifyRole(jobs, rpc, r, anchor, "grant", absoluteSlot);
  const attempts = await verifyRole(
    jobs,
    rpc,
    r,
    anchor,
    "attempt",
    absoluteSlot,
  );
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
          : await releaseAudit(jobs, rpc, hash, prefund[0], config.registry),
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
