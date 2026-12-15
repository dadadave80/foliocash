"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ArrowRight, Plus, RefreshCw } from "lucide-react";
import { AddressSchema, type MandateView } from "@foliocash/contracts";
import { api, assertSameDeployment } from "../lib/api";
import { deadline, positiveDifference, shorten, units } from "../lib/format";
import { browserRpc, discoverMandates, phase } from "../lib/owner/chain";
import { checkSelected, type Account } from "../lib/session";
import { useResource } from "../lib/useResource";
import { Loading, Notice, PageHeading, RequiredWallet } from "./Common";
import { OwnerActivity, useJournal } from "./OwnerActivity";
import { useWallet } from "./PrivyProvider";

function Lookup() {
  const [address, set] = useState(""),
    [issue, setIssue] = useState(false);
  const router = useRouter();
  return (
    <section className="panel inset stack">
      <h2>Open a mandate</h2>
      <p>
        Enter its address to read the vaults directly from devnet, even when the
        planner is offline.
      </p>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          const a = AddressSchema.safeParse(address.trim());
          if (a.success) router.push("/mandates/" + a.data);
          else setIssue(true);
        }}
      >
        <div className="field">
          <label htmlFor="lookup">Mandate address</label>
          <div className="input">
            <input
              id="lookup"
              value={address}
              required
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={issue}
              aria-describedby={issue ? "invalid-address" : undefined}
              placeholder="Solana address"
              onChange={(e) => {
                set(e.currentTarget.value);
                setIssue(false);
              }}
            />
          </div>
          {issue && (
            <p role="alert" id="invalid-address" className="error-text">
              Enter a valid Solana address.
            </p>
          )}
        </div>
        <button type="submit" className="btn secondary">
          Open mandate
          <ArrowRight />
        </button>
      </form>
      <Link href="/evidence#recovery" className="text-link">
        Independent recovery <ArrowRight />
      </Link>
    </section>
  );
}

function RecordLink({ m, time }: { m: MandateView; time?: string }) {
  const state = time
    ? phase(m, time)
    : m.accounting.lifecycle === "active"
      ? "Check expiry"
      : m.accounting.lifecycle;
  const raised = units(m.accounting.raised);
  const shortfall = units(
    positiveDifference(m.terms.target, m.accounting.raised),
  );
  return (
    <Link href={"/mandates/" + m.address} className="record-link">
      <div className="row between wrap">
        <strong>{units(m.terms.target)} Test USD target</strong>
        <span
          className={
            "tag " +
            (state === "completed"
              ? "positive"
              : state === "active"
                ? ""
                : "neutral")
          }
        >
          {state}
        </span>
      </div>
      {state === "completed" ? (
        <p>
          {raised} Test USD paid to{" "}
          {m.recipient === m.owner ? "your wallet" : shorten(m.recipient)}. No
          claim needed.
        </p>
      ) : (
        <p>
          {raised} raised · {shortfall} Test USD{" "}
          {state === "active" ? "left to raise" : "short of target"}
        </p>
      )}
      <div className="row between wrap">
        <span>
          {m.terms.mode === "patient" ? "Patient" : "Complete only"} ·{" "}
          {shorten(m.address)}
        </span>
        <span>Deadline {deadline(m.terms.expiresAtUnixSeconds)}</span>
      </div>
      <span className="text-link">
        {m.accounting.raised === "0"
          ? "View mandate"
          : "View receipts and vaults"}
        <ArrowRight />
      </span>
    </Link>
  );
}
function Records({ account }: { account: Account }) {
  const { walletOnly } = useWallet();
  const history = useJournal(account);
  const records = useResource(
    account.address,
    async () => {
      const config = await api.config();
      const p = walletOnly
        ? null
        : await api.portfolio(account).catch(() => null);
      checkSelected(account);
      if (p) {
        assertSameDeployment(config, p.config);
        return { p, mandates: p.mandates };
      }
      return {
        p: null,
        mandates: await discoverMandates(browserRpc(), config, account.address),
      };
    },
    "The list is unavailable. Enter a mandate address or try independent recovery.",
    30_000,
  );
  const data = records.data;
  return (
    <div className="planner-layout">
      <div className="stack">
        <section className="panel inset stack">
          <div className="row between wrap">
            <h2>Your mandates</h2>
            <button
              className="btn bare small"
              type="button"
              onClick={records.refresh}
              disabled={records.pending}
            >
              <RefreshCw />
              Refresh
            </button>
          </div>
          {records.loading && <Loading label="Reading mandates" />}
          {records.error && <Notice>{records.error}</Notice>}
          {data && !data.p && !walletOnly && (
            <Notice>
              The service is unavailable. Showing devnet accounts. Open a
              mandate to check expiry and recover.
            </Notice>
          )}
          {data?.p && !data.p.health.ready && (
            <Notice>
              {data.p.health.reason ?? "The planner is paused."} Open a mandate
              to check its vaults and available actions.
            </Notice>
          )}
          {data && (
            <div>
              {data.mandates.length ? (
                data.mandates.map((m) => (
                  <RecordLink
                    m={m}
                    time={data.p?.unixTimestamp}
                    key={m.address}
                  />
                ))
              ) : walletOnly ? (
                <p>No mandates found for this wallet on Solana devnet.</p>
              ) : (
                <p>
                  No mandates found for this wallet. After you fund one, track
                  your new cash and recover unused tokens here.
                </p>
              )}
            </div>
          )}
          {data?.p && (
            <p className="help">
              Wallet cash · {units(data.p.settlement)} FolioCash Test USD at
              slot {data.p.contextSlot}. Each mandate tracks its own new
              proceeds separately.
            </p>
          )}
        </section>
        <OwnerActivity account={account} history={history} showAddress />
      </div>
      <Lookup />
    </div>
  );
}
export function Portfolio() {
  const { account, walletOnly } = useWallet();
  return (
    <>
      <PageHeading
        title="Mandates"
        description={
          walletOnly
            ? "Check your devnet receipts, sale limits and vault balances."
            : "Track new cash receipts, review your limits and return unused tokens."
        }
      >
        <Link href="/planner" className="btn primary">
          <Plus />
          {walletOnly ? "New draft" : "New request"}
        </Link>
      </PageHeading>
      {account ? (
        <Records key={account.address} account={account} />
      ) : (
        <RequiredWallet />
      )}
    </>
  );
}
