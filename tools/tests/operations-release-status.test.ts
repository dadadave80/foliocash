import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  verifyServingScope,
  verifyStoppedExport,
} from "../operations/release-status";

// Only the deployment views used by these supplemental checks. The release
// inventory tests cover the volume, domains and independent TCP read.
function snapshot(stopped = true, name = "worker") {
  const target = {
    RAILWAY_PROJECT_ID: randomUUID(),
    RAILWAY_ENVIRONMENT_ID: randomUUID(),
    RAILWAY_WORKER_SERVICE_ID: randomUUID(),
  };
  const id = randomUUID();
  const serviceId =
    name === "worker" ? target.RAILWAY_WORKER_SERVICE_ID : randomUUID();
  const latest = {
    id,
    deploymentStopped: stopped,
    status: "SUCCESS",
    instances: [
      {
        id: randomUUID() as string | undefined,
        status: stopped ? "EXITED" : "RUNNING",
      },
    ],
    meta: {
      message: "sensitive-provider-detail",
      serviceManifest: {
        build: {},
        deploy: {
          numReplicas: 1,
          restartPolicyType: stopped ? "NEVER" : "ON_FAILURE",
          restartPolicyMaxRetries: stopped ? undefined : 3,
          multiRegionConfig: { east: { numReplicas: 1 } },
        },
      },
    },
  };
  const active = structuredClone(latest);
  const selected = {
    serviceId,
    serviceName: name,
    environmentId: target.RAILWAY_ENVIRONMENT_ID,
    restartPolicyType: "ON_FAILURE",
    restartPolicyMaxRetries: 3,
    latestDeployment: latest,
    activeDeployments: [active],
  };
  const summary = {
    id: serviceId,
    name,
    restartPolicyType: "ON_FAILURE",
    restartPolicyMaxRetries: 3,
    latestDeployment: structuredClone(latest),
    activeDeployments: [structuredClone(active)],
  };
  const environment = {
    id: target.RAILWAY_ENVIRONMENT_ID,
    serviceInstances: { edges: [{ node: selected }] },
  };
  const project = {
    id: target.RAILWAY_PROJECT_ID,
    environments: { edges: [{ node: environment }] },
    services: { edges: [{ node: summary }] },
  };
  const status = {
    id: serviceId,
    name,
    deploymentId: id,
    status: "SUCCESS",
    stopped,
  };
  return {
    project,
    environment,
    selected,
    summary,
    latest,
    active,
    status,
    target,
    id,
    views: [
      latest,
      active,
      summary.latestDeployment,
      summary.activeDeployments[0],
    ],
    check: () =>
      stopped
        ? verifyStoppedExport(target, project, status, id)
        : verifyServingScope(target, project, serviceId, id),
  };
}

function rejectChanges(
  f: ReturnType<typeof snapshot>,
  view: object,
  changes: Record<string, unknown>,
) {
  const reason = f.status.stopped
    ? "STOPPED_EXPORT_MISMATCH"
    : "SERVING_SCOPE_MISMATCH";
  for (const [key, value] of Object.entries(changes)) {
    const original = Object.getOwnPropertyDescriptor(view, key);
    Object.assign(view, { [key]: value });
    expect(f.check).toThrow(reason);
    if (original) Object.defineProperty(view, key, original);
    else Reflect.deleteProperty(view, key);
  }
}

test("the pinned export exited once with restarts off, even when a new service policy is staged", () => {
  const f = snapshot();
  f.check();
  f.active.instances[0].id = undefined;
  Object.assign(f.summary.latestDeployment, { meta: null });
  f.check();
  f.selected.activeDeployments.length = 0;
  f.summary.activeDeployments.length = 0;
  f.latest.instances[0].id = undefined;
  f.summary.latestDeployment.instances[0].id = undefined;
  f.check();
  Object.assign(f.project, { services: undefined });
  f.check();
  expect(() =>
    verifyServingScope(f.target, f.project, f.status.id, f.id),
  ).toThrow("SERVING_SCOPE_MISMATCH");
});

test("only an exited export may omit instance identity or lack an active deployment", () => {
  for (const name of ["worker", "web"]) {
    const f = snapshot(false, name);
    Object.assign(f.project, { services: undefined });
    f.check();
    for (const d of [f.latest, f.active]) d.instances[0].id = undefined;
    expect(f.check).toThrow("SERVING_SCOPE_MISMATCH");
    f.latest.instances[0].id = randomUUID();
    f.selected.activeDeployments.length = 0;
    expect(f.check).toThrow("SERVING_SCOPE_MISMATCH");
    expect(() =>
      verifyStoppedExport(
        f.target,
        f.project,
        { ...f.status, stopped: true },
        f.id,
      ),
    ).toThrow("STOPPED_EXPORT_MISMATCH");
  }
});

