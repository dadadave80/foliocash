"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, useId, type ReactNode } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Info,
  LogOut,
  Moon,
  Sun,
  Wallet,
  X,
} from "lucide-react";
import { useWallet, WalletProvider } from "./PrivyProvider";
import { accountURL, shorten, signatureURL } from "../lib/format";

export function Dialog({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    id = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => {
      dialog.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.currentTarget === e.target) close();
      }}
    >
      <div className="dialog-content">
        <div className="row between">
          <h2 id={id}>{title}</h2>
          <button
            className="icon-btn"
            type="button"
            aria-label="Close"
            onClick={close}
          >
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
export function CopyButton({
  text,
  label,
  chip = false,
}: {
  text: string;
  label: string;
  chip?: boolean;
}) {
  const [state, set] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state !== "idle") {
      const timer = setTimeout(() => set("idle"), 2500);
      return () => clearTimeout(timer);
    }
  }, [state]);
  return (
    <button
      className={chip ? "request-chip" : "icon-btn compact"}
      type="button"
      aria-label={
        (state === "idle"
          ? "Copy " + label
          : state === "copied"
            ? "Copied " + label
            : "Copy failed") + (chip ? " " + shorten(text) : "")
      }
      title={state === "idle" ? "Copy " + label : state}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          set("copied");
        } catch {
          set("failed");
        }
      }}
    >
      {chip && shorten(text)}
      {state === "copied" ? (
        <Check aria-hidden />
      ) : state === "failed" ? (
        <X aria-hidden />
      ) : (
        <Copy aria-hidden />
      )}
    </button>
  );
}
export function Address({
  value,
  label = "address",
  full = false,
}: {
  value: string;
  label?: string;
  full?: boolean;
}) {
  return (
    <span className="address">
      <a
        className="address-link"
        href={accountURL(value)}
        title={value}
        target="_blank"
        rel="noopener noreferrer"
      >
        <span>{full ? value : shorten(value)}</span>
        <ArrowUpRight />
        <span className="sr-only">Open {label} on Solana Explorer</span>
      </a>
      <CopyButton label={label} text={value} />
    </span>
  );
}
export function TxLink({ signature }: { signature: string }) {
  return (
    <a
      className="text-link"
      href={signatureURL(signature)}
      target="_blank"
      rel="noopener noreferrer"
      title={signature}
    >
      {shorten(signature)}
      <ExternalLink />
      <span className="sr-only">View devnet transaction</span>
    </a>
  );
}
export function Logo() {
  return (
    <Link
      className="brand"
      href="/"
      prefetch={false}
      aria-label="FolioCash home"
    >
      <svg width="35" height="35" viewBox="0 0 40 40" aria-hidden="true">
        <path fill="var(--brand)" d="M6 5a2 2 0 0 1 2-2h28l-6 9H16v14L6 36z" />
        <path fill="var(--brand-two)" d="M19 15h13l-6 9h-7zm-3 13v9H7z" />
      </svg>
      FolioCash
    </Link>
  );
}
export function ThemeToggle() {
  return (
    <button
      type="button"
      className="icon-btn theme-toggle"
      title="Switch color theme"
      onClick={() => {
        const el = document.documentElement;
        const dark = getComputedStyle(el).colorScheme === "dark";
        const next = dark ? "light" : "dark";
        el.dataset.theme = next;
        try {
          localStorage.setItem("foliocash.theme", next);
        } catch {
          /* The theme remains active on this page. */
        }
      }}
    >
      <span className="for-light">
        <Moon />
        <span className="sr-only">Switch to dark mode</span>
      </span>
      <span className="for-dark">
        <Sun />
        <span className="sr-only">Switch to light mode</span>
      </span>
    </button>
  );
}
export function WalletButton({
  label = "Sign in",
  kind = "primary",
}: {
  label?: string;
  kind?: string;
}) {
  const {
    configured,
    ready,
    delayed,
    authenticated,
    account,
    login,
    logout,
    reconnect,
    select,
    choices,
  } = useWallet();
  const [show, setShow] = useState(false);
  const [error, setError] = useState(false);
  return (
    <>
      <button
        type="button"
        className={"btn " + kind + (account ? " connected" : "")}
        disabled={!ready && !delayed}
        onClick={() => {
          if (delayed) {
            window.location.reload();
            return;
          }
          setError(false);
          if (configured && !authenticated) login();
          else setShow(true);
        }}
      >
        {configured ? <Wallet /> : <Info />}
        {!configured
          ? "Preview"
          : !ready
            ? delayed
              ? "Reload"
              : "Loading…"
            : account
              ? shorten(account.address, 4)
              : authenticated
                ? "Choose wallet"
                : label}
        {account && <ChevronDown />}
      </button>
      {show && (
        <Dialog
          title={configured ? "Operating wallet" : "About this preview"}
          close={() => setShow(false)}
        >
          {!configured ? (
            <div className="stack">
              <p>
                You can save a cash target in this browser and inspect a
                completed devnet sale. Sign-in, live quotes and automatic sales
                are off here. No funds move when you save a draft.
              </p>
              <Link
                className="text-link"
                href="/#receipt"
                prefetch={false}
                onClick={() => setShow(false)}
              >
                See how one wallet received 100 Test USD <ArrowUpRight />
              </Link>
              <Link
                className="text-link"
                href="/evidence#recovery"
                onClick={() => setShow(false)}
              >
                View independent recovery instructions <ArrowUpRight />
              </Link>
              <button
                className="btn primary"
                type="button"
                onClick={() => setShow(false)}
              >
                Back to FolioCash
              </button>
            </div>
          ) : (
            <div className="stack">
              {choices.length === 0 && (
                <p>
                  No linked Solana wallet is ready. Reconnect your wallet or
                  sign out and sign in with the intended wallet.
                </p>
              )}
              {choices.map((choice) => (
                <div className="wallet-choice" key={choice.address}>
                  <span className="row between">
                    <strong>{choice.name}</strong>
                    {choice.address === account?.address ? (
                      <span className="tag positive">Selected</span>
                    ) : (
                      <button
                        className="btn secondary small"
                        type="button"
                        onClick={() => {
                          select(choice.address);
                          setShow(false);
                        }}
                      >
                        Use this wallet
                      </button>
                    )}
                  </span>
                  <Address value={choice.address} label="wallet" full />
                </div>
              ))}
              <button
                className="btn secondary"
                type="button"
                onClick={() => {
                  setShow(false);
                  reconnect();
                }}
              >
                Reconnect a linked wallet
              </button>
              <button
                className="btn bare"
                type="button"
                onClick={async () => {
                  try {
                    await logout();
                    setShow(false);
                  } catch {
                    setError(true);
                  }
                }}
              >
                <LogOut /> Sign out
              </button>
              {error && (
                <p role="alert">Sign-out failed. Refresh and try again.</p>
              )}
            </div>
          )}
        </Dialog>
      )}
    </>
  );
}

