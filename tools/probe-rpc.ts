import {
  AddressSchema,
  DEVNET_GENESIS_HASH,
  CPMM_PROGRAM,
  PositiveU64Schema,
  U64Schema,
} from "@foliocash/contracts";
import { DevnetRpc, type RpcFetch } from "@foliocash/sdk";
import { CpmmConfigInfoLayout } from "@raydium-io/raydium-sdk-v2";
import { base58 } from "@scure/base";
import { createHash } from "node:crypto";
import { parse } from "lossless-json";
import { z } from "zod";
import { readFeeConfig, resources, programRent } from "./bootstrap/funding";

const discriminator = createHash("sha256")
  .update("account:AmmConfig")
  .digest()
  .subarray(0, 8);
const filters = [
  { dataSize: CpmmConfigInfoLayout.span },
  { memcmp: { offset: 0, bytes: base58.encode(discriminator) } },
];
const confirmed = { commitment: "confirmed", encoding: "base64" } as const;
const programAccounts = z.object({
  context: z.object({ slot: PositiveU64Schema }),
  value: z.array(
    z.object({
      pubkey: AddressSchema,
      account: z.object({
        owner: z.literal(CPMM_PROGRAM),
        executable: z.literal(false),
        data: z.tuple([z.base64(), z.literal("base64")]),
        lamports: U64Schema,
      }),
    }),
  ),
});

// Before FolioCash exists on devnet, use a known CPMM account to exercise the
// same HTTP filters and account encoding that the worker uses for discovery.
export class DiscoveryUnavailable extends Error {}
async function probeDiscovery(rpc: DevnetRpc, slot: string) {
  const config = await readFeeConfig(rpc, 0);
  const account = await rpc.getAccount(config.address, {
    commitment: "confirmed",
    minContextSlot:
      BigInt(config.contextSlot) > BigInt(slot) ? config.contextSlot : slot,
  });
  if (
    !account ||
    account.executable ||
    account.owner !== CPMM_PROGRAM ||
    account.data.length !== CpmmConfigInfoLayout.span ||
    !discriminator.equals(account.data.subarray(0, 8))
  )
    throw Error("Invalid CPMM probe account");
  const observed = CpmmConfigInfoLayout.decode(Buffer.from(account.data));
  if (
    observed.index !== config.index ||
    observed.disableCreatePool ||
    observed.tradeFeeRate.toString() !== config.tradeFeeRate ||
    observed.protocolFeeRate.toString() !== config.protocolFeeRate ||
    observed.fundFeeRate.toString() !== config.fundFeeRate ||
    observed.createPoolFee.toString() !== config.createPoolFee ||
    observed.creatorFeeRate.toString() !== config.creatorFeeRate ||
    observed.creatorFeeShareRate.toString() !== config.creatorFeeShareRate
  )
    throw Error("CPMM configuration changed during probe");
  const scan = programAccounts.safeParse(
    await rpc
      .request("getProgramAccounts", [
        CPMM_PROGRAM,
        {
          ...confirmed,
          filters,
          withContext: true,
          minContextSlot: BigInt(account.contextSlot),
        },
      ])
      .catch(() => {
        throw new DiscoveryUnavailable(
          "Filtered devnet program account scan unavailable",
        );
      }),
  );
  if (
    !scan.success ||
    BigInt(scan.data.context.slot) < BigInt(account.contextSlot)
  )
    throw Error("Invalid or stale CPMM discovery");
  const seen = new Set<string>();
  for (const row of scan.data.value) {
    const bytes = Buffer.from(row.account.data[0], "base64");
    if (
      seen.has(row.pubkey) ||
      bytes.length !== CpmmConfigInfoLayout.span ||
      !discriminator.equals(bytes.subarray(0, 8)) ||
      (row.pubkey === config.address && !bytes.equals(account.data))
    )
      throw Error("Inconsistent CPMM discovery");
    seen.add(row.pubkey);
  }
  if (!seen.has(config.address)) throw Error("Missing CPMM probe account");
  return {
    address: config.address,
    configSlot: account.contextSlot,
    programAccountsSlot: scan.data.context.slot,
  };
}

type OpenSocket = (url: string) => WebSocket;
const acknowledgment = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.enum(["1", "2", "3"]),
  result: z.bigint(),
});
const slotMessage = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.literal("slotNotification"),
  params: z.object({
    subscription: z.bigint(),
    result: z.object({ slot: z.bigint().positive() }),
  }),
});

