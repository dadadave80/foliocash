import { checkPreflight } from "./opening";
import {
  Target,
  deploymentFingerprint,
  payload,
  freshWorker,
} from "../operations/release";
import { checkBudget } from "../check-budget";
/** Final readback for a candidate release. No apply flags or signer paths. */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  DEVNET_GENESIS_HASH,
  DevnetConfigSchema,
  HashSchema,
  HealthSchema,
  PositiveU64Schema,
} from "@foliocash/contracts";
import { readLaunch } from "@foliocash/service-auth";
import { DevnetRpc, verifySignedTransaction } from "@foliocash/sdk";
import { checkOperatorPins, InputSchema } from "../bootstrap/input";
import { deploymentRoles } from "../deploy-program";
import { verifyDeploymentReceipt } from "../bootstrap/upload-history";
import { cases } from "../program-tests/gate-input";
import {
  checkTrace,
  measurements,
  resultSchema,
} from "../program-tests/gate-evidence";
import { ensure, file, json, sha, sha1, sourceFingerprint } from "./files";
import { checkGateCases } from "./local";
import { JourneyEvidenceSchema, verifyJourneys } from "./journey";
import { DemoRecord, verifyDemo } from "../verify-cli-journey";
import { verifyOwnerExits } from "../verify-owner-exits";
import { verifyPlannerReport } from "./planner";
import { type Release } from "./report";

const hash = HashSchema.refine((v) => !/^0+$/.test(v));
// These are manual observations. They must be reviewed separately from RPC
// effects and from a provider's automated readiness response.
const yes = z.literal(true);
const review = z.strictObject({
  version: z.literal(1),
  sourceCommit: sha1,
  reviewedAt: z.iso.datetime(),
  registryHash: hash,
  signIn: z.strictObject({
    google: yes,
    email: yes,
    externalSolana: yes,
    chosenWalletOnly: yes,
    walletSwitchReset: yes,
  }),
  owner: z.strictObject({
    protectedHolding: yes,
    patientWalletPrompts: z.literal(1),
    completeWalletPrompts: z.literal(1),
    waitingConsent: yes,
    closedBrowserSeconds: z.int().min(600),
    noOwnerFillPrompt: yes,
    independentCli: yes,
  }),
  release: z.strictObject({
    quotasWithinAllowance: yes,
    upgradeRiskDisclosed: yes,
    observedCoinGeckoResponses: yes,
    serviceRestartAndRecovery: yes,
    publicAccessReviewed: yes,
    redactionReviewed: yes,
    recordingUsesActualDevnet: yes,
    videoSeconds: z.int().min(1).max(180),
    dataAttribution: yes,
  }),
  journeyFileSha256: hash,
  plannerFileSha256: hash,
  executionFileSha256: hash,
  ownerExitsFileSha256: hash,
  hostFileSha256: hash,
  preflightFileSha256: hash,
  releaseFileSha256: hash,
});

const campaign = z.strictObject({
  status: z.literal("verified"),
  approvalSha256: hash,
  network: z.literal("devnet"),
  genesisHash: z.literal(DEVNET_GENESIS_HASH),
  observedAt: z.iso.datetime(),
  executable: z
    .object({
      address: z.string(),
      slot: PositiveU64Schema,
      sha256: hash,
      upgradeAuthority: z.string(),
    })
    .passthrough(),
  cpmm: z.object({ contextSlot: PositiveU64Schema }).passthrough(),
  registryHash: hash,
  lookupTable: z.string(),
  setup: z.array(z.unknown()),
  rows: z.array(z.unknown()),
  reservedLamports: PositiveU64Schema,
});
export function compareAudit(
  record: unknown,
  current: unknown,
  release: Release,
) {
  const known = campaign.parse(record);
  const live = campaign.parse(current);
  const d = release.deployment;
  ensure(
    d &&
      known.registryHash === d.registryHash &&
      known.lookupTable === d.lookupTable &&
      known.executable.slot === d.slot &&
      known.executable.address === d.program &&
      known.executable.sha256 === d.programSha256 &&
      known.executable.upgradeAuthority === d.upgradeAuthority,
    "CAMPAIGN_IDENTITY",
  );
  // Only the time of the re-read and the bank used to observe the current
  // Raydium program are allowed to change. Executable deployment slots matter.
  const snapshot = (x: typeof known) => ({
    ...x,
    observedAt: null,
    cpmm: { ...x.cpmm, contextSlot: null },
  });
  ensure(
    isDeepStrictEqual(snapshot(known), snapshot(live)),
    "CAMPAIGN_REPLAY_MISMATCH",
  );
  return checkGateCases(known);
}

