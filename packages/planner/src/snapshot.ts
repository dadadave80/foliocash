import { createHash } from "node:crypto";
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  CpmmConfigInfoLayout,
  CpmmPoolInfoLayout,
  getCpmmPdaAmmConfigId,
  getPdaObservationId,
  getPdaPoolAuthority,
  getPdaVault,
} from "@raydium-io/raydium-sdk-v2";
import {
  AddressSchema,
  CPMM_AUTHORITY,
  CPMM_PROGRAM,
  I64Schema,
  QuoteSnapshotSchema,
  SOURCE_INDICES,
  TOKEN_PROGRAM,
  U64Schema,
  U64_MAX,
  triple,
  type AccountRead,
  type RegistrySource,
  type RegistryView,
  type StoredReferenceObservation,
  type Triple,
} from "@foliocash/contracts";
import {
  checkAccountRead,
  deriveAta,
  validateMint,
  validateTokenAccount,
  verifyMandate,
  verifyMandateAccount,
  verifyRegistry,
  verifyRegistryAccount,
  type MultiAccountReader,
} from "@foliocash/sdk";
import { digest, MAX_SNAPSHOT_AGE_MS, PlannerError } from "./data/provenance";
import { checkReferences } from "./data/reference";
import { reserve, validatePool } from "./quote";
import type { MarketSnapshot, PoolSnapshot } from "./types";

const CLOCK = SYSVAR_CLOCK_PUBKEY.toBase58(),
  SYSVAR_OWNER = "Sysvar1111111111111111111111111111111111111";
const DEX = new PublicKey(CPMM_PROGRAM);
type ReadMap = Map<string, AccountRead | null>;

