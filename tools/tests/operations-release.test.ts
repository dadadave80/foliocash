import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { exportEnvelope } from "../../apps/worker/src/release-export";
import { productionBackupArgs } from "../backup-db";
import { providerJson } from "../operations/railway-policy";
import { installationTarget } from "../operations/volume-target";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  configurationRead,
  deploymentFingerprint,
  exportPayload,
  deploymentState,
  freshWorker,
  inspectTarget,
  payload,
  stagePayload,
  verifyTarget,
  Target,
} from "../operations/release";

const target: Target = {
  RAILWAY_PROJECT_ID: randomUUID(),
  RAILWAY_ENVIRONMENT_ID: randomUUID(),
  RAILWAY_WEB_SERVICE_ID: randomUUID(),
  RAILWAY_WORKER_SERVICE_ID: randomUUID(),
  RAILWAY_VOLUME_ID: randomUUID(),
  NEXT_PUBLIC_APP_URL: "https://folio-test.up.railway.app",
  NEXT_PUBLIC_PRIVY_APP_ID: "cofflinetest0000000000000",
  NEXT_PUBLIC_PRIVY_CLIENT_ID: "",
};

test("the release target rejects app IDs the pinned Privy provider cannot render", () => {
  expect(Target.parse(target)).toEqual(target);
  for (const id of ["test-app", "a".repeat(24), "b".repeat(26)]) {
    expect(
      Target.safeParse({ ...target, NEXT_PUBLIC_PRIVY_APP_ID: id }).success,
    ).toBe(false);
  }
});

function project() {
  const current = () => ({
    id: randomUUID(),
    deploymentStopped: false,
    status: "SUCCESS",
    instances: [{ id: randomUUID(), status: "RUNNING" }],
    meta: {
      serviceManifest: {
        deploy: {
          multiRegionConfig: { east: { numReplicas: 1 } },
          numReplicas: 1,
          restartPolicyType: "ON_FAILURE",
          restartPolicyMaxRetries: 3,
        },
      },
    },
  });
  const service = (serviceId: string) => ({
    node: {
      serviceId,
      serviceName:
        serviceId === target.RAILWAY_WEB_SERVICE_ID ? "web" : "worker",
      source: null,
      latestDeployment: current(),
      activeDeployments: [] as ReturnType<typeof current>[],
      environmentId: target.RAILWAY_ENVIRONMENT_ID,
      numReplicas: 1,
      cronSchedule: null,
      startCommand: null,
      domains: {
        serviceDomains: [] as { domain: string }[],
        customDomains: [],
      },
    },
  });
  const web = service(target.RAILWAY_WEB_SERVICE_ID),
    worker = service(target.RAILWAY_WORKER_SERVICE_ID);
  for (const { node } of [web, worker])
    node.activeDeployments.push(structuredClone(node.latestDeployment));
  web.node.domains.serviceDomains.push({ domain: "folio-test.up.railway.app" });
  const volume = {
    serviceId: worker.node.serviceId,
    environmentId: target.RAILWAY_ENVIRONMENT_ID,
    mountPath: "/data",
    deletedAt: null,
    isPendingDeletion: false,
    volume: { id: target.RAILWAY_VOLUME_ID },
  };
  const env = {
    id: target.RAILWAY_ENVIRONMENT_ID,
    deletedAt: null,
    canAccess: true,
    unmergedChangesCount: 0,
    serviceInstances: { edges: [web, worker] },
    volumeInstances: { edges: [{ node: volume }] },
  };
  return {
    web,
    worker,
    volume,
    env,
    response: {
      id: target.RAILWAY_PROJECT_ID,
      deletedAt: null,
      environments: { edges: [{ node: env }] },
    },
  };
}

function configuration(p: ReturnType<typeof project>) {
  return {
    data: {
      project: {
        id: target.RAILWAY_PROJECT_ID,
        isPublic: false,
        prDeploys: false,
      },
      environment: {
        id: target.RAILWAY_ENVIRONMENT_ID,
        projectId: target.RAILWAY_PROJECT_ID,
        sourceEnvironment: null,
        unmergedChangesCount: p.env.unmergedChangesCount,
        serviceInstances: {
          pageInfo: { hasNextPage: false },
          edges: p.env.serviceInstances.edges.map(({ node: s }) => ({
            node: {
              serviceId: s.serviceId,
              environmentId: s.environmentId,
              serviceName: s.serviceName,
              numReplicas: s.numReplicas,
              region: null,
              restartPolicyType: "ON_FAILURE",
              restartPolicyMaxRetries: 3,
              healthcheckPath:
                s.serviceName === "worker" ? "/healthz" : "/api/healthz",
              healthcheckTimeout: 120,
              sleepApplication: true,
              latestDeployment: {
                id: s.latestDeployment.id,
                status: s.latestDeployment.status,
                deploymentStopped: s.latestDeployment.deploymentStopped,
              },
            },
          })),
        },
      },
      environmentPendingWork: [],
    },
  };
}
function fixtureReader(
  p: ReturnType<typeof project>,
  tcp: unknown = { proxies: [] },
) {
  return (args: string[]) =>
    args[0] === "status"
      ? p.response
      : args[0] === "api"
        ? configuration(p)
        : tcp;
}

