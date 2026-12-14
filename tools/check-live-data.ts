import {
  checkCoverage,
  CoinGeckoClient,
  PlannerError,
} from "@foliocash/planner";

try {
  const client = new CoinGeckoClient(process.env.COINGECKO_PRO_API_KEY ?? "");
  const prices = await checkCoverage(client);
  const research = process.argv.includes("--research")
    ? await client.research(0)
    : undefined;
  console.log(
    JSON.stringify(
      {
        status: "passed",
        provider: "CoinGecko",
        coverage: prices,
        research: research
          ? {
              selectedPool: research.selectedPool,
              fetchedAt: research.fetchedAt,
              hours: research.hourly.length,
            }
          : "not_checked",
        accountQuota: "not_checked",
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