async function auditHistory() {
  // This is the existing no-send gate command. The private SQLite journal must
  // be present so that the recorded pre- and post-state digests can be checked.
  const env: Record<string, string> = {
    FOLIOCASH_REGISTRY_PATH: "config/devnet.json",
    FOLIOCASH_BOOTSTRAP_INPUT_PATH: "config/launch-input.json",
  };
  for (const key of [
    "SOLANA_RPC_URL",
    "FOLIOCASH_GATE_INPUT_PATH",
    "FOLIOCASH_GATE_DB",
    "FOLIOCASH_LIQUIDITY_AUTHORITY",
    "FOLIOCASH_BUFFER_ADDRESS",
    "FOLIOCASH_CLI_FUNDING_SHA256",
    "FOLIOCASH_PROGRAM_ID",
    "FOLIOCASH_BOOTSTRAP_AUTHORITY",
    "FOLIOCASH_UPGRADE_AUTHORITY",
    "FOLIOCASH_TEST_RESERVE_OWNER",
  ]) {
    const v = process.env[key];
    ensure(v, "MISSING_LOCAL_AUDIT_SETTING");
    env[key] = v;
  }
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "tools/devnet-execution-gates.ts",
      "--case",
      "batch-gates",
    ],
    { env, stdout: "pipe", stderr: "ignore", stdin: "ignore" },
  );
  const [text, exit] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  ensure(exit === 0, "DEVNET_HISTORY_CHECK_FAILED");
  return JSON.parse(text) as unknown;
}

async function finalized(rpc: DevnetRpc, signature: string, slot: string) {
  const result = resultSchema.parse(
    await rpc.request("getTransaction", [
      signature,
      {
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 0,
      },
    ]),
  );
  const bytes = Buffer.from(result.transaction[0], "base64");
  ensure(
    (await verifySignedTransaction(bytes)) === signature &&
      result.slot === slot,
    "TRANSACTION_READBACK",
  );
  return { result, bytes };
}