test("release target refuses a public or replicated worker, detached volume, unreviewed domain or pending changes", () => {
  verifyTarget(target, project().response, { proxies: [] });
  for (const mutate of [
    (p: ReturnType<typeof project>) =>
      p.worker.node.domains.serviceDomains.push({ domain: "leak.example" }),
    (p: ReturnType<typeof project>) => p.worker.node.numReplicas++,
    (p: ReturnType<typeof project>) =>
      (p.volume.serviceId = target.RAILWAY_WEB_SERVICE_ID),
    (p: ReturnType<typeof project>) => (p.volume.volume.id = randomUUID()),
    (p: ReturnType<typeof project>) => (p.volume.mountPath = "/wrong"),
    (p: ReturnType<typeof project>) => p.env.unmergedChangesCount++,
    (p: ReturnType<typeof project>) =>
      (p.web.node.domains.serviceDomains[0].domain = "test.example"),
    (p: ReturnType<typeof project>) => (p.response.id = randomUUID()),
  ]) {
    const p = project();
    mutate(p);
    expect(() => verifyTarget(target, p.response, { proxies: [] })).toThrow();
  }
});

test("the running service must expose the same immutable installation target as the recovery", () => {
  const p = project();
  expect(
    verifyTarget(target, p.response, { proxies: [] }).installationTargetSha256,
  ).toBeNull();
  Object.assign(p.volume.volume, { name: "worker-data" });
  const read = fixtureReader(p);
  expect(inspectTarget(target, read).installationTargetSha256).toBe(
    installationTarget(
      target.RAILWAY_PROJECT_ID,
      target.RAILWAY_ENVIRONMENT_ID,
      target.RAILWAY_WORKER_SERVICE_ID,
      "worker-data",
      target.RAILWAY_VOLUME_ID,
    ),
  );
  Object.assign(p.response, {
    volumes: {
      edges: [{ node: { id: target.RAILWAY_VOLUME_ID, name: "different" } }],
    },
  });
  expect(() => inspectTarget(target, read)).toThrow("INCONSISTENT_VOLUME_NAME");
});

test("serving inspections pin both running deployments", () => {
  const run = project();
  const read = fixtureReader(run);
  const baseline = inspectTarget(target, read).deployments;
  expect(baseline).toEqual({
    web: run.web.node.latestDeployment.id,
    worker: run.worker.node.latestDeployment.id,
  });
  const replace = (
    s: typeof run.worker.node,
    id: ReturnType<typeof randomUUID>,
  ) => {
    s.latestDeployment.id = id;
    s.activeDeployments[0].id = id;
  };
  const newWeb = randomUUID();
  replace(run.web.node, newWeb);
  const expected = { ...baseline, web: newWeb };
  expect(inspectTarget(target, read, expected).deployments).toEqual(expected);
  replace(run.worker.node, randomUUID());
  expect(() => inspectTarget(target, read, expected)).toThrow(
    "SUPERSEDED_DEPLOYMENT",
  );
  replace(run.worker.node, newWeb);
  expect(() => inspectTarget(target, read)).toThrow("INCONSISTENT_DEPLOYMENT");
});

