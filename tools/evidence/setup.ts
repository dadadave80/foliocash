/** Historical unsigned simulations. These cannot establish a wallet prompt or a landing. */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  AddressSchema,
  CREATE_COMPUTE_LIMIT,
  DEVNET_GENESIS_HASH,
  DevnetConfigSchema,
  HashSchema,
  LaunchBudgetSchema,
  MandateTermsSchema,
  PositiveU64Schema as positive,
  U64Schema,
  triple,
} from "@foliocash/contracts";
import {
  buildCreateAndFundInstruction,
  buildTransaction,
  MAX_TRANSACTION_BYTES,
} from "@foliocash/sdk";
import { bindRuntime } from "@foliocash/service-auth";
import { costsSchema } from "../bootstrap/audit";
import { InputSchema, launchInputSha256 } from "../bootstrap/input";
import { ensure, json } from "./files";

const measurement = z.strictObject({
  scenario: z.enum(["patient", "complete_only", "protected"]),
  terms: MandateTermsSchema,
  slot: positive,
  checkedUnchangedAt: positive,
  version: z.literal(0),
  bytes: z.int().positive().max(MAX_TRANSACTION_BYTES),
  requiredSignatures: z.literal(1),
  staticAccounts: z.int().positive(),
  lookupTables: z.literal(0),
  computeLimit: z.literal(CREATE_COMPUTE_LIMIT),
  units: positive,
  feeLamports: positive,
  recordDepositLamports: positive,
  payoutDepositLamports: U64Schema,
  vaultDepositsLamports: triple(U64Schema),
  depositLamports: positive,
  debitLamports: positive,
  payoutCreated: z.boolean(),
  payoutDelta: z.literal("0"),
  vaultCredits: triple(U64Schema),
  raised: z.literal("0"),
});
const observation = z.strictObject({
  scope: z.literal(
    "Unsigned devnet setup simulation. Wallet prompts and finalization unmeasured.",
  ),
  genesisHash: z.literal(DEVNET_GENESIS_HASH),
  registryHash: HashSchema,
  owner: AddressSchema,
  recipient: AddressSchema,
  signed: z.literal(false),
  submitted: z.literal(false),
  measurements: triple(measurement),
  checkedAt: z.iso.datetime(),
});

export function setupEvidence(raw: unknown) {
  const data = observation.parse(raw);
  const input = InputSchema.parse(json("config/launch-input.json"));
  const config = DevnetConfigSchema.parse(json("config/devnet.json"));
  const budget = LaunchBudgetSchema.parse(json("config/launch-budget.json"));
  const launch = bindRuntime(
    json("artifacts/bootstrap-manifest.json"),
    config,
    budget,
    json("config/benchmarks.json"),
    input,
  );
  const costs = costsSchema.parse(launch.costs);
  ensure(
    data.registryHash === config.registry.registryHash &&
      launch.inputHash === launchInputSha256(input) &&
      data.owner === input.testReserveOwner &&
      data.recipient === data.owner,
    "SETUP_LAUNCH_MISMATCH",
  );
  const first = data.measurements[0];
  for (const [i, row] of data.measurements.entries()) {
    const protect = i === 2;
    const caps = protect
      ? ["0", "450000000", "500000000"]
      : ["500000000", "500000000", "500000000"];
    const expected = {
      target: protect ? "650000000" : "750000000",
      surplus: protect ? "6500000" : "7500000",
      expiresAtUnixSeconds: first.terms.expiresAtUnixSeconds,
      mode: i === 1 ? "complete_only" : "patient",
      caps,
      floors: caps.map((n) =>
        n === "0" ? { num: "0", den: "1" } : { num: "19", den: "20" },
      ),
    };
    ensure(
      row.scenario === ["patient", "complete_only", "protected"][i] &&
        isDeepStrictEqual(row.terms, expected) &&
        isDeepStrictEqual(row.vaultCredits, caps) &&
        row.payoutCreated === first.payoutCreated,
      "SETUP_TERMS_MISMATCH",
    );
    ensure(
      BigInt(row.slot) >= BigInt(costs.contextSlot) &&
        BigInt(row.checkedUnchangedAt) >= BigInt(row.slot) &&
        BigInt(row.units) <= BigInt(row.computeLimit),
      "SETUP_SLOT_OR_COMPUTE",
    );
    const deposits =
      BigInt(costs.mandate) +
      BigInt(costs.ata) * ((protect ? 2n : 3n) + (row.payoutCreated ? 1n : 0n));
    ensure(
      row.feeLamports === costs.baseFee &&
        row.recordDepositLamports === costs.mandate &&
        row.payoutDepositLamports === (row.payoutCreated ? costs.ata : "0") &&
        isDeepStrictEqual(
          row.vaultDepositsLamports,
          caps.map((n) => (n === "0" ? "0" : costs.ata)),
        ) &&
        BigInt(row.depositLamports) === deposits &&
        BigInt(row.debitLamports) === deposits + BigInt(costs.baseFee),
      "SETUP_DEBIT_MISMATCH",
    );
    // Nonce and blockhash have fixed widths. Reconstruct the layout only.
    const create = buildCreateAndFundInstruction(config.registry, {
      owner: data.owner,
      recipient: data.recipient,
      planner: config.planner,
      nonceHex: "01".repeat(16),
      terms: row.terms,
    });
    const tx = buildTransaction({
      version: 0,
      feePayer: data.owner,
      blockhash: DEVNET_GENESIS_HASH,
      instructions: [create],
      computeUnitLimit: CREATE_COMPUTE_LIMIT,
      priorityFeeMicroLamports: 0n,
    });
    ensure(
      tx.serialize().length === row.bytes &&
        tx.message.staticAccountKeys.length === row.staticAccounts &&
        tx.signatures.length === row.requiredSignatures &&
        !tx.message.addressTableLookups.length,
      "SETUP_LAYOUT_MISMATCH",
    );
  }
  return data;
}
