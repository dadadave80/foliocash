/** Isolated validator only. Synthetic actors with synthetic or copied public markets. */
import type { LaunchCopy } from "./launch-copy";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  ATA_PROGRAM,
  CPMM_AUTHORITY,
  CPMM_PROGRAM,
  SOURCE_INDICES,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  registryPayloadHash,
  type RegistryPayload,
  type RegistryView,
} from "@foliocash/contracts";
import { deriveAta, registryPda } from "@foliocash/sdk";

const sha = (s: string) => createHash("sha256").update(s).digest();
const identity = (label: string) =>
  new PublicKey(sha("foliocash-local-only-" + label)).toBase58();
const k = (address: string) => new PublicKey(address).toBuffer();
const dex = new PublicKey(CPMM_PROGRAM);
const pda = (domain: string, ...keys: string[]) =>
  PublicKey.findProgramAddressSync(
    [Buffer.from(domain), ...keys.map(k)],
    dex,
  )[0].toBase58();
function writeKey(data: Buffer, start: number, address: string) {
  data.set(k(address), start);
}
function state(name: string, size: number) {
  const d = Buffer.alloc(size);
  d.set(sha("account:" + name).subarray(0, 8));
  return d;
}
function mint(supply: bigint) {
  const d = Buffer.alloc(82);
  d.writeBigUInt64LE(supply, 36);
  d[44] = 6;
  d[45] = 1;
  return d;
}
function token(mint: string, owner: string, balance: bigint) {
  const d = Buffer.alloc(165);
  writeKey(d, 0, mint);
  writeKey(d, 32, owner);
  d.writeBigUInt64LE(balance, 64);
  d[108] = 1;
  return d;
}

