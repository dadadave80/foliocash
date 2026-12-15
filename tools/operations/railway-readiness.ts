import { spawnSync } from "node:child_process";
import { z } from "zod";
import { Target } from "./release";
import { installationTarget } from "./volume-target";
import {
  consistentPlacement,
  noCommands,
  noErrors,
  placement,
  providerJson,
} from "./railway-policy";

// The initial and explicitly pinned post-maintenance previews both precede
// the public URL. Neither establishes that the application is serving.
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

function inventory(
  pins: z.infer<typeof Pins>,
  maintenanceId?: string,
  failedId?: string,
) {
  const projectId = z.literal(pins.RAILWAY_PROJECT_ID).optional();
  const environment = z.literal(pins.RAILWAY_ENVIRONMENT_ID);
  const worker = z.literal(pins.RAILWAY_WORKER_SERVICE_ID);
  const volume = z.literal(pins.RAILWAY_VOLUME_ID);
  const source = z.object({ repo: z.null(), image: z.null() }).nullable();
  const job = {
    projectId,
    serviceId: worker.optional(),
    environmentId: environment.optional(),
    restartPolicyType: z.literal("NEVER").optional(),
  };
  const deployment = placement.extend({
    id: maintenanceId ? z.literal(maintenanceId) : z.never(),
    ...job,
    deploymentStopped: z.literal(true),
    stopped: z.literal(true).optional(),
    status: z.enum(["CRASHED", "SUCCESS"]),
    instances: z.tuple([
      z.object({
        ...noErrors,
        ...job,
        id: z.string().regex(/^\S+$/).optional(),
        deploymentId: maintenanceId
          ? z.literal(maintenanceId).optional()
          : z.never().optional(),
        deploymentStopped: z.literal(true).optional(),
        stopped: z.literal(true).optional(),
        status: z.enum(["CRASHED", "EXITED"]),
      }),
    ]),
    meta: z
      .object({
        ...noCommands,
        ...job,
        serviceManifest: z
          .object({
            ...noCommands,
            ...job,
            deploy: placement.extend(job).nullish(),
            build: z.object(noCommands).nullish(),
          })
          .nullish(),
      })
      .nullish(),
  });
  const stopped = deployment.refine(
    ({ status, instances: [instance] }) =>
      instance.status === (status === "SUCCESS" ? "EXITED" : "CRASHED"),
  );
  // A failed upload can be latest while the prior, exited job still
  // occupies the active slot. Never merge the two identities or treat
  // a failed upload as a successful maintenance run.
  const latestView = failedId
    ? deployment.extend({
        id: z.literal(failedId),
        status: z.literal("FAILED"),
        instances: z.tuple([]),
        snapshotId: z.null().optional(),
        imageDigest: z.null().optional(),
        meta: deployment.shape.meta.unwrap().unwrap().extend({
          imageDigest: z.null().optional(),
          snapshotId: z.null().optional(),
        }),
      })
    : stopped;
  const service = placement.extend({
    ...noErrors,
    projectId,
    restartPolicyType: z.unknown().optional(),
    serviceId: z.uuid(),
    serviceName: z.enum(["web", "worker"]),
    environmentId: environment,
    source,
    latestDeployment: latestView.nullable(),
    activeDeployments: z.array(stopped).max(1),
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
    projectId,
    serviceId: worker,
    environmentId: environment,
    mountPath: z.literal("/data"),
    deletedAt: z.null(),
    isPendingDeletion: z.literal(false),
    volume: z.object({
      ...noErrors,
      projectId,
      id: volume,
      name: maintenanceId ? z.string().min(1) : z.string().optional(),
    }),
  });
  return z
    .object({
      ...noErrors,
      id: z.literal(pins.RAILWAY_PROJECT_ID),
      deletedAt: z.null(),
      environments: edges(
        z.object({
          ...noErrors,
          projectId,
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
          projectId,
          restartPolicyType: service.shape.restartPolicyType,
          source: source.optional(),
          domains: service.shape.domains.optional(),
          tcpProxies: z.tuple([]).optional(),
          latestDeployment: service.shape.latestDeployment.optional(),
          activeDeployments: service.shape.activeDeployments.optional(),
        }),
        2,
      )
        .refine(
          ({ edges }) =>
            new Set(edges.map(({ node }) => node.id)).size === 2 &&
            edges.every(({ node }) => matches(node.id, node.name)),
        )
        .optional(),
      volumes: edges(
        z.object({
          ...noErrors,
          projectId,
          id: volume,
          name: z.string().optional(),
        }),
        1,
      ).optional(),
    })
    .refine(({ environments, services, volumes }) => {
      const env = environments.edges[0].node;
      const name = volumes?.edges[0].node.name;
      if (
        maintenanceId &&
        name !== undefined &&
        name !== env.volumeInstances.edges[0].node.volume.name
      )
        return false;
      return env.serviceInstances.edges.every(({ node: instance }) => {
        const summary = services?.edges.find(
          ({ node }) => node.id === instance.serviceId,
        )?.node;
        const { latestDeployment: latest, activeDeployments: active } =
          instance;
        if (!maintenanceId || instance.serviceName === "web")
          return (
            !latest &&
            !active.length &&
            !summary?.latestDeployment &&
            !summary?.activeDeployments?.length &&
            consistentPlacement(instance, summary ?? {})
          );
        if (
          !latest ||
          !job.restartPolicyType.safeParse(instance.restartPolicyType)
            .success ||
          !job.restartPolicyType.safeParse(summary?.restartPolicyType)
            .success ||
          summary?.latestDeployment === null ||
          (summary?.activeDeployments &&
            summary.activeDeployments.length !== active.length)
        )
          return false;
        // Some CLI views omit the instance ID. All supplied identities,
        // placements and terminal states must still describe the same job.
        const latestViews = [
          latest,
          ...(summary?.latestDeployment ? [summary.latestDeployment] : []),
        ];
        const priorViews = [...active, ...(summary?.activeDeployments ?? [])];
        if (
          failedId &&
          (active.length !== 1 ||
            priorViews.some((d) => d.status !== "SUCCESS"))
        )
          return false;
        const views = [...latestViews, ...priorViews];
        const ids = views
          .flatMap((d) => d.instances.map((i) => i.id))
          .filter(Boolean);
        return (
          new Set(ids).size <= 1 &&
          (failedId !== undefined ||
            views.every((d) => d.status === latest.status)) &&
          consistentPlacement(
            instance,
            summary ?? {},
            ...views,
            ...views.map((d) => d.meta?.serviceManifest?.deploy ?? {}),
          )
        );
      });
    });
}

