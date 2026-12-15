import { programInputs } from "../program-tests/inputs";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import {
  ComputeBudgetProgram,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
} from "@solana/web3.js";
import { z } from "zod";
import {
  AddressSchema as address,
  CPMM_PROGRAM,
  SYSTEM_PROGRAM,
  DEVNET_GENESIS_HASH,
  ExecuteBatchParamsSchema,
  ExecutionReceiptSchema as receipt,
  FloorRatioSchema,
  HashSchema as hash,
  MandateViewSchema,
  SignatureSchema as signature,
  PositiveU64Schema as positive,
  PolicyModeSchema as mode,
  U64Schema as u64,
  I64Schema,
  SOURCE_INDICES,
  ATA_PROGRAM,
  CPMM_AUTHORITY,
  TOKEN_PROGRAM,
  ownerGrant,
  registryPayloadHash,
  type RegistryPayload,
  STARTER_AMOUNTS,
  triple,
} from "@foliocash/contracts";
import {
  MAX_TRANSACTION_BYTES,
  deriveAta,
  minimumReceipt,
  registryPda,
  verifyMandate,
} from "@foliocash/sdk";
import { CPMM_SHA256 } from "../program-tests/gate-evidence";
import { allocations } from "../bootstrap/input";
import { feeConfig } from "../bootstrap/funding";
import { LABELS, metadataAddress } from "../bootstrap/mints";
import { poolBinding } from "../bootstrap/pools";
import { LOADER_V3, programDataAddress } from "../bootstrap/loader";

const slot = positive;
const bytes = z.int().positive().max(MAX_TRANSACTION_BYTES);
const finalized = z.literal("finalized");
const yes = z.literal(true);
const zero = z.literal(0);
const empty = triple(z.null());
const hashes = z.record(z.string(), hash);
const local = z.object({
  genesis: address.refine((v) => v !== DEVNET_GENESIS_HASH),
  scope: z
    .string()
    .regex(/validator/i)
    .regex(/synthetic|injected/i),
});
const checked = local.extend({
  checkedAt: z.iso.datetime(),
  programHash: hash,
  cpmmHash: z.literal(CPMM_SHA256),
});
const measurement = z.object({
  signature,
  bytes,
  signatures: z.int().positive(),
  computeUnits: positive,
  feeLamports: positive,
});
const identities = (rows: { signature: string }[]) => {
  assert.equal(
    new Set(rows.map((r) => r.signature)).size,
    rows.length,
    "Reused transaction signature",
  );
};
const swaps = z.int().min(0).max(3);
function chronological(slots: string[]) {
  for (let i = 1; i < slots.length; i++)
    assert(
      BigInt(slots[i]) >= BigInt(slots[i - 1]),
      "Transaction history out of order",
    );
}
/** Cross-check the operator rehearsal without the deleted keys or ledger.
 * The two stages use different payers because local validator rent differs
 * from the unsigned funding estimate. A buffer refund reduces the last debit. */
