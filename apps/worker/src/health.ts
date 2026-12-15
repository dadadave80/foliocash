import { HealthSchema, type Health } from "@foliocash/contracts";
import { ServiceError } from "@foliocash/service-auth";
import type { Jobs } from "./jobs";
import type { ReferenceSeries } from "@foliocash/planner";

type Source = "chain" | "reference" | "discovery" | "identity";
export class Circuits {
  #conditions = new Map<Source, { failures: number; retry: number }>();
  public allowed(source: Source, now = Date.now()) {
    return (this.#conditions.get(source)?.retry ?? 0) <= now;
  }
  success(source: Source) {
    this.#conditions.delete(source);
  }
  fail(source: Source, now = Date.now()) {
    const current = this.#conditions.get(source);
    if (current && now < current.retry) return;
    const failures = (current?.failures ?? 0) + 1;
    const wait =
      failures < 3
        ? 0
        : Math.min(180000, 15000 * 2 ** Math.min(failures - 3, 5));
    this.#conditions.set(source, { failures, retry: now + wait });
  }
  async run<T>(source: Source, read: () => Promise<T>) {
    if (!this.allowed(source))
      throw new ServiceError(
        503,
        "PROVIDER_PAUSED",
        source === "reference"
          ? "Reference prices are paused."
          : "Devnet reads are paused.",
        true,
      );
    try {
      const result = await read();
      this.success(source);
      return result;
    } catch (e) {
      this.fail(source);
      throw e;
    }
  }
}

export class WorkerHealth {
  readonly circuits = new Circuits();
  heartbeatAt = Date.now();
  lastChainAt: number | null = null;
  lastReferenceAt: number | null = null;
  expiresAt = 0;
  relayerAvailable: string | null = null;
  grantService: Health["grantService"] = "paused";
  idle = false;
  operationalPause: string | null = null;
  constructor(private jobs: Jobs) {}
  observedChain(now = Date.now()) {
    this.lastChainAt = now;
  }
  observedReferences(refs: ReferenceSeries) {
    this.expiresAt = Math.min(
      ...refs.map((o) => o.providerUpdatedAt * 1000 + 120_000),
    );
    this.lastReferenceAt = Math.min(...refs.map((o) => o.fetchedAt));
  }
  read(now = Date.now()): Health {
    const chain =
      this.circuits.allowed("chain", now) &&
      this.circuits.allowed("identity", now) &&
      this.circuits.allowed("discovery", now) &&
      this.lastChainAt !== null &&
      now - this.lastChainAt <= 60_000;
    const refs =
      this.circuits.allowed("reference", now) &&
      this.lastReferenceAt !== null &&
      this.expiresAt >= now;
    const reason =
      this.operationalPause ??
      (now - this.heartbeatAt > 45_000
        ? "Worker heartbeat is delayed."
        : this.idle && (!chain || !refs)
          ? "The planner is idle. Open your portfolio to refresh markets."
          : !chain
            ? "Waiting for a recent devnet observation."
            : !refs
              ? "Reference prices are missing or stale."
              : this.relayerAvailable === null ||
                  !this.jobs.canReserveAttempt(
                    BigInt(this.jobs.budget.maxAttemptFeeLamports),
                    this.relayerAvailable,
                  )
                ? "The relayer fee or attempt budget is paused or exhausted."
                : null);
    return HealthSchema.parse({
      ready: reason === null,
      reason,
      heartbeatAt: this.heartbeatAt,
      lastChainAt: this.lastChainAt,
      lastReferenceAt: this.lastReferenceAt,
      lastFillAt: this.jobs.read<number>("lastFillAt") ?? null,
      grantService:
        chain && !this.operationalPause ? this.grantService : "paused",
    });
  }
  requireReady() {
    const h = this.read();
    if (!h.ready)
      throw new ServiceError(
        503,
        "AUTHORIZATIONS_PAUSED",
        h.reason ?? "New authorizations are paused.",
        true,
      );
  }
}
export function disabledHealth(reason: string) {
  return HealthSchema.parse({
    ready: false,
    reason,
    heartbeatAt: Date.now(),
    lastChainAt: null,
    lastReferenceAt: null,
    lastFillAt: null,
    grantService: "paused",
  });
}
