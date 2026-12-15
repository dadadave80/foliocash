import {
  AddressSchema,
  distinct,
  SOURCE_INDICES,
  TOKEN_PROGRAM,
  type MandateView,
} from "@foliocash/contracts";
import { base64 } from "@scure/base";
import {
  decodeTransaction,
  deriveAta,
  encodeMandate,
  isTransactionFailure,
  verifyMandate,
  readMandate,
  sameBytes,
  verifySignedTransaction,
  type SignatureStatus,
} from "@foliocash/sdk";
import { ensure, readUnsigned } from "../draft";
import { object, type BrowserRpc } from "./chain";
import { addressOf, compose, instruction, type Action } from "./orders";
import type { Entry, Update } from "./journal";

export async function verifyStored(rpc: BrowserRpc, entry: Entry) {
  const original = await compose(rpc, entry.action, entry.blockhash);
  const bytes = base64.decode(entry.signedBase64);
  const signature = await verifySignedTransaction(
    bytes,
    original.message.serialize(),
  );
  ensure(
    signature === entry.signature,
    "The stored signature does not match the reviewed transaction.",
  );
  return bytes;
}
type Token = { mint: string; owner: string; amount: bigint };
type Balances = {
  before: bigint[];
  after: bigint[];
  pre: Map<number, Token>;
  post: Map<number, Token>;
};

function tokenBalances(raw: unknown, lamports: bigint[]) {
  ensure(Array.isArray(raw), "The transaction is missing token balances.");
  const result = new Map<number, Token>();
  for (const value of raw) {
    const row = object(value);
    const accountIndex = readUnsigned(row.accountIndex);
    ensure(
      accountIndex < BigInt(lamports.length),
      "Unknown token account index.",
    );
    const index = Number(accountIndex);
    const units = object(row.uiTokenAmount);
    ensure(
      !result.has(index) &&
        lamports[index] > 0n &&
        row.programId === TOKEN_PROGRAM &&
        units.decimals === "6",
      "Could not verify the token account in this transaction.",
    );
    result.set(index, {
      mint: AddressSchema.parse(row.mint),
      owner: AddressSchema.parse(row.owner),
      amount: readUnsigned(units.amount),
    });
  }
  return result;
}

function signedKeys(entry: Entry, meta: Record<string, unknown>) {
  const { message } = decodeTransaction(base64.decode(entry.signedBase64));
  const keys = message.staticAccountKeys.map((k) => k.toBase58());
  const tables = message.addressTableLookups;
  if (tables.length || meta.loadedAddresses != null) {
    const loaded = object(meta.loadedAddresses);
    for (const kind of ["writable", "readonly"] as const) {
      const list = loaded[kind];
      const count = tables.reduce(
        (n, table) =>
          n +
          (kind === "writable"
            ? table.writableIndexes.length
            : table.readonlyIndexes.length),
        0,
      );
      ensure(
        Array.isArray(list) && list.length === count,
        "Missing lookup table data.",
      );
      keys.push(...list.map((v) => AddressSchema.parse(v)));
    }
  }
  // verifyStored has already rebuilt the signed message using the frozen
  // table. Bind each address returned in history to its instruction index.
  const ix = message.compiledInstructions.at(-1);
  const expected = instruction(entry.action);
  ensure(
    keys[0] === entry.owner &&
      distinct(keys) &&
      ix &&
      keys[ix.programIdIndex] === expected.programAddress &&
      sameBytes(ix.data, expected.data) &&
      ix.accountKeyIndexes.length === expected.accounts.length &&
      ix.accountKeyIndexes.every(
        (key, i) => keys[key] === expected.accounts[i].address,
      ),
    "The transaction accounts differ from the signed request.",
  );
  return { keys, instructionCount: message.compiledInstructions.length };
}

function readBalances(
  meta: Record<string, unknown>,
  keys: string[],
  action: Action,
): Balances {
  function amounts(raw: unknown) {
    ensure(
      Array.isArray(raw) && raw.length === keys.length,
      "Missing native account balances.",
    );
    return raw.map(readUnsigned);
  }
  const before = amounts(meta.preBalances);
  const after = amounts(meta.postBalances);
  // Cancellation only includes the wallet, mandate and program accounts.
  const empty = action.kind === "cancel" ? [] : undefined;
  return {
    before,
    after,
    pre: tokenBalances(meta.preTokenBalances ?? empty, before),
    post: tokenBalances(meta.postTokenBalances ?? empty, after),
  };
}

