import {
  checkCoverage,
  CoinGeckoClient,
  PlannerError,
  requireFreshPrice,
} from "@foliocash/planner";
import { SOURCE_INDICES } from "@foliocash/contracts";

try {
  const client = CoinGeckoClient.fromEnvironment(process.env);
  const quota = await client.usage();
  const prices = await checkCoverage(client);
  const panels = [];
  if (process.argv.includes("--research")) {
    for (const i of SOURCE_INDICES) {
      const panel = await client.research(i);
      if (!panel.hourly.length)
        throw new PlannerError(
          "RESEARCH_UNAVAILABLE",
          "No hourly observations for a research panel.",
        );
      panels.push({
        symbol: prices[i].symbol,
        fetchedAt: panel.fetchedAt,
        poolCount: panel.pools.length,
        hours: panel.hourly.length,
      });
    }
  }
  client.requireCredit();
  for (const price of prices)
    requireFreshPrice(price.providerUpdatedAt, price.fetchedAt, Date.now());
  console.log(
    JSON.stringify(
      {
        status: "passed",
        provider: "CoinGecko",
        coverage: prices.map(
          ({
            symbol,
            referenceMint,
            endpoint,
            providerUpdatedAt,
            fetchedAt,
          }) => ({
            symbol,
            referenceMint,
            endpoint,
            providerUpdatedAt,
            fetchedAt,
          }),
        ),
        research: panels.length ? panels : "not_checked",
        accountQuota: {
          plan: quota.plan,
          accessSource: "accessSource" in quota ? quota.accessSource : "direct",
          available: true,
        },
      },
      null,
      2,
    ),
  );
} catch (e) {
  console.error(
    JSON.stringify({
      status: "blocked",
      code: e instanceof PlannerError ? e.code : "DATA_CHECK_FAILED",
      message:
        e instanceof PlannerError
          ? e.message
          : "Check CoinGecko coverage and server configuration.",
    }),
  );
  process.exitCode = 1;
}
