// Isolated, hand-packed legacy accounts for planner tests. These do not represent a deployment.
import { createHash } from "node:crypto";
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import {
  getCpmmPdaAmmConfigId,
  getPdaObservationId,
  getPdaVault,
} from "@raydium-io/raydium-sdk-v2";
import {
  CPMM_AUTHORITY,
  CPMM_PROGRAM,
  TOKEN_PROGRAM,
  SOURCE_INDICES,
  type AccountRead,
  type MandateTerms,
  type MandateView,
  type Triple,
  decodeMandate,
  encodeMandate,
  encodeRegistry,
  registryPayload,
  registryPayloadHash,
} from "@foliocash/contracts";
import { deriveAta, type MultiAccountReader } from "@foliocash/sdk";
import vector from "../../../test-vectors/wire/v1.json";
import { registry as original, series } from "./references";
import { loadSnapshot } from "../src";

const dex = new PublicKey(CPMM_PROGRAM),
  config = getCpmmPdaAmmConfigId(dex, 0);
const key = (address: string) => new PublicKey(address).toBytes();
const discriminator = (name: string) =>
  createHash("sha256")
    .update("account:" + name)
    .digest()
    .subarray(0, 8);
export const UNIT = 1_000_000n;
export const units = (x: bigint) => String(x * UNIT);
export const contextSlot = "9007199254740993";

export function terms(patch: Partial<MandateTerms> = {}): MandateTerms {
  return {
    target: units(750n),
    surplus: "7500000",
    expiresAtUnixSeconds: "9223372036854775807",
    mode: "patient",
    caps: [units(500n), units(500n), units(500n)],
    floors: [
      { num: "19", den: "20" },
      { num: "19", den: "20" },
      { num: "19", den: "20" },
    ],
    ...patch,
  };
}

