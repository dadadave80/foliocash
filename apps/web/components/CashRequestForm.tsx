"use client";
import { useState } from "react";
import {
  ArrowRight,
  Bookmark,
  Check,
  ChevronDown,
  CircleCheck,
  Clock3,
  Timer,
} from "lucide-react";
import {
  currentDraft,
  savedDraft,
  defaults,
  durations,
  readCash,
  withTarget,
  type Draft,
} from "../lib/draft";
import { shorten, units } from "../lib/format";
import { SourceMark } from "./Common";
import { useWallet } from "./PrivyProvider";

export function CashRequestForm({
  draft,
  draftReady,
  update,
  owner,
  recipient,
  changeRecipient,
  busy,
  enabled,
  deposits,
  limitHint,
  restoreCaps,
  onSubmit,
  error,
}: {
  draft: Draft;
  draftReady: boolean;
  update: (d: Draft) => void;
  owner?: string;
  recipient: string | null;
  changeRecipient: (value: string | null) => void;
  busy: boolean;
  enabled: boolean;
  deposits?: string;
  limitHint?: string;
  restoreCaps?: () => void;
  onSubmit: () => Promise<void>;
  error: string | null;
}) {
  const { configured, walletOnly } = useWallet();
  const canPlan = !!owner && !walletOnly;
  const disabled = !draftReady || busy;
  const [saved, setSaved] = useState<"saved" | "error" | "deleted" | null>(
    null,
  );
  const change = (d: Draft) => {
    setSaved(null);
    update(d);
  };
  let maximum: string | null = null;
  try {
    maximum = readCash(draft).maximum;
  } catch {}
  const exactOnePercent = withTarget(defaults, draft.target).surplus;
  const patient = draft.mode === "patient";
  return (
    <form
      className="panel request"
      aria-label="Cash request"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!canPlan && maximum) {
          try {
            localStorage.setItem(savedDraft(owner), JSON.stringify(draft));
            setSaved("saved");
          } catch {
            setSaved("error");
          }
        }
        await onSubmit();
      }}
    >
      <div className="row between">
        <h2>Cash request</h2>
        <span className="draft-tag">Draft</span>
      </div>
      <fieldset disabled={disabled}>
        <div className="field">
          <label htmlFor="target">Additional cash target</label>
          <div
            className={
              "input target-input" + (draft.target.length > 11 ? " long" : "")
            }
          >
            <input
              id="target"
              name="target"
              type="text"
              inputMode="decimal"
              spellCheck={false}
              autoComplete="off"
              maxLength={28}
              value={draft.target}
              placeholder="0"
              onChange={(e) => change(withTarget(draft, e.currentTarget.value))}
            />
            <span className="unit">
              <SourceMark index="usd" />
              Test USD
            </span>
          </div>
        </div>
        <fieldset className="field mode">
          <legend>Execution mode</legend>
          <div className={"mode-options " + (patient ? "patient" : "complete")}>
            <label>
              <input
                type="radio"
                name="mode"
                value="patient"
                checked={patient}
                onChange={() => change({ ...draft, mode: "patient" })}
              />
              <Clock3 />
              Patient
            </label>
            <label>
              <input
                type="radio"
                name="mode"
                value="complete_only"
                checked={!patient}
                onChange={() => change({ ...draft, mode: "complete_only" })}
              />
              <CircleCheck />
              Complete only
            </label>
          </div>
          <p className="help" aria-live="polite">
            {patient
              ? "Allow partial sales over time until the target or deadline."
              : "Each attempt must raise the full target or all its swaps roll back."}
          </p>
        </fieldset>
        <div className="request-options">
          <div className="field">
            <label htmlFor="surplus">Max surplus</label>
            <div className="input">
              <input
                id="surplus"
                name="surplus"
                aria-describedby="surplus-help"
                type="text"
                inputMode="decimal"
                spellCheck={false}
                autoComplete="off"
                maxLength={28}
                value={draft.surplus}
                onChange={(e) =>
                  change({
                    ...draft,
                    autoSurplus: false,
                    surplus: e.currentTarget.value,
                  })
                }
              />
              <span>Test USD</span>
            </div>
            <button
              type="button"
              className="inline-reset"
              disabled={draft.autoSurplus || exactOnePercent === ""}
              onClick={() =>
                change({
                  ...draft,
                  autoSurplus: true,
                  surplus: exactOnePercent,
                })
              }
            >
              {draft.autoSurplus ? "1% rounded down" : "Reset to 1%"}
            </button>
          </div>
          <div className="field">
            <label htmlFor="duration">Time limit</label>
            <div className="input duration">
              <Timer />
              <select
                id="duration"
                name="duration"
                value={draft.duration}
                onChange={(e) =>
                  change({ ...draft, duration: e.currentTarget.value })
                }
              >
                {durations.map(([seconds, label]) => (
                  <option value={seconds} key={seconds}>
                    {label}
                  </option>
                ))}
              </select>
              <ChevronDown />
            </div>
          </div>
        </div>
        <p className="help" id="surplus-help">
          Surplus is extra Test USD above your target.
          {canPlan && " Set token limits under Max sale in Wallet holdings."}
        </p>
        {canPlan && (
          <div className="field">
            <div className="row between wrap">
              <label htmlFor="recipient-choice">Cash recipient</label>
              <div className="recipient-choice">
                <select
                  id="recipient-choice"
                  value={recipient === null ? "owner" : "other"}
                  onChange={(e) =>
                    changeRecipient(
                      e.currentTarget.value === "owner" ? null : "",
                    )
                  }
                >
                  <option value="owner">My wallet · {shorten(owner, 4)}</option>
                  <option value="other">Another wallet</option>
                </select>
                <ChevronDown aria-hidden="true" />
              </div>
            </div>
            {recipient !== null && (
              <>
                <label className="sr-only" htmlFor="recipient-address">
                  Recipient wallet address
                </label>
                <textarea
                  className="input recipient-address"
                  id="recipient-address"
                  rows={2}
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-describedby="recipient-help"
                  placeholder="Full Solana wallet address"
                  value={recipient}
                  onChange={(e) => changeRecipient(e.currentTarget.value)}
                />
                <p className="help" id="recipient-help">
                  This wallet receives all Test USD proceeds. Only you can
                  recover unsold tokens after cancellation, completion or
                  expiry.
                </p>
              </>
            )}
          </div>
        )}
      </fieldset>
      <div className="request-end">
        <div className="row between request-total">
          <span>Maximum proceeds</span>
          <strong>{maximum ? units(maximum) + " Test USD" : "—"}</strong>
        </div>
        {deposits && (
          <p className="deposit-summary">
            On approval, you deposit <strong>{deposits}</strong> into vaults.
          </p>
        )}
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        {saved === "error" && (
          <p role="alert" className="error-text">
            Your browser blocked local storage. Keep this tab open to retain the
            draft.
          </p>
        )}
        <button
          type="submit"
          className="btn primary wide"
          disabled={disabled || !enabled}
          aria-describedby={canPlan ? "request-help" : undefined}
        >
          {canPlan ? (
            <>
              {busy ? "Comparing plans…" : "Compare plans"}
              <ArrowRight />
            </>
          ) : saved === "saved" ? (
            <>
              <Check />
              Draft saved
            </>
          ) : (
            <>
              <Bookmark />
              Save draft
            </>
          )}
        </button>
        {!canPlan ? (
          <div className="help center" role="status">
            {saved === "saved" ? (
              <>
                Saved on this device.{" "}
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    try {
                      localStorage.removeItem(savedDraft(owner));
                      sessionStorage.removeItem(currentDraft(owner));
                      setSaved("deleted");
                    } catch {
                      setSaved("error");
                    }
                  }}
                >
                  Remove saved draft
                </button>
              </>
            ) : saved === "deleted" ? (
              "Saved draft removed."
            ) : walletOnly ? (
              "Drafts stay on this device. Saving moves no tokens."
            ) : configured ? (
              "Sign in to compare quotes and set sale limits."
            ) : (
              "Saved in this browser only. No tokens move."
            )}
          </div>
        ) : (
          <div className="help center" id="request-help" role="status">
            {limitHint ?? "Review the full mandate before any transfer."}
          </div>
        )}
        {restoreCaps && (
          <button
            type="button"
            className="btn secondary small"
            disabled={disabled}
            onClick={restoreCaps}
          >
            Use wallet balances as caps
          </button>
        )}
      </div>
    </form>
  );
}