export async function probeSubscription(
  url: string,
  slot: string,
  timeoutMs = 15000,
  account?: string,
  open: OpenSocket = (s) => new WebSocket(s),
): Promise<string> {
  const endpoint = URL.parse(url);
  if (
    !endpoint ||
    endpoint.protocol !== "wss:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash
  )
    throw Error("A secure devnet websocket is required");
  const requests = [
    { id: "1", method: "slotSubscribe", params: [] },
    ...(account
      ? [
          {
            id: "2",
            method: "programSubscribe",
            params: [CPMM_PROGRAM, { ...confirmed, filters }],
          },
          { id: "3", method: "accountSubscribe", params: [account, confirmed] },
        ]
      : []),
  ];
  const unavailable = "Devnet websocket subscriptions unavailable";
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = open(url);
    } catch {
      return reject(Error(unavailable));
    }
    const pending = new Set(requests.map((r) => r.id));
    const active = new Set<bigint>();
    let slotId: bigint | undefined, actual: string | undefined;
    const stop = (observed?: string) => {
      clearTimeout(timer);
      ws.onclose = ws.onerror = ws.onopen = ws.onmessage = null;
      try {
        ws.close();
      } catch {
        return reject(Error(unavailable));
      }
      if (observed) resolve(observed);
      else reject(Error(unavailable));
    };
    const fail = () => stop();
    const timer = setTimeout(fail, timeoutMs);
    ws.onopen = () => {
      try {
        for (const request of requests)
          ws.send(JSON.stringify({ jsonrpc: "2.0", ...request }));
      } catch {
        fail();
      }
    };
    ws.onerror = ws.onclose = fail;
    ws.onmessage = (event) => {
      try {
        if (typeof event.data !== "string" || event.data.length > 65536)
          return fail();
        // Request IDs are strings. Subscription IDs and slots must be real
        // JSON integers, even when larger than Number.MAX_SAFE_INTEGER.
        const r = parse(event.data, null, {
          parseNumber: (s) => BigInt(U64Schema.parse(s)),
          onDuplicateKey: () => {
            throw Error(unavailable);
          },
        }) as Record<string, unknown>;
        if ("error" in r) return fail();
        if ("id" in r) {
          const { id, result } = acknowledgment.parse(r);
          if (!pending.delete(id) || active.has(result)) return fail();
          active.add(result);
          if (id === "1") slotId = result;
        } else if (r.method === "slotNotification") {
          const { params } = slotMessage.parse(r);
          if (params.subscription !== slotId) return fail();
          actual = params.result.slot.toString();
          const diff = params.result.slot - BigInt(slot);
          if (diff < -100n || diff > 200n) return fail();
        }
        // Account changes are not required. Confirm both subscription IDs
        // and a current slot, then close the whole connection.
        if (actual && !pending.size) stop(actual);
      } catch {
        fail();
      }
    };
  });
}
export async function probeRpc(
  http: string,
  ws: string,
  options: { fetch?: RpcFetch; open?: OpenSocket; timeoutMs?: number } = {},
) {
  const rpc = new DevnetRpc(http, options);
  await rpc.assertDevnet();
  const latest = await rpc.getLatestBlockhash();
  const { address, configSlot, programAccountsSlot } = await probeDiscovery(
    rpc,
    latest.contextSlot,
  );
  const wsSlot = await probeSubscription(
    ws,
    latest.contextSlot,
    options.timeoutMs,
    address,
    options.open,
  );
  const status = await rpc.request("getSignaturesForAddress", [
    CPMM_PROGRAM,
    { limit: 1, commitment: "confirmed" },
  ]);
  if (!Array.isArray(status) || !status[0]?.signature)
    throw Error("Transaction history unavailable");
  const transaction = await rpc.request("getTransaction", [
    status[0].signature,
    {
      encoding: "base64",
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    },
  ]);
  if (!transaction || !(transaction as { meta?: unknown }).meta)
    throw Error("No transaction metadata");
  return {
    at: new Date().toISOString(),
    genesisHash: DEVNET_GENESIS_HASH,
    slot: latest.contextSlot,
    wsSlot,
    transactionRead: true,
    workerReads: {
      configSlot,
      programAccountsSlot,
      filteredRead: true,
      programSubscription: true,
      accountSubscription: true,
    } as const,
  };
}
if (import.meta.main) {
  if (!process.argv.includes("--public-devnet"))
    throw Error("This read-only probe requires --public-devnet");
  const url = "https://api.devnet.solana.com",
    rpc = new DevnetRpc(url);
  await rpc.assertDevnet();
  const result: Record<string, unknown> = {
    scope: "Public devnet, read-only. No launch account or quota verification.",
    genesisHash: DEVNET_GENESIS_HASH,
    checkedAt: new Date().toISOString(),
  };
  for (const [key, probe] of [
    ["transport", () => probeRpc(url, "wss://api.devnet.solana.com")],
    ["feeConfig", () => readFeeConfig(rpc)],
    ["costs", () => resources(rpc)],
  ] as const) {
    try {
      result[key] = await probe();
    } catch (e) {
      result[key] = {
        status: "blocked",
        message: e instanceof Error ? e.message : "unavailable",
      };
      process.exitCode = 1;
    }
  }
  const fixture = Bun.file("target/test-program/fixture/foliocash.so");
  if (await fixture.exists()) {
    result.localSizeRent = {
      scope:
        "Read-only rent for the local fixture length only. Release bytes and transaction fees remain unverified.",
      ...(await programRent(rpc, fixture.size)),
    };
  }
  console.log(JSON.stringify(result, null, 2));
}
