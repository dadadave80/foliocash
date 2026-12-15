/** Read-only operator check of the worker's actual subscription lifecycle.
 * Proposed addresses need not have been funded. No private signer is opened.
 */
import assert from "node:assert/strict";
import { DevnetConfigSchema, type DevnetConfig } from "@foliocash/contracts";
import { DevnetRpc, parseRpcJson } from "@foliocash/sdk";
import { Subscriptions } from "../apps/worker/src/subscription";
import { checkOperatorPins, identities, InputSchema } from "./bootstrap/input";

export async function probeWorker(
  url: string,
  config: DevnetConfig,
  open = (endpoint: string) => new WebSocket(endpoint),
) {
  const accounts = new Set(
    config.registry.sources.flatMap((s) => [
      s.pool,
      s.sourceVault,
      s.settlementVault,
      s.ammConfig,
    ]),
  );
  const active = 1 + accounts.size;
  const connections: { socket: WebSocket; ids: Set<string> }[] = [];
  let wakes = 0;
  const subscriptions = new Subscriptions(
    url,
    config,
    () => wakes++,
    (endpoint) => {
      assert(connections.length < 4);
      const socket = open(endpoint);
      const ids = new Set<string>();
      connections.push({ socket, ids });
      socket.addEventListener("message", (event) => {
        try {
          const msg = parseRpcJson(event.data) as {
            id?: string;
            result?: string;
          };
          if (msg.id && msg.result) ids.add(msg.result);
        } catch {
          // The worker rejects malformed frames. Never log a provider payload.
        }
      });
      return socket;
    },
  );
  async function acknowledged(count: number, expected: number) {
    const deadline = performance.now() + 16000;
    while (!subscriptions.connected || connections.length < count) {
      assert(connections.length <= count && performance.now() < deadline);
      await Bun.sleep(50);
    }
    assert.equal(connections.length, count);
    assert.equal(connections[count - 1].ids.size, expected);
    assert(wakes >= count);
  }
  try {
    subscriptions.start();
    await acknowledged(1, 1);
    subscriptions.setMarkets(true);
    await acknowledged(2, active);
    const dropped = performance.now();
    connections[1].socket.close(1000);
    await acknowledged(3, active);
    const reconnectMs = Math.ceil(performance.now() - dropped);
    subscriptions.setMarkets(false);
    await acknowledged(4, 1);
    subscriptions.stop();
    const finalWakes = wakes;
    const deadline = performance.now() + 6000;
    await Bun.sleep(1800);
    while (
      connections.some(({ socket }) => socket.readyState !== WebSocket.CLOSED)
    ) {
      if (performance.now() >= deadline)
        throw Error("Transport shutdown timed out");
      await Bun.sleep(50);
    }
    assert(
      !subscriptions.connected &&
        connections.length === 4 &&
        finalWakes === wakes,
    );
    return {
      acknowledgments: connections.map(({ ids }) => ids.size),
      reconnectMs,
      stopped: true,
    };
  } finally {
    subscriptions.stop();
    for (const { socket } of connections) socket.close();
  }
}

if (import.meta.main) {
  let stage = "settings";
  try {
    const env = process.env;
    assert(process.argv.length === 3 && process.argv[2] === "--read-only");
    assert(env.SOLANA_RPC_URL && env.SOLANA_WS_URL);
    const input = InputSchema.parse(
      await Bun.file(
        env.FOLIOCASH_BOOTSTRAP_INPUT_PATH ?? "config/launch-input.json",
      ).json(),
    );
    checkOperatorPins(input, env);
    const { registry } = await identities(input);
    const config = DevnetConfigSchema.parse({
      registry,
      planner: input.planner,
      genesisHash: input.genesisHash,
    });
    stage = "devnet";
    const rpc = new DevnetRpc(env.SOLANA_RPC_URL);
    await rpc.assertDevnet();
    const { contextSlot } = await rpc.getLatestBlockhash();
    stage = "subscriptions";
    const result = await probeWorker(env.SOLANA_WS_URL, config);
    console.log(
      JSON.stringify({
        scope:
          "Read-only subscription acknowledgments for proposed devnet addresses. No account change or execution verified.",
        checkedAt: new Date().toISOString(),
        contextSlot,
        ...result,
      }),
    );
  } catch {
    console.error("Worker transport check blocked at " + stage);
    process.exitCode = 1;
  }
}
