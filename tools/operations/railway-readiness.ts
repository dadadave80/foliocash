import { spawnSync } from "node:child_process";
import { z } from "zod";
import { Target } from "./release";
import { installationTarget } from "./volume-target";
import {
  consistentPlacement,
  noErrors,
  placement,
  providerJson,
} from "./railway-policy";

// Before the first upload there is no public URL. The release inventory
// intentionally requires one and must never accept this earlier state.
const Pins = Target.pick({
  RAILWAY_PROJECT_ID: true,
  RAILWAY_ENVIRONMENT_ID: true,
  RAILWAY_WEB_SERVICE_ID: true,
  RAILWAY_WORKER_SERVICE_ID: true,
  RAILWAY_VOLUME_ID: true,
});
const Settings = Pins.extend({
  RAILWAY_TOKEN: z
    .string()
    .min(16)
    .max(4096)
    .regex(/^[!-~]+$/),
});
const edges = <T extends z.ZodType>(node: T, count: number) =>
  z.object({
    ...noErrors,
    edges: z.array(z.object({ ...noErrors, node })).length(count),
    totalCount: z.literal(count).optional(),
    pageInfo: z
      .object({
        hasNextPage: z.literal(false),
        hasPreviousPage: z.literal(false).optional(),
      })
      .optional(),
  });

function inventory(pins: z.infer<typeof Pins>) {
  const environment = z.literal(pins.RAILWAY_ENVIRONMENT_ID);
  const worker = z.literal(pins.RAILWAY_WORKER_SERVICE_ID);
  const volume = z.literal(pins.RAILWAY_VOLUME_ID);
  const source = z.object({ repo: z.null(), image: z.null() }).nullable();
  const service = placement.extend({
    ...noErrors,
    serviceId: z.uuid(),
    serviceName: z.enum(["web", "worker"]),
    environmentId: environment,
    source,
    latestDeployment: z.null(),
    activeDeployments: z.tuple([]),
    // The scoped CLI can return explicit null for legacy fields. This is
    // an unknown observation, never proof of the configured replica count.
    numReplicas: z.literal(1).nullable(),
    cronSchedule: z.null(),
    startCommand: z.null(),
    tcpProxies: z.tuple([]).optional(),
    domains: z.object({
      ...noErrors,
      serviceDomains: z.tuple([]),
      customDomains: z.tuple([]),
      tcpProxies: z.tuple([]).optional(),
    }),
  });
  const matches = (id: string, name: string) =>
    (name === "web" && id === pins.RAILWAY_WEB_SERVICE_ID) ||
    (name === "worker" && id === pins.RAILWAY_WORKER_SERVICE_ID);
  const instances = edges(service, 2).refine(
    ({ edges }) =>
      new Set(edges.map(({ node }) => node.serviceId)).size === 2 &&
      edges.every(({ node }) => matches(node.serviceId, node.serviceName)),
  );
  const attachment = z.object({
    ...noErrors,
    serviceId: worker,
    environmentId: environment,
    mountPath: z.literal("/data"),
    deletedAt: z.null(),
    isPendingDeletion: z.literal(false),
    volume: z.object({ id: volume, name: z.string().optional() }),
  });
  return z
    .object({
      ...noErrors,
      id: z.literal(pins.RAILWAY_PROJECT_ID),
      deletedAt: z.null(),
      environments: edges(
        z.object({
          ...noErrors,
          id: environment,
          deletedAt: z.null(),
          canAccess: z.literal(true),
          unmergedChangesCount: z.literal(0).nullable(),
          serviceInstances: instances,
          volumeInstances: edges(attachment, 1),
        }),
        1,
      ),
      // Also reject contradictory project-wide inventories when supplied.
      services: edges(
        placement.extend({
          id: z.uuid(),
          name: z.string(),
          source: source.optional(),
          domains: service.shape.domains.optional(),
          tcpProxies: z.tuple([]).optional(),
          latestDeployment: z.null().optional(),
          activeDeployments: z.tuple([]).optional(),
        }),
        2,
      )
        .refine(
          ({ edges }) =>
            new Set(edges.map(({ node }) => node.id)).size === 2 &&
            edges.every(({ node }) => matches(node.id, node.name)),
        )
        .optional(),
      volumes: edges(z.object({ id: volume }), 1).optional(),
    })
    .refine(({ environments, services }) =>
      environments.edges.every(({ node: env }) =>
        env.serviceInstances.edges.every(({ node: instance }) => {
          const summary = services?.edges.find(
            ({ node }) => node.id === instance.serviceId,
          )?.node;
          return summary
            ? consistentPlacement(instance, summary)
            : consistentPlacement(instance);
        }),
      ),
    );
}

