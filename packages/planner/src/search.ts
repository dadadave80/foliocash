import {
  MandateTermsSchema,
  PlanningResultSchema,
  SOURCE_INDICES,
  U64_MAX,
  type CandidatePlan,
  type MandateTerms,
  type PlanningResult,
  type SourceIndex,
  type Triple,
} from "@foliocash/contracts";
import { formatUnits } from "@foliocash/sdk";
import {
  allocate,
  baselines,
  boundaries,
  type Evaluate,
  type Label,
  type Sellable,
} from "./baselines";
import { PlannerError, digest } from "./data/provenance";
import { explainCandidate, MIN_UNATTENDED_RECEIPT } from "./explain";
import { isOpen, makeQuoter } from "./quote";
import { scoreBasis, zeroes, type Amounts } from "./score";
import { assertFresh, snapshotId, validUntilSlot } from "./snapshot";
import type { MarketSnapshot } from "./types";

const LIMIT = Symbol("candidate limit"),
  TIMEOUT = Symbol("search timeout");
const FULL_LIMIT = 2048,
  PARTIAL_LIMIT = 256;
const names = ["Test A", "Test B", "Test C"];
const min = (a: bigint, b: bigint) => (a < b ? a : b);
type Guard = () => void;
type Source = Sellable & {
  edge: bigint;
  passes: (x: bigint, q: bigint) => boolean;
};
type Ranked = {
  key: string;
  inputs: Amounts;
  outputs: Amounts;
  net: bigint;
  cost: bigint;
  labels: Set<Label>;
};

function source(
  m: MarketSnapshot,
  t: MandateTerms,
  i: SourceIndex,
  check: Guard,
  reasons: Set<string>,
): Source {
  const p = m.pools[i],
    quote = makeQuoter(p);
  const termCap = BigInt(t.caps[i]),
    spent = BigInt(m.mandate?.accounting.spent[i] ?? "0");
  const available = BigInt(m.balances[i]),
    n = BigInt(t.floors[i].num),
    d = BigInt(t.floors[i].den);
  const name = names[i];
  let cap = min(min(termCap - spent, available), quote.maxInput);
  if (termCap === 0n) reasons.add(name + " is protected.");
  else if (cap === 0n)
    reasons.add(name + " has no remaining authorized inventory.");
  else if (!isOpen(p, m.unixTimestamp)) {
    reasons.add(name + " pool is closed to swaps at the observed chain time.");
    cap = 0n;
  } else if (available < termCap - spent)
    reasons.add(name + " vault inventory binds before its cap.");
  const cache = new Map<bigint, bigint>();
  const output = (x: bigint) => {
    if (x === 0n) return 0n;
    const cached = cache.get(x);
    if (cached !== undefined) return cached;
    check();
    const q = quote.output(x);
    cache.set(x, q);
    return q;
  };
  const passes = (x: bigint, q: bigint) =>
    x > 0n && x <= cap && q > 0n && q * d >= x * n;
  const capOut = output(cap);
  let edge = cap;
  if (cap !== 0n && !passes(cap, capOut)) {
    reasons.add(
      capOut === 0n
        ? name + " output rounds to zero."
        : name +
            " cannot sell its entire cap at the fixed floor with current liquidity, fees and rounding.",
    );
    // Output is monotone but the rounded exchange rate need not be. Jump past
    // ranges ruled out by q(x)*d/n, then probe smaller and adjacent amounts.
    for (let k = 0; k < 12 && edge > 0n; k++) {
      const q = output(edge);
      if (passes(edge, q)) break;
      edge = (q * d) / n;
    }
    if (!passes(edge, output(edge))) {
      let high = edge,
        low = 0n;
      for (let x = edge / 2n; x > 0n; x /= 2n) {
        if (passes(x, output(x))) {
          low = x;
          break;
        }
        high = x;
      }
      if (low > 0n)
        while (high - low > 1n) {
          const mid = (low + high) / 2n;
          if (passes(mid, output(mid))) low = mid;
          else high = mid;
        }
      edge = low;
    }
  }
  const capacity = output(edge);
  const inverseCache = new Map<bigint, bigint | null>();
  const inverse = (wanted: bigint): bigint | null => {
    if (wanted > capOut) return null;
    let lo = 0n,
      hi = cap;
    while (hi - lo > 1n) {
      const mid = (hi + lo) / 2n;
      if (output(mid) >= wanted) hi = mid;
      else lo = mid;
    }
    return hi;
  };
  const amountFor = (wanted: bigint) => {
    if (wanted === 0n) return 0n;
    if (inverseCache.has(wanted)) return inverseCache.get(wanted)!;
    let x = inverse(wanted);
    if (x !== null && !passes(x, output(x))) {
      // A one-unit rounding gap can fail at the first inverse and pass at the next.
      for (
        let probe = 0;
        probe < 2 && x !== null && !passes(x, output(x));
        probe++
      )
        x = inverse(output(x) + 1n);
      if (x !== null && !passes(x, output(x))) x = null;
    }
    inverseCache.set(wanted, x);
    return x;
  };
  return { cap, capacity, amountFor, output, passes, edge };
}