// The public homepage works without booting an identity or wallet provider.
export function AppFrame({ children }: { children: ReactNode }) {
  const path = usePathname();
  if (path === "/") return children;
  return (
    <WalletProvider>
      <Shell>{children}</Shell>
    </WalletProvider>
  );
}

const nav = [
  ["/planner", "Planner"],
  ["/portfolio", "Mandates"],
  ["/evidence", "Evidence"],
] as const;
export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const request = path.startsWith("/mandates/") && path !== "/mandates/new";
  const active =
    path === "/planner" || path === "/mandates/new"
      ? "/planner"
      : path === "/evidence"
        ? path
        : "/portfolio";
  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="frame bar-inner">
          <Logo />
          <nav aria-label="Main navigation">
            {nav.map(([href, label]) => (
              <Link
                key={href}
                href={href}
                aria-current={href === active ? "page" : undefined}
              >
                {request && href === "/portfolio" ? "Requests" : label}
              </Link>
            ))}
          </nav>
          <div className="row header-actions">
            <span className="network">
              <svg
                width="14"
                height="14"
                viewBox="0 0 18 16"
                aria-hidden="true"
                fill="currentColor"
              >
                <path d="M3 1h14l-3 3H0zM0 6.5h14l3 3H3zM3 12h14l-3 3H0z" />
              </svg>
              <span>
                <span className="network-name">Solana </span>Devnet
              </span>
            </span>
            <ThemeToggle />
            <WalletButton />
          </div>
        </div>
      </header>
      <main className="frame" id="main">
        {children}
      </main>
      <footer className="frame footer">
        <span>Solana devnet · Test tokens have no cash value.</span>
        <div className="row">
          <Link href="/evidence#recovery">
            {request ? "Return to wallet" : "Owner recovery"}
          </Link>
          <Link href="/evidence#status">Service status</Link>
        </div>
      </footer>
    </>
  );
}
