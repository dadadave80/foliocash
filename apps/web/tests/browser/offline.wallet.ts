import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import launch from "../../../../config/launch-input.json" with { type: "json" };
import config from "../../../../config/devnet.json" with { type: "json" };
import { checkAccessibility, checkLayout } from "./assertions";

async function viewport(page: Page, name: string) {
  await expect(page.locator("nextjs-portal, #__next_error__")).toHaveCount(0);
  await checkLayout(page);
  await checkAccessibility(page);
  const directory = process.env.FOLIOCASH_TEST_OFFLINE_OUTPUT;
  if (directory) {
    await page.screenshot({
      path: join(directory, name + ".png"),
      animations: "disabled",
    });
  }
}

test("the production web server authenticates the signed launch independently of sign-in and the worker", async ({
  request,
  baseURL,
}) => {
  const info = await request.get("/api/config");
  expect(info.status()).toBe(200);
  expect(info.headers()["cache-control"]).toContain("no-store");
  expect(await info.json()).toEqual(config);
  const proof = await request.get("/api/verification");
  expect(proof.status()).toBe(200);
  expect(await proof.json()).toMatchObject({
    theoremCount: 64,
    upgradeAuthority: launch.upgradeAuthority,
  });
  const status = await request.get("/api/status");
  expect(status.status()).toBe(503);
  expect(await status.json()).toMatchObject({
    code: "SERVICE_UNAVAILABLE",
    retryable: true,
  });
  const holdings = await request.get("/api/portfolio");
  expect(holdings.status()).toBe(401);
  expect(await holdings.json()).toMatchObject({ code: "SIGN_IN_REQUIRED" });
  for (const path of [
    "/api/plans",
    "/api/grants/starter",
    "/api/mandates/build",
  ]) {
    const result = await request.post(path, {
      headers: { Origin: baseURL! },
      data: {},
    });
    expect(result.status()).toBe(401);
    expect(await result.json()).toMatchObject({ code: "SIGN_IN_REQUIRED" });
  }
});

