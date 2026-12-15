import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { railwayReadiness } from "../operations/railway-readiness";

const settings = {
  RAILWAY_TOKEN: "synthetic-project-token",
  RAILWAY_PROJECT_ID: randomUUID(),
  RAILWAY_ENVIRONMENT_ID: randomUUID(),
  RAILWAY_WEB_SERVICE_ID: randomUUID(),
  RAILWAY_WORKER_SERVICE_ID: randomUUID(),
  RAILWAY_VOLUME_ID: randomUUID(),
};
const local = {
  HOME: "/fixture/home",
  PATH: "/fixture/bin",
  CI: "true",
  NODE_ENV: "production",
} as const;
const privateMetadata = "private-provider-details";

function fixture() {
  const service = (serviceId: string, serviceName: string) => ({
    serviceId,
    serviceName,
    environmentId: settings.RAILWAY_ENVIRONMENT_ID,
    source: null,
    latestDeployment: null,
    activeDeployments: [] as unknown[],
    numReplicas: 1,
    cronSchedule: null,
    startCommand: null,
    domains: {
      serviceDomains: [] as unknown[],
      customDomains: [] as unknown[],
      privateDomains: [{ domain: serviceName + ".railway.internal" }],
    },
  });
  const web = service(settings.RAILWAY_WEB_SERVICE_ID, "web");
  const worker = service(settings.RAILWAY_WORKER_SERVICE_ID, "worker");
  const volume = {
    serviceId: worker.serviceId,
    environmentId: settings.RAILWAY_ENVIRONMENT_ID,
    mountPath: "/data",
    deletedAt: null,
    isPendingDeletion: false,
    volume: { id: settings.RAILWAY_VOLUME_ID },
  };
  const environment = {
    id: settings.RAILWAY_ENVIRONMENT_ID,
    canAccess: true,
    deletedAt: null,
    unmergedChangesCount: 0,
    serviceInstances: { edges: [{ node: worker }, { node: web }] },
    volumeInstances: { edges: [{ node: volume }] },
  };
  const project = {
    id: settings.RAILWAY_PROJECT_ID,
    name: privateMetadata,
    deletedAt: null,
    environments: { edges: [{ node: environment }] },
  };
  return { project, environment, web, worker, volume };
}

type Read = Parameters<typeof railwayReadiness>[2];
const valid = {
  "--version": "railway 5.81.1\n",
  status: JSON.stringify(fixture().project),
  "tcp-proxy": '{"proxies":[]}',
};
function preview(
  overrides: Partial<Record<keyof typeof valid, string>> = {},
  env: Record<string, string | undefined> = settings,
  args = ["--read-only"],
) {
  const calls: Parameters<Read>[] = [];
  const replies: Record<string, string> = { ...valid, ...overrides };
  const result = railwayReadiness(
    args,
    {
      ...local,
      ...env,
      RAILWAY_API_TOKEN: "synthetic-account-token",
      NODE_OPTIONS: "never-forward",
      COINGECKO_PRO_API_KEY: "synthetic-provider-key",
    },
    (argv, child) => {
      calls.push([argv, child]);
      return { status: 0, stdout: replies[argv[0]] };
    },
  );
  const output = JSON.stringify(result);
  const sensitive = [
    ...Object.values(settings),
    local.HOME,
    local.PATH,
    privateMetadata,
  ];
  expect(sensitive.some((value) => output.includes(value))).toBeFalse();
  expect(result.deploymentAuthorized).toBeFalse();
  return { result, calls };
}

