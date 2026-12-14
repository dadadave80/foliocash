import { expect, type Page } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
export async function checkLayout(page: Page) {
  const sizes = await page.evaluate(() => [
    document.documentElement.scrollWidth,
    window.innerWidth,
  ]);
  expect(sizes[0]).toBeLessThanOrEqual(sizes[1]);
}
export async function checkAccessibility(page: Page) {
  const result = await new AxeBuilder({ page })
    .exclude("nextjs-portal")
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(
    result.violations.map((v) => [
      v.id,
      v.nodes.map((n) => [n.target, n.failureSummary]),
    ]),
  ).toEqual([]);
}
