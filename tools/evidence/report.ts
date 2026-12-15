import { checkPreflight } from "./opening";
import { setupEvidence } from "./setup";
import { checkDemoFile } from "../verify-cli-journey";
import { rehearsalEvidence } from "./rehearsal";
import { observedFills } from "./observed-fills";
import { launchPins } from "../program-tests/launch-copy";
export { checkPreflight } from "./opening";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  AddressSchema,
  DEVNET_GENESIS_HASH,
  HashSchema,
  PositiveU64Schema,
  SignatureSchema,
} from "@foliocash/contracts";
import { proofSummary } from "../../apps/web/lib/server/verification";
import { measureCapacity } from "../measure-capacity";
import { checkBudget } from "../check-budget";
import { CPMM_SHA256 } from "../program-tests/gate-evidence";
import {
  ensure,
  checkProofRevision,
  file,
  json,
  matchFiles,
  sha,
  sha1,
  sourceFingerprint,
} from "./files";
import {
  bootstrapEvidence,
  browserEvidence,
  deploymentEvidence,
  serviceEvidence,
  programEvidence,
  checkGateCases,
  cliEvidence,
  workerEvidence,
  restoreEvidence,
} from "./local";

const positive = PositiveU64Schema;
const hash = HashSchema.refine((v) => !/^0+$/.test(v));
const proofLabel =
  "Lean-checked properties of the translated Rust accounting core.";
const optionalUrl = z
  .string()
  .regex(/^https:\/\/[a-zA-Z0-9.-]+(?:\/[a-zA-Z0-9._~/-]+)*$/)
  .nullable();
export const manifestSchema = z.strictObject({
  version: z.literal(1),
  status: z.enum(["blocked", "ready_for_review"]),
  network: z.literal("devnet"),
  genesisHash: z.literal(DEVNET_GENESIS_HASH),
  sourceCommit: sha1,
  additionalInfrastructureSpendUsd: z.literal("0"),
  localProgram: z.strictObject({
    sha256: hash,
    bytes: z.int().positive(),
    fixture: z.literal(true),
    cpmmSha256: z.literal(CPMM_SHA256),
  }),
  proof: z.strictObject({
    label: z.literal(proofLabel),
    route: z.literal("translated_core"),
    sourceCommit: sha1,
    theorems: z.literal(64),
    inputs: z.literal(52),
  }),
  deployment: z
    .strictObject({
      program: AddressSchema,
      programSha256: hash,
      upgradeAuthority: AddressSchema,
      bootstrapAuthority: AddressSchema,
      registry: AddressSchema,
      registryHash: hash,
      lookupTable: AddressSchema,
      deploySignature: SignatureSchema,
      slot: positive,
    })
    .nullable(),
  urls: z.strictObject({
    repository: optionalUrl,
    app: optionalUrl,
    video: optionalUrl,
    ci: optionalUrl,
  }),
  publication: z.literal("requires_separate_authorization"),
});
export type Release = z.infer<typeof manifestSchema>;

export const localReferences = {
  G0: [
    "preflight",
    "public-devnet-probe",
    "deployment-local",
    "bootstrap-local",
    "hosting-gate",
  ],
  G1: ["program-local", "cli-local", "devnet/cli"],
  G2: [
    "program-local",
    "transaction-capacity",
    "launch-rehearsal-local",
    "devnet/execution",
  ],
  G3: [
    "service-local",
    "browser-local",
    "transaction-capacity",
    "devnet/setup",
  ],
  G4: [
    "program-local",
    "service-local",
    "cli-local",
    "devnet/execution",
    "devnet/cli",
    "devnet/owner-exits",
  ],
  G5: [
    "preflight",
    "bootstrap-local",
    "program-local",
    "launch-rehearsal-local",
    "devnet/execution",
    "devnet/owner-exits",
  ],
  G6: [
    "worker-local",
    "service-local",
    "browser-local",
    "restore-local",
    "hosting-gate",
  ],
  G7: ["cli-local", "extraction-probe", "proof-status", "devnet/cli"],
  G8: ["release-manifest"],
};
export const names = Object.keys(
  localReferences,
) as (keyof typeof localReferences)[];
const releaseReferences: Record<keyof typeof localReferences, string[]> = {
  G0: ["bootstrap-manifest", "devnet/review"],
  G1: ["devnet/journeys", "devnet/execution"],
  G2: ["devnet/execution"],
  G3: ["devnet/journeys", "devnet/review"],
  G4: ["devnet/execution", "devnet/journeys"],
  G5: ["devnet/planner", "bootstrap-manifest", "devnet/review"],
  G6: ["devnet/journeys", "devnet/review"],
  G7: ["devnet/journeys", "devnet/review"],
  G8: ["devnet/review"],
};
export function gateReferences(
  id: keyof typeof localReferences,
  live: boolean,
) {
  return [
    ...new Set([
      ...localReferences[id],
      ...(live ? releaseReferences[id] : []),
    ]),
  ].map((name) => "artifacts/" + name + ".json");
}
const gate = z.strictObject({
  id: z.enum(names),
  status: z.enum(["blocked", "verified"]),
  evidence: z.array(z.string()).nonempty(),
  observed: z.string().min(12),
  remaining: z.array(z.string().min(8)),
});
const acceptance = z.strictObject({
  version: z.literal(1),
  gates: z.array(gate).length(9),
});
export function validateStatus(release: Release, raw: unknown) {
  const rows = acceptance.parse(raw).gates;
  const live = release.status === "ready_for_review";
  ensure(
    isDeepStrictEqual(
      rows.map((r) => r.id),
      names,
    ),
    "INVALID_GATE_LIST",
  );
  for (const row of rows) {
    ensure(
      isDeepStrictEqual(row.evidence, gateReferences(row.id, live)),
      "GATE_REFERENCES",
    );
    ensure(
      (row.status === "verified") === !row.remaining.length,
      "CONTRADICTORY_GATE",
    );
    if (!live) ensure(row.status === "blocked", "UNVERIFIED_GATE");
    else ensure(row.status === "verified", "MISSING_GATE");
  }
  ensure(
    Boolean(release.deployment) === live &&
      Object.values(release.urls).every((x) => Boolean(x) === live),
    "INCONSISTENT_RELEASE",
  );
  return {
    live,
    blocked: rows.filter((r) => r.status === "blocked").map((r) => r.id),
  };
}