export function deploymentEvidence(input: unknown) {
  const credit = (role: string, amount: string) =>
    z.strictObject({
      role: z.literal(role),
      address,
      lamports: z.literal(amount),
    });
  const d = local
    .extend({
      scope: z.literal(
        "Local validator · synthetic ledger, fixture program and separate disposable upload payer",
      ),
      checkedAt: z.iso.datetime(),
      programHash: hash,
      validatorSha256: hash.refine((v) => !/^0+$/.test(v)),
      funding: z.strictObject({
        status: finalized,
        signature,
        slot,
        submissions: z.literal(1),
        resumed: yes,
        feeLamports: z.literal("5000"),
        debitLamports: positive,
        payerAfterLamports: positive,
        credits: z.tuple([
          credit("upgradeAuthority", "350000000"),
          credit("bootstrapAuthority", "720000000"),
          credit("liquidityAuthority", "500000000"),
        ]),
        grantAfterLamports: z.literal("0"),
        relayerAfterLamports: z.literal("0"),
      }),
      upload: z.strictObject({
        status: finalized,
        roles: z.strictObject({
          program: address,
          authority: address,
          buffer: address,
        }),
        programData: address,
        activationSlot: slot,
        executableBytes: z
          .int()
          .positive()
          .max(10485760 - 45),
        programDataBytes: z.int().positive(),
        bufferClosed: yes,
        interruptedAfter: z.tuple([signature, signature]),
        submissions: z.int().positive(),
        transportAttempts: z.int().positive(),
        droppedThenDelivered: signature,
        expiredUndelivered: signature,
        accountRent: positive,
        bufferRent: positive,
        networkFees: positive,
        observedDebitLamports: positive,
        rows: z
          .array(
            z.strictObject({
              name: z.string(),
              slot,
              signature,
              debitLamports: positive,
              bytes,
              signatures: z.int().positive(),
              attempts: z.int().min(1).max(4),
            }),
          )
          .min(3),
      }),
    })
    .strict()
    .parse(input);
  const { funding: f, upload: u } = d;
  const principal = f.credits.reduce((sum, c) => sum + BigInt(c.lamports), 0n);
  assert.equal(BigInt(f.debitLamports), principal + BigInt(f.feeLamports));
  assert.equal(
    BigInt(f.debitLamports) + BigInt(f.payerAfterLamports),
    2000000000n,
  );
  const keys = [...f.credits.map((c) => c.address), ...Object.values(u.roles)];
  const reserved = [
    SYSTEM_PROGRAM,
    TOKEN_PROGRAM,
    ATA_PROGRAM,
    CPMM_PROGRAM,
    CPMM_AUTHORITY,
    LOADER_V3.toBase58(),
    ComputeBudgetProgram.programId.toBase58(),
    SYSVAR_CLOCK_PUBKEY.toBase58(),
    SYSVAR_RENT_PUBKEY.toBase58(),
    u.programData,
  ];
  assert.equal(
    new Set([...keys, ...reserved]).size,
    keys.length + reserved.length,
  );
  assert(keys.every((k) => PublicKey.isOnCurve(k)));
  assert.equal(u.programData, programDataAddress(u.roles.program).toBase58());
  assert.equal(u.programDataBytes, u.executableBytes + 45);
  // Compare the two independently observed rent amounts on this synthetic
  // ledger. The buffer has a 37-byte header. Each account adds 128 bytes.
  const bufferSize = BigInt(128 + 37 + u.executableBytes);
  const rate = BigInt(u.bufferRent) / bufferSize;
  assert.equal(BigInt(u.bufferRent), rate * bufferSize);
  assert.equal(
    BigInt(u.accountRent),
    rate * BigInt(128 + 36 + 128 + u.programDataBytes),
  );
  assert.equal(u.rows.length, Math.ceil(u.executableBytes / 960) + 2);
  assert.equal(u.submissions, u.rows.length);
  assert.equal(
    u.transportAttempts,
    u.rows.reduce((n, r) => n + r.attempts, 0),
  );
  assert.equal(u.rows[3]?.name, "write-1920");
  assert.equal(u.rows[3].signature, u.droppedThenDelivered);
  assert(u.rows[3].attempts >= 2);
  assert.deepEqual(
    u.interruptedAfter,
    u.rows.slice(0, 2).map((r) => r.signature),
  );
  identities([f, ...u.rows, { signature: u.expiredUndelivered }]);
  let previous = BigInt(f.slot),
    total = 0n,
    fees = 0n;
  for (const [i, row] of u.rows.entries()) {
    const first = i === 0,
      last = i === u.rows.length - 1;
    const offset = (i - 1) * 960;
    assert.equal(
      row.name,
      first ? "initialize" : last ? "deploy" : "write-" + offset,
    );
    assert(BigInt(row.slot) > previous);
    previous = BigInt(row.slot);
    assert.equal(row.signatures, first || last ? 2 : 1);
    // Signed legacy layout with both compute-budget instructions. The
    // compact length uses one byte for payloads shorter than 128 bytes.
    const chunk = Math.min(960, u.executableBytes - offset);
    const length = first
      ? 412
      : last
        ? 554
        : 271 + Number(chunk + 16 >= 128) + chunk;
    assert.equal(row.bytes, length);
    const fee = BigInt(row.signatures) * 5000n;
    fees += fee;
    const rent = first
      ? BigInt(u.bufferRent)
      : last
        ? BigInt(u.accountRent) - BigInt(u.bufferRent)
        : 0n;
    assert.equal(BigInt(row.debitLamports), fee + rent);
    total += BigInt(row.debitLamports);
  }
  assert.equal(String(previous), u.activationSlot);
  assert.equal(String(fees), u.networkFees);
  assert.equal(String(total), u.observedDebitLamports);
  assert.equal(total, BigInt(u.accountRent) + fees);
  return d;
}
// Local validators have a 5,000 lamport base fee and these harnesses all use
// zero priority fees. A failed submission still pays for every signature.
function localFee(row: z.infer<typeof measurement>, count: number) {
  assert.equal(row.signatures, count);
  assert.equal(BigInt(row.feeLamports), 5000n * BigInt(count));
}
const errors = [null, "6110", "6128", "6005", "6113", null, null, null];
const attempts = [
  "patientOne",
  "stale",
  "completeShortfall",
  "laterFailure",
  "modeRejected",
  "completeThree",
  "patientTwo",
  "completePrefix",
] as const;
const actions = [
  "patient-partial",
  "fresh-stale-sequence",
  "complete-shortfall",
  "second-dex-failure",
  "partial-mode-rejected",
  "complete-three",
  "patient-two",
  "complete-prefix",
];
const successfulCpis = [1, 0, 2, 1, 0, 3, 2, 1];
const setup = measurement.extend({
  signatures: z.literal(1),
  mandate: address,
  slot,
});
const gateRow = measurement.extend({
  name: z.string(),
  mandate: address,
  slot,
  signatures: z.literal(2),
  observedError: z.string().nullable(),
  preStateDigest: hash,
  postStateDigest: hash,
  successfulSwapCpis: swaps,
  preSlot: u64,
  postSlot: u64,
  params: ExecuteBatchParamsSchema,
  receipt: receipt.nullable(),
});

// Shared checks for the two distinct sources of execution evidence. A real
// campaign additionally requires independent verification against RPC history.
export function checkGateCases(input: unknown) {
  const data = z
    .object({
      setup: z.array(setup).length(3),
      rows: z.array(gateRow).length(8),
    })
    .parse(input);
  identities([...data.setup, ...data.rows]);
  assert.equal(new Set(data.setup.map((r) => r.mandate)).size, 3);
  assert.deepEqual(
    data.rows.map((x) => x.name),
    [...attempts],
  );
  for (const [i, r] of data.rows.entries()) {
    const initial = data.setup[i < 4 ? 0 : i < 6 ? 1 : 2];
    assert.equal(r.mandate, initial.mandate);
    assert(BigInt(initial.slot) < BigInt(r.slot));
    assert(
      BigInt(r.preSlot) <= BigInt(r.slot) &&
        BigInt(r.slot) <= BigInt(r.postSlot),
    );
    assert.equal(r.observedError, errors[i]);
    assert.equal(r.successfulSwapCpis, successfulCpis[i]);
    assert.equal(r.preStateDigest === r.postStateDigest, !!errors[i]);
    assert(BigInt(r.slot) <= BigInt(r.params.validUntilSlot));
    if (errors[i]) {
      assert.equal(r.receipt, null);
      continue;
    }
    const result = r.receipt;
    assert(
      result &&
        result.signature === r.signature &&
        result.slot === r.slot &&
        result.mandate === r.mandate &&
        result.kind === r.params.kind &&
        result.sequenceBefore === r.params.expectedSequence &&
        result.legs.length === r.successfulSwapCpis,
    );
    for (const [n, leg] of result.legs.entries()) {
      const terms = r.params.legs[n];
      assert(
        terms &&
          leg.sourceIndex === terms.sourceIndex &&
          leg.debit === terms.amountIn &&
          BigInt(leg.credit) >= BigInt(terms.minOut),
      );
    }
  }
  const [
    partial,
    stale,
    shortfall,
    failure,
    modeRejection,
    complete,
    pair,
    prefix,
  ] = data.rows;
  assert.equal(partial.receipt?.kind, "partial");
  assert.equal(stale.params.expectedSequence, partial.params.expectedSequence);
  assert.equal(shortfall.params.kind, "complete");
  assert.equal(
    shortfall.params.expectedSequence,
    partial.receipt?.sequenceAfter,
  );
  assert.equal(failure.params.expectedSequence, partial.receipt?.sequenceAfter);
  assert.equal(modeRejection.params.kind, "partial");
  assert.equal(complete.receipt?.kind, "complete");
  assert.equal(pair.receipt?.kind, "partial");
  assert.equal(prefix.receipt?.kind, "complete");
  assert.equal(prefix.receipt?.raisedBefore, pair.receipt?.raisedAfter);
  assert.equal(prefix.receipt?.sequenceBefore, pair.receipt?.sequenceAfter);
  assert(prefix.params.legs.length > prefix.successfulSwapCpis);
  return data;
}

