import { useState, type ReactNode } from "react";
import Link from "next/link";
import {
  ArrowUpRight,
  ChevronDown,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import {
  SOURCE_INDICES,
  type DevnetConfig,
  type MandateStatus,
  type RegistryView,
} from "@foliocash/contracts";
import { deriveAta } from "@foliocash/sdk";
import type { ChainPosition } from "../lib/owner/chain";
import type { RequestView, Transaction } from "../lib/requestView";
import { accountURL, assets, shorten } from "../lib/format";
import { dash, minimumPrice, timestamp } from "../lib/requestFormat";
import { Disclosure, SourceName } from "./Common";
import { CopyButton, TxLink } from "./Shell";
import type { SaleChecks } from "./RequestStatement";

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}
function AddressRow({
  label,
  value,
  name,
}: {
  label: string;
  value: string;
  name?: string;
}) {
  return (
    <Row label={label}>
      <a href={accountURL(value)} target="_blank" rel="noopener noreferrer">
        {value}
      </a>
      <CopyButton
        label={name ?? label.toLowerCase() + " address"}
        text={value}
      />
    </Row>
  );
}

function Transactions({ rows }: { rows: Transaction[] }) {
  if (!rows.length) return <p>{dash}</p>;
  return (
    <div
      className="request-scroll"
      role="region"
      aria-label="Transactions"
      tabIndex={0}
    >
      <table className="request-transactions">
        <thead>
          <tr>
            <th scope="col">Transaction</th>
            <th scope="col">Signature</th>
            <th scope="col">Slot</th>
            <th scope="col">Confirmation</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((tx) => (
            <tr key={tx.signature}>
              <th scope="row">{tx.label}</th>
              <td>
                <span>
                  <TxLink signature={tx.signature} />
                  <CopyButton
                    label={"signature " + shorten(tx.signature)}
                    text={tx.signature}
                  />
                </span>
              </td>
              <td>{tx.slot}</td>
              <td>
                <span className="request-confirmation">{tx.confirmation}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Tokens({
  position,
  registry,
}: {
  position: ChainPosition;
  registry: RegistryView;
}) {
  const m = position.mandate;
  return (
    <section className="request-tokens">
      <h3>Tokens</h3>
      {SOURCE_INDICES.map((i) => {
        const floor = m.terms.floors[i],
          name = assets[i].short;
        const fraction = floor.num + "/" + floor.den;
        const mint = registry.sources[i].mint;
        return (
          <div key={i}>
            <SourceName short index={i} />
            <dl>
              <AddressRow
                label="Mint"
                name={name + " mint address"}
                value={mint}
              />
              <AddressRow
                label="Vault"
                name={name + " vault address"}
                value={deriveAta(m.address, mint)}
              />
              {m.terms.caps[i] !== "0" && (
                <>
                  <Row label="Minimum price">
                    {minimumPrice(floor, 6)} Test USD per {name}
                  </Row>
                  <Row label="Exact fraction">
                    <span>{fraction}</span>
                    <CopyButton
                      label={name + " exact fraction"}
                      text={fraction}
                    />
                  </Row>
                </>
              )}
            </dl>
          </div>
        );
      })}
      <div>
        <SourceName short index="usd" />
        <dl>
          <AddressRow
            label="Mint"
            name="Test USD mint address"
            value={registry.settlementMint}
          />
        </dl>
      </div>
    </section>
  );
}

function Markets({ registry: r }: { registry: RegistryView }) {
  return (
    <section>
      <h3>Program and markets</h3>
      <dl>
        <AddressRow label="Program" value={r.programAddress} />
        <AddressRow label="Registry" value={r.address} />
        <Row label="Registry hash">
          <span>{r.registryHash}</span>
          <CopyButton label="registry hash" text={r.registryHash} />
        </Row>
        <AddressRow label="Raydium CPMM" value={r.cpmmProgram} />
        {SOURCE_INDICES.map((i) => (
          <AddressRow
            key={i}
            label={assets[i].short + " pool"}
            value={r.sources[i].pool}
          />
        ))}
      </dl>
    </section>
  );
}

export function RequestDetails({
  view,
  position,
  config,
  service,
  error,
  pending,
  refresh,
  checks,
}: {
  view: RequestView;
  position: ChainPosition;
  config: DevnetConfig;
  service: MandateStatus | null;
  error: string | null;
  pending: boolean;
  refresh: () => void;
  checks: SaleChecks;
}) {
  const [open, setOpen] = useState(false);
  const { mandate: m } = position;
  const health = service?.health;
  const plural = m.accounting.sequence !== "1";
  return (
    <section className="request-details" aria-labelledby="details-title">
      <div className="details-heading">
        <h2 id="details-title">
          <button
            type="button"
            aria-expanded={open}
            aria-controls="details-body"
            onClick={() => setOpen(!open)}
          >
            <ChevronDown aria-hidden />
            Technical details
          </button>
        </h2>
        <span>Every sale is public on Solana devnet</span>
        <div>
          {view.sold &&
            (checks.verified || checks.finalized ? (
              <span role="status" className="receipt-verified">
                <ShieldCheck aria-hidden />
                {checks.finalized
                  ? "Finalized sales verified on devnet"
                  : plural
                    ? "Receipts checked against devnet history"
                    : "Receipt checked against devnet history"}
              </span>
            ) : (
              checks.verify && (
                <button
                  className="receipt-check"
                  type="button"
                  disabled={checks.checking}
                  onClick={checks.verify}
                >
                  {checks.checking
                    ? "Verifying…"
                    : plural
                      ? "Verify receipts"
                      : "Verify receipt"}
                  <ShieldCheck aria-hidden />
                </button>
              )
            ))}
          {open && (
            <button
              type="button"
              className="request-quiet"
              disabled={pending}
              onClick={refresh}
            >
              <RefreshCw aria-hidden />
              Refresh page
            </button>
          )}
        </div>
      </div>
      {checks.issue && (
        <p role="alert" className="error-text">
          {checks.issue}
        </p>
      )}
      <div id="details-body" hidden={!open}>
        {open && (
          <div className="detail-columns">
            <div>
              <section>
                <h3>This request</h3>
                <dl>
                  <AddressRow label="Mandate account" value={m.address} />
                  <AddressRow label="Owner" value={m.owner} />
                  <AddressRow label="Recipient" value={m.recipient} />
                  <AddressRow
                    label="Recipient account"
                    value={m.recipientAta}
                  />
                  <AddressRow label="Authorized planner" value={m.planner} />
                  <Row label="Account read at slot">{position.contextSlot}</Row>
                </dl>
              </section>
              <section>
                <h3>Transactions</h3>
                <Transactions rows={view.transactions} />
                {view.transactions.some((tx) => tx.time !== null) && (
                  <p className="event-source">
                    Times and durations use wallet and planner records. Solana
                    confirms the transactions by slot.
                  </p>
                )}
                {checks.showRecorded && (
                  <button
                    type="button"
                    className="receipt-check"
                    onClick={checks.showRecorded}
                  >
                    Show planner history
                  </button>
                )}
                {view.sold && checks.direct && !checks.finalized && (
                  <button
                    type="button"
                    className="receipt-check"
                    disabled={checks.checking}
                    onClick={checks.direct}
                  >
                    Check sales directly on devnet
                  </button>
                )}
              </section>
              <section>
                <h3>FolioCash service</h3>
                <dl>
                  <Row label="Planner">
                    {m.planner !== config.planner
                      ? "Different planner"
                      : health?.ready
                        ? "Ready"
                        : (health?.reason ?? error ?? "Paused")}
                  </Row>
                  <Row label="Worker heartbeat">
                    {timestamp(health?.heartbeatAt ?? null)}
                  </Row>
                  <Row label="Last chain read">
                    {timestamp(health?.lastChainAt ?? null)}
                  </Row>
                  <Row label="Last price update">
                    {timestamp(health?.lastReferenceAt ?? null)}
                  </Row>
                  <Row label="Last sale, all requests">
                    {timestamp(health?.lastFillAt ?? null)}
                  </Row>
                  <Row label="Starter tokens">
                    {health?.grantService ?? dash}
                  </Row>
                </dl>
              </section>
              <Markets registry={config.registry} />
            </div>
            <div>
              <Tokens position={position} registry={config.registry} />
              <section>
                <h3>Recover without FolioCash</h3>
                <Link href="/evidence#recovery">
                  CLI instructions <ArrowUpRight aria-hidden />
                </Link>
              </section>
              {service?.lastObservation && (
                <Disclosure title="Last planner message">
                  <p>{service.lastObservation}</p>
                </Disclosure>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