export function checkProof(raw: unknown, pin: Release["proof"]) {
  const summary = proofSummary(raw);
  const p = z
    .object({
      hashes: z.record(z.string(), hash),
      checks: z
        .array(z.object({ elapsedMs: z.int().nonnegative() }))
        .length(10),
      assumptions: z.array(z.string().min(10)).min(3),
      exclusions: z.array(z.string().min(20)).min(2),
      theorems: z.record(
        z.string(),
        z.object({
          axioms: z.array(
            z.enum(["propext", "Classical.choice", "Quot.sound"]),
          ),
        }),
      ),
      correspondence: z.object({
        crate: z.literal("crates/mandate-core"),
        preset: z.literal("aeneas"),
        features: z.tuple([]),
      }),
    })
    .parse(raw);
  ensure(
    summary.label === pin.label &&
      summary.theoremCount === pin.theorems &&
      summary.sourceCommit === pin.sourceCommit &&
      Object.keys(p.hashes).length === pin.inputs,
    "UNREVIEWED_PROOF",
  );
  matchFiles(p.hashes);
  const { versions, correspondence, assumptions, exclusions } = z
    .record(z.string(), z.unknown())
    .parse(raw);
  ensure(
    sha(JSON.stringify([versions, assumptions, exclusions, correspondence])) ===
      "423be35cc0b61918ba4153236a634e38151c344d7ee366d24a8d9932a55b5a59",
    "PROOF_SCOPE_CHANGED",
  );
  checkProofRevision(pin.sourceCommit, p.hashes);
}
export function checkHost(raw: unknown, live: boolean) {
  const h = z
    .object({
      version: z.literal(1),
      provider: z.literal("Railway Free"),
      status: z.enum(["verified", "blocked"]),
      measurement: z.unknown(),
      additionalInfrastructureSpendUsd: z.literal("0"),
      monthlyUsageGateUsd: z.literal("4"),
      unverified: z.array(z.string()),
      localEvidence: z.object({
        exitCode: z.literal(0),
        smokeScriptSha256: hash,
        web: z.object({
          dockerfileSha256: hash,
          healthHttp: z.literal(200),
          statusHttp: z.literal(200),
          theoremCount: z.literal(64),
          peakRamBytes: positive,
        }),
        worker: z.object({
          dockerfileSha256: hash,
          healthHttp: z.literal(200),
          unauthenticatedPrivateStatusHttp: z.literal(401),
          readinessHttp: z.literal(503),
          ready: z.literal(false),
          grantService: z.literal("paused"),
          unconfiguredOpeningPreflight: z.strictObject({
            exitCode: z.literal(1),
            automatedBlocked: z.literal(9),
            manualNotChecked: z.literal(3),
          }),
          sqliteMarkerAndIntegritySurvivedReplacement: z.literal(true),
          peakRamBytes: positive,
        }),
      }),
    })
    .parse(raw);
  const e = h.localEvidence;
  matchFiles({
    "Dockerfile.web": e.web.dockerfileSha256,
    "Dockerfile.worker": e.worker.dockerfileSha256,
    "tools/operations/smoke-containers.sh": e.smokeScriptSha256,
  });
  ensure(
    [e.web, e.worker].every((r) => BigInt(r.peakRamBytes) < 500_000_000n),
    "CONTAINER_LIMIT",
  );
  if (live || h.status === "verified")
    ensure(
      h.status === "verified" &&
        h.unverified.length === 0 &&
        checkBudget(h.measurement).status === "verified",
      "HOSTING_BLOCKED",
    );
  else ensure(h.unverified.length > 0, "MISSING_HOST_LIMITS");
}

