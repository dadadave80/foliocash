import { createRoot } from "react-dom/client";
import { useState } from "react";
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

// This test adapter deliberately forgets the wallet when Chromium closes.
// The saved transaction addresses must survive that new connection.
function ValidatorPage() {
  const [connected, setConnected] = useState(
    () => sessionStorage.getItem("practice-wallet") === address,
  );
  const connect = () => {
    sessionStorage.setItem("practice-wallet", address);
    setConnected(true);
  };
  return (
    <TestPage
      session={
        connected
          ? session
          : {
              ...session,
              authenticated: false,
              account: null,
              choices: [],
              login: connect,
            }
      }
      note="Isolated browser test · local validator, test signer and synthetic references"
    />
  );
}
createRoot(document.getElementById("root")!).render(<ValidatorPage />);
