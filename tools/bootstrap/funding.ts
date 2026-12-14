import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionMessage,
} from "@solana/web3.js";
import {
  CpmmConfigInfoLayout,
  CpmmPoolInfoLayout,
  DEVNET_PROGRAM_ID,
  getCpmmPdaAmmConfigId,
} from "@raydium-io/raydium-sdk-v2";
import {
  CPMM_AUTHORITY,
  CPMM_PROGRAM,
  TOKEN_PROGRAM,
  U64Schema,
  ownerGrant,
  type DevnetConfig,
  type LaunchBudget,
} from "@foliocash/contracts";
import {
  deriveAta,
  validateTokenAccount,
  type DevnetRpc,
} from "@foliocash/sdk";
import { createHash } from "node:crypto";
import { nativeBalance } from "../../apps/worker/src/chain";

export const RESERVES = [
  "5000000000000",
  "1000000000000",
  "5000000000",
] as const;
export const PROGRAMS = { token: TOKEN_PROGRAM, cpmm: CPMM_PROGRAM };
export function feeConfig(index = 0) {
  if (!Number.isSafeInteger(index) || index < 0 || index > 65535)
    throw Error("Invalid AMM config index");
  return getCpmmPdaAmmConfigId(
    new PublicKey(CPMM_PROGRAM),
    index,
  ).publicKey.toBase58();
}
export async function readFeeConfig(rpc: DevnetRpc, index = 0) {
  const address = feeConfig(index);
  const feeAccount = DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_FEE_ACC.toBase58();
  const {
    accounts: [a, program, fee],
    contextSlot,
  } = await rpc.getMultipleAccounts([address, CPMM_PROGRAM, feeAccount]);
  if (
    !program?.executable ||
    !a ||
    a.executable ||
    a.owner !== CPMM_PROGRAM ||
    a.data.length !== CpmmConfigInfoLayout.span ||
    !Buffer.from(a.data.subarray(0, 8)).equals(
      createHash("sha256").update("account:AmmConfig").digest().subarray(0, 8),
    ) ||
    DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_AUTH.toBase58() !== CPMM_AUTHORITY ||
    !fee ||
    fee.owner !== TOKEN_PROGRAM ||
    fee.executable
  )
    throw Error("Unverified Raydium devnet fee configuration");
  const config = CpmmConfigInfoLayout.decode(Buffer.from(a.data));
  if (
    config.index !== index ||
    config.disableCreatePool ||
    BigInt(config.tradeFeeRate.toString()) >= 1000000n
  )
    throw Error("AMM configuration does not permit pool creation");
  return {
    address,
    feeAccount,
    contextSlot,
    index,
    createPoolFee: config.createPoolFee.toString(),
    tradeFeeRate: config.tradeFeeRate.toString(),
    protocolFeeRate: config.protocolFeeRate.toString(),
    fundFeeRate: config.fundFeeRate.toString(),
    creatorFeeRate: config.creatorFeeRate.toString(),
    creatorFeeShareRate: config.creatorFeeShareRate.toString(),
  };
}

export async function rent(rpc: DevnetRpc, size: number) {
  return BigInt(
    U64Schema.parse(
      await rpc.request("getMinimumBalanceForRentExemption", [
        size,
        { commitment: "confirmed" },
      ]),
    ),
  );
}
export async function feeFor(rpc: DevnetRpc, bytes: Uint8Array) {
  const raw = await rpc.request("getFeeForMessage", [
    Buffer.from(bytes).toString("base64"),
    { commitment: "confirmed" },
  ]);
  const fee = BigInt(U64Schema.parse((raw as { value: unknown }).value));
  if (fee <= 0n) throw Error("No current fee quote");
  return fee;
}
/** A read-only one-signature message estimates base fees before any wallet is available.
 * Use getFeeForMessage on each composed transaction again at execution. */
