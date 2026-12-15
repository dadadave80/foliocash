import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";

const require = createRequire(import.meta.url);
const pageScript = fileURLToPath(new URL("./build.ts", import.meta.url));
const styles = ["globals", "workspace", "request"]
  .map((name) =>
    readFileSync(
      new URL("../../app/" + name + ".css", import.meta.url),
      "utf8",
    ),
  )
  .join("\n");
const font = readFileSync(
  require.resolve(
    "@fontsource-variable/onest/files/onest-latin-wght-normal.woff2",
  ),
).toString("base64");
let source: Buffer | undefined;
export async function openTestWallet(
  page: Page,
  scenario: string,
  path = "/planner",
) {
  source ??= execFileSync("bun", ["--no-env-file", pageScript], {
    maxBuffer: 8_000_000,
  });
  const markup = `<!doctype html>
 <html lang="en"><head><title>FolioCash · Isolated test</title>
 <meta name="viewport" content="width=device-width,initial-scale=1">
 <style>@font-face{font-family:"Onest Variable";font-weight:100 900;src:url("data:font/woff2;base64,${font}") format("woff2")}${styles}
 #root{display:contents}</style></head>
 <body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`;
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://127.0.0.1:3203") return route.abort();
    if (url.pathname === "/fixture.js")
      return route.fulfill({ contentType: "text/javascript", body: source });
    if (route.request().isNavigationRequest())
      return route.fulfill({ contentType: "text/html", body: markup });
    return route.abort();
  });
  page.on("pageerror", (e) =>
    console.log("Isolated test exception:", e.message),
  );
  await page.addInitScript((s) => {
    if (!sessionStorage.getItem("scenario"))
      sessionStorage.setItem("scenario", s);
  }, scenario);
  await page.goto(path);
  await expect(page.getByRole("note")).toContainText("Isolated browser test");
  await page.evaluate(() => document.fonts.ready);
}
export const metric = (page: Page, name: string) =>
  page.evaluate((key) => sessionStorage.getItem(key), name);
export async function capture(page: Page, name: string) {
  if (process.env.FOLIOCASH_TEST_SCREENSHOTS === "1") {
    await page.evaluate(() => window.scrollTo(0, 0));
    const { width } = page.viewportSize()!;
    const mode = await page.evaluate(
      () => getComputedStyle(document.documentElement).colorScheme,
    );
    await page.screenshot({
      path: join(tmpdir(), `folio-shot-${name}-${width}-${mode}.png`),
      fullPage: true,
      animations: "disabled",
    });
  }
}
