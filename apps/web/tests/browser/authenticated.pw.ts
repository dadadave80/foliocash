import { expect, test, type Page } from "@playwright/test";
import { capture, metric, openTestWallet } from "./isolated";
import { checkAccessibility, checkLayout } from "./assertions";

async function compare(page: Page) {
  await page.getByRole("button", { name: "Compare plans" }).click();
  await expect(
    page.getByRole("heading", { name: "Plan comparison" }),
  ).toBeVisible();
}
test("an isolated signed-in wallet sets caps, protects an asset and reviews a complete request", async ({
  page,
}) => {
  await openTestWallet(page, "quoted");
  await expect(page.getByText("Existing cash · excluded")).toBeVisible();
  await page.getByRole("button", { name: "Protect Test C" }).click();
  await page.getByText("Complete only", { exact: true }).click();
  await page.getByLabel("Max sale · Test A").fill("400");
  await page.getByLabel("Min Test USD per Test A").fill("4/5");
  await checkLayout(page);
  await capture(page, "holdings");
  await checkAccessibility(page);
  await compare(page);
  await expect(page.getByText("750 Test USD full goal")).toBeVisible();
  await expect(page.getByText("Lowest observed cost")).toBeVisible();
  await capture(page, "compare");
  await page.getByRole("button", { name: "Review mandate" }).click();
  await expect(
    page.getByRole("heading", { name: "Fund this mandate" }),
  ).toBeVisible();
  await expect(page.getByText("Up to 400 Test A")).toBeVisible();
  await expect(page.getByText("Protected · 0 deposited")).toBeVisible();
  await expect(page.getByText("4/5", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Complete only · full target per attempt"),
  ).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await checkLayout(page);
  await capture(page, "review");
  await checkAccessibility(page);
  await page.evaluate(() => sessionStorage.setItem("decline", "1"));
  await page.getByRole("button", { name: "Approve and fund" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "wallet did not return a signature",
  );
  expect(await metric(page, "prompt")).toBe("1");
  expect(await metric(page, "sends")).toBeNull();
});

for (const mode of ["Patient", "Complete only"]) {
  test(
    mode +
      " requires a clear acknowledgement when the complete fresh search finds no plan",
    async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: "dark" });
      await openTestWallet(page, "waiting");
      await expect(page.getByText("Existing cash · excluded")).toBeVisible();
      await page.getByText(mode, { exact: true }).click();
      await checkLayout(page);
      await capture(page, "wallet");
      await compare(page);
      await expect(page.getByText("No qualifying plan found.")).toBeVisible();
      await page.getByRole("button", { name: "Review mandate" }).click();
      const sign = page.getByRole("button", { name: "Approve and fund" });
      await expect(
        page.getByText(
          /tokens may sit unused until you cancel or the mandate expires/,
        ),
      ).toBeVisible();
      await expect(sign).toBeDisabled();
      await checkLayout(page);
      await capture(page, "waiting");
      await checkAccessibility(page);
      await page.getByRole("checkbox").check();
      await expect(sign).toBeEnabled();
      await sign.click();
      await expect(
        page.getByRole("heading", { name: "Wallet activity" }),
      ).toBeVisible();
      await expect(page.getByText("submitted", { exact: true })).toBeVisible();
      await expect(
        page.getByText("New cash receipts", { exact: true }),
      ).toHaveCount(0);
      await expect(page.getByText("finalized", { exact: true })).toHaveCount(0);
      expect(await metric(page, "prompt")).toBe("1");
      expect(await metric(page, "sends")).toBe("1");
      await page.reload();
      await expect(page.getByText("submitted", { exact: true })).toBeVisible();
      expect(await metric(page, "sends")).toBe("1");
    },
  );
}
test("a slow wallet cannot fund an unacknowledged waiting plan, including after reload", async ({
  page,
}) => {
  await openTestWallet(page, "slow-signature");
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await page.getByRole("button", { name: "Approve and fund" }).click();
  await expect(page.getByRole("alert")).toContainText("may now wait unused");
  expect(await metric(page, "sends")).toBeNull();
  await page.goto("/portfolio");
  await expect(page.getByText("prepared", { exact: true })).toBeVisible();
  await page.reload();
  await page
    .getByRole("button", { name: "Resend the same signed transaction" })
    .click();
  await expect(page.getByText(/may now wait unused/)).toBeVisible();
  expect(await metric(page, "prompt")).toBe("1");
  expect(await metric(page, "sends")).toBeNull();
});