export function programEvidence(input: unknown) {
  const d = local
    .extend({
      localProgramSha256: hash,
      validatorSha256: hash,
      devnetCpmmSha256: z.literal(CPMM_SHA256),
      observedAt: z.iso.datetime(),
      program: z.object({
        sha256: hash,
        bootstrapAuthority: z.literal(
          "9C6hybhQ6Aycep9jaUnP6uL9ZYvDjUp1aSkFWPUFJtpj",
        ),
        fixture: yes,
        bytes: z.int().positive(),
        toolchain: z.strictObject({
          bun: z.literal("1.4.5"),
          rustc: z.string().regex(/^rustc 1\.100\.1 /),
          builder: z.literal("cargo-build-sbf 4.6.0"),
          sbfRust: z.string().regex(/^rustc 1\.95\.0-dev /),
          validator: z.literal("solana-test-validator 4.5.0"),
          validatorSha256: hash.refine((v) => !/^0+$/.test(v)),
        }),
        sourceSha256: hashes,
      }),
      cpmm: z.object({
        devnetProgram: z.literal(CPMM_PROGRAM),
        devnetGenesis: z.literal(DEVNET_GENESIS_HASH),
        sha256: z.literal(CPMM_SHA256),
      }),
      mollusk: z.object({
        passed: z.int().min(22),
        suites: z.record(z.string(), z.int().positive()),
        capacity: z.array(
          z.object({ legs: z.int(), execute: positive, actualCash: positive }),
        ),
      }),
      gateSelfTest: z.object({
        localProgramSha256: hash,
        validatorSha256: hash,
        devnetCpmmSha256: z.literal(CPMM_SHA256),
        genesis: address.refine((g) => g !== DEVNET_GENESIS_HASH),
        readOnlyAudit: yes,
        reconciledLostAcknowledgement: yes,
        restartedWithUnknownOutcome: yes,
        rejectedAlteredSignedIntent: yes,
        rejectedStaleJournal: yes,
        auditedAfterRecoveryAndCli: yes,
        rows: z.unknown(),
        setup: z.unknown(),
      }),
      rows: z
        .array(
          measurement.extend({
            name: z.string(),
            localSlot: slot,
            lookupTable: z.boolean(),
            receiptVerified: z.boolean().optional(),
            expectedError: z.string().nullable(),
            successfulSwapCpis: swaps,
            credited: z.array(positive),
            preStateDigest: hash.optional(),
            postStateDigest: hash.optional(),
          }),
        )
        .length(25),
    })
    .parse(input);
  assert.equal(d.program.sha256, d.localProgramSha256);
  assert.equal(d.program.sha256, d.gateSelfTest.localProgramSha256);
  assert.equal(d.program.toolchain.validatorSha256, d.validatorSha256);
  assert.equal(
    d.program.toolchain.validatorSha256,
    d.gateSelfTest.validatorSha256,
  );
  assert.deepEqual(Object.keys(d.mollusk.suites).sort(), [
    "accounts",
    "capacity",
    "execution",
    "lifecycle",
    "recovery",
    "rollback",
  ]);
  assert.equal(
    Object.values(d.mollusk.suites).reduce((n, m) => n + m, 0),
    d.mollusk.passed,
  );
  assert.deepEqual(
    d.mollusk.capacity.map((c) => c.legs),
    [1, 2, 3],
  );
  assert(
    Object.keys(d.program.sourceSha256).includes(
      "tools/devnet-execution-gates.ts",
    ),
  );
  assert.deepEqual(Object.keys(d.program.sourceSha256).sort(), programInputs());
  const gate = checkGateCases(d.gateSelfTest);
  identities(d.rows);
  for (const s of gate.setup) {
    localFee(s, 1);
    assert.equal(s.bytes, 899);
  }
  chronological([...gate.setup, ...gate.rows].map((r) => r.slot));
  chronological(d.rows.map((r) => r.localSlot));
  const returns = (m: string) =>
    SOURCE_INDICES.map((i) => "recover-" + m + "-" + i);
  assert.deepEqual(
    d.rows.map((r) => r.name),
    [
      "create-table",
      "extend-table-0",
      "extend-table-16",
      "initialize",
      "fund-patient",
      ...actions.slice(0, 4),
      "cancel",
      ...returns("patient"),
      "fund-complete_only",
      ...actions.slice(4, 6),
      ...returns("complete_only"),
      "fund-patient",
      ...actions.slice(6),
      ...returns("patient"),
    ],
  );
  for (const r of d.rows) {
    const sale = actions.includes(r.name);
    localFee(r, sale ? 2 : 1);
    assert.equal(r.lookupTable, sale || r.name === "initialize");
    if (sale) continue;
    assert.equal(r.expectedError, null);
    assert.equal(r.successfulSwapCpis, 0);
    assert.deepEqual(r.credited, []);
    if (r.name.startsWith("fund-")) assert.equal(r.bytes, 931);
  }
  assert.equal(d.rows.filter((r) => r.receiptVerified).length, 4);
  assert.equal(d.rows.filter((r) => r.expectedError).length, 4);
  for (const [i, name] of actions.entries()) {
    const r = d.rows.find((x) => x.name === name);
    assert(r && r.preStateDigest && r.postStateDigest);
    assert.equal(r.expectedError, errors[i]);
    assert.equal(r.successfulSwapCpis, successfulCpis[i]);
    assert.equal(r.preStateDigest === r.postStateDigest, !!errors[i]);
    assert.equal(r.credited.length, errors[i] ? 0 : successfulCpis[i]);
    assert.equal(!!r.receiptVerified, !errors[i]);
    if (!errors[i])
      assert.deepEqual(
        r.credited,
        gate.rows[i].receipt?.legs.map((l) => l.credit),
      );
  }
  return d;
}

