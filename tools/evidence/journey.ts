/** Verify a public, read-only journey record against the reviewed launch.
 *
 * The caller supplies the authenticated launch config and budget. The input
 * contains only public devnet references. Each setup records its actual wire
 * length and signature count. List every successful fill in sequence, the
 * cancellation if any, then every vault return (CLI use --close-empty).
 * A single owner wallet can reference the same starter grant in both app
 * flows. The CLI uses a different planner, relayer and beneficiary.
 * At least one app setup must show a positive, unchanged owner ATA under
 * a zero cap. Grant history alone cannot establish a later balance.
 *
 * This checks finalized signatures, messages and balance effects. Wallet
 * prompt counts, browser closure, which UI originated a message and who
 * controlled a key must be checked separately. It reads no signing material.
 */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  AddressSchema,
  CREATE_COMPUTE_LIMIT,
  DEVNET_GENESIS_HASH,
  ExecutionReceiptSchema,
  HashSchema,
  LaunchBudgetSchema,
  PositiveU64Schema,
  SOURCE_INDICES,
  SignatureSchema,
  SourceIndexSchema,
  TOKEN_PROGRAM,
  U64Schema,
  decodeInstruction,
  distinct,
  type Accounting,
  type DevnetConfig,
  type InstructionPlan,
  type LaunchBudget,
  type MandateView,
  type RegistryView,
} from "@foliocash/contracts";
import {
  MAX_TRANSACTION_BYTES,
  buildCancelInstruction,
  buildCreateAndFundInstruction,
  buildRecoverInstruction,
  buildTransaction,
  decodeTransaction,
  deriveAta,
  readExecutionReceipt,
  verifyDeployment,
  verifyMandateAccount,
  verifySignedTransaction,
  type DevnetRpc,
} from "@foliocash/sdk";
import { assertOwner, grantTx } from "../../apps/worker/src/grants";
import { resultSchema } from "../program-tests/gate-evidence";

const reference = z.strictObject({
  signature: SignatureSchema,
  slot: PositiveU64Schema,
});
const flow = z.strictObject({
  mandate: AddressSchema,
  setup: reference.extend({
    bytes: z.int().positive().max(MAX_TRANSACTION_BYTES),
    signatures: z.literal(1),
  }),
  fills: z.array(ExecutionReceiptSchema).min(1),
  cancellation: reference.nullable(),
  recoveries: z
    .array(
      reference.extend({ sourceIndex: SourceIndexSchema, returned: U64Schema }),
    )
    .min(1)
    .max(3),
});
// External payouts carry a separate human confirmation of the exact wallet.
// The review hash covers this declaration. Chain history verifies its use.
const app = flow.extend({
  grant: reference,
  confirmedRecipient: AddressSchema.optional(),
});
export const JourneyEvidenceSchema = z.strictObject({
  version: z.literal(1),
  genesisHash: z.literal(DEVNET_GENESIS_HASH),
  programAddress: AddressSchema,
  registryHash: HashSchema,
  patient: app.extend({ cancellation: reference }),
  completeOnly: app.extend({
    cancellation: z.null(),
    fills: z.tuple([ExecutionReceiptSchema]),
  }),
  cli: flow.extend({
    relayer: AddressSchema,
    maxAttemptFeeLamports: PositiveU64Schema,
  }),
});
type Input = z.infer<typeof JourneyEvidenceSchema>;
type Ref = z.infer<typeof reference>;
type Flow = Input["patient" | "completeOnly" | "cli"];
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error("Journey evidence: " + message);
}

