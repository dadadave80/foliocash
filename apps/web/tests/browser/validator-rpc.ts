/** Used only in the isolated Playwright bundle. Real wallet, cluster URL and
 * server credentials cannot be supplied to this client. */
import { DEVNET_GENESIS_HASH, AddressSchema } from "@foliocash/contracts";
import { DevnetRpc as Client } from "@foliocash/sdk";
export * from "@foliocash/sdk";

interface TestWindow extends Window {
  validatorTest: { genesis: string; owner: string };
  validatorSign: (message: number[]) => Promise<number[]>;
  validatorRpc: (body: string) => Promise<string>;
}
export function bridge() {
  const w = window as unknown as TestWindow;
  if (
    location.origin !== "http://localhost:3000" ||
    !w.validatorTest ||
    AddressSchema.parse(w.validatorTest.genesis) === DEVNET_GENESIS_HASH ||
    !AddressSchema.safeParse(w.validatorTest.owner).success
  )
    throw Error("A disposable validator is required");
  return w;
}

// The test bundler resolves the owner client's SDK import to this module.
// No network request leaves Chromium. The parent process owns the ledger.
export class DevnetRpc extends Client {
  constructor() {
    super("https://127.0.0.1", {
      fetch: async (_url, init) => {
        if (init.method !== "POST" || typeof init.body !== "string")
          throw Error("Unexpected local RPC request");
        const body = await bridge().validatorRpc(init.body);
        return new Response(body, {
          headers: { "content-type": "application/json" },
        });
      },
    });
  }
  override async assertDevnet() {
    if (
      (await this.request("getGenesisHash")) !== bridge().validatorTest.genesis
    )
      throw Error("Unexpected test genesis");
  }
}