export function marketFixture(
  options: {
    inventory?: Triple<string>;
    reserves?: Triple<string>;
    outputs?: Triple<string>;
    prices?: string[];
    terms?: MandateTerms;
    accounting?: Partial<MandateView["accounting"]>;
    funded?: boolean;
    feeOn?: 0 | 1 | 2;
    creator?: boolean;
    sourceSide?: 0 | 1;
    now?: number;
  } = {},
) {
  const now = options.now ?? Date.now();
  const registry = structuredClone(original);
  for (const [i, s] of registry.sources.entries()) {
    const pk = new PublicKey(s.pool);
    s.ammConfig = config.publicKey.toBase58();
    s.sourceTokenIndex = options.sourceSide ?? (i === 1 ? 1 : 0);
    s.sourceVault = getPdaVault(
      dex,
      pk,
      new PublicKey(s.mint),
    ).publicKey.toBase58();
    s.settlementVault = getPdaVault(
      dex,
      pk,
      new PublicKey(registry.settlementMint),
    ).publicKey.toBase58();
    s.observation = getPdaObservationId(dex, pk).publicKey.toBase58();
  }
  registry.registryHash = registryPayloadHash(registryPayload(registry));
  const mandate = decodeMandate(
    vector.mandate,
    Buffer.from(vector.accounts.active, "hex"),
  );
  mandate.registryHash = registry.registryHash;
  mandate.terms = options.terms ?? terms();
  mandate.accounting = {
    ...mandate.accounting,
    sequence: "0",
    ...options.accounting,
  };
  const owner = mandate.owner,
    authority = options.funded ? mandate.address : owner;
  const records = new Map<string, AccountRead>();
  function put(
    address: string,
    owner: string,
    data: Uint8Array,
    executable = false,
  ) {
    records.set(address, {
      address,
      owner,
      data,
      executable,
      lamports: "123456",
      contextSlot,
    });
  }
  function token(
    address: string,
    mint: string,
    authority: string,
    amount: bigint,
  ) {
    const data = Buffer.alloc(165);
    data.set(key(mint));
    data.set(key(authority), 32);
    data.writeBigUInt64LE(amount, 64);
    data[108] = 1;
    put(address, TOKEN_PROGRAM, data);
  }
  const clock = Buffer.alloc(40);
  clock.writeBigUInt64LE(BigInt(contextSlot), 0);
  clock.writeBigInt64LE(BigInt(Math.floor(now / 1000)), 32);
  put(
    SYSVAR_CLOCK_PUBKEY.toBase58(),
    "Sysvar1111111111111111111111111111111111111",
    clock,
  );
  for (const id of [registry.programAddress, TOKEN_PROGRAM, CPMM_PROGRAM])
    put(id, registry.programAddress, Buffer.alloc(0), true);
  for (const mint of [
    registry.settlementMint,
    ...registry.sources.map((s) => s.mint),
  ]) {
    const data = Buffer.alloc(82);
    data[44] = 6;
    data[45] = 1;
    data.writeBigUInt64LE(10000000000000000n, 36);
    put(mint, TOKEN_PROGRAM, data);
  }
  const c = Buffer.alloc(236);
  c.set(discriminator("AmmConfig"));
  c[8] = config.nonce;
  c.writeBigUInt64LE(2500n, 12);
  c.writeBigUInt64LE(120000n, 20);
  c.writeBigUInt64LE(40000n, 28);
  c.writeBigUInt64LE(1000n, 108);
  c.writeBigUInt64LE(300000n, 116);
  put(config.publicKey.toBase58(), CPMM_PROGRAM, c);
  for (const i of SOURCE_INDICES) {
    const s = registry.sources[i];
    const p = Buffer.alloc(637);
    p.set(discriminator("PoolState"));
    p.set(key(s.ammConfig), 8);
    p.set(key(s.observation), 296);
    p.set(key(TOKEN_PROGRAM), 232);
    p.set(key(TOKEN_PROGRAM), 264);
    p[328] = 255;
    p[331] = 6;
    p[332] = 6;
    p[389] = options.feeOn ?? 0;
    p[390] = options.creator ? 1 : 0;
    const side = s.sourceTokenIndex;
    p.set(key(s.mint), 168 + 32 * side);
    p.set(key(registry.settlementMint), 168 + 32 * (1 - side));
    p.set(key(s.sourceVault), 72 + 32 * side);
    p.set(key(s.settlementVault), 72 + 32 * (1 - side));
    const amounts = [5000000n, 1000000n, 5000n];
    const reserve = options.reserves
      ? BigInt(options.reserves[i])
      : amounts[i] * UNIT;
    const settlement = options.outputs ? BigInt(options.outputs[i]) : reserve;
    for (const offset of [341, 357, 397]) {
      p.writeBigUInt64LE(500n, offset + 8 * side);
      p.writeBigUInt64LE(1234n, offset + 8 * (1 - side));
    }
    token(s.sourceVault, s.mint, CPMM_AUTHORITY, reserve + 1500n);
    token(
      s.settlementVault,
      registry.settlementMint,
      CPMM_AUTHORITY,
      settlement + 3702n,
    );
    put(s.pool, CPMM_PROGRAM, p);
    const observation = Buffer.alloc(4075);
    observation.set(discriminator("ObservationState"));
    observation.set(key(s.pool), 11);
    put(s.observation, CPMM_PROGRAM, observation);
    const balance = BigInt(options.inventory?.[i] ?? units(500n));
    token(deriveAta(authority, s.mint), s.mint, authority, balance);
  }
  put(registry.address, registry.programAddress, encodeRegistry(registry));
  put(mandate.address, registry.programAddress, encodeMandate(mandate));
  const calls: string[] = [];
  const rpc: MultiAccountReader = {
    async assertDevnet() {
      calls.push("genesis");
    },
    async getMultipleAccounts(addresses) {
      calls.push("accounts");
      return {
        contextSlot,
        accounts: addresses.map((x) => records.get(x) ?? null),
      };
    },
  };
  const references = series(
    registry.sources.map((s) => s.mint),
    options.prices,
    now,
  );
  const input = {
    rpc,
    registry,
    references,
    owner,
    mandateAddress: options.funded ? mandate.address : undefined,
  };
  return {
    input,
    records,
    calls,
    registry,
    owner,
    mandate,
    load: () => loadSnapshot(input),
  };
}
