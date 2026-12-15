/** Test-only web and worker connection to a fresh validator. The injected
 * identity, references, keys and database live for one scenario. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { WALLET_HEADER } from "@foliocash/contracts";
import {
  withLocalValidator,
  type LocalValidator,
} from "./program-tests/loopback";
import { labInputs, launchLab, labSigning } from "./worker-loopback";
import { series } from "../packages/planner/tests/references";
import { Jobs } from "../apps/worker/src/jobs";
import { Markets } from "../apps/worker/src/market";
import { PlannerLoop } from "../apps/worker/src/planner-loop";
import { privateApi } from "../apps/worker/src/api";
import { handleWebRequest } from "../apps/web/lib/server/handler";
import { DemoJobs, DemoMarkets, durationMs } from "./demo/policy";
import { demoTransport } from "./demo/service";
export const origin = "http://localhost:3000";
export const waitFor = async (
  predicate: () => boolean,
  ms: number,
  reason: string,
) => {
  const limit = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= limit) throw Error("Loopback timed out during " + reason);
    await Bun.sleep(250);
  }
};

async function startService(h: LocalValidator, walletDemo = false) {
  const { config, budget: original } = await launchLab(h);
  const budget = walletDemo
    ? {
        ...original,
        claimLimit: "1",
        sourceBudgets: original.sourceAmounts,
        grantBudgetLamports: String(
          BigInt(original.grantLamports) +
            BigInt(original.grantFeeAndRentLamports),
        ),
        relayerBudgetLamports: "30000",
      }
    : original;
  const { rpc, ownerId, registry } = h;
  const path = join(h.tmp, "service.sqlite");
  const db = walletDemo
    ? new DemoJobs(path, budget, "initialize", [], Date.now() + durationMs)
    : new Jobs(path, budget, "initialize");
  try {
    await labSigning(h.tmp)(db, "initialize");
    const appId = "isolated",
      user = "privy:isolated";
    const provider = {
      verify: async (token: string) => {
        assert.equal(token, "isolated.test.token");
        return {
          app_id: appId,
          issuer: "privy.io",
          expiration: Math.floor(Date.now() / 1000) + 600,
          session_id: "test",
          user_id: user,
        };
      },
      user: async () => ({
        id: user,
        is_guest: false,
        linked_accounts: [
          {
            type: "wallet",
            chain_type: "solana",
            address: ownerId,
            verified_at: 10,
          },
        ],
      }),
    };
    let stale = false;
    const data = {
      references: async () =>
        series(
          registry.sources.map((s) => s.mint),
          undefined,
          Date.now() - (stale ? 200000 : 0),
        ),
      research: async () => {
        throw Error("No external research in tests");
      },
    };
    const markets =
      db instanceof DemoJobs
        ? new DemoMarkets(db, demoTransport(rpc, db), config, data)
        : new Markets(db, rpc, config, data);
    const createLoop = () =>
      new PlannerLoop(
        markets,
        h,
        undefined,
        undefined,
        db instanceof DemoJobs ? (m) => db.observe(m) : undefined,
      );
    let loop = createLoop();
    const secret = randomBytes(32).toString("hex");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: privateApi(secret, () => ({ loop, appId, provider })),
    });
    const env = {
      NEXT_PUBLIC_SOLANA_CLUSTER: "devnet",
      NEXT_PUBLIC_PRIVY_APP_ID: appId,
      NEXT_PUBLIC_APP_URL: origin,
      WORKER_SHARED_SECRET: secret,
      WORKER_INTERNAL_URL: "http://127.0.0.1:" + server.port,
    };

    const web = (request: Request) =>
      handleWebRequest(request, {
        env,
        provider,
        fetch,
        registry: async () => config,
      });
    const api = async (path: string, body?: unknown, status = 200) => {
      const req = new Request(origin + "/api/" + path, {
        method: body ? "POST" : "GET",
        body: body ? JSON.stringify(body) : undefined,
        headers: {
          "content-type": "application/json",
          authorization: "Bearer isolated.test.token",
          origin,
          [WALLET_HEADER]: ownerId,
        },
      });
      const response = await web(req);
      const result = await response.json();
      assert.equal(
        response.status,
        status,
        path +
          " returned " +
          response.status +
          " " +
          (response.ok ? "" : JSON.stringify(result)),
      );
      return result;
    };

    let closed = false;
    async function stop() {
      if (closed) return;
      closed = true;
      await server.stop(true);
      await loop.stop();
    }
    return {
      db,
      config,
      budget,
      markets,
      web,
      api,
      stop,
      get loop() {
        return loop;
      },
      set stale(value: boolean) {
        stale = value;
      },
      async restartLoop() {
        assert(!closed);
        await loop.stop();
        loop = createLoop();
        await loop.runOnce();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
export type ServiceLab = Awaited<ReturnType<typeof startService>>;
export function withServiceLab<T>(
  run: (h: LocalValidator, lab: ServiceLab) => Promise<T>,
  walletDemo = false,
) {
  return withLocalValidator(labInputs, async (h) => {
    const lab = await startService(h, walletDemo);
    try {
      return await run(h, lab);
    } finally {
      try {
        await lab.stop();
      } finally {
        lab.db.close();
      }
    }
  });
}
