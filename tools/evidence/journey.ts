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
  MIN_UNATTENDED_RECEIPT,
  PositiveU64Schema,
  SOURCE_INDICES,
  SignatureSchema,
  SourceIndexSchema,
  TOKEN_PROGRAM,
  U64Schema,
  decodeInstruction,
  distinct,
  relayerLimits,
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
  buildExecuteBatchInstruction,
  buildRecoverInstruction,
  buildTransaction,
  decodeTransaction,
  deriveAta,
  readExecutionReceipt,
  sameBytes,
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
const cli = flow.extend({
  relayer: AddressSchema,
  maxAttemptFeeLamports: relayerLimits.maxAttemptFeeLamports,
});
const launch = z.strictObject({
  version: z.literal(1),
  genesisHash: z.literal(DEVNET_GENESIS_HASH),
  programAddress: AddressSchema,
  registryHash: HashSchema,
});
export const JourneyEvidenceSchema = launch.extend({
  patient: app.extend({ cancellation: reference }),
  completeOnly: app.extend({
    cancellation: z.null(),
    fills: z.tuple([ExecutionReceiptSchema]),
  }),
  cli,
});
// The independent demo uses one Patient prefix and no application grant.
// A failed stale-sequence attempt, if any, is separate from committed fills.
export const CliJourneyEvidenceSchema = launch.extend({
  cli: cli.extend({
    fills: z.tuple([ExecutionReceiptSchema]),
    cancellation: reference,
  }),
});
type Input = z.infer<typeof JourneyEvidenceSchema>;
type Ref = z.infer<typeof reference>;
type Flow = Input["patient" | "completeOnly" | "cli"];
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error("Journey evidence: " + message);
}

const token = z.object({
  accountIndex: U64Schema,
  mint: AddressSchema,
  owner: AddressSchema,
  programId: z.literal(TOKEN_PROGRAM),
  uiTokenAmount: z.object({ amount: U64Schema, decimals: z.literal("6") }),
});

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
  const tokens = (rows: unknown[], native: string[]) => {
    const balances = z.array(token).parse(rows);
    check(
      balances.every(
        ({ accountIndex }) =>
          BigInt(accountIndex) < BigInt(native.length) &&
          native[Number(accountIndex)] !== "0",
      ),
      "token account has no corresponding native balance",
    );
    return balances;
  };
  return {
    ref,
    raw,
    bytes,
    message,
    signatures,
    meta,
    index,
    nativeDelta,
    preTokens: tokens(meta.preTokenBalances, meta.preBalances),
    postTokens: tokens(meta.postTokenBalances, meta.postBalances),
    checkedTokenIndices: new Set<string>(),
  };
}
type History = Awaited<ReturnType<typeof history>>;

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
  t.checkedTokenIndices.add(String(i));
  const value = (rows: History["preTokens"], optional: boolean) => {
    const found = rows.filter((v) => v.accountIndex === String(i));
    if (optional && found.length === 0) return null;
    check(
      found.length === 1 &&
        found[0].mint === mint &&
        found[0].owner === authority,
      "incorrect token account binding",
    );
    return BigInt(found[0].uiTokenAmount.amount);
  };
  const pre = value(t.preTokens, mayCreate);
  const post = value(t.postTokens, mayClose);
  if (mayClose)
    check(
      mayCreate ? (pre === null) === (post === null) : post === null,
      "protected account changed or vault did not close",
    );
  const before = pre ?? 0n,
    after = post ?? 0n;
  return { before, after, delta: after - before, existed: pre !== null };
}