test("empty services need no app URL and permit only the pinned version and scoped inventory reads", () => {
  const { result, calls } = preview();
  expect(result).toMatchObject({
    status: "preview",
    inventory: "matched",
    reason: null,
    observed: {
      undeployedServices: 2,
      connectedSources: 0,
      publicHttpDomains: 0,
      workerTcpProxies: 0,
      configuredWorkerVolumes: 1,
    },
  });
  expect(result.unverified).toContain("pendingEnvironmentChanges");
  expect(result.unverified).not.toContain("unmergedForkChanges");
  expect(result.unverified).toContain("recurringFreePlanAndCredit");
  expect(result.unverified).toContain("paidUsageDisabled");
  expect(result.unverified).toContain("resourceAndVolumeCaps");
  expect(result.unverified).toContain("mountedVolumeSpaceAndOwnership");
  const scope = [
    "--project",
    settings.RAILWAY_PROJECT_ID,
    "--environment",
    settings.RAILWAY_ENVIRONMENT_ID,
    "--json",
  ];
  const scoped = { ...local, RAILWAY_TOKEN: settings.RAILWAY_TOKEN };
  expect(calls).toEqual([
    [["--version"], local],
    [["status", ...scope], scoped],
    [
      [
        "tcp-proxy",
        "list",
        "--service",
        settings.RAILWAY_WORKER_SERVICE_ID,
        ...scope,
      ],
      scoped,
    ],
  ]);
  const { project, web, worker, volume } = fixture();
  Object.assign(web, { source: { repo: null, image: null } });
  Object.assign(project, {
    services: {
      edges: [web, worker].map((s) => ({
        node: { id: s.serviceId, name: s.serviceName },
      })),
    },
    volumes: { edges: [{ node: volume.volume }] },
  });
  expect(preview({ status: JSON.stringify(project) }).result.status).toBe(
    "preview",
  );
});

test("missing or aliased pins and arbitrary commands never reach the CLI", () => {
  for (const name of Object.keys(settings)) {
    const { result, calls } = preview({}, { ...settings, [name]: undefined });
    expect(result.reason).toBe("INVALID_PINS_OR_TOKEN");
    expect(calls).toEqual([]);
  }
  for (const change of [
    { RAILWAY_TOKEN: " ".repeat(20) },
    { RAILWAY_PROJECT_ID: "--project some-other-project" },
    {
      RAILWAY_WEB_SERVICE_ID: settings.RAILWAY_WORKER_SERVICE_ID.toUpperCase(),
    },
    { RAILWAY_VOLUME_ID: settings.RAILWAY_PROJECT_ID },
  ]) {
    expect(preview({}, { ...settings, ...change }).calls).toEqual([]);
  }
  for (const args of [[], ["--deploy"], ["--read-only", "up"], ["link"]]) {
    const { result, calls } = preview({}, settings, args);
    expect(result.reason).toBe("READ_ONLY_FLAG_REQUIRED");
    expect(calls).toEqual([]);
  }
  for (const text of [
    "railway 5.81.10",
    "railway 5.81.1-beta",
    "",
    "other 5.81.1",
  ]) {
    const { result, calls } = preview({ "--version": text });
    expect(result.reason).toBe("CLI_VERSION_UNVERIFIED");
    expect(calls).toHaveLength(1);
  }
});

test("service overrides cannot add commands or extra replicas across regions", () => {
  const single = { numReplicas: 1 };
  const region = "us-east4-eqdc4a";
  const inspect = (instance: object, summary: object = {}) => {
    const { project, web, worker } = fixture();
    Object.assign(web, {
      region: "west",
      multiRegionConfig: { west: single, east: null },
      buildCommand: null,
      preDeployCommand: [],
    });
    Object.assign(worker, instance);
    Object.assign(project, {
      services: {
        edges: [
          { node: { id: web.serviceId, name: web.serviceName } },
          {
            node: {
              id: worker.serviceId,
              name: worker.serviceName,
              ...summary,
            },
          },
        ],
      },
    });
    return preview({ status: JSON.stringify(project) });
  };
  const one = { multiRegionConfig: { [region]: single, west: null } };
  expect(
    inspect({ ...one, region }, { region, preDeployCommand: null }).result
      .inventory,
  ).toBe("matched");
  expect(
    inspect({ multiRegionConfig: null, region }, one).result.inventory,
  ).toBe("matched");
  for (const bad of [
    { multiRegionConfig: { east: single, west: single } },
    { multiRegionConfig: { east: { numReplicas: 2 } } },
    { multiRegionConfig: { east: {} } },
    { multiRegionConfig: { "": single } },
    { multiRegionConfig: [single] },
    { region: "west", ...one },
    { region, multiRegionConfig: { [region]: null } },
    { buildCommand: privateMetadata },
    { preDeployCommand: privateMetadata },
    { preDeployCommand: [privateMetadata] },
  ]) {
    for (const { result, calls } of [inspect(bad), inspect({}, bad)]) {
      expect(result.reason).toBe("EMPTY_INVENTORY_MISMATCH");
      expect(calls).toHaveLength(2);
    }
  }
  for (const summary of [
    { region: "east" },
    { multiRegionConfig: { east: single } },
    { multiRegionConfig: { [region]: null } },
  ]) {
    expect(inspect(one, summary).result.reason).toBe(
      "EMPTY_INVENTORY_MISMATCH",
    );
  }
});

