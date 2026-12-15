import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  HealthSchema,
  DevnetConfigSchema,
  LaunchBudgetSchema,
} from "@foliocash/contracts";
import {
  checkPredeployReceipt,
  checkExportBinding,
  verifiedHosting,
  type PredeployEnvelope,
} from "./hosting-evidence";
import {
  deploymentDigest,
  exportJobDigest,
} from "../../apps/worker/src/release-export";
import { verifyStoppedExport, verifyServingScope } from "./release-status";
import { installationTarget } from "./volume-target";
import { privateDirectory } from "./backup";
import {
  consistentPlacement,
  providerJson,
  noCommands,
  noErrors,
  placement,
} from "./railway-policy";

type Role = "web" | "worker";
type Payload = Map<string, Buffer>;
const hash = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");
const uuid = z.uuid();
const sha256 = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .refine((v) => !/^0+$/.test(v));

function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw Error(code);
}

// Railway uploads the directory before Docker filtering. Build a clean allowlist
// independently of .gitignore, excluding all operator and test material.
export function payload(root: string, role: Role): Payload {
  const paths = [
    ".dockerignore",
    "package.json",
    "bun.lock",
    "bunfig.toml",
    "tsconfig.json",
    "apps/cli/package.json",
    "apps/web/package.json",
    "apps/worker/package.json",
    "config/devnet.schema.json",
    "config/devnet.json",
    "config/benchmarks.json",
    "config/launch-budget.json",
    "artifacts/bootstrap-manifest.json",
  ];
  function tree(dir: string, extensions: RegExp) {
    check(lstatSync(join(root, dir)).isDirectory(), "SOURCE_DIRECTORY");
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const p = dir + "/" + entry.name;
      check(!entry.isSymbolicLink(), "SOURCE_LINK");
      if (
        entry.name.startsWith(".") ||
        ["node_modules", "tests"].includes(entry.name)
      )
        continue;
      if (entry.isDirectory()) tree(p, extensions);
      else if (
        entry.isFile() &&
        extensions.test(entry.name) &&
        !entry.name.endsWith(".test.ts")
      )
        paths.push(p);
    }
  }
  for (const name of ["contracts", "planner", "sdk", "service-auth"]) {
    paths.push("packages/" + name + "/package.json");
    tree("packages/" + name + "/src", /\.ts$/);
  }
  if (role === "worker") {
    paths.push(
      "tools/preflight.ts",
      "tools/probe-rpc.ts",
      "tools/bootstrap/funding.ts",
      "tools/backup-db.ts",
      "tools/restore-db.ts",
      "tools/install-handoff.ts",
      "tools/operations/handoff-archive.ts",
      "tools/operations/download-archive.ts",
      "tools/operations/volume-target.ts",
      "tools/reconcile-restore.ts",
      "tools/operations/backup.ts",
      "tools/operations/start-worker.ts",
    );
    tree("apps/worker/src", /\.ts$/);
    tree("apps/worker/migrations", /\.sql$/);
  } else {
    paths.push(
      "apps/web/next.config.ts",
      "apps/web/tsconfig.json",
      "apps/web/app/folio-envelope.webp",
      "artifacts/proof-status.json",
    );
    tree("apps/web/app", /\.(ts|tsx|css|svg)$/);
    tree("apps/web/components", /\.tsx$/);
    tree("apps/web/lib", /\.ts$/);
  }
  const result = new Map<string, Buffer>();
  for (const p of paths.concat("Dockerfile." + role).sort()) {
    const path = join(root, p);
    for (
      let parent = dirname(path);
      parent !== root;
      parent = dirname(parent)
    ) {
      check(
        parent !== dirname(parent) && lstatSync(parent).isDirectory(),
        "SOURCE_PARENT",
      );
    }
    check(lstatSync(path).isFile(), "SOURCE_FILE");
    result.set(
      p === "Dockerfile." + role ? "Dockerfile" : p,
      readFileSync(path),
    );
  }
  return result;
}