function missing(): never {
  throw new PlannerError(
    "MARKET_UNAVAILABLE",
    "Required devnet accounts are missing or inconsistent.",
  );
}
function mismatch(): never {
  throw new PlannerError(
    "SNAPSHOT_MISMATCH",
    "Market snapshot inputs do not match their provenance.",
  );
}
function required(map: ReadMap, address: string): AccountRead {
  return map.get(address) ?? missing();
}
function poolAccount(
  map: ReadMap,
  address: string,
  name: string,
  length: number,
) {
  const a = required(map, address);
  const discriminator = createHash("sha256")
    .update("account:" + name)
    .digest()
    .subarray(0, 8);
  if (
    a.owner !== CPMM_PROGRAM ||
    a.executable ||
    a.data.length !== length ||
    !discriminator.equals(a.data.subarray(0, 8))
  )
    missing();
  return Buffer.from(a.data);
}
function readPool(
  map: ReadMap,
  s: RegistrySource,
  settlementMint: string,
): PoolSnapshot {
  const state = poolAccount(map, s.pool, "PoolState", CpmmPoolInfoLayout.span);
  const config = poolAccount(
    map,
    s.ammConfig,
    "AmmConfig",
    CpmmConfigInfoLayout.span,
  );
  const observation = poolAccount(map, s.observation, "ObservationState", 4075);
  if (
    state[390] > 1 ||
    config[9] > 1 ||
    observation[8] > 1 ||
    observation.readUInt16LE(9) >= 100
  )
    missing();
  const p = CpmmPoolInfoLayout.decode(state);
  const c = CpmmConfigInfoLayout.decode(config);
  const poolKey = new PublicKey(s.pool);
  const authority = getPdaPoolAuthority(DEX);
  const configPda = getCpmmPdaAmmConfigId(DEX, c.index);
  const a = s.sourceTokenIndex === 0;
  if (
    p.configId.toBase58() !== s.ammConfig ||
    p.observationId.toBase58() !== s.observation ||
    p.bump !== authority.nonce ||
    authority.publicKey.toBase58() !== CPMM_AUTHORITY ||
    c.bump !== configPda.nonce ||
    configPda.publicKey.toBase58() !== s.ammConfig ||
    p.mintProgramA.toBase58() !== TOKEN_PROGRAM ||
    p.mintProgramB.toBase58() !== TOKEN_PROGRAM ||
    p.mintDecimalA !== 6 ||
    p.mintDecimalB !== 6 ||
    (a ? p.mintA : p.mintB).toBase58() !== s.mint ||
    (a ? p.mintB : p.mintA).toBase58() !== settlementMint ||
    (a ? p.vaultA : p.vaultB).toBase58() !== s.sourceVault ||
    (a ? p.vaultB : p.vaultA).toBase58() !== s.settlementVault ||
    !getPdaVault(DEX, poolKey, p.mintA).publicKey.equals(p.vaultA) ||
    !getPdaVault(DEX, poolKey, p.mintB).publicKey.equals(p.vaultB) ||
    !getPdaObservationId(DEX, poolKey).publicKey.equals(p.observationId) ||
    !poolKey.toBuffer().equals(observation.subarray(11, 43))
  )
    missing();
  const sourceBalance = validateTokenAccount(required(map, s.sourceVault), {
    address: s.sourceVault,
    mint: s.mint,
    authority: CPMM_AUTHORITY,
  }).amount;
  const settlementBalance = validateTokenAccount(
    required(map, s.settlementVault),
    {
      address: s.settlementVault,
      mint: settlementMint,
      authority: CPMM_AUTHORITY,
    },
  ).amount;
  const feesA = {
    protocol: p.protocolFeesMintA.toString(),
    fund: p.fundFeesMintA.toString(),
    creator: p.creatorFeesMintA.toString(),
  };
  const feesB = {
    protocol: p.protocolFeesMintB.toString(),
    fund: p.fundFeesMintB.toString(),
    creator: p.creatorFeesMintB.toString(),
  };
  const sourceAccrued = a ? feesA : feesB,
    settlementAccrued = a ? feesB : feesA;
  const out: PoolSnapshot = {
    pool: s.pool,
    ammConfig: s.ammConfig,
    sourceMint: s.mint,
    settlementMint,
    sourceTokenIndex: s.sourceTokenIndex,
    sourceVault: s.sourceVault,
    settlementVault: s.settlementVault,
    observation: s.observation,
    sourceBalance,
    settlementBalance,
    sourceAccrued,
    settlementAccrued,
    sourceReserve: reserve(sourceBalance, sourceAccrued),
    settlementReserve: reserve(settlementBalance, settlementAccrued),
    tradeFeeRate: c.tradeFeeRate.toString(),
    protocolFeeRate: c.protocolFeeRate.toString(),
    fundFeeRate: c.fundFeeRate.toString(),
    creatorFeeRate: c.creatorFeeRate.toString(),
    creatorFeeShareRate: c.creatorFeeShareRate.toString(),
    enableCreatorFee: p.enableCreatorFee,
    feeOn: p.feeOn as 0 | 1 | 2,
    openTime: p.openTime.toString(),
    status: p.status,
  };
  validatePool(out);
  return out;
}

