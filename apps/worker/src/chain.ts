import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { z } from "zod";
import {
  AddressSchema,
  PositiveU64Schema,
  U64Schema,
  SYSTEM_PROGRAM,
  type AccountRead,
  type RegistryView,
  type Triple,
} from "@foliocash/contracts";
import {
  deriveAta,
  validateTokenAccount,
  verifyMandateAccount,
  type DevnetRpc,
} from "@foliocash/sdk";

export type Chain = Pick<
  DevnetRpc,
  | "getAccount"
  | "getMultipleAccounts"
  | "getLatestBlockhash"
  | "getSignatureStatus"
  | "assertDevnet"
  | "request"
  | "send"
  | "simulate"
>;
export const CLOCK = SYSVAR_CLOCK_PUBKEY.toBase58();
export function clock(a: AccountRead | null, slot: string) {
  if (
    !a ||
    a.address !== CLOCK ||
    a.owner !== "Sysvar1111111111111111111111111111111111111" ||
    a.executable ||
    a.data.length !== 40 ||
    a.contextSlot !== slot
  )
    throw Error("Invalid clock");
  const d = Buffer.from(a.data);
  if (d.readBigUInt64LE() !== BigInt(slot)) throw Error("Stale clock");
  return d.readBigInt64LE(32).toString();
}
export function nativeBalance(a: AccountRead | null, address: string) {
  if (!a) return "0";
  if (
    a.address !== address ||
    a.executable ||
    a.owner !== SYSTEM_PROGRAM ||
    a.data.length !== 0
  )
    throw Error("Invalid wallet");
  return U64Schema.parse(a.lamports);
}
export function spendable(lamports: string, minimum: bigint) {
  const total = BigInt(U64Schema.parse(lamports));
  if (minimum <= 0n) throw Error("Missing wallet rent requirement");
  return total > minimum ? (total - minimum).toString() : "0";
}
export const rent = async (rpc: Chain, size: number) =>
  BigInt(
    PositiveU64Schema.parse(
      await rpc.request("getMinimumBalanceForRentExemption", [
        size,
        { commitment: "confirmed" },
      ]),
    ),
  );
export async function feeFor(rpc: Chain, message: Uint8Array) {
  const response = await rpc.request("getFeeForMessage", [
    Buffer.from(message).toString("base64"),
    { commitment: "confirmed" },
  ]);
  return BigInt(z.object({ value: PositiveU64Schema }).parse(response).value);
}

export async function readPortfolio(
  rpc: Pick<Chain, "getMultipleAccounts">,
  registry: RegistryView,
  owner: string,
  minContextSlot?: string,
) {
  const mints = [
    ...registry.sources.map((s) => s.mint),
    registry.settlementMint,
  ];
  const keys = mints.map((m) => deriveAta(owner, m));
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(
    [CLOCK, owner, ...keys],
    { commitment: "confirmed", minContextSlot },
  );
  if (accounts.length !== 6) throw Error("Incomplete wallet read");
  const values = keys.map((address, i) => {
    const a = accounts[i + 2];
    // A system-owned, prefunded ATA may still be created idempotently.
    return !a ||
      (a.owner === SYSTEM_PROGRAM && a.data.length === 0 && !a.executable)
      ? "0"
      : validateTokenAccount(a, { address, authority: owner, mint: mints[i] })
          .amount;
  });
  return {
    contextSlot,
    unixTimestamp: clock(accounts[0], contextSlot),
    nativeLamports: nativeBalance(accounts[1], owner),
    balances: values.slice(0, 3) as Triple<string>,
    settlement: values[3],
  };
}
export async function mandateState(
  rpc: Chain,
  registry: RegistryView,
  address: string,
  minContextSlot?: string,
) {
  const keys = registry.sources.map((s) => deriveAta(address, s.mint));
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(
    [CLOCK, address, ...keys],
    { commitment: "confirmed", minContextSlot },
  );
  if (accounts.length !== 5 || !accounts[1]) return null;
  const mandate = verifyMandateAccount(accounts[1], address, registry);
  const vaults = keys.map((key, i) => {
    const a = accounts[2 + i];
    return a
      ? validateTokenAccount(a, {
          address: key,
          mint: registry.sources[i].mint,
          authority: address,
        }).amount
      : null;
  }) as Triple<string | null>;
  return {
    mandate,
    contextSlot,
    unixTimestamp: clock(accounts[0], contextSlot),
    vaults,
  };
}

const programRead = z.object({
  context: z.object({ slot: U64Schema }),
  value: z.array(
    z.object({
      pubkey: AddressSchema,
      account: z.object({
        data: z.tuple([z.base64(), z.literal("base64")]),
        executable: z.boolean(),
        owner: AddressSchema,
        lamports: U64Schema,
      }),
    }),
  ),
});
export async function scanMandates(
  rpc: Chain,
  r: RegistryView,
  role: "planner" | "owner",
  key: string,
  minContextSlot?: string,
) {
  const config = {
    commitment: "confirmed",
    encoding: "base64",
    withContext: true,
    ...(minContextSlot ? { minContextSlot: BigInt(minContextSlot) } : {}),
    filters: [
      { dataSize: 388 },
      {
        memcmp: {
          offset: role === "planner" ? 90 : 58,
          bytes: AddressSchema.parse(key),
        },
      },
    ],
  };
  const { context, value } = programRead.parse(
    await rpc.request("getProgramAccounts", [r.programAddress, config]),
  );
  if (minContextSlot && BigInt(context.slot) < BigInt(minContextSlot))
    throw Error("Stale discovery");
  const seen = new Set<string>();
  const mandates = value.map(({ pubkey, account: a }) => {
    const m = verifyMandateAccount(
      {
        ...a,
        address: pubkey,
        data: Buffer.from(a.data[0], "base64"),
        contextSlot: context.slot,
      },
      pubkey,
      r,
    );
    if (m[role] !== key || seen.has(pubkey))
      throw Error("Invalid mandate discovery");
    seen.add(pubkey);
    return m;
  });
  return { contextSlot: context.slot, mandates };
}