type Read = (
  args: string[],
  env: NodeJS.ProcessEnv,
) => {
  status: number | null;
  stdout: string;
  error?: Error;
};

function report(
  reason: string | null,
  stoppedStatus?: "CRASHED" | "SUCCESS" | "FAILED",
) {
  return {
    mode: "read-only",
    status: reason === null ? "preview" : "blocked",
    inventory: reason === null ? "matched" : "unverified",
    reason,
    deploymentAuthorized: false,
    observed:
      reason === null
        ? {
            undeployedServices: stoppedStatus ? 1 : 2,
            ...(stoppedStatus
              ? {
                  stoppedWorkerDeployments: stoppedStatus === "FAILED" ? 2 : 1,
                  stoppedWorkerStatus: stoppedStatus,
                  ...(stoppedStatus === "FAILED"
                    ? { priorWorkerStatus: "SUCCESS", latestInstances: 0 }
                    : {}),
                }
              : {}),
            connectedSources: 0,
            publicHttpDomains: 0,
            workerTcpProxies: 0,
            configuredWorkerVolumes: 1,
          }
        : null,
    unverified: [
      ...(stoppedStatus === "FAILED" ? ["failureBeforeBuild"] : []),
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
  const failedId =
    args.length === 5 &&
    args[3] === "--failed-upload" &&
    z.uuid().safeParse(args[4]).success
      ? args[4]
      : undefined;
  const maintenanceId =
    (args.length === 3 || failedId) &&
    args[1] === "--stopped-maintenance" &&
    z.uuid().safeParse(args[2]).success
      ? args[2]
      : undefined;
  if (args[0] !== "--read-only" || (!maintenanceId && args.length !== 1))
    return report("READ_ONLY_FLAG_REQUIRED");
  let reason = "INVALID_PINS_OR_TOKEN";
  try {
    const { RAILWAY_TOKEN, ...pins } = Settings.parse(env);
    const ids = Object.values(pins).map((id) => id.toLowerCase());
    if (maintenanceId) ids.push(maintenanceId.toLowerCase());
    if (failedId) ids.push(failedId.toLowerCase());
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
    reason = maintenanceId
      ? "STOPPED_MAINTENANCE_MISMATCH"
      : "EMPTY_INVENTORY_MISMATCH";
    const parsed = inventory(pins, maintenanceId, failedId).safeParse(project);
    if (!parsed.success) return report(reason);
    const environment = parsed.data.environments.edges[0].node;
    const name = environment.volumeInstances.edges[0].node.volume.name;
    const installationTargetSha256 = name
      ? installationTarget(
          pins.RAILWAY_PROJECT_ID,
          pins.RAILWAY_ENVIRONMENT_ID,
          pins.RAILWAY_WORKER_SERVICE_ID,
          name,
          pins.RAILWAY_VOLUME_ID,
        )
      : null;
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
    const stoppedStatus = environment.serviceInstances.edges.find(
      ({ node }) => node.serviceId === pins.RAILWAY_WORKER_SERVICE_ID,
    )?.node.latestDeployment?.status;
    if (maintenanceId) {
      reason = "WORKER_STOP_UNVERIFIED";
      if (!stoppedStatus) return report(reason);
      const status = query([
        "service",
        "status",
        "--service",
        pins.RAILWAY_WORKER_SERVICE_ID,
      ]);
      z.strictObject({
        id: z.literal(pins.RAILWAY_WORKER_SERVICE_ID),
        serviceId: z.literal(pins.RAILWAY_WORKER_SERVICE_ID).optional(),
        name: z.literal("worker"),
        projectId: z.literal(pins.RAILWAY_PROJECT_ID).optional(),
        environmentId: z.literal(pins.RAILWAY_ENVIRONMENT_ID).optional(),
        deploymentId: z.literal(failedId ?? maintenanceId),
        status: z.literal(stoppedStatus),
        stopped: z.literal(true),
        deploymentStopped: z.literal(true).optional(),
      }).parse(status);
    }
    const confirmations = [];
    if (environment.unmergedChangesCount === null)
      confirmations.push("unmergedForkChanges");
    if (
      environment.serviceInstances.edges.some(
        ({ node }) => node.numReplicas === null,
      )
    )
      confirmations.push("serviceReplicaCounts");
    const preview = report(null, stoppedStatus);
    return {
      ...preview,
      // The CLI alone cannot distinguish absent counts from an empty
      // configuration. Require live confirmation from the project view.
      inventory: confirmations.length
        ? "needs_provider_confirmation"
        : preview.inventory,
      unverified: [...confirmations, ...preview.unverified],
      installationTargetSha256,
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
