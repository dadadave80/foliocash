import { createRoot } from "react-dom/client";
import type { WalletSession } from "../../lib/session";
import { TestPage } from "./test-page";
import { bridge } from "./validator-rpc";

const {
  validatorTest: { owner: address },
  validatorSign,
} = bridge();
const session: WalletSession = {
  configured: true,
  authenticated: true,
  ready: true,
  delayed: false,
  account: {
    address,
    active: () => true,
    token: async () => "isolated.test.token",
    sign: async (bytes) =>
      Uint8Array.from(await validatorSign(Array.from(bytes))),
  },
  choices: [{ name: "Disposable test wallet", address }],
  select: () => {},
  reconnect: () => {},
  login: () => {},
  logout: async () => {},
};

createRoot(document.getElementById("root")!).render(
  <TestPage
    session={session}
    note="Isolated browser test · local validator, test signer and synthetic references"
  />,
);
