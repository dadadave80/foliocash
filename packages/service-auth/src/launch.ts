import { createHash, createPublicKey, verify } from "node:crypto";
import { base58 } from "@scure/base";
import { type DevnetConfig, type LaunchBudget } from "@foliocash/contracts";

export const manifestHash = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
/** This domain-separated message is intentionally not a transaction message. */
export const attestationMessage = (report: unknown) =>
  Buffer.from("FolioCash devnet launch v1\n" + manifestHash(report), "utf8");
export function verifyLaunchSignature(
  input: unknown,
  expectedAuthority: string,
) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw Error("Invalid launch document");
  const { attestation, ...report } = input as Record<string, unknown>;
  const pub = createPublicKey({
    key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      base58.decode(expectedAuthority),
    ]),
    type: "spki",
    format: "der",
  });
  if (
    typeof attestation !== "string" ||
    !/^([A-Za-z0-9+/]{86})==$/.test(attestation) ||
    !verify(
      null,
      attestationMessage(report),
      pub,
      Buffer.from(attestation, "base64"),
    )
  )
    throw Error("Invalid launch signature");
  return report;
}
export function bindRuntime(
  input: unknown,
  config: DevnetConfig,
  budget: LaunchBudget,
  benchmarks: unknown,
) {
  const report = verifyLaunchSignature(input, budget.bootstrapAuthority);
  if (
    config.genesisHash !== budget.genesisHash ||
    config.registry.registryHash !== budget.registryHash ||
    config.planner !== budget.planner ||
    report.registryHash !== config.registry.registryHash ||
    report.registry !== config.registry.address ||
    report.configHash !== manifestHash(config) ||
    report.budgetHash !== manifestHash(budget) ||
    report.benchmarkHash !== manifestHash(benchmarks)
  )
    throw Error("Runtime identities differ from the signed launch");
  return report;
}