test("a rollout must still be the only active, running revision before and after both uploads", () => {
  const run = project();
  const ids = {
    web: run.web.node.latestDeployment.id,
    worker: run.worker.node.latestDeployment.id,
  };
  const read = fixtureReader(run);
  inspectTarget(target, read, { web: ids.web });
  inspectTarget(target, read, ids);
  run.web.node.latestDeployment.id = randomUUID();
  expect(() => inspectTarget(target, read, { web: ids.web })).toThrow(
    "SUPERSEDED",
  );
  expect(() => inspectTarget(target, read, ids)).toThrow("SUPERSEDED");
  for (const mutate of [
    (s: typeof run.worker.node) => s.activeDeployments.pop(),
    (s: typeof run.worker.node) =>
      (s.latestDeployment.deploymentStopped = true),
    (s: typeof run.worker.node) =>
      (s.activeDeployments[0].deploymentStopped = true),
    (s: typeof run.worker.node) => (s.latestDeployment.status = "BUILDING"),
    (s: typeof run.worker.node) => (s.activeDeployments[0].id = randomUUID()),
    (s: typeof run.worker.node) =>
      (s.latestDeployment.instances[0].id = randomUUID()),
    (s: typeof run.worker.node) =>
      (s.latestDeployment.instances[0].status = "CRASHED"),
    (s: typeof run.worker.node) =>
      s.activeDeployments[0].instances.push({
        id: randomUUID(),
        status: "RUNNING",
      }),
    (s: typeof run.worker.node) =>
      Object.assign(
        s.latestDeployment.meta.serviceManifest.deploy.multiRegionConfig,
        { west: { numReplicas: 1 } },
      ),
    (s: typeof run.worker.node) =>
      Object.assign(s, { source: { repo: "user/linked", image: null } }),
    (s: typeof run.worker.node) =>
      Object.assign(s, { source: { repo: null, image: "unexpected" } }),
    (s: typeof run.worker.node) => (s.serviceName = "web"),
  ]) {
    const p = project();
    const expected = { worker: p.worker.node.latestDeployment.id };
    mutate(p.worker.node);
    expect(() =>
      verifyTarget(target, p.response, { proxies: [] }, expected),
    ).toThrow();
  }
});

test("all supplied Railway views must agree on one serving location per service and no command overrides", () => {
  const allowed = project();
  const sample = { proxies: [] };
  for (const d of [
    allowed.worker.node.latestDeployment,
    allowed.worker.node.activeDeployments[0],
  ]) {
    Object.assign(d.meta.serviceManifest.deploy, {
      multiRegionConfig: { west: { numReplicas: 1 } },
      preDeployCommand: [],
    });
  }
  Object.assign(allowed.worker.node, { region: "west" });
  Object.assign(allowed.web.node, { region: "east" });
  verifyTarget(target, allowed.response, sample);
  type Shape = ReturnType<typeof project>;
  for (const mutate of [
    (p: Shape) =>
      Object.assign(p.worker.node, {
        multiRegionConfig: {
          west: { numReplicas: 1 },
          east: { numReplicas: 1 },
        },
      }),
    (p: Shape) =>
      Object.assign(p.worker.node, {
        multiRegionConfig: { east: { numReplicas: 2 } },
      }),
    (p: Shape) =>
      Object.assign(p.worker.node, { multiRegionConfig: { east: null } }),
    (p: Shape) => Object.assign(p.web.node, { region: "west" }),
    (p: Shape) =>
      Object.assign(
        p.worker.node.activeDeployments[0].meta.serviceManifest.deploy,
        { multiRegionConfig: { west: { numReplicas: 1 } } },
      ),
    (p: Shape) =>
      Object.assign(p.worker.node, { preDeployCommand: ["custom"] }),
    (p: Shape) => Object.assign(p.web.node, { buildCommand: "custom" }),
    (p: Shape) =>
      Object.assign(
        p.worker.node.latestDeployment.meta.serviceManifest.deploy,
        { startCommand: "custom" },
      ),
    (p: Shape) =>
      Object.assign(p.worker.node.activeDeployments[0].meta.serviceManifest, {
        build: { buildCommand: "custom" },
      }),
    (p: Shape) =>
      Object.assign(
        p.worker.node.activeDeployments[0].meta.serviceManifest.deploy,
        { preDeployCommand: ["custom"] },
      ),
    (p: Shape) =>
      Object.assign(
        p.worker.node.activeDeployments[0].meta.serviceManifest.deploy,
        { cronSchedule: "* * * * *" },
      ),
    (p: Shape) =>
      Object.assign(p.worker.node.latestDeployment, { id: randomUUID() }),
    (p: Shape) =>
      Object.assign(p.worker.node.activeDeployments[0].instances[0], {
        id: randomUUID(),
      }),
    (p: Shape) =>
      Object.assign(p.response, { errors: [{ message: "partial" }] }),
    (p: Shape) =>
      Object.assign(p.env.serviceInstances, {
        pageInfo: { hasNextPage: true },
      }),
    (p: Shape) => Object.assign(p.env.volumeInstances, { totalCount: 2 }),
    (p: Shape) =>
      Object.assign(p.response, {
        services: {
          edges: [p.web, p.worker].map(({ node }) => ({
            node: {
              id: node.serviceId,
              name: node.serviceName,
              region: "west",
            },
          })),
        },
      }),
    (p: Shape) =>
      Object.assign(p.response, {
        volumes: { edges: [{ node: { id: randomUUID() } }] },
      }),
  ]) {
    const p = project();
    mutate(p);
    expect(() => verifyTarget(target, p.response, sample)).toThrow();
  }
});

