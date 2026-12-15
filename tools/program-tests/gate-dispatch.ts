import { isDeepStrictEqual } from "node:util";
import { SignatureSchema } from "@foliocash/contracts";
import { parse } from "lossless-json";
import { pacerFor } from "../../packages/sdk/src/rpc-pacing";
import { Blocked, requireGate, type GateCase } from "./gate-input";

// The runner authenticates the persisted bytes and their signed simulation.
// Only these three negative cases need this test-only preflight exception.
export async function dispatchNegative(
  url: string,
  name: GateCase["name"],
  bytes: Uint8Array,
  signature: string,
  onDispatch: () => void,
): Promise<void> {
  requireGate(
    name === "completeShortfall" ||
      name === "laterFailure" ||
      name === "modeRejected",
    "Unsupported negative test.",
  );
  let dispatched = false;
  try {
    const endpoint = new URL(url);
    requireGate(
      (endpoint.protocol === "https:" ||
        /^http:\/\/127\.0\.0\.1:\d+$/.test(url)) &&
        !endpoint.username &&
        !endpoint.password &&
        !endpoint.hash &&
        bytes instanceof Uint8Array &&
        bytes.length > 0 &&
        SignatureSchema.safeParse(signature).success,
      "Invalid negative probe.",
    );
    const pacer = pacerFor(endpoint.hostname);
    const timeout = 15_000;
    const body = JSON.stringify({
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
    const start = (remaining: number) => {
      const init: RequestInit = {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(remaining),
        headers: { "content-type": "application/json" },
        body,
      };
      // No await may separate the final local check from network dispatch.
      const result: unknown = onDispatch();
      if (result instanceof Promise) void result.catch(() => undefined);
      requireGate(
        result === undefined,
        "Expected a synchronous dispatch guard.",
      );
      dispatched = true;
      return fetch(url, init);
    };
    const response = await (pacer
      ? pacer.run("sendTransaction", timeout, start)
      : start(timeout));
    requireGate(response.ok, "Negative probe HTTP error.");
    const reply = parse(await response.text(), null, {
      onDuplicateKey() {
        throw new Blocked("Duplicate RPC key.");
      },
    });
    requireGate(
      isDeepStrictEqual(reply, {
        jsonrpc: "2.0",
        id: "gate",
        result: signature,
      }),
      "Unexpected negative probe acknowledgment.",
    );
  } catch {
    // A failed transport may expose the credentialed URL or submitted bytes.
    throw new Blocked(
      dispatched
        ? "RPC did not acknowledge the expected negative probe identity."
        : "Negative probe blocked before dispatch.",
    );
  }
}