test("an unreachable Privy service preserves drafting and owner instructions without inventing a wallet", async ({
  page,
  baseURL,
}) => {
  const blocked = new Set<string>();
  const configPath = "/api/v1/apps/cofflinetest0000000000000";
  let blockedConfigReads = 0;
  const configFailures: Promise<unknown>[] = [];
  const requests = new Set<string>();
  const errors: string[] = [];
  const listings = "https://explorer-api.walletconnect.com/v3/wallets";
  page.on("pageerror", (err) => errors.push(err.name));
  page.on("console", (entry) => {
    if (!["warning", "error"].includes(entry.type())) return;
    const value = entry.text();
    // Privy reports a typed warning only after its last fetch attempt. Fast
    // reloads used to cancel that attempt and miss the terminal failure.
    if (
      entry.type() === "warning" &&
      blockedConfigReads > configFailures.length &&
      entry.location().url.startsWith(baseURL + "/_next/static/chunks/") &&
      value.startsWith("Error generating app config: ") &&
      entry.args().length === 2
    ) {
      configFailures.push(
        entry
          .args()[1]
          .evaluate((error) => {
            if (!(error instanceof Error)) return null;
            return {
              code: "code" in error ? error.code : null,
              cause: error.cause instanceof Error ? error.cause.name : null,
            };
          })
          .catch(() => null),
      );
      return;
    }
    if (
      (value.includes("net::ERR_INTERNET_DISCONNECTED") &&
        blocked.has(new URL(entry.location().url, baseURL).hostname)) ||
      ((entry.location().url === baseURL + "/api/status" ||
        entry.location().url.split("?")[0] === listings) &&
        value.includes("503"))
    )
      return;
    errors.push(entry.type() + ": " + value.slice(0, 200));
  });
  await page.routeWebSocket(/.*/, (socket) => {
    socket.close();
  });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === baseURL) {
      if (url.pathname.startsWith("/api/")) requests.add(url.pathname);
      return route.continue();
    }
    if (url.protocol === "blob:" || url.protocol === "data:")
      return route.continue();
    if (
      url.origin === "https://auth.privy.io" &&
      url.pathname === configPath &&
      route.request().method() === "GET"
    )
      blockedConfigReads++;
    blocked.add(url.hostname);
    // The SDK also fetches WalletConnect's wallet directory on each load.
    // Model an explicit directory outage, while Privy stays disconnected.
    if (url.origin + url.pathname === listings)
      return route.fulfill({
        status: 503,
        headers: { "access-control-allow-origin": "*" },
        body: "Directory offline",
      });
    return route.abort("internetdisconnected");
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/planner");
  await expect(page).toHaveURL(baseURL + "/planner");
  await expect(page).toHaveTitle(/Cash planner.*FolioCash/);
  const target = page.getByLabel("Additional cash target");
  await target.fill("317.001");
  await page.getByText("Complete only", { exact: true }).click();
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("button", { name: "Draft saved" })).toBeVisible();
  const delayed = page.getByRole("heading", {
    name: "Wallet connection delayed",
  });
  await expect(delayed).toBeVisible();
  await expect.poll(() => configFailures.length).toBe(1);
  expect(blockedConfigReads).toBeGreaterThan(0);
  await expect(delayed).toBeVisible();
  await viewport(page, "mobile-draft");
  await expect(page.getByRole("button", { name: "Compare plans" })).toHaveCount(
    0,
  );
  await expect(page.getByLabel("Cash recipient", { exact: true })).toHaveCount(
    0,
  );
  await Promise.all([
    page.waitForEvent("load"),
    page.getByRole("banner").getByRole("button", { name: "Reload" }).click(),
  ]);
  expect(
    await page.evaluate(
      () =>
        (
          performance.getEntriesByType(
            "navigation",
          )[0] as PerformanceNavigationTiming
        ).type,
    ),
  ).toBe("reload");
  await expect(target).toHaveValue("317.001");
  await expect(
    page.getByRole("radio", { name: "Complete only" }),
  ).toBeChecked();
  await page.goto("/portfolio");
  await expect(delayed).toBeVisible();
  await page.getByRole("link", { name: "Independent recovery" }).click();
  await expect(page.locator("#recovery")).toBeVisible();
  await expect(page).toHaveURL(baseURL + "/evidence#recovery");
  await expect(page).toHaveTitle(/Evidence.*FolioCash/);
  const save = page.getByRole("link", { name: "Save public configuration" });
  await expect(save).toBeVisible();
  const url = await save.getAttribute("href");
  const prefix = "data:application/json;charset=utf-8,";
  expect(url?.startsWith(prefix)).toBe(true);
  expect(JSON.parse(decodeURIComponent(url!.slice(prefix.length)))).toEqual(
    config,
  );
  await expect(
    page.getByTitle(launch.programAddress, { exact: true }),
  ).toHaveAttribute(
    "href",
    "https://explorer.solana.com/address/" +
      launch.programAddress +
      "?cluster=devnet",
  );
  await expect(
    page.getByTitle(launch.upgradeAuthority, { exact: true }),
  ).toBeVisible();
  const recovery = page.getByRole("link", { name: "View recovery steps" });
  await expect(recovery).toHaveAttribute("href", "#recovery");
  await expect(page.locator("#status")).toContainText(
    "You can still cancel or recover with your wallet.",
  );
  await viewport(page, "mobile-recovery");
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await viewport(page, "desktop-evidence-dark");
  await recovery.click();
  await expect(
    page.getByRole("heading", { name: "Independent recovery" }),
  ).toBeInViewport();
  for (const failure of await Promise.all(configFailures))
    expect(failure).toEqual({ code: "connection_failed", cause: "TypeError" });
  expect(errors).toEqual([]);
  expect(
    [...requests].filter(
      (path) =>
        !["/api/status", "/api/verification", "/api/config"].includes(path),
    ),
  ).toEqual([]);
});

