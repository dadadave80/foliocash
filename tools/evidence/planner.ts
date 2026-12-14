import assert from "node:assert/strict";
import { z } from "zod";
import {
  AddressSchema,
  DEVNET_GENESIS_HASH,
  HashSchema,
  I64Schema,
  QuoteSnapshotSchema,
  StoredReferenceObservationSchema,
  U64Schema,
  triple,
  type RegistryView,
} from "@foliocash/contracts";
import {
  digest,
  observePrices,
  parseBenchmarks,
  type MarketSnapshot,
} from "@foliocash/planner";
import { manifestHash } from "@foliocash/service-auth";
import { PoolEvidenceSchema } from "../bootstrap/stress";
import { checkRecordedCases } from "../record-planner-cases";

const reportSchema = z.strictObject({
  scope: z.literal(
    "Read-only Solana devnet and CoinGecko quotes. No simulated, submitted or confirmed trades.",
  ),
  checkedAt: z.iso.datetime(),
  genesisHash: z.literal(DEVNET_GENESIS_HASH),
  registry: AddressSchema,
  program: AddressSchema,
  attestedReportHash: HashSchema,
  ownerDigest: HashSchema,
  balances: triple(U64Schema),
  snapshot: QuoteSnapshotSchema,
  unixTimestamp: I64Schema,
  pools: triple(PoolEvidenceSchema),
  mapping: z.unknown(),
  references: triple(StoredReferenceObservationSchema),
  cases: z.array(z.unknown()).length(4),
  status: z.literal("observed"),
  executionAndRecovery: z.literal("not_checked"),
});

export function verifyPlannerReport(
  raw: unknown,
  registry: RegistryView,
  benchmarks: unknown,
  launchReport: unknown,
  owner: string,
) {
  const r = reportSchema.parse(raw);
  assert.equal(r.registry, registry.address);
  assert.equal(r.program, registry.programAddress);
  assert.equal(r.ownerDigest, digest(AddressSchema.parse(owner)));
  assert.equal(r.attestedReportHash, manifestHash(launchReport));
  assert(
    Date.parse(r.checkedAt) >= r.snapshot.fetchedAt &&
      Date.parse(r.checkedAt) <= Date.now(),
  );
  const mapping = parseBenchmarks(
    benchmarks,
    registry.sources.map((s) => s.mint),
  );
  assert.deepEqual(r.mapping, mapping);
  const t0 = mapping.sources.map((s) => s.launch);
  const launch = observePrices(mapping, t0, t0[0].fetchedAt);
  // The account snapshot digest includes pool field order as observed. Keep
  // the original serialized object after strict shape and value validation.
  const snapshot: MarketSnapshot = {
    registry,
    owner,
    pools: (raw as typeof r).pools,
    balances: r.balances,
    references: r.references,
    snapshot: r.snapshot,
    unixTimestamp: r.unixTimestamp,
    mandate: null,
  };
  for (const [i, ref] of r.references.entries()) {
    const s = mapping.sources[i];
    assert.equal(ref.factorNum, s.factorNum);
    assert.equal(ref.factorDen, s.factorDen);
    assert(
      ref.providerUpdatedAt >= s.launch.providerUpdatedAt &&
        ref.fetchedAt >= s.launch.fetchedAt,
    );
  }
  checkRecordedCases(snapshot, launch, r.cases);
}