export async function resources(rpc: DevnetRpc) {
  await rpc.assertDevnet();
  const { blockhash, contextSlot } = await rpc.getLatestBlockhash();
  const message = new TransactionMessage({
    payerKey: new PublicKey(CPMM_AUTHORITY),
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 })],
  }).compileToLegacyMessage();
  const baseFee = await feeFor(rpc, message.serialize());
  // Registry, six fixed roles, five distinct roles per source and one
  // shared AMM config. Both directions use the same 23-entry frozen ALT.
  const [
    mint,
    ata,
    mandate,
    registry,
    pool,
    observation,
    alt,
    walletRent,
    metadataRent,
  ] = await Promise.all(
    [
      82,
      165,
      388,
      821,
      CpmmPoolInfoLayout.span,
      4075,
      56 + 32 * 23,
      0,
      607,
    ].map((size) => rent(rpc, size)),
  );
  // Owner may need three vaults, a payout ATA, and all three recovery ATAs.
  const lifecycle = mandate + 7n * ata + 5n * baseFee;
  const grant = ownerGrant(lifecycle.toString());
  const grantFeeAndRent = 4n * ata + baseFee;
  return {
    contextSlot,
    baseFee: String(baseFee),
    mint: String(mint),
    ata: String(ata),
    mandate: String(mandate),
    registry: String(registry),
    pool: String(pool),
    observation: String(observation),
    alt: String(alt),
    walletRent: String(walletRent),
    metadataRent: String(metadataRent),
    lifecycleLamports: String(lifecycle),
    grantLamports: grant,
    grantFeeAndRentLamports: String(grantFeeAndRent),
  };
}
export async function balance(rpc: DevnetRpc, address: string) {
  const v = await rpc.getAccount(address, { commitment: "confirmed" });
  return BigInt(nativeBalance(v, address));
}
export async function treasuryCoverage(
  rpc: DevnetRpc,
  config: DevnetConfig,
  b: LaunchBudget,
) {
  await rpc.assertDevnet();
  if (
    b.registryHash !== config.registry.registryHash ||
    b.planner !== config.planner
  )
    throw Error("Budget identity mismatch");
  const keys = config.registry.sources.map((s) =>
    deriveAta(b.grantTreasury, s.mint),
  );
  const [{ accounts, contextSlot }, walletRent] = await Promise.all([
    rpc.getMultipleAccounts([...keys, b.grantTreasury, b.relayer], {
      commitment: "finalized",
    }),
    rent(rpc, 0),
  ]);
  const native = BigInt(nativeBalance(accounts[3], b.grantTreasury)),
    relayer = BigInt(nativeBalance(accounts[4], b.relayer));
  const sources = accounts.slice(0, 3).map((a, i) =>
    a
      ? validateTokenAccount(a, {
          authority: b.grantTreasury,
          address: keys[i],
          mint: config.registry.sources[i].mint,
        }).amount
      : "0",
  );
  const cost = BigInt(b.grantLamports) + BigInt(b.grantFeeAndRentLamports);
  const possible = [
    BigInt(b.claimLimit),
    (native > walletRent ? native - walletRent : 0n) / cost,
    ...sources.map((n, i) => BigInt(n) / BigInt(b.sourceAmounts[i])),
  ].reduce((x, y) => (x < y ? x : y));
  return {
    contextSlot,
    grantTreasury: b.grantTreasury,
    relayer: b.relayer,
    sourceBalances: sources,
    nativeLamports: String(native),
    relayerLamports: String(relayer),
    minimumRetainedPerWallet: String(walletRent),
    remainingClaimCapacityByBalance: String(possible),
    fullyFunded:
      native >= BigInt(b.grantBudgetLamports) + walletRent &&
      relayer >= BigInt(b.relayerBudgetLamports) + walletRent &&
      sources.every((x, i) => BigInt(x) >= BigInt(b.sourceBudgets[i])),
  };
}

/** Upgradeable loader with --max-len set to the measured executable size.
 * The temporary buffer is reported separately. No upload or signature here. */
export async function programRent(rpc: DevnetRpc, bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 64 || bytes > 10485760 - 45)
    throw Error("Invalid executable length");
  await rpc.assertDevnet();
  const [program, data, buffer] = await Promise.all(
    [36, 45 + bytes, 37 + bytes].map((n) => rent(rpc, n)),
  );
  return {
    bytes,
    accountRent: String(program + data),
    temporaryBufferRent: String(buffer),
    conservativeWorkingBalanceBeforeFees: String(program + data + buffer),
  };
}
