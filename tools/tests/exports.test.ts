import { test, expect } from "bun:test";
import {
  file,
  json,
  matchFiles,
  publicOnly,
  sha,
  liveFiles,
  reviewedLiveFiles,
  safeText,
} from "../evidence/files";
import {
  checkHost,
  checkProof,
  checkPreflight,
  manifestSchema,
  names,
  localReferences,
  validateStatus,
} from "../evidence/report";
import { compareAudit, releaseEndpoints } from "../evidence/live";
import { setupEvidence } from "../evidence/setup";
import setup from "../../artifacts/devnet/setup.json";
import { localOnly, verifyIndex } from "../check-evidence";
import { DEVNET_GENESIS_HASH } from "@foliocash/contracts";
import program from "../../artifacts/program-local.json";
import proof from "../../artifacts/proof-status.json";
import hosting from "../../artifacts/hosting-gate.json";

test("unsigned setup stays bound to launch, packet sizes, exact deposits and protected balances", () => {
  expect(setupEvidence(setup).measurements.map((row) => row.bytes)).toEqual([
    901, 901, 901,
  ]);
  for (const alter of [
    (x: typeof setup) => {
      x.signed = true;
    },
    (x: typeof setup) => {
      x.submitted = true;
    },
    (x: typeof setup) => {
      x.registryHash = "0".repeat(64);
    },
    (x: typeof setup) => {
      x.recipient = DEVNET_GENESIS_HASH;
    },
    (x: typeof setup) => {
      x.measurements[0].requiredSignatures = 2;
    },
    (x: typeof setup) => {
      x.measurements[1].terms.mode = "patient";
    },
    (x: typeof setup) => {
      x.measurements[2].vaultCredits[0] = "1";
    },
    (x: typeof setup) => {
      x.measurements[2].terms.floors[1].num = "18";
    },
    (x: typeof setup) => {
      x.measurements[0].checkedUnchangedAt = "1";
    },
    (x: typeof setup) => {
      x.measurements[0].units = "600001";
    },
    (x: typeof setup) => {
      x.measurements[1].bytes--;
    },
    (x: typeof setup) => {
      x.measurements[2].debitLamports = "3597124";
    },
    (x: typeof setup) => {
      x.measurements[1].feeLamports = "4999";
    },
    (x: typeof setup) => {
      x.measurements[2].depositLamports = "1";
    },
    (x: typeof setup) => {
      // Preserve the aggregate while shifting rent to the protected source.
      x.measurements[2].vaultDepositsLamports.reverse();
    },
    (x: typeof setup) => {
      x.measurements[1].recordDepositLamports = "1328699";
      x.measurements[1].payoutDepositLamports = "754476";
    },
    (x: typeof setup) => {
      x.measurements[2].raised = "1";
    },
    (x: typeof setup) => {
      x.measurements[2].payoutDelta = "1";
    },
    (x: typeof setup) => {
      x.measurements[2].payoutCreated = false;
    },
  ]) {
    const bad = structuredClone(setup);
    alter(bad);
    expect(() => setupEvidence(bad)).toThrow();
  }
});

const release = manifestSchema.parse({
  version: 1,
  status: "blocked",
  network: "devnet",
  genesisHash: DEVNET_GENESIS_HASH,
  sourceCommit: proof.sourceCommit,
  additionalInfrastructureSpendUsd: "0",
  localProgram: {
    fixture: true,
    sha256: program.program.sha256,
    bytes: program.program.bytes,
    cpmmSha256: program.devnetCpmmSha256,
  },
  proof: {
    label: proof.label,
    route: proof.route,
    sourceCommit: proof.sourceCommit,
    theorems: 64,
    inputs: 52,
  },
  deployment: null,
  urls: { app: null, repository: null, video: null, ci: null },
  publication: "requires_separate_authorization",
});
const blocked = {
  version: 1,
  gates: names.map((id) => ({
    id,
    status: "blocked",
    observed: "Local execution only",
    remaining: ["Needs live checks"],
    evidence: localReferences[id].map((n) => "artifacts/" + n + ".json"),
  })),
};