function grid(
  goal: bigint,
  steps: bigint,
  legs: Triple<Source>,
  evaluate: Evaluate,
  check: Guard,
) {
  const seen = new Set<string>();
  for (let a = 0n; a <= steps; a++)
    for (let b = 0n; b <= steps - a; b++) {
      check();
      const split = [
        (goal * a) / steps,
        (goal * b) / steps,
        (goal * (steps - a - b)) / steps,
      ];
      const remainder = goal - split[0] - split[1] - split[2];
      for (const r of SOURCE_INDICES) {
        const targets = split.slice() as Amounts;
        targets[r] += remainder;
        const key = targets.join(",");
        if (!seen.has(key)) {
          seen.add(key);
          const inputs = allocate(targets, legs);
          if (inputs) evaluate(inputs, "search");
        }
        if (remainder === 0n) break;
      }
    }
}

function refine(
  goal: bigint,
  legs: Triple<Source>,
  best: () => Ranked | undefined,
  evaluate: Evaluate,
  check: Guard,
) {
  for (let step = goal / 64n; step > 0n; step /= 2n) {
    const candidate = best();
    if (!candidate) break;
    for (const i of SOURCE_INDICES)
      for (const j of SOURCE_INDICES) {
        check();
        if (i === j || candidate.outputs[i] < step) continue;
        const move = candidate.outputs.slice() as Amounts;
        move[i] -= step;
        move[j] += step;
        const inputs = allocate(move, legs);
        if (inputs) evaluate(inputs, "search");
      }
  }
}

function compare(a: Ranked, b: Ranked) {
  if (a.cost !== b.cost) return a.cost < b.cost ? -1 : 1;
  const fewer =
    a.inputs.filter((x) => x > 0n).length -
    b.inputs.filter((x) => x > 0n).length;
  if (fewer) return fewer;
  return a.key === b.key ? 0 : a.key < b.key ? -1 : 1;
}

export type SearchOptions = {
  /** Optional tighter operator budget. The invocation is always capped at two seconds. */
  budgetMs?: number;
  /** Monotonic elapsed-time source for deterministic budget tests. */
  clock?: () => number;
  /** Only interactive drafts need a price estimate. Keep recorded comparisons reproducible. */
  explainDraftShortfall?: boolean;
};

export function plan(
  m: MarketSnapshot | null,
  terms?: MandateTerms,
  options: SearchOptions = {},
): PlanningResult {
  return rank(m, terms, options);
}

/** Attest a saved comparison at its original observation time without
 * exposing a stale candidate as a proposal for new authorizations. */
export function matchesRecordedPlan(
  market: MarketSnapshot,
  terms: MandateTerms,
  result: PlanningResult,
): boolean {
  const saved = PlanningResultSchema.parse(result);
  const replay = rank(market, terms, {}, market.snapshot.fetchedAt);
  return (
    !replay.searchTruncated &&
    replay.feasibility !== "unknown" &&
    digest({ ...replay, elapsedMs: 0 }) === digest({ ...saved, elapsedMs: 0 })
  );
}

/** Historical launch projections share the bounded search, but return only
 * quote evidence. A projection is never an execution candidate or a live read.
 * The observed time is frozen. The per-search computation deadline is not. */