export function bootstrapEvidence(input: unknown) {
  const d = checked
    .extend({
      metadataHash: z.literal(
        "bb0842f6d5740eabe8f9fb3b723b9ecd89cadf9f48ef9ad6a9dc6cfa8a9658e4",
      ),
      registry: address,
      registryHash: hash,
      lookupTable: address,
      allocation: z.unknown(),
      mints: z
        .array(
          z.object({
            address,
            decimals: z.literal(6),
            supply: positive,
            mintAuthority: z.null(),
            freezeAuthority: z.null(),
            metadata: address,
            name: z.string(),
            symbol: z.string(),
          }),
        )
        .length(4),
      initialPools: triple(
        z.object({
          pool: address,
          sourceReserve: positive,
          settlementReserve: positive,
          sourceTokenIndex: z.union([z.literal(0), z.literal(1)]),
        }),
      ),
      lps: triple(
        z.object({
          lpMint: address,
          lpOwner: address,
          address,
          amount: positive,
        }),
      ),
      costs: z.object({
        baseFee: z.literal("5000"),
        ata: positive,
        mandate: positive,
        walletRent: positive,
        alt: positive,
        metadataRent: positive,
        lifecycleLamports: positive,
        grantLamports: positive,
        grantFeeAndRentLamports: positive,
      }),
      rows: z
        .array(
          measurement.extend({
            name: z.string(),
            state: finalized,
            slot,
            cost: positive,
            actualSignerDebitLamports: positive,
          }),
        )
        .length(21),
      funding: z.object({
        estimatedCombinedDebit: positive,
        signatureCount: z.literal(36),
        lookupBytes: z.literal(792),
        lookupRentLamports: positive,
        metadataCosts: z
          .array(
            z.object({
              bytes: z.literal(607),
              rentLamports: positive,
              feeLamports: z.literal("10000000"),
              totalLamports: positive,
            }),
          )
          .length(4),
        networkFeeLamports: positive,
        bootstrapDebitLamports: positive,
        liquidityDebitLamports: positive,
        issuerDebitLamports: z.literal("0"),
      }),
      totals: z.object({
        finalized: z.literal(21),
        broadcasts: z.literal(21),
        signerDebitLamports: positive,
        limitLamports: positive,
      }),
      treasury: z.object({
        fullyFunded: yes,
        remainingClaimCapacityByBalance: z.literal("50"),
        sourceBalances: triple(positive),
        nativeLamports: positive,
        grantTreasury: address,
        relayer: address,
        relayerLamports: positive,
        minimumRetainedPerWallet: positive,
      }),
      relayerLimit: positive,
      journalReplay: z.object({
        droppedReply: signature,
        missingStatuses: z.int().positive(),
        extraBroadcasts: zero,
      }),
      holderBurn: z.object({
        signature,
        slot,
        state: finalized,
        amount: z.literal("1"),
        mint: address,
        supplyAfter: positive,
        postAuditFinalized: z.literal(21),
      }),
    })
    .parse(input);
  identities([...d.rows, d.holderBurn]);
  chronological([...d.rows, d.holderBurn].map((r) => r.slot));
  for (const [i, r] of d.rows.entries())
    localFee(r, i < 16 && i !== 11 ? 2 : 1);
  const allocation = allocations({
    claimLimit: "50",
    testReservePerSource: "5000000000",
  });
  assert.deepEqual(d.allocation, allocation);
  const settlement = d.mints[3];
  const roles = [
    d.registry,
    d.lookupTable,
    d.treasury.grantTreasury,
    d.treasury.relayer,
    d.lps[0].lpOwner,
    ...d.mints.flatMap((m) => [m.address, m.metadata]),
  ];
  assert.equal(new Set(roles).size, roles.length);
  for (const [i, mint] of d.mints.entries()) {
    assert.equal(mint.name, LABELS[i].name);
    assert.equal(mint.symbol, LABELS[i].symbol);
    assert.equal(
      mint.supply,
      (allocation.sources[i] ?? allocation.settlement).supply,
    );
    assert.equal(
      mint.metadata,
      metadataAddress(new PublicKey(mint.address)).toBase58(),
    );
  }
  const markets = SOURCE_INDICES.map((i) =>
    poolBinding(
      new PublicKey(d.mints[i].address),
      new PublicKey(settlement.address),
      new PublicKey(feeConfig(0)),
    ),
  );
  assert.equal(
    d.registryHash,
    registryPayloadHash({
      version: 1,
      network: "devnet",
      tokenProgram: TOKEN_PROGRAM,
      associatedTokenProgram: ATA_PROGRAM,
      cpmmProgram: CPMM_PROGRAM,
      cpmmAuthority: CPMM_AUTHORITY,
      settlementMint: settlement.address,
      settlementDecimals: 6,
      sources: [markets[0].entry, markets[1].entry, markets[2].entry],
    }),
  );
  for (const i of SOURCE_INDICES) {
    const { entry, lpMint } = markets[i],
      pool = d.initialPools[i],
      lp = d.lps[i],
      source = allocation.sources[i];
    assert.equal(pool.pool, entry.pool);
    assert.equal(pool.sourceTokenIndex, entry.sourceTokenIndex);
    assert.equal(pool.sourceReserve, source.reserve);
    assert.equal(pool.settlementReserve, source.reserve);
    assert.equal(lp.lpMint, lpMint.toBase58());
    assert.equal(lp.lpOwner, d.lps[0].lpOwner);
    assert.equal(lp.address, deriveAta(lp.lpOwner, lp.lpMint));
    assert.equal(BigInt(lp.amount), BigInt(source.reserve) - 100n);
    assert.equal(d.treasury.sourceBalances[i], source.grants);
  }
  assert.equal(d.holderBurn.mint, d.mints[0].address);
  assert.equal(
    BigInt(d.holderBurn.supplyAfter) + BigInt(d.holderBurn.amount),
    BigInt(d.mints[0].supply),
  );
  const c = d.costs;
  assert.equal(c.walletRent, d.treasury.minimumRetainedPerWallet);
  assert.equal(c.alt, d.funding.lookupRentLamports);
  for (const metadata of d.funding.metadataCosts) {
    assert.equal(metadata.rentLamports, c.metadataRent);
    assert.equal(
      BigInt(metadata.totalLamports),
      BigInt(metadata.rentLamports) + BigInt(metadata.feeLamports),
    );
  }
  assert.equal(
    BigInt(c.lifecycleLamports),
    BigInt(c.mandate) + 7n * BigInt(c.ata) + 5n * BigInt(c.baseFee),
  );
  assert.equal(c.grantLamports, ownerGrant(c.lifecycleLamports));
  assert.equal(
    BigInt(c.grantFeeAndRentLamports),
    4n * BigInt(c.ata) + BigInt(c.baseFee),
  );
  assert.equal(
    BigInt(d.treasury.nativeLamports),
    50n * (BigInt(c.grantLamports) + BigInt(c.grantFeeAndRentLamports)) +
      BigInt(c.walletRent),
  );
  assert.equal(
    BigInt(d.rows[11].cost),
    BigInt(d.treasury.nativeLamports) +
      BigInt(d.treasury.relayerLamports) +
      BigInt(d.rows[11].feeLamports),
  );
  assert.deepEqual(
    d.rows.map((x) => x.name),
    [
      "mint-0",
      "supply-0",
      "mint-1",
      "supply-1",
      "mint-2",
      "supply-2",
      "mint-3",
      "supply-3",
      "pool-0",
      "pool-1",
      "pool-2",
      "prefund",
      "revoke-0",
      "revoke-1",
      "revoke-2",
      "revoke-3",
      "lookup-create",
      "lookup-extend-0",
      "lookup-extend-16",
      "lookup-freeze",
      "registry",
    ],
  );
  assert(d.rows.some((r) => r.signature === d.journalReplay.droppedReply));
  assert.equal(
    d.funding.signatureCount,
    d.rows.reduce((t, r) => t + r.signatures, 0),
  );
  assert(d.rows.every((r) => r.actualSignerDebitLamports === r.cost));
  assert.equal(d.totals.signerDebitLamports, d.funding.estimatedCombinedDebit);
  const debit = BigInt(d.totals.signerDebitLamports);
  assert.equal(
    debit,
    d.rows.reduce((t, r) => t + BigInt(r.actualSignerDebitLamports), 0n),
  );
  assert.equal(
    debit,
    BigInt(d.funding.bootstrapDebitLamports) +
      BigInt(d.funding.liquidityDebitLamports),
  );
  assert.equal(
    BigInt(d.funding.networkFeeLamports),
    d.rows.reduce((t, r) => t + BigInt(r.feeLamports), 0n),
  );
  assert(debit <= BigInt(d.totals.limitLamports));
  assert.equal(
    BigInt(d.treasury.minimumRetainedPerWallet) + BigInt(d.relayerLimit),
    BigInt(d.treasury.relayerLamports),
  );
  return d;
}

