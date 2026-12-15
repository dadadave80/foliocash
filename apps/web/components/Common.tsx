"use client";
import { useState, type ReactNode } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  ChevronDown,
  CircleHelp,
  Info,
  ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import type { Progress, SourceIndex } from "@foliocash/contracts";
import { assets } from "../lib/format";
import { Dialog, TxLink, WalletButton } from "./Shell";
import { useWallet } from "./PrivyProvider";

export function PageHeading({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {children}
    </div>
  );
}
export function Notice({
  children,
  tone = "warning",
}: {
  children: ReactNode;
  tone?: "warning" | "danger" | "info" | "success";
}) {
  const Icon =
    tone === "info" ? Info : tone === "success" ? ShieldCheck : AlertCircle;
  return (
    <div
      className={"notice " + tone}
      role={tone === "danger" ? "alert" : "status"}
    >
      <Icon />
      <div>{children}</div>
    </div>
  );
}
export function Hint({ children }: { children: ReactNode }) {
  return (
    <div className="hint">
      <Info />
      <span>{children}</span>
    </div>
  );
}
export function Disclosure({
  title,
  children,
  open = false,
}: {
  title: ReactNode;
  children: ReactNode;
  open?: boolean;
}) {
  return (
    <details className="disclosure" open={open}>
      <summary>
        {title}
        <ChevronDown />
      </summary>
      <div className="disclosed">{children}</div>
    </details>
  );
}
export function SourceMark({ index }: { index: SourceIndex | "usd" }) {
  return (
    <span aria-hidden="true" className={"coin coin-" + index}>
      <svg viewBox="0 0 40 40">
        <circle cx="20" cy="20" r="19.5" fill="var(--coin-bg)" />
        <circle
          cx="20"
          cy="20"
          r="15.5"
          fill="none"
          stroke="currentColor"
          strokeWidth=".8"
          opacity=".55"
        />
        <path d="M5 20h4M31 20h4" stroke="currentColor" strokeWidth="2" />
        {index === "usd" ? (
          <path
            d="M25 15c0-5-10-5-10 0 0 6 10 4 10 10 0 5-10 5-10 0m5-16v22"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.3"
            strokeLinecap="round"
          />
        ) : (
          <text
            x="20"
            y="26"
            fill="currentColor"
            textAnchor="middle"
            fontSize="17"
            fontWeight="700"
          >
            {assets[index].letter}
          </text>
        )}
      </svg>
    </span>
  );
}
export function SourceName({
  index,
  short = false,
}: {
  index: SourceIndex | "usd";
  short?: boolean;
}) {
  return (
    <div className="source-name">
      <SourceMark index={index} />
      <span>
        {index === "usd"
          ? short
            ? "Test USD"
            : "FolioCash Test USD"
          : short
            ? assets[index].short
            : assets[index].name}
      </span>
    </div>
  );
}
export function Credit() {
  return (
    <a
      className="credit"
      href="https://www.coingecko.com/en/api"
      rel="noopener noreferrer"
      target="_blank"
    >
      Data provided by CoinGecko
      <ArrowUpRight />
    </a>
  );
}
export function RequiredWallet() {
  const { ready, account, authenticated, delayed, configured, walletOnly } =
    useWallet();
  if (!configured)
    return (
      <section className="panel inset stack">
        <h2>Explore a completed mandate</h2>
        <p>
          Wallet access is off in this preview. See what sold, what the wallet
          received and what the owner could take back.
        </p>
        <div className="row wrap">
          <Link href="/#receipt" prefetch={false} className="btn primary">
            View the sale receipt
          </Link>
          <Link href="/evidence#recovery" className="text-link">
            Independent recovery <ArrowUpRight />
          </Link>
        </div>
      </section>
    );
  if (!ready && !delayed) return <Loading label="Checking your wallet" />;
  if (account) return null;
  return (
    <section className="panel inset stack">
      <h2>
        {delayed
          ? "Wallet connection delayed"
          : authenticated
            ? "Choose your wallet"
            : "Sign in to see your mandates"}
      </h2>
      <p>
        {delayed
          ? "Reload to retry sign-in. "
          : "Use the Solana wallet that funded the mandate. "}
        {walletOnly
          ? "You can view vault balances and sale receipts here."
          : "You can cancel and recover directly on devnet if the planner is unavailable."}
      </p>
      <div className="row wrap">
        <WalletButton />
        <Link href="/evidence#recovery" className="text-link">
          Independent recovery <ArrowUpRight />
        </Link>
      </div>
    </section>
  );
}
export function Loading({ label }: { label: string }) {
  return (
    <div role="status" aria-busy="true" className="loading">
      <span>{label}…</span>
      <i />
      <i />
      <i />
    </div>
  );
}
export function HowItWorks() {
  const { walletOnly } = useWallet();
  const [open, set] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => set(true)}
        className="btn bare help-btn"
      >
        <CircleHelp />
        How it works
      </button>
      {open && (
        <Dialog title="How FolioCash works" close={() => set(false)}>
          <div className="stack">
            <div>
              <h3>Choose a cash target</h3>
              <p>
                You’re asking for additional FolioCash Test USD. Existing cash
                stays separate. Devnet assets have no dollar backing or
                redemption value.
              </p>
            </div>
            {walletOnly ? (
              <div>
                <h3>Check your wallet</h3>
                <p>
                  Sign in to view your devnet balances, mandates and sale
                  receipts. You can save a draft on this device. Live quotes,
                  funding and sales are paused.
                </p>
              </div>
            ) : (
              <>
                <div>
                  <h3>Set the sale limits</h3>
                  <p>
                    After sign-in, choose which holdings to protect. For each
                    permitted asset, set a maximum sale and the minimum Test USD
                    per token. Compare plans at current pool prices.
                  </p>
                </div>
                <div>
                  <h3>Approve the mandate</h3>
                  <p>
                    Review the fixed terms before your wallet opens. Approval
                    moves only the allowed quantities to dedicated vaults. A
                    planner can submit qualifying trades until the target,
                    cancellation or expiry.
                  </p>
                </div>
                <div>
                  <h3>Track receipts and recover</h3>
                  <p>
                    New proceeds go to the recipient you choose. After
                    completion, expiry or cancellation, only you can recover the
                    remaining tokens from each vault.
                  </p>
                </div>
              </>
            )}
            <Link
              href="/evidence"
              onClick={() => set(false)}
              className="text-link"
            >
              View the evidence and limitations <ArrowUpRight />
            </Link>
          </div>
        </Dialog>
      )}
    </>
  );
}
export function Stage({ progress }: { progress: Progress }) {
  return (
    <div className="progress-line">
      <div className="row wrap">
        <span
          className={
            "tag " +
            (progress.stage === "confirmed" || progress.stage === "finalized"
              ? "positive"
              : progress.stage === "failed"
                ? "danger"
                : "warning")
          }
        >
          {progress.stage}
        </span>
        {"signature" in progress && progress.signature && (
          <TxLink signature={progress.signature} />
        )}
        {"slot" in progress && progress.slot && (
          <small>Slot {progress.slot}</small>
        )}
      </div>
      {"error" in progress && <p>{progress.error.message}</p>}
    </div>
  );
}