test("the signed-out chooser exposes detected Solana wallets without connecting one", async ({
  context,
  page,
  baseURL,
}) => {
  // Test the installed Privy client. These two Wallet Standard announcements
  // have no accounts or keys and must never perform a wallet operation.
  const attempts: string[] = [];
  await page.exposeFunction("recordBlockedOperation", (name: string) =>
    attempts.push(name),
  );
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const forbid = (name: string) => async () => {
      await (
        window as unknown as {
          recordBlockedOperation: (name: string) => Promise<void>;
        }
      ).recordBlockedOperation(name);
      throw Error("Test wallet operation blocked");
    };
    const wallets = ["Phantom", "Solflare"].map((name) => ({
      version: "1.0.0",
      name,
      icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
      chains: ["solana:devnet", "solana:mainnet", "solana:testnet"],
      accounts: [],
      features: {
        "standard:connect": { version: "1.0.0", connect: forbid("connect") },
        "standard:disconnect": {
          version: "1.0.0",
          disconnect: forbid("disconnect"),
        },
        "standard:events": { version: "1.0.0", on: () => () => {} },
        "solana:signTransaction": {
          version: "1.0.0",
          supportedTransactionVersions: ["legacy", 0],
          signTransaction: forbid("signTransaction"),
        },
        "solana:signAndSendTransaction": {
          version: "1.0.0",
          supportedTransactionVersions: ["legacy", 0],
          signAndSendTransaction: forbid("signAndSendTransaction"),
        },
        "solana:signMessage": {
          version: "1.0.0",
          signMessage: forbid("signMessage"),
        },
      },
    }));
    window.addEventListener("wallet-standard:app-ready", (event) => {
      (
        event as CustomEvent<{ register: (...list: unknown[]) => void }>
      ).detail.register(...wallets);
    });
  });
  const id = process.env.NEXT_PUBLIC_PRIVY_APP_ID;
  expect(id).toBe("cofflinetest0000000000000");
  const reads = new Set<string>();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let settingsRead = false;
  await context.routeWebSocket(/.*/, (socket) => socket.close());
  await context.route("**/*", (route) => {
    const req = route.request(),
      u = new URL(req.url());
    if (u.origin === baseURL && req.method() === "GET") {
      if (u.pathname.startsWith("/api/")) reads.add(u.pathname);
      return route.continue();
    }
    const headers = {
      "access-control-allow-origin": baseURL!,
      "access-control-allow-credentials": "true",
    };
    if (
      u.origin === "https://auth.privy.io" &&
      u.pathname === "/api/v1/apps/" + id &&
      req.method() === "GET"
    ) {
      settingsRead = true;
      return route.fulfill({
        headers,
        json: {
          id,
          name: "Isolated FolioCash chooser",
          theme: "light",
          email_auth: true,
          google_oauth: true,
          wallet_auth: false,
          solana_wallet_auth: true,
          external_wallets_for_signup_enabled: true,
          allowlist_config: {},
          embedded_wallet_config: {
            ethereum: { create_on_login: "off" },
            solana: { create_on_login: "off" },
            user_owned_recovery_options: [],
          },
          allowed_domains: [baseURL],
          custom_oauth_providers: [],
          mfa_methods: [],
        },
      });
    }
    if (u.origin === "https://explorer-api.walletconnect.com")
      return route.fulfill({ headers, status: 503, body: "Directory offline" });
    return route.abort("internetdisconnected");
  });
  await page.goto("/planner");
  const signIn = page
    .getByRole("button", { name: "Sign in", exact: true })
    .first();
  await expect(signIn).toBeVisible();
  await expect(
    page.getByText(/installed Phantom or Solflare wallet/),
  ).toBeVisible();
  expect(settingsRead).toBe(true);
  expect(attempts).toEqual([]);
  await signIn.click();
  await expect(
    page.locator(
      "input[type=email]:visible, input[autocomplete=email]:visible",
    ),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /Google/ })).toBeVisible();
  await page
    .getByRole("button", { name: /Continue with a wallet/i })
    .click({ timeout: 5000 });
  for (const name of ["Phantom", "Solflare"])
    await expect(page.getByText(name, { exact: true })).toBeVisible();
  expect(attempts).toEqual([]);
  expect(errors).toEqual([]);
  expect(reads.has("/api/portfolio")).toBe(false);
});
