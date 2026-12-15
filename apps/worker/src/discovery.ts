import {
  registryRoles,
  SYSTEM_PROGRAM,
  ATA_PROGRAM,
  CPMM_AUTHORITY,
  U64Schema,
  type AccountRead,
  type DevnetConfig,
  type ReadOptions,
  type LaunchBudget,
} from "@foliocash/contracts";
import {
  checkAccountRead,
  deriveAta,
  verifyMandateAccount,
} from "@foliocash/sdk";
import { MAX_SNAPSHOT_AGE_MS } from "@foliocash/planner";
import { CLOCK, clock, scanMandates, type Chain } from "./chain";

export const PLANS_PER_PASS = 6;
export const FULL_SCAN_MS = 240000;
export const DISCONNECTED_SCAN_MS = 60000;
type PassReader = Pick<
  Chain,
  "getAccount" | "getMultipleAccounts" | "assertDevnet"
>;
const live = (m: ReturnType<typeof verifyMandateAccount>, now: bigint) =>
  m.accounting.lifecycle === "active" &&
  BigInt(m.terms.expiresAtUnixSeconds) > now;

// Only addresses survive between passes. One confirmed request refreshes the
// clock, active accounts, allocation wallets and the next six sets of vaults.
// Reconciliation, simulation, authorization and submission use the original RPC.
export class PlannerDiscovery {
  #known?: string[];
  #fullAt = 0;
  #connected?: boolean;
  #slot?: string;
  #revision = 0;
  #marketRevision = 0;
  #hint?: { slot: bigint; expiresAt: number };
  constructor(private readonly now = Date.now) {}
  remainingMs(connected = true) {
    const interval = connected ? FULL_SCAN_MS : DISCONNECTED_SCAN_MS;
    if (!this.#known) return interval;
    const elapsed = this.now() - this.#fullAt;
    return elapsed < 0 ? 0 : Math.max(0, interval - elapsed);
  }
  marketChanged() {
    this.#marketRevision++;
  }
  private checkedClock(account: AccountRead | null, slot: string) {
    const value = BigInt(clock(account, slot));
    const skew = value - BigInt(Math.floor(this.now() / 1000));
    if (skew < -15n || skew > 15n) throw Error("Planner clock drift");
    return value;
  }

  invalidate(slot?: string) {
    // The socket is only a hint. A lagging HTTP provider must re-scan, but
    // an arbitrary future hint cannot pin the minimum HTTP slot indefinitely.
    if (slot !== undefined && U64Schema.safeParse(slot).success) {
      const now = this.now(),
        n = BigInt(slot);
      if (!this.#hint || this.#hint.expiresAt <= now || n > this.#hint.slot)
        this.#hint = { slot: n, expiresAt: now + 30000 };
    }
    this.#known = undefined;
    this.#revision++;
  }

  async read(
    rpc: Chain,
    config: DevnetConfig,
    budget: Pick<LaunchBudget, "grantTreasury" | "relayer">,
    connected: boolean,
    cursor: number,
    identity: Promise<void>,
  ) {
    const revision = this.#revision;
    const marketRevision = this.#marketRevision;
    const { registry: r, planner } = config;
    const now = this.now();
    const known = this.#known;
    const full =
      !known ||
      connected !== this.#connected ||
      now < this.#fullAt ||
      now - this.#fullAt >= (connected ? FULL_SCAN_MS : DISCONNECTED_SCAN_MS);
    await identity;
    try {
      const scanned = full
        ? await scanMandates(rpc, r, "planner", planner, this.#slot)
        : undefined;
      const keys = scanned
        ? scanned.mandates
            .filter((m) => m.accounting.lifecycle === "active")
            .map((m) => m.address)
        : known!;
      const minContextSlot = scanned?.contextSlot ?? this.#slot;
      const retryDiscovery = !!(
        scanned &&
        this.#hint &&
        this.#hint.expiresAt > now &&
        BigInt(scanned.contextSlot) < this.#hint.slot
      );
      if (scanned && !retryDiscovery && revision === this.#revision)
        this.#hint = undefined;
      // Large cohorts retain ordinary discovery and independent reads. Never
      // use a partial account page or let a busy planner hide later mandates.
      if (keys.length > 50) {
        if (!scanned) throw Error("Incomplete discovery");
        const current = await rpc.getAccount(CLOCK, {
          commitment: "confirmed",
          minContextSlot,
        });
        if (
          !current ||
          BigInt(current.contextSlot) < BigInt(scanned.contextSlot)
        )
          throw Error("Missing or stale clock");
        const t = this.checkedClock(current, current.contextSlot);
        this.#slot = current.contextSlot;
        this.invalidate();
        return {
          mandates: scanned.mandates.filter((m) => live(m, t)),
          contextSlot: this.#slot,
          full: true,
          retryDiscovery,
          reader: undefined,
          forPlan: () => undefined,
        };
      }
      const candidates = new Set<string>();
      for (let i = 0; i < Math.min(PLANS_PER_PASS, keys.length); i++)
        candidates.add(keys[(cursor + i) % keys.length]);
      const addresses = [
        ...new Set([
          CLOCK,
          ...keys,
          budget.grantTreasury,
          budget.relayer,
          ...[...r.sources.map((s) => s.mint), r.settlementMint].map((mint) =>
            deriveAta(budget.grantTreasury, mint),
          ),
          ...(keys.length
            ? [
                r.programAddress,
                r.address,
                ...registryRoles(r).filter(
                  (key) =>
                    key !== SYSTEM_PROGRAM &&
                    key !== ATA_PROGRAM &&
                    key !== CPMM_AUTHORITY,
                ),
                ...[...candidates].flatMap((key) =>
                  r.sources.map((s) => deriveAta(key, s.mint)),
                ),
              ]
            : []),
        ]),
      ];
      const readStartedAt = this.now();
      const { accounts, contextSlot } = await rpc.getMultipleAccounts(
        addresses,
        { commitment: "confirmed", minContextSlot },
      );
      if (
        accounts.length !== addresses.length ||
        !U64Schema.safeParse(contextSlot).success ||
        (minContextSlot !== undefined &&
          BigInt(contextSlot) < BigInt(minContextSlot))
      )
        throw Error("Incomplete or stale planner read");
      const map = new Map<string, AccountRead | null>();
      addresses.forEach((key, i) => {
        const account = accounts[i];
        if (account !== null) {
          checkAccountRead(account, key);
          if (account.contextSlot !== contextSlot)
            throw Error("Mixed planner slots");
        }
        map.set(key, account);
      });
      const t = this.checkedClock(map.get(CLOCK) ?? null, contextSlot);
      const mandates = keys
        .map((key) => {
          const a = map.get(key);
          if (!a) throw Error("Missing planner account");
          const m = verifyMandateAccount(a, key, r);
          if (m.planner !== planner) throw Error("Wrong planner");
          return m;
        })
        .filter((m) => live(m, t));
      this.#slot = contextSlot;
      // A notification can race either network request. Do not overwrite it.
      if (revision === this.#revision && !retryDiscovery) {
        this.#known = mandates.map((m) => m.address);
        if (full) this.#fullAt = now;
        this.#connected = connected;
      }
      const fresh = () => {
        const age = this.now() - readStartedAt;
        return age >= 0 && age <= MAX_SNAPSHOT_AGE_MS;
      };
      function get(key: string, options?: ReadOptions) {
        if (
          !fresh() ||
          options?.commitment !== "confirmed" ||
          (options.minContextSlot !== undefined &&
            BigInt(options.minContextSlot) > BigInt(contextSlot)) ||
          !map.has(key)
        )
          throw Error("Account outside confirmed planner pass");
        return map.get(key)!;
      }
      const reader: PassReader = {
        assertDevnet: () => identity,
        getAccount: async (key, options) => get(key, options),
        getMultipleAccounts: async (keys, options) => ({
          contextSlot,
          readStartedAt,
          accounts: keys.map((k) => get(k, options)),
        }),
      };
      return {
        mandates,
        contextSlot,
        full,
        retryDiscovery,
        reader,
        forPlan: (key: string) => {
          if (retryDiscovery || marketRevision !== this.#marketRevision)
            return undefined;
          return candidates.has(key) && revision === this.#revision && fresh()
            ? reader
            : undefined;
        },
      };
    } catch (e) {
      this.invalidate();
      throw e;
    }
  }
}
