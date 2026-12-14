import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:3203";
const production = process.env.FOLIOCASH_TEST_PRODUCTION === "1";
export default defineConfig({
  testDir: "./tests/browser",
  testMatch: /\.pw\.ts$/,
  outputDir: "./test-results",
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
    command: `bun --no-env-file --bun next ${production ? "start" : "dev"} --hostname 127.0.0.1 --port 3203`,
    url: baseURL,
    env: {
      NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_PRIVY_APP_ID: "",
      NEXT_PUBLIC_PRIVY_CLIENT_ID: "",
      NEXT_PUBLIC_SOLANA_CLUSTER: "devnet",
      FOLIOCASH_REGISTRY_PATH: "tests/browser/no-deployment.json",
    },
    reuseExistingServer:
      !production &&
      process.env.FOLIOCASH_REUSE_LOCAL_WEB === "1" &&
      !process.env.CI,
    timeout: 120_000,
  },
});