const progress = z.object({ stage: finalized, signature, slot });
const localFlow = z.object({
  mode,
  receipt,
  settlementBefore: u64,
  settlementAfter: positive,
  recoveredVaults: empty,
});

// These are the fixed setup instructions in the isolated journey harnesses.
// The service and worker protect B and C. The CLI protects C and approves B.
const patientCaps = ["100000000", "0", "0"] as const;
const cliPatientCaps = ["500000000", "500000000", "0"] as const;
const completeCaps = ["300000000", "300000000", "300000000"] as const;
const targets = ["750000000", "700000000"] as const;
const surplus = "7500000";
const floor = (cap: string) =>
  cap === "0" ? { num: "0", den: "1" } : { num: "9", den: "10" };
function remaining(
  caps: readonly string[],
  r: z.infer<typeof receipt>,
  i: number,
) {
  return (
    BigInt(caps[i]) -
    BigInt(r.legs.find((l) => l.sourceIndex === i)?.debit ?? "0")
  );
}
function verifyReceipts(
  flows: Pick<z.infer<typeof localFlow>, "mode" | "receipt">[],
  cli = false,
) {
  assert.deepEqual(
    flows.map((f) => f.mode),
    ["patient", "complete_only"],
  );
  assert.equal(new Set(flows.map((f) => f.receipt.mandate)).size, 2);
  identities(flows.map((f) => f.receipt));
  for (const [i, f] of flows.entries()) {
    const caps = i === 1 ? completeCaps : cli ? cliPatientCaps : patientCaps;
    const r = f.receipt;
    assert.equal(r.kind, i === 0 ? "partial" : "complete");
    assert.equal(r.raisedBefore, "0");
    assert.equal(r.sequenceBefore, "0");
    assert.equal(r.sequenceAfter, "1");
    assert.deepEqual(
      r.legs.map((l) => l.sourceIndex),
      i === 0 ? [0] : [0, 1, 2],
    );
    assert.equal(BigInt(r.raisedAfter) >= BigInt(targets[i]), i === 1);
    assert(BigInt(r.raisedAfter) <= BigInt(targets[i]) + BigInt(surplus));
    for (const leg of r.legs) {
      const cap = caps[leg.sourceIndex];
      assert(BigInt(leg.debit) <= BigInt(cap));
      assert(
        BigInt(leg.credit) >= BigInt(minimumReceipt(leg.debit, floor(cap))),
      );
    }
  }
}
function verifyEffects(d: z.infer<typeof localFlow>[], cli = false) {
  verifyReceipts(d, cli);
  assert.equal(d[0].settlementBefore, "0");
  assert.equal(d[1].settlementBefore, d[0].settlementAfter);
  for (const f of d)
    assert.equal(
      BigInt(f.receipt.raisedAfter),
      BigInt(f.settlementAfter) - BigInt(f.settlementBefore),
    );
}
// Reconstruct the disposable registry from the public genesis labels and Raydium
// derivations. Never trust a payout address or registry supplied by the report.
function browserRegistry() {
  const identity = (label: string) =>
    new PublicKey(
      createHash("sha256")
        .update("foliocash-local-only-" + label)
        .digest(),
    );
  const programAddress = identity("program").toBase58();
  const cash = identity("cash");
  const config = new PublicKey(feeConfig(1));
  const source = (index: number) =>
    poolBinding(identity("source" + index), cash, config).entry;
  const payload: RegistryPayload = {
    version: 1,
    network: "devnet",
    tokenProgram: TOKEN_PROGRAM,
    associatedTokenProgram: ATA_PROGRAM,
    cpmmProgram: CPMM_PROGRAM,
    cpmmAuthority: CPMM_AUTHORITY,
    settlementMint: cash.toBase58(),
    settlementDecimals: 6,
    sources: [source(0), source(1), source(2)],
  };
  return {
    ...payload,
    ...registryPda(programAddress),
    programAddress,
    registryHash: registryPayloadHash(payload),
  };
}

