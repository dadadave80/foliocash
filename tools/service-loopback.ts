/**
 * Test only. An isolated local validator, injected identity and historical price
 * fixtures exercise the actual web proxy, worker, transaction review, SDK,
 * browser journal and signed program instructions. No public endpoint or keys.
 */
import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  WALLET_HEADER,
  SOURCE_INDICES,
  GrantStatusSchema,
  BuildResponseSchema,
  PortfolioSchema,
  PlanResponseSchema,
  AttemptsResponseSchema,
  MandateStatusSchema,
  type CreateMandateParams,
} from "@foliocash/contracts";
import { decodeTransaction } from "@foliocash/sdk";
import { withLocalValidator } from "./program-tests/loopback";
import { labInputs, launchLab, labSigning } from "./worker-loopback";
import { series } from "../packages/planner/tests/references";
import { Jobs } from "../apps/worker/src/jobs";
import { Markets } from "../apps/worker/src/market";
import { PlannerLoop } from "../apps/worker/src/planner-loop";
import { privateApi } from "../apps/worker/src/api";
import { handleWebRequest } from "../apps/web/lib/server/handler";
import {
  verifyCreate,
  prepareReturn,
  routeState,
  type Order,
} from "../apps/web/lib/owner/orders";
import { readPosition } from "../apps/web/lib/owner/chain";
import { BrowserJournal } from "../apps/web/lib/owner/journal";
import {
  reconcile as reconcileOwner,
  submitOrder,
} from "../apps/web/lib/owner/send";
import { readEffect } from "../apps/web/lib/owner/effects";