export const Target = z.object({
  RAILWAY_PROJECT_ID: uuid,
  RAILWAY_ENVIRONMENT_ID: uuid,
  RAILWAY_WEB_SERVICE_ID: uuid,
  RAILWAY_WORKER_SERVICE_ID: uuid,
  RAILWAY_VOLUME_ID: uuid,
  NEXT_PUBLIC_APP_URL: z
    .string()
    .regex(/^https:\/\/[a-z0-9-]+\.up\.railway\.app$/),
  // The pinned React provider also validates this during prerendering.
  NEXT_PUBLIC_PRIVY_APP_ID: z.string().regex(/^[a-zA-Z0-9_-]{25}$/),
  NEXT_PUBLIC_PRIVY_CLIENT_ID: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{0,128}$/)
    .default(""),
});
export type Target = z.infer<typeof Target>;
export function deploymentFingerprint(
  target: Target,
  files: Record<Role, Payload>,
) {
  const describe = (data: Payload) => [...data].map(([p, v]) => [p, hash(v)]);
  return hash(
    JSON.stringify({
      target: Target.parse(target),
      web: describe(files.web),
      worker: describe(files.worker),
    }),
  );
}

const edges = <T extends z.ZodType>(node: T) =>
  z
    .object({
      ...noErrors,
      edges: z.array(z.object({ ...noErrors, node: z.unknown() })),
      totalCount: z.int().nonnegative().optional(),
      pageInfo: z
        .object({
          hasNextPage: z.literal(false),
          hasPreviousPage: z.literal(false).optional(),
        })
        .optional(),
    })
    .refine(
      (v) => v.totalCount === undefined || v.totalCount === v.edges.length,
    )
    .transform((v) => v.edges.map((x) => node.parse(x.node)));
const domain = z.object({ domain: z.string() });
// railway 5.81.1 lists non-deleted public TCP proxies separately from domains.
// A missing result, changed shape or partial response cannot establish privacy.
const noPublicTcp = z.strictObject({ proxies: z.tuple([]) });
// Railway's legacy numReplicas is per region. Also validate the effective
// multi-region configuration and the instances in the serving deployment.
const deployment = z.object({
  ...noErrors,
  ...noCommands,
  id: uuid,
  status: z.string(),
  deploymentStopped: z.boolean(),
  instances: z.array(
    z.object({ id: z.string().min(1).optional(), status: z.string() }),
  ),
  meta: z
    .object({
      ...noCommands,
      serviceManifest: z
        .object({
          ...noCommands,
          deploy: placement.nullish(),
          build: z.object(noCommands).nullish(),
        })
        .nullish(),
    })
    .nullable(),
});
const source = z.object({ repo: z.null(), image: z.null() }).nullable();
const service = placement.extend({
  ...noErrors,
  serviceId: uuid,
  serviceName: z.string(),
  source,
  latestDeployment: deployment.nullable(),
  activeDeployments: z.array(deployment).max(1),
  environmentId: uuid,
  numReplicas: z.literal(1).nullable(),
  cronSchedule: z.null(),
  startCommand: z.null(),
  tcpProxies: z.array(z.unknown()).optional(),
  domains: z.object({
    ...noErrors,
    serviceDomains: z.array(domain),
    customDomains: z.array(domain),
    tcpProxies: z.array(z.unknown()).optional(),
  }),
});
const volume = z.object({
  ...noErrors,
  serviceId: uuid,
  environmentId: uuid,
  mountPath: z.literal("/data"),
  deletedAt: z.null(),
  isPendingDeletion: z.literal(false),
  volume: z.object({ id: uuid, name: z.string().optional() }),
});
const Project = z.object({
  ...noErrors,
  services: edges(
    placement.extend({
      id: uuid,
      name: z.string(),
      source: source.optional(),
      domains: service.shape.domains.optional(),
      tcpProxies: z.tuple([]).optional(),
      latestDeployment: deployment.optional(),
      activeDeployments: z.array(deployment).max(1).optional(),
    }),
  ).optional(),
  volumes: edges(
    z.object({ id: uuid, name: z.string().optional() }),
  ).optional(),
  id: uuid,
  deletedAt: z.null(),
  environments: edges(
    z.object({
      ...noErrors,
      id: uuid,
      deletedAt: z.null(),
      canAccess: z.literal(true),
      unmergedChangesCount: z.literal(0).nullable(),
      serviceInstances: edges(service),
      volumeInstances: edges(volume),
    }),
  ),
});

