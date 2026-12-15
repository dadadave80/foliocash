/** Public test data for an isolated validator. Never load a wallet or a live endpoint here. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  AddressSchema,
  CPMM_AUTHORITY,
  CPMM_PROGRAM,
  DEVNET_GENESIS_HASH,
  HashSchema,
  U64Schema,
  registryRoles,
  type RegistryView,
} from "@foliocash/contracts";
import {
  validateMint,
  validateTokenAccount,
  verifyRegistry,
  verifyRegistryAccount,
  verifyLookupTableAccount,
} from "@foliocash/sdk";
import { readLaunch } from "@foliocash/service-auth";
import { InputSchema, launchInputSha256 } from "../bootstrap/input";
import { CPMM_SHA256 } from "./gate-evidence";

export const copyPath = ".tools/program-data/launch-market-v1.json";
export const copyScope = "Public devnet accounts for isolated tests only";
const copySchema = z.strictObject({
  scope: z.literal(copyScope),
  genesisHash: z.literal(DEVNET_GENESIS_HASH),
  slot: U64Schema,
  registryHash: HashSchema,
  programSha256: HashSchema,
  accounts: z
    .array(
      z.strictObject({
        address: AddressSchema,
        owner: AddressSchema,
        executable: z.literal(false),
        lamports: U64Schema,
        data: z.base64().min(4).max(32768),
      }),
    )
    .length(19),
});

export async function launchPins() {
  const input = InputSchema.parse(
    await Bun.file("config/launch-input.json").json(),
  );
  const launch = await readLaunch(
    {
      FOLIOCASH_PROGRAM_ID: input.programAddress,
      FOLIOCASH_BOOTSTRAP_AUTHORITY: input.bootstrapAuthority,
    },
    process.cwd(),
  );
  assert.equal(launch.report.inputHash, launchInputSha256(input));
  const { executable } = z
    .object({
      executable: z.object({
        address: z.literal(input.programAddress),
        sha256: HashSchema,
      }),
      cpmm: z.object({
        program: z.literal(CPMM_PROGRAM),
        sha256: z.literal(CPMM_SHA256),
      }),
    })
    .parse(launch.report);
  assert.equal(executable.sha256, input.programSha256);
  return { input, launch, programSha256: executable.sha256 };
}

export function copyAddresses(r: RegistryView) {
  const table = r.clientMetadata?.lookupTableAddress;
  assert(table);
  const addresses = [
    r.address,
    table,
    r.settlementMint,
    ...r.sources.flatMap((s) => [
      s.mint,
      s.pool,
      s.sourceVault,
      s.settlementVault,
      s.observation,
    ]),
    ...new Set(r.sources.map((s) => s.ammConfig)),
  ];
  assert.equal(addresses.length, 19);
  assert.equal(new Set(addresses).size, addresses.length);
  return addresses;
}

export function validateCopy(
  value: unknown,
  pins: Awaited<ReturnType<typeof launchPins>>,
) {
  const copy = copySchema.parse(value);
  const deployed = verifyRegistry(pins.launch.config.registry);
  const { clientMetadata, ...registry } = deployed;
  assert.equal(copy.registryHash, registry.registryHash);
  assert.equal(copy.programSha256, pins.programSha256);
  const addresses = copyAddresses(deployed);
  const accounts = copy.accounts.map((a, i) => {
    assert.equal(a.address, addresses[i]);
    assert(BigInt(a.lamports) > 0n);
    const data = Buffer.from(a.data, "base64");
    assert.equal(data.toString("base64"), a.data);
    return { ...a, data, contextSlot: copy.slot };
  });
  const indexed = new Map(accounts.map((a) => [a.address, a]));
  const get = (address: string) => {
    const a = indexed.get(address);
    assert(a);
    return a;
  };
  assert.deepEqual(
    verifyRegistryAccount(
      get(registry.address),
      registry.address,
      registry.programAddress,
    ),
    registry,
  );
  const tableAddress = clientMetadata?.lookupTableAddress;
  assert(tableAddress);
  const roles = [registry.address, ...registryRoles(registry)];
  const table = verifyLookupTableAccount(
    get(tableAddress),
    tableAddress,
    roles,
  );
  assert.equal(table.state.authority, undefined);
  assert.deepEqual(
    table.state.addresses.map((a) => a.toBase58()),
    roles,
  );
  const mints = [
    ...registry.sources.map((s) => s.mint),
    registry.settlementMint,
  ];
  const supplies = z
    .array(z.object({ supply: U64Schema }))
    .length(4)
    .parse(pins.launch.report.mints);
  mints.forEach((mint, i) => {
    const info = validateMint(get(mint), mint);
    assert.equal(info.mintAuthority, null);
    assert(BigInt(info.supply) <= BigInt(supplies[i].supply));
  });
  for (const s of registry.sources) {
    // Full pool decoding and PDA checks run through loadPools on the local ledger.
    for (const [address, length] of [
      [s.pool, 637],
      [s.ammConfig, 236],
      [s.observation, 4075],
    ] as const) {
      assert.equal(get(address).owner, CPMM_PROGRAM);
      assert.equal(get(address).data.length, length);
    }
    validateTokenAccount(get(s.sourceVault), {
      address: s.sourceVault,
      mint: s.mint,
      authority: CPMM_AUTHORITY,
    });
    validateTokenAccount(get(s.settlementVault), {
      address: s.settlementVault,
      mint: registry.settlementMint,
      authority: CPMM_AUTHORITY,
    });
  }
  return {
    registry,
    accounts,
    tableAddress,
    programSha256: copy.programSha256,
    slot: copy.slot,
  };
}

export async function loadLaunchCopy(expectedSha256: string) {
  const raw = await Bun.file(copyPath).text();
  const sha256 = createHash("sha256").update(raw).digest("hex");
  assert.equal(
    sha256,
    HashSchema.parse(expectedSha256),
    "Unreviewed public market copy",
  );
  return { ...validateCopy(JSON.parse(raw), await launchPins()), sha256 };
}
export type LaunchCopy = Awaited<ReturnType<typeof loadLaunchCopy>>;