export function releaseEndpoints(urls: Release["urls"]) {
  const repo = urls.repository?.match(
    /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)$/,
  )?.[1];
  ensure(
    repo && !repo.includes("..") && !repo.endsWith("/."),
    "PUBLIC_REPOSITORY",
  );
  const prefix = urls.repository + "/actions/runs/";
  ensure(
    urls.ci &&
      urls.ci.startsWith(prefix) &&
      /^[1-9]\d*$/.test(urls.ci.slice(prefix.length)),
    "PUBLIC_RUN",
  );
  ensure(
    urls.app && /^https:\/\/[a-z0-9-]+\.up\.railway\.app$/.test(urls.app),
    "PUBLIC_APPLICATION",
  );
  ensure(
    urls.video &&
      new URL(urls.video).protocol === "https:" &&
      new URL(urls.video).pathname.length > 1 &&
      !new URL(urls.video).username &&
      !new URL(urls.video).password,
    "PUBLIC_VIDEO",
  );
  const host = new URL(urls.video).hostname.toLowerCase();
  ensure(
    /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(host) &&
      !/(?:^|\.)(?:localhost|invalid|example|test|local|internal|lan|home|onion|arpa|example\.(?:com|net|org))$/.test(
        host,
      ),
    "PRIVATE_VIDEO",
  );
  return {
    app: urls.app,
    ci:
      "https://api.github.com/repos/" +
      repo +
      "/actions/runs/" +
      urls.ci.slice(prefix.length),
  };
}
async function publicJson(url: string) {
  const response = await fetch(url, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: "application/json",
      "User-Agent": "FolioCash-release-check",
    },
  });
  ensure(response.ok, "PUBLIC_READ_FAILED");
  return (await response.json()) as unknown;
}
export async function verifyPublic(
  release: Release,
  config: z.infer<typeof DevnetConfigSchema>,
) {
  const { app, ci } = releaseEndpoints(release.urls);
  const run = z
    .object({
      html_url: z.literal(release.urls.ci!),
      conclusion: z.literal("success"),
      status: z.literal("completed"),
      head_sha: sha1,
      path: z.literal(".github/workflows/ci.yml"),
    })
    .parse(await publicJson(ci));
  // Require the same reviewed application and checker bytes. Later commits may
  // add release links and documentation after the successful CI run.
  ensure(
    sourceFingerprint(run.head_sha, true).sha256 ===
      sourceFingerprint(release.sourceCommit, true).sha256,
    "CI_REVISION",
  );
  const jobs = z
    .object({
      jobs: z.array(z.object({ name: z.string(), conclusion: z.string() })),
    })
    .parse(await publicJson(ci + "/jobs"));
  for (const name of [
    "Application, contracts and browser",
    "SBF, rollback and loopback validator",
    "Translate Rust, check Lean and audit assumptions",
    "Production images and restart smoke",
  ]) {
    ensure(
      jobs.jobs.some((j) => j.name === name && j.conclusion === "success"),
      "REQUIRED_JOB_MISSING",
    );
  }
  const observed = DevnetConfigSchema.parse(
    await publicJson(app + "/api/config"),
  );
  ensure(isDeepStrictEqual(observed, config), "PUBLIC_REGISTRY");
  z.object({
    label: z.literal(release.proof.label),
    theoremCount: z.literal(64),
    sourceCommit: z.literal(release.proof.sourceCommit),
    upgradeAuthority: z.literal(release.deployment!.upgradeAuthority),
  }).parse(await publicJson(app + "/api/verification"));
  const status = HealthSchema.parse(await publicJson(app + "/api/status"));
  ensure(freshWorker(status), "SERVICE_PAUSED");
}

