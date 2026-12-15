import { expect, test } from "bun:test";
import { DEVNET_GENESIS_HASH } from "@foliocash/contracts";
import { key, registry } from "../../packages/sdk/tests/fixtures";
import { probeWorker } from "../probe-worker";

const config = {
  genesisHash: DEVNET_GENESIS_HASH,
  registry: registry(),
  planner: key("probe-planner"),
} as const;

// No DNS or external socket. Exercise automatic reconnect with the production
// delay and check the observer against every request the client actually sent.
for (const stuck of [false, true])
  test(
    stuck
      ? "a transport still closing cannot pass the shutdown check"
      : "the transport check observes one idle subscription, full coverage twice and a clean stop",
    async () => {
      const url = "wss://invalid.example/?token=probe-only";
      const sent: string[][] = [];
      let closed = 0;
      const result = probeWorker(url, config, (endpoint) => {
        expect(endpoint).toBe(url);
        const requests: string[] = [];
        sent.push(requests);
        let ended = false;
        const socket = Object.assign(new EventTarget(), {
          send(raw: string) {
            const { id, method } = JSON.parse(raw);
            const result = requests.push(method) - 1;
            queueMicrotask(() => {
              const event = new MessageEvent("message", {
                data: JSON.stringify({ jsonrpc: "2.0", id, result }),
              });
              socket.dispatchEvent(event);
              socket.onmessage!(event);
            });
          },
          close() {
            if (ended) return;
            ended = true;
            closed++;
            queueMicrotask(() => socket.onclose!(new CloseEvent("close")));
          },
        }) as unknown as WebSocket;
        Object.defineProperty(socket, "readyState", {
          get: () =>
            !ended
              ? WebSocket.OPEN
              : stuck && sent[0] === requests
                ? WebSocket.CLOSING
                : WebSocket.CLOSED,
        });
        queueMicrotask(() => socket.onopen!(new Event("open")));
        return socket;
      });
      if (stuck) {
        await expect(result).rejects.toThrow("Transport shutdown timed out");
        expect(closed).toBe(4);
        return;
      }
      const report = await result;
      expect(report.acknowledgments).toEqual([1, 11, 11, 1]);
      expect(report.reconnectMs).toBeGreaterThanOrEqual(1000);
      expect(report.stopped).toBeTrue();
      expect(closed).toBe(4);
      const active = [
        "programSubscribe",
        ...Array(10).fill("accountSubscribe"),
      ];
      expect(sent).toEqual([
        ["programSubscribe"],
        active,
        active,
        ["programSubscribe"],
      ]);
      expect(JSON.stringify(report)).not.toContain("probe-only");
    },
    15000,
  );

test("the read-only command rejects mutations and never prints settings", () => {
  const marker = "private-test-value";
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", "tools/probe-worker.ts", "--apply"],
    {
      env: {
        SOLANA_RPC_URL: "https://invalid.example/" + marker,
        SOLANA_WS_URL: "wss://invalid.example/" + marker,
      },
    },
  );
  expect(result.exitCode).toBe(1);
  expect(result.stdout.byteLength).toBe(0);
  expect(result.stderr.toString()).toContain("blocked at settings");
  expect(result.stderr.toString()).not.toContain(marker);
});
