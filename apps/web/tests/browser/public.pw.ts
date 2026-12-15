import { expect, test } from "@playwright/test";
import { checkAccessibility, checkLayout } from "./assertions";
import { capture } from "./isolated";

test.describe("Next.js without a configured identity or deployment", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/*", (route) =>
      new URL(route.request().url()).hostname === "127.0.0.1"
        ? route.continue()
        : route.abort(),
    );
  });
  test("cash terms stay out of the URL while the planner loads", async ({
    page,
  }) => {
    let releaseScripts!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseScripts = resolve;
    });
    await page.route(/\/_next\/static\/.*\.js(?:\?.*)?$/, async (route) => {
      await held;
      await route.fallback();
    });
    const target = page.getByLabel("Additional cash target");
    const save = page.getByRole("button", { name: "Save draft" });
    try {
      await page.goto("/planner", { waitUntil: "commit" });
      await expect(target).toBeVisible();
      await expect(target).toBeDisabled();
      await expect(save).toBeDisabled();
      const fields = await page
        .getByRole("form", { name: "Cash request" })
        .evaluate((form) => [...new FormData(form as HTMLFormElement).keys()]);
      expect(fields).toEqual([]);
    } finally {
      releaseScripts();
    }
    await expect(target).toBeEditable();
    await target.fill("100");
    await page.getByText("Complete only", { exact: true }).click();
    await expect(page.getByLabel("Max surplus")).toHaveValue("1");
    await save.click();
    await expect(
      page.getByRole("button", { name: "Draft saved" }),
    ).toBeVisible();
    await expect(page).toHaveURL(/\/planner$/);
    await page.reload();
    await expect(target).toHaveValue("100");
    await expect(
      page.getByRole("radio", { name: "Complete only" }),
    ).toBeChecked();
  });
  test("blocked storage still lets visitors edit a draft and explains a failed save", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, "localStorage", {
        get() {
          throw new DOMException("Storage blocked", "SecurityError");
        },
      });
    });
    await page.goto("/planner");
    const target = page.getByLabel("Additional cash target");
    await target.fill("50");
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      "Your browser blocked local storage",
    );
    await expect(target).toHaveValue("50");
    await expect(page).toHaveURL(/\/planner$/);
  });
  test("a visitor can save exact cash terms, inspect help, reopen a draft and switch themes", async ({
    page,
  }) => {
    const requests: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname.startsWith("/api/"))
        requests.push(new URL(r.url()).pathname);
    });
    await page.goto("/");
    const planner = page
      .getByRole("main")
      .getByRole("link", { name: "Open planner", exact: true });
    await expect(planner).toHaveAttribute("href", "/planner");
    await planner.click();
    await expect(page).toHaveURL(/\/planner$/);
    const target = page.getByLabel("Additional cash target");
    await expect(target).toHaveValue("750");
    await target.fill("792.123456");
    await page.getByText("Complete only", { exact: true }).click();
    await page.getByLabel("Time limit").selectOption("21600");
    await expect(page.getByLabel("Max surplus")).toHaveValue("7.921234");
    await expect(page.getByText("800.04469 Test USD")).toBeVisible();
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(
      page.getByRole("button", { name: "Draft saved" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in" })).toHaveCount(0);
    await expect(
      page.getByText(/Wallet sign-in, live quotes and sales are off/),
    ).toBeVisible();
    await page
      .getByRole("banner")
      .getByRole("button", { name: "Preview" })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "About this preview",
    });
    await expect(dialog).toContainText("No funds move");
    await expect(dialog).toContainText(
      "Sign-in, live quotes and automatic sales are off",
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(target).toHaveValue("792.123456");
    await page.getByRole("button", { name: "How it works" }).click();
    await expect(page.getByRole("dialog")).toContainText(
      "Existing cash stays separate",
    );
    await page.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: "Switch to dark mode" }).click();
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Switch to light mode" }),
    ).toBeVisible();
    await expect(target).toHaveValue("792.123456");
    await expect(
      page.getByRole("radio", { name: "Complete only" }),
    ).toBeChecked();
    await expect(page.getByLabel("Time limit")).toHaveValue("21600");
    await expect(
      page.getByRole("button", { name: "Compare plans" }),
    ).toHaveCount(0);
    await expect(page.getByText("Existing cash · excluded")).toHaveCount(0);
    expect(requests.filter((p) => p !== "/api/config")).toEqual([]);
    await page.getByRole("button", { name: "Save draft" }).click();
    await page.getByRole("button", { name: "Remove saved draft" }).click();
    await page.reload();
    await expect(target).toHaveValue("750");
  });
  test("context, help and exact amount validation remain usable at small widths", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 680 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/planner");
    await expect(
      page.getByRole("button", { name: "Switch to light mode" }),
    ).toBeVisible();
    await expect(page.locator(".network")).toHaveText("Devnet", {
      useInnerText: true,
    });
    await page.getByLabel("Additional cash target").fill("5.0000001");
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      "up to six decimals",
    );
    await checkLayout(page);
    await checkAccessibility(page);
    await page
      .getByLabel("Additional cash target")
      .fill("18446744073709.551615");
    await page.getByLabel("Max surplus").fill("0");
    await expect(
      page.getByText("18,446,744,073,709.551615 Test USD"),
    ).toBeVisible();
    await checkLayout(page);
  });
  test("owner controls stay private and recovery instructions work through a service outage", async ({
    page,
  }) => {
    await page.goto("/portfolio");
    await expect(
      page.getByRole("heading", { name: "Explore a completed mandate" }),
    ).toBeVisible();
    await page.goto("/mandates/new");
    await expect(
      page.getByRole("button", { name: "Approve and fund" }),
    ).toHaveCount(0);
    await page.goto("/mandates/invalid");
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      "Invalid request address",
    );
    const verification = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/verification",
    );
    await page
      .getByRole("contentinfo")
      .getByRole("link", { name: "Return to wallet" })
      .click();
    await expect(page.locator("#recovery")).toBeInViewport();
    await expect(page.locator("#recovery")).toContainText(
      "--source all --close-empty",
    );
    const report = await (await verification).json();
    await expect(page.getByText(report.label, { exact: true })).toBeVisible();
    if (report.theoremCount > 0)
      await expect(
        page.getByText(report.sourceCommit, { exact: true }),
      ).toBeVisible();
    await expect(page.getByText("Planner ready")).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: "Save public configuration" }),
    ).toHaveCount(0);
    await checkLayout(page);
    await checkAccessibility(page);
  });
  test("holdings and the draft sit side by side on desktop, and stack on mobile", async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/planner");
    await page.evaluate(() => document.fonts.ready);
    for (const [width, height] of [
      [1366, 768],
      [1120, 880],
      [825, 1040],
      [780, 1040],
      [390, 844],
      [320, 740],
    ]) {
      await page.setViewportSize({ width, height });
      await checkLayout(page);
      const holdings = await page
        .getByRole("heading", { name: "Wallet holdings" })
        .boundingBox();
      const request = await page
        .getByRole("heading", { name: "Cash request" })
        .boundingBox();
      if (width > 780) {
        expect(holdings!.x).toBeLessThan(request!.x);
        expect(Math.abs(holdings!.y - request!.y)).toBeLessThan(5);
      } else expect(holdings!.y).toBeGreaterThan(request!.y);
      if (width === 1366) {
        await expect(
          page.getByRole("button", { name: "Save draft" }),
        ).toBeInViewport({ ratio: 1 });
        await checkAccessibility(page);
        await capture(page, "draft");
      }
      if (width === 390) {
        await page.emulateMedia({ colorScheme: "dark" });
        await expect(
          page.getByRole("button", { name: "Switch to light mode" }),
        ).toBeVisible();
        await capture(page, "draft");
      }
    }
  });
});
