/** Fixed manual enforcement examples only. Never builds or sends transactions. */
import assert from "node:assert/strict";
import {
  DEVNET_GENESIS_HASH,
  LegsSchema,
  MandateTermsSchema,
  MAX_ATTEMPT_FEE_LAMPORTS,
  SOURCE_INDICES,
  U64_MAX,
  type SourceIndex,
  type Triple,
} from "@foliocash/contracts";
import {
  isOpen,
  loadPools,
  MAX_SNAPSHOT_AGE_MS,
  quote,
  validatePool,
} from "@foliocash/planner";
import { DevnetRpc, minimumReceipt } from "@foliocash/sdk";
import { readLaunch } from "@foliocash/service-auth";
import { readPortfolio, rent } from "../apps/worker/src/chain";
import { checkLaunch } from "../apps/worker/src/launch";
import { costsSchema } from "./bootstrap/audit";
import {
  InputSchema,
  checkOperatorPins,
  launchInputSha256,
} from "./bootstrap/input";
import { projectedPool } from "./bootstrap/stress";
import { cases, type GateInput } from "./program-tests/gate-input";

type Market = Awaited<ReturnType<typeof loadPools>>;
const floor = { num: "19", den: "20" };
const leg = (sourceIndex: SourceIndex, amountIn: string) => ({
  sourceIndex,
  amountIn,
  minOut: minimumReceipt(amountIn, floor),
});

// Use the CLI's relative-duration format. No absolute expiry or nonce is
// chosen until a separately reviewed owner intent is prepared.
function template(target: string, caps: Triple<string>, complete = false) {
  const durationSeconds = "3600";
  const { expiresAtUnixSeconds, ...terms } = MandateTermsSchema.parse({
    mode: complete ? "complete_only" : "patient",
    target,
    surplus: String(BigInt(target) / 100n),
    caps,
    floors: SOURCE_INDICES.map(() => floor),
    expiresAtUnixSeconds: durationSeconds,
  });
  return { ...terms, durationSeconds: expiresAtUnixSeconds };
}

export function projectProbes(
  market: Market,
  balances: Triple<string>,
  now: number,
) {
  const skew =
    BigInt(market.unixTimestamp) - BigInt(Math.floor(market.fetchedAt / 1000));
  assert(
    Number.isSafeInteger(now) &&
      now >= market.fetchedAt &&
      now - market.fetchedAt <= MAX_SNAPSHOT_AGE_MS &&
      skew >= -15n &&
      skew <= 15n,
    "Stale market",
  );
  for (const p of market.pools) {
    validatePool(p);
    assert(isOpen(p, market.unixTimestamp), "Pool unavailable");
  }
  const templates = {
    patient: template("10000000", ["3000000", "2000000", "2000000"]),
    completeOnly: template("10000000", ["4100000", "4100000", "2100000"], true),
    prefix: template("4000000", ["2100000", "1600000", "1100000"]),
  };
  const legs: GateInput["legs"] = {
    patientOne: [leg(0, "2000000")],
    completeShortfall: [leg(1, "1000000"), leg(2, "1000000")],
    laterFailure: [
      leg(1, "1000000"),
      { ...leg(2, "1000000"), minOut: String(U64_MAX) },
    ],
    modeRejected: [leg(0, "1000000")],
    completeThree: [leg(0, "4000000"), leg(1, "4000000"), leg(2, "2050000")],
    patientTwo: [leg(1, "1000000"), leg(2, "1000000")],
    completePrefix: [leg(0, "2025000"), leg(1, "500000")],
  };
  const locked = SOURCE_INDICES.map((i) =>
    Object.values(templates).reduce((sum, t) => sum + BigInt(t.caps[i]), 0n),
  );
  for (const i of SOURCE_INDICES)
    assert(locked[i] <= BigInt(balances[i]), "Insufficient reserve inventory");
  const pools = [...market.pools];
  const sold = [0n, 0n, 0n];
  const initial = () => ({ sequence: 0n, raised: 0n, spent: [0n, 0n, 0n] });
  const mandates = {
    patient: initial(),
    completeOnly: initial(),
    prefix: initial(),
  };
  const projection = cases.map((c) => {
    const t = templates[c.mandate],
      m = mandates[c.mandate];
    const target = BigInt(t.target);
    assert.equal(String(m.sequence), c.sequence);
    assert(m.raised < target, "Already complete");
    const submitted = LegsSchema.parse(
      legs[c.name === "stale" ? "patientOne" : c.name],
    );
    const raisedBefore = String(m.raised);
    const outputs = [];
    let failure: string | null = null;
    let raised = m.raised;
    if (c.name === "stale") failure = "6110";
    else if (t.mode === "complete_only" && c.kind === "partial")
      failure = "6113";
    else {
      for (const { sourceIndex: i, amountIn, minOut } of submitted) {
        if (raised >= target) break;
        assert(
          m.spent[i] + BigInt(amountIn) <= BigInt(t.caps[i]),
          "Cap exceeded",
        );
        const q = quote(pools[i], amountIn);
        if (c.name === "laterFailure" && outputs.length === 1) {
          assert(BigInt(q.netOut) < BigInt(minOut));
          failure = "6005";
          break;
        }
        assert(
          minimumReceipt(amountIn, t.floors[i]) === minOut &&
            BigInt(q.netOut) >= BigInt(minOut),
          "Quote below fixed minimum",
        );
        raised += BigInt(q.netOut);
        assert(raised <= target + BigInt(t.surplus), "Surplus exceeded");
        outputs.push({ sourceIndex: i, ...q });
      }
      if (!failure && c.kind === "complete" && raised < target)
        failure = "6128";
      if (!failure && c.kind === "partial")
        assert(raised < target, "Partial would complete");
    }
    assert.equal(failure, c.error, "Expected outcome changed");
    assert.equal(outputs.length, c.successCount, "Expected leg count changed");
    // Only successful batches change the scenario. A reverted prefix is
    // displayed separately and must not alter any subsequent quote.
    if (failure === null) {
      for (const q of outputs) {
        const i = q.sourceIndex;
        pools[i] = projectedPool(pools[i], q);
        m.spent[i] += BigInt(q.amountIn);
        sold[i] += BigInt(q.amountIn);
      }
      m.raised = raised;
      m.sequence++;
    }
    return {
      name: c.name,
      expectedError: failure,
      quotedLegs: outputs,
      raisedBefore,
      projectedCredit: String(m.raised - BigInt(raisedBefore)),
      raisedAfter: String(m.raised),
    };
  });
  return {
    templates,
    legs,
    projection,
    locked: locked.map(String),
    sold: sold.map(String),
    recoverable: locked.map((n, i) => String(n - sold[i])),
    projectedCredit: String(
      Object.values(mandates).reduce((total, m) => total + m.raised, 0n),
    ),
  };
}