// The status query omits staged work and may report null legacy fork and
// replica counts. Read only the corroborating fields, never a settings blob.
const configurationQuery = `query FolioRelease($project: String!, $env: String!) {
  project(id: $project) { id isPublic prDeploys }
  environment(id: $env, projectId: $project) {
    id projectId sourceEnvironment { id } unmergedChangesCount
    serviceInstances(first: 3) {
      pageInfo { hasNextPage }
      edges { node { serviceId environmentId serviceName numReplicas region
        restartPolicyType restartPolicyMaxRetries healthcheckPath healthcheckTimeout sleepApplication
        latestDeployment { id status deploymentStopped }
      } }
    }
  }
  environmentPendingWork(environmentId: $env) { __typename }
}`;
export function configurationRead(target: Target) {
  return [
    "api",
    configurationQuery,
    "--variables",
    JSON.stringify({
      project: target.RAILWAY_PROJECT_ID,
      env: target.RAILWAY_ENVIRONMENT_ID,
    }),
    "--compact",
  ];
}

const currentSettings = z.strictObject({
  serviceId: uuid,
  environmentId: uuid,
  serviceName: z.enum(["worker", "web"]),
  numReplicas: z.literal(1).nullable(),
  region: placement.shape.region,
  restartPolicyType: z.literal("ON_FAILURE"),
  restartPolicyMaxRetries: z.literal(3),
  healthcheckPath: z.enum(["/healthz", "/api/healthz"]),
  healthcheckTimeout: z.literal(120),
  sleepApplication: z.literal(true),
  latestDeployment: z.strictObject({
    id: uuid,
    status: z.literal("SUCCESS"),
    deploymentStopped: z.boolean(),
  }),
});
const configuration = z.strictObject({
  data: z.strictObject({
    project: z.strictObject({
      id: uuid,
      isPublic: z.literal(false),
      prDeploys: z.literal(false),
    }),
    environment: z.strictObject({
      id: uuid,
      projectId: uuid,
      sourceEnvironment: z.null(),
      unmergedChangesCount: z.literal(0).nullable(),
      serviceInstances: z.strictObject({
        pageInfo: z.strictObject({ hasNextPage: z.literal(false) }),
        edges: z.array(z.strictObject({ node: currentSettings })).length(2),
      }),
    }),
    environmentPendingWork: z.tuple([]),
  }),
});
function confirmConfiguration(
  target: Target,
  env: z.infer<typeof Project>["environments"][number],
  raw: unknown,
) {
  const { project, environment } = configuration.parse(raw).data;
  check(
    project.id === target.RAILWAY_PROJECT_ID &&
      environment.projectId === project.id &&
      environment.id === env.id &&
      environment.unmergedChangesCount === env.unmergedChangesCount,
    "ENVIRONMENT_CHANGED",
  );
  for (const service of env.serviceInstances) {
    const current = environment.serviceInstances.edges.find(
      ({ node }) => node.serviceId === service.serviceId,
    )?.node;
    const latest = service.latestDeployment;
    const deployed = latest?.meta?.serviceManifest?.deploy;
    const regions = Object.entries(deployed?.multiRegionConfig ?? {}).filter(
      ([, config]) => config !== null,
    );
    check(
      current &&
        latest &&
        current.environmentId === env.id &&
        current.serviceName === service.serviceName &&
        current.healthcheckPath ===
          (service.serviceName === "worker" ? "/healthz" : "/api/healthz") &&
        current.latestDeployment.id === latest.id &&
        current.latestDeployment.deploymentStopped ===
          latest.deploymentStopped &&
        current.numReplicas === service.numReplicas &&
        consistentPlacement(service, current, deployed ?? {}),
      "SERVICE_SETTINGS_CHANGED",
    );
    // An unknown legacy count only passes with positive evidence of one
    // replica in one region on this exact revision plus one observed instance.
    if (service.numReplicas === null)
      check(
        deployed?.numReplicas === 1 &&
          regions.length === 1 &&
          regions[0][1]?.numReplicas === 1 &&
          latest.instances.length === 1,
        "REPLICA_COUNT_UNVERIFIED",
      );
  }
}

