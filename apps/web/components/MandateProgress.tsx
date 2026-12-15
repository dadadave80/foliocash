"use client";
import Link from "next/link";
import { ArrowDown, ArrowLeft, ArrowRight, RefreshCw } from "lucide-react";
import {
  AddressSchema,
  SOURCE_INDICES,
  type DevnetConfig,
} from "@foliocash/contracts";
import { verifyMandate } from "@foliocash/sdk";
import { api } from "../lib/api";
import { deadline, positiveDifference, units } from "../lib/format";
import {
  browserRpc,
  readPosition,
  phase,
  type ChainPosition,
} from "../lib/owner/chain";
import { unresolved } from "../lib/owner/journal";
import type { Account } from "../lib/session";
import { useResource } from "../lib/useResource";
import { Attempts, useAttempts } from "./Attempts";
import { RequestStatement } from "./RequestStatement";
import {
  Disclosure,
  Loading,
  Notice,
  PageHeading,
  RequiredWallet,
  SourceName,
} from "./Common";
import { OwnerActivity, useJournal } from "./OwnerActivity";
import { useWallet } from "./PrivyProvider";
import { RecoveryPanel, useReturnActions } from "./RecoveryPanel";
import { ServiceHealth } from "./ServiceHealth";
import { Address } from "./Shell";
import { Terms } from "./Terms";