test("a conflicting project summary, in-flight rollout or duplicate provider key blocks a replacement", () => {
  const baseline = project();
  const { worker, web } = baseline;
  const services = [worker, web].map(({ node }) => ({
    node: { id: node.serviceId, name: node.serviceName },
  }));
  const response = { ...baseline.response, services: { edges: services } };
  const submitted = { web: web.node.latestDeployment.id };
  verifyTarget(target, response, { proxies: [] }, submitted);
  for (const summary of [
    { tcpProxies: [{}] },
    {
      domains: {
        customDomains: [],
        serviceDomains: [{ domain: "exposed.example" }],
      },
    },
    { latestDeployment: { ...worker.node.latestDeployment, id: randomUUID() } },
    { activeDeployments: [] },
    { errors: [{}] },
  ]) {
    const raw = structuredClone(response);
    Object.assign(raw.services.edges[0].node, summary);
    expect(() =>
      verifyTarget(target, raw, { proxies: [] }, submitted),
    ).toThrow();
  }
  for (const change of [
    { latestDeployment: null },
    { activeDeployments: [] },
    {
      latestDeployment: { ...worker.node.latestDeployment, status: "BUILDING" },
      activeDeployments: [],
    },
    { latestDeployment: null, activeDeployments: [] },
  ]) {
    const raw = structuredClone(response);
    Object.assign(
      raw.environments.edges[0].node.serviceInstances.edges[1].node,
      change,
    );
    expect(() =>
      verifyTarget(target, raw, { proxies: [] }, submitted),
    ).toThrow();
  }
  for (const d of [
    worker.node.latestDeployment,
    worker.node.activeDeployments[0],
  ]) {
    d.instances.push({ id: randomUUID(), status: "INITIALIZING" });
  }
  expect(() =>
    verifyTarget(target, response, { proxies: [] }, submitted),
  ).toThrow();
  for (const json of [
    '{"proxies":[1],"proxies":[]}',
    '{"meta":{"numReplicas":2,"numReplicas":1}}',
    '{"deploymentId":"one","deploymentId":"two"}',
  ])
    expect(() => providerJson(json)).toThrow();
  const success = { id: randomUUID(), status: "SUCCESS" };
  expect(() => deploymentState(success.id, [success, success])).toThrow();
});

test("public TCP inventory must be explicit, empty and consistent even when the worker has no public HTTP domains", () => {
  const { worker, response } = project();
  const proxy = {
    id: randomUUID(),
    domain: "example.proxy.rlwy.net",
    proxyPort: 24567,
    applicationPort: 4100,
    environmentId: target.RAILWAY_ENVIRONMENT_ID,
    serviceId: target.RAILWAY_WORKER_SERVICE_ID,
  };
  Object.assign(worker.node.domains, {
    privateDomains: [{ domain: "worker.railway.internal" }],
  });
  verifyTarget(target, response, { proxies: [] });
  for (const result of [
    undefined,
    null,
    {},
    [],
    { proxies: null },
    { proxies: [proxy] },
    { proxies: [], errors: ["denied"] },
    { tcpProxies: [] },
  ]) {
    expect(() => verifyTarget(target, response, result)).toThrow(
      "WORKER_TCP_INVENTORY_UNSAFE",
    );
  }
  Object.assign(worker.node, { tcpProxies: [proxy] });
  expect(() => verifyTarget(target, response, { proxies: [] })).toThrow(
    "WORKER_TCP_INVENTORY_UNSAFE",
  );
  Object.assign(worker.node, { tcpProxies: [] });
  Object.assign(worker.node.domains, { tcpProxies: [proxy] });
  expect(() => verifyTarget(target, response, { proxies: [] })).toThrow(
    "WORKER_TCP_INVENTORY_UNSAFE",
  );
});

function exportedProject() {
  const run = project();
  const worker = run.worker.node;
  const deployment = worker.latestDeployment;
  const id = deployment.id;
  deployment.deploymentStopped = true;
  deployment.instances[0].status = "EXITED";
  Object.assign(deployment.meta.serviceManifest.deploy, {
    restartPolicyType: "NEVER",
  });
  worker.activeDeployments = [];
  const name = "worker-volume";
  Object.assign(run.volume.volume, { name });
  const receipt = {
    status: "saved",
    lastBackupAt: 1800000000000,
    backupUtc: new Date(1800000000000).toISOString(),
    offVolume: true,
    readbackVerified: true,
    sha256: "1".repeat(64),
    bytes: 127020,
    launchSha256: "2".repeat(64),
    bucketTargetSha256: "3".repeat(64),
    installationTargetSha256: installationTarget(
      target.RAILWAY_PROJECT_ID,
      target.RAILWAY_ENVIRONMENT_ID,
      target.RAILWAY_WORKER_SERVICE_ID,
      name,
      target.RAILWAY_VOLUME_ID,
    ),
  } as const;
  const proof = exportEnvelope(
    id,
    "/data/worker/journal.sqlite",
    "4".repeat(64),
    receipt,
  );
  const service = {
    id: worker.serviceId,
    name: "worker",
    deploymentId: id,
    stopped: true,
    status: "SUCCESS",
  };
  const calls: string[][] = [];
  const read = (args: string[]) => {
    calls.push(args);
    if (args[0] === "service") return service;
    if (args[0] === "tcp-proxy") return { proxies: [] };
    if (args[0] === "status") return run.response;
    if (args[0] === "api") return configuration(run);
    throw Error("Unexpected command");
  };
  return { run, worker, proof, service, read, calls };
}

