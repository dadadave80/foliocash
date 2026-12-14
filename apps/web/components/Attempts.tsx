"use client";
import { useState } from "react";
import { ExternalLink, ShieldCheck } from "lucide-react";
import type {
  AttemptStatus,
  MandateView,
  RegistryView,
} from "@foliocash/contracts";
import { api } from "../lib/api";
import { message } from "../lib/draft";
import { assets, moment, positiveDifference, units } from "../lib/format";
import { browserRpc } from "../lib/owner/chain";
import { previousState, verifyFill } from "../lib/receipts";
import type { Account } from "../lib/session";
import { useResource } from "../lib/useResource";
import { Disclosure, Loading, Notice, Stage } from "./Common";

type History = {
  current: MandateView;
  registry: RegistryView;
  history: AttemptStatus[];
};
function Receipt({
  attempt,
  current,
  registry,
  history,
}: History & { attempt: AttemptStatus }) {
  const [checking, setBusy] = useState(false),
    [verified, setVerified] = useState(false),
    [issue, setIssue] = useState<string | null>(null);
  const r = attempt.receipt;
  if (!r) return null;
  try {
    previousState(current, r, history);
  } catch {
    return (
      <Notice>
        Receipt history and the current account could not be matched. Refresh
        the mandate or open the transaction in the explorer.
      </Notice>
    );
  }
  async function confirm() {
    if (checking) return;
    setBusy(true);
    setIssue(null);
    try {
      await verifyFill(browserRpc(), current, registry, attempt, history);
      setVerified(true);
    } catch (e) {
      setIssue(
        message(
          e,
          "The public devnet RPC couldn’t verify this transaction. Check the explorer or try again.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack tight">
      <strong>
        +{units(positiveDifference(r.raisedAfter, r.raisedBefore))} Test USD
        received
      </strong>
      {r.legs.map((leg) => (
        <div key={leg.sourceIndex} className="row between wrap help">
          <span>
            {units(leg.debit)} {assets[leg.sourceIndex].short} sold
          </span>
          <span>{units(leg.credit)} Test USD net</span>
        </div>
      ))}
      <p className="help">
        Cumulative receipts after fill · {units(r.raisedAfter)} Test USD
      </p>
      {verified ? (
        <span className="row verified">
          <ShieldCheck />
          Receipt checked against devnet history
        </span>
      ) : (
        <button
          type="button"
          className="text-link"
          disabled={checking}
          onClick={confirm}
        >
          {checking ? "Verifying…" : "Verify receipt on devnet"}
        </button>
      )}
      {issue && <Notice>{issue}</Notice>}
    </div>
  );
}
function Attempt({
  attempt,
  current,
  registry,
  history,
}: History & { attempt: AttemptStatus }) {
  const { progress, receipt, snapshot } = attempt;
  return (
    <div className="activity-item">
      <div className="row between wrap">
        <h3>{attempt.kind === "partial" ? "Partial sale" : "Complete sale"}</h3>
        <small>{moment(progress.createdAt)}</small>
      </div>
      <Stage progress={progress} />
      {receipt ? (
        <Receipt
          attempt={attempt}
          current={current}
          registry={registry}
          history={history}
        />
      ) : (
        <p className="help">
          {progress.stage === "failed"
            ? "No committed sale is recorded for this attempt."
            : progress.stage === "unknown"
              ? "Check the original signature. The outcome is unresolved."
              : "Awaiting confirmation. No trading receipt yet."}
        </p>
      )}
      <Disclosure title="Attempt details">
        <dl className="pairs">
          <div>
            <dt>Sequence before</dt>
            <dd>{attempt.expectedSequence}</dd>
          </div>
          <div>
            <dt>Valid through slot</dt>
            <dd>{attempt.validUntilSlot}</dd>
          </div>
          <div>
            <dt>Pool snapshot</dt>
            <dd>
              Slot {snapshot.contextSlot} · {moment(snapshot.fetchedAt)}
            </dd>
          </div>
          <div>
            <dt>Pool digest</dt>
            <dd>
              <code>{snapshot.accountDigest}</code>
            </dd>
          </div>
          {attempt.legs.map((leg) => (
            <div key={leg.sourceIndex}>
              <dt>
                {units(leg.amountIn)} {assets[leg.sourceIndex].short}
              </dt>
              <dd>At least {units(leg.minOut)} Test USD</dd>
            </div>
          ))}
        </dl>
      </Disclosure>
    </div>
  );
}

export function Attempts({
  account,
  current,
  registry,
}: {
  account: Account;
  current: MandateView;
  registry: RegistryView;
}) {
  const attempts = useResource(
    account.address + ":" + current.address + ":" + current.accounting.sequence,
    () => api.attempts(account, current.address),
    "The planner’s attempt history is unavailable.",
    15_000,
  );
  const data = attempts.data;
  const history =
    data &&
    data.attempts.toSorted(
      (a, b) => b.progress.createdAt - a.progress.createdAt,
    );
  const mismatch = history?.some(
    (a) => a.snapshot.registryHash !== registry.registryHash,
  );
  const missing =
    history &&
    BigInt(current.accounting.sequence) >
      BigInt(history.filter((a) => a.receipt).length);
  return (
    <section className="panel inset stack">
      <div className="row wrap between">
        <h2>Receipts and attempts</h2>
        <button
          className="text-link"
          type="button"
          onClick={attempts.refresh}
          disabled={attempts.pending}
        >
          Refresh attempts
        </button>
      </div>
      <p>
        Most recent first. Only confirmed or finalized sales have receipts. The
        explorer links open on Solana devnet.
        <ExternalLink className="inline-icon" />
      </p>
      {attempts.loading && <Loading label="Checking attempts" />}
      {attempts.error && (
        <Notice>
          {attempts.error} Check the mandate account for cumulative cash.
        </Notice>
      )}
      {mismatch ? (
        <Notice tone="danger">
          Attempt history does not match this deployment.
        </Notice>
      ) : (
        history && (
          <>
            {missing && (
              <Notice>
                This service has only part of the receipt history. The cash
                total comes from the mandate account.
              </Notice>
            )}
            {!history.length && (
              <p className="help">No planner attempts recorded yet.</p>
            )}
            {history.map((a) => (
              <Attempt
                key={
                  a.progress.createdAt +
                  ":" +
                  (("signature" in a.progress && a.progress.signature) ||
                    a.snapshot.id) +
                  ":" +
                  a.progress.stage
                }
                attempt={a}
                current={current}
                registry={registry}
                history={history}
              />
            ))}
          </>
        )
      )}
    </section>
  );
}
