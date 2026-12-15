/** Finalized history for the three manual probes. Requires no journal or keys. */
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
  DEVNET_GENESIS_HASH,
  LaunchBudgetSchema,
  SOURCE_INDICES,
  distinct,
  type DevnetConfig,
  type LaunchBudget,
} from "@foliocash/contracts";
import {
  buildExecuteBatchInstruction,
  buildTransaction,
  decodeTransaction,
  deriveAta,
  DevnetRpc,
  verifyLookupTableAccount,
  verifyMandate,
  verifyRegistry,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { readLaunch } from "@foliocash/service-auth";
import { costsSchema } from "./bootstrap/audit";
import { ensure, json } from "./evidence/files";
import { checkDemoCosts, fixedVaultHistory } from "./evidence/fixed-vaults";
import {
  finalizedJourneyRegistry,
  replayProbeCustody,
} from "./evidence/journey";
import { checkGateCases } from "./evidence/local";
import { OwnerExitsSchema } from "./evidence/observed-fills";
import {
  checkExecutionEffects,
  checkTrace,
  CPMM_SHA256,
  measurements,
  resultFor,
  type Confirmed,
} from "./program-tests/gate-evidence";
import {
  campaignHash,
  cases,
  checkMandate,
  GateInput,
} from "./program-tests/gate-input";

// Public identities of the historical campaign only. A digest of the approved
// setup signatures also binds the owner, planner, funding and signed legs.
const payer = "5ocX3RcFhvLVurFWWyDcsWrQeSstC9xjkXS67whqugmG";
const fundingSignature =
  "611pzhrMFUDSQS2tirQDjhhkuvB3sZRmjM8kSFoL538YtbUPs83tapCadF1cQWKVv9YAjxrsAWxYuYx1NmU3txbc";
const approval =
  "5fbe48c81469ba658bd4da2c8e47d326cdeec6a952a5cf20406da3fd686fbaa5";
const names = ["patient", "completeOnly", "prefix"] as const;
const shape = z.object({
  accountCount: z.int().positive(),
  lookupTable: z.boolean(),
});

/** Check references and derive native deltas, without claiming finality. */
export function ownerExitPlan(
  config: DevnetConfig,
  budget: LaunchBudget,
  costs: unknown,
  execution: unknown,
  rawExits: unknown,
) {
  const r = verifyRegistry(config.registry);
  const b = LaunchBudgetSchema.parse(budget);
  const c = costsSchema.parse(costs);
  const exits = OwnerExitsSchema.parse(rawExits);
  const table = r.clientMetadata?.lookupTableAddress;
  ensure(
    table &&
      config.genesisHash === DEVNET_GENESIS_HASH &&
      b.registryHash === r.registryHash &&
      b.planner === config.planner &&
      exits.programAddress === r.programAddress &&
      exits.registryHash === r.registryHash,
    "PROBE_LAUNCH",
  );
  const report = z
    .object({
      status: z.literal("verified"),
      network: z.literal("devnet"),
      genesisHash: z.literal(DEVNET_GENESIS_HASH),
      registryHash: z.literal(r.registryHash),
      executable: z.object({
        address: z.literal(r.programAddress),
        upgradeAuthority: z.literal(b.upgradeAuthority),
      }),
      cpmm: z.object({ sha256: z.literal(CPMM_SHA256) }),
      lookupTable: z.literal(table),
      approvalSha256: z.literal(approval),
      reservedLamports: z.literal("80000"),
      setup: z.array(shape).length(3),
      rows: z.array(shape).length(8),
    })
    .parse(execution);
  const { setup, rows } = checkGateCases(execution);
  const { owner, planner } = exits.mandates[0].mandate;
  const input = GateInput.parse({
    version: 1,
    genesisHash: report.genesisHash,
    registryHash: r.registryHash,
    programAddress: r.programAddress,
    owner,
    planner,
    relayer: payer,
    fundingSignature,
    budgetLamports: report.reservedLamports,
    maxFeeLamports: "10000",
    mandates: Object.fromEntries(
      names.map((name, i) => [
        name,
        { address: setup[i].mandate, creation: setup[i].signature },
      ]),
    ),
    legs: Object.fromEntries(
      rows
        .filter((x) => x.name !== "stale")
        .map((x) => [x.name, x.params.legs]),
    ),
  });
  ensure(campaignHash(input) === approval, "PROBE_APPROVAL");
  const fee = BigInt(c.baseFee),
    ata = BigInt(c.ata),
    rent = BigInt(c.mandate);
  const cap = 3n * BigInt(b.lifecycleLamports),
    relayerFees = BigInt(rows.length) * 2n * fee;
  const gross = 3n * rent + 10n * ata + 13n * fee,
    refund = 9n * ata;
  ensure(
    c.lifecycleLamports === b.lifecycleLamports &&
      gross === 11595850n &&
      refund === 6790275n &&
      gross <= cap &&
      cap === 19905075n &&
      relayerFees === BigInt(report.reservedLamports) &&
      2n * fee === BigInt(input.maxFeeLamports),
    "PROBE_BUDGET",
  );
  const effects = new Map<string, Map<string, bigint>>();
  let previous = BigInt(c.contextSlot);
  for (const [i, entry] of setup.entries()) {
    ensure(
      BigInt(entry.slot) > previous &&
        entry.bytes === 899 &&
        !report.setup[i].lookupTable &&
        report.setup[i].accountCount === 20 &&
        BigInt(entry.feeLamports) === fee,
      "PROBE_SETUP",
    );
    previous = BigInt(entry.slot);
  }
  for (const [i, row] of rows.entries()) {
    const spec = cases[i],
      hashSlot = BigInt(row.params.validUntilSlot) - 75n;
    ensure(
      previous <= BigInt(row.preSlot) &&
        BigInt(row.preSlot) <= hashSlot &&
        hashSlot <= BigInt(row.slot) &&
        (i === 0 ||
          row.mandate !== rows[i - 1].mandate ||
          row.preStateDigest === rows[i - 1].postStateDigest) &&
        report.rows[i].lookupTable === (row.params.legs.length === 3) &&
        row.params.kind === spec.kind &&
        row.params.expectedSequence ===
          (spec.name === "stale" ? "0" : spec.sequence) &&
        equal(
          row.params.legs,
          input.legs[spec.name === "stale" ? "patientOne" : spec.name],
        ) &&
        BigInt(row.feeLamports) === 2n * fee,
      "PROBE_SEQUENCE",
    );
    previous = BigInt(row.postSlot);
  }
  const flows = exits.mandates.map(
    ({ mandate, cancellation, recoveries }, i) => {
      const m = verifyMandate(mandate, r);
      checkMandate(input, names[i], m);
      const vaults = r.sources.map((s) => deriveAta(m.address, s.mint));
      // All three owner setups predate the first fill. Only the first
      // creates the shared payout ATA. The nine vault ATAs are unique.
      const deposits = new Map<string, bigint>([
        [m.address, rent],
        [owner, -(rent + (i === 0 ? 4n : 3n) * ata + fee)],
      ]);
      for (const v of vaults) deposits.set(v, ata);
      if (i === 0) deposits.set(m.recipientAta, ata);
      effects.set(setup[i].signature, deposits);
      const fills = rows.flatMap((row) =>
        row.mandate === m.address && row.receipt ? [row.receipt] : [],
      );
      ensure(
        Boolean(cancellation) === (i === 0) &&
          m.accounting.lifecycle === (i === 0 ? "cancelled" : "completed") &&
          m.accounting.sequence === String(fills.length) &&
          m.accounting.raised === fills.at(-1)?.raisedAfter,
        "PROBE_TERMINAL",
      );
      if (cancellation) {
        ensure(BigInt(cancellation.slot) > previous, "PROBE_CANCEL_ORDER");
        previous = BigInt(cancellation.slot);
        effects.set(cancellation.signature, new Map([[owner, -fee]]));
      }
      const sold = [0n, 0n, 0n];
      for (const fill of fills)
        for (const leg of fill.legs) sold[leg.sourceIndex] += BigInt(leg.debit);
      for (const j of SOURCE_INDICES) {
        const rec = recoveries[j];
        ensure(
          rec.sourceIndex === j &&
            BigInt(rec.slot) > previous &&
            BigInt(m.accounting.spent[j]) === sold[j] &&
            sold[j] + BigInt(rec.returned) === BigInt(m.terms.caps[j]),
          "PROBE_RETURN",
        );
        previous = BigInt(rec.slot);
        effects.set(
          rec.signature,
          new Map([
            [owner, ata - fee],
            [vaults[j], -ata],
          ]),
        );
      }
      const { signature, slot, bytes, signatures } = setup[i];
      return {
        mandate: m.address,
        setup: { signature, slot, bytes, signatures },
        fills,
        cancellation,
        recoveries,
        relayer: payer,
        maxAttemptFeeLamports: input.maxFeeLamports,
      };
    },
  );
  ensure(
    previous <= BigInt(exits.contextSlot) &&
      effects.size === 13 &&
      distinct([
        fundingSignature,
        ...effects.keys(),
        ...rows.map((row) => row.signature),
      ]),
    "PROBE_DUPLICATE_OR_STALE",
  );
  return {
    report,
    setup,
    rows,
    exits,
    flows,
    effects,
    owner,
    fee,
    rent,
    gross,
    refund,
    cap,
    relayerFees,
  };
}

function checkMeasurement(
  t: Confirmed,
  row:
    | ReturnType<typeof checkGateCases>["setup"][number]
    | ReturnType<typeof checkGateCases>["rows"][number],
  layout: z.infer<typeof shape>,
) {
  const { slot, bytes, signatures, feeLamports, computeUnits } = row;
  const actual = measurements(Buffer.from(t.transaction[0], "base64"), t);
  ensure(
    BigInt(computeUnits) <= 400000n &&
      equal(actual, {
        slot,
        bytes,
        signatures,
        feeLamports,
        computeUnits,
        ...layout,
      }),
    "PROBE_MEASUREMENT",
  );
}

export async function verifyOwnerExits(
  rpc: DevnetRpc,
  config: DevnetConfig,
  budget: LaunchBudget,
  costs: unknown,
  execution: unknown,
  rawExits: unknown,
) {
  const plan = ownerExitPlan(config, budget, costs, execution, rawExits);
  const {
    report,
    setup,
    rows,
    exits,
    flows,
    effects,
    owner,
    fee,
    rent,
    gross,
    refund,
    cap,
    relayerFees,
  } = plan;
  const r = await finalizedJourneyRegistry(rpc, config, exits.contextSlot);
  const table = await rpc.getAccount(report.lookupTable, {
    commitment: "finalized",
    minContextSlot: exits.contextSlot,
  });
  ensure(
    table && BigInt(table.contextSlot) >= BigInt(exits.contextSlot),
    "PROBE_TABLE",
  );
  const lookup = verifyLookupTableAccount(table, report.lookupTable);
  const confirmed = new Map<string, Confirmed>();
  for (const [i, flow] of flows.entries()) {
    const verified = await replayProbeCustody(rpc, r, budget, flow, {
      expected: exits.mandates[i].mandate,
      contextSlot: exits.contextSlot,
      mandateRent: rent,
      createsPayout: i === 0,
    });
    for (const [signature, t] of verified) {
      const deltas = effects.get(signature);
      if (deltas) {
        const keys = t.message.staticAccountKeys.map((k) => k.toBase58());
        ensure(
          keys[0] === owner && BigInt(t.meta.computeUnitsConsumed) <= 400000n,
          "PROBE_OWNER",
        );
        checkDemoCosts(t.meta, keys, deltas, fee);
      }
      confirmed.set(signature, t.raw);
    }
    checkMeasurement(
      confirmed.get(flow.setup.signature)!,
      setup[i],
      report.setup[i],
    );
  }
  ensure(
    [...effects.keys()].every((s) => confirmed.has(s)),
    "PROBE_MISSING_EXIT",
  );
  const histories = new Map(
    exits.mandates.map(({ mandate: m }) => [
      m.address,
      fixedVaultHistory(m, r),
    ]),
  );
  for (const [i, row] of rows.entries()) {
    const m = exits.mandates.find(
      (x) => x.mandate.address === row.mandate,
    )!.mandate;
    const { signature, params } = row;
    const t = row.receipt
      ? confirmed.get(signature)
      : await resultFor(rpc, signature);
    ensure(t, "PROBE_MISSING_HISTORY");
    if (!row.receipt) {
      const status = await rpc.getSignatureStatus(signature);
      ensure(
        status === null ||
          (status.confirmationStatus === "finalized" &&
            status.slot === row.slot &&
            equal(status.err, t.meta.err)),
        "PROBE_CONFLICTING_STATUS",
      );
      ensure(
        t.meta.loadedAddresses === undefined ||
          equal(t.meta.loadedAddresses, { writable: [], readonly: [] }),
        "PROBE_ROLLBACK_LOOKUPS",
      );
    }
    checkMeasurement(t, row, report.rows[i]);
    const bytes = Buffer.from(t.transaction[0], "base64");
    const { message } = decodeTransaction(bytes);
    const expected = buildTransaction({
      feePayer: payer,
      blockhash: message.recentBlockhash,
      instructions: [buildExecuteBatchInstruction(r, m, params)],
      computeUnitLimit: 400000,
      priorityFeeMicroLamports: 0n,
      lookupTable: params.legs.length === 3 ? lookup : undefined,
    });
    ensure(
      (await verifySignedTransaction(bytes, expected.message.serialize())) ===
        signature,
      "PROBE_SIGNATURE",
    );
    const event = checkTrace(
      cases[i],
      r.programAddress,
      t.meta.err,
      t.meta.logMessages,
    );
    checkExecutionEffects(t.meta, bytes, m, r, params, payer);
    histories.get(m.address)!.observe(t.meta, params, event);
  }
  for (const { mandate, recoveries } of exits.mandates)
    histories.get(mandate.address)!.finish(recoveries);
  return {
    status: "finalized",
    mandates: flows.length,
    ownerTransactions: effects.size,
    executionTransactions: rows.length,
    ownerGrossLamports: String(gross),
    ownerGrossCeiling: String(cap),
    ownerFeesLamports: String(fee * BigInt(effects.size)),
    ownerRefundLamports: String(refund),
    ownerNetLamports: String(gross - refund),
    relayerFeesLamports: String(relayerFees),
    returned: SOURCE_INDICES.map((j) =>
      String(
        flows.reduce((sum, f) => sum + BigInt(f.recoveries[j].returned), 0n),
      ),
    ),
  };
}

if (import.meta.main) {
  try {
    ensure(process.argv.length === 2, "INVALID_ARGUMENTS");
    const { config, budget, report } = await readLaunch(
      {
        FOLIOCASH_BOOTSTRAP_AUTHORITY:
          process.env.FOLIOCASH_BOOTSTRAP_AUTHORITY,
        FOLIOCASH_PROGRAM_ID: process.env.FOLIOCASH_PROGRAM_ID,
      },
      process.cwd(),
    );
    const result = await verifyOwnerExits(
      new DevnetRpc(process.env.SOLANA_RPC_URL ?? ""),
      config,
      budget,
      report.costs,
      json("artifacts/devnet/execution.json"),
      json("artifacts/devnet/owner-exits.json"),
    );
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error(
      JSON.stringify({
        status: "blocked",
        reason: "INVALID_OR_UNAVAILABLE_PROBE_HISTORY",
      }),
    );
    process.exitCode = 1;
  }
}