function nativeEffects(
  entry: Entry,
  keys: string[],
  balances: Balances,
  fee: bigint,
  failed: boolean,
) {
  const { action } = entry;
  const { before, after, pre } = balances;
  const maximum = readUnsigned(entry.maximumDebitLamports);
  const error =
    "The wallet fee, account deposits or rent refund could not be verified.";
  ensure(
    fee > 0n && fee === readUnsigned(entry.feeLamports) && maximum >= fee,
    error,
  );
  const expected = [...before];
  const deposit = (i: number, rent: bigint) => {
    ensure(i > 0 && rent > 0n, error);
    // A pre-existing ATA stays untouched. A system-owned address can
    // already hold donations, so only its rent shortfall may be charged.
    if (!pre.has(i) && before[i] < rent) expected[i] = rent;
  };
  if (!failed && action.kind === "create") {
    const r = action.config.registry;
    const address = addressOf(action);
    const mandate = keys.indexOf(address);
    const atas = [
      keys.indexOf(deriveAta(action.params.recipient, r.settlementMint)),
    ];
    for (const i of SOURCE_INDICES)
      if (action.params.terms.caps[i] !== "0")
        atas.push(keys.indexOf(deriveAta(address, r.sources[i].mint)));
    ensure(mandate > 0 && !pre.has(mandate) && atas.every((i) => i > 0), error);
    const budget = maximum - fee;
    const count = BigInt(atas.length);
    let rent =
      action.ataRentLamports === undefined
        ? undefined
        : readUnsigned(action.ataRentLamports);
    if (rent === undefined) {
      // Earlier approvals stored a combined maximum. An actual top-up
      // reveals its rent target. Never substitute today's rent schedule.
      const funded = atas.find((i) => after[i] > before[i]);
      if (funded !== undefined) rent = after[funded];
      else if (after[mandate] > before[mandate]) {
        ensure((budget - after[mandate]) % count === 0n, error);
        rent = (budget - after[mandate]) / count;
      }
    }
    if (rent !== undefined) {
      deposit(mandate, budget - count * rent);
      for (const i of atas) deposit(i, rent);
    }
    ensure(after[mandate] > 0n && atas.every((i) => after[i] > 0n), error);
  }
  if (!failed && action.kind === "recover") {
    const mint = action.registry.sources[action.index].mint;
    const vault = keys.indexOf(deriveAta(action.mandate.address, mint));
    ensure(vault > 0 && before[vault] > 0n, error);
    expected[vault] = 0n;
    deposit(keys.indexOf(deriveAta(entry.owner, mint)), maximum - fee);
  }
  let debit = fee;
  let gross = fee;
  for (let i = 1; i < keys.length; i++) {
    ensure(after[i] === expected[i], error);
    const change = after[i] - before[i];
    debit += change;
    if (change > 0n) gross += change;
  }
  // The owner pays the fee and any new destination deposit before a vault
  // can close. A refund must not mask an unaffordable or excessive charge.
  ensure(
    gross <= maximum && before[0] >= gross && before[0] - after[0] === debit,
    error,
  );
}

function checkTerms(action: Action, latest: MandateView) {
  let expected: MandateView;
  if (action.kind === "create") {
    verifyMandate(latest, action.config.registry);
    expected = { ...latest, ...action.params };
  } else if (action.kind === "recover") {
    verifyMandate(latest, action.registry);
    expected = action.mandate;
    // The program checks recovery eligibility against Clock. Cancellation
    // can land before or after recovery and changes only the lifecycle field.
    if (
      expected.accounting.lifecycle === "active" &&
      latest.accounting.lifecycle === "cancelled"
    )
      expected = {
        ...expected,
        accounting: { ...expected.accounting, lifecycle: "cancelled" },
      };
  } else {
    expected = { ...action.mandate, accounting: latest.accounting };
  }
  ensure(
    sameBytes(encodeMandate(expected), encodeMandate(latest)),
    "The confirmed mandate differs from the approval.",
  );
  if (action.kind === "recover") return;
  const current = latest.accounting;
  if (action.kind === "cancel")
    ensure(
      current.lifecycle === "cancelled",
      "The cancellation could not be verified on devnet.",
    );
  // A later account snapshot may include fills between setup and the read,
  // or a planner fill that committed just before cancellation.
  const prior =
    action.kind === "cancel" ? action.mandate.accounting : undefined;
  const steps = BigInt(current.sequence) - BigInt(prior?.sequence ?? "0");
  const raised = BigInt(current.raised) - BigInt(prior?.raised ?? "0");
  const spent = current.spent.map(
    (v, i) => BigInt(v) - BigInt(prior?.spent[i] ?? "0"),
  );
  ensure(
    steps === 0n
      ? raised === 0n && spent.every((v) => v === 0n)
      : steps > 0n &&
          raised >= steps &&
          (latest.terms.mode === "patient" ||
            (current.lifecycle === "completed" && current.sequence === "1")) &&
          spent.every((v) => v >= 0n) &&
          spent.reduce((sum, v) => sum + v, 0n) >= steps,
    "The mandate's cash and source accounting could not be verified.",
  );
}

