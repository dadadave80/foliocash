import { mkdtempSync, writeFileSync, readFileSync, lstatSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { Keypair, PublicKey } from "@solana/web3.js";
import { z } from "zod";
import {
  AddressSchema,
  HashSchema,
  LaunchBudgetSchema,
  registryRoles,
  type LaunchBudget,
} from "@foliocash/contracts";
import { deploymentId, provisionedLaunch } from "../../apps/worker/src/db";
import type { Launch } from "../../apps/worker/src/launch";
import { writablePrivateDirectory, syncFile } from "../operations/backup";
import { InputSchema, launchInputSha256 } from "../bootstrap/input";
import { signer } from "../../apps/worker/src/runtime";

const Roles = z.strictObject({
  grantTreasury: AddressSchema,
  relayer: AddressSchema,
});
const root = () =>
  writablePrivateDirectory(join(homedir(), ".config/foliocash"));
export const maxAttempts = 3n;
export const maxLamports = "15933063";

export function writeNew(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  syncFile(path);
  syncFile(dirname(path));
}

export function prepareDemo() {
  const dir = mkdtempSync(join(root(), "wallet-demo-"));
  writablePrivateDirectory(dir);
  function generate(name: string) {
    const k = Keypair.generate();
    writeNew(join(dir, name + ".json"), Array.from(k.secretKey));
    return k.publicKey.toBase58();
  }
  const roles = {
    grantTreasury: generate("treasury"),
    relayer: generate("relayer"),
  };
  writeNew(join(dir, "roles.json"), roles);
  return { dir, ...roles };
}

export function demoBudget(
  launch: Launch,
  reserve: string,
  input: unknown,
): LaunchBudget {
  const roles = Roles.parse(input);
  const {
    budget,
    config: { registry },
  } = launch;
  const forbidden = new Set([
    AddressSchema.parse(reserve),
    budget.grantTreasury,
    budget.relayer,
    registry.address,
    registry.programAddress,
    registry.clientMetadata?.lookupTableAddress,
    ...registryRoles(registry),
  ]);
  if (
    deploymentId(budget) !== provisionedLaunch ||
    Object.values(roles).some(
      (key) => forbidden.has(key) || !PublicKey.isOnCurve(key),
    )
  )
    throw Error(
      "Use fresh demo wallets for the signed FolioCash devnet launch",
    );
  return LaunchBudgetSchema.parse({
    ...budget,
    ...roles,
    claimLimit: "1",
    grantBudgetLamports: String(
      BigInt(budget.grantLamports) + BigInt(budget.grantFeeAndRentLamports),
    ),
    sourceBudgets: budget.sourceAmounts,
    relayerBudgetLamports: String(
      maxAttempts * BigInt(budget.maxAttemptFeeLamports),
    ),
  });
}

export function readProfile(dir: string, launch: Launch, reserve: string) {
  const base = root();
  if (
    dirname(dir) !== base ||
    !/^wallet-demo-[a-zA-Z0-9]{6}$/.test(dir.slice(base.length + 1)) ||
    writablePrivateDirectory(dir) !== dir
  )
    throw Error("Select the original private demo directory");
  const original = InputSchema.parse(
    JSON.parse(readFileSync("config/launch-input.json", "utf8")),
  );
  if (
    reserve !== original.testReserveOwner ||
    launchInputSha256(original) !== launch.report.inputHash
  )
    throw Error("Demo reserve must match the signed launch");
  const file = join(dir, "roles.json");
  const stat = lstatSync(file);
  if (
    stat.uid !== process.getuid?.() ||
    stat.nlink !== 1 ||
    !stat.isFile() ||
    stat.mode & 0o077 ||
    stat.size > 1024
  )
    throw Error("Expected private demo role pins");
  const budget = demoBudget(
    launch,
    reserve,
    JSON.parse(readFileSync(file, "utf8")),
  );
  return { dir, launch, reserve, budget };
}
export type DemoProfile = ReturnType<typeof readProfile>;

export async function demoSigners({ dir, budget }: DemoProfile) {
  const treasury = await signer(
    join(dir, "treasury.json"),
    budget.grantTreasury,
  );
  const relayer = await signer(join(dir, "relayer.json"), budget.relayer);
  return { treasury, relayer };
}

// This path is independent of the profile directory. A copied directory
// cannot create another funding attempt for the same approved operation.
export function demoPaths(approval: string) {
  const approvalSha256 = HashSchema.parse(approval);
  const base = join(root(), "wallet-demo-" + approvalSha256);
  return {
    approvalSha256,
    journalPath: base + "-funding.sqlite",
    workerPath: base + "-worker.sqlite",
  };
}
