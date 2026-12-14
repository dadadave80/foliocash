"use client";
import { useEffect, useRef } from "react";
import { ArrowRight } from "lucide-react";
import { SOURCE_INDICES, type PlanResponse } from "@foliocash/contracts";
import { assets, moment, units, decimalPreview } from "../lib/format";
import { routeState } from "../lib/owner/orders";
import { freshReferences, freshSnapshot } from "../lib/draft";
import { useNow } from "../lib/useResource";
import { Credit, Notice, Disclosure } from "./Common";
import { ReferencePanel } from "./ReferencePanel";

export function PlanComparison({
  plan,
  onReview,
  enabled,
}: {
  plan: PlanResponse;
  onReview: () => void;
  enabled: boolean;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const { result, details, terms } = plan;
  const state = routeState(result);
  const now = useNow(),
    snapshot = result.snapshot;
  const historical = snapshot && !freshSnapshot(snapshot, now);
  const current = freshReferences(plan.references, now);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({
      block: "start",
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
    });
  }, [plan]);
  return (
    <section
      className="panel inset comparison stack"
      aria-labelledby="results-title"
    >
      <div className="row between wrap">
        <h2 id="results-title" tabIndex={-1} ref={heading}>
          Plan comparison
        </h2>
        {snapshot && (
          <span className="help">
            {historical ? "Prior snapshot" : "Quote snapshot"} ·{" "}
            {moment(snapshot.fetchedAt)} · Slot {snapshot.contextSlot}
          </span>
        )}
      </div>
      {state === "waiting" && (
        <Notice>
          <strong>No qualifying plan found.</strong> You can revise the limits
          or authorize a mandate that waits. Your tokens may sit unused until
          cancellation or expiry.
        </Notice>
      )}
      {state === "blocked" && (
        <Notice>
          Current quotes are incomplete or unavailable. Refresh your holdings or
          revise the request before continuing.
        </Notice>
      )}
      {!current && (
        <Notice>
          Reference prices in this comparison have expired. Refresh your
          holdings and compare again.
        </Notice>
      )}
      {details[0] && (
        <div>
          <h3>
            {units(details[0].requiredCash)} Test USD{" "}
            {details[0].requiredCash === terms.target
              ? "full goal"
              : "partial goal"}
          </h3>
          <p>
            Each row aims for this same amount. Lower benchmark cost ranks first
            among the plans examined. The cost is the benchmark value sold minus
            the net quote.
          </p>
        </div>
      )}
      {result.searchTruncated && (
        <Notice>
          Search time ran out. The listed results cover only the plans examined.
        </Notice>
      )}
      {result.reasons.length > 0 && (
        <ul className="reasons">
          {result.reasons.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      )}
      {details.length > 0 && (
        <div className="plan-list">
          {details.map((q, i) => {
            const c = result.candidates.find((row) => row.id === q.id)!;
            const sale = c.legs
              .map((l) => units(l.amountIn) + " " + assets[l.sourceIndex].short)
              .join(" + ");
            return (
              <Disclosure
                key={q.id}
                open={i === 0}
                title={
                  <span className="plan-row">
                    <span>
                      <strong>
                        {i === 0
                          ? "Lowest observed cost"
                          : c.reasons.length > 0
                            ? "Baseline"
                            : "Alternative"}
                      </strong>
                      <span>{sale}</span>
                    </span>
                    <span>
                      <strong>{units(q.quotedNet)} Test USD</strong>
                      <span>Net quote</span>
                    </span>
                    <span>
                      <strong>
                        {decimalPreview(q.benchmarkCostDecimal, 7)}
                      </strong>
                      <span>Benchmark cost</span>
                    </span>
                  </span>
                }
              >
                {c.reasons.map((r) => (
                  <p className="help" key={r}>
                    {r}
                  </p>
                ))}
                <div
                  className="table-wrap"
                  tabIndex={0}
                  role="region"
                  aria-label={"Plan " + (i + 1) + " breakdown"}
                >
                  <table>
                    <thead>
                      <tr>
                        <th>Holding</th>
                        <th>Sale</th>
                        <th>Net Test USD</th>
                        <th>Remaining holdings</th>
                        <th>Remaining cap</th>
                      </tr>
                    </thead>
                    <tbody>
                      {SOURCE_INDICES.map((j) => {
                        const leg = c.legs.find((l) => l.sourceIndex === j);
                        return (
                          <tr key={j}>
                            <th>{assets[j].short}</th>
                            <td>{leg ? units(leg.amountIn) : "—"}</td>
                            <td>{leg ? units(leg.minOut) : "—"}</td>
                            <td>{units(q.residualHoldings[j])}</td>
                            <td>{units(q.remainingCaps[j])}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="row wrap between">
                  <span>
                    Cash remaining to raise{" "}
                    <strong>{units(q.remainingCash)} Test USD</strong>
                  </span>
                  <span>
                    Final surplus{" "}
                    <strong>{units(q.finalSurplus)} Test USD</strong>
                  </span>
                </div>
                <div className="fees">
                  {q.fees.map((f) => (
                    <p key={f.sourceIndex}>
                      <strong>{assets[f.sourceIndex].short}</strong> · Trading
                      fee {units(f.tradeFee)} {assets[f.sourceIndex].short},
                      including protocol {units(f.protocolFee)} and fund{" "}
                      {units(f.fundFee)}. Creator fee {units(f.creatorFee)}{" "}
                      {f.creatorFeeSide === "source"
                        ? assets[f.sourceIndex].short
                        : "Test USD"}
                      .
                    </p>
                  ))}
                  <p>
                    Exact cost{" "}
                    <code>
                      {q.exactCost.num}/{q.exactCost.den}
                    </code>
                  </p>
                </div>
              </Disclosure>
            );
          })}
        </div>
      )}
      <div className="help">
        {result.evaluated} candidates evaluated in {result.elapsedMs} ms. Net
        quotes include swap fees. The planner checks new quotes before
        execution. Sale quantities can change within your fixed limits.
      </div>
      <ReferencePanel values={plan.references} />
      <div className="row between wrap">
        <Credit />
        {state !== "blocked" && (
          <button
            type="button"
            onClick={onReview}
            disabled={!enabled || !current}
            className="btn primary"
          >
            Review mandate <ArrowRight />
          </button>
        )}
      </div>
    </section>
  );
}
