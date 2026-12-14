import { describe, expect, test } from "bun:test";
import { MandateTermsSchema, type PlanResponse } from "@foliocash/contracts";
import { assertPlan } from "../lib/api";
import { checkBuild, routeState } from "../lib/owner/orders";
import { previousState } from "../lib/receipts";
import { params, config, key, otherWallet } from "./fixtures";
import { recipientWallet } from "../lib/owner/recipient";
import { active, funding, partial, plan } from "./flows";

describe("exact owner review", () => {
  test("only an explicit self choice uses the owner and a separate payee must match the reviewed build", () => {
    const { owner } = params;
    expect(recipientWallet(owner, config, null)).toBe(owner);
    expect(recipientWallet(owner, config, " " + otherWallet + " ")).toBe(
      otherWallet,
    );
    for (const invalid of [
      "",
      "  ",
      "abc",
      owner,
      params.planner,
      config.registry.address,
      config.registry.settlementMint,
      active.recipientAta,
      otherWallet + "123",
    ])
      expect(() => recipientWallet(owner, config, invalid)).toThrow();
    const external = { ...params, recipient: otherWallet };
    const build = funding(external, "quoted");
    expect(checkBuild(config, external, build).kind).toBe("create");
    expect(() => checkBuild(config, params, build)).toThrow("differs");
    expect(() =>
      checkBuild(config, external, funding(params, "quoted")),
    ).toThrow("differs");
  });
  test("equivalent HTTP key orders including nested rates authorize the same terms", () => {
    const review = funding(params, "quoted");
    const terms = {
      ...Object.fromEntries(Object.entries(params.terms).reverse()),
      floors: params.terms.floors.map(({ num, den }) => ({ den, num })),
    };
    expect(MandateTermsSchema.parse(terms)).toEqual(review.params.terms);
    expect(JSON.stringify(terms)).not.toBe(JSON.stringify(review.params.terms));
    const reversed = terms as typeof params.terms;
    expect(() =>
      assertPlan(config, params.owner, reversed, review.plan),
    ).not.toThrow();
    expect(
      checkBuild(config, { ...params, terms: reversed }, review).kind,
    ).toBe("create");
    expect(() =>
      assertPlan(
        config,
        params.owner,
        { ...reversed, surplus: "7500001" },
        review.plan,
      ),
    ).toThrow("sale limits");
  });
  test("no plan can wait only on fresh, complete and attributable searches", () => {
    const now = Date.now();
    const reviewed = funding(params, "waiting", now);
    expect(routeState(reviewed.plan.result)).toBe("waiting");
    expect(checkBuild(config, params, reviewed, now + 5000).kind).toBe(
      "create",
    );
    expect(() => checkBuild(config, params, reviewed, now + 5001)).toThrow(
      "snapshot",
    );
    expect(() => checkBuild(config, params, reviewed, now - 1)).toThrow(
      "references",
    );
    const incomplete = funding(params, "incomplete", now);
    expect(routeState(incomplete.plan.result)).toBe("blocked");
    expect(() => checkBuild(config, params, incomplete, now)).toThrow(
      "incomplete",
    );
    expect(routeState({ ...reviewed.plan.result, snapshot: null })).toBe(
      "blocked",
    );
    expect(routeState({ ...reviewed.plan.result, searchTruncated: true })).toBe(
      "blocked",
    );
    expect(
      routeState({
        ...reviewed.plan.result,
        feasibility: "constraint_violation",
      }),
    ).toBe("blocked");
    expect(() =>
      checkBuild(config, params, { ...reviewed, mandate: key("other") }, now),
    ).toThrow("differs");
    expect(() =>
      checkBuild(
        config,
        { ...params, nonceHex: "00".repeat(16) },
        reviewed,
        now,
      ),
    ).toThrow("differs");
    const stale = structuredClone(reviewed);
    stale.plan.references[1].providerUpdatedAt -= 121;
    expect(() => checkBuild(config, params, stale, now)).toThrow("references");
  });
  test("comparisons reject stale identity, substituted benchmark, changed goal and inconsistent fee or cap", () => {
    const clean = plan(params.terms, "quoted");
    expect(routeState(clean.result)).toBe("quoted");
    expect(() =>
      assertPlan(config, params.owner, params.terms, clean),
    ).not.toThrow();
    const mutations: Array<(p: PlanResponse) => void> = [
      (p) => {
        p.owner = key("stranger");
      },
      (p) => {
        p.terms.target = "1";
      },
      (p) => {
        p.references[1].referenceMint = key("other-mint");
      },
      (p) => {
        p.references[0].endpoint = "https://example.org/price";
      },
      (p) => {
        p.references[2].mappingVersion = "other";
      },
      (p) => {
        p.result.snapshot!.referenceObservationIds.reverse();
      },
      (p) => {
        p.details[0].requiredCash = "700000000";
      },
      (p) => {
        p.details[0].remainingCaps[1] = "1";
      },
      (p) => {
        p.details[0].fees[0].netOut = "1";
      },
      (p) => {
        p.result.candidates[0].legs[0].minOut = "2";
      },
      (p) => {
        p.result.candidates[0].kind = "partial";
      },
      (p) => {
        p.details[0].remainingCash = "1";
      },
    ];
    for (const mutate of mutations) {
      const p = structuredClone(clean);
      mutate(p);
      expect(() => assertPlan(config, params.owner, params.terms, p)).toThrow();
    }
  });
});

describe("receipt history reconstruction", () => {
  const first = partial(0),
    second = partial(1);
  const current = structuredClone(active);
  current.accounting = {
    sequence: "2",
    lifecycle: "cancelled",
    spent: ["100000000", "100000000", "0"],
    raised: "199000000",
  };
  test("late cancellation preserves pre-fill accounting at both sequence boundaries", () => {
    expect(previousState(current, first.receipt!, [second, first])).toEqual(
      active,
    );
    expect(
      previousState(current, second.receipt!, [second]).accounting,
    ).toEqual({
      lifecycle: "active",
      raised: "99500000",
      sequence: "1",
      spent: ["100000000", "0", "0"],
    });
    expect(current.accounting.lifecycle).toBe("cancelled");
  });
  test("a missing later receipt, forked sequence, false cash total or excess debit cannot verify", () => {
    expect(() => previousState(current, first.receipt!, [first])).toThrow(
      "Incomplete",
    );
    expect(() =>
      previousState(current, second.receipt!, [second, second]),
    ).toThrow("Incomplete");
    const donated = structuredClone(current);
    donated.accounting.raised = "199000001";
    expect(() => previousState(donated, second.receipt!, [second])).toThrow(
      "Incomplete",
    );
    const incorrect = structuredClone(current);
    incorrect.accounting.spent[1] = "99999999";
    expect(() => previousState(incorrect, second.receipt!, [second])).toThrow(
      "exceeds",
    );
  });
});

test("a partial search cannot turn a below-minimum quote into an authorization", () => {
  for (const mode of ["patient", "complete_only"] as const) {
    const small = {
      ...params,
      terms: { ...params.terms, mode, target: "500000", surplus: "5000" },
    };
    const build = funding(small, "quoted");
    expect(routeState(build.plan.result)).toBe("quoted");
    build.plan.result.searchTruncated = true;
    build.plan.result.candidates[0].searchTruncated = true;
    expect(routeState(build.plan.result)).toBe("blocked");
    expect(() => checkBuild(config, small, build)).toThrow("incomplete");
  }
});
