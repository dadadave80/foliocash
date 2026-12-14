import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DevnetConfigSchema,
  ApiErrorSchema,
  SERVICE_HEADER,
  WALLET_HEADER,
  type DevnetConfig,
} from "@foliocash/contracts";
import { verifyRegistry } from "@foliocash/sdk";
import {
  authenticate,
  privyProvider,
  ServiceError,
  readJson,
  routeFor,
  RateLimit,
  limitOrThrow,
  failure,
  json,
  validServiceKey,
  type IdentityProvider,
} from "@foliocash/service-auth";

type Env = Record<string, string | undefined>;
type Dependencies = {
  env: Env;
  provider?: IdentityProvider;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  registry?: () => Promise<DevnetConfig>;
};
const limits = new RateLimit();
let credentials: IdentityProvider | undefined;
function origin(env: Env) {
  const value = env.NEXT_PUBLIC_APP_URL;
  if (!value || new URL(value).origin !== value) throw Error();
  const u = new URL(value);
  if (
    u.protocol !== "https:" &&
    !(u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname))
  )
    throw Error();
  return value;
}
export function workerUrl(raw: string | undefined) {
  if (!raw) throw Error();
  const u = new URL(raw);
  if (
    !["http:", "https:"].includes(u.protocol) ||
    u.pathname !== "/" ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (!["localhost", "127.0.0.1", "[::1]", "worker"].includes(u.hostname) &&
      !/^[a-z0-9][a-z0-9-]*\.railway\.internal$/.test(u.hostname))
  )
    throw Error();
  return u.origin;
}

/** Read-only public manifest. Owner recovery can read it during a worker outage. */
export async function publicDeployment(env: Env) {
  const path = resolve(
    process.cwd(),
    "../..",
    env.FOLIOCASH_REGISTRY_PATH ?? "config/devnet.json",
  );
  const config = DevnetConfigSchema.parse(
    JSON.parse(await readFile(path, "utf8")),
  );
  verifyRegistry(config.registry);
  return config;
}

export async function handleWebRequest(
  request: Request,
  dependencies: Dependencies = { env: process.env, fetch },
) {
  try {
    const { env } = dependencies;
    const url = new URL(request.url),
      path = url.pathname;
    if (url.search)
      throw new ServiceError(
        400,
        "INVALID_REQUEST",
        "Unexpected query parameters.",
      );
    if (path === "/api/healthz" && request.method === "GET")
      return json({ ok: true });
    if (env.NEXT_PUBLIC_SOLANA_CLUSTER !== "devnet")
      throw new ServiceError(
        503,
        "DEVNET_UNAVAILABLE",
        "Devnet configuration is unavailable.",
      );
    const registry = dependencies.registry ?? (() => publicDeployment(env));
    if (path === "/api/config" && request.method === "GET") {
      try {
        return json(await registry());
      } catch {
        throw new ServiceError(
          503,
          "REGISTRY_UNAVAILABLE",
          "The devnet deployment has not been verified.",
        );
      }
    }
    const route = routeFor(request.method, path);
    if (!route) throw new ServiceError(404, "NOT_FOUND", "Unknown operation.");
    if (request.headers.has(SERVICE_HEADER))
      throw new ServiceError(400, "INVALID_REQUEST", "Unexpected credentials.");
    const site = request.headers.get("origin");
    if ((site || request.method === "POST") && site !== origin(env))
      throw new ServiceError(
        403,
        "WRONG_ORIGIN",
        "Use the configured FolioCash origin.",
      );
    const sharedKey = env.WORKER_SHARED_SECRET;
    if (!validServiceKey(sharedKey)) throw Error();
    const target = workerUrl(env.WORKER_INTERNAL_URL) + path;
    const headers: Record<string, string> = { [SERVICE_HEADER]: sharedKey };
    let owner: string | undefined;
    if (route.kind !== "status") {
      limitOrThrow(limits, "auth", 240);
      const appId = env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";
      const provider =
        dependencies.provider ??
        (credentials ??= privyProvider(appId, env.PRIVY_APP_SECRET ?? ""));
      const p = await authenticate(request.headers, appId, provider);
      limitOrThrow(limits, p.userHash, 90);
      owner = p.owner;
      headers[WALLET_HEADER] = p.owner;
      headers.authorization = request.headers.get("authorization")!;
    }
    let body: string | undefined;
    if ("body" in route) {
      const params = route.body.safeParse(await readJson(request, 16384));
      if (!params.success)
        throw new ServiceError(
          400,
          "INVALID_BODY",
          "Review the selected wallet, amounts and sale limits.",
        );
      if (
        "params" in params.data &&
        (params.data.params.owner !== owner ||
          params.data.params.recipient !== owner)
      )
        throw new ServiceError(
          403,
          "WALLET_MISMATCH",
          "This request belongs to a different wallet.",
        );
      headers["content-type"] = "application/json";
      body = JSON.stringify(params.data);
    }
    const response = await dependencies.fetch(target, {
      method: request.method,
      headers,
      body,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(route.kind === "build" ? 30_000 : 20_000),
    });
    const data = await readJson(response, 2 * 1024 * 1024).catch(() => {
      throw Error();
    });
    if (!response.ok) {
      const parsed = ApiErrorSchema.safeParse(data);
      if (
        !parsed.success ||
        ![400, 401, 403, 404, 409, 422, 429, 503].includes(response.status)
      )
        throw Error();
      return json(parsed.data, response.status);
    }
    const result = route.response.parse(data);
    if (
      ("owner" in result && result.owner !== owner) ||
      ("params" in result && result.params.owner !== owner)
    )
      throw Error();
    if (
      route.kind === "mandate" &&
      "mandate" in result &&
      typeof result.mandate === "object" &&
      (result.mandate.owner !== owner ||
        result.mandate.address !== route.address)
    )
      throw Error();
    if (
      route.kind === "attempts" &&
      "mandate" in result &&
      result.mandate !== route.address
    )
      throw Error();
    if ("config" in result) {
      const expected = await registry();
      if (
        result.config.registry.registryHash !==
          expected.registry.registryHash ||
        result.config.registry.programAddress !==
          expected.registry.programAddress ||
        result.config.planner !== expected.planner
      )
        throw Error();
    }
    return json(result);
  } catch (e) {
    return failure(e);
  }
}