export function verifyTarget(
  target: Target,
  response: unknown,
  workerTcp: unknown,
  submitted: Partial<Record<Role, string>> = {},
  exported?: { proof: PredeployEnvelope; workerStatus: unknown },
  current?: unknown,
) {
  const project = Project.parse(response);
  const [env] = project.environments;
  check(
    project.id === target.RAILWAY_PROJECT_ID &&
      project.environments.length === 1 &&
      env.id === target.RAILWAY_ENVIRONMENT_ID,
    "UNREVIEWED_ENVIRONMENT",
  );
  const web = env.serviceInstances.find(
    (s) => s.serviceId === target.RAILWAY_WEB_SERVICE_ID,
  );
  const worker = env.serviceInstances.find(
    (s) => s.serviceId === target.RAILWAY_WORKER_SERVICE_ID,
  );
  check(
    web &&
      worker &&
      web !== worker &&
      env.serviceInstances.length === 2 &&
      web.serviceName === "web" &&
      worker.serviceName === "worker" &&
      web.environmentId === env.id &&
      worker.environmentId === env.id,
    "UNREVIEWED_SERVICES",
  );
  if (project.services)
    check(
      project.services.length === 2 &&
        [web, worker].every((s) =>
          project.services!.some(
            (v) => v.id === s.serviceId && v.name === s.serviceName,
          ),
        ),
      "UNREVIEWED_PROJECT_SERVICES",
    );
  if (project.volumes)
    check(
      project.volumes.length === 1 &&
        project.volumes[0].id === target.RAILWAY_VOLUME_ID,
      "UNREVIEWED_PROJECT_VOLUMES",
    );
  for (const role of ["web", "worker"] as const) {
    const s = role === "web" ? web : worker;
    const latest = s.latestDeployment;
    const [active] = s.activeDeployments;
    const summary = project.services?.find((v) => v.id === s.serviceId);
    check(
      consistentPlacement(
        s,
        summary ?? {},
        latest?.meta?.serviceManifest?.deploy ?? {},
        active?.meta?.serviceManifest?.deploy ?? {},
      ),
      "INCONSISTENT_REGION",
    );
    const expected = submitted[role] ?? latest?.id;
    check(expected && latest?.id === expected, "SUPERSEDED_DEPLOYMENT");
    // The signer must stay stopped throughout the web rollout. Require
    // the same successful export in both independent provider views.
    if (role === "worker" && exported) {
      check(
        !summary?.domains || isDeepStrictEqual(summary.domains, s.domains),
        "INCONSISTENT_PROJECT_SUMMARY",
      );
      check(
        exportJobDigest(expected, exported.proof) === exported.proof.jobSha256,
        "EXPORT_JOB_MISMATCH",
      );
      verifyStoppedExport(target, response, exported.workerStatus, expected);
      continue;
    }
    check(active?.id === expected, "SUPERSEDED_DEPLOYMENT");
    check(
      (!summary?.domains || isDeepStrictEqual(summary.domains, s.domains)) &&
        (!summary?.latestDeployment ||
          isDeepStrictEqual(summary.latestDeployment, latest)) &&
        (!summary?.activeDeployments ||
          isDeepStrictEqual(summary.activeDeployments, s.activeDeployments)),
      "INCONSISTENT_PROJECT_SUMMARY",
    );
    for (const d of [latest, active]) {
      check(
        d.status === "SUCCESS" &&
          !d.deploymentStopped &&
          d.instances.length === 1 &&
          d.instances[0].status === "RUNNING",
        "DEPLOYMENT_NOT_SERVING",
      );
    }
    check(
      latest.instances[0].id === active.instances[0].id,
      "INCONSISTENT_DEPLOYMENT",
    );
    verifyServingScope(target, response, s.serviceId, expected);
  }
  check(
    noPublicTcp.safeParse(workerTcp).success &&
      !worker.tcpProxies?.length &&
      !worker.domains.tcpProxies?.length,
    "WORKER_TCP_INVENTORY_UNSAFE",
  );
  check(
    !worker.domains.serviceDomains.length &&
      !worker.domains.customDomains.length &&
      !web.domains.customDomains.length &&
      web.domains.serviceDomains.length === 1 &&
      "https://" + web.domains.serviceDomains[0].domain ===
        target.NEXT_PUBLIC_APP_URL,
    "DOMAIN_MISMATCH",
  );
  const [volume] = env.volumeInstances;
  check(
    env.volumeInstances.length === 1 &&
      volume.serviceId === worker.serviceId &&
      volume.environmentId === env.id &&
      volume.volume.id === target.RAILWAY_VOLUME_ID,
    "UNREVIEWED_VOLUME",
  );
  const name = volume.volume.name;
  const other = project.volumes?.[0].name;
  check(!other || name === other, "INCONSISTENT_VOLUME_NAME");
  const deployments = {
    web: web.latestDeployment!.id,
    worker: worker.latestDeployment!.id,
  };
  check(deployments.web !== deployments.worker, "INCONSISTENT_DEPLOYMENT");
  if (current !== undefined) confirmConfiguration(target, env, current);
  else
    check(
      env.unmergedChangesCount === 0 &&
        web.numReplicas === 1 &&
        worker.numReplicas === 1,
      "CONFIRM_CONFIGURATION",
    );
  return {
    deployments,
    installationTargetSha256: name
      ? installationTarget(
          project.id,
          env.id,
          worker.serviceId,
          name,
          volume.volume.id,
        )
      : null,
  };
}

