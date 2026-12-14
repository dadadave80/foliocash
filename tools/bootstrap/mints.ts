import { createHash } from "node:crypto";
import {
  AuthorityType,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToCheckedInstruction,
  createSetAuthorityInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  MPL_TOKEN_METADATA_PROGRAM_ID,
  getCreateMetadataAccountV3InstructionDataSerializer,
  getMetadataAccountDataSerializer,
} from "@metaplex-foundation/mpl-token-metadata";
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import { U64Schema } from "@foliocash/contracts";
import type { AccountRead } from "@foliocash/sdk";

export const metadataId = new PublicKey(MPL_TOKEN_METADATA_PROGRAM_ID);
export const LABELS = [
  { name: "FolioCash Test A", symbol: "FCTA" },
  { name: "FolioCash Test B", symbol: "FCTB" },
  { name: "FolioCash Test C", symbol: "FCTC" },
  { name: "FolioCash Test USD", symbol: "FCTUSD" },
] as const;
export function metadataAddress(mint: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("metadata"), metadataId.toBuffer(), mint.toBuffer()],
    metadataId,
  )[0];
}
export async function deriveMint(
  program: string,
  authority: PublicKey,
  index: number,
) {
  if (!Number.isInteger(index) || !LABELS[index])
    throw Error("Unsupported mint index");
  const seed = createHash("sha256")
    .update("foliocash-v1/" + program + "/" + index)
    .digest("hex")
    .slice(0, 32);
  const mint = await PublicKey.createWithSeed(
    authority,
    seed,
    TOKEN_PROGRAM_ID,
  );
  return { mint, seed, ...LABELS[index], metadata: metadataAddress(mint) };
}
export type LaunchMint = Awaited<ReturnType<typeof deriveMint>>;
export function createMint(
  payer: PublicKey,
  authority: PublicKey,
  asset: LaunchMint,
  rent: string,
) {
  const { mint, seed, name, symbol, metadata } = asset;
  // SystemInstruction::CreateAccountWithSeed uses bincode u64s for length, rent and space.
  const data = Buffer.alloc(92 + seed.length);
  data.writeUInt32LE(3);
  data.set(authority.toBytes(), 4);
  data.writeBigUInt64LE(BigInt(seed.length), 36);
  data.write(seed, 44, "utf8");
  data.writeBigUInt64LE(BigInt(U64Schema.parse(rent)), 44 + seed.length);
  data.writeBigUInt64LE(82n, 52 + seed.length);
  data.set(TOKEN_PROGRAM_ID.toBytes(), 60 + seed.length);
  const key = (pubkey: PublicKey, isSigner = false, isWritable = false) => ({
    pubkey,
    isSigner,
    isWritable,
  });
  const allocate = new TransactionInstruction({
    programId: SystemProgram.programId,
    keys: [
      key(payer, true, true),
      key(mint, false, true),
      key(authority, true),
    ],
    data,
  });
  const meta = new TransactionInstruction({
    programId: metadataId,
    keys: [
      key(metadata, false, true),
      key(mint),
      key(authority, true),
      key(payer, true, true),
      key(authority, true),
      key(SystemProgram.programId),
    ],
    data: Buffer.from(
      getCreateMetadataAccountV3InstructionDataSerializer().serialize({
        data: {
          name,
          symbol,
          uri: "",
          sellerFeeBasisPoints: 0,
          creators: null,
          collection: null,
          uses: null,
        },
        isMutable: false,
        collectionDetails: null,
      }),
    ),
  });
  return [
    allocate,
    createInitializeMint2Instruction(mint, 6, authority, null),
    meta,
  ];
}
export function verifyMetadata(
  asset: LaunchMint,
  account: AccountRead | null,
  authority: string,
) {
  if (
    !account ||
    account.address !== asset.metadata.toBase58() ||
    account.owner !== metadataId.toBase58() ||
    account.executable
  )
    throw Error("Wrong metadata account");
  const [d] = getMetadataAccountDataSerializer().deserialize(account.data);
  const clean = (x: string) => x.replace(/\0+$/, "");
  if (
    d.key !== 4 ||
    d.updateAuthority !== authority ||
    d.mint !== asset.mint.toBase58() ||
    d.isMutable ||
    clean(d.name) !== asset.name ||
    clean(d.symbol) !== asset.symbol ||
    clean(d.uri) !== "" ||
    d.sellerFeeBasisPoints !== 0
  )
    throw Error("Immutable test token metadata mismatch");
}
export function allocateSupply(
  payer: PublicKey,
  authority: PublicKey,
  mint: PublicKey,
  allocations: { owner: PublicKey; amount: string }[],
) {
  return allocations.flatMap(({ owner, amount }) => {
    const ata = getAssociatedTokenAddressSync(mint, owner);
    return [
      createAssociatedTokenAccountIdempotentInstruction(
        payer,
        ata,
        owner,
        mint,
      ),
      createMintToCheckedInstruction(
        mint,
        ata,
        authority,
        BigInt(U64Schema.parse(amount)),
        6,
      ),
    ];
  });
}
export function revokeMint(mint: PublicKey, authority: PublicKey) {
  return createSetAuthorityInstruction(
    mint,
    authority,
    AuthorityType.MintTokens,
    null,
  );
}
