import { SOURCE_INDICES, type DevnetConfig } from "@foliocash/contracts";
import Link from "next/link";
import { assets } from "../lib/format";
import { Credit, SourceName } from "./Common";
import { WalletButton, Address } from "./Shell";
import { useWallet } from "./PrivyProvider";

// A closed folio with the three source leaves, redrawn in the same line language as the mark.
function Folio() {
  return (
    <svg
      className="folio-art"
      aria-hidden="true"
      viewBox="0 0 208 136"
      fill="none"
    >
      <g
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      >
        <path
          opacity=".32"
          strokeDasharray="2 5"
          d="M42 93C14 79 25 39 53 27c36-19 97-17 121 5 15 14 17 39-2 54-21 17-83 36-130 7Z"
        />
        <path d="M47 35h10m-5-5v10m106 54h10m-5-5v10m5-75h6m-3-3v6M32 91h6m-3-3v6" />
        <path
          d="M59 52a6 6 0 0 1 6-6h21l11 10h43a6 6 0 0 1 6 6v41H59z"
          fill="var(--art-deep)"
        />
        <path d="m74 59-3-24 57-9 6 47-57 9z" fill="var(--art-light)" />
        <path d="m80 57 6-30 56 10-6 35-57-10z" fill="var(--paper)" />
        <path d="m91 34 17 3m-18 3 35 6m-36-1 20 4" />
        <rect
          x="76"
          y="46"
          width="64"
          height="38"
          rx="3"
          fill="var(--art-light)"
        />
        <path d="M81 56a5 5 0 0 0 5-5h44a5 5 0 0 0 5 5v17H81z" />
        <circle cx="108" cy="64" r="9" fill="var(--paper)" />
        <path
          d="M59 53c0 4 3 6 7 6h79a6 6 0 0 1 6 6v37a6 6 0 0 1-6 6H65a6 6 0 0 1-6-6Z"
          fill="var(--art-mid)"
        />
        <path d="M67 66h75m-75 35h75" opacity=".6" strokeDasharray="2 3" />
        <path
          d="M136 76h17a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-17a7.5 7.5 0 0 1 0-15Z"
          fill="var(--paper)"
        />
        <circle cx="138" cy="83.5" r="2.5" fill="var(--art-deep)" />
        <path
          stroke="none"
          d="M75 73h19l-4 6H81v8l-6 6zm8 8h8l-4 6h-4zm-2 8v5h-6z"
          fill="currentColor"
        />
        <path d="M50 108h107m-117 0h4m117 0h7" opacity=".8" />
      </g>
    </svg>
  );
}
export function EmptyHoldings({ config }: { config: DevnetConfig | null }) {
  const { configured, delayed, walletOnly } = useWallet();
  return (
    <section className="panel holdings signed-out">
      <h2>Wallet holdings</h2>
      <div className="empty-wallet">
        <Folio />
        <div className="invitation">
          <h3>
            {!configured
              ? "Try a cash target"
              : delayed
                ? "Wallet connection delayed"
                : "See your holdings"}
          </h3>
          <p>
            {delayed
              ? "You can save a draft now. Reload to retry sign-in and see your holdings."
              : configured
                ? "Use email, Google, or an installed Phantom or Solflare wallet."
                : "This preview saves drafts on your device. Wallet sign-in, live quotes and sales are off."}
          </p>
          {walletOnly && !delayed && (
            <p>View your devnet tokens and past sales. New sales are paused.</p>
          )}
          {configured ? (
            <WalletButton label="Sign in" kind="secondary small" />
          ) : (
            <Link
              href="/#receipt"
              prefetch={false}
              className="btn secondary small"
            >
              See the 100 Test USD sale
            </Link>
          )}
        </div>
      </div>
      <div className="supported">
        <div className="row between">
          <h3>Supported assets</h3>
          <span className="help">Benchmark</span>
        </div>
        {SOURCE_INDICES.map((i) => (
          <div className="asset-row" key={i}>
            <SourceName index={i} />
            {config && (
              <Address
                label={assets[i].short + " mint"}
                value={config.registry.sources[i].mint}
              />
            )}
            <span className="reference">{assets[i].reference}</span>
          </div>
        ))}
        <div className="asset-row">
          <SourceName index="usd" />
          {config && (
            <Address
              value={config.registry.settlementMint}
              label="Test USD mint"
            />
          )}
          <span className="reference">Settlement</span>
        </div>
      </div>
      <div className="holding-footer">
        <Credit />
      </div>
    </section>
  );
}
