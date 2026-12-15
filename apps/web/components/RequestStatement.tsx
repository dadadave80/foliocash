import { useMemo, useState } from "react";
import Link from "next/link";
import { Check, CircleDot, Clock, RefreshCw } from "lucide-react";
import {
  SOURCE_INDICES,
  type DevnetConfig,
  type ExecutionReceipt,
  type MandateStatus,
} from "@foliocash/contracts";
import { FINALIZED_SALES_WINDOW, readFinalizedSales } from "@foliocash/sdk";
import { browserRpc, type ChainPosition } from "../lib/owner/chain";
import { verifyFill } from "../lib/receipts";
import { message } from "../lib/draft";
import { useNow } from "../lib/useResource";
import {
  amount6,
  barWidth,
  dash,
  minimumPrice,
  salePrice,
} from "../lib/requestFormat";
import {
  requestView,
  reconcileSales,
  successful,
  type RequestView,
} from "../lib/requestView";
import type { Account } from "../lib/session";
import type { useAttempts } from "./Attempts";
import { Loading, Notice, SourceName } from "./Common";
import { OwnerActivity, type useJournal } from "./OwnerActivity";
import { useWallet } from "./PrivyProvider";
import type { ReturnActions } from "./RecoveryPanel";
import { RequestActions } from "./RequestActions";
import { RequestDetails } from "./RequestDetails";
import { CopyButton, TxLink } from "./Shell";

function Outcome({
  view,
  position,
}: {
  view: RequestView;
  position: ChainPosition;
}) {
  const { mandate: m } = position;
  return (
    <section aria-labelledby="outcome-title" className="outcome">
      <h1 id="outcome-title">
        {view.headline.replace(" Test USD", "\u00a0Test\u00a0USD")}
      </h1>
      <p>{view.sentence}</p>
      <div className="request-progress">
        <span className="request-status">
          {view.completed ? (
            <span className="status-finished">
              <Check aria-hidden />
            </span>
          ) : view.sold ? (
            <span className="status-partly" aria-hidden />
          ) : (
            <CircleDot aria-hidden />
          )}
          {view.state === "Watching" && !view.watching ? "Active" : view.state}
        </span>
        <span className="request-meter" aria-hidden="true">
          <span
            style={{ width: barWidth(m.accounting.raised, m.terms.target) }}
          />
        </span>
        <span>
          {view.received} of {view.target} Test USD
        </span>
      </div>
      {(view.until || view.priceAge) && (
        <div className="request-facts">
          {view.until && (
            <span>
              <Clock aria-hidden />
              {view.until}
            </span>
          )}
          {view.priceAge && (
            <span>
              <RefreshCw aria-hidden />
              {view.priceAge}
            </span>
          )}
        </div>
      )}
    </section>
  );
}