test("only the exact stopped export can bridge both uploads, then both new services must be running", () => {
  const { run, worker, proof, read, calls } = exportedProject();
  expect(() => inspectTarget(target, read)).toThrow();
  const beforeWeb = inspectTarget(target, read, {}, proof);
  expect(beforeWeb.installationTargetSha256).toBe(
    proof.receipt.installationTargetSha256,
  );
  const web = run.web.node;
  web.latestDeployment.id = randomUUID();
  web.activeDeployments = [structuredClone(web.latestDeployment)];
  const beforeWorker = {
    ...beforeWeb.deployments,
    web: web.latestDeployment.id,
  };
  worker.activeDeployments = [structuredClone(worker.latestDeployment)];
  expect(inspectTarget(target, read, beforeWorker, proof).deployments).toEqual(
    beforeWorker,
  );
  expect(calls.filter((args) => args[0] === "service")).toEqual(
    Array(2).fill([
      "service",
      "status",
      "--service",
      target.RAILWAY_WORKER_SERVICE_ID,
      "--project",
      target.RAILWAY_PROJECT_ID,
      "--environment",
      target.RAILWAY_ENVIRONMENT_ID,
      "--json",
    ]),
  );
  expect(() => inspectTarget(target, read, beforeWorker)).toThrow();
  worker.latestDeployment = project().worker.node.latestDeployment;
  worker.activeDeployments = [structuredClone(worker.latestDeployment)];
  const serving = { ...beforeWorker, worker: worker.latestDeployment.id };
  expect(() => inspectTarget(target, read, beforeWorker, proof)).toThrow();
  expect(() => inspectTarget(target, read, serving, proof)).toThrow();
  expect(inspectTarget(target, read, serving).deployments).toEqual(serving);
});

test("changed journal, receipt, job, volume, or provider responses abort the web-to-worker transition", () => {
  const { run, worker, proof, read, service } = exportedProject();
  const baseline = inspectTarget(target, read, {}, proof).deployments;
  for (const tamper of [
    { journalSha256: "c".repeat(64) },
    { jobSha256: "c".repeat(64) },
    { releaseSha256: "c".repeat(64) },
    ...Object.keys(proof.receipt).map((field) => ({
      receipt: { ...proof.receipt, [field]: "changed" },
    })),
  ]) {
    expect(() =>
      inspectTarget(target, read, baseline, { ...proof, ...tamper }),
    ).toThrow("EXPORT_JOB_MISMATCH");
  }
  for (const changed of [
    undefined,
    {},
    null,
    { ...service, stopped: false },
    { ...service, deploymentId: randomUUID() },
    { ...service, status: "FAILED" },
  ])
    expect(() =>
      inspectTarget(
        target,
        (args) => (args[0] === "service" ? changed : read(args)),
        baseline,
        proof,
      ),
    ).toThrow();
  const wrong = exportEnvelope(
    service.deploymentId,
    "/data/worker/journal.sqlite",
    proof.releaseSha256,
    { ...proof.receipt, installationTargetSha256: "9".repeat(64) },
  );
  expect(() => inspectTarget(target, read, baseline, wrong)).toThrow(
    "RECOVERY_VOLUME_MISMATCH",
  );
  expect(() =>
    inspectTarget(
      target,
      (args) => (args[0] === "tcp-proxy" ? { proxies: [{}] } : read(args)),
      baseline,
      proof,
    ),
  ).toThrow("WORKER_TCP");
  const old = structuredClone(worker.latestDeployment);
  worker.activeDeployments = [project().worker.node.latestDeployment];
  expect(() => inspectTarget(target, read, baseline, proof)).toThrow();
  worker.activeDeployments = [];
  worker.latestDeployment.id = service.deploymentId = randomUUID();
  expect(() => inspectTarget(target, read, baseline, proof)).toThrow(
    "SUPERSEDED",
  );
  expect(() => inspectTarget(target, read, {}, proof)).toThrow(
    "EXPORT_JOB_MISMATCH",
  );
  worker.latestDeployment = old;
  service.deploymentId = old.id;
  run.web.node.latestDeployment.deploymentStopped = true;
  expect(() => inspectTarget(target, read, baseline, proof)).toThrow();
});

