import { expect, test, type Page } from "@playwright/test";
import { capture, metric, openTestWallet } from "./isolated";
import { checkAccessibility, checkLayout } from "./assertions";

async function open(page: Page, mode: string) {
  await page.setViewportSize({ width: 1440, height: 940 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.clock.setFixedTime(
    new Date(
      mode === "partial" ? "2026-12-15T19:49:10Z" : "2026-12-15T21:46:53Z",
    ),
  );
  await openTestWallet(page, "request-" + mode, "/portfolio");
  await page.locator(".record-link").click();
}
for (const mode of ["completed", "watching", "partial"]) {
  test("request statement · " + mode, async ({ page }) => {
    await open(page, mode);
    const main = page.getByRole("main");
    const completed = mode === "completed",
      watching = mode === "watching";
    const headline = completed
      ? "50 Test USD is in your wallet"
      : watching
        ? "Watching prices. Nothing sold yet."
        : "18.40 of 50 Test USD received so far";
    await expect(main.locator("h1")).toHaveText(headline);
    await expect(main.locator("h2")).toHaveText([
      completed
        ? "Take back your unsold tokens"
        : "FolioCash keeps watching until 21:59 UTC",
      "Sold by token",
      "Timeline",
      "Technical details",
    ]);
    const table = main.getByRole("table");
    await expect(table.getByRole("columnheader")).toHaveCount(5);
    await expect(table.locator("tfoot td").nth(1)).toHaveText(
      completed ? "50.000000" : watching ? "–" : "18.400000",
    );
    await expect(
      main.getByText("You approved and funded the request"),
    ).toBeVisible();
    await expect(main.locator(".request-primary")).toHaveCount(
      completed ? 1 : 0,
    );
    await expect(
      main.getByRole("button", {
        name: completed
          ? "Return 9.756283 Test C"
          : watching
            ? "Cancel request"
            : "Stop here and take back the rest",
      }),
    ).toBeVisible();
    const details = main.getByRole("button", { name: "Technical details" });
    await expect(details).toHaveAttribute("aria-expanded", "false");
    await expect(main.getByRole("button", { name: /Refresh/ })).toHaveCount(0);
    await expect(
      main.getByRole("button", { name: /^Verify receipt/ }),
    ).toHaveCount(watching ? 0 : 1);
    if (completed) {
      await expect(main.locator(".outcome p")).toHaveText(
        "Sold in one transaction, 47 seconds after you funded this request. Nothing to claim.",
      );
      await expect(table.locator("tbody tr").first()).toContainText(
        "4.6% above your 0.9537 minimum",
      );
      await expect(main.getByText("Close 2 empty vaults")).toBeVisible();
    } else {
      await expect(main.getByText(/Prices checked/)).toHaveText(
        "Prices checked 33 s ago",
      );
      await expect(main.locator(".request-terms")).toContainText(
        watching ? "allowed · Deadline" : "allowed, 0 taken",
      );
    }
    await checkLayout(page);
    await capture(page, "request-" + mode);
    await checkAccessibility(page);
    await details.focus();
    await page.keyboard.press("Enter");
    await expect(details).toHaveAttribute("aria-expanded", "true");
    const refresh = main.getByRole("button", { name: /Refresh/ });
    await expect(refresh).toHaveCount(1);
    await expect(refresh).toHaveText("Refresh page");
    await expect(
      main.getByRole("button", { name: "Copy owner address" }),
    ).toBeVisible();
    await expect(
      main.getByRole("heading", { level: 3, name: "Transactions" }),
    ).toBeVisible();
    await expect(main.getByText("Exact fraction")).toHaveCount(3);
    await checkLayout(page);
    if (completed) await capture(page, "request-details");
    await checkAccessibility(page);
    await refresh.click();
    await expect(details).toHaveAttribute("aria-expanded", "true");
    await details.click();
    for (const width of [920, 390, 320]) {
      await page.setViewportSize({ width, height: 840 });
      await checkLayout(page);
      if (width === 390) await capture(page, "request-" + mode);
    }
    await page.emulateMedia({ colorScheme: "light" });
    await details.click();
    await checkLayout(page);
    await checkAccessibility(page);
    expect(await metric(page, "prompt")).toBeNull();
    expect(await metric(page, "sends")).toBeNull();
  });
}