export function probeCosts(baseFee: bigint, mandate: bigint, ata: bigint) {
  assert(
    baseFee > 0n &&
      2n * baseFee <= MAX_ATTEMPT_FEE_LAMPORTS &&
      mandate > 0n &&
      ata > 0n,
  );
  const create = mandate + 4n * ata + baseFee;
  const recover = ata + baseFee;
  return {
    create: String(create),
    cancel: String(baseFee),
    recover: String(recover),
    ownerGross: String(3n * create + baseFee + 9n * recover),
    separateExecutionFees: String(
      BigInt(cases.length) * MAX_ATTEMPT_FEE_LAMPORTS,
    ),
  };
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 2);
    const input = InputSchema.parse(
      await Bun.file("config/launch-input.json").json(),
    );
    checkOperatorPins(input, process.env);
    const launch = await readLaunch(process.env, process.cwd());
    assert.equal(launch.report.inputHash, launchInputSha256(input));
    const rpc = new DevnetRpc(process.env.SOLANA_RPC_URL ?? "");
    await checkLaunch(rpc, launch);
    const registry = launch.config.registry;
    const [recordRent, ataRent, portfolio] = await Promise.all([
      rent(rpc, 388),
      rent(rpc, 165),
      readPortfolio(rpc, registry, input.testReserveOwner),
    ]);
    const costs = costsSchema.parse(launch.report.costs);
    const estimateLamports = probeCosts(
      BigInt(costs.baseFee),
      recordRent,
      ataRent,
    );
    assert(
      BigInt(portfolio.nativeLamports) >=
        BigInt(estimateLamports.ownerGross) + BigInt(costs.walletRent),
    );
    const market = await loadPools(rpc, registry, portfolio.contextSlot);
    const result = projectProbes(market, portfolio.balances, Date.now());
    console.log(
      JSON.stringify(
        {
          scope:
            "Fixed devnet enforcement examples. Historical CPMM projections using launch base fee and observed deposits. No benchmark ranking, authorization, simulation or receipt.",
          genesisHash: DEVNET_GENESIS_HASH,
          registryHash: registry.registryHash,
          owner: input.testReserveOwner,
          portfolio,
          market,
          estimateLamports,
          ...result,
          signed: false,
          submitted: false,
          checkedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
  } catch {
    console.error(
      "Projection blocked. Check launch pins, devnet access, inventory and fixed probe feasibility. No amounts were adjusted.",
    );
    process.exitCode = 1;
  }
}
