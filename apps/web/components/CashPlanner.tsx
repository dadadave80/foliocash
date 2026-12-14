"use client";
import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import type { DevnetConfig, PlanResponse } from "@foliocash/contracts";
import { api, assertSameDeployment, sameDeployment } from "../lib/api";
import {
  defaults,
  DraftSchema,
  LimitsSchema,
  initialLimits,
  readCash,
  mandateTerms,
  message,
  freshReferences,
  type Limits,
  type Draft,
} from "../lib/draft";
import { clearReview, prepareReview, readReview } from "../lib/review";
import { recipientWallet } from "../lib/owner/recipient";
import { useResource } from "../lib/useResource";
import { useWallet } from "./PrivyProvider";
import { PageHeading, HowItWorks, Loading, Notice } from "./Common";
import { EmptyHoldings } from "./EmptyHoldings";
import { CashRequestForm } from "./CashRequestForm";
import { PortfolioTable } from "./PortfolioTable";
import { PlanComparison } from "./PlanComparison";

const currentDraft = (address?: string) =>
  "foliocash.current." + (address || "visitor");

function Workspace() {
  const { ready, account, delayed } = useWallet();
  const router = useRouter();
  const [draft, setDraft] = useState<Draft>(defaults);
  const [limits, setLimits] = useState<Limits | null>(null);
  const [recipient, setRecipient] = useState<string | null>(null);
  const [issue, setIssue] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const recipientInitialized = useRef(false);
  const [comparison, setComparison] = useState<{
    plan: PlanResponse;
    config: DevnetConfig;
    recipient: string | null;
  } | null>(null);
  const pQuery = useResource(
    account?.address ?? null,
    () => api.portfolio(account!),
    "Couldn’t load balances for this wallet. Retry or check service status.",
    30_000,
  );
  const configQuery = useResource(
    account ? null : "launch-config",
    api.config,
    "Public deployment is still pending.",
  );
  const p = pQuery.data;
  const current =
    comparison &&
    p &&
    comparison.recipient === recipient &&
    sameDeployment(comparison.config, p.config);
  useEffect(() => {
    if (comparison && !current) {
      setComparison(null);
      setIssue(
        "The wallet or launch configuration changed. Compare plans again.",
      );
    }
  }, [comparison, current]);
  const key = p
    ? "foliocash.limits." + p.owner + "." + p.config.registry.registryHash
    : null;
  const currentLimits = p ? (limits ?? initialLimits(p)) : null;
  useEffect(() => {
    try {
      // A draft edited while disconnected is newer than this wallet's
      // earlier tab draft. Import cash terms only, once, on reconnect.
      const visitor = sessionStorage.getItem(currentDraft());
      const value =
        visitor ||
        (account
          ? sessionStorage.getItem(currentDraft(account.address))
          : null) ||
        localStorage.getItem("foliocash.draft");
      if (value) {
        const parsed = DraftSchema.safeParse(JSON.parse(value));
        if (parsed.success) {
          setDraft(parsed.data);
          if (account) {
            sessionStorage.setItem(
              currentDraft(account.address),
              JSON.stringify(parsed.data),
            );
            if (visitor) {
              recipientInitialized.current = true;
              try {
                readReview(account.address);
                clearReview();
              } catch {
                /* Never clear a different owner's pending review. */
              }
            }
          }
        }
      }
      if (account) sessionStorage.removeItem(currentDraft());
    } catch {
      /* An unsigned draft is optional. */
    }
  }, [account?.address]);
  useEffect(() => {
    if (!key) return;
    try {
      const parsed = LimitsSchema.safeParse(
        JSON.parse(sessionStorage.getItem(key) ?? "null"),
      );
      setLimits(parsed.success ? parsed.data : null);
    } catch {
      /* Keep the draft in memory. */
    }
  }, [key]);
  useEffect(() => {
    // A payee belongs only to the review being edited, never the saved
    // visitor draft, a new mandate, or a different operating wallet.
    if (!p || recipientInitialized.current) return;
    recipientInitialized.current = true;
    if (new URLSearchParams(window.location.search).get("edit") !== "mandate")
      return;
    try {
      const prior = readReview(p.owner);
      assertSameDeployment(prior.config, p.config);
      if (prior.params.recipient !== p.owner)
        setRecipient(prior.params.recipient);
    } catch {
      /* A missing prior review opens a new request. */
    }
  }, [p]);
  function editLimits(next: Limits) {
    invalidate();
    setLimits(next);
    try {
      if (key) sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* Keep the draft in memory. */
    }
  }
  function invalidate() {
    setComparison(null);
    setIssue(null);
  }
  function change(next: Draft) {
    invalidate();
    setDraft(next);
    try {
      sessionStorage.setItem(
        currentDraft(account?.address),
        JSON.stringify(next),
      );
    } catch {
      /* Keep the draft in memory. */
    }
  }
  async function compare() {
    invalidate();
    try {
      readCash(draft);
      if (!account) {
        change(draft);
        return;
      }
      if (!p || !currentLimits || working) return;
      recipientWallet(account.address, p.config, recipient);
      setWorking(true);
      // Freeze exactly the visible caps and floors. A balance refresh can invalidate
      // this draft but must not enlarge deposits or relax minima.
      editLimits(currentLimits);
      const updated = await api.portfolio(account);
      assertSameDeployment(p.config, updated.config);
      const terms = mandateTerms(draft, currentLimits, updated);
      const result = await api.plans(account, p.config, terms);
      setComparison({ plan: result, config: p.config, recipient });
    } catch (e) {
      setIssue(
        message(
          e,
          "The quote service is unavailable. Refresh the wallet and compare again.",
        ),
      );
    } finally {
      setWorking(false);
    }
  }
  function review() {
    if (!account || !p?.health.ready || !current || !comparison) return;
    try {
      prepareReview(
        account.address,
        comparison.config,
        comparison.plan.terms,
        comparison.recipient,
      );
      router.push("/mandates/new");
    } catch {
      setIssue(
        "Your browser couldn’t retain the review. Enable session storage and try again.",
      );
    }
  }
  return (
    <>
      <PageHeading
        title="Cash planner"
        description="Choose how much new cash to raise from your holdings."
      >
        <HowItWorks />
      </PageHeading>
      <div className="planner-layout">
        {(!ready && !delayed) || pQuery.loading ? (
          <section className="panel inset">
            <Loading label="Checking wallet holdings" />
          </section>
        ) : !account ? (
          <EmptyHoldings config={configQuery.data} />
        ) : p && currentLimits ? (
          <PortfolioTable
            p={p}
            limits={currentLimits}
            onChange={editLimits}
            busy={working}
            refresh={pQuery.refresh}
          />
        ) : (
          <section className="panel inset stack">
            <h2>Wallet holdings</h2>
            <Notice>{pQuery.error}</Notice>
            <div>
              <button
                className="btn secondary"
                type="button"
                onClick={pQuery.refresh}
              >
                Retry holdings
              </button>
            </div>
          </section>
        )}
        <CashRequestForm
          draft={draft}
          update={change}
          owner={account?.address}
          recipient={recipient}
          changeRecipient={(address) => {
            recipientInitialized.current = true;
            invalidate();
            setRecipient(address);
          }}
          busy={working}
          enabled={!account || (ready && !!p?.health.ready)}
          onSubmit={compare}
          error={issue}
        />
      </div>
      {current && comparison && p && (
        <PlanComparison
          plan={comparison.plan}
          onReview={review}
          enabled={!working && p.health.ready && freshReferences(p.references)}
        />
      )}
    </>
  );
}
export function CashPlanner() {
  const { account } = useWallet();
  return <Workspace key={account?.address ?? "visitor"} />;
}
