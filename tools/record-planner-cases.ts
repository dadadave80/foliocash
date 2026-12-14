import { mkdir, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  AddressSchema,
  MandateTermsSchema,
  PlanningResultSchema,
  SOURCE_INDICES,
  type MandateTerms,
  type PlanningResult,
  type StoredReferenceObservation,
  type Triple,
} from "@foliocash/contracts";
import { DevnetRpc, verifyDeployment } from "@foliocash/sdk";
import { readLaunch, manifestHash } from "@foliocash/service-auth";
import {
  assertFresh,
  checkReferences,
  CoinGeckoClient,
  digest,
  explainCandidate,
  loadSnapshot,
  matchesRecordedPlan,
  observePrices,
  parseBenchmarks,
  plan,
  PlannerError,
  suggestedFloor,
  scoreBasis,
  type MarketSnapshot,
} from "@foliocash/planner";

function required(name: string): string {
  const s = process.env[name];
  if (!s) throw new Error("Missing " + name);
  return s;
}
function compare(
  result: PlanningResult,
  refs: Triple<StoredReferenceObservation>,
) {
  const basis = scoreBasis(refs);
  const scores = result.candidates.map((c) => {
    const input: Triple<bigint> = [0n, 0n, 0n];
    for (const leg of c.legs) input[leg.sourceIndex] = BigInt(leg.amountIn);
    return { id: c.id, cost: basis.cost(input, BigInt(c.quotedNet)) };
  });
  scores.sort((a, b) => (a.cost === b.cost ? 0 : a.cost < b.cost ? -1 : 1));
  return {
    commonDenominator: String(basis.denominator),
    tiedWinners: scores
      .filter((x) => x.cost === scores[0]?.cost)
      .map((x) => x.id),
    ordered: scores.map((s) => ({
      id: s.id,
      num: String(s.cost),
      costDecimal: basis.display(s.cost),
    })),
  };
}

export function recordCases(
  m: MarketSnapshot,
  launch: Triple<StoredReferenceObservation>,
) {
  return caseEvidence(m, launch);
}

/** The historical path returns no actionable candidate. Every saved result
 * must agree with a new search over the same bound snapshot and terms. */
export function checkRecordedCases(
  m: MarketSnapshot,
  launch: Triple<StoredReferenceObservation>,
  raw: unknown,
) {
  const rows = z
    .array(z.object({ result: PlanningResultSchema }))
    .length(4)
    .parse(raw);
  const replay = caseEvidence(
    m,
    launch,
    rows.map((r) => r.result),
  );
  if (
    !isDeepStrictEqual(raw, replay) ||
    !replay.every((c) => c.expectedOutcomeObserved)
  ) {
    throw Error("Incomplete or altered planner comparison");
  }
}

function caseEvidence(
  m: MarketSnapshot,
  launch: Triple<StoredReferenceObservation>,
  saved?: PlanningResult[],
) {
  assertFresh(m, saved ? m.snapshot.fetchedAt : undefined);
  checkReferences(
    launch,
    m.registry.sources.map((s) => s.mint),
    launch[0].fetchedAt,
  );
  if (launch[0].mappingVersion !== m.references[0].mappingVersion)
    throw new PlannerError(
      "MAPPING_MISMATCH",
      "Cannot compare different launch mappings.",
    );
  const protectedFloor = { num: "0", den: "1" };
  const floors = SOURCE_INDICES.map((i) =>
    suggestedFloor(m.references[i]),
  ) as MandateTerms["floors"];
  const base: MandateTerms = {
    target: "750000000",
    surplus: "7500000",
    mode: "complete_only",
    expiresAtUnixSeconds: String(BigInt(m.unixTimestamp) + 3600n),
    caps: ["500000000", "500000000", "500000000"],
    floors,
  };
  const cases: {
    id: string;
    test: (r: PlanningResult) => boolean;
    terms: MandateTerms;
  }[] = [
    {
      id: "mixed",
      test: (r) =>
        r.feasibility === "feasible" && r.candidates[0].legs.length >= 2,
      terms: base,
    },
    {
      id: "protected_shallow",
      test: (r) =>
        r.feasibility === "feasible" &&
        r.candidates[0].legs.some((l) => l.sourceIndex === 2),
      terms: {
        ...base,
        target: "650000000",
        surplus: "6500000",
        caps: ["0", "450000000", "500000000"],
        floors: [protectedFloor, floors[1], floors[2]],
      },
    },
    {
      id: "complete_shortfall",
      test: (r) => r.feasibility === "no_plan_found",
      terms: { ...base, caps: ["200000000", "200000000", "200000000"] },
    },
    {
      id: "patient_small",
      test: (r) =>
        r.feasibility === "feasible" &&
        r.candidates[0].kind === "partial" &&
        BigInt(r.candidates[0].quotedNet) < 93750000n,
      terms: {
        ...base,
        mode: "patient",
        caps: ["60000000", "0", "0"],
        floors: [floors[0], protectedFloor, protectedFloor],
      },
    },
  ];
  return cases.map((c, i) => {
    const terms = MandateTermsSchema.parse(c.terms);
    const result = saved ? saved[i] : plan(m, terms);
    if (saved && !matchesRecordedPlan(m, terms, result))
      throw Error("Ranked plan differs from the recorded observation");
    const current = compare(result, m.references),
      atLaunch = compare(result, launch);
    return {
      name: c.id,
      terms,
      result,
      expectedOutcomeObserved: c.test(result) && !result.searchTruncated,
      details: result.candidates.map((candidate) => ({
        id: candidate.id,
        ...explainCandidate(m, candidate, terms),
      })),
      sensitivity: {
        scope:
          "Re-score the same displayed feasible input vectors with launch and current observations, keeping devnet quotes fixed.",
        atLaunch,
        current,
        topSetChanged:
          current.ordered.length > 0
            ? current.tiedWinners.slice().sort().join() !==
              atLaunch.tiedWinners.slice().sort().join()
            : null,
      },
    };
  });
}