async function readMarket(
  rpc: MultiAccountReader,
  registry: RegistryView,
  extra: string[],
  minContextSlot?: string,
) {
  const r = verifyRegistry(registry);
  await rpc.assertDevnet();
  const addresses = [
    ...new Set([
      CLOCK,
      TOKEN_PROGRAM,
      CPMM_PROGRAM,
      r.settlementMint,
      ...r.sources.flatMap((s) => [
        s.mint,
        s.pool,
        s.ammConfig,
        s.sourceVault,
        s.settlementVault,
        s.observation,
      ]),
      ...extra,
    ]),
  ];
  // Charge the full read against the freshness budget, including RPC latency.
  const requestedAt = Date.now();
  const { accounts, contextSlot, readStartedAt } =
    await rpc.getMultipleAccounts(addresses, {
      commitment: "confirmed",
      minContextSlot,
    });
  // A grouped read can only shorten the time left for approval or execution.
  if (
    readStartedAt !== undefined &&
    (!Number.isSafeInteger(readStartedAt) ||
      readStartedAt < 0 ||
      readStartedAt > requestedAt)
  )
    missing();
  const fetchedAt = readStartedAt ?? requestedAt;
  if (
    !U64Schema.safeParse(contextSlot).success ||
    accounts.length !== addresses.length ||
    (minContextSlot !== undefined &&
      BigInt(contextSlot) < BigInt(U64Schema.parse(minContextSlot)))
  )
    missing();
  const map: ReadMap = new Map();
  const entries = addresses.map((address, i) => {
    const acc = accounts[i];
    map.set(address, acc);
    if (acc === null) return [address, null];
    checkAccountRead(acc, address);
    if (acc.contextSlot !== contextSlot) missing();
    return [
      address,
      acc.owner,
      acc.lamports,
      acc.executable,
      createHash("sha256").update(acc.data).digest("hex"),
    ];
  });
  const clock = required(map, CLOCK);
  if (
    clock.owner !== SYSVAR_OWNER ||
    clock.executable ||
    clock.data.byteLength !== 40
  )
    missing();
  const clockData = Buffer.from(clock.data);
  if (clockData.readBigUInt64LE(0) !== BigInt(contextSlot)) missing();
  const unixTimestamp = String(clockData.readBigInt64LE(32));
  if (
    !required(map, TOKEN_PROGRAM).executable ||
    !required(map, CPMM_PROGRAM).executable
  )
    missing();
  for (const mint of [r.settlementMint, ...r.sources.map((s) => s.mint)])
    validateMint(required(map, mint), mint);
  const pools = SOURCE_INDICES.map((i) =>
    readPool(map, r.sources[i], r.settlementMint),
  ) as Triple<PoolSnapshot>;
  return {
    map,
    pools,
    contextSlot,
    unixTimestamp,
    fetchedAt,
    accountDigest: digest(entries),
  };
}

/** Bootstrap readback before the immutable registry account has been initialized. */
export async function loadPools(
  rpc: MultiAccountReader,
  registry: RegistryView,
  minContextSlot?: string,
) {
  try {
    const { map, ...out } = await readMarket(rpc, registry, [], minContextSlot);
    return out;
  } catch (e) {
    if (e instanceof PlannerError) throw e;
    missing();
  }
}

export type LoadSnapshotParams = {
  rpc: MultiAccountReader;
  registry: RegistryView;
  references: readonly StoredReferenceObservation[];
  owner?: string;
  mandateAddress?: string;
  minContextSlot?: string;
};

type WithoutId = Omit<MarketSnapshot, "snapshot"> & {
  snapshot: Omit<MarketSnapshot["snapshot"], "id">;
};
export function snapshotId(m: WithoutId) {
  // Bind derived fields as well as the raw account digest to prevent accidental snapshot mixing.
  return digest([
    m.snapshot.registryHash,
    m.snapshot.contextSlot,
    m.snapshot.accountDigest,
    m.snapshot.fetchedAt,
    m.snapshot.referenceObservationIds,
    m.registry.programAddress,
    m.registry.address,
    m.unixTimestamp,
    m.owner,
    m.balances,
    m.mandate,
    m.pools,
  ]);
}

