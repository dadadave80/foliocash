/** Historical arithmetic over public records. No RPC, clock or wallet access. */
import assert from "node:assert/strict";
import { z } from "zod";
import {
  AddressSchema,
  DEVNET_GENESIS_HASH,
  HashSchema,
  I64Schema,
  MandateViewSchema,
  PositiveU64Schema as positive,
  SOURCE_INDICES,
  SignatureSchema,
  SourceIndexSchema,
  U64Schema,
  distinct,
  triple,
} from "@foliocash/contracts";
import { verifyMandate, verifyRegistry } from "@foliocash/sdk";
import { manifestHash } from "@foliocash/service-auth";
import { launchInputSha256 } from "../bootstrap/input";
import { PoolEvidenceSchema } from "../bootstrap/stress";
import { projectProbes } from "../price-probes";
import { CPMM_SHA256 } from "../program-tests/gate-evidence";
import { campaignHash, cases } from "../program-tests/gate-input";
import type { launchPins } from "../program-tests/launch-copy";
import { compareProbes } from "../program-tests/rehearsal";
import { checkGateCases } from "./local";

const ref = z.strictObject({ signature: SignatureSchema, slot: positive });
const deployment = {
  genesisHash: z.literal(DEVNET_GENESIS_HASH),
  registryHash: HashSchema,
};
export const OwnerExitsSchema = z.strictObject({
  version: z.literal(1),
  ...deployment,
  programAddress: AddressSchema,
  observedAt: z.iso.datetime(),
  contextSlot: positive,
  mandates: triple(
    z.strictObject({
      mandate: MandateViewSchema,
      cancellation: ref.nullable(),
      recoveries: triple(
        ref.extend({ sourceIndex: SourceIndexSchema, returned: U64Schema }),
      ),
    }),
  ),
});

const market = z.strictObject({
  pools: triple(PoolEvidenceSchema),
  contextSlot: positive,
  unixTimestamp: I64Schema,
  fetchedAt: z.int().positive(),
  accountDigest: HashSchema,
});
const rehearsal = z.object({
  scope: z
    .string()
    .regex(/^Isolated validator .*synthetic .*No devnet execution\.$/),
  genesis: AddressSchema.refine((g) => g !== DEVNET_GENESIS_HASH),
  localProgramSha256: HashSchema,
  devnetCpmmSha256: z.literal(CPMM_SHA256),
  observedAt: z.iso.datetime(),
  launch: z.object({
    slot: positive,
    sha256: HashSchema,
    market,
    measured: z.object({
      sold: triple(U64Schema),
      recovered: triple(U64Schema),
      newCash: positive,
    }),
  }),
});

// Public references to the independent payer in docs/funding.md and the
// approved eight-case campaign. No approval is implied for any future run.
const relayer = "5ocX3RcFhvLVurFWWyDcsWrQeSstC9xjkXS67whqugmG";
const fundingSignature =
  "611pzhrMFUDSQS2tirQDjhhkuvB3sZRmjM8kSFoL538YtbUPs83tapCadF1cQWKVv9YAjxrsAWxYuYx1NmU3txbc";
const execution = z.object({
  ...deployment,
  status: z.literal("verified"),
  network: z.literal("devnet"),
  approvalSha256: z.literal(
    "5fbe48c81469ba658bd4da2c8e47d326cdeec6a952a5cf20406da3fd686fbaa5",
  ),
  executable: z.looseObject({ address: AddressSchema, sha256: HashSchema }),
  cpmm: z.looseObject({
    contextSlot: positive,
    sha256: z.literal(CPMM_SHA256),
  }),
  lookupTable: AddressSchema,
  observedAt: z.iso.datetime(),
  reservedLamports: z.literal("80000"),
});

type Projection = ReturnType<typeof projectProbes>;
const names = ["patient", "completeOnly", "prefix"] as const;

