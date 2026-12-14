import { auditFiles } from "./audit";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  AddressLookupTableProgram,
  PublicKey,
  SYSVAR_SLOT_HASHES_PUBKEY,
} from "@solana/web3.js";
import {
  DEVNET_GENESIS_HASH,
  DevnetConfigSchema,
  registryRoles,
  type RegistryView,
  type DevnetConfig,
  type AccountRead,
} from "@foliocash/contracts";
import {
  decodeTransaction,
  DevnetRpc,
  readLookupTable,
  validateMint,
  verifyDeployment,
  buildInitializeRegistryInstruction,
} from "@foliocash/sdk";
import { loadPools } from "@foliocash/planner";
import {
  InputSchema,
  checkOperatorPins,
  identities,
  type LaunchInput,
} from "./input";
import { verifyMetadata } from "./mints";
import { verifyLp } from "./pools";
import type { Operator } from "./journal";
const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
export function checkBuild(
  input: LaunchInput,
  programBytes: Uint8Array,
  sidecar: unknown,
) {
  const build = z
    .strictObject({
      sha256: z.literal(input.programSha256),
      bootstrapAuthority: z.literal(input.bootstrapAuthority),
      fixture: z.literal(false),
    })
    .safeParse(sidecar);
  if (
    !build.success ||
    input.bootstrapAuthority ===
      "9C6hybhQ6Aycep9jaUnP6uL9ZYvDjUp1aSkFWPUFJtpj" ||
    programBytes.length < 64 ||
    !Buffer.from(programBytes.subarray(0, 4)).equals(
      Buffer.from([127, 69, 76, 70]),
    ) ||
    createHash("sha256").update(programBytes).digest("hex") !==
      input.programSha256
  )
    throw Error("Executable, bootstrap authority or release build mismatch");
}
export async function verifyExecutable(
  rpc: DevnetRpc,
  input: LaunchInput,
  programBytes: Uint8Array,
) {
  await rpc.assertDevnet();
  checkBuild(
    input,
    programBytes,
    await Bun.file("target/deploy/build.json").json(),
  );
  const p = await rpc.getAccount(input.programAddress, {
    commitment: "finalized",
  });
  const [address] = PublicKey.findProgramAddressSync(
    [new PublicKey(input.programAddress).toBytes()],
    new PublicKey(loader),
  );
  if (
    !p?.executable ||
    p.owner !== loader ||
    p.data.length !== 36 ||
    Buffer.from(p.data).readUInt32LE(0) !== 2 ||
    !address.equals(new PublicKey(p.data.slice(4)))
  )
    throw Error("Invalid program deployment");
  const data = await rpc.getAccount(address.toBase58(), {
    commitment: "finalized",
    minContextSlot: p.contextSlot,
  });
  if (
    !data ||
    data.owner !== loader ||
    data.executable ||
    data.data.length < 45 + programBytes.length
  )
    throw Error("Invalid upgradeable program data");
  const raw = Buffer.from(data.data);
  if (
    raw.readUInt32LE(0) !== 3 ||
    raw[12] !== 1 ||
    !new PublicKey(raw.subarray(13, 45)).equals(
      new PublicKey(input.upgradeAuthority),
    ) ||
    !raw.subarray(45, 45 + programBytes.length).equals(programBytes) ||
    raw.subarray(45 + programBytes.length).some((b) => b !== 0)
  )
    throw Error("Onchain executable hash or upgrade authority mismatch");
  return {
    address: input.programAddress,
    programData: address.toBase58(),
    bytes: programBytes.length,
    slot: raw.readBigUInt64LE(4).toString(),
    upgradeAuthority: input.upgradeAuthority,
    sha256: input.programSha256,
  };
}
export function lookupSlot(bytes: Uint8Array) {
  const tx = decodeTransaction(bytes).message,
    ix = tx.compiledInstructions.at(-1);
  if (
    !ix ||
    !tx.staticAccountKeys[ix.programIdIndex]?.equals(
      AddressLookupTableProgram.programId,
    ) ||
    ix.data.length !== 13 ||
    Buffer.from(ix.data).readUInt32LE() !== 0
  )
    throw Error("Invalid lookup table creation record");
  return String(Buffer.from(ix.data).readBigUInt64LE(4));
}
// The current bank is not in its own SlotHashes. Read its newest actual
// ancestor instead of guessing a parent slot number across skipped slots.
export function recentLookupSlot(account: AccountRead | null) {
  if (
    !account ||
    account.address !== SYSVAR_SLOT_HASHES_PUBKEY.toBase58() ||
    account.owner !== "Sysvar1111111111111111111111111111111111111" ||
    account.executable ||
    account.data.length < 48
  )
    throw Error("Missing slot history sysvar");
  const data = Buffer.from(account.data),
    count = data.readBigUInt64LE(0);
  const slot = data.readBigUInt64LE(8);
  if (
    count < 1n ||
    count > 512n ||
    BigInt(data.length) < 8n + 40n * count ||
    slot === 0n ||
    slot >= BigInt(account.contextSlot)
  )
    throw Error("Invalid lookup table slot history");
  return String(slot);
}
export async function installRegistry(
  op: Operator,
  r: RegistryView,
  planner: string,
): Promise<DevnetConfig> {
  const authority = op.payer.publicKey;
  const recorded = op.journal.get("lookup-create");
  // The seed slot is already atomic with the signed bytes. Before signing a
  // failed simulation leaves no slot behind to age out on a later retry.
  const slot = recorded
    ? lookupSlot(recorded.bytes)
    : recentLookupSlot(
        await op.rpc.getAccount(SYSVAR_SLOT_HASHES_PUBKEY.toBase58(), {
          commitment: "finalized",
        }),
      );
  if (!/^[1-9][0-9]*$/.test(slot)) throw Error("Missing finalized slot");
  const [create, lookupTable] = AddressLookupTableProgram.createLookupTable({
    authority,
    payer: authority,
    recentSlot: BigInt(slot),
  });
  const keys = [r.address, ...registryRoles(r)];
  await op.perform("lookup-create", { instructions: [create] });
  for (let i = 0; i < keys.length; i += 16) {
    const extend = AddressLookupTableProgram.extendLookupTable({
      authority,
      payer: authority,
      lookupTable,
      addresses: keys.slice(i, i + 16).map((k) => new PublicKey(k)),
    });
    await op.perform("lookup-extend-" + i, { instructions: [extend] });
  }
  await op.perform("lookup-freeze", {
    instructions: [
      AddressLookupTableProgram.freezeLookupTable({ authority, lookupTable }),
    ],
  });
  const table = await readLookupTable(op.rpc, lookupTable.toBase58(), keys);
  if (table.state.authority || table.state.addresses.length !== keys.length)
    throw Error("Expected immutable complete lookup table");
  const registry = {
    ...r,
    clientMetadata: { lookupTableAddress: lookupTable.toBase58() },
  };
  await op.perform("registry", {
    instructions: [
      buildInitializeRegistryInstruction(registry, authority.toBase58()),
    ],
    lookupTable: table,
  });
  const config = DevnetConfigSchema.parse({
    genesisHash: DEVNET_GENESIS_HASH,
    registry,
    planner,
  });
  await verifyDeployment(op.rpc, config);
  return config;
}
export function checkSupply(
  info: ReturnType<typeof validateMint>,
  original: string,
  phase: "initial" | "running",
) {
  if (
    info.mintAuthority !== null ||
    BigInt(info.supply) > BigInt(original) ||
    (phase === "initial" && info.supply !== original)
  )
    throw Error("Mint supply or authority mismatch");
}
export async function verifyLaunch(
  rpc: DevnetRpc,
  input: LaunchInput,
  config: DevnetConfig,
  phase: "initial" | "running" = "running",
) {
  const r = await verifyDeployment(rpc, config);
  const { registry, assets, allocation, markets } = await identities(input);
  if (
    config.planner !== input.planner ||
    r.programAddress !== input.programAddress ||
    registry.registryHash !== r.registryHash ||
    !r.clientMetadata?.lookupTableAddress
  )
    throw Error("Launch identity mismatch");
  const lookup = await readLookupTable(
    rpc,
    r.clientMetadata.lookupTableAddress,
    [r.address, ...registryRoles(r)],
  );
  if (
    lookup.state.authority ||
    lookup.state.addresses.length !== registryRoles(r).length + 1
  )
    throw Error("Unexpected launch lookup table");
  const { accounts } = await rpc.getMultipleAccounts(
    assets.flatMap((a) => [a.mint.toBase58(), a.metadata.toBase58()]),
    { commitment: "finalized" },
  );
  const mints = assets.map((a, i) => {
    const m = accounts[2 * i];
    if (!m) throw Error("Missing mint");
    const info = validateMint(m, a.mint.toBase58());
    checkSupply(
      info,
      (allocation.sources[i] ?? allocation.settlement).supply,
      phase,
    );
    verifyMetadata(a, accounts[2 * i + 1], input.mintAuthority);
    return {
      ...info,
      name: a.name,
      symbol: a.symbol,
      metadata: a.metadata.toBase58(),
      freezeAuthority: null,
    };
  });
  const pools = await loadPools(rpc, r);
  const lps = await Promise.all(
    markets.map((m) =>
      verifyLp(rpc, m, new PublicKey(input.liquidityAuthority)),
    ),
  );
  return {
    registry: r.address,
    registryHash: r.registryHash,
    mints,
    pools,
    lps,
    lookupTable: r.clientMetadata.lookupTableAddress,
  };
}
if (import.meta.main) {
  try {
    const env = process.env;
    const rpc = new DevnetRpc(env.SOLANA_RPC_URL ?? "");
    const input = InputSchema.parse(
      await Bun.file(
        env.FOLIOCASH_BOOTSTRAP_INPUT_PATH ?? "config/launch-input.json",
      ).json(),
    );
    checkOperatorPins(input, env);
    const executable = await verifyExecutable(
      rpc,
      input,
      await Bun.file("target/deploy/foliocash.so").bytes(),
    );
    const config = DevnetConfigSchema.parse(
      await Bun.file(
        env.FOLIOCASH_REGISTRY_PATH ?? "config/devnet.json",
      ).json(),
    );
    const verified = await verifyLaunch(rpc, input, config);
    const audit = await auditFiles(rpc, input, config, executable, verified);
    console.log(
      JSON.stringify(
        {
          verifiedAt: new Date().toISOString(),
          executable,
          ...verified,
          ...audit,
        },
        null,
        2,
      ),
    );
  } catch {
    console.error(
      "Registry verification blocked. Check deployment artifact, devnet RPC, launch identities, token authorities, pools, LP custody and manifests.",
    );
    process.exitCode = 1;
  }
}