test("one-off export staging replaces only the worker command and passes exactly the pinned backup arguments", () => {
  const worker = payload(process.cwd(), "worker");
  const recipe = worker.get("Dockerfile")!.toString();
  const volume = "2".repeat(64),
    fingerprint = "1".repeat(64);
  for (const previous of ["none", "3".repeat(64)]) {
    const job = exportPayload(worker, volume, previous, fingerprint);
    expect([...job.keys()]).toEqual([...worker.keys()]);
    expect(
      [...worker]
        .filter(([path, bytes]) => !job.get(path)!.equals(bytes))
        .map(([path]) => path),
    ).toEqual(["Dockerfile"]);
    const staged = job.get("Dockerfile")!.toString();
    const args = JSON.parse(staged.split("\nCMD ")[1]);
    expect(args.slice(0, 2)).toEqual(["backup:db", "--"]);
    expect(productionBackupArgs(args.slice(2))).toEqual({
      targetSha256: volume,
      previousSha256: previous,
      releaseSha256: fingerprint,
    });
    expect(recipe).toBe(staged.replace(/CMD .+\n$/, 'CMD ["worker"]\n'));
  }
  expect(worker.get("Dockerfile")!.toString()).toBe(recipe);
  for (const invalid of ["0".repeat(64), "invalid", 'none\nCMD ["worker"]']) {
    expect(() => exportPayload(worker, invalid, "none", fingerprint)).toThrow();
    expect(() => exportPayload(worker, volume, invalid, fingerprint)).toThrow();
    expect(() => exportPayload(worker, volume, "none", invalid)).toThrow();
  }
  const modified = new Map(worker);
  modified.set(
    "Dockerfile",
    Buffer.from(recipe.replace("USER bun", "USER root")),
  );
  expect(() => exportPayload(modified, volume, "none", fingerprint)).toThrow(
    "WORKER_RECIPE_CHANGED",
  );
});

test("null legacy counters require a complete independent no-fork, no-pending-work response and the effective one-replica manifest", () => {
  const { run, worker, read, proof } = exportedProject();
  Object.assign(run.env, { unmergedChangesCount: null });
  for (const { node } of run.env.serviceInstances.edges)
    Object.assign(node, { numReplicas: null });
  const inspected = inspectTarget(target, read, {}, proof);
  expect(inspected.deployments.worker).toEqual(worker.latestDeployment.id);
  const raw = configuration(run);
  const inspect = (data: unknown) =>
    inspectTarget(
      target,
      (args) => (args[0] === "api" ? data : read(args)),
      {},
      proof,
    );
  const { project: projectState, environment } = raw.data;
  const { serviceInstances } = environment;
  const settings = serviceInstances.edges[1].node;
  const serving = run.web.node.latestDeployment.meta.serviceManifest.deploy;
  for (const [view, patch] of [
    [run.response, { isPublic: true }],
    [run.response, { prDeploys: true }],
    [run.env, { sourceEnvironment: { id: randomUUID() } }],
    [worker, { restartPolicyType: "NEVER" }],
    [worker, { restartPolicyMaxRetries: 0 }],
    [worker, { healthcheckPath: "/other" }],
    [serving, { sleepApplication: false }],
    [serving, { healthcheckPath: "/other" }],
    [serving, { healthcheckTimeout: 2 }],
  ] as const) {
    Object.assign(view, patch);
    expect(() => inspect(raw)).toThrow();
    for (const key of Object.keys(patch)) Reflect.deleteProperty(view, key);
    expect(inspect(raw)).toEqual(inspected);
  }
  for (const override of [
    undefined,
    null,
    {},
    { ...raw, errors: [] },
    { ...raw, errors: [{}] },
    {
      data: {
        ...raw.data,
        environmentPendingWork: [{ __typename: "PendingWork" }],
      },
    },
    ...[{ id: randomUUID() }, { isPublic: true }, { prDeploys: true }].map(
      (c) => ({ data: { ...raw.data, project: { ...projectState, ...c } } }),
    ),
    ...[
      { id: randomUUID() },
      { projectId: randomUUID() },
      { sourceEnvironment: { id: randomUUID() } },
      { unmergedChangesCount: 1 },
      {
        serviceInstances: {
          ...serviceInstances,
          pageInfo: { hasNextPage: true },
        },
      },
      {
        serviceInstances: {
          ...serviceInstances,
          edges: [serviceInstances.edges[0]],
        },
      },
    ].map((c) => ({
      data: { ...raw.data, environment: { ...environment, ...c } },
    })),
  ])
    expect(() => inspect(override)).toThrow();
  for (const override of [
    { region: "elsewhere" },
    { numReplicas: 2 },
    { numReplicas: 1 },
    { sleepApplication: false },
    { serviceId: randomUUID() },
    { serviceName: "web" },
    { environmentId: randomUUID() },
    { healthcheckPath: "/readyz" },
    { healthcheckTimeout: 5 },
    { restartPolicyType: "NEVER" },
    { restartPolicyMaxRetries: 10 },
    ...[
      { id: randomUUID() },
      { deploymentStopped: false },
      { status: "FAILED" },
    ].map((p) => ({
      latestDeployment: { ...settings.latestDeployment, ...p },
    })),
  ]) {
    const changed = structuredClone(raw);
    Object.assign(
      changed.data.environment.serviceInstances.edges[1].node,
      override,
    );
    expect(() => inspect(changed)).toThrow();
  }
  const deploy = worker.latestDeployment.meta.serviceManifest.deploy;
  for (const change of [
    { numReplicas: null },
    { numReplicas: undefined },
    { multiRegionConfig: null },
    { multiRegionConfig: {} },
    { multiRegionConfig: { east: null } },
  ]) {
    worker.latestDeployment.meta.serviceManifest.deploy = Object.assign(
      { ...deploy },
      change,
    );
    expect(() => inspect(raw)).toThrow("REPLICA_COUNT_UNVERIFIED");
  }
  const api = configurationRead(target);
  expect(api[0]).toBe("api");
  expect(api[1]).not.toMatch(/mutation|patch|variables|config|secret|token/i);
  expect(JSON.parse(api[3])).toEqual({
    project: target.RAILWAY_PROJECT_ID,
    env: target.RAILWAY_ENVIRONMENT_ID,
  });
});

