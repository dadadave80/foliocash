import type { SourceIndex } from "@foliocash/contracts";
import { Check, Undo2 } from "lucide-react";
import type { RequestView } from "../lib/requestView";
import { SourceName } from "./Common";

export function RequestActions({
  view,
  prepare,
  busy = false,
}: {
  view: RequestView;
  prepare?: (index?: SourceIndex) => void;
  busy?: boolean;
}) {
  const { completed, panel } = view;
  const { jobs, done, needsOwner } = panel;
  return (
    <section
      aria-labelledby="action-title"
      className={"request-actions" + (needsOwner ? " needs-owner" : "")}
    >
      <div className="action-intro">
        <span className="action-label">
          {needsOwner ? "One thing left" : "Nothing to do"}
        </span>
        <h2 id="action-title">{panel.title}</h2>
        {completed && (
          <span className="vault-count">
            {done} of {jobs.length} done
            <span aria-hidden="true">
              {jobs.map((job, i) => (
                <i key={job.index} className={i < done ? "finished" : ""} />
              ))}
            </span>
          </span>
        )}
        {needsOwner ? (
          <p>
            One wallet signature each. Closing a vault also returns the small
            deposit that kept it open. Works even if FolioCash is offline.
          </p>
        ) : (
          !completed && (
            <p>Anything unsold waits in its vault until you take it back.</p>
          )
        )}
        {!prepare && (needsOwner || !completed) && (
          <a href="/evidence#recovery">Return to wallet with the CLI</a>
        )}
      </div>
      {completed ? (
        <ul className="request-vaults">
          {jobs.map((job) => (
            <li key={job.index}>
              <div className="vault-state">
                <SourceName short index={job.index} />
                {job.done ? (
                  <span>{job.status}</span>
                ) : job.value === "unavailable" ? (
                  <span className="error-text">
                    Unable to verify this vault
                  </span>
                ) : job.hasTokens ? (
                  <span>
                    <strong>{job.amount}</strong> still in its vault
                  </span>
                ) : (
                  <span>Vault is empty</span>
                )}
              </div>
              {job.done ? (
                <Check className="vault-check" aria-hidden />
              ) : (
                prepare &&
                job.amount !== null && (
                  <button
                    type="button"
                    className={
                      job.index === panel.primary
                        ? "request-primary"
                        : "request-quiet"
                    }
                    disabled={busy || job.pending}
                    onClick={() => prepare(job.index)}
                  >
                    {job.hasTokens && <Undo2 aria-hidden />}
                    {job.pending ? "Return pending" : job.action}
                    {(job.pending || !job.hasTokens) && (
                      <span className="sr-only"> for {job.name}</span>
                    )}
                  </button>
                )
              )}
            </li>
          ))}
        </ul>
      ) : (
        prepare && (
          <button
            type="button"
            className="request-quiet"
            disabled={busy || panel.stopping}
            onClick={() => prepare()}
          >
            {panel.stopping
              ? "Cancellation pending"
              : busy
                ? "Checking request…"
                : panel.stop}
          </button>
        )
      )}
    </section>
  );
}
