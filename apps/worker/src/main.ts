import { privateApi, type WorkerApi } from "./api";
import { initialize, missingSettings, runtime, type Env } from "./runtime";

export async function serve(env: Env) {
  const raw = env.PORT ?? env.WORKER_PORT ?? "4100";
  if (!/^[1-9][0-9]{0,4}$/.test(raw) || Number(raw) > 65535)
    throw Error("Invalid worker port");
  let active: WorkerApi | undefined,
    stopping = false;
  const server = Bun.serve({
    hostname: env.WORKER_HOST ?? "127.0.0.1",
    port: Number(raw),
    idleTimeout: 40,
    maxRequestBodySize: 16384,
    development: false,
    fetch: privateApi(env.WORKER_SHARED_SECRET ?? "", () => active),
    error: () =>
      Response.json(
        {
          code: "WORKER_ERROR",
          message: "The worker is unavailable.",
          retryable: true,
        },
        { status: 503 },
      ),
  });
  const missing = missingSettings(env);
  let retry: ReturnType<typeof setTimeout> | undefined,
    pending: Promise<void> | undefined;
  const start = async () => {
    try {
      const api = await runtime(env);
      if (stopping) {
        api.loop.markets.jobs.close();
        return;
      }
      active = api;
      api.loop.start();
      console.log(
        "Worker connected to the verified devnet launch. Readiness requires current observations.",
      );
    } catch {
      if (!stopping) {
        console.error(
          "Worker paused. Verify devnet identities, private settings, persistent storage and restore status. Retrying in 60 seconds.",
        );
        retry = setTimeout(() => {
          pending = start();
        }, 60000);
      }
    }
  };
  console.log("Worker listening on port " + server.port + ".");
  if (missing.length)
    console.warn("Worker paused. Missing " + missing.join(", ") + ".");
  else pending = start();
  return {
    server,
    async stop() {
      if (stopping) return;
      stopping = true;
      if (retry) clearTimeout(retry);
      const api = active;
      active = undefined;
      await Promise.all([server.stop(false), api?.loop.stop(), pending]);
      api?.loop.markets.jobs.close();
    },
  };
}

if (import.meta.main) {
  process.umask(0o077);
  const args = process.argv.slice(2);
  try {
    if (args.length === 1 && args[0] === "--initialize") {
      await initialize(process.env);
      console.log("Created a new devnet journal. No worker started.");
    } else if (!args.length) {
      const worker = await serve(process.env);
      const shutdown = () => {
        void worker.stop().catch(() => {
          process.exitCode = 1;
        });
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    } else throw Error();
  } catch {
    const missing = missingSettings(process.env, args[0] === "--initialize");
    console.error(
      missing.length
        ? "Missing " + missing.join(", ") + "."
        : "Worker startup failed. Verify the command, service configuration, launch, role history and empty or existing volume as appropriate.",
    );
    process.exitCode = 1;
  }
}
