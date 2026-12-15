"use client";
import { useMemo, useState } from "react";
import { ExternalLink, ShieldCheck } from "lucide-react";
import type {
  AttemptStatus,
  ExecutionReceipt,
  MandateView,
  RegistryView,
} from "@foliocash/contracts";
import { FINALIZED_SALES_WINDOW, readFinalizedSales } from "@foliocash/sdk";
import { api } from "../lib/api";
import { message } from "../lib/draft";
import { assets, moment, positiveDifference, units } from "../lib/format";
import { browserRpc } from "../lib/owner/chain";
import { previousState, verifyFill } from "../lib/receipts";
import type { Account } from "../lib/session";
import { useResource } from "../lib/useResource";
import { useWallet } from "./PrivyProvider";
import { Disclosure, Loading, Notice, Stage } from "./Common";
import { TxLink } from "./Shell";

type History = {
  current: MandateView;
  registry: RegistryView;
  history: AttemptStatus[];
};
function SaleAmounts({ receipt: r }: { receipt: ExecutionReceipt }) {
  return (
    <>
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
    </>
  );
}

function SaleHistory({
  current,
  registry,
  history,
  unavailable,
}: History & { unavailable: boolean }) {
  const [checking, setChecking] = useState(false);
  const [receipts, setReceipts] = useState<ExecutionReceipt[] | null>(null);
  const [failed, setFailed] = useState(false);
  async function checkSales() {
    if (checking) return;
    setChecking(true);
    setFailed(false);
    try {
      const sales = await readFinalizedSales(browserRpc(), current, registry);
      setReceipts(sales.toReversed());
    } catch {
      setFailed(true);
    } finally {
      setChecking(false);
    }
  }
  const count = BigInt(current.accounting.sequence);
  const recorded = history.flatMap((a) => (a.receipt ? [a.receipt] : []));
  const incomplete =
    !unavailable &&
    (BigInt(recorded.length) !== count ||
      new Set(recorded.map((r) => r.sequenceAfter)).size !== recorded.length ||
      new Set(recorded.map((r) => r.signature)).size !== recorded.length ||
      recorded.some(
        (r) => r.mandate !== current.address || BigInt(r.sequenceAfter) > count,
      ));
  if (!receipts)
    return (
      <>
        {incomplete && (
          <Notice>
            The planner’s receipts don’t match the full history. The cash total
            comes from the mandate account.
          </Notice>
        )}
        {!unavailable && !history.length && count === 0n && (
          <p className="help">No planner attempts recorded yet.</p>
        )}
        {history.map((a, i) => (
          <Attempt
            key={JSON.stringify([
              a.progress.createdAt,
              "signature" in a.progress && a.progress.signature,
              a.progress.stage,
              a.snapshot.id,
              i,
            ])}
            attempt={a}
            current={current}
            registry={registry}
            history={history}
          />
        ))}
        {count > BigInt(FINALIZED_SALES_WINDOW)
          ? (unavailable || incomplete) && (
              <p className="help">
                The full history is longer than the {FINALIZED_SALES_WINDOW}
                -transaction direct check. Use the mandate’s onchain total.
              </p>
            )
          : count > 0n && (
              <button
                className="text-link"
                type="button"
                disabled={checking}
                onClick={checkSales}
              >
                {checking
                  ? "Checking sales…"
                  : "Check sales directly on devnet"}
              </button>
            )}
        {failed && (
          <Notice>
            Couldn’t verify every sale in the last {FINALIZED_SALES_WINDOW}{" "}
            transactions. Refresh the mandate and retry after finalization. The
            cash total stays available on the mandate account.
          </Notice>
        )}
      </>
    );
  return (
    <div className="stack" role="region" aria-label="Verified devnet sales">
      <span className="row verified" role="status">
        <ShieldCheck /> Finalized sales verified on devnet
      </span>
      {receipts.map((r) => (
        <div className="activity-item stack tight" key={r.signature}>
          <div className="row between wrap">
            <h3>{r.kind === "partial" ? "Partial sale" : "Complete sale"}</h3>
            <TxLink signature={r.signature} />
          </div>
          <small>Slot {r.slot}</small>
          <SaleAmounts receipt={r} />
        </div>
      ))}
      {history.length > 0 && (
        <button
          type="button"
          className="text-link"
          onClick={() => setReceipts(null)}
        >
          Show planner attempts
        </button>
      )}
    </div>
  );
}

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
      <SaleAmounts receipt={r} />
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

export function useAttempts(
  account: Account,
  current: MandateView | undefined,
  registry: RegistryView,
) {
  const { walletOnly } = useWallet();
  const attempts = useResource(
    walletOnly || !current
      ? null
      : account.address +
          ":" +
          current.address +
          ":" +
          current.accounting.sequence,
    () => api.attempts(account, current!.address),
    "The planner’s attempt history is unavailable.",
    15_000,
  );
  const data = attempts.data;
  const history = useMemo(
    () =>
      data?.attempts.toSorted(
        (a, b) => b.progress.createdAt - a.progress.createdAt,
      ),
    [data],
  );
  const mismatch = history?.some(
    (a) => a.snapshot.registryHash !== registry.registryHash,
  );
  return { ...attempts, history, mismatch };
}

export function Attempts({
  attempts,
  current,
  registry,
}: {
  attempts: ReturnType<typeof useAttempts>;
  current: MandateView;
  registry: RegistryView;
}) {
  const { walletOnly } = useWallet();
  const { history, mismatch } = attempts;
  return (
    <section className="panel inset stack">
      <div className="row wrap between">
        <h2 id="receipts" tabIndex={-1}>
          {walletOnly ? "Sale receipts" : "Receipts and attempts"}
        </h2>
        {!walletOnly && (
          <button
            className="text-link"
            type="button"
            onClick={attempts.refresh}
            disabled={attempts.pending}
          >
            Refresh attempts
          </button>
        )}
      </div>
      <p>
        {walletOnly
          ? current.accounting.sequence === "0"
            ? "No sales recorded."
            : "Check finalized sales directly on devnet."
          : "Most recent first. Only confirmed or finalized sales have receipts."}{" "}
        The explorer links open on Solana devnet.
        <ExternalLink className="inline-icon" />
      </p>
      {attempts.loading && <Loading label="Checking attempts" />}
      {attempts.error && (
        <Notice>
          {attempts.error} Check the mandate account for cumulative cash.
        </Notice>
      )}
      {mismatch && (
        <Notice tone="danger">
          Attempt history does not match this deployment.
        </Notice>
      )}
      {!attempts.loading && (
        <SaleHistory
          key={JSON.stringify([
            current.address,
            current.registryHash,
            current.accounting,
          ])}
          current={current}
          registry={registry}
          history={mismatch || !history ? [] : history}
          unavailable={!!mismatch || !history}
        />
      )}
    </section>
  );
}