export type FixtureOptions = {
  launchCopy?: LaunchCopy;
  ownerSourceAmount?: bigint;
  treasurySourceAmount?: bigint;
  ownerLamports?: bigint;
  treasuryLamports?: bigint;
};
export async function fixture(dir: string, options: FixtureOptions = {}) {
  const {
    ownerSourceAmount = 500_000_000n,
    treasurySourceAmount = 0n,
    ownerLamports = 1_000_000_000n,
    treasuryLamports = 1_000_000_000n,
  } = options;
  for (const n of [
    ownerSourceAmount,
    treasurySourceAmount,
    ownerLamports,
    treasuryLamports,
  ]) {
    if (typeof n !== "bigint" || n < 0n || n > 0xffffffffffffffffn)
      throw Error("Invalid synthetic genesis amount");
  }
  await mkdir(dir, { mode: 0o700 });
  // Deterministic public test authority matches tools/build-sbf.sh --test-only.
  const bootstrap = Keypair.fromSeed(
    Uint8Array.from({ length: 32 }, (_, i) => i + 1),
  );
  const owner = Keypair.generate(),
    treasury = Keypair.generate(),
    planner = Keypair.generate(),
    relayer = Keypair.generate(),
    recipient = Keypair.generate().publicKey.toBase58();
  const programAddress = identity("program");
  const genesis = async (
    pubkey: string,
    owner: string,
    data: Buffer,
    lamports = 1_000_000_000n,
  ) => {
    // Solana account dumps require a numeric token for lamports. Serialize the
    // fixed genesis amount from a decimal lexeme, never a floating-point value.
    const body = JSON.stringify({
      pubkey,
      account: {
        lamports: "LOCAL_TEST_LAMPORTS",
        owner,
        data: [data.toString("base64"), "base64"],
        executable: false,
        rentEpoch: 0,
        space: data.byteLength,
      },
    });
    await writeFile(
      join(dir, pubkey + ".json"),
      body.replace('"LOCAL_TEST_LAMPORTS"', lamports.toString()),
      { mode: 0o600 },
    );
  };
  if (ownerLamports)
    await genesis(
      owner.publicKey.toBase58(),
      SYSTEM_PROGRAM,
      Buffer.alloc(0),
      ownerLamports,
    );
  if (treasuryLamports)
    await genesis(
      treasury.publicKey.toBase58(),
      SYSTEM_PROGRAM,
      Buffer.alloc(0),
      treasuryLamports,
    );
  for (const id of [
    relayer.publicKey.toBase58(),
    planner.publicKey.toBase58(),
    recipient,
  ])
    await genesis(id, SYSTEM_PROGRAM, Buffer.alloc(0));

  if (options.launchCopy) {
    const { accounts, registry, tableAddress } = options.launchCopy;
    for (const a of accounts) {
      const data = Buffer.from(a.data);
      // The frozen ALT already contains these keys. Activate them at local
      // genesis without changing the real membership, order or authority.
      if (a.address === tableAddress) data.writeBigUInt64LE(0n, 12);
      await genesis(a.address, a.owner, data, BigInt(a.lamports));
    }
    const ownerId = owner.publicKey.toBase58();
    for (const s of registry.sources) {
      await genesis(
        deriveAta(ownerId, s.mint),
        TOKEN_PROGRAM,
        token(s.mint, ownerId, ownerSourceAmount),
      );
    }
    return {
      bootstrap,
      owner,
      planner,
      relayer,
      recipient,
      registry,
      treasury,
    };
  }

  const [config, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("amm_config"), Buffer.from([0, 1])],
    dex,
  );
  const ammConfig = config.toBase58(),
    settlementMint = identity("cash");
  const configData = state("AmmConfig", 236);
  configData[8] = bump;
  configData[10] = 1;
  configData.writeBigUInt64LE(2500n, 12);
  configData.writeBigUInt64LE(120000n, 20);
  configData.writeBigUInt64LE(40000n, 28);
  configData.writeBigUInt64LE(1000n, 108);
  await genesis(ammConfig, CPMM_PROGRAM, configData);
  const reserves = [5_000_000_000_000n, 1_000_000_000_000n, 5_000_000_000n];
  await genesis(
    settlementMint,
    TOKEN_PROGRAM,
    mint(reserves.reduce((a, b) => a + b, 0n)),
  );
  const sources = await Promise.all(
    SOURCE_INDICES.map(async (i) => {
      const source = identity("source" + i),
        reserve = reserves[i];
      const [m0, m1] = [source, settlementMint].sort((a, b) =>
        Buffer.compare(k(a), k(b)),
      );
      const pool = pda("pool", ammConfig, m0, m1);
      const observation = pda("observation", pool);
      const vault = (m: string) => pda("pool_vault", pool, m);
      const sourceVault = vault(source),
        settlementVault = vault(settlementMint);
      await genesis(
        source,
        TOKEN_PROGRAM,
        mint(reserve + ownerSourceAmount + treasurySourceAmount),
      );
      for (const [wallet, n] of [
        [owner, ownerSourceAmount],
        [treasury, treasurySourceAmount],
      ] as const) {
        if (!n) continue;
        const key = wallet.publicKey.toBase58();
        await genesis(
          deriveAta(key, source),
          TOKEN_PROGRAM,
          token(source, key, n),
        );
      }
      await genesis(
        sourceVault,
        TOKEN_PROGRAM,
        token(source, CPMM_AUTHORITY, reserve),
      );
      await genesis(
        settlementVault,
        TOKEN_PROGRAM,
        token(settlementMint, CPMM_AUTHORITY, reserve),
      );
      const p = state("PoolState", 637);
      [
        ammConfig,
        bootstrap.publicKey.toBase58(),
        vault(m0),
        vault(m1),
        pda("pool_lp_mint", pool),
        m0,
        m1,
        TOKEN_PROGRAM,
        TOKEN_PROGRAM,
        observation,
      ].forEach((key, j) => writeKey(p, 8 + 32 * j, key));
      p.set([255, 0, 9, 6, 6], 328);
      p.writeBigUInt64LE(reserve, 333);
      // Pool 0 has no creator fee. Pool 1 charges on input and 2 on output.
      if (i !== 0) {
        const feeMint = i === 1 ? source : settlementMint;
        p[389] = m0 === feeMint ? 1 : 2;
        p[390] = 1;
      }
      const o = state("ObservationState", 4075);
      writeKey(o, 11, pool);
      await genesis(observation, CPMM_PROGRAM, o);
      await genesis(pool, CPMM_PROGRAM, p);
      return {
        mint: source,
        decimals: 6 as const,
        pool,
        ammConfig,
        sourceVault,
        settlementVault,
        observation,
        sourceTokenIndex: m0 === source ? (0 as const) : (1 as const),
      };
    }),
  );
  const payload: RegistryPayload = {
    version: 1,
    network: "devnet",
    tokenProgram: TOKEN_PROGRAM,
    associatedTokenProgram: ATA_PROGRAM,
    cpmmProgram: CPMM_PROGRAM,
    cpmmAuthority: CPMM_AUTHORITY,
    settlementMint,
    settlementDecimals: 6,
    sources: [sources[0], sources[1], sources[2]],
  };
  const registry: RegistryView = {
    ...payload,
    ...registryPda(programAddress),
    programAddress,
    registryHash: registryPayloadHash(payload),
  };
  return { bootstrap, owner, planner, relayer, recipient, registry, treasury };
}