async function history(rpc: DevnetRpc, ref: Ref) {
  const status = await rpc.getSignatureStatus(ref.signature);
  // Finalized history can remain available after a status-cache miss.
  check(
    status === null ||
      (status.confirmationStatus === "finalized" &&
        status.slot === ref.slot &&
        status.err === null),
    "pending, rejected or conflicting status",
  );
  const raw = resultSchema.parse(
    await rpc.request("getTransaction", [
      ref.signature,
      {
        encoding: "base64",
        commitment: "finalized",
        maxSupportedTransactionVersion: 0,
      },
    ]),
  );
  const { meta } = raw;
  check(
    raw.slot === ref.slot &&
      meta.err === null &&
      (meta.status === undefined ||
        isDeepStrictEqual(meta.status, { Ok: null })),
    "missing or rejected finalized transaction",
  );
  const bytes = Buffer.from(raw.transaction[0], "base64");
  check(
    bytes.toString("base64") === raw.transaction[0],
    "invalid transaction encoding",
  );
  const { message, signatures } = decodeTransaction(bytes);
  const keys = message.staticAccountKeys.map((k) => k.toBase58());
  const n =
    keys.length +
    message.addressTableLookups.reduce(
      (sum, table) =>
        sum + table.writableIndexes.length + table.readonlyIndexes.length,
      0,
    );
  const total = (values: string[]) =>
    values.reduce((sum, value) => sum + BigInt(value), 0n);
  check(
    n === meta.preBalances.length &&
      n === meta.postBalances.length &&
      BigInt(meta.fee) > 0n &&
      total(meta.preBalances) - total(meta.postBalances) === BigInt(meta.fee),
    "invalid native balances",
  );
  const index = (address: string) => {
    const i = keys.indexOf(address);
    check(i >= 0, "missing transaction account");
    return i;
  };
  const nativeDelta = (address: string) => {
    const i = index(address);
    return BigInt(meta.postBalances[i]) - BigInt(meta.preBalances[i]);
  };
  return { ref, raw, bytes, message, signatures, meta, index, nativeDelta };
}
type History = Awaited<ReturnType<typeof history>>;
const token = z.object({
  accountIndex: U64Schema,
  mint: AddressSchema,
  owner: AddressSchema,
  programId: z.literal(TOKEN_PROGRAM),
  uiTokenAmount: z.object({ amount: U64Schema, decimals: z.literal("6") }),
});

