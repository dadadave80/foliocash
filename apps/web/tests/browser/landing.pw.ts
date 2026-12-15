import { expect, test, type Page } from "@playwright/test";
import { checkAccessibility, checkLayout } from "./assertions";

async function visit(page: Page, baseURL: string | undefined) {
  if (!baseURL || new URL(baseURL).hostname !== "127.0.0.1")
    throw Error("The landing test requires an isolated local server");
  const blocked: string[] = [];
  await page.routeWebSocket(/.*/, (socket) => {
    const url = new URL(socket.url());
    if (
      url.host === new URL(baseURL).host &&
      url.pathname.startsWith("/_next/")
    ) {
      socket.connectToServer();
      return;
    }
    blocked.push("provider socket");
    return socket.close();
  });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== baseURL) {
      blocked.push("external request");
      return route.abort();
    }
    if (
      url.pathname.startsWith("/api/") &&
      new URL(page.url()).pathname === "/"
    ) {
      blocked.push(url.pathname);
      return route.abort();
    }
    return route.continue();
  });
  await page.goto("/");
  await expect(page).toHaveTitle(/FolioCash.*Raise cash/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return blocked;
}

function micros(decimal: string) {
  expect(decimal).toMatch(/^[0-9]+(?:\.[0-9]{1,6})?$/);
  const [units, fraction = ""] = decimal.split(".");
  return BigInt(units + fraction.padEnd(6, "0"));
}

test("the historical receipt accounts for the exact payout and unsold Test C", async ({
  page,
  baseURL,
}) => {
  const blocked = await visit(page, baseURL);
  const receipt = page.getByRole("figure", { name: /Solana devnet demo/ });
  await expect(
    receipt.getByText("100 Test USD", { exact: true }),
  ).toBeVisible();
  await receipt.getByRole("link", { name: "View breakdown" }).click();
  const sale = page.locator("#receipt");
  await expect(sale).toBeInViewport();
  const ledger = sale.getByRole("table", { name: /Finalized sale amounts/ });
  const rows = await ledger
    .locator("tbody tr")
    .evaluateAll((items) =>
      items.map((item) =>
        Array.from(item.querySelectorAll("th, td"), (cell) =>
          cell.textContent!.trim(),
        ),
      ),
    );
  expect(rows).toEqual([
    ["Test A", "40", "39.899505"],
    ["Test B", "40", "39.898009"],
    ["Test C", "20.360116", "20.202486"],
  ]);
  await expect(receipt.locator("dt")).toHaveText(rows.map(([token]) => token));
  await expect(receipt.locator("dd")).toHaveText(
    rows.map(([, , paid]) => paid + " Test USD"),
  );
  expect(rows.reduce((sum, [, , paid]) => sum + micros(paid), 0n)).toBe(
    100_000_000n,
  );
  await expect(ledger.locator("tfoot td")).toHaveText("100 Test USD");
  const note = await sale.getByText(/Test C approved/).innerText();
  const [, approved, left] =
    note.match(/Of the ([\d.]+) Test C approved, ([\d.]+) stayed/) ?? [];
  expect(approved).toBe("40");
  expect(micros(approved) - micros(rows[2][1])).toBe(micros(left));
  expect(blocked).toEqual([]);
});

test("FAQ explains both modes, price checks and owner recovery without a wallet", async ({
  page,
  baseURL,
}) => {
  const blocked = await visit(page, baseURL);
  const faq = page.getByRole("region", { name: /Before you approve/ });
  await expect(faq.getByText(/tokens have no cash value/)).toBeVisible();
  const modes = faq.getByText("Can I receive part of my target?");
  await modes.press("Space");
  await expect(faq.getByText("Patient", { exact: true })).toBeVisible();
  await expect(faq.getByText("Complete only", { exact: true })).toBeVisible();
  await expect(faq.getByText(/trades roll back/)).toBeVisible();
  await modes.press("Enter");
  await expect(faq.getByText(/trades roll back/)).toBeHidden();
  await faq.getByText("How are prices checked?").click();
  await expect(faq.getByText(/Existing cash never counts/)).toBeVisible();
  await faq.getByText("Can I get my tokens back without FolioCash?").click();
  await expect(
    faq.getByRole("link", { name: "independent recovery tools" }),
  ).toHaveAttribute("href", "/evidence#recovery");
  expect(blocked).toEqual([]);
});

test("keyboard visitors can skip navigation and enter the planner", async ({
  page,
  baseURL,
}) => {
  const blocked = await visit(page, baseURL);
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to content" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  const planner = page
    .getByRole("main")
    .getByRole("link", { name: "Open planner", exact: true });
  await expect(planner).toBeFocused();
  expect(blocked).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/planner$/);
  await expect(page.getByLabel("Additional cash target")).toBeVisible();
});

for (const [width, height] of [
  [320, 720],
  [390, 844],
  [1366, 768],
]) {
  test(`landing receipt and controls fit at ${width}px in both themes`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: "light" });
    const blocked = await visit(page, baseURL);
    const image = page.getByRole("figure").locator("img");
    await expect(image).toBeVisible();
    await image.evaluate((img: HTMLImageElement) => img.decode());
    await expect(image).toHaveAttribute("src", /folio-envelope.*\.webp/);
    for (const theme of ["light", "dark"]) {
      if (theme === "dark")
        await page.getByRole("button", { name: "Switch to dark mode" }).click();
      await expect(page.locator("html")).toHaveCSS("color-scheme", theme);
      await checkLayout(page);
      const clipped = await page
        .locator("h1, h2, figure strong, th, td, summary")
        .evaluateAll((items) =>
          items
            .filter((item) => {
              const text = document.createRange();
              text.selectNodeContents(item);
              const bounds = text.getBoundingClientRect();
              return bounds.left < -1 || bounds.right > innerWidth + 1;
            })
            .map((item) => item.textContent),
        );
      expect(clipped).toEqual([]);
      await checkAccessibility(page);
    }
    expect(blocked).toEqual([]);
  });
}
