import { PublicKey } from "@solana/web3.js";
import {
  CpmmPoolInfoLayout,
  DEVNET_PROGRAM_ID,
  getCreatePoolKeys,
  makeCreateCpmmPoolInInstruction,
} from "@raydium-io/raydium-sdk-v2";
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import BN from "bn.js";
import {
  CPMM_PROGRAM,
  CPMM_AUTHORITY,
  type RegistrySource,
  PositiveU64Schema,
} from "@foliocash/contracts";
import { validateTokenAccount, type DevnetRpc } from "@foliocash/sdk";

export function poolBinding(
  source: PublicKey,
  settlement: PublicKey,
  configId: PublicKey,
) {
  if (source.equals(settlement)) throw Error("Settlement cannot be a source");
  const first = Buffer.compare(source.toBuffer(), settlement.toBuffer()) < 0;
  const [mintA, mintB] = first ? [source, settlement] : [settlement, source];
  const programId = new PublicKey(CPMM_PROGRAM);
  const keys = getCreatePoolKeys({ programId, configId, mintA, mintB });
  if (
    keys.authority.toBase58() !== CPMM_AUTHORITY ||
    !DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM.equals(programId)
  )
    throw Error("Raydium deployment mismatch");
  const entry: RegistrySource = {
    mint: source.toBase58(),
    decimals: 6,
    pool: keys.poolId.toBase58(),
    ammConfig: configId.toBase58(),
    sourceVault: (first ? keys.vaultA : keys.vaultB).toBase58(),
    settlementVault: (first ? keys.vaultB : keys.vaultA).toBase58(),
    observation: keys.observationId.toBase58(),
    sourceTokenIndex: first ? 0 : 1,
  };
  return { ...keys, mintA, mintB, entry, programId };
}
export type Market = ReturnType<typeof poolBinding>;
export function poolInstruction(m: Market, creator: PublicKey, amount: string) {
  const reserve = new BN(PositiveU64Schema.parse(amount), 10);
  const ata = (mint: PublicKey) => getAssociatedTokenAddressSync(mint, creator);
  const ix = makeCreateCpmmPoolInInstruction(
    m.programId,
    creator,
    m.configId,
    m.authority,
    m.poolId,
    m.mintA,
    m.mintB,
    m.lpMint,
    ata(m.mintA),
    ata(m.mintB),
    ata(m.lpMint),
    m.vaultA,
    m.vaultB,
    DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_FEE_ACC,
    TOKEN_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
    m.observationId,
    reserve,
    reserve,
    new BN(0),
  );
  // The CPMM charges its creator for setup. Make the minimum privilege explicit
  // even when the fee payer is the separate bootstrap signer.
  ix.keys[0].isWritable = true;
  return ix;
}
export async function verifyLp(
  rpc: DevnetRpc,
  market: Market,
  creator: PublicKey,
) {
  const address = getAssociatedTokenAddressSync(
    market.lpMint,
    creator,
  ).toBase58();
  const {
    accounts: [pool, lp],
  } = await rpc.getMultipleAccounts([market.entry.pool, address], {
    commitment: "finalized",
  });
  if (!pool || !lp || pool.owner !== CPMM_PROGRAM)
    throw Error("Missing pool or LP custody");
  const state = CpmmPoolInfoLayout.decode(Buffer.from(pool.data));
  if (!state.poolCreator.equals(creator) || !state.mintLp.equals(market.lpMint))
    throw Error("Unexpected LP mint or creator");
  const { amount } = validateTokenAccount(lp, {
    address,
    authority: creator.toBase58(),
    mint: market.lpMint.toBase58(),
  });
  if (BigInt(amount) === 0n) throw Error("LP custody is empty");
  return {
    lpMint: market.lpMint.toBase58(),
    lpOwner: creator.toBase58(),
    address,
    amount,
  };
}