function compareRun(raw: unknown, projection: Projection, startSlot: string) {
  const { setup, rows } = checkGateCases(raw);
  compareProbes(projection, rows);
  let previous = BigInt(startSlot);
  for (const created of setup) {
    assert(BigInt(created.slot) > previous);
    assert.equal(created.feeLamports, "5000");
    assert.equal(created.bytes, 899);
    previous = BigInt(created.slot);
  }
  for (const [i, c] of cases.entries()) {
    const row = rows[i],
      p = row.params;
    // The signed lifetime is relative to the blockhash context, not the
    // earlier capture slot. The two ledgers have independent clocks.
    const blockhashSlot = BigInt(p.validUntilSlot) - 75n;
    assert(
      previous <= BigInt(row.preSlot) &&
        BigInt(row.preSlot) <= blockhashSlot &&
        blockhashSlot <= BigInt(row.slot),
    );
    previous = BigInt(row.postSlot);
    if (i && rows[i - 1].mandate === row.mandate)
      assert.equal(row.preStateDigest, rows[i - 1].postStateDigest);
    assert.equal(p.kind, c.kind);
    assert.equal(p.expectedSequence, c.name === "stale" ? "0" : c.sequence);
    assert.deepEqual(
      p.legs,
      projection.legs[c.name === "stale" ? "patientOne" : c.name],
    );
  }
  return { setup, rows };
}

/** Compare the fixed manual probes only. Caller supplies the verified public
 * launch pins. Rechecking finality and signatures remains a separate audit. */