export async function loadSnapshot(
  input: LoadSnapshotParams,
): Promise<MarketSnapshot> {
  try {
    const { rpc, owner, mandateAddress, minContextSlot } = input;
    const registry = verifyRegistry(input.registry);
    const references = checkReferences(
      input.references,
      registry.sources.map((s) => s.mint),
    );
    const inventory = AddressSchema.parse(mandateAddress ?? owner);
    const atas = registry.sources.map((s) => deriveAta(inventory, s.mint));
    const { map, pools, contextSlot, accountDigest, fetchedAt, unixTimestamp } =
      await readMarket(
        rpc,
        registry,
        [
          registry.programAddress,
          registry.address,
          ...atas,
          ...(mandateAddress ? [mandateAddress] : []),
        ],
        minContextSlot,
      );
    if (!required(map, registry.programAddress).executable) missing();
    const actual = verifyRegistryAccount(
      required(map, registry.address),
      registry.address,
      registry.programAddress,
    );
    if (actual.registryHash !== registry.registryHash) mismatch();
    const mandate = mandateAddress
      ? verifyMandateAccount(
          required(map, mandateAddress),
          mandateAddress,
          registry,
        )
      : null;
    if (owner && mandate && owner !== mandate.owner) mismatch();
    const balances = SOURCE_INDICES.map((i) => {
      const a = map.get(atas[i]);
      if (a === null) {
        if (
          mandate &&
          mandate.accounting.lifecycle === "active" &&
          BigInt(mandate.terms.caps[i]) > BigInt(mandate.accounting.spent[i])
        )
          missing();
        return "0";
      }
      if (!a) missing();
      return validateTokenAccount(a, {
        address: atas[i],
        mint: registry.sources[i].mint,
        authority: inventory,
      }).amount;
    }) as Triple<string>;
    const partial = {
      registry,
      pools,
      references,
      balances,
      mandate,
      owner: mandate?.owner ?? inventory,
      unixTimestamp,
      snapshot: {
        contextSlot,
        accountDigest,
        fetchedAt,
        registryHash: registry.registryHash,
        referenceObservationIds: references.map((o) => o.id),
      },
    };
    const market = {
      ...partial,
      snapshot: { ...partial.snapshot, id: snapshotId(partial) },
    };
    assertFresh(market);
    return market;
  } catch (e) {
    if (e instanceof PlannerError) throw e;
    missing();
  }
}

export function assertFresh(m: MarketSnapshot, now = Date.now()) {
  if (
    !m ||
    !QuoteSnapshotSchema.safeParse(m.snapshot).success ||
    !Number.isSafeInteger(now) ||
    m.snapshot.fetchedAt > now ||
    now - m.snapshot.fetchedAt > MAX_SNAPSHOT_AGE_MS
  )
    throw new PlannerError(
      "SNAPSHOT_STALE",
      "Devnet quote expired. Refresh accounts before signing.",
    );
  const registry = verifyRegistry(m.registry);
  checkReferences(
    m.references,
    registry.sources.map((s) => s.mint),
    now,
  );
  if (
    m.snapshot.registryHash !== registry.registryHash ||
    m.snapshot.referenceObservationIds.length !== 3 ||
    !triple(U64Schema).safeParse(m.balances).success ||
    !I64Schema.safeParse(m.unixTimestamp).success ||
    !AddressSchema.safeParse(m.owner).success ||
    m.pools.length !== 3 ||
    snapshotId(m) !== m.snapshot.id
  )
    mismatch();
  if (m.mandate && verifyMandate(m.mandate, registry).owner !== m.owner)
    mismatch();
  // A fast RPC can still return a lagging confirmed bank. Independently
  // bound coarse Clock drift at capture. Read latency stays inside 5 seconds.
  const skew =
    BigInt(m.unixTimestamp) - BigInt(Math.floor(m.snapshot.fetchedAt / 1000));
  if (skew < -15n || skew > 15n)
    throw new PlannerError(
      "SNAPSHOT_STALE",
      "The devnet clock is out of sync. Refresh before signing.",
    );
  for (const i of SOURCE_INDICES) {
    const s = registry.sources[i],
      p = m.pools[i];
    if (
      m.references[i].id !== m.snapshot.referenceObservationIds[i] ||
      s.mint !== p.sourceMint ||
      registry.settlementMint !== p.settlementMint ||
      s.sourceTokenIndex !== p.sourceTokenIndex ||
      s.pool !== p.pool ||
      s.ammConfig !== p.ammConfig ||
      s.sourceVault !== p.sourceVault ||
      s.settlementVault !== p.settlementVault ||
      s.observation !== p.observation
    )
      mismatch();
    validatePool(p);
  }
}

export function validUntilSlot(m: MarketSnapshot) {
  const slot = BigInt(U64Schema.parse(m.snapshot.contextSlot));
  if (slot > U64_MAX - 75n) mismatch();
  return String(slot + 75n);
}
