import { digest } from "@foliocash/planner";
import type { MandateView } from "@foliocash/contracts";
import { ServiceError } from "@foliocash/service-auth";
import {
  PlannerDiscovery,
  PLANS_PER_PASS,
  DISCONNECTED_SCAN_MS,
  FULL_SCAN_MS,
} from "./discovery";
import { Markets } from "./market";
import { prepareGrant } from "./grants";
import { prepareAttempt, type Signers } from "./relayer";
import { reconcile } from "./reconcile";
import { Subscriptions } from "./subscription";

type Maintenance = () => Promise<void>;
const jitter = () => Math.floor(Math.random() * 750);

export function nextPassDelay(
  opts: {
    retry: number;
    wake: boolean;
    active: boolean;
    connected: boolean;
    paused: boolean;
    remainingMs: number;
  },
  jitterMs = jitter(),
) {
  if (opts.retry) return Math.min(180_000, 5000 * 2 ** opts.retry) + jitterMs;
  // While maintenance is paused there is no new discovery to advance this
  // deadline. Reconcile pending outcomes and retry maintenance normally.
  if (opts.paused) return (opts.active ? 15000 : 60000) + jitterMs;
  const delay =
    (opts.wake
      ? 2000
      : opts.active
        ? 15000
        : opts.connected
          ? FULL_SCAN_MS
          : DISCONNECTED_SCAN_MS) + jitterMs;
  return Math.min(delay, Math.max(250, opts.remainingMs));
}

