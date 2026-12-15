"use client";
import { useState, useEffect } from "react";
import { Gift, RefreshCw, Shield, ShieldCheck } from "lucide-react";
import {
  SOURCE_INDICES,
  type Portfolio,
  type GrantStatus,
  type SourceIndex,
} from "@foliocash/contracts";
import { formatUnits } from "@foliocash/sdk";
import { api } from "../lib/api";
import {
  three,
  assets,
  decimalPreview,
  ratioPreview,
  units,
} from "../lib/format";
import {
  floorInput,
  message,
  freshReferences,
  floorText,
  type Limits,
  type Limit,
} from "../lib/draft";
import { useNow, useResource } from "../lib/useResource";
import { Address } from "./Shell";
import { Credit, Notice, SourceName, Stage } from "./Common";
import { ReferencePanel } from "./ReferencePanel";
import { useWallet } from "./PrivyProvider";
import { checkSelected, type Account } from "../lib/session";
import { browserRpc, readWalletTokens } from "../lib/owner/chain";

// A suggested rate can be a 41-character fraction. Only the exact input
// participates in the draft, comparison, or authorization.
function ratePreview(text: string) {
  if (text.length <= 12 || !text.includes("/")) return;
  try {
    return floorInput(text);
  } catch {
    // Keep an unfinished edit visible without showing the previous rate.
    return;
  }
}

