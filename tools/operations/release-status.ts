import { z } from "zod";
import { consistentPlacement, noErrors, placement } from "./railway-policy";

type Target = {
  RAILWAY_PROJECT_ID: string;
  RAILWAY_ENVIRONMENT_ID: string;
};

const runningPolicy = z.object({
  restartPolicyType: z.literal("ON_FAILURE"),
  restartPolicyMaxRetries: z.literal(3),
});

// Select the raw service nodes. The general inventory parser deliberately
// discards metadata, including optional IDs that may contradict each other.
const connection = <T extends z.ZodType>(node: T) =>
  z.object({
    ...noErrors,
    edges: z.array(z.object({ ...noErrors, node })),
  });
const inventory = z.object({
  ...noErrors,
  id: z.uuid(),
  projectId: z.uuid().optional(),
  isPublic: z.literal(false).optional(),
  prDeploys: z.literal(false).optional(),
  environmentPendingWork: z.tuple([]).optional(),
  services: connection(z.looseObject({ id: z.uuid() })).optional(),
  environments: connection(
    z.object({
      ...noErrors,
      id: z.uuid(),
      projectId: z.uuid().optional(),
      environmentId: z.uuid().optional(),
      sourceEnvironment: z.null().optional(),
      environmentPendingWork: z.tuple([]).optional(),
      serviceInstances: connection(z.looseObject({ serviceId: z.uuid() })),
    }),
  ),
});

function verifyViews(
  target: Target,
  project: unknown,
  serviceId: string,
  expectedId: string,
  stopped: boolean,
) {
  const { id, projectId, environments, services } = inventory.parse(project);
  const environmentId = target.RAILWAY_ENVIRONMENT_ID;
  const selected = environments.edges.filter(
    ({ node }) => node.id === environmentId,
  );
  if (
    id !== target.RAILWAY_PROJECT_ID ||
    (projectId !== undefined && projectId !== id) ||
    selected.length !== 1 ||
    (selected[0].node.projectId !== undefined &&
      selected[0].node.projectId !== id) ||
    (selected[0].node.environmentId !== undefined &&
      selected[0].node.environmentId !== environmentId) ||
    !z.uuid().safeParse(expectedId).success ||
    new Set(
      [id, environmentId, serviceId, expectedId].map((v) => v.toLowerCase()),
    ).size !== 4
  )
    throw Error();
  const instances = selected[0].node.serviceInstances.edges.filter(
    ({ node }) => node.serviceId === serviceId,
  );
  const summaries = services?.edges.filter(({ node }) => node.id === serviceId);
  if (instances.length !== 1 || (summaries && summaries.length !== 1))
    throw Error();

  const name = (
    stopped ? z.literal("worker") : z.enum(["worker", "web"])
  ).parse(instances[0].node.serviceName);
  const scope = {
    projectId: z.literal(id).optional(),
    environmentId: z.literal(environmentId).optional(),
    serviceId: z.literal(serviceId).optional(),
    serviceName: z.literal(name).optional(),
    deploymentId: z.literal(expectedId).optional(),
    deploymentStopped: z.literal(stopped).optional(),
    stopped: z.literal(stopped).optional(),
  };
  const reportedPolicy = {
    ...runningPolicy.partial().shape,
    sleepApplication: z.literal(true).optional(),
    healthcheckPath: z
      .literal(name === "worker" ? "/healthz" : "/api/healthz")
      .optional(),
    healthcheckTimeout: z.literal(120).optional(),
  };
  // A service may already have its next restart policy staged. Only the
  // completed export and its historical manifest must have restarts disabled.
  const job = placement.extend({
    ...scope,
    ...(stopped
      ? {
          restartPolicyType: z.literal("NEVER").optional(),
          healthcheckPath: z.null().optional(),
        }
      : reportedPolicy),
  });
  const instanceId = z.string().regex(/^\S+$/);
  const deployment = job.extend({
    id: z.literal(expectedId),
    status: z.literal("SUCCESS"),
    deploymentStopped: z.literal(stopped),
    instances: z.tuple([
      job.extend({
        id: stopped ? instanceId.optional() : instanceId,
        status: z.literal(stopped ? "EXITED" : "RUNNING"),
      }),
    ]),
    meta: job
      .extend({
        serviceManifest: job
          .extend({
            deploy: job.nullish(),
            build: job.nullish(),
          })
          .nullish(),
      })
      .nullish(),
  });
  const active = z
    .array(deployment)
    .min(stopped ? 0 : 1)
    .max(1);
  const serviceView = placement.extend({
    ...scope,
    ...reportedPolicy,
    status: z.literal("SUCCESS").optional(),
  });
  const service = serviceView
    .extend({
      environmentId: z.literal(environmentId),
      latestDeployment: deployment,
      activeDeployments: active,
    })
    .parse(instances[0].node);
  const summary = serviceView
    .extend({
      name: z.literal(name),
      latestDeployment: deployment.optional(),
      activeDeployments: active
        .length(service.activeDeployments.length)
        .optional(),
    })
    .optional()
    .parse(summaries?.[0].node);
  const views = [
    service.latestDeployment,
    ...service.activeDeployments,
    ...(summary?.latestDeployment ? [summary.latestDeployment] : []),
    ...(summary?.activeDeployments ?? []),
  ];
  const ids = views.map((d) => d.instances[0].id).filter(Boolean);
  // Service settings can describe a future rollout. Require the effective
  // policy on the actual worker revision, even when every other view agrees.
  const deployed = service.latestDeployment.meta?.serviceManifest?.deploy;
  if (
    (stopped
      ? deployed?.restartPolicyType !== "NEVER"
      : name === "worker" && !runningPolicy.safeParse(deployed).success) ||
    new Set(ids).size > 1 ||
    !consistentPlacement(
      service,
      summary ?? {},
      ...views,
      ...views.map((d) => d.meta?.serviceManifest?.deploy ?? {}),
      ...views.map((d) => d.instances[0]),
    )
  )
    throw Error();
}

export function verifyStoppedExport(
  target: Target & { RAILWAY_WORKER_SERVICE_ID: string },
  project: unknown,
  workerStatus: unknown,
  expectedId: string,
): void {
  try {
    const worker = target.RAILWAY_WORKER_SERVICE_ID;
    verifyViews(target, project, worker, expectedId, true);
    // This independent service read must identify the same exited export.
    z.strictObject({
      id: z.literal(worker),
      serviceId: z.literal(worker).optional(),
      name: z.literal("worker"),
      projectId: z.literal(target.RAILWAY_PROJECT_ID).optional(),
      environmentId: z.literal(target.RAILWAY_ENVIRONMENT_ID).optional(),
      deploymentId: z.literal(expectedId),
      status: z.literal("SUCCESS"),
      stopped: z.literal(true),
      deploymentStopped: z.literal(true).optional(),
    }).parse(workerStatus);
  } catch {
    throw Error("STOPPED_EXPORT_MISMATCH");
  }
}

export function verifyServingScope(
  target: Target,
  project: unknown,
  serviceId: string,
  expectedId: string,
): void {
  try {
    verifyViews(target, project, serviceId, expectedId, false);
  } catch {
    throw Error("SERVING_SCOPE_MISMATCH");
  }
}