test("a mismatched, incomplete, connected or deployed target cannot pass the empty inventory", () => {
  const bad: ((f: ReturnType<typeof fixture>) => unknown)[] = [
    ({ project }) => (project.id = randomUUID()),
    ({ project }) =>
      project.environments.edges.push(project.environments.edges[0]),
    ({ project }) => Object.assign(project, { errors: [privateMetadata] }),
    ({ project }) => Object.assign(project, { services: { edges: [] } }),
    ({ project }) =>
      Object.assign(project, {
        volumes: { edges: [{ node: { id: randomUUID() } }] },
      }),
    ({ environment }) => (environment.id = randomUUID()),
    ({ environment }) => (environment.canAccess = false),
    ({ environment }) => environment.unmergedChangesCount++,
    ({ environment }) =>
      Object.assign(environment.serviceInstances, {
        pageInfo: { hasNextPage: true },
      }),
    ({ environment }) => environment.serviceInstances.edges.pop(),
    ({ environment, web }) =>
      environment.serviceInstances.edges.push({ node: web }),
    ({ environment, worker }) =>
      (environment.serviceInstances.edges[1].node = worker),
    ({ web }) => (web.serviceId = randomUUID()),
    ({ worker }) => (worker.serviceName = "web"),
    ({ worker }) => (worker.environmentId = randomUUID()),
    ({ worker }) => worker.numReplicas++,
    ({ web }) =>
      Object.assign(web, { source: { repo: privateMetadata, image: null } }),
    ({ worker }) =>
      Object.assign(worker, { source: { repo: null, image: privateMetadata } }),
    ({ worker }) => Object.assign(worker, { source: undefined }),
    ({ worker }) => Object.assign(worker, { cronSchedule: "0 * * * *" }),
    ({ web }) => Object.assign(web, { startCommand: privateMetadata }),
    ({ web }) => Object.assign(web, { buildCommand: privateMetadata }),
    ({ web }) => Object.assign(web, { preDeployCommand: [privateMetadata] }),
    ({ web }) =>
      Object.assign(web, { latestDeployment: { status: "STOPPED" } }),
    ({ worker }) => worker.activeDeployments.push({ status: "RUNNING" }),
    ({ worker }) => Object.assign(worker, { latestDeployment: undefined }),
    ({ web }) => web.domains.serviceDomains.push({ domain: privateMetadata }),
    ({ worker }) =>
      worker.domains.customDomains.push({ domain: privateMetadata }),
    ({ worker }) => Object.assign(worker, { tcpProxies: [{}] }),
    ({ worker }) => Object.assign(worker.domains, { tcpProxies: [{}] }),
    ({ environment }) => environment.volumeInstances.edges.pop(),
    ({ environment, volume }) =>
      environment.volumeInstances.edges.push({ node: volume }),
    ({ volume }) => (volume.volume.id = randomUUID()),
    ({ volume }) => (volume.serviceId = settings.RAILWAY_WEB_SERVICE_ID),
    ({ volume }) => (volume.environmentId = randomUUID()),
    ({ volume }) => (volume.isPendingDeletion = true),
    ({ volume }) => (volume.mountPath = "/wrong"),
    ({ volume }) => Object.assign(volume, { deletedAt: privateMetadata }),
  ];
  for (const mutate of bad) {
    const f = fixture();
    mutate(f);
    const { result, calls } = preview({ status: JSON.stringify(f.project) });
    expect(result.reason).toBe("EMPTY_INVENTORY_MISMATCH");
    expect(calls).toHaveLength(2);
  }
});

