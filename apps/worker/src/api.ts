import { BuildRequestSchema, PlanRequestSchema } from "@foliocash/contracts";
import { PlannerError } from "@foliocash/planner";
import {
  ServiceError,
  authenticate,
  requireService,
  json,
  failure,
  routeFor,
  RateLimit,
  limitOrThrow,
  readJson,
  type IdentityProvider,
} from "@foliocash/service-auth";
import { disabledHealth } from "./health";
import { reserveGrant } from "./grants";
import type { PlannerLoop } from "./planner-loop";

export type WorkerApi = {
  loop: PlannerLoop;
  provider: IdentityProvider;
  appId: string;
};
const missing =
  "The worker is awaiting verified devnet configuration. You can still use owner recovery.";
export function privateApi(
  secret: string,
  runtime: () => WorkerApi | undefined,
) {
  const limits = new RateLimit();
  return async (req: Request): Promise<Response> => {
    try {
      const u = new URL(req.url),
        path = u.pathname;
      if (req.method === "GET" && path === "/healthz")
        return json({ ok: true });
      const api = runtime(),
        health = api?.loop.markets.health.read() ?? disabledHealth(missing);
      if (req.method === "GET" && path === "/readyz")
        return json(health, health.ready ? 200 : 503);
      requireService(req.headers, secret);
      const route = routeFor(req.method, path);
      if (!route || u.search)
        throw new ServiceError(404, "NOT_FOUND", "Unknown operation.");
      if (route.kind === "status") return json(health);
      if (!api) throw new ServiceError(503, "WORKER_PAUSED", missing, true);
      const { provider, loop, appId } = api,
        m = loop.markets;
      limitOrThrow(limits, "auth", 240);
      const p = await authenticate(req.headers, appId, provider);
      limitOrThrow(limits, p.userHash, 90);
      limitOrThrow(
        limits,
        p.userHash + "/" + route.kind,
        route.kind === "plans" || route.kind === "build"
          ? 8
          : route.kind === "claim"
            ? 5
            : 40,
      );
      loop.touch();
      let body: unknown;
      if ("body" in route) {
        const parsed = route.body.safeParse(await readJson(req, 16384));
        if (!parsed.success)
          throw new ServiceError(
            400,
            "INVALID_BODY",
            "The request has invalid amounts, wallet or permissions.",
          );
        body = parsed.data;
      }
      const notFound = (): never => {
        throw new ServiceError(
          404,
          "NOT_FOUND",
          "The record is unavailable for this wallet.",
        );
      };
      switch (route.kind) {
        case "portfolio":
          return json(await m.portfolio(p));
        case "grant":
          return json(m.jobs.grantFor(p, route.id) ?? notFound());
        case "claim": {
          const current = m.jobs.grantFor(p);
          if (current) return json(current);
          if (m.health.operationalPause)
            throw new ServiceError(
              503,
              "GRANT_PAUSED",
              "Starter claims are paused.",
              true,
            );
          const { id } = await reserveGrant(
            m.jobs,
            m.rpc,
            m.config.registry,
            p,
          );
          loop.wake();
          return json(m.jobs.grant(id), 202);
        }
        case "mandate":
          return json(await m.status(p, route.address));
        case "attempts": {
          await m.status(p, route.address);
          return json(
            route.response.parse({
              mandate: route.address,
              attempts: m.jobs.attempts(route.address),
            }),
          );
        }
        case "research":
          return json(route.response.parse(await m.data.research(route.index)));
        case "plans": {
          const { terms } = PlanRequestSchema.parse(body);
          return json(
            m.compare(await m.snapshot({ owner: p.owner }), terms, "draft"),
          );
        }
        case "build":
          return json(await m.build(p, BuildRequestSchema.parse(body).params));
      }
    } catch (e) {
      if (e instanceof PlannerError)
        return failure(
          new ServiceError(
            503,
            e.code,
            "Current prices or market accounts could not be verified. Refresh before approving.",
            true,
          ),
        );
      return failure(e);
    }
  };
}
