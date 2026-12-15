/** Local observations only. Never satisfies a live execution gate. */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  AddressSchema,
  DEVNET_GENESIS_HASH,
  HashSchema,
  I64Schema,
  PositiveU64Schema as positive,
  SOURCE_INDICES,
  triple,
  U64Schema as u64,
} from "@foliocash/contracts";
import { PoolEvidenceSchema } from "../bootstrap/stress";
import { projectProbes } from "../price-probes";
import { CPMM_SHA256 } from "../program-tests/gate-evidence";
import { cases } from "../program-tests/gate-input";
import { launchPins } from "../program-tests/launch-copy";
import {
  compareProbes,
  ownerCosts,
  ownerRow,
} from "../program-tests/rehearsal";
import { checkGateCases } from "./local";

const digest = HashSchema.refine((s) => !/^0+$/.test(s));
const yes = z.literal(true);
const replay = z.object({
  scope: z
    .string()
    .regex(/^Isolated validator .*synthetic .*No devnet execution\.$/),
  genesis: AddressSchema.refine((s) => s !== DEVNET_GENESIS_HASH),
  observedAt: z.iso.datetime(),
  devnetCpmmSha256: z.literal(CPMM_SHA256),
  localProgramSha256: digest,
  launch: z.strictObject({
    slot: positive,
    sha256: digest,
    market: z.strictObject({
      pools: triple(PoolEvidenceSchema),
      contextSlot: positive,
      unixTimestamp: I64Schema,
      fetchedAt: z.int().positive(),
      accountDigest: digest,
    }),
    rent: z.strictObject({ record: positive, ata: positive, wallet: positive }),
    measured: z.strictObject({
      ownerHistory: z.array(ownerRow).length(14),
      finalizedOwnerOperations: z.literal(13),
      sold: triple(u64),
      recovered: triple(u64),
      newCash: positive,
      ownerFees: positive,
      ownerGrossLamports: positive,
      ownerRefundLamports: positive,
      ownerNetLamports: positive,
      ownerGrossCeiling: positive,
      payerTransferLamports: positive,
      separateFundingFee: positive,
      payerRemainingBeforeCli: positive,
    }),
    remainingAfterCli: positive,
  }),
  reservedLamports: z.literal("80000"),
  readOnlyAudit: yes,
  reconciledLostAcknowledgement: yes,
  restartedWithUnknownOutcome: yes,
  rejectedAlteredSignedIntent: yes,
  rejectedStaleJournal: yes,
  auditedAfterRecoveryAndCli: yes,
});

export async function rehearsalEvidence(input: unknown) {
  const d = replay.parse(input);
  const { market, rent, measured, remainingAfterCli } = d.launch;
  const { launch, programSha256 } = await launchPins();
  assert.equal(d.localProgramSha256, programSha256);
  const registry = launch.config.registry;
  for (const i of SOURCE_INDICES) {
    const src = registry.sources[i],
      p = market.pools[i];
    assert.equal(p.sourceMint, src.mint);
    assert.equal(p.settlementMint, registry.settlementMint);
    for (const k of [
      "pool",
      "ammConfig",
      "sourceVault",
      "settlementVault",
      "observation",
      "sourceTokenIndex",
    ] as const)
      assert.equal(p[k], src[k]);
  }
  const { rows, setup } = checkGateCases(input);
  const expected = projectProbes(
    market,
    ["2000000000", "2000000000", "2000000000"],
    market.fetchedAt,
  );
  compareProbes(expected, rows);
  for (const [i, c] of cases.entries()) {
    const p = rows[i].params;
    assert.equal(p.kind, c.kind);
    assert.equal(p.expectedSequence, c.name === "stale" ? "0" : c.sequence);
    assert.deepEqual(
      p.legs,
      expected.legs[c.name === "stale" ? "patientOne" : c.name],
    );
  }
  const {
    ownerHistory,
    sold,
    recovered,
    newCash,
    payerRemainingBeforeCli,
    ...costs
  } = measured;
  const timeline = [
    ...ownerHistory.slice(0, 4).map((r) => r.slot),
    ...rows.flatMap((r) => [r.preSlot, r.slot, r.postSlot]),
    ...ownerHistory.slice(4).map((r) => r.slot),
  ].map(BigInt);
  for (let i = 1; i < timeline.length; i++)
    assert(timeline[i] >= timeline[i - 1], "Nonchronological rehearsal");
  for (const [i, created] of setup.entries()) {
    assert.equal(created.signature, ownerHistory[i].signature);
    assert.equal(created.slot, ownerHistory[i].slot);
    assert.equal(created.feeLamports, ownerHistory[i].fee);
    assert.equal(created.bytes, 899);
  }
  assert.equal(
    new Set([...rows, ...ownerHistory].map((r) => r.signature)).size,
    22,
  );
  assert.deepEqual(sold, expected.sold);
  assert.deepEqual(recovered, expected.recoverable);
  assert.equal(newCash, expected.projectedCredit);
  assert.deepEqual(
    costs,
    ownerCosts(
      ownerHistory,
      BigInt(rent.record),
      BigInt(rent.ata),
      BigInt(rent.wallet) + 100000n,
    ),
  );
  assert.equal(BigInt(payerRemainingBeforeCli), BigInt(rent.wallet) + 20000n);
  assert.equal(remainingAfterCli, rent.wallet);
  return d;
}