function providerScope(target: Target) {
  return [
    "--project",
    target.RAILWAY_PROJECT_ID,
    "--environment",
    target.RAILWAY_ENVIRONMENT_ID,
    "--json",
  ];
}

export function inspectTarget(
  target: Target,
  read: (args: string[]) => unknown,
  submitted: Partial<Record<Role, string>> = {},
  proof?: PredeployEnvelope,
) {
  const scope = providerScope(target);
  const status = read(["status", ...scope]);
  const workerTcp = read([
    "tcp-proxy",
    "list",
    "--service",
    target.RAILWAY_WORKER_SERVICE_ID,
    ...scope,
  ]);
  const exported = proof
    ? {
        proof,
        workerStatus: read([
          "service",
          "status",
          "--service",
          target.RAILWAY_WORKER_SERVICE_ID,
          ...scope,
        ]),
      }
    : undefined;
  const current = read(configurationRead(target));
  check(current !== undefined, "CONFIRM_CONFIGURATION");
  const actual = verifyTarget(
    target,
    status,
    workerTcp,
    submitted,
    exported,
    current,
  );
  if (proof)
    check(
      actual.installationTargetSha256 ===
        proof.receipt.installationTargetSha256,
      "RECOVERY_VOLUME_MISMATCH",
    );
  return actual;
}

export function deploymentState(expected: string, response: unknown) {
  const list = z
    .array(z.object({ ...noErrors, id: uuid, status: z.string() }))
    .refine((v) => new Set(v.map((d) => d.id)).size === v.length)
    .parse(response);
  const found = list.find((x) => x.id === expected);
  if (!found) return "waiting";
  check(list[0].id === expected, "SUPERSEDED_DEPLOYMENT");
  if (found.status === "SUCCESS") return "success";
  check(
    ["BUILDING", "DEPLOYING", "INITIALIZING", "QUEUED", "WAITING"].includes(
      found.status,
    ),
    "DEPLOYMENT_FAILED",
  );
  return "waiting";
}

export function freshWorker(input: unknown, now = Date.now()) {
  const health = HealthSchema.parse(input);
  const fresh = (at: number | null, limit: number) =>
    at !== null && now - at >= -5_000 && now - at <= limit;
  return (
    health.ready &&
    health.reason === null &&
    fresh(health.heartbeatAt, 45_000) &&
    fresh(health.lastChainAt, 60_000) &&
    fresh(health.lastReferenceAt, 120_000)
  );
}

function railway(args: string[], token: string) {
  const result = spawnSync("railway", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    env: {
      NODE_ENV: "production",
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CI: "true",
      RAILWAY_TOKEN: token,
    },
  });
  check(!result.error && result.status === 0, "CLI_FAILED");
  // Never echo stdout/stderr. Service metadata and provider errors may be sensitive.
  return providerJson(result.stdout);
}

export function stagePayload(dir: string, files: Payload) {
  const root = privateDirectory(dir);
  check(!readdirSync(root).length, "USE_EMPTY_STAGE");
  for (const [p, data] of files) {
    check(
      !p.startsWith("/") && !p.split("/").includes(".."),
      "INVALID_STAGE_PATH",
    );
    const file = join(root, p);
    mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
    writeFileSync(file, data, { flag: "wx", mode: 0o644 });
    // Keep the staging root private. Docker COPY preserves modes beneath it,
    // so the non-root service must be able to read this public source bundle.
    chmodSync(file, 0o644);
    for (let d = dirname(file); d !== root; d = dirname(d)) chmodSync(d, 0o755);
  }
}