function checkMovement(
  action: Action,
  keys: string[],
  balances: Balances,
  failed: boolean,
) {
  const { pre, post } = balances;
  const checked = new Set<number>();
  function account(holder: string, mint: string) {
    const index = keys.indexOf(deriveAta(holder, mint));
    const before = pre.get(index),
      after = post.get(index);
    ensure(
      index > 0 &&
        [before, after].every(
          (v) => !v || (v.mint === mint && v.owner === holder),
        ),
      "A token account does not match its owner or mint.",
    );
    // An already closed vault may have no token row on either side. Every
    // reported balance must still belong to the signed ATA and roll back.
    if (failed)
      ensure(
        before?.amount === after?.amount,
        "An unexpected token movement could not be reconciled.",
      );
    checked.add(index);
    return { before: before?.amount, after: after?.amount };
  }
  let returned: string | null = null;
  if (action.kind === "create") {
    const r = action.config.registry;
    const cash = account(action.params.recipient, r.settlementMint);
    if (!failed)
      ensure(
        cash.after === (cash.before ?? 0n),
        "Funding changed the recipient's existing cash.",
      );
    const address = addressOf(action);
    for (const i of SOURCE_INDICES) {
      const mint = r.sources[i].mint;
      const cap = BigInt(action.params.terms.caps[i]);
      const wallet = account(action.params.owner, mint);
      const vault = account(address, mint);
      if (failed) continue;
      ensure(
        cap === 0n
          ? wallet.before === wallet.after && vault.before === vault.after
          : wallet.before !== undefined &&
              wallet.after !== undefined &&
              wallet.before - wallet.after === cap &&
              vault.after === (vault.before ?? 0n) + cap,
        "Could not verify the approved vault deposits.",
      );
    }
  }
  if (action.kind === "recover") {
    const mint = action.registry.sources[action.index].mint;
    const source = account(action.mandate.address, mint);
    const destination = account(action.mandate.owner, mint);
    if (!failed) {
      ensure(
        source.before !== undefined &&
          source.after === undefined &&
          destination.after === (destination.before ?? 0n) + source.before,
        "The full vault return or account closure could not be verified.",
      );
      returned = String(source.before);
    }
  }
  for (const i of [...pre.keys(), ...post.keys()])
    ensure(checked.has(i), "Unexpected token account in this transaction.");
  return returned;
}

function verifyResult(
  status: SignatureStatus,
  meta: Record<string, unknown>,
  instructionCount: number,
  accountCount: number,
) {
  const err = status.err;
  if (meta.err !== null)
    ensure(
      status.confirmationStatus === "finalized" &&
        isTransactionFailure(meta.err, instructionCount, accountCount),
      "Waiting for a definite rejection.",
    );
  ensure(
    JSON.stringify(meta.err) === JSON.stringify(err) &&
      (!("status" in meta) ||
        JSON.stringify(meta.status) ===
          JSON.stringify(err === null ? { Ok: null } : { Err: err })),
    "The observed transaction result was unexpected.",
  );
}

export async function readEffect(
  rpc: BrowserRpc,
  entry: Entry,
  status: SignatureStatus,
  history?: unknown,
): Promise<Update> {
  const commitment = status.confirmationStatus;
  ensure(
    commitment === "confirmed" || commitment === "finalized",
    "Waiting for confirmation.",
  );
  const raw = object(
    history ??
      (await rpc.request("getTransaction", [
        entry.signature,
        { commitment, encoding: "base64", maxSupportedTransactionVersion: 0 },
      ])),
  );
  const meta = object(raw.meta);
  ensure(
    raw.slot === status.slot &&
      readUnsigned(raw.slot) >= readUnsigned(entry.contextSlot) &&
      Array.isArray(raw.transaction) &&
      raw.transaction.length === 2 &&
      raw.transaction[1] === "base64" &&
      raw.transaction[0] === entry.signedBase64,
    "This transaction has not been matched to the stored signature.",
  );
  const { keys, instructionCount } = signedKeys(entry, meta);
  verifyResult(status, meta, instructionCount, keys.length);
  const failed = status.err !== null;
  const balances = readBalances(meta, keys, entry.action);
  nativeEffects(entry, keys, balances, readUnsigned(meta.fee), failed);
  const returned = checkMovement(entry.action, keys, balances, failed);
  const { submittedAt } = entry;
  if (failed)
    return { stage: "failed", slot: status.slot, returned: null, submittedAt };
  const latest = await readMandate(rpc, addressOf(entry.action), {
    commitment,
    minContextSlot: status.slot,
  });
  ensure(latest, "The signed transaction has no matching mandate yet.");
  checkTerms(entry.action, latest);
  return { stage: commitment, slot: status.slot, returned, submittedAt };
}