// For single-signer messages the fee payer is key zero. Combined with
// conservation in history(), this limits the debit to the fee and actual
// account deposits, less any rent returned from the vault being closed.
function checkCustodyEffects(t: History, deposits: string[], closed?: string) {
  const { meta } = t;
  const credits = new Set(deposits.map(t.index));
  const refund = closed === undefined ? undefined : t.index(closed);
  // All classic-token ATAs created by one message have the same rent
  // minimum. System addresses already funded above it need no top-up.
  const created = [...credits].filter((i) =>
    t.checkedTokenIndices.has(String(i)),
  );
  const topped = created.find(
    (i) => meta.preBalances[i] !== meta.postBalances[i],
  );
  if (topped !== undefined) {
    const rent = BigInt(meta.postBalances[topped]);
    for (const i of created) {
      const before = BigInt(meta.preBalances[i]);
      check(
        BigInt(meta.postBalances[i]) === (before > rent ? before : rent),
        "inconsistent new token account deposits",
      );
    }
  }
  check(
    (meta.loadedAddresses === undefined ||
      isDeepStrictEqual(meta.loadedAddresses, {
        writable: [],
        readonly: [],
      })) &&
      [...t.preTokens, ...t.postTokens].every((row) =>
        t.checkedTokenIndices.has(row.accountIndex),
      ) &&
      meta.preBalances.every((before, i) => {
        const after = meta.postBalances[i];
        if (i === 0) return true;
        if (i === refund) return before !== "0" && after === "0";
        if (credits.has(i))
          return after !== "0" && BigInt(after) >= BigInt(before);
        return before === after;
      }),
    "unexpected token or native custody effects",
  );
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
  const deposits = [owner];
  for (const i of SOURCE_INDICES) {
    const mint = r.sources[i].mint,
      q = BigInt(b.sourceAmounts[i]),
      wallet = movement(t, owner, mint, true);
    if (!wallet.existed) deposits.push(deriveAta(owner, mint));
    check(
      wallet.delta === q && movement(t, b.grantTreasury, mint).delta === -q,
      "starter inventory mismatch",
    );
  }
  const cash = movement(t, owner, r.settlementMint, true);
  check(cash.delta === 0n, "settlement movement in grant");
  if (!cash.existed) deposits.push(deriveAta(owner, r.settlementMint));
  checkCustodyEffects(t, deposits);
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
  const cash = movement(t, recipient, r.settlementMint, true);
  check(cash.delta === 0n, "existing cash changed at setup");
  const deposits = [m.address];
  if (!cash.existed) deposits.push(m.recipientAta);
  let protectedHolding = false;
  const inventory: bigint[] = [];
  for (const i of SOURCE_INDICES) {
    const mint = r.sources[i].mint,
      cap = BigInt(terms.caps[i]),
      wallet = movement(t, owner, mint, cap === 0n, cap === 0n),
      vault = movement(t, m.address, mint, true, cap === 0n);
    check(
      wallet.delta === -cap && vault.delta === cap,
      "unexpected setup deposits",
    );
    inventory[i] = vault.after;
    if (cap > 0n && !vault.existed) deposits.push(deriveAta(m.address, mint));
    if (vault.existed) {
      const rec = f.recoveries.find((v) => v.sourceIndex === i);
      check(
        rec &&
          BigInt(rec.returned) >= vault.after - BigInt(m.accounting.spent[i]),
        "missing recovery of pre-existing inventory",
      );
    }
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
  checkCustodyEffects(t, deposits);
  return { protectedHolding, inventory, cash };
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
  const wallet = movement(t, m.owner, mint, true);
  check(
    before === BigInt(rec.returned) &&
      before >= BigInt(m.terms.caps[i]) - BigInt(m.accounting.spent[i]) &&
      wallet.delta === before &&
      after === 0n,
    "recovery must return all inventory including excess deposits",
  );
  checkCustodyEffects(
    t,
    wallet.existed ? [] : [deriveAta(m.owner, mint)],
    vault,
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
  return wallet.existed;
}
async function replay(
  rpc: DevnetRpc,
  f: Flow,
  m: MandateView,
  r: RegistryView,
  b: LaunchBudget,
  demo: boolean,
  openingInventory: bigint[],
  read: (ref: Ref) => Promise<History> = (ref) => history(rpc, ref),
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
  const inventory = [...openingInventory];
  let fees = 0n;
  for (const claimed of f.fills) {
    const t = await read(claimed);
    const ix = t.message.compiledInstructions.at(-1);
    check(
      ix &&
        t.signatures.length === 2 &&
        t.message.staticAccountKeys[1].toBase58() === m.planner,
      "expected planner and independent fee payer signatures",
    );
    const execution = decodeInstruction(ix.data);
    check(execution.tag === "execute", "missing signed execution");
    if (demo) {
      const p = execution.params;
      check(
        p.kind === "partial" &&
          p.legs.length === 1 &&
          BigInt(p.legs[0].minOut) >= MIN_UNATTENDED_RECEIPT &&
          sameBytes(
            t.message.serialize(),
            buildTransaction({
              feePayer: feeLimit.payer,
              instructions: [buildExecuteBatchInstruction(r, m, p)],
              blockhash: t.message.recentBlockhash,
              computeUnitLimit: 400_000,
              priorityFeeMicroLamports: 0n,
            }).message.serialize(),
          ),
        "expected the independent CLI Patient prefix",
      );
    }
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
    // The SDK has authenticated each row and the exact in-transaction
    // debit, including zero for a skipped suffix. Between transactions a
    // vault may receive donations, but it cannot lose observed inventory.
    for (const { sourceIndex: i } of execution.params.legs) {
      const vault = (row: z.infer<typeof token>) =>
        row.owner === m.address && row.mint === r.sources[i].mint;
      const pre = t.preTokens.find(vault),
        post = t.postTokens.find(vault);
      check(
        pre && post && BigInt(pre.uiTokenAmount.amount) >= inventory[i],
        "unexplained loss of vault inventory before execution",
      );
      inventory[i] = BigInt(post.uiTokenAmount.amount);
    }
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
    const t = await read(f.cancellation);
    await ownerMessage(t, m, buildCancelInstruction(m), cli);
    checkCustodyEffects(t, []);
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
  check(
    f.recoveries.every(
      (rec) => BigInt(rec.returned) >= inventory[rec.sourceIndex],
    ),
    "missing return of observed vault inventory",
  );
  return fees;
}

async function terminal(
  rpc: DevnetRpc,
  f: Flow,
  r: RegistryView,
  probe?: { contextSlot: string; mandateRent: bigint },
) {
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
  const last = records.at(-1)!.slot;
  const minContextSlot = probe?.contextSlot ?? last;
  check(BigInt(minContextSlot) >= BigInt(last), "premature terminal snapshot");
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(
    [f.mandate, ...r.sources.map((s) => deriveAta(f.mandate, s.mint))],
    { commitment: "finalized", minContextSlot },
  );
  check(
    accounts.length === 4 &&
      accounts[0] &&
      accounts[0].contextSlot === contextSlot &&
      (!probe || BigInt(accounts[0].lamports) === probe.mandateRent) &&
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

/** The owner is also the beneficiary of the manual gates. Use the CLI's
 * exact messages and custody checks without treating this as a CLI demo.
 * Return the same verified reads for the campaign's separate exact fee audit. */
export async function replayProbeCustody(
  rpc: DevnetRpc,
  r: RegistryView,
  b: LaunchBudget,
  raw: unknown,
  probe: {
    expected: MandateView;
    contextSlot: string;
    mandateRent: bigint;
    createsPayout: boolean;
  },
) {
  const f = cli.parse(raw);
  const m = await terminal(rpc, f, r, probe);
  check(
    isDeepStrictEqual(m, probe.expected) &&
      m.recipient === m.owner &&
      distinct([m.owner, m.planner, f.relayer]),
    "incorrect probe terminal state or roles",
  );
  for (const role of [m.owner, m.planner, f.relayer]) assertOwner(role, r, b);
  const records = new Map<string, History>();
  const read = async (ref: Ref) => {
    check(!records.has(ref.signature), "duplicate probe transaction");
    const t = await history(rpc, ref);
    records.set(ref.signature, t);
    return t;
  };
  const { inventory, cash } = await setup(await read(f.setup), f, m, r);
  check(
    cash.existed === !probe.createsPayout &&
      cash.before === 0n &&
      inventory.every((v, i) => v === BigInt(m.terms.caps[i])),
    "unexpected probe opening inventory",
  );
  await replay(rpc, f, m, r, b, false, inventory, read);
  for (const rec of f.recoveries)
    check(
      await recover(await read(rec), rec, m, r, true),
      "probe return did not credit the existing owner account",
    );
  return records;
}

export async function verifyJourneys(
  input: unknown,
  rpc: DevnetRpc,
  config: DevnetConfig,
  budget: LaunchBudget,
): Promise<void> {
  await verifyRecord(JourneyEvidenceSchema.parse(input), rpc, config, budget);
}

/** Verify only the standalone CLI demonstration. This cannot satisfy the
 * app grant, protected holding, Complete-only or human observation gates. */
export async function verifyCliJourney(
  rpc: DevnetRpc,
  config: DevnetConfig,
  budget: LaunchBudget,
  raw: unknown,
): Promise<void> {
  await verifyCliJourneyTerminal(rpc, config, budget, raw);
}

/** Return the exact terminal state authenticated against the signed history.
 * A later account read can only corroborate this snapshot, never replace it. */
export async function verifyCliJourneyTerminal(
  rpc: DevnetRpc,
  config: DevnetConfig,
  budget: LaunchBudget,
  raw: unknown,
): Promise<MandateView> {
  return verifyRecord(CliJourneyEvidenceSchema.parse(raw), rpc, config, budget);
}

export async function finalizedJourneyRegistry(
  rpc: DevnetRpc,
  config: DevnetConfig,
  minContextSlot?: string,
) {
  // Explicitly reject test harnesses whose assertDevnet accepts a local genesis.
  check(
    (await rpc.request("getGenesisHash")) === DEVNET_GENESIS_HASH,
    "unexpected chain",
  );
  return verifyDeployment(
    {
      assertDevnet: () => rpc.assertDevnet(),
      getMultipleAccounts: (addresses, opts) =>
        rpc.getMultipleAccounts(addresses, {
          ...opts,
          commitment: "finalized",
          ...(minContextSlot ? { minContextSlot } : {}),
        }),
    },
    config,
  );
}

async function verifyRecord(
  record: Input | z.infer<typeof CliJourneyEvidenceSchema>,
  rpc: DevnetRpc,
  config: DevnetConfig,
  budget: LaunchBudget,
): Promise<MandateView> {
  const b = LaunchBudgetSchema.parse(budget);
  check(
    record.registryHash === config.registry.registryHash &&
      record.programAddress === config.registry.programAddress &&
      b.registryHash === record.registryHash &&
      b.planner === config.planner,
    "wrong launch",
  );
  const r = await finalizedJourneyRegistry(rpc, config);
  const full = "patient" in record;
  const flows: Flow[] = full
    ? [record.patient, record.completeOnly, record.cli]
    : [record.cli];
  // A grant reference can be shared between two app flows of one owner.
  // It can never be reused as a mandate action.
  const grantSignatures = new Set(
    flows.flatMap((f) => ("grant" in f ? [f.grant.signature] : [])),
  );
  check(
    distinct(flows.map((f) => f.mandate)) &&
      distinct([
        ...grantSignatures,
        ...flows.flatMap((f) => [
          f.setup.signature,
          ...f.fills.map((x) => x.signature),
          ...(f.cancellation ? [f.cancellation.signature] : []),
          ...f.recoveries.map((x) => x.signature),
        ]),
      ]),
    "repeated mandate or transaction",
  );
  const grants = new Map<string, Ref>();
  let spentFees = 0n;
  let protectedAppHolding = false;
  let cliTerminal: MandateView | undefined;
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
        full && f === record.patient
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
      if (!full)
        check(
          m.terms.mode === "patient" &&
            m.accounting.lifecycle === "cancelled" &&
            f.fills[0].kind === "partial",
          "expected Patient fill and owner cancellation",
        );
    }
    const { protectedHolding, inventory } = await setup(
      await history(rpc, f.setup),
      f,
      m,
      r,
    );
    const fees = await replay(rpc, f, m, r, b, !full, inventory);
    if ("grant" in f) {
      spentFees += fees;
      protectedAppHolding ||= protectedHolding;
    }
    for (const rec of f.recoveries)
      await recover(await history(rpc, rec), rec, m, r, "relayer" in f);
    if (f === record.cli) cliTerminal = m;
  }
  check(
    !full || protectedAppHolding,
    "no positive protected holding verified at app setup",
  );
  check(
    spentFees <= BigInt(b.relayerBudgetLamports),
    "relayer budget exceeded",
  );
  check(cliTerminal, "missing CLI terminal state");
  return cliTerminal;
}