/** Recheck the two isolated browser histories. Each starts from a different
 * ledger. Block times from different ledgers must never be combined. */
export function browserEvidence(input: unknown, requireSoak = true) {
  const time = z.int().positive();
  const outage = z.strictObject({
    startedAt: time,
    pausedAt: time,
    restoredAt: time,
    staleReads: z.array(time).min(3),
    observedHeartbeats: z.int().min(40),
    maxHeartbeatAgeMs: z.int().nonnegative().max(45000),
    firstSlot: slot,
    lastSlot: slot,
    signedOrReserved: z.literal("0"),
    raised: z.literal("0"),
  });
  const flow = localFlow
    .extend({
      genesis: local.shape.genesis,
      programHash: hash,
      cpmmHash: z.literal(CPMM_SHA256),
      starter: progress.strict(),
      holdingsBefore: triple(positive),
      holdingsAfter: triple(u64),
      ownerCashBefore: u64,
      ownerCashAfter: u64,
      closedAt: time,
      outage: outage.optional(),
      attemptCreatedAt: time,
      finalizedBy: time,
      restartAt: time,
      mandate: MandateViewSchema,
      ownerTransactions: z
        .array(progress.extend({ bytes }).strict())
        .min(3)
        .max(4),
    })
    .strict();
  const d = z
    .strictObject({
      scope: z.literal(
        "Local Chromium and disposable validators with a test signer, injected authentication and synthetic references",
      ),
      checkedAt: z.iso.datetime(),
      flows: z.array(flow).length(2),
    })
    .parse(input);
  const [patient, complete] = d.flows;
  const registry = browserRegistry();
  if (requireSoak)
    assert(patient.outage, "Missing closed-browser outage rehearsal");
  assert.equal(complete.outage, undefined);
  if (patient.outage) {
    const o = patient.outage;
    assert(patient.closedAt <= o.startedAt);
    assert(o.restoredAt - o.startedAt > 600000);
    assert(o.staleReads[0] <= o.pausedAt && o.pausedAt < o.restoredAt);
    assert(o.pausedAt - o.startedAt <= 60000);
    assert(o.restoredAt - o.pausedAt > 540000);
    assert(o.staleReads.at(-1)! - o.staleReads[0] >= 300000);
    let previous = o.startedAt;
    for (const read of o.staleReads) {
      assert(previous < read && read < o.restoredAt);
      previous = read;
    }
    assert(o.restoredAt <= patient.attemptCreatedAt);
    assert(BigInt(patient.ownerTransactions[0].slot) <= BigInt(o.firstSlot));
    assert(BigInt(o.firstSlot) < BigInt(o.lastSlot));
    assert(BigInt(o.lastSlot) < BigInt(patient.receipt.slot));
  }
  assert.notEqual(patient.genesis, complete.genesis);
  assert.equal(patient.programHash, complete.programHash);
  verifyReceipts(d.flows);
  identities(
    d.flows.flatMap((f) => [f.starter, ...f.ownerTransactions, f.receipt]),
  );
  for (const [i, f] of d.flows.entries()) {
    const m = verifyMandate(f.mandate, registry),
      r = f.receipt,
      tx = f.ownerTransactions;
    assert(
      f.closedAt < f.attemptCreatedAt &&
        f.attemptCreatedAt < f.finalizedBy &&
        f.finalizedBy <= f.restartAt &&
        f.restartAt < Date.parse(d.checkedAt),
    );
    assert.notEqual(m.owner, m.planner);
    assert.notEqual(m.recipient, m.planner);
    assert.equal(m.address, r.mandate);
    assert.equal(m.terms.mode, f.mode);
    assert.equal(m.terms.target, targets[i]);
    assert.equal(m.terms.surplus, String(BigInt(targets[i]) / 100n));
    assert.deepEqual(m.terms.caps, [...(i === 0 ? patientCaps : completeCaps)]);
    assert.deepEqual(m.terms.floors, m.terms.caps.map(floor));
    assert.equal(m.accounting.sequence, r.sequenceAfter);
    assert.equal(m.accounting.lifecycle, i === 0 ? "cancelled" : "completed");
    assert.equal(m.accounting.raised, r.raisedAfter);
    assert.equal(m.owner === m.recipient, i === 1);
    assert.equal(f.settlementBefore, "0");
    assert.equal(r.raisedAfter, i === 0 ? "99748010" : "700000000");
    assert.equal(
      BigInt(r.raisedAfter),
      BigInt(f.settlementAfter) - BigInt(f.settlementBefore),
    );
    assert.equal(f.ownerCashBefore, "0");
    assert.equal(
      f.ownerCashAfter,
      i === 0 ? f.ownerCashBefore : f.settlementAfter,
    );
    assert.deepEqual(f.holdingsBefore, [...STARTER_AMOUNTS]);
    for (const j of SOURCE_INDICES) {
      const debit = r.legs.find((l) => l.sourceIndex === j)?.debit ?? "0";
      assert.equal(m.accounting.spent[j], debit);
      assert.equal(
        BigInt(f.holdingsAfter[j]) + BigInt(debit),
        BigInt(f.holdingsBefore[j]),
      );
    }
    chronological([
      f.starter.slot,
      tx[0].slot,
      r.slot,
      ...tx.slice(1).map((row) => row.slot),
    ]);
    assert.deepEqual(
      tx.map((row) => row.bytes),
      i === 0 ? [933, 259, 492] : [901, 492, 492, 492],
    );
  }
  return d;
}

