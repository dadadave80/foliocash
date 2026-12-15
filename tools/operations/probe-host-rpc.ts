/** Read-only, isolated host check. The caller authenticates the launch bundle. */
import {
  DEVNET_GENESIS_HASH,
  DevnetConfigSchema,
  PositiveU64Schema,
  SignatureSchema,
  U64Schema,
  U64_MAX,
  encodeRegistry,
  verifyRegistryHash,
  type RegistryView,
} from "@foliocash/contracts";
import { base64 } from "@scure/base";
import { parse, stringify } from "lossless-json";
import { z } from "zod";

type Transport = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  open: (url: string) => WebSocket;
  timeoutMs: number;
};
const limit = 65_536;
const uint = z.bigint().min(0n).max(U64_MAX);
const slot = uint.positive();
const context = z.object({ slot });
const finalized = { encoding: "base64", commitment: "finalized" };

// Match the worker's planner scan and subscriptions without importing a
// worker runtime into this isolated pre-handoff image.
function discovery(registry: RegistryView, planner: string) {
  const markets = new Set(
    registry.sources.flatMap((s) => [
      s.pool,
      s.sourceVault,
      s.settlementVault,
      s.ammConfig,
    ]),
  );
  if (markets.size !== 10) throw Error();
  const confirmed = { commitment: "confirmed", encoding: "base64" };
  const filters = [
    { dataSize: 388 },
    { memcmp: { offset: 90, bytes: planner } },
  ];
  const requests = [
    { id: "1", method: "slotSubscribe", params: [] },
    {
      id: "2",
      method: "programSubscribe",
      params: [registry.programAddress, { ...confirmed, filters }],
    },
    ...Array.from(markets, (address, i) => ({
      id: String(i + 3),
      method: "accountSubscribe",
      params: [address, confirmed],
    })),
  ];
  return { confirmed, filters, requests };
}

// Quoted numbers are distinct from numeric tokens. Ignore unrelated floating
// UI fields in transaction metadata without ever treating them as integers.
const otherNumber = Symbol();
function decode(text: string) {
  let keys = 0;
  const result = parse(
    text,
    (_, value) => {
      if (value && typeof value === "object" && !Array.isArray(value))
        keys += Object.keys(value).length;
      return value;
    },
    {
      parseNumber: (n) =>
        U64Schema.safeParse(n).success ? BigInt(n) : otherNumber,
      onDuplicateKey() {
        throw Error();
      },
    },
  );
  // lossless-json skips onDuplicateKey for identical values. Each colon
  // outside a JSON string must still correspond to one retained object key.
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") keys--;
  }
  if (keys !== 0) throw Error();
  return result;
}

async function read(response: Response, id: string) {
  const length = response.headers.get("content-length");
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    (length !== null && (!/^\d{1,5}$/.test(length) || Number(length) > limit))
  )
    throw Error();
  const bytes = new Uint8Array(limit);
  const reader = response.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (size + chunk.value.length > limit) throw Error();
      bytes.set(chunk.value, size);
      size += chunk.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(0, size),
  );
  return z
    .strictObject({
      jsonrpc: z.literal("2.0"),
      id: z.literal(id),
      result: z.unknown(),
    })
    .parse(decode(text)).result;
}

function reader(url: string, send: Transport["fetch"], timeout: number) {
  let requests = 0;
  return async (method: string, params: unknown[]) => {
    const id = String(++requests);
    if (requests > 4) throw Error();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error()), timeout);
    });
    async function request() {
      const response = await send(url, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
        headers: { "content-type": "application/json" },
        body: stringify({ jsonrpc: "2.0", id, method, params }),
      });
      try {
        return await read(response, id);
      } finally {
        void response.body?.cancel().catch(() => {});
      }
    }
    try {
      return await Promise.race([request(), deadline]);
    } finally {
      clearTimeout(timer!);
      controller.abort();
    }
  };
}

const ack = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.string(),
  result: uint,
});
const slotNotification = z.strictObject({
  jsonrpc: z.literal("2.0"),
  method: z.literal("slotNotification"),
  params: z.object({ subscription: uint, result: z.object({ slot }) }),
});
const marketNotification = z.strictObject({
  jsonrpc: z.literal("2.0"),
  method: z.literal("accountNotification"),
  params: z.object({
    subscription: uint,
    result: z.object({ context, value: z.object({}) }),
  }),
});

