import { expect, test } from "@playwright/test";
import { checkAccessibility, checkLayout } from "./assertions";

test("an unreachable Privy service preserves drafting and owner instructions without inventing a wallet", async ({
  page,
  baseURL,
}) => {
  const blocked = new Set<string>();
  const requests = new Set<string>();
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
    blocked.add(url.hostname);
    return route.abort("internetdisconnected");
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const target = page.getByLabel("Additional cash target");
  await target.fill("317.001");
  await page.getByText("Complete only", { exact: true }).click();
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("button", { name: "Draft saved" })).toBeVisible();
  const delayed = page.getByRole("heading", {
    name: "Wallet connection delayed",
  });
  await expect(delayed).toBeVisible();
  expect(blocked.has("auth.privy.io")).toBe(true);
  await checkLayout(page);
  await checkAccessibility(page);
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
  expect(
    [...requests].filter(
      (path) =>
        !["/api/status", "/api/verification", "/api/config"].includes(path),
    ),
  ).toEqual([]);
});