const origin = "http://localhost:3000";
const waitFor = async (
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
export async function serviceLoopback() {
  return withLocalValidator(labInputs, async (h) => {
    const { config, budget } = await launchLab(h);
    const { rpc, ownerId, owner, plannerId, registry } = h;
    const db = new Jobs(join(h.tmp, "service.sqlite"), budget, "initialize");
    await labSigning(h.tmp)(db, "initialize");
    const journal = new BrowserJournal("local-" + crypto.randomUUID());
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
    let signCount = 0;
    const account = {
      address: ownerId,
      active: () => true,
      token: async () => "isolated.test.token",
      sign: async (bytes: Uint8Array) => {
        const tx = decodeTransaction(bytes);
        assert.equal(tx.message.version, 0);
        assert.equal(tx.signatures.length, 1);
        tx.sign([owner]);
        signCount++;
        return tx.serialize();
      },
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
    const markets = new Markets(db, rpc, config, data);
    let loop = new PlannerLoop(markets, h);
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
      const response = await handleWebRequest(req, {
        env,
        provider,
        fetch,
        registry: async () => config,
      });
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
    const ownerRows: {
      kind: string;
      stage: string;
      slot: string;
      bytes: number;
      signature: string;
      returned: string | null;
    }[] = [];
    async function authorize(order: Order) {
      const entry = await submitOrder(rpc, journal, account, order);
      assert.equal(entry.stage, "submitted");
      assert(
        (await journal.list(ownerId)).some(
          (j) => j.signature === entry.signature,
        ),
      );
      for (let i = 0; i < 100; i++) {
        const status = await rpc.getSignatureStatus(entry.signature);
        if (!status || status.confirmationStatus === "processed") {
          await Bun.sleep(150);
          continue;
        }
        assert.equal(status.err, null);
        const effect = await readEffect(rpc, entry, status);
        const stored = await reconcileOwner(rpc, journal, entry);
        assert(["confirmed", "finalized"].includes(stored.stage));
        assert.equal(stored.returned, effect.returned);
        ownerRows.push({
          kind: order.action.kind,
          slot: status.slot,
          stage: stored.stage,
          signature: entry.signature,
          bytes: order.unsigned.length,
          returned: stored.returned,
        });
        return stored;
      }
      throw Error("Owner signature was not confirmed");
    }
    try {
      await loop.runOnce();
      assert(markets.health.read().ready);
      const empty = PortfolioSchema.parse(await api("portfolio"));
      assert.deepEqual(empty.balances, ["0", "0", "0"]);
      const reserved = GrantStatusSchema.parse(
        await api("grants/starter", {}, 202),
      );
      assert.equal(reserved.progress.stage, "created");
      loop.start();
      await waitFor(
        () => db.get(reserved.idempotencyKey).progress.stage === "finalized",
        65000,
        "grant finality",
      );
      const grant = GrantStatusSchema.parse(
        await api("grants/" + reserved.idempotencyKey),
      );
      assert.equal(grant.progress.stage, "finalized");
      assert.deepEqual(await api("grants/starter", {}), grant);
      const received = PortfolioSchema.parse(await api("portfolio"));
      assert.deepEqual(received.balances, budget.sourceAmounts);
      assert.equal(received.settlement, "0");
      console.log(
        "LOCAL authenticated service posted and finalized one grant.",
      );
      const flows = [];
      for (const mode of ["patient", "complete_only"] as const) {
        if (flows.length) {
          loop = new PlannerLoop(markets, h);
          await loop.runOnce();
        }
        const before = PortfolioSchema.parse(await api("portfolio"));
        const patient = mode === "patient";
        const request: CreateMandateParams = {
          owner: ownerId,
          recipient: ownerId,
          planner: plannerId,
          nonceHex: randomBytes(16).toString("hex"),
          terms: {
            mode,
            target: patient ? "750000000" : "700000000",
            surplus: "7500000",
            expiresAtUnixSeconds: String(BigInt(before.unixTimestamp) + 3600n),
            caps: patient
              ? ["100000000", "0", "0"]
              : ["300000000", "300000000", "300000000"],
            floors: patient
              ? [
                  { num: "9", den: "10" },
                  { num: "0", den: "1" },
                  { num: "0", den: "1" },
                ]
              : [
                  { num: "9", den: "10" },
                  { num: "9", den: "10" },
                  { num: "9", den: "10" },
                ],
          },
        };
        stale = true;
        await api("mandates/build", { params: request }, 503);
        stale = false;
        const wait = structuredClone(request);
        for (const i of SOURCE_INDICES)
          if (wait.terms.caps[i] !== "0")
            wait.terms.floors[i] = { num: "2", den: "1" };
        const waiting = BuildResponseSchema.parse(
          await api("mandates/build", { params: wait }),
        );
        assert.equal(routeState(waiting.plan.result), "waiting");
        assert.equal(waiting.plan.result.searchTruncated, false);
        const plan = PlanResponseSchema.parse(
          await api("plans", { terms: request.terms }),
        );
        assert.equal(plan.result.feasibility, "feasible");
        const build = BuildResponseSchema.parse(
          await api("mandates/build", { params: request }),
        );
        const order = await verifyCreate(rpc, config, request, build);
        const initial = signCount;
        await authorize(order);
        assert.equal(signCount - initial, 1);
        console.log(
          "LOCAL verified",
          mode,
          "owner setup",
          order.unsigned.length,
          "bytes.",
        );
        if (!patient) assert.equal(order.unsigned.length, 901);
        // No browser request, callback, or external wake is required for execution.
        loop.start();
        const closed = Date.now();
        await waitFor(
          () => db.attempts(build.mandate)[0]?.progress.stage === "finalized",
          95000,
          mode + " unattended execution",
        );
        const unattendedMs = Date.now() - closed;
        const status = MandateStatusSchema.parse(
          await api("mandates/" + build.mandate),
        );
        const attempts = AttemptsResponseSchema.parse(
          await api("mandates/" + build.mandate + "/attempts"),
        );
        assert.equal(attempts.attempts.length, 1);
        const result = attempts.attempts[0];
        assert(result.receipt);
        assert.equal(result.progress.stage, "finalized");
        const after = PortfolioSchema.parse(await api("portfolio"));
        const raised = BigInt(after.settlement) - BigInt(before.settlement);
        assert.equal(raised.toString(), result.receipt.raisedAfter);
        assert.equal(raised.toString(), status.mandate.accounting.raised);
        assert.equal(status.mandate.accounting.sequence, "1");
        assert.equal(
          status.mandate.accounting.lifecycle,
          patient ? "active" : "completed",
        );
        assert.equal(result.receipt.kind, patient ? "partial" : "complete");
        assert.equal(result.receipt.legs.length, patient ? 1 : 3);
        assert.equal(signCount - initial, 1);
        await loop.stop();
        stale = true;
        if (patient)
          await authorize(
            await prepareReturn(rpc, config, ownerId, build.mandate),
          );
        for (const i of SOURCE_INDICES)
          if (request.terms.caps[i] !== "0")
            await authorize(
              await prepareReturn(rpc, config, ownerId, build.mandate, i),
            );
        const recovered = await readPosition(
          rpc,
          config,
          ownerId,
          build.mandate,
        );
        assert.deepEqual(recovered.vaults, [null, null, null]);
        stale = false;
        flows.push({
          mode,
          staleDataBlocked: true,
          waitingReview: waiting.plan.result.feasibility,
          setup: {
            bytes: order.unsigned.length,
            format: "v0",
            lookupTables: 0,
            requiredSignatures: 1,
            authorizationCalls: 1,
          },
          unattendedMs,
          settlementBefore: before.settlement,
          settlementAfter: after.settlement,
          receipt: result.receipt,
          stage: result.progress.stage,
          recoveredVaults: recovered.vaults,
        });
        console.log(
          "LOCAL",
          mode,
          "finalized and recovered",
          raised.toString(),
          "new cash minor units.",
        );
      }
      assert.equal(db.usage("grant").count, 1n);
      assert.equal(db.usage("attempt").count, 2n);
      assert.equal(db.pending().length, 0);
      const evidence = {
        scope:
          "Loopback validator with real SBF and token effects. Injected test identity, synthetic references, local fileless signer and in-memory IndexedDB. No Privy wallet prompt or live launch.",
        checkedAt: new Date().toISOString(),
        genesis: h.genesis,
        programHash: h.programHash,
        cpmmHash: h.cpmmHash,
        starter: {
          progress: grant.progress,
          received: received.balances,
          settlement: received.settlement,
        },
        flows,
        ownerTransactions: ownerRows,
      };
      if (process.argv.includes("--record"))
        await Bun.write(
          "artifacts/service-local.json",
          JSON.stringify(evidence, null, 2) + "\n",
        );
      return evidence;
    } finally {
      await server.stop(true);
      await loop.stop();
      db.close();
    }
  });
}
if (import.meta.main) await serviceLoopback();