function SalesTable({
  view,
  position,
  breakdown,
}: {
  view: RequestView;
  position: ChainPosition;
  breakdown: ReturnType<typeof reconcileSales>;
}) {
  const {
    mandate: { terms, accounting },
    vaults,
  } = position;
  const digits = Math.max(...accounting.spent.map((x) => amount6(x).length));
  return (
    <section aria-labelledby="sold-title" className="request-section">
      <h2 id="sold-title">Sold by token</h2>
      <div
        className="request-scroll"
        role="region"
        aria-labelledby="sold-title"
        tabIndex={0}
      >
        <table className="request-sales">
          <thead>
            <tr>
              <th scope="col">Token</th>
              <th scope="col">Sold of limit</th>
              <th scope="col">Test USD received</th>
              <th scope="col">Price you got vs your minimum</th>
              <th scope="col">Left in vault</th>
            </tr>
          </thead>
          <tbody>
            {SOURCE_INDICES.map((i) => {
              const floor = terms.floors[i],
                limit = terms.caps[i],
                sold = accounting.spent[i];
              const balance = vaults[i],
                credit = breakdown?.received[i];
              const price = credit && salePrice(sold, credit, floor);
              const waiting =
                view.completed &&
                balance !== null &&
                balance !== "0" &&
                balance !== "unavailable";
              return (
                <tr key={i}>
                  <th scope="row">
                    <SourceName index={i} short />
                  </th>
                  <td>
                    {limit === "0" ? (
                      "Protected"
                    ) : (
                      <div className="sold-amount">
                        <div>
                          <span
                            className={
                              sold === "0" ? "request-zero" : undefined
                            }
                            style={{
                              minWidth: view.sold
                                ? "max(5.65em, " + (digits - 0.45) + "ch)"
                                : undefined,
                            }}
                          >
                            {sold === "0" ? dash : amount6(sold)}
                          </span>{" "}
                          of {amount6(limit)}
                        </div>
                        <span className="request-meter" aria-hidden="true">
                          <span style={{ width: barWidth(sold, limit) }} />
                        </span>
                      </div>
                    )}
                  </td>
                  <td
                    className={
                      sold === "0" || !credit ? "request-zero" : undefined
                    }
                  >
                    {sold === "0" || !credit ? dash : amount6(credit)}
                  </td>
                  <td>
                    <div className="request-price">
                      {price ? (
                        <>
                          <Check aria-hidden />
                          {price.price}
                        </>
                      ) : (
                        <span className="request-zero">{dash}</span>
                      )}
                      {limit !== "0" && (
                        <span>
                          {price ? (
                            <>
                              <span className="price-above">
                                {price.above}% above
                              </span>{" "}
                              your {minimumPrice(floor)} minimum
                            </>
                          ) : (
                            <>Your minimum is {minimumPrice(floor)}</>
                          )}
                        </span>
                      )}
                    </div>
                  </td>
                  <td
                    className={
                      balance === "0" || balance === null
                        ? "request-zero"
                        : waiting
                          ? "awaiting-return"
                          : undefined
                    }
                  >
                    {balance === "unavailable"
                      ? "Unknown"
                      : amount6(balance ?? "0")}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Total</th>
              <td />
              <td>{view.sold ? amount6(accounting.raised) : dash}</td>
              <td />
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="request-terms">
        {view.terms.replace(/ Test USD/g, "\u00a0Test\u00a0USD")}
      </p>
    </section>
  );
}

function Timeline({ view }: { view: RequestView }) {
  return (
    <section aria-labelledby="timeline-title" className="request-section">
      <h2 id="timeline-title">Timeline</h2>
      <ol className="request-timeline">
        {view.timeline.map((row) => (
          <li className={"step-" + row.marker} key={row.signature ?? row.text}>
            <span aria-hidden="true" className="step-mark">
              {row.marker === "done" && <Check />}
            </span>
            <div>
              {row.time && <span className="step-time">{row.time}</span>}
              <span className="step-caption">
                {row.text.replace(/ Test USD/g, "\u00a0Test\u00a0USD")}
              </span>
              {row.signature && <TxLink signature={row.signature} />}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

type Props = {
  position: ChainPosition;
  config: DevnetConfig;
  account: Account;
  history: ReturnType<typeof useJournal>;
  actions?: ReturnActions;
  service: MandateStatus | null;
  attempts: ReturnType<typeof useAttempts>;
  refresh: () => void;
  pending: boolean;
  serviceError: string | null;
};

function useSaleChecks({ position, config, attempts }: Props) {
  const m = position.mandate;
  const history = useMemo(
    () => (!attempts.mismatch && attempts.history) || [],
    [attempts.history, attempts.mismatch],
  );
  const records = useMemo(() => reconcileSales(m, history, null), [m, history]);
  // Match results to the checked bytes and terms. A later poll can change
  // a receipt without changing the cumulative total or the sequence.
  const scope = useMemo(
    () => JSON.stringify([m, config.registry.registryHash]),
    [m, config.registry.registryHash],
  );
  const source = useMemo(
    () => JSON.stringify([scope, history]),
    [scope, history],
  );
  const [checking, setChecking] = useState(false);
  const [directRead, setFinalized] = useState<{
    scope: string;
    receipts: ExecutionReceipt[];
  } | null>(null);
  const [verifiedSource, setVerified] = useState<string | null>(null);
  const [error, setIssue] = useState<{
    source: string;
    message: string;
  } | null>(null);
  const finalized = directRead?.scope === scope ? directRead.receipts : null;
  const verified = verifiedSource === source;
  const issue = error?.source === source ? error.message : null;
  const withinWindow =
    BigInt(m.accounting.sequence) <= BigInt(FINALIZED_SALES_WINDOW);

  async function check(direct: boolean) {
    if (checking) return;
    setChecking(true);
    setIssue(null);
    try {
      if (direct) {
        const result = await readFinalizedSales(
          browserRpc(),
          m,
          config.registry,
        );
        setFinalized({ scope, receipts: result });
      } else {
        for (const attempt of history) {
          if (attempt.receipt)
            await verifyFill(
              browserRpc(),
              m,
              config.registry,
              attempt,
              history,
            );
        }
        setVerified(source);
      }
    } catch (error) {
      setIssue({
        source,
        message: direct
          ? "Couldn’t verify every sale in the last " +
            FINALIZED_SALES_WINDOW +
            " transactions. Try again after finalization."
          : message(
              error,
              "The public devnet RPC couldn’t verify this transaction. Check the explorer or try again.",
            ),
      });
    } finally {
      setChecking(false);
    }
  }

  return {
    breakdown: finalized ? reconcileSales(m, history, finalized) : records,
    checking,
    verified,
    finalized: !!finalized,
    issue,
    withinWindow,
    verify: records || withinWindow ? () => check(!records) : null,
    direct: records && withinWindow ? () => check(true) : null,
    showRecorded:
      records && finalized
        ? () => {
            setFinalized(null);
            setVerified(null);
            setIssue(null);
          }
        : null,
  };
}

export function RequestStatement(props: Props) {
  const {
    position,
    config,
    account,
    history,
    attempts,
    service,
    refresh,
    pending,
    serviceError,
    actions,
  } = props;
  const { walletOnly } = useWallet();
  const entries = history.data ?? [];
  const now = useNow(service?.health);
  const checks = useSaleChecks(props);
  const view = requestView(
    position,
    entries,
    checks.breakdown,
    service?.health ?? null,
    now,
    !!walletOnly,
    config.planner,
  );
  const m = position.mandate;

  return (
    <div className="request-statement" data-state={view.state}>
      <nav aria-label="Breadcrumb" className="request-crumb">
        <Link href="/portfolio">Requests</Link>
        <span aria-hidden="true">/</span>
        <span>
          {view.target} Test USD request{view.date && " · " + view.date}
        </span>
        <CopyButton chip label="request address" text={m.address} />
      </nav>
      <Outcome view={view} position={position} />
      <RequestActions
        view={view}
        prepare={actions?.prepare}
        busy={actions?.busy}
      />
      {actions?.issue && <Notice tone="danger">{actions.issue}</Notice>}
      {serviceError && !view.completed && (
        <Notice>{serviceError} You can still cancel directly on devnet.</Notice>
      )}
      {(history.error || entries.some((e) => !successful(e))) && (
        <OwnerActivity account={account} history={history} inline />
      )}
      <SalesTable
        view={view}
        position={position}
        breakdown={checks.breakdown}
      />
      {view.sold &&
        !checks.breakdown &&
        (attempts.loading ? (
          <Loading label="Checking sales" />
        ) : (
          <p role="status" className="request-history-note">
            {attempts.mismatch
              ? "The sale history belongs to a different deployment. "
              : attempts.history
                ? "The planner’s receipts don’t match the full history. "
                : ""}
            {checks.withinWindow
              ? "Verify " +
                (m.accounting.sequence === "1" ? "the receipt" : "receipts") +
                " to see the sale breakdown."
              : "The full history exceeds the " +
                FINALIZED_SALES_WINDOW +
                "-transaction direct check."}{" "}
            The total comes from the request account.
          </p>
        ))}
      <Timeline view={view} />
      <RequestDetails
        view={view}
        position={position}
        config={config}
        service={service}
        checks={checks}
        refresh={refresh}
        pending={pending}
        error={serviceError ?? attempts.error}
      />
    </div>
  );
}

export type SaleChecks = ReturnType<typeof useSaleChecks>;
