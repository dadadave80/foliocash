import { isDeepStrictEqual } from "node:util";
import type {
  CreateMandateParams,
  LaunchBudget,
  MandateView,
} from "@foliocash/contracts";
import { ServiceError, type Principal } from "@foliocash/service-auth";
import { Jobs } from "../../apps/worker/src/jobs";
import { Markets } from "../../apps/worker/src/market";
import { reconcile } from "../../apps/worker/src/reconcile";
import { maxAttempts } from "./profile";

export const closeWindowMs = 30_000;
export const durationMs = 3_600_000;
const selection = "wallet-demo:selected";
type Selection = { address: string; firstObserved: number };
type Preview = {
  principal: Principal;
  params: CreateMandateParams;
  salesScope?: string;
};

function paused(message: string): never {
  throw new ServiceError(409, "DEMO_PAUSED", message);
}

/** Scope the shared devnet planner to one local, wallet-authorized mandate.
 * Discovery can include unrelated mandates using the same public planner. */
export class DemoJobs extends Jobs {
  constructor(
    file: string,
    budget: LaunchBudget,
    mode: "initialize" | "resume",
    private readonly excluded: readonly string[],
    readonly until: number,
    readonly salesScope?: string,
    readonly repeat = false,
  ) {
    super(file, budget, mode);
  }
  private get selectionKey() {
    return this.repeat ? "wallet-demo:repeat-selected" : selection;
  }
  private activeWindow(now: number) {
    if (now >= this.until) return false;
    const repeat = this.read<{ scope: string; until: number; start: number }>(
      "wallet-demo:repeat-once",
    );
    if (this.repeat)
      return !!(
        this.salesScope &&
        repeat?.scope === this.salesScope &&
        repeat.until === this.until &&
        repeat.start <= now
      );
    if (repeat !== undefined) return false;
    const saved = this.read<{ scope: string; until: number; start: number }>(
      "wallet-demo:sales-only",
    );
    return this.salesScope === undefined
      ? saved === undefined
      : saved?.scope === this.salesScope &&
          saved.until === this.until &&
          saved.start <= now;
  }
  private allowWallet(owner: string) {
    if (!this.activeWindow(Date.now()))
      paused("This demo session ended. Recovery is still available.");
    if (this.excluded.includes(owner))
      paused("Choose a personal devnet wallet outside the service accounts.");
  }
  override reserveGrant(...args: Parameters<Jobs["reserveGrant"]>) {
    if (this.repeat || this.salesScope !== undefined)
      paused("This session uses your existing starter assets.");
    this.allowWallet(args[0].owner);
    return super.reserveGrant(...args);
  }
  override signGrant(id: string, owner: string, sign: () => Uint8Array) {
    if (this.repeat || this.salesScope !== undefined)
      paused("Starter transfers are off.");
    this.allowWallet(owner);
    this.closeStrandedClaim();
    // Commit a one-use reservation before handing control to the signer.
    // If the process stops inside sign(), do not mint a replacement signature.
    this.db
      .transaction(() => {
        this.assertWritable();
        const job = this.get(id);
        if (
          job.kind !== "grant" ||
          job.owner !== owner ||
          job.progress.stage !== "created"
        )
          paused("No pending starter claim for this wallet.");
        if (this.read("wallet-demo:grant") !== undefined)
          paused("Starter claim already attempted.");
        this.checkpoint("wallet-demo:grant", id);
      })
      .immediate();
    return super.signGrant(id, owner, () => {
      this.allowWallet(owner);
      return sign();
    });
  }
  // A claim still in 'created' with a consumed signing reservation was
  // interrupted before preparation. No signed job has ever been submitted.
  closeStrandedClaim() {
    const id = this.read<string>("wallet-demo:grant");
    if (id && this.get(id).progress.stage === "created")
      this.fail(id, "UNSIGNED_PAUSED");
  }
  override renewUnsentGrant(...args: Parameters<Jobs["renewUnsentGrant"]>) {
    return this.db
      .transaction(() => {
        const expired = super.renewUnsentGrant(...args);
        return this.fail(expired.id, "UNSIGNED_PAUSED");
      })
      .immediate();
  }
  override grant(id: string) {
    const grant = super.grant(id);
    const p = grant.progress;
    if (p.stage === "failed" && p.error.code === "UNSIGNED_PAUSED")
      p.error.message =
        "The starter transfer stopped before broadcast. The demo requires review before another claim.";
    return grant;
  }
  override submitted(...args: Parameters<Jobs["submitted"]>) {
    this.checkDispatch();
    if (
      (this.repeat || this.salesScope !== undefined) &&
      this.get(args[0]).kind !== "attempt"
    )
      paused("Starter transfers are off.");
    return super.submitted(...args);
  }
  checkDispatch() {
    this.assertWritable();
    if (!this.activeWindow(Date.now())) paused("This demo session ended.");
  }
  private claimed(p: Principal) {
    const grant = this.grantFor(p);
    return (
      grant &&
      grant.idempotencyKey === this.read("wallet-demo:grant") &&
      (grant.progress.stage === "confirmed" ||
        grant.progress.stage === "finalized")
    );
  }
  allowBuild(p: Principal, request: CreateMandateParams) {
    this.allowWallet(p.owner);
    this.allowWallet(request.recipient);
    if (Date.now() + closeWindowMs >= this.until)
      paused("The demo is ending. There is no time for another sale check.");
    if (p.owner !== request.owner || !this.claimed(p))
      paused(
        "Claim the starter assets with this wallet and wait for confirmation.",
      );
    if (this.read(this.selectionKey) !== undefined)
      paused(
        "This demo already has a funded mandate. Open the portfolio to see it.",
      );
  }
  rememberBuild(
    principal: Principal,
    address: string,
    params: CreateMandateParams,
  ) {
    this.allowBuild(principal, params);
    const name = "wallet-demo:preview:" + address;
    const preview: Preview = {
      principal,
      params,
      ...(this.salesScope === undefined ? {} : { salesScope: this.salesScope }),
    };
    const prior = this.read<Preview>(name);
    if (prior && !isDeepStrictEqual(prior, preview))
      paused("Refresh your review to get a new mandate address.");
    this.checkpoint(name, preview);
  }
  private matches(m: MandateView) {
    const preview = this.read<Preview>("wallet-demo:preview:" + m.address);
    const { owner, planner, recipient, nonceHex, terms } = m;
    return !!(
      preview &&
      preview.salesScope === this.salesScope &&
      this.claimed(preview.principal) &&
      preview.principal.owner === owner &&
      !this.excluded.includes(owner) &&
      !this.excluded.includes(recipient) &&
      planner === this.budget.planner &&
      m.registryHash === this.budget.registryHash &&
      m.accounting.lifecycle === "active" &&
      isDeepStrictEqual(preview.params, {
        owner,
        planner,
        recipient,
        nonceHex,
        terms,
      })
    );
  }
  /** Called only after the normal planner has verified the funded account.
   * An abandoned wallet prompt never selects a mandate. */
  observe(m: MandateView, now = Date.now()) {
    if (!this.activeWindow(now) || !this.matches(m)) return false;
    if (this.read(this.selectionKey) === undefined) {
      this.db
        .transaction(() => {
          if (
            this.read(this.selectionKey) !== undefined ||
            m.accounting.sequence !== "0"
          )
            return;
          this.checkpoint(this.selectionKey, {
            address: m.address,
            firstObserved: now,
          });
          this.checkpoint("activity:" + m.address, {
            at: now,
            message:
              "Funded. You can close the browser. The first automatic sale check starts in 30 seconds.",
          });
        })
        .immediate();
    }
    return this.ready(m, now);
  }
  private ready(m: MandateView, now: number) {
    const chosen = this.read<Selection>(this.selectionKey);
    return (
      !!chosen &&
      chosen.address === m.address &&
      this.activeWindow(now) &&
      now >= chosen.firstObserved + closeWindowMs &&
      this.matches(m)
    );
  }
  unusedAttemptBudget() {
    const used = this.usage("attempt");
    return (
      used.count === 0n &&
      used.signedOrReserved === 0n &&
      super.canReserveAttempt(10000n, "30000")
    );
  }
  repeatBudgetReady() {
    const used = this.usage("attempt");
    return (
      this.repeat &&
      used.count === 1n &&
      used.signed === 1n &&
      used.signedOrReserved === 1n &&
      used.total === 10000n &&
      used.outstanding === 0n &&
      super.canReserveAttempt(10000n, "20000")
    );
  }
  override canReserveAttempt(fee: bigint, available: string) {
    return (
      this.activeWindow(Date.now()) &&
      this.usage("attempt").signedOrReserved < maxAttempts &&
      super.canReserveAttempt(fee, available)
    );
  }
  override reserveAttempt(...args: Parameters<Jobs["reserveAttempt"]>) {
    if (!this.ready(args[0].mandate, Date.now()))
      paused("Outside this wallet demo.");
    return super.reserveAttempt(...args);
  }
  override async signAttempt(
    id: string,
    message: Uint8Array,
    checkFresh: () => void,
    sign: () => void,
  ) {
    await super.signAttempt(
      id,
      message,
      () => {
        const m = this.get(id).intent?.mandate;
        if (
          !m ||
          !this.ready(m, Date.now()) ||
          this.usage("attempt").signedOrReserved > maxAttempts
        )
          paused("Outside this wallet demo.");
        checkFresh();
      },
      sign,
    );
  }
}

export class DemoMarkets extends Markets {
  declare readonly jobs: DemoJobs;
  // A sale submitted just before the end can still settle after it. Recheck
  // only that owner's pending receipts on a visit, without a background loop.
  async refreshReceipts(owner: string) {
    if (Date.now() < this.jobs.until) return;
    for (const job of this.jobs.pending()) {
      if (job.owner !== owner || !job.bytes) continue;
      try {
        await reconcile(
          this.jobs,
          this.rpc,
          this.config.registry,
          job.id,
          false,
        );
      } catch {
        // An unknown signature is not a receipt. Keep its recorded state
        // available during a provider outage and retry on the next visit.
      }
    }
  }
  override async status(p: Principal, address: string) {
    await this.refreshReceipts(p.owner);
    return super.status(p, address);
  }
  override async portfolio(p: Principal) {
    await this.refreshReceipts(p.owner);
    return super.portfolio(p);
  }
  override async build(p: Principal, request: CreateMandateParams) {
    this.jobs.allowBuild(p, request);
    const result = await super.build(p, request);
    this.jobs.rememberBuild(p, result.mandate, result.params);
    return result;
  }
}