// Owner and grant messages use only static keys. Never assume a missing
// balance is zero except when the ATA can be created, closed or protected.
function movement(
  t: History,
  authority: string,
  mint: string,
  mayCreate = false,
  mayClose = false,
) {
  const i = t.index(deriveAta(authority, mint));
  const value = (rows: unknown[], optional: boolean) => {
    const found = z
      .array(token)
      .parse(rows)
      .filter((v) => v.accountIndex === String(i));
    if (optional && found.length === 0) return 0n;
    check(
      found.length === 1 &&
        found[0].mint === mint &&
        found[0].owner === authority,
      "incorrect token account binding",
    );
    return BigInt(found[0].uiTokenAmount.amount);
  };
  const before = value(t.meta.preTokenBalances, mayCreate);
  const after = value(t.meta.postTokenBalances, mayClose);
  return { before, after, delta: after - before };
}
async function onlySigner(
  t: History,
  expected: ReturnType<typeof buildTransaction>,
) {
  check(
    t.signatures.length === 1 &&
      (await verifySignedTransaction(t.bytes, expected.message.serialize())) ===
        t.ref.signature,
    "incorrect single-signer message",
  );
}
async function grant(
  t: History,
  owner: string,
  r: RegistryView,
  b: LaunchBudget,
) {
  await onlySigner(t, grantTx(owner, r, b, t.message.recentBlockhash));
  const debit = -t.nativeDelta(b.grantTreasury),
    amount = BigInt(b.grantLamports);
  check(
    t.nativeDelta(owner) === amount &&
      debit >= amount + BigInt(t.meta.fee) &&
      debit <= amount + BigInt(b.grantFeeAndRentLamports),
    "native grant mismatch",
  );
  for (const i of SOURCE_INDICES) {
    const mint = r.sources[i].mint,
      q = BigInt(b.sourceAmounts[i]);
    check(
      movement(t, owner, mint, true).delta === q &&
        movement(t, b.grantTreasury, mint).delta === -q,
      "starter inventory mismatch",
    );
  }
  check(
    movement(t, owner, r.settlementMint, true).delta === 0n,
    "settlement movement in grant",
  );
}
async function ownerMessage(
  t: History,
  m: MandateView,
  ix: InstructionPlan,
  cli: boolean,
  create = false,
) {
  // App-funded mandates remain recoverable with either client, including
  // when every FolioCash service is down. The initial setup still pins each
  // journey to its own canonical owner message.
  const legacy = cli || (!create && t.message.version === "legacy");
  await onlySigner(
    t,
    buildTransaction({
      feePayer: m.owner,
      instructions: [ix],
      blockhash: t.message.recentBlockhash,
      version: legacy ? "legacy" : 0,
      computeUnitLimit: legacy
        ? 400_000
        : create
          ? CREATE_COMPUTE_LIMIT
          : 200_000,
      priorityFeeMicroLamports: 0n,
    }),
  );
}
async function setup(t: History, f: Flow, m: MandateView, r: RegistryView) {
  const { owner, recipient, planner, nonceHex, terms } = m;
  await ownerMessage(
    t,
    m,
    buildCreateAndFundInstruction(r, {
      owner,
      recipient,
      planner,
      nonceHex,
      terms,
    }),
    "relayer" in f,
    true,
  );
  check(
    t.bytes.length === f.setup.bytes &&
      t.signatures.length === f.setup.signatures &&
      -t.nativeDelta(owner) >= BigInt(t.meta.fee),
    "setup measurement mismatch",
  );
  check(
    movement(t, recipient, r.settlementMint, true).delta === 0n,
    "existing cash changed at setup",
  );
  let protectedHolding = false;
  for (const i of SOURCE_INDICES) {
    const mint = r.sources[i].mint,
      cap = BigInt(terms.caps[i]),
      wallet = movement(t, owner, mint, cap === 0n, cap === 0n);
    check(
      wallet.delta === -cap &&
        movement(t, m.address, mint, true, cap === 0n).delta === cap,
      "unexpected setup deposits",
    );
    // Missing protected ATA rows may be legitimate. Only positive amounts
    // on both sides of this signed setup count as evidence of a holding.
    if (cap === 0n && wallet.before > 0n && wallet.after === wallet.before) {
      check(
        m.accounting.spent[i] === "0" &&
          f.fills.every((fill) =>
            fill.legs.every((leg) => leg.sourceIndex !== i),
          ),
        "protected source appears in executed sales",
      );
      protectedHolding = true;
    }
  }
  return protectedHolding;
}
async function recover(
  t: History,
  rec: Flow["recoveries"][number],
  m: MandateView,
  r: RegistryView,
  cli: boolean,
) {
  const i = rec.sourceIndex,
    mint = r.sources[i].mint,
    vault = deriveAta(m.address, mint);
  await ownerMessage(t, m, buildRecoverInstruction(r, m, i, true), cli);
  const { before, after } = movement(t, m.address, mint, false, true);
  check(
    before === BigInt(rec.returned) &&
      before >= BigInt(m.terms.caps[i]) - BigInt(m.accounting.spent[i]) &&
      movement(t, m.owner, mint, true).delta === before &&
      after === 0n,
    "recovery must return all inventory including excess deposits",
  );
  const rent = -t.nativeDelta(vault),
    deposited = t.nativeDelta(deriveAta(m.owner, mint));
  check(
    rent > 0n &&
      t.meta.postBalances[t.index(vault)] === "0" &&
      deposited >= 0n &&
      t.nativeDelta(m.owner) === rent - deposited - BigInt(t.meta.fee),
    "vault closure or rent mismatch",
  );
}
async function replay(
  rpc: DevnetRpc,
  f: Flow,
  m: MandateView,
  r: RegistryView,
  b: LaunchBudget,
) {
  const cli = "relayer" in f;
  const feeLimit = cli
    ? { payer: f.relayer, maxLamports: f.maxAttemptFeeLamports }
    : { payer: b.relayer, maxLamports: b.maxAttemptFeeLamports };
  const accounting: Accounting = {
    lifecycle: "active",
    sequence: "0",
    raised: "0",
    spent: ["0", "0", "0"],
  };
  let fees = 0n;
  for (const claimed of f.fills) {
    const t = await history(rpc, claimed);
    const ix = t.message.compiledInstructions.at(-1);
    check(
      ix &&
        t.signatures.length === 2 &&
        t.message.staticAccountKeys[1].toBase58() === m.planner,
      "expected planner and independent fee payer signatures",
    );
    const execution = decodeInstruction(ix.data);
    check(execution.tag === "execute", "missing signed execution");
    // Replay every recorded successful transaction from zero using the same
    // reader as the worker. Omitted fills cannot match both sequence and totals.
    const receipt = await readExecutionReceipt(
      {
        assertDevnet: () => rpc.assertDevnet(),
        getAccount: (address, opts) =>
          rpc.getAccount(address, { ...opts, commitment: "finalized" }),
        request: async (method, args) => {
          check(
            method === "getTransaction" && args?.[0] === claimed.signature,
            "incorrect history lookup",
          );
          return t.raw;
        },
      },
      {
        signature: claimed.signature,
        registry: r,
        mandate: { ...m, accounting },
        params: execution.params,
        feeLimit,
        commitment: "finalized",
      },
    );
    check(
      receipt && isDeepStrictEqual(receipt, claimed),
      "receipt differs from committed execution",
    );
    fees += BigInt(t.meta.fee);
    for (const leg of receipt.legs) {
      const i = leg.sourceIndex;
      accounting.spent[i] = String(
        BigInt(accounting.spent[i]) + BigInt(leg.debit),
      );
    }
    accounting.raised = receipt.raisedAfter;
    accounting.sequence = receipt.sequenceAfter;
    if (BigInt(accounting.raised) >= BigInt(m.terms.target))
      accounting.lifecycle = "completed";
  }
  if (f.cancellation) {
    check(
      accounting.lifecycle === "active",
      "unexpected cancellation after completion",
    );
    const t = await history(rpc, f.cancellation);
    await ownerMessage(t, m, buildCancelInstruction(m), cli);
    check(
      -t.nativeDelta(m.owner) === BigInt(t.meta.fee),
      "unexpected cancellation debit",
    );
    accounting.lifecycle = "cancelled";
  }
  check(
    accounting.lifecycle !== "active" &&
      isDeepStrictEqual(accounting, m.accounting),
    "incomplete or inconsistent terminal accounting",
  );
  return fees;
}