test("redaction accepts boolean sign-in coverage and rejects personal data, raw payloads, endpoint credentials and traversal", () => {
  publicOnly({
    email: true,
    endpoints: [
      "https://pro-api.coingecko.com/api/v3/simple/token_price/solana",
    ],
    sourceMint: program.cpmm.devnetProgram,
  });
  for (const raw of [
    { notes: "owner@example.org" },
    { privyId: "id" },
    { SOLANA_RPC_URL: "https://example.org" },
    { COINGECKO_PRO_API_KEY: "sample" },
    { PROGRAM_KEYPAIR: "sample" },
    { UPGRADE_KEYPAIR: "sample" },
    { notes: "BUFFER_KEYPAIR=sample" },
    { WORKER_SHARED_SECRET: "sample" },
    { FOLIOCASH_BACKUP_S3_SECRET_ACCESS_KEY: "sample" },
    { endpoint: "Request to https://example.org/endpoint?api_key=hidden" },
    { text: "WORKER_SHARED_SECRET=sample" },
    { text: "FOLIOCASH_BACKUP_KEY_PATH=sample" },
    { text: "X-Cg-Pro-Api-Key: sample" },
    { signedBytes: "short" },
    { observation: { sessionId: "abc" } },
    { private_key: "hidden" },
    { keypair: Array(64).fill(0) },
    Array(32).fill(255),
    { field: "did:privy:synthetic" },
    { doc: "/Users/test/secret-key.json" },
    { rpc_url: "https://example.org" },
    { u: "https://test:test@example.org" },
    { k: "https://example.org?token=abc" },
    { k: "a".repeat(900) },
    { authorization: "sample" },
  ])
    expect(() => publicOnly(raw)).toThrow();
  for (const name of [
    ".env.local",
    ".git/config",
    "apps/../../START_HERE.md",
    "/tmp/test",
    "./docs/acceptance.md",
    "apps/../.local/data",
    "a%2Fb",
  ]) {
    expect(() => file(name)).toThrow();
  }
  expect(file("apps/web/app/api/[...path]/route.ts").length).toBeGreaterThan(0);
});

test("CI accepts reviewed intermediate launch files while retaining all release blockers", () => {
  const bundle = liveFiles.slice(0, 5);
  expect(reviewedLiveFiles([], false)).toEqual([]);
  expect(reviewedLiveFiles(bundle, false)).toEqual(bundle);
  expect(reviewedLiveFiles(liveFiles, false)).toEqual(liveFiles);
  expect(reviewedLiveFiles(liveFiles, true)).toEqual(liveFiles);
  expect(() => reviewedLiveFiles(bundle, true)).toThrow();
  expect(() => reviewedLiveFiles(bundle.slice(0, 4), false)).toThrow();
  expect(() => reviewedLiveFiles(liveFiles.slice(-1), false)).toThrow();
  expect(safeText(file(".env.example").toString())).toBeTrue();
});

test("offline is explicit and never turns missing release evidence into verified gates", () => {
  expect(localOnly([])).toBeFalse();
  expect(localOnly(["--", "--local"])).toBeTrue();
  expect(() => localOnly(["--apply"])).toThrow();
  expect(() => localOnly(["--local", "--live"])).toThrow();
  const state = validateStatus(release, blocked);
  expect(state.live).toBeFalse();
  expect(state.blocked).toEqual(names);
  expect(() =>
    validateStatus({ ...release, status: "ready_for_review" }, blocked),
  ).toThrow();
  expect(() =>
    validateStatus(release, { ...blocked, gates: blocked.gates.slice(1) }),
  ).toThrow();
  const falseStatus = structuredClone(blocked);
  falseStatus.gates[1].status = "verified";
  falseStatus.gates[1].remaining = [];
  expect(() => validateStatus(release, falseStatus)).toThrow();
  const fake = structuredClone(blocked);
  fake.gates[1].evidence = ["artifacts/preflight.json"];
  expect(() => validateStatus(release, fake)).toThrow();
  const unsafe = structuredClone(hosting);
  unsafe.localEvidence.worker.unconfiguredOpeningPreflight.exitCode = 0;
  expect(() => checkHost(unsafe, false)).toThrow();
  expect(() =>
    checkHost(
      {
        ...hosting,
        status: "blocked",
        measurement: null,
        unverified: ["Not measured"],
      },
      true,
    ),
  ).toThrow();
  expect(() => checkPreflight({ gates: [] }, true)).toThrow();
});

