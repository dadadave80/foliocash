import { parseRpcJson } from "@foliocash/sdk";
import { U64Schema, type DevnetConfig } from "@foliocash/contracts";
type Socket = Pick<
  WebSocket,
  "close" | "onopen" | "onmessage" | "onerror" | "onclose" | "send"
>;
type Schedule = (f: () => void, delay: number) => () => void;
const schedule: Schedule = (f, d) => {
  const t = setTimeout(f, d);
  return () => clearTimeout(t);
};
/** Notifications are hints only. Authentication, balances and signing always use HTTP reads. */
export class Subscriptions {
  #socket?: Socket;
  #timer?: () => void;
  #failures = 0;
  #closed = true;
  #markets = false;
  connected = false;
  constructor(
    private url: string,
    private config: DevnetConfig,
    private wake: (
      reason: "program" | "market" | "disconnect",
      slot?: string,
    ) => void,
    private create: (s: string) => Socket = (s) => new WebSocket(s),
    private later: Schedule = schedule,
  ) {
    const u = new URL(url);
    if (u.protocol !== "wss:" || u.username || u.password || u.hash)
      throw Error(
        "Use a secure devnet WebSocket URL (WSS) without userinfo or fragments",
      );
  }
  setMarkets(active: boolean) {
    if (this.#markets === active) return;
    this.#markets = active;
    if (!this.#closed) {
      this.stop();
      this.start();
    }
  }
  start() {
    if (!this.#closed) return;
    this.#closed = false;
    this.connect();
  }
  stop() {
    this.#closed = true;
    this.connected = false;
    this.#timer?.();
    this.#timer = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.close();
  }
  private retry() {
    if (this.#closed) return;
    this.connected = false;
    this.#timer?.();
    const delay =
      Math.min(60_000, 1000 * 2 ** Math.min(this.#failures++, 6)) +
      Math.floor(Math.random() * 500);
    this.#timer = this.later(() => this.connect(), delay);
  }
  private connect() {
    if (this.#closed) return;
    let socket: Socket;
    try {
      socket = this.create(this.url);
    } catch {
      return this.retry();
    }
    this.#socket = socket;
    const current = () => !this.#closed && this.#socket === socket;
    const reset = () => {
      if (!current()) return;
      if (this.connected) this.wake("disconnect");
      this.#socket = undefined;
      socket.close();
      this.retry();
    };
    socket.onerror = socket.onclose = reset;
    this.#timer = this.later(reset, 12000);
    const pending = new Map<string, string>(),
      active = new Map<string, string>();
    const send = (method: string, params: unknown[]) => {
      const id = String(pending.size + 1);
      pending.set(id, method);
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    };
    const subscribe = () => {
      if (!current()) return;
      const { registry: r, planner } = this.config;
      const options = { commitment: "confirmed", encoding: "base64" };
      send("programSubscribe", [
        r.programAddress,
        {
          ...options,
          filters: [
            { dataSize: 388 },
            { memcmp: { offset: 90, bytes: planner } },
          ],
        },
      ]);
      if (this.#markets) {
        for (const key of new Set(
          r.sources.flatMap((s) => [
            s.pool,
            s.sourceVault,
            s.settlementVault,
            s.ammConfig,
          ]),
        ))
          send("accountSubscribe", [key, options]);
      }
    };
    socket.onopen = () => {
      try {
        subscribe();
      } catch {
        reset();
      }
    };
    // The program ID may be acknowledged before the remaining pool IDs.
    // Do not lose that socket's newest hint during the handshake.
    let pendingSlot: string | undefined;
    socket.onmessage = (event) => {
      if (!current()) return;
      try {
        if (typeof event.data !== "string" || event.data.length > 65536)
          throw Error();
        const msg = parseRpcJson(event.data) as {
          jsonrpc?: string;
          id?: string;
          result?: string;
          method?: string;
          params?: {
            subscription?: string;
            result?: { context?: { slot?: unknown } };
          };
          error?: unknown;
        };
        if (msg.jsonrpc !== "2.0" || msg.error !== undefined) throw Error();
        if (msg.id !== undefined) {
          if (
            !pending.has(msg.id) ||
            !msg.result ||
            !U64Schema.safeParse(msg.result).success ||
            active.has(msg.result)
          )
            throw Error();
          active.set(
            msg.result,
            pending.get(msg.id)!.replace("Subscribe", "Notification"),
          );
          pending.delete(msg.id);
          if (!pending.size) {
            this.#timer?.();
            this.#timer = undefined;
            this.connected = true;
            this.#failures = 0;
            this.wake("program", pendingSlot);
          }
        } else if (
          msg.params?.subscription &&
          msg.method &&
          active.get(msg.params.subscription) === msg.method
        ) {
          const program = msg.method === "programNotification";
          const slot = U64Schema.safeParse(
            msg.params.result?.context?.slot,
          ).data;
          if (this.connected) this.wake(program ? "program" : "market", slot);
          else if (
            program &&
            slot !== undefined &&
            (pendingSlot === undefined || BigInt(slot) > BigInt(pendingSlot))
          )
            pendingSlot = slot;
        }
      } catch {
        reset();
      }
    };
  }
}
