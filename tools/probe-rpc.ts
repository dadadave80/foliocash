import {
  DEVNET_GENESIS_HASH,
  CPMM_PROGRAM,
  U64Schema,
} from "@foliocash/contracts";
import { DevnetRpc, parseRpcJson } from "@foliocash/sdk";
import { readFeeConfig, resources, programRent } from "./bootstrap/funding";

export async function probeSubscription(
  url: string,
  slot: string,
  timeoutMs = 15000,
): Promise<string> {
  if (new URL(url).protocol !== "wss:")
    throw Error("A secure websocket is required");
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const stop = () => {
      clearTimeout(timer);
      ws.close();
    };
    const fail = () => {
      stop();
      reject(Error("Devnet slot subscription unavailable"));
    };
    const timer = setTimeout(fail, timeoutMs);
    let sub: string | undefined;
    ws.onopen = () =>
      ws.send(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "slotSubscribe" }),
      );
    ws.onerror = fail;
    ws.onmessage = (event) => {
      try {
        const r = parseRpcJson(String(event.data)) as {
          id?: string;
          result?: string;
          method?: string;
          params?: { subscription: string; result: { slot: string } };
        };
        if (r.id === "1") {
          sub = U64Schema.parse(r.result);
          return;
        }
        if (
          !sub ||
          r.method !== "slotNotification" ||
          r.params?.subscription !== sub
        )
          return;
        const actual = U64Schema.parse(r.params.result.slot),
          diff = BigInt(actual) - BigInt(slot);
        if (diff < -100n || diff > 200n)
          throw Error("WebSocket context mismatch");
        stop();
        resolve(actual);
      } catch {
        fail();
      }
    };
  });
}
export async function probeRpc(http: string, ws: string) {
  const rpc = new DevnetRpc(http);
  await rpc.assertDevnet();
  const latest = await rpc.getLatestBlockhash();
  const wsSlot = await probeSubscription(ws, latest.contextSlot);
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
