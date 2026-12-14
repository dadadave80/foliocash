import { createHash } from "node:crypto";
import { z } from "zod";
import { PublicKey } from "@solana/web3.js";
import {
  AddressSchema,
  HashSchema,
  U64Schema,
  CPMM_PROGRAM,
  registryRoles,
} from "@foliocash/contracts";
import {
  readLookupTable,
  verifyDeployment,
  validateMint,
} from "@foliocash/sdk";
import { parseBenchmarks, loadPools } from "@foliocash/planner";
import { readLaunch, manifestHash } from "@foliocash/service-auth";
import type { Chain } from "./chain";

const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
// Same executable used by the validator harness. Upgrades require new evidence.
const reviewedCpmm =
  "30a9273dda17d7b3513889af1dab1185d9facc4756a6edf36c42f30ba228d8d1";
const identity = z.object({
  programData: AddressSchema,
  upgradeAuthority: AddressSchema.nullable(),
  sha256: HashSchema,
});
const launchPrograms = z.object({
  executable: identity.extend({
    address: AddressSchema,
    slot: U64Schema,
    bytes: z.int().min(64),
  }),
  cpmm: identity.extend({
    program: z.literal(CPMM_PROGRAM),
    deployedAtSlot: U64Schema,
    sha256: z.literal(reviewedCpmm),
  }),
});
type Program = z.infer<typeof identity> & {
  address: string;
  slot: string;
  bytes?: number;
};

export async function verifyProgram(
  rpc: Pick<Chain, "getAccount">,
  expected: Program,
) {
  const [derived] = PublicKey.findProgramAddressSync(
    [new PublicKey(expected.address).toBytes()],
    new PublicKey(loader),
  );
  if (derived.toBase58() !== expected.programData)
    throw Error("Unexpected program data address");
  const program = await rpc.getAccount(expected.address, {
    commitment: "finalized",
  });
  if (
    !program?.executable ||
    program.owner !== loader ||
    program.address !== expected.address ||
    program.data.length !== 36 ||
    Buffer.from(program.data).readUInt32LE() !== 2 ||
    !derived.equals(new PublicKey(program.data.subarray(4)))
  )
    throw Error("Invalid program account");
  const data = await rpc.getAccount(expected.programData, {
    commitment: "finalized",
    minContextSlot: program.contextSlot,
  });
  if (
    !data ||
    data.executable ||
    data.owner !== loader ||
    data.address !== expected.programData ||
    BigInt(data.contextSlot) < BigInt(program.contextSlot) ||
    data.data.length < 109
  )
    throw Error("Invalid program data");
  const raw = Buffer.from(data.data);
  const end = expected.bytes === undefined ? raw.length : 45 + expected.bytes;
  if (
    raw.readUInt32LE() !== 3 ||
    raw.readBigUInt64LE(4).toString() !== expected.slot ||
    raw[12] > 1 ||
    (raw[12] ? new PublicKey(raw.subarray(13, 45)).toBase58() : null) !==
      expected.upgradeAuthority ||
    end > raw.length ||
    raw.subarray(end).some((b) => b !== 0) ||
    createHash("sha256").update(raw.subarray(45, end)).digest("hex") !==
      expected.sha256
  )
    throw Error("Program deployment changed since launch");
}

export type Launch = Awaited<ReturnType<typeof readLaunch>>;
export async function checkLaunch(rpc: Chain, launch: Launch) {
  const { config, budget, report } = launch;
  const { executable, cpmm } = launchPrograms.parse(report);
  const r = await verifyDeployment(rpc, config);
  const address = r.clientMetadata?.lookupTableAddress;
  if (
    executable.address !== r.programAddress ||
    executable.upgradeAuthority !== budget.upgradeAuthority ||
    !address ||
    address !== report.lookupTable
  )
    throw Error("Launch deployment mismatch");
  const mapping = parseBenchmarks(
    launch.benchmarks,
    r.sources.map((s) => s.mint),
  );
  z.object({
    version: z.literal(1),
    kind: z.literal("fee_aware_serial_projection"),
    status: z.literal("complete"),
    registryHash: z.literal(r.registryHash),
    mappingVersion: z.literal(mapping.mappingVersion),
    claimLimit: z.literal(budget.claimLimit),
    initialPoolsHash: z.literal(manifestHash(report.initialPools)),
  }).parse(report.capacity);
  const roles = [r.address, ...registryRoles(r)];
  const mints = [...r.sources.map((s) => s.mint), r.settlementMint];
  const signed = z
    .array(
      z.object({
        supply: U64Schema,
        mintAuthority: z.null(),
        freezeAuthority: z.null(),
      }),
    )
    .length(4)
    .parse(report.mints);
  const [table, observed] = await Promise.all([
    readLookupTable(rpc, address, roles),
    rpc.getMultipleAccounts(mints, { commitment: "finalized" }),
    verifyProgram(rpc, executable),
    verifyProgram(rpc, {
      ...cpmm,
      address: cpmm.program,
      slot: cpmm.deployedAtSlot,
    }),
    loadPools(rpc, r),
  ]);
  if (table.state.authority || table.state.addresses.length !== roles.length)
    throw Error("Launch lookup table is mutable or incomplete");
  mints.forEach((mint, i) => {
    const account = observed.accounts[i];
    if (!account) throw Error("Missing mint");
    const info = validateMint(account, mint);
    // Holders may burn tokens. The fixed initial supply can only fall.
    if (
      info.mintAuthority !== null ||
      BigInt(info.supply) > BigInt(signed[i].supply)
    )
      throw Error("Mint authority or supply changed");
  });
  return mapping;
}