async function main() {
  const args = process.argv.slice(2).filter((x) => x !== "--");
  if (
    args.length !== 2 ||
    args[0] !== "--owner" ||
    !AddressSchema.safeParse(args[1]).success
  )
    throw new Error(
      "Supply --owner and a dedicated funded devnet public address.",
    );
  const {
    config,
    benchmarks,
    report: attested,
  } = await readLaunch(process.env, process.cwd());
  const mapping = parseBenchmarks(
    benchmarks,
    config.registry.sources.map((s) => s.mint),
  );
  const rpc = new DevnetRpc(required("SOLANA_RPC_URL"));
  await verifyDeployment(rpc, config);
  const cg = new CoinGeckoClient(required("COINGECKO_PRO_API_KEY"));
  const references = await cg.observations(mapping);
  const t0 = mapping.sources.map((s) => s.launch);
  // Historical observations are used only for re-scoring, never for execution.
  const launch = observePrices(mapping, t0, t0[0].fetchedAt);
  const m = await loadSnapshot({
    rpc,
    registry: config.registry,
    references,
    owner: args[1],
  });
  const cases = recordCases(m, launch);
  const checkedAt = new Date().toISOString();
  const report = {
    scope:
      "Read-only Solana devnet and CoinGecko quotes. No simulated, submitted or confirmed trades.",
    checkedAt,
    genesisHash: config.genesisHash,
    registry: m.registry.address,
    program: m.registry.programAddress,
    attestedReportHash: manifestHash(attested),
    ownerDigest: digest(m.owner),
    balances: m.balances,
    snapshot: m.snapshot,
    unixTimestamp: m.unixTimestamp,
    pools: m.pools,
    mapping,
    references,
    cases,
    status: cases.every((c) => c.expectedOutcomeObserved)
      ? "observed"
      : "review_required",
    executionAndRecovery: "not_checked",
  };
  const dir = "artifacts/planner-cases";
  const path = dir + "/" + checkedAt.replaceAll(":", "-") + ".json";
  await mkdir(dir, { recursive: true });
  await writeFile(path, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.log(
    JSON.stringify({
      path,
      status: report.status,
      results: cases.map((c) => [
        c.name,
        c.result.feasibility,
        c.expectedOutcomeObserved,
      ]),
    }),
  );
  if (report.status !== "observed") process.exitCode = 1;
}
if (import.meta.main) {
  try {
    await main();
  } catch (e) {
    const safe =
      e instanceof PlannerError ||
      (e instanceof Error &&
        /^(Missing (FOLIOCASH_(REGISTRY_PATH|BENCHMARKS_PATH)|SOLANA_RPC_URL|COINGECKO_PRO_API_KEY)|Supply --owner and a dedicated funded devnet public address\.)$/.test(
          e.message,
        ));
    console.error(
      JSON.stringify({
        status: "blocked",
        message: safe
          ? e.message
          : "Verify launch manifests, devnet access and Analyst data.",
      }),
    );
    process.exitCode = 1;
  }
}
