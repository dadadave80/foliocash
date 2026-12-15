import {
  AddressSchema,
  TOKEN_PROGRAM,
  U64Schema,
  distinct,
  type CreateMandateParams,
  type ExecuteBatchParams,
  type MandateView,
  type RegistryView,
  type SourceIndex,
} from "@foliocash/contracts";
import type { VersionedMessage } from "@solana/web3.js";
import { deriveAta, deriveMandateAddress } from "./addresses";
import { buildExecuteBatchInstruction } from "./builders";
import { invariant } from "./errors";
import { record } from "./rpc";
import { sameBytes } from "./transaction";

export type RollbackAction =
  | { kind: "grant"; registry: RegistryView; owner: string; treasury: string }
  | { kind: "cancel" }
  | { kind: "create"; registry: RegistryView; intent: CreateMandateParams }
  | {
      kind: "recover";
      registry: RegistryView;
      mandate: MandateView;
      sourceIndex: SourceIndex;
    }
  | {
      kind: "execute" | "stale-probe";
      registry: RegistryView;
      mandate: MandateView;
      params: ExecuteBatchParams;
    };

function check(value: unknown): asserts value {
  invariant(
    value,
    "INVALID_RECEIPT",
    "Invalid token accounts or lookup resolution in rollback evidence",
  );
}

// The caller verifies the signature and rebuilds the message from the original
// intent and frozen table. Here we bind the RPC's expanded indices to that intent.
function tokenMints(
  a: RollbackAction,
  message: VersionedMessage,
  keys: string[],
) {
  const bindings = new Map<string, string>();
  const ata = (owner: string, mint: string) =>
    bindings.set(deriveAta(owner, mint), mint);
  if (a.kind === "cancel") return bindings;
  const r = a.registry;
  switch (a.kind) {
    case "grant":
      for (const { mint } of r.sources) {
        ata(a.owner, mint);
        ata(a.treasury, mint);
      }
      ata(a.owner, r.settlementMint);
      break;
    case "create": {
      const m = deriveMandateAddress(
        r.programAddress,
        a.intent.owner,
        a.intent.nonceHex,
      );
      for (const { mint } of r.sources) {
        ata(a.intent.owner, mint);
        ata(m, mint);
      }
      ata(a.intent.recipient, r.settlementMint);
      break;
    }
    case "recover": {
      const mint = r.sources[a.sourceIndex].mint;
      ata(a.mandate.owner, mint);
      ata(a.mandate.address, mint);
      break;
    }
    case "execute":
    case "stale-probe": {
      const plan = buildExecuteBatchInstruction(r, a.mandate, a.params);
      const ix = message.compiledInstructions.at(-1);
      check(
        ix &&
          keys[ix.programIdIndex] === plan.programAddress &&
          sameBytes(ix.data, plan.data) &&
          ix.accountKeyIndexes.length === plan.accounts.length &&
          ix.accountKeyIndexes.every(
            (n, i) => keys[n] === plan.accounts[i].address,
          ),
      );
      bindings.set(a.mandate.recipientAta, r.settlementMint);
      for (const { sourceIndex } of a.params.legs) {
        const s = r.sources[sourceIndex];
        ata(a.mandate.address, s.mint);
        bindings.set(s.sourceVault, s.mint);
        bindings.set(s.settlementVault, r.settlementMint);
      }
    }
  }
  return bindings;
}

/** A failed transaction may have no token observations. If present, every
 * row must refer to a possible funded SPL account and match on both sides.
 * A changed ATA authority may itself be the reason the instruction failed. */
export function verifyRollbackTokens(
  message: VersionedMessage,
  meta: Record<string, unknown>,
  action: RollbackAction,
) {
  const keys = message.staticAccountKeys.map((k) => k.toBase58());
  const tables = message.addressTableLookups;
  if (tables.length)
    check(
      action.kind === "execute" &&
        tables.length === 1 &&
        tables[0].accountKey.toBase58() ===
          action.registry.clientMetadata?.lookupTableAddress,
    );
  if (tables.length || "loadedAddresses" in meta) {
    const loaded = record(meta.loadedAddresses);
    for (const section of ["writable", "readonly"] as const) {
      const rows = loaded[section];
      const expected =
        tables[0]?.[
          section === "writable" ? "writableIndexes" : "readonlyIndexes"
        ].length ?? 0;
      check(Array.isArray(rows) && rows.length === expected);
      for (const row of rows) keys.push(AddressSchema.parse(row));
    }
  }
  check(distinct(keys));
  const bindings = tokenMints(action, message, keys);
  if (!("preTokenBalances" in meta || "postTokenBalances" in meta)) return;
  function read(rows: unknown, balances: unknown) {
    check(
      Array.isArray(rows) &&
        rows.length <= bindings.size &&
        Array.isArray(balances) &&
        balances.length === keys.length,
    );
    const seen = new Map<string, string>();
    for (const value of rows) {
      const row = record(value),
        quantity = record(row.uiTokenAmount);
      const index = U64Schema.parse(row.accountIndex);
      check(BigInt(index) < BigInt(keys.length) && !seen.has(index));
      const n = Number(index); // bounded account index, never a quantity
      check(
        bindings.has(keys[n]) &&
          bindings.get(keys[n]) === row.mint &&
          row.programId === TOKEN_PROGRAM &&
          quantity.decimals === "6" &&
          BigInt(U64Schema.parse(balances[n])) > 0n,
      );
      seen.set(
        index,
        AddressSchema.parse(row.owner) + "/" + U64Schema.parse(quantity.amount),
      );
    }
    return seen;
  }
  const before = read(meta.preTokenBalances, meta.preBalances);
  const after = read(meta.postTokenBalances, meta.postBalances);
  check(before.size === after.size);
  for (const [index, value] of before) check(value === after.get(index));
}