test("the worker proxy list is mandatory, fresh, exact and free of duplicate keys", () => {
  expect(preview().result.inventory).toBe("matched");
  for (const tcp of [
    "",
    privateMetadata,
    "null",
    "{}",
    "[]",
    '{"proxies":null}',
    '{"proxies":[{}]}',
    '{"proxies":[{}],"proxies":[]}',
    '{"proxies":[],"errors":["denied"]}',
    '{"tcpProxies":[]}',
  ]) {
    const { result, calls } = preview({ "tcp-proxy": tcp });
    expect(result.inventory).toBe("unverified");
    expect(result.observed).toBeNull();
    expect(result.reason).toBe("WORKER_TCP_UNVERIFIED");
    expect(calls).toHaveLength(3);
  }
});

test("project-level endpoint, error and rollout contradictions cannot be stripped", () => {
  const { project, worker, web } = fixture();
  for (const extra of [
    { tcpProxies: [{}] },
    {
      domains: {
        customDomains: [],
        serviceDomains: [{ domain: "exposed.example" }],
      },
    },
    { latestDeployment: { id: randomUUID() } },
    { activeDeployments: [{ id: randomUUID() }] },
    { errors: [{}] },
  ]) {
    const services = {
      edges: [worker, web].map((s) => ({
        node: {
          id: s.serviceId,
          name: s.serviceName,
          ...(s === worker ? extra : {}),
        },
      })),
    };
    expect(
      preview({ status: JSON.stringify({ ...project, services }) }).result
        .status,
    ).toBe("blocked");
  }
});

test("failed provider reads stop immediately and never return raw details", () => {
  for (const [step, reason] of [
    "CLI_VERSION_UNVERIFIED",
    "STATUS_UNAVAILABLE",
    "WORKER_TCP_UNVERIFIED",
  ].entries()) {
    for (const failure of ["nonzero", "timeout", "throw"]) {
      let calls = 0;
      const result = railwayReadiness(
        ["--read-only"],
        settings,
        ([command]) => {
          const stdout = valid[command as keyof typeof valid];
          if (calls++ !== step) return { status: 0, stdout };
          const error = Error(
            privateMetadata + settings.RAILWAY_TOKEN + local.HOME,
          );
          if (failure === "throw") throw error;
          if (failure === "timeout") return { status: null, error, stdout };
          return { status: 1, stdout };
        },
      );
      expect(result.reason).toBe(reason);
      expect(JSON.stringify(result)).not.toContain(privateMetadata);
      expect(calls).toBe(step + 1);
    }
  }
  const duplicate = valid.status.replace("{", '{"deletedAt":"hidden",');
  expect(preview({ status: duplicate }).result.reason).toBe(
    "STATUS_UNAVAILABLE",
  );
});

test("explicit null CLI counters require independent environment checks without authorizing a change", () => {
  for (const [pending, replicas] of [
    [true, false],
    [false, true],
    [true, true],
  ]) {
    const target = fixture();
    Object.assign(target.volume.volume, { name: "worker-data" });
    if (pending)
      Object.assign(target.environment, { unmergedChangesCount: null });
    if (replicas) Object.assign(target.worker, { numReplicas: null });
    const { result, calls } = preview({
      status: JSON.stringify(target.project),
    });
    expect(calls).toHaveLength(3);
    expect(result.status).toBe("preview");
    expect(result.inventory).toBe("needs_provider_confirmation");
    expect(result.unverified).toContain("pendingEnvironmentChanges");
    expect(result.unverified.includes("unmergedForkChanges")).toBe(pending);
    expect(result.unverified.includes("serviceReplicaCounts")).toBe(replicas);
    expect(result.deploymentAuthorized).toBeFalse();
    expect(
      "installationTargetSha256" in result && result.installationTargetSha256,
    ).toMatch(/^[0-9a-f]{64}$/);
    target.web.numReplicas = 2;
    expect(
      preview({ status: JSON.stringify(target.project) }).result.status,
    ).toBe("blocked");
  }
  for (const field of ["numReplicas", "unmergedChangesCount"]) {
    const { project, worker, environment } = fixture();
    Object.assign(field === "numReplicas" ? worker : environment, {
      [field]: undefined,
    });
    expect(preview({ status: JSON.stringify(project) }).result.reason).toBe(
      "EMPTY_INVENTORY_MISMATCH",
    );
  }
});
