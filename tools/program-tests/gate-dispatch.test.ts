import { afterEach, expect, spyOn, test } from "bun:test";
import { HeliusPacer, pacerFor } from "../../packages/sdk/src/rpc-pacing";
import { cases } from "./gate-input";
import { dispatchNegative } from "./gate-dispatch";

// Transport-only fixtures. No signer or validator is used.
const url = "https://rpc.invalid/synthetic-secret";
const helius = "https://devnet.helius-rpc.com/synthetic-secret";
const bytes = Uint8Array.of(2, 7, 31, 250);
const signature = "1".repeat(63) + "2";
const ack = { jsonrpc: "2.0", id: "gate", result: signature };
const refused = "Negative probe blocked before dispatch.";
const unacknowledged =
  "RPC did not acknowledge the expected negative probe identity.";
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
function transport(reply: () => Response = () => Response.json(ack)) {
  const requests: { endpoint: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input, init) => {
    requests.push({ endpoint: String(input), init: init! });
    return reply();
  }) as typeof fetch;
  return requests;
}

test("only three negative probes use the fixed raw request, including a mocked loopback URL", async () => {
  const requests = transport();
  let guards = 0;
  const guard = () => {
    guards++;
  };
  for (const { name } of cases) {
    const destination = name === "laterFailure" ? "http://127.0.0.1:8899" : url;
    const sent = dispatchNegative(destination, name, bytes, signature, guard);
    if (
      name !== "completeShortfall" &&
      name !== "laterFailure" &&
      name !== "modeRejected"
    ) {
      await expect(sent).rejects.toThrow("Unsupported negative test");
      continue;
    }
    await sent;
    const { endpoint, init } = requests.at(-1)!;
    expect(endpoint).toBe(destination);
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
    });
    expect(init.signal?.aborted).toBe(false);
    expect(JSON.parse(String(init.body))).toEqual({
      jsonrpc: "2.0",
      id: "gate",
      method: "sendTransaction",
      params: [
        Buffer.from(bytes).toString("base64"),
        {
          encoding: "base64",
          skipPreflight: true,
          maxRetries: 0,
          preflightCommitment: "confirmed",
        },
      ],
    });
  }
  expect(guards).toBe(3);
  expect(requests).toHaveLength(3);
});

test("the shared send lane runs the deadline guard immediately before sending immutable bytes", async () => {
  const events: string[] = [];
  const requests = transport(() => {
    events.push("dispatch");
    return Response.json(ack);
  });
  let now = 0;
  const pacer = new HeliusPacer(
    () => now,
    async (ms) => {
      events.push("wait");
      now += ms;
    },
  );
  const shared = pacerFor("devnet.helius-rpc.com")!;
  const lane = spyOn(shared, "run").mockImplementation(
    (method, timeout, start) => pacer.run(method, timeout, start),
  );
  try {
    await shared.run("getSlot", 15_000, async () => {});
    const copy = bytes.slice();
    await dispatchNegative(helius, "modeRejected", copy, signature, () => {
      events.push("guard");
      copy.fill(0);
      queueMicrotask(() => events.push("next turn"));
    });
    expect(events).toEqual(["wait", "guard", "dispatch", "next turn"]);
    expect(JSON.parse(String(requests[0].init.body)).params[0]).toBe(
      Buffer.from(bytes).toString("base64"),
    );
    expect(lane.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      "sendTransaction",
      15_000,
    ]);
    events.length = 0;
    await expect(
      dispatchNegative(helius, "laterFailure", bytes, signature, () => {
        events.push("guard");
      }),
    ).rejects.toThrow(refused);
    expect(events).toEqual([]);
    now = 2000;
    await shared.run("getSlot", 15_000, async () => {});
    await expect(
      dispatchNegative(helius, "laterFailure", bytes, signature, () => {
        events.push("expired");
        if (now > 2000) throw Error("synthetic-secret");
      }),
    ).rejects.toThrow(refused);
    expect(events).toEqual(["wait", "expired"]);
    expect(requests).toHaveLength(1);
  } finally {
    lane.mockRestore();
  }
});

test("invalid inputs and asynchronous guards cannot dispatch a negative probe", async () => {
  const requests = transport();
  let guards = 0;
  for (const endpoint of [
    "synthetic-secret",
    "https://synthetic-secret@rpc.invalid",
    "https://rpc.invalid/#synthetic-secret",
    "http://rpc.invalid",
    "http://127.0.0.1:8899/redirect",
    "http://127.0.0.1:8899@rpc.invalid",
  ]) {
    await expect(
      dispatchNegative(endpoint, "laterFailure", bytes, signature, () => {
        guards++;
      }),
    ).rejects.toThrow(refused);
  }
  for (const [payload, expected] of [
    [new Uint8Array(), signature],
    [bytes, "invalid"],
  ] as const) {
    await expect(
      dispatchNegative(url, "modeRejected", payload, expected, () => {
        guards++;
      }),
    ).rejects.toThrow(refused);
  }
  expect(guards).toBe(0);
  await expect(
    dispatchNegative(url, "modeRejected", bytes, signature, async () => {
      throw Error("synthetic-secret");
    }),
  ).rejects.toThrow(refused);
  expect(requests).toHaveLength(0);
});

test("only an exact acknowledgment is accepted, with no retries or leaked provider details", async () => {
  const replies = [
    () => Response.json({ ...ack, result: "1".repeat(64) }),
    () => Response.json({ ...ack, id: "wrong" }),
    () => Response.json({ ...ack, jsonrpc: "1.0" }),
    () => Response.json({ ...ack, error: null }),
    () => Response.json({ ...ack, extra: "synthetic-secret" }),
    () => Response.json({ error: { message: "synthetic-secret" } }),
    () =>
      new Response('{"jsonrpc":2.0,"id":"gate","result":"' + signature + '"}'),
    () => new Response('{"id":"wrong",' + JSON.stringify(ack).slice(1)),
    () => new Response("synthetic-secret"),
    () => Response.json(ack, { status: 429 }),
    () => {
      throw Error(url + " " + Buffer.from(bytes).toString("base64"));
    },
  ];
  for (const reply of replies) {
    const requests = transport(reply);
    let guards = 0;
    await expect(
      dispatchNegative(url, "completeShortfall", bytes, signature, () => {
        guards++;
      }),
    ).rejects.toMatchObject({ message: unacknowledged });
    expect(guards).toBe(1);
    expect(requests).toHaveLength(1);
  }
});