test("only the running worker's own latest deployment can establish its retry policy", () => {
  const f = snapshot(false);
  f.check();
  rejectChanges(f, f.latest, { meta: null });
  rejectChanges(f, f.latest.meta, { serviceManifest: null });
  rejectChanges(f, f.latest.meta.serviceManifest, { deploy: null });
  const deploy = f.latest.meta.serviceManifest.deploy;
  rejectChanges(f, deploy, {
    restartPolicyType: undefined,
    restartPolicyMaxRetries: undefined,
  });
  for (const value of [null, "3", 0, 2, 4])
    rejectChanges(f, deploy, { restartPolicyMaxRetries: value });
  for (const value of [null, "NEVER", "ALWAYS"])
    rejectChanges(f, deploy, { restartPolicyType: value });
  const web = snapshot(false, "web");
  for (const view of web.views) Object.assign(view, { meta: null });
  web.check();
});

test("a conflicting restart policy anywhere in the running web or worker inventory blocks release", () => {
  for (const name of ["worker", "web"]) {
    const f = snapshot(false, name);
    const conflicting = {
      restartPolicyType: "NEVER",
      restartPolicyMaxRetries: 0,
    };
    rejectChanges(f, f.selected, conflicting);
    rejectChanges(f, f.summary, conflicting);
    for (const d of f.views) {
      const manifest = d.meta.serviceManifest;
      for (const view of [
        d,
        d.instances[0],
        d.meta,
        manifest,
        manifest.deploy,
        manifest.build,
      ])
        rejectChanges(f, view, conflicting);
    }
    f.check();
  }
});

test("a contradictory service policy, privacy or fork defeats a matching secondary read", () => {
  for (const [stopped, name] of [
    [true, "worker"],
    [false, "worker"],
    [false, "web"],
  ] as const) {
    const f = snapshot(stopped, name);
    rejectChanges(f, f.project, {
      isPublic: true,
      prDeploys: true,
      environmentPendingWork: [{}],
    });
    rejectChanges(f, f.environment, {
      sourceEnvironment: { id: randomUUID() },
      environmentPendingWork: [{}],
    });
    const changes = {
      restartPolicyType: "NEVER",
      restartPolicyMaxRetries: 0,
      healthcheckPath: name === "worker" ? "/api/healthz" : "/healthz",
      healthcheckTimeout: 2,
      sleepApplication: false,
    };
    rejectChanges(f, f.selected, changes);
    rejectChanges(f, f.summary, changes);
    for (const d of f.views) {
      const manifest = d.meta.serviceManifest;
      for (const view of [
        d,
        d.instances[0],
        d.meta,
        manifest,
        manifest.deploy,
        manifest.build,
      ]) {
        rejectChanges(
          f,
          view,
          stopped ? { healthcheckPath: "/healthz" } : changes,
        );
      }
    }
    f.check();
  }
});

test("the scoped service read must confirm this exact stopped successful worker", () => {
  const f = snapshot();
  const check = (status: unknown, id: string = f.id) =>
    verifyStoppedExport(f.target, f.project, status, id);
  check({
    ...f.status,
    deploymentStopped: true,
    environmentId: f.target.RAILWAY_ENVIRONMENT_ID,
    serviceId: f.status.id,
    projectId: f.target.RAILWAY_PROJECT_ID,
  });
  for (const patch of [
    { id: randomUUID() },
    { serviceId: randomUUID() },
    { environmentId: randomUUID() },
    { projectId: randomUUID() },
    { name: "web" },
    { status: "FAILED" },
    { status: "CRASHED" },
    { stopped: false },
    { stopped: undefined },
    { deploymentStopped: false },
    { deploymentId: randomUUID() },
    { deploymentId: undefined },
    { stopped: "true" },
    { errors: ["sensitive-provider-detail"] },
    { instances: [{ status: "RUNNING" }] },
  ])
    expect(() => check({ ...f.status, ...patch })).toThrow(
      /^STOPPED_EXPORT_MISMATCH$/,
    );
  for (const status of [null, undefined, {}, [f.status]])
    expect(() => check(status)).toThrow("STOPPED_EXPORT_MISMATCH");
  expect(() => check(f.status, randomUUID())).toThrow(
    "STOPPED_EXPORT_MISMATCH",
  );
});