test("every inspection fetches a new scoped inventory for the exact worker, even after an earlier clean read", () => {
  const calls: string[][] = [];
  const instance = project();
  let result: unknown = { proxies: [] };
  const read = (args: string[]) => {
    calls.push(args);
    return fixtureReader(instance, result)(args);
  };
  inspectTarget(target, read);
  const scope = [
    "--project",
    target.RAILWAY_PROJECT_ID,
    "--environment",
    target.RAILWAY_ENVIRONMENT_ID,
    "--json",
  ];
  const expected = [
    ["status", ...scope],
    [
      "tcp-proxy",
      "list",
      "--service",
      target.RAILWAY_WORKER_SERVICE_ID,
      ...scope,
    ],
    configurationRead(target),
  ];
  expect(calls).toEqual(expected);
  result = { proxies: [{ applicationPort: 4100 }] };
  expect(() => inspectTarget(target, read)).toThrow(
    "WORKER_TCP_INVENTORY_UNSAFE",
  );
  expect(calls).toEqual([...expected, ...expected]);
  expect(() =>
    inspectTarget(target, (args) => {
      if (args[0] === "tcp-proxy") throw Error("Permission denied");
      return project().response;
    }),
  ).toThrow("Permission denied");
});

test("a healthy process without recent chain and reference observations cannot pass the release probe", () => {
  const now = 1_800_000_000_000;
  const valid = {
    ready: true,
    reason: null,
    heartbeatAt: now,
    lastChainAt: now,
    lastReferenceAt: now,
    lastFillAt: null,
    grantService: "available",
  };
  expect(freshWorker(valid, now)).toBeTrue();
  for (const state of [
    { ready: false },
    { lastReferenceAt: null },
    { lastChainAt: now - 60_001 },
    { heartbeatAt: now - 45_001 },
    { lastReferenceAt: now - 120_001 },
    { lastChainAt: now + 6000 },
    { reason: "Idle" },
  ])
    expect(freshWorker({ ...valid, ...state }, now)).toBeFalse();
});

test("deployment success requires the submitted ID, latest position and terminal SUCCESS status", () => {
  const id = randomUUID(),
    success = { id, status: "SUCCESS" },
    other = { id: randomUUID(), status: "SUCCESS" };
  expect(deploymentState(id, [other])).toBe("waiting");
  expect(deploymentState(id, [{ id, status: "DEPLOYING" }, other])).toBe(
    "waiting",
  );
  expect(deploymentState(id, [success, other])).toBe("success");
  expect(() => deploymentState(id, [other, success])).toThrow("SUPERSEDED");
  for (const status of [
    "CRASHED",
    "FAILED",
    "SKIPPED",
    "CANCELED",
    "UNRECOGNISED",
  ])
    expect(() => deploymentState(id, [{ id, status }])).toThrow(
      "DEPLOYMENT_FAILED",
    );
});