export class PlannerLoop {
  #timer?: ReturnType<typeof setTimeout>;
  #heartbeat?: ReturnType<typeof setInterval>;
  #subscriptions?: Subscriptions;
  #running?: Promise<void>;
  #stopped = true;
  #next = 0;
  #wake = false;
  #lastActive = 0;
  #lastMaintenance = 0;
  #retryMaintenance = 0;
  #lastPass = 0;
  #retry = 0;
  #cursor = 0;
  #closed = false;
  #prior = new Map<string, string>();
  #discovery = new PlannerDiscovery();
  constructor(
    readonly markets: Markets,
    private keys: Signers,
    url?: string,
    private maintain?: Maintenance,
    private readonly eligible?: (mandate: MandateView) => boolean,
  ) {
    if (url)
      this.#subscriptions = new Subscriptions(
        url,
        markets.config,
        (reason, slot) => this.wake(reason, slot),
      );
  }
  get connected() {
    return this.#subscriptions?.connected ?? false;
  }
  start() {
    if (!this.#stopped || this.#closed) return;
    this.#stopped = false;
    // Local liveness and market freshness have separate clocks. No RPC traffic
    // is generated for an idle heartbeat.
    this.#heartbeat = setInterval(() => {
      this.markets.health.heartbeatAt = Date.now();
    }, 10000);
    this.#subscriptions?.start();
    this.schedule(0);
  }
  touch() {
    const idle = Date.now() - this.#lastActive > 60_000;
    this.#lastActive = Date.now();
    if (idle) this.wake();
  }
  wake(reason: "program" | "market" | "disconnect" = "program", slot?: string) {
    if (reason === "disconnect") {
      this.#discovery.invalidate();
      if (!this.#retry) this.schedule(60000);
      return;
    }
    if (reason === "program") this.#discovery.invalidate(slot);
    else this.#discovery.marketChanged();
    if (this.#stopped || (this.#retry && this.#timer)) return;
    if (this.#running) {
      this.#wake = true;
      return;
    }
    this.schedule(Math.max(250, this.#lastPass + 2_000 - Date.now()));
  }
  async stop() {
    this.#closed = true;
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#subscriptions?.stop();
    await this.#running;
  }
  private schedule(ms: number) {
    if (this.#stopped) return;
    if (this.#timer && this.#next <= Date.now() + ms) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#next = Date.now() + ms;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.runOnce();
    }, ms);
  }
  runOnce(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#running) return this.#running;
    this.#running = this.pass()
      .catch(() => {
        this.mark("scheduler", "PASS_INTERRUPTED");
        this.#retry = Math.min(this.#retry + 1, 5);
      })
      .finally(() => {
        this.#running = undefined;
        this.#lastPass = Date.now();
        const active = this.#lastPass - this.#lastActive < 60000;
        this.schedule(
          nextPassDelay({
            retry: this.#retry,
            wake: this.#wake,
            active,
            connected: this.connected,
            paused: !!this.markets.health.operationalPause,
            remainingMs: this.#discovery.remainingMs(this.connected),
          }),
        );
        this.#wake = false;
      });
    return this.#running;
  }
  private mark(category: string, message: string) {
    try {
      this.markets.jobs.note(category, message);
    } catch {
      this.markets.health.operationalPause =
        "The journal is unavailable. New authorizations are paused.";
    }
  }
  private async pass() {
    const m = this.markets,
      { jobs, rpc, config, health } = m;
    const now = Date.now();
    health.heartbeatAt = now;
    if (
      now - this.#lastMaintenance >= 3_600_000 &&
      now >= this.#retryMaintenance
    ) {
      try {
        jobs.prune(now);
        await this.maintain?.();
        health.operationalPause = null;
        this.#lastMaintenance = now;
      } catch {
        this.#retryMaintenance = now + 60000;
        this.mark("maintenance", "BACKUP_OR_STORAGE_FAILED");
        health.operationalPause =
          "Storage or backup checks failed. Execution is paused.";
      }
    }
    const identity = health.circuits.run("identity", () => rpc.assertDevnet());
    await identity;
    // Reconciliation takes priority over new work, including after restart
    // and when an unrelated data service is unavailable.
    const unfinished = jobs.pending(8);
    const reconcileStarted = Date.now();
    if (unfinished.length) this.#lastActive = now;
    for (const j of unfinished) {
      if (this.#closed) return;
      if (Date.now() - reconcileStarted > 5000) break;
      try {
        if (j.progress.stage === "created") {
          if (j.kind === "attempt") {
            jobs.fail(j.id, "UNSIGNED_STALE");
            continue;
          }
          if (health.operationalPause) continue;
          await prepareGrant(
            jobs,
            rpc,
            config.registry,
            this.keys.treasury,
            j.id,
          );
        }
        const latest = await reconcile(
          jobs,
          rpc,
          config.registry,
          j.id,
          !health.operationalPause,
        );
        if (latest.intent) {
          const p = latest.progress,
            done = p.stage === "confirmed" || p.stage === "finalized";
          const message = done
            ? "A verified execution receipt is available."
            : p.stage === "failed"
              ? "The execution failed. No new proceeds were credited."
              : p.stage === "unknown"
                ? "A signed attempt is awaiting reconciliation."
                : "Checking the signed attempt on devnet.";
          const key = latest.intent.mandate.address;
          jobs.checkpoint("activity:" + key, { at: Date.now(), message });
          if (p.stage === "failed") this.#prior.delete(key);
        }
      } catch {
        this.mark("reconciliation", "OUTCOME_PENDING");
      } finally {
        jobs.rotate(j.id);
      }
    }
    if (this.#closed || health.operationalPause) return;
    const balanceRevision = m.balanceRevision;
    const pass = await health.circuits.run("discovery", () =>
      this.#discovery.read(
        rpc,
        config,
        jobs.budget,
        this.connected,
        this.#cursor,
        identity,
      ),
    );
    if (pass.retryDiscovery) this.#wake = true;
    const discovery = pass.mandates;
    health.observedChain();
    const active = new Set(discovery.map((a) => a.address));
    this.#subscriptions?.setMarkets(active.size > 0);
    for (const address of this.#prior.keys())
      if (!active.has(address)) this.#prior.delete(address);
    if (active.size) this.#lastActive = now;
    health.idle = !active.size && now - this.#lastActive >= 60000;
    if (
      active.size ||
      now - this.#lastActive < 60_000 ||
      !health.lastReferenceAt
    ) {
      const [, current] = await Promise.all([
        m.references(),
        m.balances(pass.reader, balanceRevision, pass.contextSlot),
      ]);
      // A newer direct read can satisfy readiness. Never publish the older
      // pass or skip planning indefinitely under active portfolio polling.
      if (!current && !m.hasCurrentDirectBalance) {
        this.#retry = 0;
        this.#wake = true;
        return;
      }
    }
    this.#retry = 0;
    jobs.checkpoint("discovery", {
      at: Date.now(),
      active: active.size,
      connected: this.connected,
    });
    if (!health.read().ready || !active.size) return;
    const start = this.#cursor % discovery.length;
    const planningStarted = Date.now();
    let refresh = false;
    for (let n = 0; n < Math.min(PLANS_PER_PASS, discovery.length); n++) {
      if (
        this.#closed ||
        Date.now() - planningStarted > 7000 ||
        !health.read().ready
      )
        break;
      const i = (start + n) % discovery.length;
      this.#cursor = i + 1;
      const a = discovery[i],
        key = a.address;
      if (jobs.busy(key) || (this.eligible && !this.eligible(a))) continue;
      try {
        const market = await m.snapshot(
          { mandateAddress: key, minContextSlot: pass.contextSlot },
          () => (refresh ? undefined : pass.forPlan(key)),
        );
        if (
          !market.mandate ||
          market.mandate.planner !== config.planner ||
          market.mandate.accounting.lifecycle !== "active" ||
          (this.eligible && !this.eligible(market.mandate))
        )
          continue;
        const fingerprint = digest([
          market.mandate,
          market.balances,
          market.pools,
          market.references.map((o) => o.id),
        ]);
        if (this.#prior.get(key) === fingerprint) continue;
        const j = await prepareAttempt(jobs, rpc, market, this.keys);
        this.#prior.set(key, fingerprint);
        if (!j) continue;
        // An earlier batch could change any pool. Fetch the next market afresh.
        refresh = true;
        jobs.checkpoint("activity:" + key, {
          at: Date.now(),
          message: "Checking the signed attempt on devnet.",
        });
        if (!this.#closed) await reconcile(jobs, rpc, config.registry, j.id);
      } catch (e) {
        refresh = true;
        if (e instanceof ServiceError && e.code === "RELAYER_EXHAUSTED")
          m.pauseRelayer();
        this.mark("attempt", "PLANNING_OR_SIMULATION_PAUSED");
        jobs.checkpoint("activity:" + key, {
          at: Date.now(),
          message:
            "The latest attempt could not be verified. Monitoring continues.",
        });
      }
    }
  }
}