export function observedFills(
  rawRehearsal: unknown,
  rawExecution: unknown,
  rawExits: unknown,
  pins: Awaited<ReturnType<typeof launchPins>>,
) {
  const {
    launch: { config, report },
    input,
    programSha256,
  } = pins;
  const registry = verifyRegistry(config.registry);
  const local = rehearsal.parse(rawRehearsal),
    devnet = execution.parse(rawExecution);
  const exits = OwnerExitsSchema.parse(rawExits);
  const { contextSlot: cpmmReadSlot, ...cpmm } = devnet.cpmm;
  assert.equal(report.configHash, manifestHash(config));
  assert.equal(report.inputHash, launchInputSha256(input));
  assert.equal(devnet.registryHash, registry.registryHash);
  assert.equal(exits.registryHash, registry.registryHash);
  assert.equal(exits.programAddress, registry.programAddress);
  assert.equal(devnet.lookupTable, registry.clientMetadata?.lookupTableAddress);
  assert.equal(devnet.executable.address, registry.programAddress);
  assert.equal(devnet.executable.sha256, programSha256);
  assert.equal(local.localProgramSha256, programSha256);
  assert.deepEqual(devnet.executable, report.executable);
  assert.deepEqual(cpmm, report.cpmm);

  // The decoded economic state, including both reserves, accrued fees,
  // direction and all fee settings, must match the signed initial pools.
  const original = market.parse(report.initialPools);
  const { market: snapshot, slot: copySlot, measured } = local.launch;
  assert.deepEqual(snapshot.pools, original.pools);
  assert.equal(
    z.object({ initialPoolsHash: HashSchema }).parse(report.capacity)
      .initialPoolsHash,
    manifestHash(report.initialPools),
  );
  const registryReceipt = z
    .array(z.object({ name: z.string(), slot: positive }))
    .parse(report.transactions)
    .at(-1);
  assert(
    registryReceipt?.name === "registry" &&
      BigInt(registryReceipt.slot) > BigInt(original.contextSlot) &&
      BigInt(copySlot) >= BigInt(registryReceipt.slot),
  );
  assert(
    original.fetchedAt <= snapshot.fetchedAt &&
      snapshot.fetchedAt <= Date.parse(local.observedAt) &&
      Date.parse(local.observedAt) <= Date.parse(devnet.observedAt),
  );
  const reserve = input.testReservePerSource;
  // Reconstruct the historical calculation at its recorded sample time.
  // Never present this as a live quote at an execution slot.
  const projection = projectProbes(
    snapshot,
    [reserve, reserve, reserve],
    snapshot.fetchedAt,
  );
  assert.equal(measured.newCash, projection.projectedCredit);
  assert.deepEqual(measured.sold, projection.sold);
  assert.deepEqual(measured.recovered, projection.recoverable);
  const rehearsalRun = compareRun(
    rawRehearsal,
    projection,
    snapshot.contextSlot,
  );
  const { setup, rows } = compareRun(rawExecution, projection, copySlot);
  const [patient, completeOnly, prefix] = setup.map((s) => ({
    address: s.mandate,
    creation: s.signature,
  }));
  const planner = exits.mandates[0].mandate.planner;
  assert.equal(
    campaignHash({
      version: 1,
      genesisHash: devnet.genesisHash,
      registryHash: devnet.registryHash,
      programAddress: exits.programAddress,
      owner: input.testReserveOwner,
      planner,
      relayer,
      fundingSignature,
      budgetLamports: devnet.reservedLamports,
      maxFeeLamports: "10000",
      mandates: { patient, completeOnly, prefix },
      legs: projection.legs,
    }),
    devnet.approvalSha256,
  );

  const returns = exits.mandates.flatMap(({ cancellation, recoveries }) =>
    cancellation ? [cancellation, ...recoveries] : recoveries,
  );
  assert(
    distinct([
      fundingSignature,
      ...[
        ...rehearsalRun.setup,
        ...rehearsalRun.rows,
        ...setup,
        ...rows,
        ...returns,
      ].map((x) => x.signature),
    ]),
  );
  let last = BigInt(rows.at(-1)!.postSlot);
  for (const tx of returns) {
    assert(BigInt(tx.slot) > last);
    last = BigInt(tx.slot);
  }
  assert(BigInt(exits.contextSlot) >= last);
  assert(BigInt(cpmmReadSlot) >= BigInt(copySlot));
  assert(Date.parse(exits.observedAt) >= snapshot.fetchedAt);

  return {
    scope:
      "Historical manual CPMM probes. Exact minor units. No benchmark ranking, live quote or future price claim.",
    timing: {
      initialPoolSampledAt: new Date(original.fetchedAt).toISOString(),
      initialPoolSlot: original.contextSlot,
      copiedDevnetSlot: copySlot,
      copySha256: local.launch.sha256,
      rehearsalLocalSlot: snapshot.contextSlot,
      rehearsalSampledAt: new Date(snapshot.fetchedAt).toISOString(),
      rehearsalObservedAt: local.observedAt,
      firstExecutionSlot: rows[0].slot,
      lastExecutionSlot: rows.at(-1)!.slot,
      executionObservedAt: devnet.observedAt,
      cpmmReadSlot,
      terminalObservedAt: exits.observedAt,
      terminalSlot: exits.contextSlot,
      durationBasis:
        "Template duration and observed absolute expiry. The original draft clock observation is unavailable.",
    },
    ...settlements(
      { setup, rows },
      projection,
      exits,
      pins,
      original.unixTimestamp,
      devnet.observedAt,
    ),
  };
}

