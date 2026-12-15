"use client";
import { useState } from "react";
import { successful } from "../lib/requestView";
import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { browserRpc } from "../lib/owner/chain";
import { BrowserJournal, unresolved, type Entry } from "../lib/owner/journal";
import { reconcile, resend } from "../lib/owner/send";
import { addressOf } from "../lib/owner/orders";
import { message } from "../lib/draft";
import { assets, moment, shorten, units } from "../lib/format";
import { useResource } from "../lib/useResource";
import type { Account } from "../lib/session";
import { Notice } from "./Common";
import { useWallet } from "./PrivyProvider";
import { Address, TxLink } from "./Shell";

export function useJournal(account: Account, address?: string) {
  const { walletOnly } = useWallet();
  return useResource(
    walletOnly ? null : account.address + ":" + (address ?? "all"),
    async () => {
      const db = new BrowserJournal();
      const items = (await db.list(account.address)).filter(
        (row) => !address || addressOf(row.action) === address,
      );
      const latest: Entry[] = [];
      for (const item of items) {
        if (!account.active()) break;
        latest.push(
          unresolved(item) || item.stage === "confirmed"
            ? await reconcile(browserRpc(), db, item)
            : item,
        );
      }
      return latest;
    },
    "Local transaction history is unavailable. Enable site storage before using this wallet.",
    7000,
  );
}
export function OwnerActivity({
  account,
  history,
  showAddress = false,
  inline = false,
}: {
  account: Account;
  history: ReturnType<typeof useJournal>;
  showAddress?: boolean;
  inline?: boolean;
}) {
  const [issue, setIssue] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  if (history.error) return <Notice>{history.error}</Notice>;
  if (!history.data?.length) return null;
  async function replay(e: Entry) {
    if (busy) return;
    setIssue(null);
    setBusy(true);
    try {
      await resend(browserRpc(), new BrowserJournal(), account, e);
      history.refresh();
    } catch (err) {
      setIssue(
        message(err, "Check the original devnet signature before resending."),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className={inline ? "request-activity" : "panel inset stack"}>
      {!inline && (
        <>
          <div className="row wrap between">
            <h2>Wallet activity</h2>
            <button
              className="btn bare small"
              type="button"
              onClick={history.refresh}
              disabled={busy || history.pending}
            >
              <RefreshCw />
              Check status
            </button>
          </div>
          <p className="help">
            Owner transactions signed in this browser. Trading receipts are
            listed separately in each mandate.
          </p>
        </>
      )}
      {issue && <Notice>{issue}</Notice>}
      {history.data
        .filter((e) => !inline || !successful(e))
        .map((e) => {
          const action = e.action,
            address = addressOf(action);
          return (
            <div key={e.signature} className="activity-item">
              <div className="row between wrap">
                <div className="row wrap">
                  <strong>
                    {action.kind === "create"
                      ? inline
                        ? "Fund request"
                        : "Fund mandate"
                      : action.kind === "cancel"
                        ? inline
                          ? "Cancel request"
                          : "Cancel mandate"
                        : (inline ? "Return " : "Recover ") +
                          assets[action.index].short}
                  </strong>
                  {showAddress && (
                    <Link href={"/mandates/" + address} className="text-link">
                      {shorten(address)}
                    </Link>
                  )}
                </div>
                <span
                  className={
                    "tag " +
                    (unresolved(e)
                      ? "warning"
                      : e.stage === "failed"
                        ? "danger"
                        : e.stage === "lapsed"
                          ? ""
                          : "positive")
                  }
                >
                  {e.stage === "lapsed" ? "Expired before broadcast" : e.stage}
                </span>
              </div>
              <div className="row between wrap">
                <span className="help">
                  {moment(e.createdAt)}
                  {e.slot ? " · Slot " + e.slot : ""}
                </span>
                <TxLink signature={e.signature} />
              </div>
              {e.confirmedRecipient && (
                <div className="help">
                  Cash recipient{" "}
                  <Address
                    full
                    value={e.confirmedRecipient}
                    label="cash recipient"
                  />
                </div>
              )}
              {e.returned !== null && action.kind === "recover" && (
                <p>
                  Returned {units(e.returned)} {assets[action.index].short} to
                  your wallet and closed the vault.
                </p>
              )}
              {e.stage === "failed" && (
                <p className="error-text">
                  Devnet rejected this transaction. Check its explorer record
                  before retrying. A network fee may still apply.
                </p>
              )}
              {e.stage === "lapsed" && (
                <p className="help">
                  The saved signature expired at block height{" "}
                  {e.lastValidBlockHeight} before broadcast. At finalized height{" "}
                  {e.lapsedAtFinalizedHeight} no signature status or finalized
                  transaction was found. Review a new request to try again.
                </p>
              )}
              {unresolved(e) && (
                <div className="pending">
                  <p className="help">
                    {e.stage === "prepared"
                      ? "Signed and saved. Broadcast has not been recorded."
                      : e.stage === "submitted"
                        ? "Submitted to devnet. Waiting for confirmation."
                        : "The outcome is unknown. Check this signature before taking further action."}{" "}
                    No replacement will be signed automatically.
                  </p>
                  {(e.stage === "unknown" || e.stage === "prepared") && (
                    <button
                      type="button"
                      className="text-link"
                      disabled={busy}
                      onClick={() => replay(e)}
                    >
                      Resend the same signed transaction
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
    </section>
  );
}