export function serviceEvidence(input: unknown) {
  const d = checked
    .extend({
      starter: z.object({
        progress,
        received: triple(positive),
        settlement: z.literal("0"),
      }),
      flows: z
        .array(
          localFlow.extend({
            stage: finalized,
            staleDataBlocked: yes,
            waitingReview: z.literal("no_plan_found"),
            setup: z.object({
              bytes: z.literal(901),
              format: z.literal("v0"),
              lookupTables: zero,
              requiredSignatures: z.literal(1),
              authorizationCalls: z.literal(1),
            }),
            unattendedMs: z.int().positive(),
          }),
        )
        .length(2),
      ownerTransactions: z
        .array(
          progress.extend({
            kind: z.string(),
            bytes,
            returned: u64.nullable(),
          }),
        )
        .length(7),
    })
    .parse(input);
  assert.deepEqual(d.starter.received, [...STARTER_AMOUNTS]);
  identities([
    d.starter.progress,
    ...d.flows.map((f) => f.receipt),
    ...d.ownerTransactions,
  ]);
  verifyEffects(d.flows);
  const rows = d.ownerTransactions,
    [patient, complete] = d.flows;
  chronological([
    d.starter.progress.slot,
    rows[0].slot,
    patient.receipt.slot,
    rows[1].slot,
    rows[2].slot,
    rows[3].slot,
    complete.receipt.slot,
    ...rows.slice(4).map((r) => r.slot),
  ]);
  // prepareReturn iterates source indices in order over positive caps.
  assert.deepEqual(
    rows.map((r) => [r.kind, r.bytes, r.returned]),
    [
      ["create", patient.setup.bytes, null],
      ["cancel", 259, null],
      ["recover", 492, String(remaining(patientCaps, patient.receipt, 0))],
      ["create", complete.setup.bytes, null],
      ...SOURCE_INDICES.map((i) => [
        "recover",
        492,
        String(remaining(completeCaps, complete.receipt, i)),
      ]),
    ],
  );
  return d;
}

export function workerEvidence(input: unknown) {
  const d = checked
    .extend({
      starter: z.object({
        progress,
        bytes: z.literal(774),
        native: positive,
        amounts: triple(positive),
        settlement: z.literal("0"),
      }),
      workerRestart: z.object({
        hardStopsAfterSend: z.literal(3),
        finalizedFromPersistedIdentities: z.literal(3),
      }),
      relayer: z.strictObject({
        opening: positive,
        limit: z.literal("500"),
        budgetLamports: z.literal("5000000"),
        perAttemptLamports: z.literal("10000"),
      }),
      recoveredVaults: z.literal(4),
      attempts: z
        .array(
          z.strictObject({
            mode,
            bytes,
            receipt,
            position: z.int().positive(),
            relayerAfter: positive,
            feeLamports: z.literal("10000"),
          }),
        )
        .length(2),
      ownerTransactions: z
        .array(
          measurement.extend({
            name: z.string(),
            localSlot: slot,
            expectedError: z.null(),
            successfulSwapCpis: zero,
            credited: z.tuple([]),
            lookupTable: z.boolean(),
          }),
        )
        .length(12),
    })
    .parse(input);
  identities([
    d.starter.progress,
    ...d.ownerTransactions,
    ...d.attempts.map((a) => a.receipt),
  ]);
  assert.deepEqual(d.starter.amounts, [...STARTER_AMOUNTS]);
  verifyReceipts(d.attempts);
  let balance = BigInt(d.relayer.opening);
  for (const [i, attempt] of d.attempts.entries()) {
    assert.equal(attempt.position, i + 1);
    balance -= BigInt(attempt.feeLamports);
    assert.equal(BigInt(attempt.relayerAfter), balance);
  }
  assert.deepEqual(
    d.attempts.map((a) => a.bytes),
    [817, 634],
  );
  const rows = d.ownerTransactions;
  assert.deepEqual(
    rows.map((r) => r.name),
    [
      "create-table",
      "extend-table-0",
      "extend-table-16",
      "freeze-table",
      "initialize",
      "create-patient",
      "cancel-without-worker",
      "recover-patient-0",
      "create-complete_only",
      "recover-complete_only-0",
      "recover-complete_only-1",
      "recover-complete_only-2",
    ],
  );
  assert.deepEqual(
    rows.map((r) => r.bytes),
    [302, 814, 526, 259, 1056, 899, 257, 490, 899, 490, 490, 490],
  );
  for (const r of rows) {
    localFee(r, 1);
    assert.equal(r.lookupTable, r.name === "initialize");
  }
  chronological([
    ...rows.slice(0, 5).map((r) => r.localSlot),
    d.starter.progress.slot,
    rows[5].localSlot,
    d.attempts[0].receipt.slot,
    ...rows.slice(6, 9).map((r) => r.localSlot),
    d.attempts[1].receipt.slot,
    ...rows.slice(9).map((r) => r.localSlot),
  ]);
  return d;
}

