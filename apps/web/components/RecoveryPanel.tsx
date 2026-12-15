"use client";
import { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { ArrowUpRight, Undo2 } from "lucide-react";
import {
  SOURCE_INDICES,
  type DevnetConfig,
  type SourceIndex,
} from "@foliocash/contracts";
import { deriveAta } from "@foliocash/sdk";
import { assets, units } from "../lib/format";
import { type Account } from "../lib/session";
import { browserRpc, phase, type ChainPosition } from "../lib/owner/chain";
import { prepareReturn, type Order } from "../lib/owner/orders";
import { BrowserJournal, type Entry, unresolved } from "../lib/owner/journal";
import { submitOrder } from "../lib/owner/send";
import { message } from "../lib/draft";
import { Address, Dialog } from "./Shell";
import { Notice, SourceName } from "./Common";

export function RecoveryPanel({
  account,
  position,
  config,
  entries,
  refresh,
}: {
  account: Account;
  position: ChainPosition;
  config: DevnetConfig;
  entries: Entry[];
  refresh: () => void;
}) {
  const [order, set] = useState<Order | null>(null),
    [issue, setIssue] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const { mandate: m, unixTimestamp, vaults } = position;
  const active = phase(m, unixTimestamp) === "active";
  const cancelPending = entries.some(
    (e) => e.action.kind === "cancel" && unresolved(e),
  );
  const available = vaults.some((v) => v !== null);
  async function prepare(index?: SourceIndex) {
    if (busy) return;
    setBusy(true);
    setIssue(null);
    try {
      set(
        await prepareReturn(
          browserRpc(),
          config,
          account.address,
          m.address,
          index,
        ),
      );
    } catch (e) {
      setIssue(
        message(
          e,
          "The transaction couldn’t be prepared. Check devnet and refresh this mandate.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  async function send(order: Order) {
    if (busy) return;
    setBusy(true);
    setIssue(null);
    try {
      await submitOrder(
        browserRpc(),
        new BrowserJournal(),
        { ...account, active: () => mounted.current && account.active() },
        order,
      );
      set(null);
      refresh();
    } catch (e) {
      setIssue(
        message(
          e,
          "Check Wallet activity for the original signature before retrying.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  const a = order?.action;
  return (
    <section className="panel inset stack">
      <h2>Owner recovery</h2>
      <p>
        {active
          ? "Cancel to stop future trades. A sale that lands first still counts. Recover the remaining tokens after cancellation, completion or expiry."
          : available
            ? "Closing a vault returns its tokens, extra deposits and rent to your wallet. This takes one wallet signature per vault. Your cash receipts stay unchanged."
            : "No funded or open source vaults remain. The mandate stays on devnet as a historical record."}
      </p>
      {active ? (
        <button
          type="button"
          className="btn secondary wide"
          onClick={() => prepare()}
          disabled={busy || cancelPending}
        >
          {cancelPending
            ? "Cancellation pending"
            : busy
              ? "Checking mandate…"
              : "Cancel mandate"}
        </button>
      ) : (
        SOURCE_INDICES.map((i) => {
          const v = vaults[i];
          if (v === null) return null;
          const pending = entries.some(
            (e) =>
              e.action.kind === "recover" &&
              e.action.index === i &&
              unresolved(e),
          );
          return (
            <div className="row between wrap" key={i}>
              <SourceName index={i} short />
              {v === "unavailable" ? (
                <span className="error-text">Unable to verify this vault</span>
              ) : (
                <button
                  type="button"
                  className="btn secondary small"
                  disabled={busy || pending}
                  onClick={() => prepare(i)}
                >
                  <Undo2 />
                  {pending
                    ? "Recovery pending"
                    : v === "0"
                      ? "Close empty vault"
                      : "Recover " + units(v)}
                  <span className="sr-only">
                    {pending || v === "0" ? " for " : " "}
                    {assets[i].short}
                  </span>
                </button>
              )}
            </div>
          );
        })
      )}
      {!order && issue && <Notice tone="danger">{issue}</Notice>}
      <p className="help">
        Your wallet can act directly on Solana devnet even when the planner,
        CoinGecko or the pools are unavailable.
      </p>
      <Link href="/evidence#recovery" className="text-link">
        CLI recovery instructions <ArrowUpRight />
      </Link>
      {order && a && a.kind !== "create" && (
        <Dialog
          title={
            a.kind === "cancel"
              ? "Cancel this mandate?"
              : "Recover " + assets[a.index].short + "?"
          }
          close={() => {
            if (!busy) {
              set(null);
              setIssue(null);
            }
          }}
        >
          <div className="stack">
            {a.kind === "cancel" ? (
              <p>
                This stops further sales after cancellation confirms. It does
                not reverse past receipts. You’ll return each vault balance in a
                separate wallet transaction.
              </p>
            ) : (
              <p>
                Your vault currently holds {units(a.amount)}{" "}
                {assets[a.index].short}. The entire balance at execution returns
                to your wallet and the empty vault closes.
              </p>
            )}
            <dl className="pairs">
              <div>
                <dt>Mandate</dt>
                <dd>
                  <Address full value={m.address} label="mandate" />
                </dd>
              </div>
              <div>
                <dt>Owner</dt>
                <dd>
                  <Address full value={m.owner} label="owner" />
                </dd>
              </div>
              {a.kind === "recover" && (
                <div>
                  <dt>Destination</dt>
                  <dd>
                    <Address
                      full
                      value={deriveAta(
                        m.owner,
                        a.registry.sources[a.index].mint,
                      )}
                      label="recovery destination"
                    />
                  </dd>
                </div>
              )}
              <div>
                <dt>Network fee</dt>
                <dd>{units(order.feeLamports, 9)} devnet SOL</dd>
              </div>
              {a.kind === "recover" && (
                <div>
                  <dt>With a new token account</dt>
                  <dd>
                    Up to {units(order.maximumDebitLamports, 9)} devnet SOL
                  </dd>
                </div>
              )}
            </dl>
            {issue && <Notice tone="danger">{issue}</Notice>}
            <button
              type="button"
              className="btn primary wide"
              disabled={busy}
              onClick={() => send(order)}
            >
              {busy
                ? "Waiting for wallet…"
                : a.kind === "cancel"
                  ? "Confirm cancellation"
                  : "Recover and close vault"}
            </button>
            <button
              className="btn bare"
              type="button"
              onClick={() => {
                set(null);
                setIssue(null);
              }}
              disabled={busy}
            >
              Go back
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