export function rankProjection(
  input: Omit<MarketSnapshot, "mandate" | "snapshot"> & {
    snapshot: Omit<MarketSnapshot["snapshot"], "id">;
  },
  terms: MandateTerms,
  observedAt: number,
  budgetMs?: number,
) {
  if (!Number.isSafeInteger(observedAt) || terms.mode !== "complete_only")
    throw new Error(
      "A projection requires an observation time and a full cash goal.",
    );
  const base = { ...input, mandate: null };
  const m = {
    ...base,
    snapshot: { ...base.snapshot, id: snapshotId(base) },
  };
  const result = rank(m, terms, { budgetMs }, observedAt);
  const first = result.candidates[0];
  const quote =
    first && !result.searchTruncated ? explainCandidate(m, first, terms) : null;
  return {
    feasibility: result.feasibility,
    searchTruncated: result.searchTruncated,
    evaluated: result.evaluated,
    reasons: result.reasons,
    quote: quote && {
      quotedNet: quote.quotedNet,
      benchmarkCostDecimal: quote.benchmarkCostDecimal,
      fees: quote.fees,
    },
  };
}

function rank(
  m: MarketSnapshot | null,
  terms: MandateTerms | undefined,
  options: SearchOptions,
  observedAt?: number,
): PlanningResult {
  const clock = options.clock ?? (() => performance.now());
  const start = clock();
  const budget = options.budgetMs ?? 2000;
  if (!Number.isFinite(budget) || budget < 0)
    throw new RangeError("Invalid search budget");
  const deadline = start + Math.min(2000, budget);
  const check = () => {
    if (clock() >= deadline) throw TIMEOUT;
  };
  const reasons = new Set<string>();
  let evaluated = 0,
    searchTruncated = false,
    unavailable = false,
    validated = false,
    required = 0n,
    remaining = 0n;
  let scored: ReturnType<typeof scoreBasis> | undefined;
  let quotedAtCaps: bigint | undefined;
  let termId = "";
  const ranked = new Map<string, Ranked>();
  const elapsed = () => Math.max(0, Math.ceil(clock() - start));
  function empty(
    feasibility: "constraint_violation" | "no_plan_found" | "unknown",
    message: string,
  ): PlanningResult {
    reasons.add(message);
    return PlanningResultSchema.parse({
      feasibility,
      candidates: [],
      snapshot: validated ? (m?.snapshot ?? null) : null,
      reasons: [...reasons],
      evaluated,
      elapsedMs: elapsed(),
      searchTruncated,
    });
  }
  if (!m)
    return empty(
      "unknown",
      "Fresh devnet quotes and CoinGecko references are required.",
    );
  try {
    check();
    assertFresh(m, observedAt);
    validUntilSlot(m);
    validated = true;
    const parsed = MandateTermsSchema.safeParse(m.mandate?.terms ?? terms);
    if (!parsed.success)
      return empty(
        "constraint_violation",
        "Review the target, caps, expiry, surplus and fixed floors.",
      );
    const t = parsed.data;
    termId = digest(t);
    if (
      m.mandate &&
      terms &&
      digest(MandateTermsSchema.parse(terms)) !== termId
    )
      return empty(
        "constraint_violation",
        "Requested terms differ from the funded mandate.",
      );
    if (m.mandate && m.mandate.accounting.lifecycle !== "active")
      return empty("constraint_violation", "Mandate is no longer active.");
    if (m.mandate && BigInt(m.mandate.accounting.sequence) === U64_MAX)
      return empty(
        "constraint_violation",
        "Sequence exhausted. Cancel and recover the remaining inventory.",
      );
    if (BigInt(t.expiresAtUnixSeconds) <= BigInt(m.unixTimestamp))
      return empty("constraint_violation", "The mandate has expired.");
    if (!m.mandate && t.caps.some((x, i) => BigInt(x) > BigInt(m.balances[i])))
      return empty(
        "constraint_violation",
        "A proposed deposit exceeds the wallet balance.",
      );
    remaining = BigInt(t.target) - BigInt(m.mandate?.accounting.raised ?? "0");
    const maxNet = remaining + BigInt(t.surplus);
    const basis = scoreBasis(m.references);
    scored = basis;
    const legs = SOURCE_INDICES.map((i) =>
      source(m, t, i, check, reasons),
    ) as Triple<Source>;
    unavailable = SOURCE_INDICES.some(
      (i) =>
        BigInt(t.caps[i]) > BigInt(m.mandate?.accounting.spent[i] ?? "0") &&
        BigInt(m.balances[i]) > 0n &&
        !isOpen(m.pools[i], m.unixTimestamp),
    );
    const observedCapacity = legs.reduce((sum, l) => sum + l.capacity, 0n);
    if (observedCapacity < remaining) {
      // A smaller floor-constrained probe is not a quote for the owner's
      // full limits. Report a number only for a fresh, complete draft search.
      if (
        options.explainDraftShortfall &&
        !m.mandate &&
        t.mode === "complete_only" &&
        legs.every((leg, i) => leg.edge === BigInt(t.caps[i]))
      )
        quotedAtCaps = observedCapacity;
      else
        reasons.add(
          "The observed limits, liquidity and floors leave a shortfall at the evaluated sale boundaries.",
        );
    }
    let best: Ranked | undefined;

    function phase(
      goal: bigint,
      limit: number,
      work: (evaluate: Evaluate) => void,
    ) {
      const seen = new Set<string>();
      const evaluate: Evaluate = (proposed, label, wanted = goal) => {
        check();
        if (wanted <= 0n || wanted > remaining) return;
        const inputs = zeroes(),
          outputs = zeroes();
        let net = 0n;
        for (const i of SOURCE_INDICES) {
          if (net >= remaining) break;
          const x = proposed[i];
          if (!x) continue;
          const leg = legs[i];
          if (x > leg.cap || x < 0n) return;
          const q = leg.output(x);
          if (!leg.passes(x, q)) return;
          inputs[i] = x;
          outputs[i] = q;
          net += q;
        }
        const key = inputs.join(",");
        if (!seen.has(key)) {
          if (seen.size >= limit) throw LIMIT;
          seen.add(key);
          evaluated++;
        }
        if (net < wanted || net > maxNet) {
          if (net > maxNet)
            reasons.add("A rounded quote would exceed the approved surplus.");
          return;
        }
        const target = net >= remaining ? remaining : wanted;
        if (target < required) return;
        if (target > required) {
          required = target;
          ranked.clear();
          best = undefined;
        }
        const duplicate = ranked.get(key);
        if (duplicate) {
          duplicate.labels.add(label);
          return;
        }
        const c: Ranked = {
          key,
          inputs,
          outputs,
          net,
          cost: basis.cost(inputs, net),
          labels: new Set([label]),
        };
        ranked.set(key, c);
        if (!best || compare(c, best) < 0) best = c;
      };
      try {
        work(evaluate);
      } catch (error) {
        if (error !== LIMIT) throw error;
        searchTruncated = true;
        reasons.add(
          "A candidate limit was reached. Only evaluated plans are compared.",
        );
      }
    }
    phase(remaining, FULL_LIMIT, (evaluate) => {
      baselines(remaining, legs, evaluate);
      boundaries(remaining, legs, evaluate);
      grid(remaining, 32n, legs, evaluate, check);
      refine(remaining, legs, () => best, evaluate, check);
    });
    if (t.mode === "patient" && !best) {
      for (const divisor of [2n, 4n, 8n]) {
        const slice = remaining / divisor;
        if (!slice) break;
        phase(slice, PARTIAL_LIMIT, (evaluate) => {
          baselines(slice, legs, evaluate);
          boundaries(slice, legs, evaluate);
          grid(slice, 8n, legs, evaluate, check);
        });
      }
      // In addition to fixed fractions, probe the actual combined limit and each
      // source's largest observed fill followed by smaller, positive sale amounts.
      phase(remaining, PARTIAL_LIMIT, (evaluate) => {
        const together = legs.map((l) => l.edge) as Amounts;
        evaluate(together, "ladder", min(remaining, observedCapacity));
        for (const i of SOURCE_INDICES) {
          const leg = legs[i],
            inputs = zeroes();
          for (let x = leg.edge || leg.cap; x > 0n; x /= 2n) {
            check();
            const q = leg.output(x);
            if (!leg.passes(x, q)) continue;
            inputs[i] = x;
            evaluate(inputs, "ladder", min(q, remaining));
          }
        }
        if (required > 0n) {
          const goal = required;
          const same: Evaluate = (x, label) => evaluate(x, label, goal);
          baselines(goal, legs, same);
          boundaries(goal, legs, same);
          grid(goal, 8n, legs, same, check);
        }
      });
    }
    check();
  } catch (e) {
    if (e === TIMEOUT) {
      searchTruncated = true;
      reasons.add(
        "The shared search deadline expired. Results are incomplete.",
      );
    } else {
      return empty(
        "unknown",
        e instanceof PlannerError
          ? e.message
          : "Unable to verify a consistent market snapshot.",
      );
    }
  }
  if (!ranked.size || !scored) {
    try {
      assertFresh(m, observedAt);
    } catch {
      validated = false;
      return empty(
        "unknown",
        "The market observation expired before the search finished.",
      );
    }
    if (unavailable)
      return empty(
        "unknown",
        "A permitted market is closed. Refresh once swaps resume before authorizing a wait.",
      );
    return searchTruncated
      ? empty(
          "unknown",
          "No qualifying allocation was evaluated before the search stopped.",
        )
      : empty(
          "no_plan_found",
          quotedAtCaps === undefined
            ? "No qualifying plan was found in the bounded search."
            : `Selling at your limits would bring in an estimated ${formatUnits(String(quotedAtCaps))} Test USD after fees. That leaves ${formatUnits(String(remaining - quotedAtCaps))} Test USD to reach your target of ${formatUnits(String(remaining))}.`,
        );
  }
  const ordered = [...ranked.values()].sort(compare);
  const baselinesOnly = (r: Ranked) =>
    [...r.labels].filter((l) => l !== "search" && l !== "ladder");
  const show = ordered.filter((r, i) => i < 8 || baselinesOnly(r).length > 0);
  const candidates = show.map((r): CandidatePlan => {
    const labels = baselinesOnly(r);
    const baseline =
      labels[0] ?? (r.labels.has("ladder") ? "ladder" : "search");
    return {
      id: digest([m.snapshot.id, termId, String(required), r.key]),
      requiredCash: String(required),
      kind: required === remaining ? "complete" : "partial",
      legs: SOURCE_INDICES.filter((i) => r.inputs[i] > 0n).map((i) => ({
        sourceIndex: i,
        amountIn: String(r.inputs[i]),
        minOut: String(r.outputs[i]),
      })),
      quotedNet: String(r.net),
      benchmarkCostDecimal: scored!.display(r.cost),
      feasibility: "feasible",
      reasons: labels.map((l) => "Feasible " + l + " baseline"),
      snapshotId: m.snapshot.id,
      searchTruncated,
      baseline,
    };
  });
  if (clock() >= deadline && !searchTruncated) {
    searchTruncated = true;
    for (const candidate of candidates) candidate.searchTruncated = true;
    reasons.add("The search deadline was reached during final ranking.");
  }
  // A cached benchmark may expire before the fresher devnet account read.
  try {
    assertFresh(m, observedAt);
  } catch (e) {
    validated = false;
    return empty(
      "unknown",
      e instanceof PlannerError
        ? e.message
        : "Unable to revalidate the market snapshot after ranking.",
    );
  }
  if (ordered[0].net < MIN_UNATTENDED_RECEIPT) {
    reasons.add(
      "Below the unattended minimum of 1 Test USD. No automatic attempt will be signed.",
    );
    if (unavailable || searchTruncated)
      return empty(
        "unknown",
        unavailable
          ? "A permitted market is closed. Refresh once swaps resume before authorizing a wait."
          : "Complete a new search before authorizing a wait.",
      );
  }
  return PlanningResultSchema.parse({
    feasibility: "feasible",
    candidates,
    snapshot: m.snapshot,
    reasons: [...reasons],
    evaluated,
    elapsedMs: elapsed(),
    searchTruncated,
  });
}