type Read = (
  args: string[],
  env: NodeJS.ProcessEnv,
) => {
  status: number | null;
  stdout: string;
  error?: Error;
};

function report(reason: string | null) {
  return {
    mode: "read-only",
    status: reason === null ? "preview" : "blocked",
    inventory: reason === null ? "matched" : "unverified",
    reason,
    deploymentAuthorized: false,
    observed:
      reason === null
        ? {
            undeployedServices: 2,
            connectedSources: 0,
            publicHttpDomains: 0,
            workerTcpProxies: 0,
            configuredWorkerVolumes: 1,
          }
        : null,
    unverified: [
      // The CLI fork count is unrelated to service configuration patches.
      "pendingEnvironmentChanges",
      "recurringFreePlanAndCredit",
      "paidUsageDisabled",
      "ratesAndUsageProjection",
      "resourceAndVolumeCaps",
      "mountedVolumeSpaceAndOwnership",
      "privateBackupAndRestore",
      "serviceSettingsAndConnectivity",
      "runtimeHealthAndRecovery",
    ],
  };
}

export function railwayReadiness(
  args: string[],
  env: Record<string, string | undefined>,
  read: Read,
) {
  if (args.length !== 1 || args[0] !== "--read-only")
    return report("READ_ONLY_FLAG_REQUIRED");
  let reason = "INVALID_PINS_OR_TOKEN";
  try {
    const { RAILWAY_TOKEN, ...pins } = Settings.parse(env);
    const ids = Object.values(pins).map((id) => id.toLowerCase());
    if (new Set(ids).size !== ids.length) return report(reason);
    const local: NodeJS.ProcessEnv = {
      PATH: env.PATH,
      HOME: env.HOME,
      CI: "true",
      NODE_ENV: "production",
    };
    reason = "CLI_VERSION_UNVERIFIED";
    const version = read(["--version"], local);
    if (
      version.error ||
      version.status !== 0 ||
      version.stdout.trim() !== "railway 5.81.1"
    )
      return report(reason);
    const scope = [
      "--project",
      pins.RAILWAY_PROJECT_ID,
      "--environment",
      pins.RAILWAY_ENVIRONMENT_ID,
      "--json",
    ];
    function query(command: string[]) {
      const result = read([...command, ...scope], { ...local, RAILWAY_TOKEN });
      if (result.error || result.status !== 0) throw Error();
      return providerJson(result.stdout);
    }
    reason = "STATUS_UNAVAILABLE";
    const project = query(["status"]);
    reason = "EMPTY_INVENTORY_MISMATCH";
    const parsed = inventory(pins).safeParse(project);
    if (!parsed.success) return report(reason);
    // The pinned status query reports HTTP domains separately from public TCP.
    reason = "WORKER_TCP_UNVERIFIED";
    const tcp = query([
      "tcp-proxy",
      "list",
      "--service",
      pins.RAILWAY_WORKER_SERVICE_ID,
    ]);
    if (!z.strictObject({ proxies: z.tuple([]) }).safeParse(tcp).success)
      return report(reason);
    const environment = parsed.data.environments.edges[0].node;
    const name = environment.volumeInstances.edges[0].node.volume.name;
    const confirmations = [];
    if (environment.unmergedChangesCount === null)
      confirmations.push("unmergedForkChanges");
    if (
      environment.serviceInstances.edges.some(
        ({ node }) => node.numReplicas === null,
      )
    )
      confirmations.push("serviceReplicaCounts");
    const preview = report(null);
    return {
      ...preview,
      // The CLI alone cannot distinguish absent counts from an empty
      // configuration. Require live confirmation from the project view.
      inventory: confirmations.length
        ? "needs_provider_confirmation"
        : preview.inventory,
      unverified: [...confirmations, ...preview.unverified],
      installationTargetSha256: name
        ? installationTarget(
            pins.RAILWAY_PROJECT_ID,
            pins.RAILWAY_ENVIRONMENT_ID,
            pins.RAILWAY_WORKER_SERVICE_ID,
            name,
          )
        : null,
    };
  } catch {
    // Spawn, parse and validation errors may contain private metadata.
    return report(reason);
  }
}

if (import.meta.main) {
  const result = railwayReadiness(
    process.argv.slice(2),
    process.env,
    (args, env) =>
      spawnSync("railway", args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 1_048_576,
      }),
  );
  console.log(JSON.stringify(result));
  if (result.status === "blocked") process.exitCode = 1;
}
