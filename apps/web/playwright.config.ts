import { defineConfig } from "@playwright/test";

const stage = process.env.FOLIOCASH_TEST_WALLET_STAGE;
if (stage !== undefined && !/^wallet-[a-zA-Z0-9]{6}$/.test(stage))
  throw Error("Invalid isolated web build directory");
const port = stage ? 3247 : 3203;
const baseURL = "http://127.0.0.1:" + port;
const production = !!stage || process.env.FOLIOCASH_TEST_PRODUCTION === "1";
export default defineConfig({
  testDir: "./tests/browser",
  testMatch: stage ? /\.wallet\.ts$/ : /\.pw\.ts$/,
  outputDir: stage
    ? "../../.tools/" + stage + "/test-results"
    : "./test-results",
  workers: 1,
  reporter: "list",
  timeout: 65_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL,
    headless: true,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  },
  webServer: {
    cwd: stage ? "../../.tools/" + stage : undefined,
    command: `bun --no-env-file --bun next ${production ? "start" : "dev"} --hostname 127.0.0.1 --port ${port}`,
    url: baseURL,
    env: {
      NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_PRIVY_APP_ID: stage
        ? process.env.NEXT_PUBLIC_PRIVY_APP_ID!
        : "",
      NEXT_PUBLIC_PRIVY_CLIENT_ID: "",
      NEXT_PUBLIC_SOLANA_CLUSTER: "devnet",
      FOLIOCASH_REGISTRY_PATH: stage
        ? "config/devnet.json"
        : "tests/browser/no-deployment.json",
    },
    reuseExistingServer:
      !production &&
      process.env.FOLIOCASH_REUSE_LOCAL_WEB === "1" &&
      !process.env.CI,
    timeout: 120_000,
  },
});