test("unknown create stays unresolved across reloads and blocks a second authorization", async ({
  page,
}) => {
  await openTestWallet(page, "timeout");
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await page.getByRole("button", { name: "Approve and fund" }).click();
  await expect(page.getByText("unknown", { exact: true })).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Resend the same signed transaction" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Planner", exact: true }).click();
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await page.getByRole("button", { name: "Approve and fund" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "signature already exists",
  );
  expect(await metric(page, "prompt")).toBe("1");
  expect(await metric(page, "sends")).toBe("1");
});
test("a modified transaction is rejected before any wallet prompt", async ({
  page,
}) => {
  await openTestWallet(page, "tampered");
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await expect(
    page.getByText(/funding transaction differs from the exact approval/),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Approve and fund" }),
  ).toHaveCount(0);
  expect(await metric(page, "prompt")).toBeNull();
});
test("incomplete searches and stale prices never advance to review", async ({
  page,
}) => {
  await openTestWallet(page, "incomplete");
  await compare(page);
  await expect(
    page.getByText("Search exhausted its time limit."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Review mandate" }),
  ).toHaveCount(0);
  await page.evaluate(() => sessionStorage.setItem("scenario", "stale"));
  await page.reload();
  await expect(
    page.getByText(/Current benchmark prices are unavailable/),
  ).toBeVisible();
  await page.getByRole("button", { name: "Compare plans" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "current reference values",
  );
  await expect(
    page.getByRole("button", { name: "Review mandate" }),
  ).toHaveCount(0);
  expect(await metric(page, "quotes")).toBe("1");
  expect(await metric(page, "prompt")).toBeNull();
});
test("changing the operating wallet removes the previous balances, quotes and grant", async ({
  page,
}) => {
  await openTestWallet(page, "quoted");
  await compare(page);
  await page.locator(".connected").click();
  await page.getByRole("button", { name: "Use this wallet" }).click();
  await expect(
    page.getByText("No holdings in the second isolated wallet."),
  ).toBeVisible();
  await expect(page.getByText("Existing cash · excluded")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Plan comparison" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Claim starter assets" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Compare plans" }),
  ).toBeDisabled();
});
test("starter claim submission precedes finalized receipt and budget exhaustion is explicit", async ({
  page,
}) => {
  await openTestWallet(page, "quoted");
  await page.getByRole("button", { name: "Claim starter assets" }).click();
  await expect(page.getByText("submitted", { exact: true })).toBeVisible();
  await expect(page.getByText(/^Received ·/)).toHaveCount(0);
  await expect(page.getByText("finalized", { exact: true })).toBeVisible();
  await expect(page.getByText(/^Received ·/)).toBeVisible();
  expect(await metric(page, "claims")).toBe("1");
  await page.evaluate(() => sessionStorage.setItem("scenario", "exhausted"));
  await page.reload();
  await expect(page.getByText("Exhausted", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Claim starter assets" }),
  ).toHaveCount(0);
});
test("confirmed mandate totals distinguish a fill from donations, spending and wallet cash", async ({
  page,
}) => {
  await openTestWallet(page, "receipt", "/portfolio");
  await expect(page.getByText(/Wallet cash · 42/)).toBeVisible();
  await page.locator(".record-link").click();
  await expect(
    page.getByText("+99.5 Test USD received", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("650.5 Test USD", { exact: true })).toBeVisible();
  await expect(page.getByText("400.000001", { exact: true })).toBeVisible();
  await expect(page.getByText("400", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Verify receipt on devnet" }),
  ).toBeVisible();
  await checkLayout(page);
  await capture(page, "receipt");
  await checkAccessibility(page);
  await page.getByRole("button", { name: "Verify receipt on devnet" }).click();
  await expect(
    page.getByText(
      /Unable to confirm the listed receipt|couldn’t verify this transaction/,
    ),
  ).toBeVisible();
  await expect(
    page.getByText("Receipt checked against devnet history"),
  ).toHaveCount(0);
});
for (const scenario of ["offline", "cancelled"]) {
  test(
    "owner recovery uses public RPC during a planner outage · " + scenario,
    async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: "dark" });
      await openTestWallet(page, scenario, "/portfolio");
      await expect(page.getByText(/Showing devnet accounts/)).toBeVisible();
      await page.locator(".record-link").click();
      await expect(
        page.getByText(/Check cash receipts and recover funds directly/),
      ).toBeVisible();
      await checkLayout(page);
      await capture(page, "recovery-" + scenario);
      const cancel = scenario === "offline";
      await page
        .getByRole("button", {
          name: cancel ? "Cancel mandate" : "Recover Test A",
          exact: true,
        })
        .click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText(
        cancel ? "stops further sales" : "400.000001 Test A",
      );
      await checkAccessibility(page);
      await dialog
        .getByRole("button", {
          name: cancel ? "Confirm cancellation" : "Recover and close vault",
        })
        .click();
      await expect(page.getByText("submitted", { exact: true })).toBeVisible();
      expect(await metric(page, "prompt")).toBe("1");
      expect(await metric(page, "sends")).toBe("1");
      await expect(page.getByText(/Returned .* to your wallet/)).toHaveCount(0);
    },
  );
}

test("a crashed pre-broadcast cancellation can be reviewed again only after finalized expiry checks", async ({
  page,
}) => {
  await openTestWallet(page, "lapse", "/portfolio");
  await expect(page.getByText("Expired before broadcast")).toBeVisible();
  await expect(page.getByText(/At finalized height 251/)).toBeVisible();
  await expect(page.getByText(/Devnet rejected/)).toHaveCount(0);
  await page.locator(".record-link").click();
  await expect(page.getByText("Expired before broadcast")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Cancel mandate" }),
  ).toBeEnabled();
  expect(await metric(page, "sends")).toBeNull();
  expect(await metric(page, "prompt")).toBeNull();
});

test("edit request preserves the exact typed caps, protection and rate through review", async ({
  page,
}) => {
  await openTestWallet(page, "waiting");
  await page.getByLabel("Max sale · Test A").fill("213.000001");
  await page.getByRole("button", { name: "Protect Test B" }).click();
  await page.getByLabel("Min Test USD per Test C").fill("301/200");
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await expect(page.getByText("Up to 213.000001 Test A")).toBeVisible();
  await page.getByRole("link", { name: "Edit request" }).click();
  await expect(page.getByLabel("Max sale · Test A")).toHaveValue("213.000001");
  await expect(page.getByLabel("Min Test USD per Test C")).toHaveValue(
    "301/200",
  );
  await expect(
    page.getByRole("button", { name: "Protected Test B" }),
  ).toHaveAttribute("aria-pressed", "true");
});