test("failed latest upload, stale active writer, missing manifest or disagreeing histories block export", () => {
  const corrupt: ((f: ReturnType<typeof snapshot>) => unknown)[] = [
    ({ latest }) =>
      Object.assign(latest, {
        status: "FAILED",
        id: randomUUID(),
        instances: [],
      }),
    ({ latest }) => Object.assign(latest, { meta: null }),
    ({ latest }) =>
      Object.assign(latest.meta.serviceManifest.deploy, {
        restartPolicyType: undefined,
      }),
    ({ latest }) =>
      Object.assign(latest, {
        status: "CRASHED",
        instances: [{ status: "CRASHED" }],
      }),
    ({ selected }) => Object.assign(selected, { latestDeployment: null }),
    ({ active }) =>
      Object.assign(active, {
        deploymentStopped: false,
        instances: [{ status: "RUNNING" }],
      }),
    ({ selected, active }) => selected.activeDeployments.push(active),
    ({ summary }) => Object.assign(summary, { latestDeployment: null }),
    ({ summary }) => summary.activeDeployments.pop(),
    ({ selected }) => selected.activeDeployments.pop(),
    ({ selected }) => Object.assign(selected, { startCommand: "run" }),
    ({ summary }) => Object.assign(summary, { cronSchedule: "* * * * *" }),
    ({ selected }) => Object.assign(selected, { region: "west" }),
    ({ summary }) => Object.assign(summary, { projectId: randomUUID() }),
    ({ environment }) =>
      Object.assign(environment, { projectId: randomUUID() }),
    ({ environment }) =>
      Object.assign(environment, { environmentId: randomUUID() }),
    ({ project }) => Object.assign(project, { projectId: randomUUID() }),
    ({ environment, selected }) =>
      environment.serviceInstances.edges.push({ node: selected }),
    ({ project, summary }) => project.services.edges.push({ node: summary }),
    ({ selected }) => Object.assign(selected, { serviceName: "web" }),
  ];
  for (const mutate of corrupt) {
    const f = snapshot();
    mutate(f);
    expect(f.check).toThrow("STOPPED_EXPORT_MISMATCH");
  }
});

test("all historical copies of the export reject restarts and command overrides", () => {
  for (let i = 0; i < 4; i++) {
    const f = snapshot();
    const d = f.views[i];
    const manifest = d.meta.serviceManifest;
    for (const view of [
      d,
      d.instances[0],
      d.meta,
      manifest,
      manifest.deploy,
      manifest.build,
    ])
      rejectChanges(f, view, {
        restartPolicyType: "ON_FAILURE",
        startCommand: "run",
        preDeployCommand: ["worker"],
      });
    f.check();
  }
});

test("latest, active and both summary views must identify one deployment and one instance", () => {
  for (const [stopped, name] of [
    [true, "worker"],
    [false, "worker"],
    [false, "web"],
  ] as const) {
    const err = stopped ? "STOPPED_EXPORT_MISMATCH" : "SERVING_SCOPE_MISMATCH";
    const f = snapshot(stopped, name);
    f.check();
    const conflicts = {
      projectId: randomUUID(),
      environmentId: randomUUID(),
      serviceId: randomUUID(),
      serviceName: name === "web" ? "worker" : "web",
      deploymentId: randomUUID(),
      stopped: !stopped,
      deploymentStopped: !stopped,
    };
    rejectChanges(f, f.selected, conflicts);
    rejectChanges(f, f.summary, conflicts);
    for (const [i, d] of f.views.entries()) {
      for (const view of [
        d,
        d.instances[0],
        d.meta,
        d.meta.serviceManifest.deploy,
      ])
        rejectChanges(f, view, conflicts);
      f.check();
      for (const mutate of [
        (d: typeof f.latest) => (d.id = randomUUID()),
        (d: typeof f.latest) => (d.status = "BUILDING"),
        (d: typeof f.latest) => (d.instances[0].id = randomUUID()),
        (d: typeof f.latest) =>
          (d.instances[0].status = stopped ? "RUNNING" : "EXITED"),
        (d: typeof f.latest) => d.instances.pop(),
        (d: typeof f.latest) => d.instances.push(d.instances[0]),
      ]) {
        const other = snapshot(stopped, name);
        mutate(other.views[i]);
        expect(other.check).toThrow(err);
      }
    }
  }
});
