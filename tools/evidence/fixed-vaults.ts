/** The two fixed public histories returned exactly the unsold caps.
 * Do not apply that historical assumption to a live mandate with donations. */
import {
  SOURCE_INDICES,
  type ExecuteBatchParams,
  type MandateView,
  type RegistryView,
} from "@foliocash/contracts";
import type { ExecutionRecord } from "@foliocash/sdk";
import { tokenBalances } from "../program-tests/gate-effects";
import type { Confirmed } from "../program-tests/gate-evidence";
import { ensure } from "./files";

export type FixedReturns = readonly { sourceIndex: number; returned: string }[];

/** Call after signature, account-index and trace verification for each row.
 * A failed execution has no committed event, including one that ran a CPI.
 * Likewise an unexecuted suffix has no debit. */
export function fixedVaultHistory(m: MandateView, r: RegistryView) {
  let remaining = m.terms.caps.map(BigInt);
  let sequence = 0n;
  function observe(
    meta: Pick<
      Confirmed["meta"],
      "err" | "preTokenBalances" | "postTokenBalances"
    >,
    params: ExecuteBatchParams,
    event: ExecutionRecord | undefined,
  ) {
    ensure(
      (meta.err === null) === !!event &&
        (!event ||
          (event.mandate === m.address &&
            event.kind === params.kind &&
            event.sequenceBefore === String(sequence) &&
            event.sequenceAfter === String(sequence + 1n) &&
            event.legs.length <= params.legs.length)),
      "FIXED_VAULT_SEQUENCE",
    );
    const before = tokenBalances.parse(meta.preTokenBalances);
    const after = tokenBalances.parse(meta.postTokenBalances);
    const next = [...remaining];
    for (const [i, signed] of params.legs.entries()) {
      const source = signed.sourceIndex,
        mint = r.sources[source].mint;
      const leg = event?.legs[i];
      ensure(
        !leg || (leg.sourceIndex === source && leg.debit === signed.amountIn),
        "FIXED_VAULT_DEBIT",
      );
      next[source] -= BigInt(leg?.debit ?? "0");
      const matches = (row: (typeof before)[number]) =>
        row.owner === m.address && row.mint === mint;
      const pre = before.filter(matches),
        post = after.filter(matches);
      ensure(
        pre.length === 1 &&
          post.length === 1 &&
          pre[0].accountIndex === post[0].accountIndex &&
          pre[0].uiTokenAmount.amount === String(remaining[source]) &&
          post[0].uiTokenAmount.amount === String(next[source]),
        "FIXED_VAULT_BALANCE",
      );
    }
    remaining = next;
    if (event) sequence++;
  }
  function finish(recoveries: FixedReturns) {
    ensure(
      m.accounting.sequence === String(sequence) &&
        recoveries.length === m.terms.caps.filter((cap) => cap !== "0").length,
      "FIXED_VAULT_HISTORY",
    );
    for (const j of SOURCE_INDICES) {
      const returned = recoveries.find((rec) => rec.sourceIndex === j);
      ensure(
        remaining[j] + BigInt(m.accounting.spent[j]) ===
          BigInt(m.terms.caps[j]) &&
          (m.terms.caps[j] === "0"
            ? !returned
            : returned?.returned === String(remaining[j])),
        "FIXED_VAULT_RETURN",
      );
    }
  }
  return { observe, finish };
}

export function checkDemoCosts(
  row: Pick<Confirmed["meta"], "preBalances" | "postBalances" | "fee">,
  keys: string[],
  expected: ReadonlyMap<string, bigint>,
  fee: bigint,
) {
  ensure(
    new Set(keys).size === keys.length &&
      keys.length === row.preBalances.length &&
      keys.length === row.postBalances.length &&
      BigInt(row.fee) === fee &&
      [...expected.keys()].every((k) => keys.includes(k)),
    "DEMO_NATIVE_LAYOUT",
  );
  for (const [i, key] of keys.entries()) {
    const change = expected.get(key) ?? 0n;
    const before = BigInt(row.preBalances[i]),
      after = BigInt(row.postBalances[i]);
    ensure(
      after - before === change &&
        (i === 0 ||
          change === 0n ||
          (change > 0n ? before === 0n : after === 0n)),
      "DEMO_NATIVE_EFFECT",
    );
  }
}