function Cash({
  position,
  direct,
}: {
  position: ChainPosition;
  direct: boolean;
}) {
  const { mandate: m, contextSlot, unixTimestamp } = position;
  const { terms: t, accounting: a } = m,
    state = phase(m, unixTimestamp);
  const remaining = positiveDifference(t.target, a.raised),
    surplus = positiveDifference(a.raised, t.target);
  return (
    <section className="panel inset stack">
      <div className="row wrap between">
        <h2>New cash receipts</h2>
        <span className={"tag " + (state === "completed" ? "positive" : "")}>
          {state}
        </span>
      </div>
      <div className="stack tight">
        <div className="cash-progress">
          <strong>{units(a.raised)}</strong> of {units(t.target)} Test USD
        </div>
        <div className="receipt-bar" aria-hidden="true">
          <span
            style={{
              width: String((BigInt(a.raised) * 100n) / BigInt(t.target)) + "%",
            }}
          />
        </div>
        {state === "completed" && (
          <p>
            {m.recipient === m.owner ? "Your wallet" : "The recipient wallet"}{" "}
            received the proceeds directly. Sales have stopped. No claim needed.
          </p>
        )}
        {a.raised !== "0" && (
          <a className="text-link" href="#receipts">
            View sale receipts <ArrowDown />
          </a>
        )}
      </div>
      <dl className="pairs">
        {m.recipient !== m.owner && (
          <div>
            <dt>Cash recipient</dt>
            <dd>
              <Address value={m.recipient} label="cash recipient" full />
            </dd>
          </div>
        )}
        <div>
          <dt>Shortfall</dt>
          <dd>{units(remaining)} Test USD</dd>
        </div>
        <div>
          <dt>Surplus</dt>
          <dd>
            {units(surplus)} of {units(t.surplus)} Test USD
          </dd>
        </div>
        <div>
          <dt>Successful batches</dt>
          <dd>{a.sequence}</dd>
        </div>
        <div>
          <dt>Mode</dt>
          <dd>{t.mode === "patient" ? "Patient" : "Complete only"}</dd>
        </div>
        <div>
          <dt>Deadline</dt>
          <dd>{deadline(t.expiresAtUnixSeconds)}</dd>
        </div>
      </dl>
      <p>
        Only cash from this mandate’s sales counts. Starting balances, transfers
        and starter tokens are excluded.
      </p>
      <div className="help">
        {direct ? "Devnet account" : "Service snapshot"} · Slot {contextSlot} ·{" "}
        <Address value={m.address} label="mandate" />
      </div>
    </section>
  );
}
function Balances({ position }: { position: ChainPosition }) {
  const { mandate: m, vaults } = position;
  const active = phase(m, position.unixTimestamp) === "active";
  return (
    <section className="panel inset stack">
      <h2>
        {active ? "Remaining sale allowances" : "Vault balances and sales"}
      </h2>
      <p>
        {active
          ? "Extra deposits can change a vault’s balance. They never increase your approved cap. All allowances stop at completion, cancellation or expiry."
          : "Sales have stopped. Your unused cap is the approved limit minus tokens sold. See “In vault” for what you can recover, including any extra deposits."}
      </p>
      <div
        className="table-wrap vault-table"
        role="region"
        aria-label="Vault balances"
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th scope="col">Source</th>
              <th scope="col">Cap</th>
              <th scope="col">Sold</th>
              <th scope="col">Unused cap</th>
              <th scope="col">In vault</th>
            </tr>
          </thead>
          <tbody>
            {SOURCE_INDICES.map((i) => {
              const cap = m.terms.caps[i],
                sold = m.accounting.spent[i],
                v = vaults[i];
              return (
                <tr key={i}>
                  <th scope="row">
                    <SourceName index={i} short />
                  </th>
                  <td data-label="Cap">
                    {cap === "0" ? "Protected" : units(cap)}
                  </td>
                  <td data-label="Sold">{units(sold)}</td>
                  <td data-label="Unused cap">
                    {units(positiveDifference(cap, sold))}
                  </td>
                  <td data-label="In vault">
                    {v === null
                      ? "No account"
                      : v === "unavailable"
                        ? "Unknown"
                        : units(v)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
function LiveMandate({
  account,
  address,
  config,
}: {
  account: Account;
  address: string;
  config: DevnetConfig;
}) {
  const { walletOnly } = useWallet();
  const key = account.address + ":" + address;
  const history = useJournal(account, address);
  const create = history.data?.find((e) => e.action.kind === "create");
  const pending = create && unresolved(create);
  const fundingResolved =
    history.data &&
    (!create || create.stage === "confirmed" || create.stage === "finalized");
  const slot = history.data?.reduce(
    (max, e) => (e.slot && BigInt(e.slot) > BigInt(max) ? e.slot : max),
    "0",
  );
  const chain = useResource(
    key + ":" + (slot ?? "0"),
    () => readPosition(browserRpc(), config, account.address, address, slot),
    "Couldn’t read the mandate from public devnet. Refresh or try independent recovery.",
    12_000,
  );
  const status = useResource(
    walletOnly ? null : key,
    async () => {
      const data = await api.status(account, address);
      verifyMandate(data.mandate, config.registry);
      return data;
    },
    "The planner service is unavailable.",
    18_000,
  );
  const position = chain.data ?? (chain.error ? status.data : null);
  const attempts = useAttempts(account, position?.mandate, config.registry);
  function refresh() {
    history.refresh();
    status.refresh();
    chain.refresh();
    attempts.refresh();
  }
  const service = status.data;
  const state = position && phase(position.mandate, position.unixTimestamp);
  const active = state === "active";
  // A failed or unresolved attempt, expiry and cancellation still have the
  // full original diagnostics until those states have their own designs.
  const statement =
    !!chain.data &&
    (state === "completed" || (active && !pending)) &&
    !attempts.history?.some((a) => !a.receipt);
  const actions = useReturnActions(
    account,
    config,
    address,
    refresh,
    statement,
  );
  const dialog = !walletOnly && actions.dialog;
  if (position && statement) {
    return (
      <>
        {dialog}
        <RequestStatement
          account={account}
          config={config}
          position={position}
          service={service}
          actions={walletOnly ? undefined : actions}
          history={history}
          attempts={attempts}
          serviceError={status.error}
          refresh={refresh}
          pending={
            chain.pending ||
            status.pending ||
            history.pending ||
            attempts.pending
          }
        />
      </>
    );
  }
  return (
    <>
      {dialog}
      <OriginalHeading />
      <div className="stack">
        <div className="row wrap between">
          <Address full value={address} label="mandate" />
          <button
            type="button"
            className="btn secondary small"
            onClick={refresh}
            disabled={chain.pending}
          >
            <RefreshCw />
            Refresh mandate
          </button>
        </div>
        {!position ? (
          <div className="stack">
            {pending ? (
              <Notice tone="info">
                Your funding transaction is still pending. Wait for devnet
                confirmation before signing anything else.
              </Notice>
            ) : chain.error ? (
              <Notice>{chain.error}</Notice>
            ) : (
              <Loading label="Reading mandate and vaults" />
            )}
            <OwnerActivity account={account} history={history} />
            <Link href="/evidence#recovery" className="text-link">
              Independent recovery <ArrowRight />
            </Link>
          </div>
        ) : (
          <div className="planner-layout progress-layout">
            <div className="stack">
              {chain.data && active && fundingResolved && (
                <Notice tone="success">
                  Funding confirmed. You can close your browser. Return with
                  this wallet and open Mandates to check for new cash.
                </Notice>
              )}
              {!chain.data && (
                <Notice>
                  {chain.error} Showing the service’s last read. Owner
                  transactions require a fresh devnet check.
                </Notice>
              )}
              <Cash position={position} direct={!!chain.data} />
            </div>
            <div className="stack progress-actions">
              {active && service && !service.health.ready && (
                <Notice>
                  {service.health.reason ?? "The planner is paused."} Your
                  limits stay fixed while you wait.
                </Notice>
              )}
              {walletOnly ? (
                <Link className="text-link" href="/evidence#recovery">
                  Independent recovery <ArrowRight />
                </Link>
              ) : (
                <RecoveryPanel
                  actions={actions}
                  position={position}
                  entries={history.data ?? []}
                />
              )}
              {actions.issue && <Notice tone="danger">{actions.issue}</Notice>}
              <OwnerActivity account={account} history={history} />
              <section className="panel inset stack">
                <h2>Planner status</h2>
                {walletOnly ? (
                  <p>
                    Balances and receipts come directly from Solana devnet. New
                    sales are paused.
                  </p>
                ) : service ? (
                  <>
                    {service.lastObservation &&
                      (active ? (
                        <p>{service.lastObservation}</p>
                      ) : (
                        <Disclosure title="Last planner message">
                          <p>{service.lastObservation}</p>
                        </Disclosure>
                      ))}
                    <ServiceHealth health={service.health} />
                  </>
                ) : status.error ? (
                  <Notice>
                    {status.error} Check cash receipts and recover funds
                    directly from devnet.
                  </Notice>
                ) : (
                  <Loading label="Reading planner status" />
                )}
              </section>
            </div>
            <div className="stack">
              <Balances position={position} />
              <Attempts
                attempts={attempts}
                current={position.mandate}
                registry={config.registry}
              />
              <Terms config={config} params={position.mandate} />
            </div>
          </div>
        )}
      </div>
    </>
  );
}
function AccountProgress({
  account,
  address,
}: {
  account: Account;
  address: string;
}) {
  const cfg = useResource(
    "deployment",
    api.config,
    "The devnet deployment could not be loaded.",
  );
  if (cfg.loading) return <Loading label="Checking public configuration" />;
  if (!cfg.data)
    return (
      <section className="panel inset stack">
        <Notice>{cfg.error}</Notice>
        <div className="row wrap">
          <button type="button" className="btn secondary" onClick={cfg.refresh}>
            Try again
          </button>
          <Link className="text-link" href="/evidence#recovery">
            Independent recovery <ArrowRight />
          </Link>
        </div>
      </section>
    );
  return <LiveMandate account={account} address={address} config={cfg.data} />;
}
function OriginalHeading() {
  const { walletOnly } = useWallet();
  return (
    <PageHeading
      title="Mandate progress"
      description={
        walletOnly
          ? "Check sale receipts and the tokens left in each vault."
          : "Follow new proceeds and recover the tokens left in each vault."
      }
    >
      <Link href="/portfolio" className="btn secondary">
        <ArrowLeft />
        All mandates
      </Link>
    </PageHeading>
  );
}
export function MandateProgress({ address }: { address: string }) {
  const { account } = useWallet();
  const valid = AddressSchema.safeParse(address).success;
  if (valid && account)
    return (
      <AccountProgress
        key={account.address + ":" + address}
        account={account}
        address={address}
      />
    );
  return (
    <>
      <PageHeading
        title="Cash request"
        description="Check sales and the tokens left in each vault."
      >
        <Link href="/portfolio" className="btn secondary">
          <ArrowLeft />
          Requests
        </Link>
      </PageHeading>
      {valid ? (
        <RequiredWallet />
      ) : (
        <Notice tone="danger">
          Invalid request address. Open a request from your list.
        </Notice>
      )}
    </>
  );
}
