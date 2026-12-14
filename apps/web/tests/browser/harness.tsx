/** No network surfaces here. This bundle lives entirely inside an intercepted Playwright page. */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { decodeTransaction } from "@foliocash/sdk";
import type { Account, WalletSession } from "../../lib/session";
import { WalletContext } from "../../components/PrivyProvider";
import { Shell } from "../../components/Shell";
import { CashPlanner } from "../../components/CashPlanner";
import { MandateReview } from "../../components/MandateReview";
import { MandateProgress } from "../../components/MandateProgress";
import { Portfolio } from "../../components/Portfolio";
import { Evidence } from "../../components/Evidence";
import { key, owner, params } from "../fixtures";
import { fixtureFetch, record, interruptedCancellation } from "./scenario";

window.fetch = fixtureFetch;
if (
  sessionStorage.getItem("scenario") === "lapse" &&
  !sessionStorage.getItem("interrupted")
)
  await interruptedCancellation();
const choices = [
  { name: "First isolated wallet", address: params.owner },
  { name: "Second isolated wallet", address: key("second") },
];
function Harness() {
  const [address, set] = useState(
    sessionStorage.getItem("wallet") || params.owner,
  );
  const account: Account = {
    address,
    active: () =>
      address === (sessionStorage.getItem("wallet") || params.owner),
    token: async () => "test-only",
    sign: async (bytes) => {
      record("prompt");
      if (address !== params.owner || sessionStorage.getItem("decline"))
        throw Error("Declined in test");
      const signed = decodeTransaction(bytes);
      signed.sign([owner]);
      if (sessionStorage.getItem("scenario") === "slow-signature") {
        await new Promise((resolve) => setTimeout(resolve, 5100));
        sessionStorage.setItem("scenario", "waiting");
      }
      return signed.serialize();
    },
  };
  const delayed = sessionStorage.getItem("scenario") === "delayed";
  const session: WalletSession = {
    configured: true,
    authenticated: !delayed,
    ready: !delayed,
    delayed,
    account: delayed ? null : account,
    choices: delayed ? [] : choices,
    select: (address) => {
      sessionStorage.setItem("wallet", address);
      set(address);
    },
    reconnect: () => {},
    login: () => {},
    logout: async () => {},
  };
  const path = location.pathname;
  return (
    <WalletContext.Provider value={session}>
      <div
        style={{ background: "#fff1d7", color: "#7d4a0f", textAlign: "center" }}
        role="note"
      >
        Isolated browser test · simulated services and wallet
      </div>
      <Shell>
        {path === "/" ? (
          <CashPlanner />
        ) : path === "/portfolio" ? (
          <Portfolio />
        ) : path === "/mandates/new" ? (
          <MandateReview />
        ) : path === "/evidence" ? (
          <Evidence />
        ) : (
          <MandateProgress address={path.split("/").pop()!} />
        )}
      </Shell>
    </WalletContext.Provider>
  );
}
createRoot(document.getElementById("root")!).render(<Harness />);
