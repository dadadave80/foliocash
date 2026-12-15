"use client";
import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type {
  DevnetConfig,
  PlanResponse,
  Portfolio,
} from "@foliocash/contracts";
import { api, assertSameDeployment, sameDeployment } from "../lib/api";
import {
  currentDraft,
  savedDraft,
  defaults,
  DraftSchema,
  LimitsSchema,
  initialLimits,
  saleCaps,
  readCash,
  mandateTerms,
  message,
  freshReferences,
  type Limits,
  type Draft,
} from "../lib/draft";
import { depositList } from "../lib/format";
import { clearReview, prepareReview, readReview } from "../lib/review";
import { recipientWallet } from "../lib/owner/recipient";
import { useResource } from "../lib/useResource";
import { useWallet } from "./PrivyProvider";
import { PageHeading, HowItWorks, Loading, Notice } from "./Common";
import { EmptyHoldings } from "./EmptyHoldings";
import { DirectSummary, MandateSummary } from "./MandateSummary";
import { CashRequestForm } from "./CashRequestForm";
import { DirectHoldings, PortfolioTable } from "./PortfolioTable";
import { PlanComparison } from "./PlanComparison";

function emptyWalletHint(p: Portfolio) {
  if (p.grant) {
    switch (p.grant.progress.stage) {
      case "confirmed":
      case "finalized":
        return "You’ve claimed starter assets. Refresh Wallet holdings or check Mandates for tokens in vaults.";
      case "failed":
        return "The starter claim failed. You need Test A, B or C in this wallet to compare plans.";
      case "unknown":
        return "Check the existing claim in Wallet holdings. Its outcome is still unknown.";
      default:
        return "Waiting for starter assets. Your wallet balances refresh automatically.";
    }
  }
  return p.health.grantService === "available"
    ? "If eligible, choose Claim starter assets in Wallet holdings, then wait for your tokens."
    : "Starter claims are unavailable. You need Test A, B or C in this wallet to compare plans.";
}

function Workspace() {
  const { ready, account, delayed, walletOnly } = useWallet();
  const router = useRouter();
  const [draft, setDraft] = useState<Draft>(defaults);
  const [draftReady, setDraftReady] = useState(false);
  const [limits, setLimits] = useState<Limits | null>(null);
  const [recipient, setRecipient] = useState<string | null>(null);
  const [issue, setIssue] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [balanceRetry, retryBalances] = useState(0);
  const recipientInitialized = useRef(false);
  const [comparison, setComparison] = useState<{
    plan: PlanResponse;
    config: DevnetConfig;
    recipient: string | null;
  } | null>(null);
  const pQuery = useResource(
    walletOnly ? null : (account?.address ?? null),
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
  const emptyWallet = p && p.balances.every((amount) => amount === "0");
  // A previous version could save empty-wallet defaults before a claim.
  // They may also be intentional. Restore caps only on explicit request.
  const savedZeroCaps =
    p &&
    !emptyWallet &&
    limits?.every((limit) => limit.protected && limit.cap === "0");
  const canCompare =
    ready && !!p?.health.ready && !emptyWallet && !savedZeroCaps;
  let deposits: string | undefined;
  if (p && currentLimits && !emptyWallet) {
    try {
      deposits = depositList(saleCaps(currentLimits, p));
    } catch {
      // An incomplete or invalid edit has no deposit summary. Compare reports it.
    }
  }
  const limitHint = emptyWallet
    ? emptyWalletHint(p)
    : savedZeroCaps
      ? "Your saved caps are zero. Edit individual holdings or use the full balance of each available token."
      : undefined;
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
        localStorage.getItem(
          savedDraft(walletOnly ? account?.address : undefined),
        );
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
    // Before hydration a native form submission would put the cash terms in the URL.
    // Allow edits only once the saved draft (if any) has been restored.
    setDraftReady(true);
  }, [account?.address, walletOnly]);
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
  function restoreWalletCaps() {
    if (!p || !limits || !savedZeroCaps || working) return;
    const next = initialLimits(p);
    for (const [i, limit] of next.entries()) {
      if (limits[i].floor) limit.floor = limits[i].floor;
    }
    editLimits(next);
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
      if (!account || walletOnly) {
        change(draft);
        return;
      }
      if (!p || !currentLimits || working || !canCompare) return;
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
      {p && p.mandates.length > 0 && <MandateSummary portfolio={p} />}
      {account && pQuery.error && <DirectSummary account={account} />}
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
            {walletOnly ? (
              <p className="help">
                Balances come directly from Solana devnet. Starter assets,
                quotes and new sales are paused.
              </p>
            ) : (
              <Notice>{pQuery.error}</Notice>
            )}
            <DirectHoldings key={balanceRetry} account={account} />
            <div className="row wrap">
              <button
                className="btn secondary"
                type="button"
                onClick={() => {
                  retryBalances((n) => n + 1);
                  pQuery.refresh();
                }}
              >
                {walletOnly ? "Refresh holdings" : "Retry holdings"}
              </button>
              <Link href="/portfolio" className="text-link">
                Find mandates on devnet
              </Link>
            </div>
          </section>
        )}
        <CashRequestForm
          draft={draft}
          draftReady={draftReady}
          update={change}
          owner={account?.address}
          recipient={recipient}
          changeRecipient={(address) => {
            recipientInitialized.current = true;
            invalidate();
            setRecipient(address);
          }}
          busy={working}
          enabled={!account || !!walletOnly || canCompare}
          deposits={deposits}
          limitHint={limitHint}
          restoreCaps={savedZeroCaps ? restoreWalletCaps : undefined}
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
