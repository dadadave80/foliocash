import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { networkInterfaces } from "node:os";

// This particular macOS build binds RPC, pubsub, faucet and client sockets
// to loopback. Stock Agave 4.5.0 does not honor --bind-address for all of them.
const loopbackMac =
  "9989750b06ec4bc077c099cc248b380c4d0115116588407b1290efcd165a231a";

type Addresses = Record<
  string,
  readonly { address: string; internal: boolean }[] | undefined
>;

// This preflight only catches configuration mistakes. Keep the external
// isolation boundary (CI network namespace or disconnected VM) in place.
export function checkValidatorNetwork(
  platform: NodeJS.Platform,
  digest: string,
  interfaces: Addresses,
) {
  if (platform === "darwin" && digest === loopbackMac) return;
  const entries = Object.entries(interfaces);
  const [name, addresses] = entries[0] ?? [];
  if (
    entries.length !== 1 ||
    (name !== "lo" && name !== "lo0") ||
    !addresses?.some((a) => a.address === "127.0.0.1") ||
    !addresses.every(
      (a) => a.internal && (a.address === "127.0.0.1" || a.address === "::1"),
    )
  ) {
    throw Error(
      "Validator refused before startup. Use an isolated loopback environment as documented in docs/program-tests.md.",
    );
  }
}

export async function validatorBinary() {
  const command = Bun.which("solana-test-validator");
  if (!command) throw Error("Missing solana-test-validator");
  const path = await realpath(command);
  const sha256 = createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
  checkValidatorNetwork(process.platform, sha256, networkInterfaces());
  return { path, sha256 };
}