async function terminal(rpc: DevnetRpc, f: Flow, r: RegistryView) {
  const records = [
    ...("grant" in f ? [f.grant] : []),
    f.setup,
    ...f.fills,
    ...(f.cancellation ? [f.cancellation] : []),
    ...f.recoveries,
  ];
  check(
    records.every(
      (row, i) => !i || BigInt(row.slot) >= BigInt(records[i - 1].slot),
    ),
    "transactions out of order",
  );
  const minContextSlot = records.at(-1)!.slot;
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(
    [f.mandate, ...r.sources.map((s) => deriveAta(f.mandate, s.mint))],
    { commitment: "finalized", minContextSlot },
  );
  check(
    accounts.length === 4 &&
      accounts[0] &&
      accounts[0].contextSlot === contextSlot &&
      BigInt(contextSlot) >= BigInt(minContextSlot) &&
      accounts.slice(1).every((a) => a === null),
    "stale history or open source vault",
  );
  const m = verifyMandateAccount(accounts[0], f.mandate, r);
  check(
    m.accounting.sequence === String(f.fills.length),
    "incomplete sequence history",
  );
  const returned = f.recoveries.map((v) => v.sourceIndex);
  check(
    new Set(returned).size === returned.length &&
      SOURCE_INDICES.every(
        (i) => m.terms.caps[i] === "0" || returned.includes(i),
      ),
    "missing or repeated source recovery",
  );
  return m;
}