function settlements(
  { setup, rows }: ReturnType<typeof checkGateCases>,
  projection: Projection,
  exits: z.infer<typeof OwnerExitsSchema>,
  { input, launch }: Awaited<ReturnType<typeof launchPins>>,
  initialUnix: string,
  observedAt: string,
) {
  const planner = exits.mandates[0].mandate.planner;
  const sold = [0n, 0n, 0n],
    recovered = [0n, 0n, 0n];
  const legs = [],
    failures = [],
    mandates = [];
  let terminal = 0n,
    observed = 0n,
    receiptCount = 0;
  for (const [i, entry] of exits.mandates.entries()) {
    const m = verifyMandate(entry.mandate, launch.config.registry);
    const name = names[i];
    const { durationSeconds, ...terms } = projection.templates[name];
    const { expiresAtUnixSeconds, ...actual } = m.terms;
    assert.equal(m.owner, input.testReserveOwner);
    assert.equal(m.recipient, m.owner);
    assert.equal(m.planner, planner);
    assert.equal(m.address, setup[i].mandate);
    assert.deepEqual(actual, terms);
    // The draft clock read is not exported. Reject an impossible one-hour
    // window without treating the audit timestamp as the creation time.
    const impliedDraft = BigInt(expiresAtUnixSeconds) - BigInt(durationSeconds);
    assert(
      impliedDraft >= BigInt(initialUnix) &&
        impliedDraft <= BigInt(Math.floor(Date.parse(observedAt) / 1000)),
    );
    const target = BigInt(terms.target),
      limit = target + BigInt(terms.surplus);
    const spent = [0n, 0n, 0n];
    let raised = 0n,
      sequence = 0n;
    for (const [n, row] of rows.entries()) {
      if (row.mandate !== m.address) continue;
      const { receipt, signature, slot, name: probe } = row;
      assert(raised < target);
      if (!receipt) {
        failures.push({
          probe,
          signature,
          slot,
          error: row.observedError,
          successfulSwapCpis: row.successfulSwapCpis,
          credited: "0",
        });
        continue;
      }
      receiptCount++;
      assert.equal(receipt.sequenceBefore, String(sequence));
      sequence++;
      assert.equal(receipt.raisedBefore, String(raised));
      for (const [j, leg] of receipt.legs.entries()) {
        assert(raised < target, "Execution continued after target");
        const q = projection.projection[n].quotedLegs[j];
        const s = leg.sourceIndex;
        raised += BigInt(leg.credit);
        spent[s] += BigInt(leg.debit);
        sold[s] += BigInt(leg.debit);
        observed += BigInt(leg.credit);
        assert(raised <= limit && spent[s] <= BigInt(terms.caps[s]));
        legs.push({
          probe,
          signature,
          slot,
          sourceIndex: s,
          debit: leg.debit,
          minOut: row.params.legs[j].minOut,
          projectedTradeFee: q.tradeFee,
          projectedNet: q.netOut,
          credited: leg.credit,
          difference: String(BigInt(leg.credit) - BigInt(q.netOut)),
        });
      }
      assert.equal(receipt.raisedAfter, String(raised));
      assert.equal(receipt.kind === "complete", raised >= target);
      if (receipt.legs.length < row.params.legs.length)
        assert(raised >= target);
    }
    assert.equal(Boolean(entry.cancellation), name === "patient");
    assert.deepEqual(m.accounting, {
      lifecycle: raised < target ? "cancelled" : "completed",
      sequence: String(sequence),
      spent: spent.map(String),
      raised: String(raised),
    });
    terminal += BigInt(m.accounting.raised);
    for (const s of SOURCE_INDICES) {
      const r = entry.recoveries[s];
      assert.equal(r.sourceIndex, s);
      assert.equal(BigInt(r.returned) + spent[s], BigInt(terms.caps[s]));
      recovered[s] += BigInt(r.returned);
    }
    mandates.push({
      name,
      address: m.address,
      target: terms.target,
      raised: m.accounting.raised,
      templateDurationSeconds: durationSeconds,
      expiresAtUnixSeconds,
    });
  }
  assert.deepEqual(sold.map(String), projection.sold);
  assert.deepEqual(recovered.map(String), projection.recoverable);
  assert.equal(String(observed), projection.projectedCredit);
  assert.equal(terminal, observed);
  assert.equal(legs.length, 7);
  assert.equal(failures.length, 4);
  const stop = rows.at(-1)!;
  assert(
    stop.receipt &&
      stop.receipt.legs.length === 1 &&
      stop.params.legs.length === 2,
  );
  return {
    prefixStop: {
      before: stop.receipt.raisedBefore,
      after: stop.receipt.raisedAfter,
      skipped: stop.params.legs[1],
    },
    projectedCredit: projection.projectedCredit,
    observedCredit: String(observed),
    terminalCredit: String(terminal),
    receiptCount,
    legs,
    failures,
    mandates,
    sold: sold.map(String),
    recovered: recovered.map(String),
  };
}