// The exact allowlisted worker with a non-serving default command. A
// service-level start override would outlive the export and is forbidden.
export function exportPayload(
  worker: Payload,
  volume: string,
  previous: string,
  fingerprint: string,
) {
  const recipe = worker.get("Dockerfile")?.toString("utf8");
  const entry =
    'USER bun\nENTRYPOINT ["bun", "--no-env-file", "tools/operations/start-worker.ts"]\n';
  const normal = 'CMD ["worker"]\n';
  check(
    recipe &&
      recipe.endsWith(entry + normal) &&
      recipe.split("\nCMD ").length === 2,
    "WORKER_RECIPE_CHANGED",
  );
  const args = [
    "backup:db",
    "--",
    "--pre-deploy",
    "--target-sha256",
    sha256.parse(volume),
    "--previous-sha256",
    previous === "none" ? previous : sha256.parse(previous),
    "--release-sha256",
    sha256.parse(fingerprint),
  ];
  const staged = new Map(worker);
  staged.set(
    "Dockerfile",
    Buffer.from(
      recipe.slice(0, -normal.length) + "CMD " + JSON.stringify(args) + "\n",
    ),
  );
  return staged;
}

async function release() {
  const target = Target.parse(process.env);
  const files = {
    web: payload(process.cwd(), "web"),
    worker: payload(process.cwd(), "worker"),
  };
  const fingerprint = deploymentFingerprint(target, files);
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--fingerprint") {
    console.log(fingerprint);
    return;
  }
  if (args.length === 1 && args[0] === "--verify-export") {
    const pin = checkExportBinding(
      providerJson(readFileSync("artifacts/hosting-gate.json", "utf8")),
      providerJson(files.worker.get("config/launch-budget.json")!.toString()),
      fingerprint,
      installationTarget(
        target.RAILWAY_PROJECT_ID,
        target.RAILWAY_ENVIRONMENT_ID,
        target.RAILWAY_WORKER_SERVICE_ID,
        process.env.RAILWAY_VOLUME_NAME ?? "",
        target.RAILWAY_VOLUME_ID,
      ),
      process.env,
    );
    console.log(
      JSON.stringify({ status: "binding_matched_locally", jobSha256: pin }),
    );
    return;
  }
  if (args.length === 4 && args[0] === "--stage-export") {
    const job = exportPayload(files.worker, args[2], args[3], fingerprint);
    stagePayload(args[1], job);
    const contextSha256 = hash(
      JSON.stringify([...job].map(([p, v]) => [p, hash(v)])),
    );
    console.log(
      JSON.stringify({ fingerprint, contextSha256, files: job.size }),
    );
    return;
  }
  if (args.length === 2 && args[0] === "--stage") {
    const base = privateDirectory(args[1]);
    check(!readdirSync(base).length, "USE_EMPTY_STAGE");
    for (const role of ["web", "worker"] as const) {
      const dir = join(base, role);
      mkdirSync(dir, { mode: 0o700 });
      stagePayload(dir, files[role]);
    }
    console.log(fingerprint);
    return;
  }
  check(
    args.length === 1 &&
      args[0] === "--deploy" &&
      process.env.GITHUB_ACTIONS === "true" &&
      process.env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      process.env.GITHUB_REF_PROTECTED === "true",
    "DISPATCH_REQUIRED",
  );
  const commit = z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .parse(process.env.GITHUB_SHA);
  const evidence = readFileSync("artifacts/hosting-gate.json");
  check(
    hash(evidence) ===
      sha256.parse(process.env.FOLIOCASH_HOSTING_EVIDENCE_SHA256),
    "EVIDENCE_CHANGED",
  );
  const reviewed = providerJson(evidence.toString("utf8"));
  const budget = LaunchBudgetSchema.parse(
    providerJson(files.worker.get("config/launch-budget.json")!.toString()),
  );
  const gate = verifiedHosting(reviewed, budget);
  check(
    fingerprint === gate.deploymentFingerprint,
    "BUDGET_OR_SOURCE_MISMATCH",
  );
  const exportProof = checkPredeployReceipt(gate, process.env);
  const token = z.string().min(16).parse(process.env.RAILWAY_TOKEN);
  const scope = providerScope(target);
  // Establish both identities at the first successful inspection. An external
  // worker rollout during the web build must never become our new baseline.
  const pinnedDeployments: Partial<Record<Role, string>> = {};
  const seen = new Set<string>();
  const inspect = (phase: "exported" | "serving") => {
    const actual = inspectTarget(
      target,
      (args) => railway(args, token),
      pinnedDeployments,
      phase === "exported" ? exportProof : undefined,
    );
    check(
      actual.installationTargetSha256 ===
        gate.recovery.restore.installationTargetSha256,
      "RECOVERY_VOLUME_MISMATCH",
    );
    Object.assign(pinnedDeployments, actual.deployments);
    for (const id of Object.values(actual.deployments)) seen.add(id);
  };
  // Refresh the worker last. Its idle policy deliberately stops polling
  // reference prices during long periods without mandates or active users.
  for (const role of ["web", "worker"] as const) {
    const id =
      role === "web"
        ? target.RAILWAY_WEB_SERVICE_ID
        : target.RAILWAY_WORKER_SERVICE_ID;
    const dir = mkdtempSync(
      join(z.string().min(1).parse(process.env.RUNNER_TEMP), "folio-release-"),
    );
    let deployment: string;
    try {
      stagePayload(dir, files[role]);
      inspect("exported");
      check(
        isDeepStrictEqual(
          checkPredeployReceipt(gate, process.env),
          exportProof,
        ),
        "EXPORT_CHANGED",
      );
      const response = railway(
        [
          "up",
          dir,
          "--path-as-root",
          "--detach",
          "--service",
          id,
          ...scope,
          "--message",
          "FolioCash " + commit + " " + fingerprint,
        ],
        token,
      );
      deployment = z
        .object({ ...noErrors, deploymentId: uuid })
        .parse(response).deploymentId;
      check(!seen.has(deployment), "DEPLOYMENT_ID_REUSED");
      seen.add(deployment);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const end = Date.now() + 600_000;
    while (true) {
      check(Date.now() < end, "DEPLOYMENT_TIMEOUT");
      const list = railway(
        ["deployment", "list", "--service", id, "--limit", "10", ...scope],
        token,
      );
      if (deploymentState(deployment, list) === "success") break;
      await Bun.sleep(8000);
    }
    pinnedDeployments[role] = deployment;
    console.log(
      JSON.stringify({
        role,
        deploymentSha256: deploymentDigest(deployment),
        commit,
        fingerprint,
        providerStatus: "SUCCESS",
      }),
    );
  }
  inspect("serving");
  async function get(path: string) {
    const r = await fetch(target.NEXT_PUBLIC_APP_URL + path, {
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    check(r.ok, "HTTP_PROBE_FAILED");
    return r.json();
  }
  check((await get("/api/healthz")).ok === true, "PROCESS_UNHEALTHY");
  const expected = DevnetConfigSchema.parse(
    JSON.parse(files.web.get("config/devnet.json")!.toString()),
  );
  const observed = DevnetConfigSchema.parse(await get("/api/config"));
  check(isDeepStrictEqual(observed, expected), "PUBLIC_MANIFEST_MISMATCH");
  check(
    isDeepStrictEqual(
      budget,
      LaunchBudgetSchema.parse(
        providerJson(files.web.get("config/launch-budget.json")!.toString()),
      ),
    ),
    "LAUNCH_MISMATCH",
  );
  const proof = JSON.parse(
    files.web.get("artifacts/proof-status.json")!.toString(),
  );
  const summary = await get("/api/verification");
  check(
    summary.upgradeAuthority === budget.upgradeAuthority &&
      summary.sourceCommit === proof.sourceCommit &&
      summary.theoremCount === 64,
    "VERIFICATION_MISMATCH",
  );
  const deadline = Date.now() + 60_000;
  while (!freshWorker(await get("/api/status"))) {
    check(Date.now() < deadline, "WORKER_NOT_READY");
    await Bun.sleep(5000);
  }
  inspect("serving");
  console.log(
    "Verified public manifest, core proof summary, live web process and worker readiness",
  );
}

if (import.meta.main) {
  release().catch((e: unknown) => {
    const message =
      e instanceof Error && /^[A-Z_]{4,50}$/.test(e.message)
        ? e.message
        : "INVALID_INPUT_OR_PROVIDER_RESPONSE";
    console.error(
      "Release stopped (" +
        message +
        "). Inspect protected deployment records before proceeding.",
    );
    process.exitCode = 1;
  });
}