export async function verifyJourneys(
  input: unknown,
  rpc: DevnetRpc,
  config: DevnetConfig,
  budget: LaunchBudget,
): Promise<void> {
  const record = JourneyEvidenceSchema.parse(input);
  const b = LaunchBudgetSchema.parse(budget);
  check(
    record.registryHash === config.registry.registryHash &&
      record.programAddress === config.registry.programAddress &&
      b.registryHash === record.registryHash &&
      b.planner === config.planner,
    "wrong launch",
  );
  // Explicitly reject test harnesses whose assertDevnet accepts a local genesis.
  check(
    (await rpc.request("getGenesisHash")) === DEVNET_GENESIS_HASH,
    "unexpected chain",
  );
  const r = await verifyDeployment(
    {
      assertDevnet: () => rpc.assertDevnet(),
      getMultipleAccounts: (addresses, opts) =>
        rpc.getMultipleAccounts(addresses, {
          ...opts,
          commitment: "finalized",
        }),
    },
    config,
  );
  const { patient, completeOnly, cli } = record;
  const flows = [patient, completeOnly, cli];
  check(
    distinct(flows.map((f) => f.mandate)) &&
      distinct(
        flows.flatMap((f) => [
          f.setup.signature,
          ...f.fills.map((x) => x.signature),
          ...(f.cancellation ? [f.cancellation.signature] : []),
          ...f.recoveries.map((x) => x.signature),
        ]),
      ),
    "repeated mandate or transaction",
  );
  const grants = new Map<string, Ref>();
  let spentFees = 0n;
  let protectedAppHolding = false;
  for (const f of flows) {
    const m = await terminal(rpc, f, r);
    assertOwner(m.owner, r, b);
    if ("grant" in f) {
      check(
        m.planner === b.planner &&
          (m.recipient === m.owner
            ? f.confirmedRecipient === undefined
            : f.confirmedRecipient === m.recipient),
        "wrong confirmed recipient or app planner",
      );
      if (m.recipient !== m.owner) assertOwner(m.recipient, r, b);
      check(
        f === patient
          ? m.terms.mode === "patient" &&
              m.accounting.lifecycle === "cancelled" &&
              f.fills.every((v) => v.kind === "partial")
          : m.terms.mode === "complete_only" &&
              m.accounting.lifecycle === "completed" &&
              f.fills[0].kind === "complete",
        "wrong app journey",
      );
      const prior = grants.get(m.owner);
      if (prior)
        check(
          isDeepStrictEqual(prior, f.grant),
          "duplicate grant for one wallet",
        );
      else {
        check(
          BigInt(grants.size) < BigInt(b.claimLimit),
          "grant budget exceeded",
        );
        await grant(await history(rpc, f.grant), m.owner, r, b);
        grants.set(m.owner, f.grant);
      }
    } else {
      check(
        distinct([m.owner, m.planner, m.recipient, f.relayer]) &&
          !grants.has(m.planner) &&
          !grants.has(f.relayer),
        "CLI planner, relayer or recipient is not independent",
      );
      assertOwner(m.planner, r, b);
      assertOwner(f.relayer, r, b);
      assertOwner(m.recipient, r, b);
    }
    const protectedHolding = await setup(await history(rpc, f.setup), f, m, r);
    const fees = await replay(rpc, f, m, r, b);
    if ("grant" in f) {
      spentFees += fees;
      protectedAppHolding ||= protectedHolding;
    }
    for (const rec of f.recoveries)
      await recover(await history(rpc, rec), rec, m, r, "relayer" in f);
  }
  check(
    protectedAppHolding,
    "no positive protected holding verified at app setup",
  );
  check(
    spentFees <= BigInt(b.relayerBudgetLamports),
    "relayer budget exceeded",
  );
}
