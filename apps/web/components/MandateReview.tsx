"use client";
import { useEffect, useState, useRef } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, RefreshCw, Wallet } from "lucide-react";
import { type BuildResponse } from "@foliocash/contracts";
import { buildReview, needsWarning } from "../lib/owner/approval";
import { readReview, clearReview, type Review } from "../lib/review";
import { ensure, freshReferences, message } from "../lib/draft";
import { deadline, depositList, moment, units } from "../lib/format";
import { routeState } from "../lib/owner/orders";
import { browserRpc } from "../lib/owner/chain";
import { BrowserJournal } from "../lib/owner/journal";
import { submitOrder } from "../lib/owner/send";
import { type Account } from "../lib/session";
import { useResource, useNow } from "../lib/useResource";
import { useWallet } from "./PrivyProvider";
import { RequiredWallet, Notice, PageHeading, Credit, Loading } from "./Common";
import { Terms } from "./Terms";

const editRequest = "/planner?edit=mandate";
const deadlinePassed = (review: Review, now: number) =>
  BigInt(now) >= BigInt(review.params.terms.expiresAtUnixSeconds) * 1000n;

function Approval({
  account,
  review,
  initial,
  refresh,
}: {
  account: Account;
  review: Review;
  initial: BuildResponse | null;
  refresh: () => void;
}) {
  const router = useRouter(),
    now = useNow(initial);
  const [busy, setBusy] = useState(false),
    [ack, setAck] = useState(false),
    [confirmedRecipient, confirmRecipient] = useState<string>(),
    [issue, setIssue] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const { params, config } = review,
    { terms: t } = params;
  // Don't replace an in-flight wallet request with a fresh-start action.
  // A new deadline requires an explicit comparison and another review.
  if (!initial || (!busy && deadlinePassed(review, now)))
    return (
      <div className="planner-layout">
        <section className="panel inset stack">
          <h2>Deadline passed</h2>
          <Notice>
            This request expired at {deadline(t.expiresAtUnixSeconds)}. Compare
            plans again to set a new deadline before approving.
          </Notice>
          {issue && <Notice tone="danger">{issue}</Notice>}
          <Link className="btn primary wide" href={editRequest}>
            <ArrowLeft />
            Set a new deadline
          </Link>
        </section>
        <Terms config={config} params={params} approval />
      </div>
    );
  const snapshot = initial.plan.result.snapshot,
    quote = initial.plan.result.candidates[0];
  const waiting = needsWarning(initial);
  const external = params.recipient !== account.address;
  const stale = !freshReferences(initial.plan.references, now);
  const disabled =
    busy ||
    stale ||
    (waiting && !ack) ||
    (external && confirmedRecipient !== params.recipient);
  async function submit() {
    if (disabled || !initial || deadlinePassed(review, Date.now())) return;
    setBusy(true);
    setIssue(null);
    try {
      const { build, order } = await buildReview(account, review);
      ensure(
        needsWarning(build) === waiting,
        "The current quote status changed. Refresh this review before signing.",
      );
      ensure(
        initial.feeLamports === order.feeLamports &&
          initial.maximumDebitLamports === order.maximumDebitLamports &&
          initial.transactionBase64.length === build.transactionBase64.length,
        "The transaction cost or composition changed. Refresh the review.",
      );
      const scoped = {
        ...account,
        active: () => alive.current && account.active(),
      };
      const submitted = await submitOrder(
        browserRpc(),
        new BrowserJournal(),
        scoped,
        order,
        { acknowledged: waiting && ack, confirmedRecipient },
      );
      try {
        clearReview();
      } catch {
        /* The journal continues to block duplicate approvals. */
      }
      if (alive.current && account.active() && submitted.signature)
        router.replace("/mandates/" + build.mandate);
    } catch (error) {
      setIssue(
        message(
          error,
          "Funding could not be verified. Check Mandates for an existing signature before retrying.",
        ),
      );
      setBusy(false);
    }
  }
  return (
    <div className="planner-layout review-layout">
      <Terms config={config} params={params} approval />
      <section className="panel inset stack review-actions">
        <h2>Fund this mandate</h2>
        <dl className="pairs">
          <div>
            <dt>New cash target</dt>
            <dd>{units(t.target)} Test USD</dd>
          </div>
          <div>
            <dt>Max surplus</dt>
            <dd>{units(t.surplus)} Test USD</dd>
          </div>
          <div>
            <dt>Maximum proceeds</dt>
            <dd>
              {units(String(BigInt(t.target) + BigInt(t.surplus)))} Test USD
            </dd>
          </div>
          <div>
            <dt>Deadline</dt>
            <dd>{deadline(t.expiresAtUnixSeconds)}</dd>
          </div>
        </dl>
        <p>
          The planner may change the mix of sales within these limits. Sales
          stop when the target is reached. Existing cash and donations never
          count toward this goal.
        </p>
        {external && (
          <div className="recipient-confirm stack tight">
            <strong>Cash goes to another wallet</strong>
            <code dir="ltr">
              {params.recipient.slice(0, 22)}
              <wbr />
              {params.recipient.slice(22)}
            </code>
            <p className="help">
              Check every character. Funding fixes this address. You can’t
              reclaim proceeds. Only you can recover unsold tokens after
              cancellation, completion or expiry.
            </p>
            <label className="acknowledge">
              <input
                type="checkbox"
                checked={confirmedRecipient === params.recipient}
                disabled={busy || stale}
                onChange={(e) =>
                  confirmRecipient(
                    e.currentTarget.checked ? params.recipient : undefined,
                  )
                }
              />
              I confirm this exact recipient for all Test USD proceeds.
            </label>
          </div>
        )}
        {waiting ? (
          <div className="stack">
            <Notice>
              <strong>
                {routeState(initial.plan.result) === "waiting"
                  ? "No qualifying plan was found."
                  : "Below the unattended minimum of 1 Test USD."}
              </strong>{" "}
              Your deposited tokens may sit unused until you cancel or the
              mandate expires. There is no guarantee of a sale.
            </Notice>
            <label className="acknowledge">
              <input
                type="checkbox"
                checked={ack}
                disabled={busy || stale}
                onChange={(e) => setAck(e.currentTarget.checked)}
              />
              I understand that my funds may wait unused. Authorize the planner
              only within these limits.
            </label>
          </div>
        ) : (
          <div>
            <strong>Last net quote · {units(quote.quotedNet)} Test USD</strong>
            <p className="help">
              {snapshot && moment(snapshot.fetchedAt)} ·{" "}
              {quote.kind === "partial" ? "Partial progress" : "Full goal"}.
              Prices may change. Your approval fixes the mandate terms.
            </p>
            <Credit />
          </div>
        )}
        <dl className="pairs">
          <div>
            <dt>Tokens to deposit</dt>
            <dd>{depositList(t.caps)}</dd>
          </div>
          <div>
            <dt>Wallet request</dt>
            <dd>
              1 signature · {atob(initial.transactionBase64).length} bytes
            </dd>
          </div>
          <div>
            <dt>Network fee</dt>
            <dd>{units(initial.feeLamports, 9)} devnet SOL</dd>
          </div>
          <div>
            <dt>Estimated total</dt>
            <dd>{units(initial.estimatedDebitLamports, 9)} devnet SOL</dd>
          </div>
          <div>
            <dt>Max. with deposits</dt>
            <dd>{units(initial.maximumDebitLamports, 9)} devnet SOL</dd>
          </div>
        </dl>
        <p className="help">
          The estimate includes account deposits. Closing vaults returns their
          rent. The mandate record remains. Failed transactions may incur a
          network fee.
        </p>
        {issue && <Notice tone="danger">{issue}</Notice>}
        {stale && !busy ? (
          <div className="stack tight">
            <Notice>
              Reference prices have expired. Refresh to check current prices.
              Your limits, recipient and deadline stay the same.
            </Notice>
            <button
              type="button"
              className="btn primary wide"
              onClick={refresh}
            >
              <RefreshCw />
              Refresh review
            </button>
          </div>
        ) : (
          <div className="stack tight">
            <button
              className="btn primary wide"
              type="button"
              disabled={disabled}
              onClick={submit}
            >
              <Wallet />
              {busy ? "Checking wallet request…" : "Approve and fund"}
            </button>
            {busy ? (
              <p className="help">
                The reviewed terms are frozen. Complete or decline the request
                in your wallet. Wait for confirmation before retrying.
              </p>
            ) : (
              <button className="btn bare" type="button" onClick={refresh}>
                <RefreshCw />
                Refresh review
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
function AccountReview({ account }: { account: Account }) {
  const review = useResource(
    account.address,
    async () => {
      const data = readReview(account.address);
      if (deadlinePassed(data, Date.now())) return { data, build: null };
      const { build } = await buildReview(account, data);
      return { data, build };
    },
    "Could not verify the mandate with devnet. Return to the planner or refresh.",
  );
  if (review.pending || review.loading)
    return (
      <div className="panel inset">
        <Loading label="Checking balances, limits, prices and fees" />
      </div>
    );
  if (!review.data)
    return (
      <div className="panel inset stack">
        <Notice>{review.error}</Notice>
        <div className="row wrap">
          <Link href={editRequest} className="btn primary">
            Return to planner
          </Link>
          <button
            type="button"
            className="btn secondary"
            onClick={review.refresh}
          >
            Refresh review
          </button>
        </div>
      </div>
    );
  return (
    <Approval
      account={account}
      review={review.data.data}
      initial={review.data.build}
      refresh={review.refresh}
    />
  );
}
export function MandateReview() {
  const { account, walletOnly } = useWallet();
  if (walletOnly)
    return (
      <PageHeading
        title="New mandates are paused"
        description="You can still save a draft and view your devnet balances."
      >
        <Link href="/planner" className="btn secondary">
          <ArrowLeft /> Back to planner
        </Link>
      </PageHeading>
    );
  return (
    <>
      <PageHeading
        title="Review mandate"
        description="Approval fixes these terms. To change them later, cancel, recover and start again."
      >
        <Link href={editRequest} className="btn secondary">
          <ArrowLeft />
          Edit request
        </Link>
      </PageHeading>
      {account ? (
        <AccountReview key={account.address} account={account} />
      ) : (
        <RequiredWallet />
      )}
    </>
  );
}
