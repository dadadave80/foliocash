import { SdkError } from "./errors";

// Helius Free allows 10 RPC/s, including 5 scans/s and 1 RPC send/s.
// https://www.helius.dev/docs/billing/rate-limits
const spacing = { rpc: 110, scan: 210, send: 1_050 };
type Lane = keyof typeof spacing;
type Ticket = { lane: Lane };
const busy = () =>
  new SdkError("RPC_UNAVAILABLE", "Helius devnet request pacing limit reached");

function reserve(next: typeof spacing, lane: Lane, at: number) {
  next.rpc = at + spacing.rpc;
  next[lane] = at + spacing[lane];
}

/** The FIFO stores only request classes, never endpoint URLs, keys or bytes. */
export class HeliusPacer {
  readonly #queue: Ticket[] = [];
  readonly #next = { rpc: 0, scan: 0, send: 0 };

  constructor(
    private readonly now = () => performance.now(),
    private readonly sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
  ) {}

  async run<T>(
    method: string,
    timeoutMs: number,
    start: (remainingMs: number) => Promise<T>,
  ): Promise<T> {
    if (this.#queue.length >= 10) throw busy();
    const lane =
      method === "sendTransaction"
        ? "send"
        : method === "getProgramAccounts"
          ? "scan"
          : "rpc";
    const queued = this.now();
    if (!Number.isFinite(queued)) throw busy();
    const deadline =
      queued + Math.min(timeoutMs, lane === "send" ? 250 : 1_250);
    const ticket = { lane } as const;
    this.#queue.push(ticket);
    try {
      // Recalculate after every wake. A stalled event loop must never release
      // an entire group of overdue requests at once.
      let last = -Infinity;
      for (;;) {
        const now = this.now();
        if (!Number.isFinite(now) || now < queued || now <= last) throw busy();
        const next = { ...this.#next };
        next.rpc = Math.max(now, next.rpc);
        for (const prior of this.#queue) {
          if (prior === ticket) break;
          reserve(next, prior.lane, Math.max(next.rpc, next[prior.lane]));
        }
        const due = Math.max(next.rpc, next[lane]);
        const remaining = Math.floor(timeoutMs - (due - queued));
        if (due >= deadline || remaining < 1) throw busy();
        if (due === now) {
          reserve(this.#next, lane, now);
          // Release the queue as soon as the request starts. Slow responses
          // must not delay unrelated calls or change their timeout budgets.
          return start(remaining);
        }
        last = now;
        await this.sleep(Math.ceil(due - now));
      }
    } finally {
      this.#queue.splice(this.#queue.indexOf(ticket), 1);
    }
  }
}

// All SDK instances in this process share one budget, regardless of API key.
const shared = new HeliusPacer();
export const pacerFor = (hostname: string) =>
  hostname === "devnet.helius-rpc.com" ? shared : undefined;