export async function validatePackage() {
  const release = manifestSchema.parse(json("artifacts/release-manifest.json"));
  const { live, blocked } = validateStatus(
    release,
    json("artifacts/acceptance.json"),
  );
  checkPreflight(json("artifacts/preflight.json"), live);
  setupEvidence(json("artifacts/devnet/setup.json"));
  const manifest = z
    .object({ costs: z.unknown(), registryHash: hash })
    .parse(json("artifacts/bootstrap-manifest.json"));
  const demo = checkDemoFile(
    json("artifacts/devnet/cli.json"),
    manifest.costs,
  ).record;
  const recordedExecution = json("artifacts/devnet/execution.json");
  const execution = z
    .looseObject({
      registryHash: hash,
      genesisHash: z.literal(DEVNET_GENESIS_HASH),
      reservedLamports: positive,
      executable: z.object({ address: AddressSchema }),
    })
    .parse(recordedExecution);
  const campaign = checkGateCases(execution);
  const rehearsal = json("artifacts/launch-rehearsal-local.json");
  observedFills(
    rehearsal,
    recordedExecution,
    json("artifacts/devnet/owner-exits.json"),
    await launchPins(),
  );
  ensure(
    demo.registryHash === manifest.registryHash &&
      execution.registryHash === manifest.registryHash &&
      demo.programAddress === execution.executable.address &&
      campaign.rows.every(
        (r) =>
          r.mandate !== demo.cli.mandate && BigInt(r.feeLamports) <= 10000n,
      ) &&
      BigInt(execution.reservedLamports) <= 80000n &&
      campaign.rows.reduce((sum, r) => sum + BigInt(r.feeLamports), 0n) ===
        BigInt(execution.reservedLamports),
    "CAMPAIGN_BINDINGS",
  );
  checkHost(json("artifacts/hosting-gate.json"), live);
  checkProof(json("artifacts/proof-status.json"), release.proof);
  const probe = z.object({
    genesisHash: z.literal(DEVNET_GENESIS_HASH),
    transport: z.object({
      genesisHash: z.literal(DEVNET_GENESIS_HASH),
      slot: positive,
      wsSlot: positive,
      transactionRead: z.literal(true),
    }),
  });
  probe.parse(json("artifacts/public-devnet-probe.json"));
  const program = programEvidence(json("artifacts/program-local.json"));
  await rehearsalEvidence(rehearsal);
  matchFiles(program.program.sourceSha256);
  ensure(
    program.program.sha256 === release.localProgram.sha256 &&
      program.program.bytes === release.localProgram.bytes,
    "FIXTURE_MISMATCH",
  );
  const deployment = deploymentEvidence(
    json("artifacts/deployment-local.json"),
  );
  ensure(
    deployment.upload.executableBytes === program.program.bytes &&
      deployment.upload.roles.authority ===
        program.program.bootstrapAuthority &&
      deployment.validatorSha256 === program.program.toolchain.validatorSha256,
    "DEPLOYMENT_FIXTURE_MISMATCH",
  );
  const init = bootstrapEvidence(json("artifacts/bootstrap-local.json"));
  const service = serviceEvidence(json("artifacts/service-local.json"));
  const browser = browserEvidence(json("artifacts/browser-local.json"));
  const worker = workerEvidence(json("artifacts/worker-local.json"));
  const cli = cliEvidence(json("artifacts/cli-local.json"));
  const restore = restoreEvidence(json("artifacts/restore-local.json"));
  for (const record of [
    deployment,
    init,
    service,
    ...browser.flows,
    worker,
    cli,
    restore,
  ])
    ensure(
      record.programHash === program.program.sha256,
      "INCONSISTENT_TEST_BINARY",
    );
  for (const [i, flow] of service.flows.entries())
    ensure(
      flow.receipt.raisedAfter === worker.attempts[i].receipt.raisedAfter,
      "CASH_PROVENANCE",
    );
  ensure(
    isDeepStrictEqual(
      json("artifacts/transaction-capacity.json"),
      await measureCapacity(),
    ),
    "TRANSACTION_SIZE_DRIFT",
  );
  return {
    live,
    blocked,
    release,
    source: sourceFingerprint(release.sourceCommit),
  };
}

export function assertEvidenceDigest(path: string, expected: string) {
  ensure(hash.parse(expected) === sha(file(path)), "UNREVIEWED_FILE");
}