function subscribe(
  url: string,
  requests: ReturnType<typeof discovery>["requests"],
  scan: bigint,
  open: Transport["open"],
  timeout: number,
) {
  return new Promise<{ wsSlot: string; subscriptions: number }>(
    (resolve, reject) => {
      const socket = open(url);
      const pending = new Map<string, string>();
      const subscriptions = new Map<bigint, string>();
      let opened = false,
        done = false,
        size = 0;
      let recent: bigint | undefined;
      const finish = (value?: bigint) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.onopen =
          socket.onmessage =
          socket.onerror =
          socket.onclose =
            null;
        try {
          socket.close();
        } catch {
          return reject(Error());
        }
        if (value === undefined) reject(Error());
        else
          resolve({ wsSlot: String(value), subscriptions: subscriptions.size });
      };
      const fail = () => finish();
      const timer = setTimeout(fail, timeout);
      socket.onerror = socket.onclose = fail;
      socket.onopen = () => {
        try {
          if (opened || socket.url !== url) return fail();
          opened = true;
          for (const request of requests) {
            if (done) return;
            pending.set(request.id, request.method);
            socket.send(JSON.stringify({ jsonrpc: "2.0", ...request }));
          }
        } catch {
          fail();
        }
      };
      socket.onmessage = ({ data }) => {
        try {
          if (
            !opened ||
            typeof data !== "string" ||
            (size += Buffer.byteLength(data)) > limit
          )
            return fail();
          const message = decode(data);
          const reply = ack.safeParse(message);
          if (reply.success) {
            const { id, result } = reply.data;
            const method = pending.get(id);
            if (!method || subscriptions.has(result)) return fail();
            pending.delete(id);
            subscriptions.set(result, method);
          } else {
            // Markets can change before the last acknowledgment arrives. A
            // program notification, however, invalidates the empty scan.
            const market = marketNotification.safeParse(message);
            if (market.success) {
              if (
                subscriptions.get(market.data.params.subscription) !==
                "accountSubscribe"
              )
                return fail();
              return;
            }
            const { params } = slotNotification.parse(message);
            const observed = params.result.slot;
            if (
              subscriptions.get(params.subscription) !== "slotSubscribe" ||
              observed < scan - 100n ||
              observed > scan + 200n
            )
              return fail();
            recent = observed;
          }
          if (subscriptions.size === requests.length && recent !== undefined)
            finish(recent);
        } catch {
          fail();
        }
      };
    },
  );
}

export async function probeHostRpc(
  http: string,
  ws: string,
  registry: RegistryView,
  transaction: { signature: string; slot: string; planner: string },
  overrides: Partial<Transport> = {},
): Promise<{
  registrySlot: string;
  scanSlot: string;
  wsSlot: string;
  historySlot: string;
  subscriptions: number;
  plannerScanEmpty: boolean;
}> {
  try {
    const timeout = overrides.timeoutMs ?? 15_000;
    if (
      !Number.isSafeInteger(timeout) ||
      timeout < 1 ||
      timeout > 15_000 ||
      !/^https:\/\/devnet\.helius-rpc\.com\/\?api-key=[A-Za-z0-9_-]{1,256}$/.test(
        http,
      ) ||
      ws !== "wss:" + http.slice(6)
    )
      throw Error();
    const { registry: r, planner } = DevnetConfigSchema.parse({
      genesisHash: DEVNET_GENESIS_HASH,
      registry,
      planner: transaction.planner,
    });
    const signature = SignatureSchema.parse(transaction.signature);
    const registered = BigInt(PositiveU64Schema.parse(transaction.slot));
    if (!verifyRegistryHash(r) || signature === "1".repeat(64)) throw Error();
    const { confirmed, filters, requests } = discovery(r, planner);
    const account = z.object({
      owner: z.literal(r.programAddress),
      executable: z.literal(false),
      lamports: uint.positive(),
      space: z.literal(821n).optional(),
      data: z.tuple([
        z.literal(base64.encode(encodeRegistry(r))),
        z.literal("base64"),
      ]),
    });
    const request = reader(
      http,
      overrides.fetch ?? fetch,
      Math.min(timeout, 8000),
    );
    if ((await request("getGenesisHash", [])) !== DEVNET_GENESIS_HASH)
      throw Error();
    const direct = z
      .object({ context, value: account })
      .parse(
        await request("getAccountInfo", [
          r.address,
          { ...finalized, minContextSlot: registered },
        ]),
      );
    const registrySlot = direct.context.slot;
    if (registrySlot < registered) throw Error();
    const scan = z.strictObject({ context, value: z.tuple([]) }).parse(
      await request("getProgramAccounts", [
        r.programAddress,
        {
          ...confirmed,
          withContext: true,
          minContextSlot: registrySlot,
          filters,
        },
      ]),
    );
    if (scan.context.slot < registrySlot) throw Error();
    const history = z
      .object({
        slot: z.literal(registered),
        transaction: z.object({
          signatures: z.array(SignatureSchema).min(1).max(19),
        }),
        meta: z.object({
          err: z.null(),
          status: z.strictObject({ Ok: z.null() }).optional(),
        }),
      })
      .parse(
        await request("getTransaction", [
          signature,
          {
            commitment: "finalized",
            encoding: "json",
            maxSupportedTransactionVersion: 0,
          },
        ]),
      );
    const signatures = history.transaction.signatures;
    if (
      signatures[0] !== signature ||
      new Set(signatures).size !== signatures.length
    )
      throw Error();
    const { wsSlot, subscriptions } = await subscribe(
      ws,
      requests,
      scan.context.slot,
      overrides.open ?? ((url) => new WebSocket(url)),
      timeout,
    );
    return {
      registrySlot: String(registrySlot),
      scanSlot: String(scan.context.slot),
      wsSlot,
      historySlot: String(history.slot),
      subscriptions,
      plannerScanEmpty: scan.value.length === 0,
    };
  } catch {
    // Transport and parser errors may include a credentialed URL or raw history.
    throw Error("HOST_RPC_UNVERIFIED");
  }
}