test("release allowlist excludes credentials and journals, binds exact source and target, and rejects symlinks", async () => {
  const root = mkdtempSync(join(tmpdir(), "folio-release-"));
  function put(path: string, content = "fixture") {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  try {
    for (const p of [
      "package.json",
      "bun.lock",
      "bunfig.toml",
      "tsconfig.json",
      ".dockerignore",
      "apps/web/package.json",
      "apps/worker/package.json",
      "apps/cli/package.json",
      "apps/web/tsconfig.json",
      "apps/web/next.config.ts",
      "apps/web/app/page.tsx",
      "apps/web/app/folio-envelope.webp",
      "apps/web/components/A.tsx",
      "apps/web/lib/server/api.ts",
      "apps/worker/src/main.ts",
      "apps/worker/migrations/001.sql",
      "config/devnet.schema.json",
      "config/devnet.json",
      "config/benchmarks.json",
      "config/launch-budget.json",
      "artifacts/bootstrap-manifest.json",
      "artifacts/proof-status.json",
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
      "tools/operations/start-worker.ts",
      "tools/operations/backup.ts",
    ])
      put(p);
    for (const pkg of ["contracts", "planner", "sdk", "service-auth"]) {
      put("packages/" + pkg + "/package.json");
      put("packages/" + pkg + "/src/index.ts");
    }
    put("Dockerfile.web", "web");
    put("Dockerfile.worker", "worker");
    const forbidden = [
      ".env",
      "config/launch-input.json",
      "tools/bootstrap/index.ts",
      "apps/worker/src/dev-keypair.json",
      "apps/web/app/.env.local",
      "apps/web/app/private-screenshot.webp",
      ".local/worker.sqlite",
      "tools/operations/release.ts",
      "tools/stage-handoff.ts",
      "tools/operations/prepare-volume.ts",
      "tools/operations/inspect-volume.ts",
      "tools/operations/metadata-volume.ts",
      "tools/operations/rehearse-storage.ts",
      "tools/operations/stage-rehearsal.ts",
      "tools/operations/volume-environment.ts",
      "tools/operations/journal-handoff.ts",
      "apps/web/tests/fake.ts",
      "artifacts/private.fcb",
      "apps/worker/src/tests/fake.ts",
    ];
    for (const p of forbidden) put(p, "secret");
    const files = {
      web: payload(root, "web"),
      worker: payload(root, "worker"),
    };
    expect(files.web.has("apps/web/app/folio-envelope.webp")).toBeTrue();
    expect(files.worker.has("apps/web/app/folio-envelope.webp")).toBeFalse();
    const stage = mkdtempSync(join(root, "stage-"));
    stagePayload(stage, files.web);
    expect(await Bun.file(join(stage, "Dockerfile")).text()).toBe("web");
    expect(lstatSync(stage).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(stage, "config")).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(stage, "config", "devnet.json")).mode & 0o777).toBe(
      0o644,
    );
    expect(await Bun.file(join(stage, ".env")).exists()).toBeFalse();
    expect(() => stagePayload(stage, files.worker)).toThrow("EMPTY_STAGE");
    for (const p of [
      "tools/preflight.ts",
      "tools/probe-rpc.ts",
      "tools/bootstrap/funding.ts",
    ]) {
      expect(files.worker.has(p)).toBeTrue();
      expect(files.web.has(p)).toBeFalse();
    }
    for (const p of forbidden) {
      expect(files.worker.has(p)).toBeFalse();
      expect(files.web.has(p)).toBeFalse();
    }
    expect(files.web.get("Dockerfile")?.toString()).toBe("web");
    expect(files.worker.get("Dockerfile")?.toString()).toBe("worker");
    expect(files.web.has("apps/worker/src/main.ts")).toBeFalse();
    expect(files.web.has("tools/reconcile-restore.ts")).toBeFalse();
    expect(files.worker.has("tools/reconcile-restore.ts")).toBeTrue();
    for (const path of [
      "tools/install-handoff.ts",
      "tools/operations/handoff-archive.ts",
      "tools/operations/download-archive.ts",
      "tools/operations/volume-target.ts",
    ]) {
      expect(files.worker.has(path)).toBeTrue();
      expect(files.web.has(path)).toBeFalse();
    }
    expect(files.worker.has("artifacts/proof-status.json")).toBeFalse();
    const a = deploymentFingerprint(target, files);
    expect(
      deploymentFingerprint(
        { ...target, RAILWAY_PROJECT_ID: randomUUID() },
        files,
      ),
    ).not.toBe(a);
    put("apps/worker/src/main.ts", "revised");
    expect(
      deploymentFingerprint(target, {
        ...files,
        worker: payload(root, "worker"),
      }),
    ).not.toBe(a);
    symlinkSync(join(root, ".env"), join(root, "apps/worker/src/leak.ts"));
    expect(() => payload(root, "worker")).toThrow("LINK");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
