import {
  MIN_UNATTENDED_RECEIPT,
  type BuildResponse,
} from "@foliocash/contracts";
import { api, assertSameDeployment } from "../api";
import type { Review } from "../review";
import { ensure, freshReferences, freshSnapshot } from "../draft";
import { type Account, checkSelected } from "../session";
import {
  checkBuild,
  verifyCreate,
  routeState,
  type TermsOfSend,
} from "./orders";
import { browserRpc, type BrowserRpc } from "./chain";

export async function buildReview(
  account: Account,
  review: Review,
  rpc: BrowserRpc = browserRpc(),
) {
  checkSelected(account);
  const { params, config } = review;
  const [live, p] = await Promise.all([api.config(), api.portfolio(account)]);
  assertSameDeployment(config, live);
  assertSameDeployment(config, p.config);
  ensure(
    p.health.ready && freshReferences(p.references),
    "New authorizations are paused. Check service status or refresh prices.",
  );
  ensure(
    params.terms.caps.every((cap, i) => BigInt(cap) <= BigInt(p.balances[i])),
    "One or more caps exceed your available balance. Edit the planner before signing.",
  );
  ensure(
    BigInt(params.terms.expiresAtUnixSeconds) > BigInt(p.unixTimestamp),
    "The deadline has passed. Compare plans again to set a new one.",
  );
  const build = await api.build(account, params);
  const order = await verifyCreate(rpc, config, params, build);
  checkSelected(account);
  return { build, order };
}
export function needsWarning(build: BuildResponse) {
  const r = build.plan.result;
  return (
    routeState(r) === "waiting" ||
    BigInt(r.candidates[0]?.quotedNet ?? "0") < MIN_UNATTENDED_RECEIPT
  );
}

export const currentFunding = (build: BuildResponse) =>
  freshReferences(build.plan.references) &&
  freshSnapshot(build.plan.result.snapshot);

export type Refresh = (
  rpc: BrowserRpc,
  account: Account,
  review: Review,
) => Promise<BuildResponse>;
export const refreshFunding: Refresh = async (rpc, account, review) =>
  (await buildReview(account, review, rpc)).build;

// A refreshed quote can supply evidence that the same terms are still
// eligible. The new unsigned transaction can never replace a signed one.
export function checkFunding(
  record: TermsOfSend,
  build: BuildResponse | undefined,
  acknowledged: boolean,
  confirmedRecipient?: string,
) {
  const action = record.action;
  ensure(action.kind === "create" && build, "Open a fresh funding review.");
  ensure(
    action.params.recipient === action.params.owner
      ? confirmedRecipient === undefined
      : confirmedRecipient === action.params.recipient,
    "Confirm the exact recipient wallet on this review before funding.",
  );
  checkBuild(action.config, action.params, build);
  ensure(
    record.feeLamports === build.feeLamports &&
      record.maximumDebitLamports === build.maximumDebitLamports &&
      action.lookupTableAddress === build.lookupTableAddress,
    "The cost or account list changed. Check Wallet activity before starting again.",
  );
  ensure(
    !needsWarning(build) || acknowledged,
    "Your funds may now wait unused until cancellation or expiry. Check Wallet activity and review again after expiry.",
  );
}