test("source and proof verification reject a changed theorem, source bytes, transitive trust or missing index entries", () => {
  checkProof(proof, release.proof);
  for (const mutate of [
    (p: typeof proof) => (p.label = "Whole program verified"),
    (p: typeof proof) =>
      p.theorems["FolioCash.stopAtTarget"].axioms.push("sorryAx"),
    (p: typeof proof) => (p.checkedTypes = "a".repeat(64)),
    (p: typeof proof) => (p.hashes["Cargo.toml"] = "a".repeat(64)),
    (p: typeof proof) => (p.exclusions = []),
    (p: typeof proof) =>
      (p.exclusions[0] =
        "Without this statement the proof describes a different claim."),
    (p: typeof proof) => (p.assumptions[1] = "A different assumption"),
    (p: typeof proof) => (p.versions.lean = "other"),
    (p: typeof proof) => (p.correspondence.checker = "unchecked"),
    (p: typeof proof) => (p.workingProofChanges = true),
  ]) {
    const v = structuredClone(proof);
    mutate(v);
    expect(() => checkProof(v, release.proof)).toThrow();
  }
  expect(() =>
    checkProof(
      { ...proof, sourceCommit: "a".repeat(40) },
      { ...release.proof, sourceCommit: "a".repeat(40) },
    ),
  ).toThrow();
  expect(() => matchFiles({ "Cargo.lock": sha("wrong contents") })).toThrow();
  const index = {
    entries: [{ path: "Cargo.lock", sha256: sha(file("Cargo.lock")) }],
  };
  verifyIndex(structuredClone(index), index);
  expect(() => verifyIndex({ entries: [] }, index)).toThrow();
  expect(() => verifyIndex({ ...index, extra: "metadata" }, index)).toThrow();
  expect(json("artifacts/proof-status.json")).toEqual(proof);
});

test("verified probe comparisons only permit a new observation time and current external bank", () => {
  const gate = program.gateSelfTest;
  const d = {
    program: program.cpmm.devnetProgram,
    slot: "5",
    programSha256: sha("test"),
    upgradeAuthority: program.program.bootstrapAuthority,
    bootstrapAuthority: gate.setup[0].mandate,
    registry: gate.setup[1].mandate,
    registryHash: sha("test registry"),
    lookupTable: gate.setup[2].mandate,
    deploySignature: gate.setup[0].signature,
  };
  const synthetic = {
    status: "verified",
    approvalSha256: sha("reviewed input"),
    network: "devnet",
    genesisHash: DEVNET_GENESIS_HASH,
    observedAt: gate.observedAt,
    executable: {
      address: d.program,
      slot: d.slot,
      sha256: d.programSha256,
      upgradeAuthority: d.upgradeAuthority,
    },
    cpmm: { contextSlot: "15", sha256: program.devnetCpmmSha256 },
    registryHash: d.registryHash,
    lookupTable: d.lookupTable,
    setup: gate.setup,
    rows: gate.rows,
    reservedLamports: "80000",
  };
  const pin = { ...release, deployment: d };
  const next = {
    ...synthetic,
    observedAt: new Date().toISOString(),
    cpmm: { ...synthetic.cpmm, contextSlot: "25" },
  };
  expect(compareAudit(synthetic, next, pin).rows).toHaveLength(8);
  for (const change of [
    { registryHash: sha("new") },
    { approvalSha256: sha("substituted legs") },
    { status: "submitted" },
    { reservedLamports: "85000" },
    { genesisHash: program.genesis },
    { rows: gate.rows.slice(0, 7) },
    { executable: { ...next.executable, slot: "7" } },
    { cpmm: { ...next.cpmm, sha256: sha("bad") } },
  ])
    expect(() =>
      compareAudit(synthetic, { ...next, ...change }, pin),
    ).toThrow();
});

test("release probes constrain network destinations and match CI to the public repository", () => {
  const urls = {
    app: "https://folio-test.up.railway.app",
    repository: "https://github.com/example/folio",
    ci: "https://github.com/example/folio/actions/runs/51",
    video: "https://youtu.be/a123456789Z",
  };
  expect(releaseEndpoints(urls).ci).toBe(
    "https://api.github.com/repos/example/folio/actions/runs/51",
  );
  for (const change of [
    { app: "https://test.up.railway.app.example.org" },
    { app: "https://localhost" },
    { ci: "https://github.com/other/repo/actions/runs/51" },
    { repository: "https://github.com/x/.." },
    { video: "http://example.org/video" },
    { video: "https://localhost/movie" },
    { video: "https://127.0.0.1/movie" },
    { video: "https://host.invalid/movie" },
    { video: null },
  ])
    expect(() => releaseEndpoints({ ...urls, ...change })).toThrow();
});