export async function verifyLive(release: Release) {
  const d = release.deployment;
  ensure(d && release.status === "ready_for_review", "NO_DEPLOYMENT");
  const x = InputSchema.parse(json("config/launch-input.json"));
  checkOperatorPins(x, process.env);
  const launch = await readLaunch(
    {
      FOLIOCASH_PROGRAM_ID: process.env.FOLIOCASH_PROGRAM_ID,
      FOLIOCASH_BOOTSTRAP_AUTHORITY: process.env.FOLIOCASH_BOOTSTRAP_AUTHORITY,
    },
    process.cwd(),
  );
  const { config, budget } = launch;
  ensure(
    d.program === x.programAddress &&
      d.bootstrapAuthority === x.bootstrapAuthority &&
      d.upgradeAuthority === x.upgradeAuthority &&
      d.programSha256 === x.programSha256 &&
      d.registry === config.registry.address &&
      d.registryHash === config.registry.registryHash &&
      d.lookupTable === config.registry.clientMetadata?.lookupTableAddress &&
      d.programSha256 !== release.localProgram.sha256,
    "LAUNCH_IDENTITY",
  );
  const reviewed = review.parse(json("artifacts/devnet/review.json"));
  ensure(
    reviewed.sourceCommit === release.sourceCommit &&
      reviewed.registryHash === d.registryHash &&
      Date.parse(reviewed.reviewedAt) <= Date.now(),
    "UNREVIEWED_LAUNCH",
  );
  for (const [path, digest] of [
    ["devnet/execution", reviewed.executionFileSha256],
    ["devnet/owner-exits", reviewed.ownerExitsFileSha256],
    ["devnet/journeys", reviewed.journeyFileSha256],
    ["devnet/planner", reviewed.plannerFileSha256],
    ["hosting-gate", reviewed.hostFileSha256],
    ["preflight", reviewed.preflightFileSha256],
    ["release-manifest", reviewed.releaseFileSha256],
  ])
    ensure(
      sha(file("artifacts/" + path + ".json")) === digest,
      "MANUAL_REVIEW_MISMATCH",
    );
  const dates = [
    z
      .object({ observedAt: z.iso.datetime() })
      .parse(json("artifacts/devnet/owner-exits.json")).observedAt,
    z
      .object({ observedAt: z.iso.datetime() })
      .parse(json("artifacts/devnet/execution.json")).observedAt,
    z
      .object({ checkedAt: z.iso.datetime() })
      .parse(json("artifacts/devnet/planner.json")).checkedAt,
    z
      .object({ measurement: z.object({ measuredUntil: z.iso.datetime() }) })
      .parse(json("artifacts/hosting-gate.json")).measurement.measuredUntil,
  ];
  ensure(
    dates.every((t) => Date.parse(t) <= Date.parse(reviewed.reviewedAt)),
    "STALE_MANUAL_REVIEW",
  );
  const journeys = JourneyEvidenceSchema.parse(
    json("artifacts/devnet/journeys.json"),
  );
  const demo = DemoRecord.parse(json("artifacts/devnet/cli.json"));
  ensure(isDeepStrictEqual(journeys.cli, demo.cli), "CLI_RECORD_MISMATCH");
  const observed = z
    .object({ feeConfig: z.unknown(), verifiedAt: z.iso.datetime() })
    .parse(launch.report);
  const target = Target.parse(process.env);
  const host = z
    .object({ measurement: z.unknown() })
    .parse(json("artifacts/hosting-gate.json"));
  const cost = checkBudget(host.measurement);
  const fingerprint = deploymentFingerprint(target, {
    web: payload(process.cwd(), "web"),
    worker: payload(process.cwd(), "worker"),
  });
  ensure(
    cost.status === "verified" &&
      cost.deploymentFingerprint === fingerprint &&
      target.NEXT_PUBLIC_APP_URL === release.urls.app,
    "UNMEASURED_DEPLOYMENT",
  );
  const grants = [
    journeys.patient.grant.slot,
    journeys.completeOnly.grant.slot,
  ];
  checkPreflight(json("artifacts/preflight.json"), true, {
    origin: target.NEXT_PUBLIC_APP_URL,
    registry: config.registry.address,
    mappingVersion: z.object({ mappingVersion: hash }).parse(launch.benchmarks)
      .mappingVersion,
    verifiedAt: observed.verifiedAt,
    feeConfig: observed.feeConfig,
    budget,
    firstGrantSlot:
      BigInt(grants[0]) < BigInt(grants[1]) ? grants[0] : grants[1],
    reviewedAt: reviewed.reviewedAt,
  });
  verifyPlannerReport(
    json("artifacts/devnet/planner.json"),
    config.registry,
    launch.benchmarks,
    launch.report,
    x.testReserveOwner,
  );
  const rpc = new DevnetRpc(process.env.SOLANA_RPC_URL ?? "");
  await rpc.assertDevnet();
  const deployment = await finalized(rpc, d.deploySignature, d.slot);
  const elf = await Bun.file("target/deploy/foliocash.so").bytes();
  ensure(sha(elf) === x.programSha256, "RELEASE_PROGRAM_BYTES");
  await verifyDeploymentReceipt(
    deploymentRoles(x, process.env.FOLIOCASH_BUFFER_ADDRESS),
    elf,
    deployment.bytes,
    deployment.result.meta,
  );
  const a = compareAudit(
    json("artifacts/devnet/execution.json"),
    await auditHistory(),
    release,
  );
  for (const r of [...a.setup, ...a.rows]) {
    const { result, bytes } = await finalized(rpc, r.signature, r.slot);
    const m = measurements(bytes, result);
    ensure(
      m.bytes === r.bytes &&
        m.signatures === r.signatures &&
        m.feeLamports === r.feeLamports &&
        m.computeUnits === r.computeUnits,
      "CAMPAIGN_MEASUREMENT",
    );
    if ("name" in r)
      checkTrace(
        cases.find((c) => c.name === r.name)!,
        d.program,
        result.meta.err,
        result.meta.logMessages,
      );
    else ensure(result.meta.err === null, "FAILED_SETUP");
  }
  await verifyOwnerExits(
    rpc,
    config,
    budget,
    launch.report.costs,
    json("artifacts/devnet/execution.json"),
    json("artifacts/devnet/owner-exits.json"),
  );
  await verifyDemo(process.env.SOLANA_RPC_URL ?? "", demo);
  await verifyJourneys(journeys, rpc, config, budget);
  await verifyPublic(release, config);
}
