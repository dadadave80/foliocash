import { SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { base64 } from "@scure/base";
import {
  AddressSchema,
  SYSTEM_PROGRAM,
  U64Schema,
  type AccountRead,
  type DevnetConfig,
  type MandateView,
  type SourceIndex,
  type Triple,
} from "@foliocash/contracts";
import {
  DevnetRpc,
  deriveAta,
  validateTokenAccount,
  verifyMandateAccount,
  verifyRegistry,
  verifyRegistryAccount,
  verifyMandate,
} from "@foliocash/sdk";
import { ensure } from "../draft";
import { three } from "../format";

export const DEVNET_HTTP = "https://api.devnet.solana.com";
export const DEVNET_WS = "wss://api.devnet.solana.com";
export type BrowserRpc = Pick<
  DevnetRpc,
  | "getSignatureStatus"
  | "getAccount"
  | "getMultipleAccounts"
  | "assertDevnet"
  | "getLatestBlockhash"
  | "send"
  | "simulate"
  | "request"
>;
export const browserRpc = () => new DevnetRpc(DEVNET_HTTP);
const clock = SYSVAR_CLOCK_PUBKEY.toBase58();

// A balance is inventory, never evidence of how much a mandate raised.
export async function readWalletTokens(
  rpc: Pick<BrowserRpc, "assertDevnet" | "getMultipleAccounts">,
  config: DevnetConfig,
  owner: string,
) {
  await rpc.assertDevnet();
  AddressSchema.parse(owner);
  const r = verifyRegistry(config.registry);
  const mints = [...r.sources.map((s) => s.mint), r.settlementMint];
  const atas = mints.map((mint) => deriveAta(owner, mint));
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(
    [r.address, owner, ...atas],
    { commitment: "finalized" },
  );
  const [raw, wallet, ...tokens] = accounts;
  ensure(
    raw &&
      tokens.length === 4 &&
      raw.contextSlot === contextSlot &&
      verifyRegistryAccount(raw, r.address, r.programAddress).registryHash ===
        r.registryHash,
    "Couldn’t verify the devnet markets.",
  );
  ensure(
    wallet === null ||
      (wallet &&
        wallet.address === owner &&
        wallet.contextSlot === contextSlot &&
        !wallet.executable &&
        wallet.owner === SYSTEM_PROGRAM),
    "Couldn’t verify the devnet SOL balance.",
  );
  const amounts = atas.map((address, i) => {
    const a = tokens[i];
    if (a === null) return "0";
    ensure(
      a && a.contextSlot === contextSlot && a.address === address,
      "Incomplete devnet balance.",
    );
    if (a.owner === SYSTEM_PROGRAM && !a.executable && a.data.length === 0)
      return "0";
    return validateTokenAccount(a, {
      address,
      authority: owner,
      mint: mints[i],
    }).amount;
  });
  return {
    contextSlot,
    nativeLamports: wallet?.lamports ?? "0",
    sources: three((i) => amounts[i]),
    cash: amounts[3],
  };
}

function clockTime(account: AccountRead | null, slot: string) {
  ensure(
    account &&
      account.address === clock &&
      account.owner === "Sysvar1111111111111111111111111111111111111" &&
      !account.executable &&
      account.data.length === 40,
    "Devnet time is unavailable. Refresh before signing.",
  );
  const view = new DataView(
    account.data.buffer,
    account.data.byteOffset,
    account.data.byteLength,
  );
  ensure(
    String(view.getBigUint64(0, true)) === slot,
    "Devnet time did not match the account snapshot.",
  );
  return String(view.getBigInt64(32, true));
}
export type ChainPosition = {
  mandate: MandateView;
  unixTimestamp: string;
  contextSlot: string;
  vaults: Triple<string | null | "unavailable">;
};
export function phase(m: MandateView, unixTimestamp: string) {
  if (m.accounting.lifecycle !== "active") return m.accounting.lifecycle;
  return BigInt(unixTimestamp) >= BigInt(m.terms.expiresAtUnixSeconds)
    ? "expired"
    : "active";
}
// Deliberately independent of the planner, market data and pool accounts.
// A missing registry or a malformed vault must not lock the cancel path.
export async function readPosition(
  rpc: BrowserRpc,
  config: DevnetConfig,
  owner: string,
  address: string,
  minimumSlot?: string,
): Promise<ChainPosition> {
  await rpc.assertDevnet();
  AddressSchema.parse(address);
  const r = config.registry,
    vaults = three((i) => deriveAta(address, r.sources[i].mint));
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(
    [address, clock, ...vaults],
    { commitment: "confirmed", minContextSlot: minimumSlot },
  );
  const [raw, time] = accounts;
  ensure(raw, "No mandate was found at this address on devnet.");
  const mandate = verifyMandateAccount(raw, address, r);
  ensure(
    mandate.owner === owner,
    "This mandate belongs to another wallet. Switch to its owner to continue.",
  );
  const unixTimestamp = clockTime(time, contextSlot);
  return {
    mandate,
    contextSlot,
    unixTimestamp,
    vaults: three((i) => {
      const a = accounts[2 + i];
      if (a === null) return null;
      try {
        return validateTokenAccount(a, {
          address: vaults[i],
          mint: r.sources[i].mint,
          authority: address,
        }).amount;
      } catch {
        return "unavailable";
      }
    }),
  };
}
export async function readRecovery(
  rpc: BrowserRpc,
  config: DevnetConfig,
  owner: string,
  address: string,
  index: SourceIndex,
) {
  const position = await readPosition(rpc, config, owner, address);
  const { mandate, contextSlot, unixTimestamp, vaults } = position;
  ensure(
    phase(mandate, unixTimestamp) !== "active",
    "Cancel this mandate or wait for completion or expiry first.",
  );
  const a = await rpc.getAccount(mandate.registryAddress, {
    commitment: "confirmed",
    minContextSlot: contextSlot,
  });
  ensure(a, "The mandate registry could not be read. Check devnet and retry.");
  const registry = verifyRegistryAccount(
    a,
    mandate.registryAddress,
    config.registry.programAddress,
  );
  verifyMandate(mandate, registry);
  const amount = vaults[index];
  ensure(
    amount !== null && amount !== "unavailable",
    "Refresh the mandate to verify the vault before recovery.",
  );
  return { mandate, registry, amount, contextSlot };
}

export function object(value: unknown): Record<string, unknown> {
  ensure(
    value && typeof value === "object" && !Array.isArray(value),
    "Devnet returned incomplete evidence.",
  );
  return value as Record<string, unknown>;
}
// Discovery is a convenience if the worker is paused. Manual address entry
// stays available even when the public RPC disables getProgramAccounts.
export async function discoverMandates(
  rpc: BrowserRpc,
  config: DevnetConfig,
  owner: string,
) {
  await rpc.assertDevnet();
  const payload = object(
    await rpc.request("getProgramAccounts", [
      config.registry.programAddress,
      {
        withContext: true,
        commitment: "confirmed",
        encoding: "base64",
        filters: [
          { dataSize: 388 },
          { memcmp: { offset: 58, bytes: AddressSchema.parse(owner) } },
        ],
      },
    ]),
  );
  const contextSlot = U64Schema.parse(object(payload.context).slot);
  ensure(
    Array.isArray(payload.value),
    "Unable to list mandates. Enter a mandate address instead.",
  );
  return payload.value.map((row) => {
    const { pubkey, account } = object(row),
      a = object(account);
    const address = AddressSchema.parse(pubkey);
    ensure(
      Array.isArray(a.data) &&
        a.data[1] === "base64" &&
        typeof a.data[0] === "string" &&
        a.executable === false,
      "Invalid program account read. Enter a mandate address instead.",
    );
    const mandate = verifyMandateAccount(
      {
        address,
        owner: AddressSchema.parse(a.owner),
        executable: false,
        lamports: U64Schema.parse(a.lamports),
        contextSlot,
        data: base64.decode(a.data[0]),
      },
      address,
      config.registry,
    );
    ensure(
      mandate.owner === owner,
      "A listed mandate belongs to another wallet.",
    );
    return mandate;
  });
}
