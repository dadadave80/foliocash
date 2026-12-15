"use client";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import type { MandateView, Portfolio } from "@foliocash/contracts";
import { api, sameDeployment } from "../lib/api";
import { checkSelected, type Account } from "../lib/session";
import { positiveDifference, shorten, units } from "../lib/format";
import { browserRpc, phase, readPosition } from "../lib/owner/chain";
import { BrowserJournal } from "../lib/owner/journal";
import { addressOf } from "../lib/owner/orders";
import { useResource } from "../lib/useResource";
import { Address } from "./Shell";

export function MandateSummary({ portfolio }: { portfolio: Portfolio }) {
  const { owner, mandates, unixTimestamp } = portfolio;
  const byAddress = new Map(mandates.map((m) => [m.address, m]));
  // Account discovery has no creation order. The journal orders addresses
  // only. All amounts and status come from the verified owner portfolio.
  const recent = useResource(
    mandates.length > 1 ? [owner, ...byAddress.keys()].join(":") : null,
    async () => {
      for (const { action, stage } of await new BrowserJournal().list(owner)) {
        if (
          action.kind !== "create" ||
          stage === "failed" ||
          stage === "lapsed"
        )
          continue;
        const address = addressOf(action);
        if (byAddress.has(address)) return address;
      }
      return null;
    },
    "Local transaction history is unavailable.",
  );
  const m =
    mandates.length === 1
      ? mandates[0]
      : recent.data && byAddress.get(recent.data);
  if (!m) {
    if (recent.loading) return null;
    return (
      <section className="panel mandate-summary row wrap between">
        <strong>{mandates.length} mandates for this wallet</strong>
        <Link href="/portfolio" className="text-link">
          View all mandates <ArrowRight />
        </Link>
      </section>
    );
  }
  return <Summary m={m} unixTimestamp={unixTimestamp} />;
}

// Closing the tab can also outlast the service. Use the saved address only
// as a lookup hint and authenticate every amount again against the program.
export function DirectSummary({ account }: { account: Account }) {
  const latest = useResource(
    account.address,
    async () => {
      const rows = await new BrowserJournal().list(account.address);
      if (!rows.some((row) => row.action.kind === "create")) return null;
      const config = await api.config();
      for (const { action, stage, slot } of rows) {
        if (
          action.kind !== "create" ||
          stage === "failed" ||
          stage === "lapsed" ||
          !sameDeployment(config, action.config)
        )
          continue;
        checkSelected(account);
        const position = await readPosition(
          browserRpc(),
          config,
          account.address,
          addressOf(action),
          slot ?? undefined,
        );
        checkSelected(account);
        return position;
      }
      return null;
    },
    "Open Mandates to look up your receipt directly.",
    30_000,
  );
  return latest.data ? (
    <Summary
      m={latest.data.mandate}
      unixTimestamp={latest.data.unixTimestamp}
      direct
    />
  ) : null;
}

function Summary({
  m,
  unixTimestamp,
  direct = false,
}: {
  m: MandateView;
  unixTimestamp: string;
  direct?: boolean;
}) {
  const state = phase(m, unixTimestamp);
  const { raised } = m.accounting;
  const surplus = positiveDifference(raised, m.terms.target);
  return (
    <section
      className="panel mandate-summary row wrap between"
      aria-label="Mandate progress"
    >
      <div className="row wrap" aria-live="polite" aria-atomic="true">
        <strong>
          {units(raised)} of {units(m.terms.target)} Test USD raised
        </strong>
        <span className={"tag " + (state === "completed" ? "positive" : "")}>
          {state}
        </span>
        {surplus !== "0" && (
          <span className="help">
            Includes {units(surplus)} Test USD surplus
          </span>
        )}
        {direct && <span className="help">Read directly from devnet</span>}
        {m.recipient !== m.owner && (
          <span className="help">
            Recipient <Address value={m.recipient} label="cash recipient" />
          </span>
        )}
      </div>
      <Link href={"/mandates/" + m.address} className="text-link">
        View mandate {shorten(m.address)} <ArrowRight />
      </Link>
    </section>
  );
}