const cliRow = measurement.extend({
  action: z.string(),
  mandate: address,
  slot,
  stage: z.enum(["finalized", "failed"]),
  finalized: yes,
  payer: z.enum(["owner", "relayer"]),
  reservedLamports: positive,
  payerDebitLamports: I64Schema,
  lookupTables: z.int().min(0).max(1),
  successfulSwapCpis: swaps,
  evidence: z.record(z.string(), z.unknown()),
});
export function cliEvidence(input: unknown) {
  const d = checked
    .extend({
      owner: address,
      recipient: address,
      planner: address,
      appPlanner: address,
      relayer: address,
      rows: z.array(cliRow).length(14),
      flows: z
        .array(
          localFlow.extend({
            target: positive,
            surplus: u64,
            caps: triple(u64),
            floors: triple(FloorRatioSchema),
            lifecycle: z.enum(["cancelled", "completed"]),
          }),
        )
        .length(2),
      journalRestart: z.object({
        lostReply: signature,
        reconciled: signature,
        byFinalizedHistoryOnly: yes,
        pending: zero,
      }),
      recovery: z.object({
        mandate: address,
        donationSignature: signature,
        donated: z.literal("7"),
        returned: positive,
        raised: z.literal("0"),
        vaults: empty,
      }),
    })
    .parse(input);
  const mandates = [
    ...d.flows.map((f) => f.receipt.mandate),
    d.recovery.mandate,
  ];
  assert.equal(
    new Set([
      d.owner,
      d.recipient,
      d.planner,
      d.appPlanner,
      d.relayer,
      ...mandates,
    ]).size,
    8,
  );
  identities([...d.rows, { signature: d.recovery.donationSignature }]);
  chronological(d.rows.map((r) => r.slot));
  verifyEffects(d.flows, true);
  assert.equal(d.journalRestart.lostReply, d.flows[1].receipt.signature);
  assert.equal(d.journalRestart.lostReply, d.journalRestart.reconciled);
  const caps = [cliPatientCaps, completeCaps, patientCaps];
  for (const [i, f] of d.flows.entries()) {
    assert.equal(f.lifecycle, i === 0 ? "cancelled" : "completed");
    assert.equal(f.target, targets[i]);
    assert.equal(f.surplus, surplus);
    assert.deepEqual(f.caps, caps[i]);
    assert.deepEqual(f.floors, f.caps.map(floor));
  }

  // Reconstruct the exact CLI action stream and compare each row's entire
  // result. A successful recovery also reconciles token and rent returns.
  let next = 0;
  function row(flow: number, action: string, size: number, swaps = 0) {
    const r = d.rows[next++];
    const execution = action === "execute" || action === "stale-probe";
    assert.equal(r.action, action);
    assert.equal(r.mandate, mandates[flow]);
    assert.equal(r.stage, action === "stale-probe" ? "failed" : "finalized");
    assert.equal(r.bytes, size);
    assert.equal(r.lookupTables, swaps === 3 ? 1 : 0);
    assert.equal(r.successfulSwapCpis, swaps);
    assert.equal(r.payer, execution ? "relayer" : "owner");
    localFee(r, execution ? 2 : 1);
    const fee = BigInt(r.feeLamports),
      debit = BigInt(r.payerDebitLamports),
      limit = BigInt(r.reservedLamports);
    assert(fee <= limit && debit <= limit && limit <= 50000000n);
    if (action === "create") assert(debit >= fee);
    else if (action !== "recover") assert.equal(debit, fee);
    return r;
  }
  for (const [i, approved] of caps.entries()) {
    const setup = row(i, "create", 931);
    assert.deepEqual(setup.evidence, {
      feesLamports: setup.feeLamports,
      fundedCaps: approved,
      planner: d.planner,
      recipient: d.recipient,
    });
    const result = d.flows[i]?.receipt;
    if (result) {
      const trade = row(i, "execute", i === 0 ? 817 : 634, result.legs.length);
      assert.equal(trade.signature, result.signature);
      assert.equal(trade.slot, result.slot);
      assert.deepEqual(trade.evidence, { receipt: result });
    }
    if (i === 0) {
      const stale = row(i, "stale-probe", 817);
      assert.deepEqual(stale.evidence, {
        expectedRejection: "StaleSequence",
        transactionError: { InstructionError: ["2", { Custom: "6110" }] },
        customCode: 6110,
        feesLamports: stale.feeLamports,
      });
    }
    if (i !== 1) {
      const cancel = row(i, "cancel", 257);
      assert.deepEqual(cancel.evidence, {
        feesLamports: cancel.feeLamports,
        lifecycle: "cancelled",
        raised: result?.raisedAfter ?? "0",
        sequence: result?.sequenceAfter ?? "0",
      });
    }
    for (const s of SOURCE_INDICES) {
      if (approved[s] === "0") continue;
      const recovery = row(i, "recover", 490);
      // Synthetic source mint identities from program-tests/fixtures.ts.
      const mint = new PublicKey(
        createHash("sha256")
          .update("foliocash-local-only-source" + s)
          .digest(),
      ).toBase58();
      const returned = result
        ? remaining(approved, result, s)
        : BigInt(approved[s]) + BigInt(d.recovery.donated);
      if (!result) assert.equal(String(returned), d.recovery.returned);
      const refund = positive.parse(recovery.evidence.vaultRefundLamports);
      assert.deepEqual(recovery.evidence, {
        sourceIndex: s,
        destination: deriveAta(d.owner, mint),
        returned: String(returned),
        closed: true,
        feesLamports: recovery.feeLamports,
        destinationDepositLamports: "0",
        vaultRefundLamports: refund,
      });
      assert.equal(
        BigInt(recovery.payerDebitLamports),
        BigInt(recovery.feeLamports) - BigInt(refund),
      );
      assert.equal(
        BigInt(recovery.reservedLamports),
        BigInt(recovery.feeLamports) + BigInt(refund),
      );
    }
  }
  assert.equal(next, d.rows.length);
  return d;
}

export function restoreEvidence(input: unknown) {
  const d = checked
    .extend({
      starter: progress,
      attempt: progress,
      anchor: z.object({
        state: finalized,
        signature,
        minimumRetainedPerWallet: positive,
      }),
      balancesAfter: z.object({
        relayerLamports: positive,
        relayerSpendableLamports: z.literal("0"),
      }),
      restoredGrantCount: z.literal("1"),
      restoredAttemptCount: z.literal("1"),
      rebroadcasts: zero,
      snapshots: z
        .array(
          z.object({
            name: z.string(),
            status: z.enum(["held", "reconciled"]),
            earlyReleaseDenied: yes,
            sha256: hash,
            archiveSha256: hash.optional(),
            finalizedHeight: positive.optional(),
            lastValidBlockHeight: positive,
            reason: z.string().optional(),
          }),
        )
        .length(4),
    })
    .parse(input);
  identities([d.anchor, d.starter, d.attempt]);
  assert.equal(
    d.balancesAfter.relayerLamports,
    d.anchor.minimumRetainedPerWallet,
  );
  assert.deepEqual(
    d.snapshots.map((s) => s.status),
    ["held", "held", "reconciled", "reconciled"],
  );
  for (const s of d.snapshots) {
    if (s.status === "held")
      assert.equal(s.reason, "ROLE_HISTORY_OUTSIDE_ARCHIVE");
    else
      assert(
        s.archiveSha256 === s.sha256 &&
          s.finalizedHeight &&
          BigInt(s.finalizedHeight) > BigInt(s.lastValidBlockHeight),
      );
  }
  return d;
}
