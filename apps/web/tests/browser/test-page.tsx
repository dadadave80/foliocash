import type { WalletSession } from "../../lib/session";
import { WalletContext } from "../../components/PrivyProvider";
import { Shell } from "../../components/Shell";
import { CashPlanner } from "../../components/CashPlanner";
import { MandateReview } from "../../components/MandateReview";
import { MandateProgress } from "../../components/MandateProgress";
import { Portfolio } from "../../components/Portfolio";
import { Evidence } from "../../components/Evidence";
export function TestPage({
  session,
  note,
}: {
  session: WalletSession;
  note: string;
}) {
  const path = location.pathname;
  return (
    <WalletContext.Provider value={session}>
      <div
        style={{ background: "#fff1d7", color: "#7d4a0f", textAlign: "center" }}
        role="note"
      >
        {note}
      </div>
      <Shell>
        {path === "/planner" ? (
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
