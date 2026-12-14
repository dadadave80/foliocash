import type { Health } from "@foliocash/contracts";
import { moment } from "../lib/format";
import { Notice } from "./Common";
export function ServiceHealth({ health }: { health: Health }) {
  const event = (at: number | null) => (at === null ? "No record" : moment(at));
  return (
    <div className="stack tight">
      {health.ready ? (
        <strong>Planner ready</strong>
      ) : (
        <Notice>{health.reason ?? "The planner is paused."}</Notice>
      )}
      <dl className="pairs">
        <div>
          <dt>Worker heartbeat</dt>
          <dd>{event(health.heartbeatAt)}</dd>
        </div>
        <div>
          <dt>Last chain read</dt>
          <dd>{event(health.lastChainAt)}</dd>
        </div>
        <div>
          <dt>Last reference update</dt>
          <dd>{event(health.lastReferenceAt)}</dd>
        </div>
        <div>
          <dt>Last fill across mandates</dt>
          <dd>{event(health.lastFillAt)}</dd>
        </div>
        <div>
          <dt>Starter tokens</dt>
          <dd>{health.grantService}</dd>
        </div>
      </dl>
    </div>
  );
}