function Claim({ p, refresh }: { p: Portfolio; refresh: () => void }) {
  const { account } = useWallet();
  const [claim, setClaim] = useState<GrantStatus | null>(p.grant);
  const [busy, setBusy] = useState(false),
    [issue, setIssue] = useState<string | null>(null);
  useEffect(() => {
    if (p.grant)
      setClaim((old) =>
        old && old.progress.updatedAt > p.grant!.progress.updatedAt
          ? old
          : p.grant,
      );
  }, [p.grant]);
  const settled =
    claim &&
    ["confirmed", "finalized", "failed"].includes(claim.progress.stage);
  const complete =
    claim && ["finalized", "failed"].includes(claim.progress.stage);
  useEffect(() => {
    if (!account || !claim || complete) return;
    let live = true;
    const retry = setTimeout(
      async () => {
        try {
          const row = await api.grant(account, p.config, claim.idempotencyKey);
          if (!live) return;
          setIssue(null);
          setClaim(row);
          if (
            !settled &&
            ["confirmed", "finalized"].includes(row.progress.stage)
          )
            refresh();
        } catch {
          if (live)
            setIssue(
              "Claim status is unavailable. Refresh to check the same claim.",
            );
        }
      },
      claim.progress.stage === "unknown" ? 15_000 : 5500,
    );
    return () => {
      live = false;
      clearTimeout(retry);
    };
  }, [p.config, claim, complete, settled, refresh, account]);
  async function request() {
    if (!account || busy) return;
    setBusy(true);
    setIssue(null);
    try {
      const row = await api.grant(account, p.config);
      setClaim(row);
      refresh();
    } catch (e) {
      setIssue(
        message(
          e,
          "Claim outcome unavailable. Refresh your wallet before trying again.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="claim">
      <div className="row between wrap">
        <div className="row">
          <Gift />
          <strong>Starter assets</strong>
        </div>
        {claim ? (
          <Stage progress={claim.progress} />
        ) : p.health.grantService === "available" ? (
          <button
            className="btn secondary small"
            type="button"
            onClick={request}
            disabled={busy || !!issue}
          >
            {busy ? "Requesting…" : "Claim starter assets"}
          </button>
        ) : (
          <span className="tag warning">
            {p.health.grantService === "exhausted" ? "Exhausted" : "Paused"}
          </span>
        )}
      </div>
      {issue && (
        <div className="help warning-line">
          {issue}{" "}
          <button
            type="button"
            className="link"
            onClick={() => {
              refresh();
              setIssue(null);
            }}
          >
            Refresh
          </button>
        </div>
      )}
      {claim ? (
        <p className="help">
          {settled && claim.progress.stage !== "failed"
            ? "Received"
            : "Request"}{" "}
          ·{" "}
          {claim.sourceAmounts
            .map((amount, i) => units(amount) + " " + assets[i].short)
            .join(", ")}{" "}
          and {units(claim.lamports, 9)} devnet SOL. The grant excludes Test
          USD.
        </p>
      ) : (
        <p className="help">
          A one-time allocation of test tokens and devnet SOL, subject to
          remaining funds. No Test USD is granted.
        </p>
      )}
    </div>
  );
}

export function DirectHoldings({ account }: { account: Account }) {
  const balances = useResource(
    account.address,
    async () => {
      checkSelected(account);
      if (!(await account.token())) throw new Error("Session expired");
      const config = await api.config();
      checkSelected(account);
      const result = await readWalletTokens(
        browserRpc(),
        config,
        account.address,
      );
      checkSelected(account);
      return result;
    },
    "Couldn’t verify this wallet’s balances directly on devnet.",
    30_000,
  );
  if (balances.loading)
    return <p className="help">Checking devnet balances…</p>;
  if (!balances.data) return <p className="help">{balances.error}</p>;
  const { contextSlot, nativeLamports, sources, cash } = balances.data;
  return (
    <div className="stack tight">
      <p className="help">
        Finalized wallet balances from devnet · Slot {contextSlot}
      </p>
      <p>{units(nativeLamports, 9)} devnet SOL</p>
      <dl className="pairs" aria-label="Verified wallet balances">
        {SOURCE_INDICES.map((i) => (
          <div key={i}>
            <dt>
              <SourceName index={i} />
            </dt>
            <dd>{units(sources[i])}</dd>
          </div>
        ))}
        <div>
          <dt>
            <SourceName index="usd" />
          </dt>
          <dd>{units(cash)}</dd>
        </div>
      </dl>
      <p className="help">
        Test USD includes existing cash. Open a mandate to see how much its
        sales raised.
      </p>
    </div>
  );
}

export function PortfolioTable({
  p,
  limits,
  onChange,
  busy,
  refresh,
}: {
  p: Portfolio;
  limits: Limits;
  onChange: (v: Limits) => void;
  busy: boolean;
  refresh: () => void;
}) {
  const now = useNow(p.references);
  const valid = freshReferences(p.references, now);
  function set(i: SourceIndex, patch: Partial<Limit>) {
    onChange(three((j) => (i === j ? { ...limits[i], ...patch } : limits[j])));
  }
  return (
    <section className="panel holdings">
      <div className="row between wrap">
        <h2>Wallet holdings</h2>
        <button
          type="button"
          className="btn bare small"
          onClick={refresh}
          disabled={busy}
        >
          <RefreshCw />
          Refresh
        </button>
      </div>
      <div className="wallet-meta">
        <span>{units(p.nativeLamports, 9)} devnet SOL</span>
        <span>Slot {p.contextSlot}</span>
      </div>
      <Claim p={p} refresh={refresh} />
      {!p.health.ready && (
        <Notice>
          {p.health.reason ||
            "The worker is paused. Existing owners can still recover inventory."}
        </Notice>
      )}
      {!valid && (
        <Notice>
          Current benchmark prices are unavailable. Refresh to continue
          planning. Your entered floors remain unchanged.
        </Notice>
      )}
      <div className="limit-table">
        {SOURCE_INDICES.map((i) => {
          const l = limits[i],
            s = assets[i],
            balance = p.balances[i],
            off = balance === "0",
            preview = ratePreview(l.floor);
          return (
            <div
              key={i}
              className={"holding-row" + (l.protected ? " protected" : "")}
            >
              <div className="row between wrap">
                <div>
                  <SourceName index={i} />
                  <Address
                    value={p.config.registry.sources[i].mint}
                    label={s.short + " mint"}
                  />
                </div>
                <div className="numbers end">
                  <strong>{units(balance)}</strong>
                  <span className="help">
                    {valid && p.benchmarkValues
                      ? decimalPreview(p.benchmarkValues[i]) +
                        " benchmark units"
                      : "Benchmark unavailable"}
                  </span>
                </div>
                <button
                  type="button"
                  className={
                    "btn small " + (l.protected ? "shielded" : "secondary")
                  }
                  aria-pressed={l.protected}
                  disabled={busy || off}
                  aria-label={
                    (off
                      ? "No balance in "
                      : l.protected
                        ? "Protected "
                        : "Protect ") + s.short
                  }
                  onClick={() => set(i, { protected: !l.protected })}
                >
                  {l.protected ? <ShieldCheck /> : <Shield />}
                  {off ? "No balance" : l.protected ? "Protected" : "Protect"}
                </button>
              </div>
              {l.protected ? (
                <p className="help">
                  This holding stays in your wallet. The sale cap is zero.
                </p>
              ) : (
                <fieldset className="limit-inputs" disabled={busy}>
                  <div className="field">
                    <label htmlFor={"cap" + i}>Max sale · {s.short}</label>
                    <div className="input">
                      <input
                        id={"cap" + i}
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={28}
                        value={l.cap}
                        onChange={(e) => set(i, { cap: e.currentTarget.value })}
                      />
                      <button
                        type="button"
                        className="link"
                        aria-label={"Max · use " + s.short + " balance"}
                        onClick={() => set(i, { cap: formatUnits(balance) })}
                      >
                        Max
                      </button>
                    </div>
                  </div>
                  <div className="field">
                    <label htmlFor={"floor" + i}>
                      Min Test USD per {s.short}
                    </label>
                    <div className="input">
                      <div className="rate-editor">
                        <input
                          id={"floor" + i}
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="Rate or fraction"
                          maxLength={41}
                          aria-describedby={
                            preview ? "rate-preview" + i : undefined
                          }
                          value={l.floor}
                          onChange={(e) =>
                            set(i, { floor: e.currentTarget.value })
                          }
                        />
                        {preview && (
                          <span id={"rate-preview" + i}>
                            {ratioPreview(preview)}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="link"
                        disabled={!valid || !p.suggestedFloors}
                        aria-label={"Use 95% benchmark for " + s.short}
                        onClick={() =>
                          p.suggestedFloors &&
                          set(i, { floor: floorText(p.suggestedFloors[i]) })
                        }
                      >
                        95%
                      </button>
                    </div>
                    {preview && (
                      <span className="help exact-floor">
                        Exact rate {preview.num}/<wbr />
                        {preview.den}
                      </span>
                    )}
                  </div>
                </fieldset>
              )}
            </div>
          );
        })}
        <div className="holding-row">
          <div className="row between wrap">
            <div>
              <SourceName index="usd" />
              <Address
                value={p.config.registry.settlementMint}
                label="Test USD mint"
              />
            </div>
            <div className="numbers end">
              <strong>{units(p.settlement)}</strong>
              <span className="help">Existing cash · excluded</span>
            </div>
          </div>
        </div>
      </div>
      <p className="help">
        Caps move to dedicated vaults on approval. Minimum rates accept exact
        decimals or fractions. The 95% suggestion uses the current reference and
        stays fixed until edited.
      </p>
      {valid && p.references && <ReferencePanel values={p.references} />}
      <div className="holding-footer">
        <Credit />
      </div>
    </section>
  );
}
