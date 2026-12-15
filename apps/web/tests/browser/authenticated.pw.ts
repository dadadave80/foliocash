import { expect, test, type Page } from "@playwright/test";
import { capture, metric, openTestWallet } from "./isolated";
import { checkAccessibility, checkLayout } from "./assertions";

// Public key of the dedicated isolated SDK recipient.
const recipient = "3ZKue7k2jyqajVTc9udiAAPG4LJYbRVxXcvNqTjmiDFw";
async function externalRecipient(page: Page, address = recipient) {
  await page
    .getByLabel("Cash recipient", { exact: true })
    .selectOption("other");
  await page.getByLabel("Recipient wallet address").fill(address);
}
async function compare(page: Page) {
  await page.getByRole("button", { name: "Compare plans" }).click();
  await expect(
    page.getByRole("heading", { name: "Plan comparison" }),
  ).toBeVisible();
}
test("an external recipient survives editing, requires separate consent and remains bound to the wallet request", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await openTestWallet(page, "waiting");
  await expect(page.getByText("Existing cash · excluded")).toBeVisible();
  await expect(page.getByLabel("Cash recipient", { exact: true })).toHaveValue(
    "owner",
  );
  await externalRecipient(page, "incomplete");
  await page.getByRole("button", { name: "Compare plans" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "full Solana wallet address",
  );
  await expect(
    page.getByRole("heading", { name: "Plan comparison" }),
  ).toHaveCount(0);
  await page.getByLabel("Recipient wallet address").fill(recipient);
  await checkLayout(page);
  await capture(page, "payee");
  await checkAccessibility(page);
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  const confirm = page.getByRole("checkbox", {
    name: /confirm this exact recipient/,
  });
  const wait = page.getByRole("checkbox", { name: /funds may wait/ });
  const approve = page.getByRole("button", { name: "Approve and fund" });
  await expect(confirm).toBeVisible();
  await expect(page.locator(".recipient-confirm code")).toHaveText(recipient);
  await page.getByRole("link", { name: "Edit request" }).click();
  await expect(page.getByLabel("Recipient wallet address")).toHaveValue(
    recipient,
  );
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await expect(approve).toBeDisabled();
  await wait.check();
  await expect(approve).toBeDisabled();
  await confirm.check();
  await expect(approve).toBeEnabled();
  await page.reload();
  await expect(confirm).not.toBeChecked();
  await expect(wait).not.toBeChecked();
  await confirm.check();
  await expect(approve).toBeDisabled();
  await checkLayout(page);
  await checkAccessibility(page);
  await capture(page, "payee-review");
  await page.setViewportSize({ width: 1280, height: 880 });
  await checkLayout(page);
  await checkAccessibility(page);
  await capture(page, "payee-review");
  await page.setViewportSize({ width: 390, height: 844 });
  await wait.check();
  await approve.click();
  await expect(page.getByText("submitted", { exact: true })).toBeVisible();
  expect(await metric(page, "prompt")).toBe("1");
  expect(await metric(page, "sends")).toBe("1");
  expect(JSON.parse((await metric(page, "sentKeys"))!)).toContain(recipient);
  await expect(page.getByText(recipient, { exact: true })).toBeVisible();
  await page.goto("/planner");
  await expect(page.getByLabel("Cash recipient", { exact: true })).toHaveValue(
    "owner",
  );
  await expect(page.getByLabel("Recipient wallet address")).toHaveCount(0);
});
test("wallet-only mode reads balances and mandates and saves drafts without the worker or signing", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTestWallet(page, "balance-connected");
  await expect(page.getByText("0.1 devnet SOL", { exact: true })).toBeVisible();
  const balances = page.getByLabel("Verified wallet balances");
  await expect(balances.locator("dd")).toHaveText([
    "460",
    "0",
    "479.639884",
    "142.000001",
  ]);
  await expect(
    page.getByRole("button", { name: /Compare plans|Claim starter assets/ }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Refresh holdings" }).click();
  await expect(balances.locator("dd").last()).toHaveText("142.000001");
  const target = page.getByLabel("Additional cash target");
  await target.fill("50");
  const save = page.getByRole("button", { name: "Save draft" });
  await save.click();
  await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => localStorage.getItem("foliocash.draft")),
  ).toBeNull();
  const switchWallet = async () => {
    await page.locator(".connected").click();
    await page.getByRole("button", { name: "Use this wallet" }).click();
  };
  await switchWallet();
  await expect(target).toHaveValue("750");
  await switchWallet();
  await expect(target).toHaveValue("50");
  await page.evaluate(() => {
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith("foliocash.current.")) sessionStorage.removeItem(key);
  });
  await page.reload();
  await expect(target).toHaveValue("50");
  await save.click();
  await page.getByRole("button", { name: "Remove saved draft" }).click();
  await page.reload();
  await expect(target).toHaveValue("750");
  await checkLayout(page);
  await page.getByRole("link", { name: "Find mandates on devnet" }).click();
  await page.locator(".record-link").click();
  const vaults = page
    .getByRole("region", { name: "Sold by token" })
    .locator("tbody");
  await expect(vaults.getByRole("rowheader")).toHaveCount(3);
  await expect(vaults).toContainText("500.000001");
  await expect(
    page.getByRole("button", {
      name: /Cancel request|Cancel mandate|Recover|Return \d|Refresh attempts|Close vault/,
    }),
  ).toHaveCount(0);
  await page.goto("/mandates/new");
  await expect(page.getByText("New mandates are paused")).toBeVisible();
  await page.goto("/evidence");
  await expect(page.getByText(/automatic sales are paused/)).toBeVisible();
  for (const name of ["workerRequests", "prompt", "sends"])
    expect(await metric(page, name)).toBeNull();
});
test("returning without a planner shows finalized balances separately from proceeds", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await openTestWallet(page, "balance-offline");
  const balances = page.getByLabel("Verified wallet balances");
  await expect(balances.locator("dd")).toHaveText([
    "460",
    "0",
    "479.639884",
    "142.000001",
  ]);
  await expect(page.getByText(/Test USD includes existing cash/)).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Mandate progress" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Compare plans" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Claim starter assets" }),
  ).toHaveCount(0);
  await checkLayout(page);
  await checkAccessibility(page);
  await page.evaluate(() =>
    sessionStorage.setItem("scenario", "balance-wrong-owner"),
  );
  await page.reload();
  await expect(
    page.getByText(/Couldn’t verify this wallet’s balances/),
  ).toBeVisible();
  await expect(balances).toHaveCount(0);
  await expect(page.getByText("142.000001", { exact: true })).toHaveCount(0);
  await page.evaluate(() =>
    sessionStorage.setItem("scenario", "balance-offline"),
  );
  await page.getByRole("button", { name: "Retry holdings" }).click();
  await expect(balances.locator("dd").last()).toHaveText("142.000001", {
    timeout: 3000,
  });
  expect(await metric(page, "prompt")).toBeNull();
  expect(await metric(page, "sends")).toBeNull();
});
test("an edited recipient is never restored over a later choice during a holdings retry", async ({
  page,
}) => {
  await openTestWallet(page, "quoted");
  const choice = page.getByLabel("Cash recipient", { exact: true });
  const address = page.getByLabel("Recipient wallet address");
  const retry = page.getByRole("button", { name: "Retry holdings" });
  const ready = page.getByText("Existing cash · excluded");
  await expect(ready).toBeVisible();
  await externalRecipient(page);
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await page.getByRole("link", { name: "Edit request" }).click();
  await expect(address).toHaveValue(recipient);
  await choice.selectOption("owner");
  await compare(page);
  await page.evaluate(() => sessionStorage.setItem("scenario", "offline"));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(retry).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem("scenario", "quoted"));
  await retry.click();
  await expect(ready).toBeVisible();
  await expect(choice).toHaveValue("owner");
  await expect(
    page.getByRole("button", { name: "Review mandate" }),
  ).toHaveCount(0);
  await page.evaluate(() => sessionStorage.setItem("scenario", "offline"));
  await page.reload();
  await expect(retry).toBeVisible();
  await externalRecipient(page, "manual edit");
  await page.evaluate(() => sessionStorage.setItem("scenario", "quoted"));
  await retry.click();
  await expect(ready).toBeVisible();
  await expect(address).toHaveValue("manual edit");
  await page.goto("/planner?edit=unrelated");
  await expect(ready).toBeVisible();
  await expect(choice).toHaveValue("owner");
  expect(await metric(page, "prompt")).toBeNull();
});
test("changing only the planner invalidates a comparison before review", async ({
  page,
}) => {
  await openTestWallet(page, "quoted");
  await compare(page);
  const review = page.getByRole("button", { name: "Review mandate" });
  await expect(review).toBeEnabled();
  await page.evaluate(() =>
    sessionStorage.setItem("scenario", "rotated-planner"),
  );
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Compare plans again");
  await expect(review).toHaveCount(0);
  await expect(page.getByText("Existing cash · excluded")).toBeVisible();
  expect(await metric(page, "foliocash.review")).toBeNull();
  expect(await metric(page, "prompt")).toBeNull();
});
test("a newer offline draft replaces a stale wallet draft without carrying forward a prior payout or approval", async ({
  page,
}) => {
  await openTestWallet(page, "quoted");
  const cash = page.getByLabel("Additional cash target");
  const ready = page.getByText("Existing cash · excluded");
  await expect(ready).toBeVisible();
  await cash.fill("749");
  await cash.fill("750");
  expect(
    await page.evaluate(() =>
      Object.keys(sessionStorage).some(
        (key) =>
          key.startsWith("foliocash.current.") &&
          key !== "foliocash.current.visitor" &&
          JSON.parse(sessionStorage.getItem(key)!).target === "750",
      ),
    ),
  ).toBe(true);
  await page.getByLabel("Max sale · Test A").fill("421");
  await externalRecipient(page);
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await expect(page.locator(".recipient-confirm code")).toHaveText(recipient);
  await page
    .getByRole("checkbox", { name: /confirm this exact recipient/ })
    .check();
  await page.evaluate(() => sessionStorage.setItem("scenario", "delayed"));
  await page.getByRole("link", { name: "Edit request" }).click();
  await expect(
    page.getByRole("heading", { name: "Wallet connection delayed" }),
  ).toBeVisible();
  await expect(ready).toHaveCount(0);
  await cash.fill("317.001");
  await page.getByText("Complete only", { exact: true }).click();
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("button", { name: "Draft saved" })).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem("scenario", "quoted"));
  await page
    .getByRole("banner")
    .getByRole("button", { name: "Reload" })
    .click();
  await expect(ready).toBeVisible();
  await expect(cash).toHaveValue("317.001");
  await expect(
    page.getByRole("radio", { name: "Complete only" }),
  ).toBeChecked();
  await expect(page.getByLabel("Max surplus")).toHaveValue("3.17001");
  await expect(page.getByLabel("Max sale · Test A")).toHaveValue("421");
  await expect(page.getByLabel("Cash recipient", { exact: true })).toHaveValue(
    "owner",
  );
  expect(await metric(page, "foliocash.current.visitor")).toBeNull();
  expect(await metric(page, "foliocash.review")).toBeNull();
  expect(await metric(page, "prompt")).toBeNull();
  await page.reload();
  await expect(ready).toBeVisible();
  await expect(cash).toHaveValue("317.001");
  await expect(page.getByLabel("Recipient wallet address")).toHaveCount(0);
});
test("a builder substituting the owner for another recipient cannot trigger a signing prompt", async ({
  page,
}) => {
  await openTestWallet(page, "redirected");
  await expect(page.getByText("Existing cash · excluded")).toBeVisible();
  await externalRecipient(page);
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await expect(page.getByText(/build differs from your review/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Approve and fund" }),
  ).toHaveCount(0);
  expect(await metric(page, "prompt")).toBeNull();
  expect(await metric(page, "sends")).toBeNull();
});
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
      await expect(page.getByText(/You can close your browser/)).toHaveCount(0);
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
test("expired review prices promote a refresh while retaining the original deadline and recipient", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-12-15T19:00:00Z") });
  await openTestWallet(page, "quoted");
  await externalRecipient(page);
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  const submit = page.getByRole("button", { name: "Approve and fund" });
  const consent = page.getByRole("checkbox", {
    name: /confirm this exact recipient/,
  });
  await consent.check();
  await expect(submit).toBeEnabled();
  const review = await metric(page, "foliocash.review");
  await page.clock.fastForward(121_000);
  const refresh = page.getByRole("button", { name: "Refresh review" });
  await expect(page.getByText(/Reference prices have expired/)).toBeVisible();
  await expect(refresh).toHaveClass(/primary/);
  await expect(submit).toHaveCount(0);
  await expect(consent).toBeDisabled();
  await checkAccessibility(page);
  await capture(page, "review-prices");
  await refresh.click();
  await expect(submit).toBeVisible();
  await expect(page.locator(".recipient-confirm code")).toHaveText(recipient);
  await expect(consent).not.toBeChecked();
  await expect(submit).toBeDisabled();
  expect(await metric(page, "foliocash.review")).toBe(review);
  await consent.check();
  await expect(submit).toBeEnabled();
  expect(await metric(page, "prompt")).toBeNull();
  expect(await metric(page, "sends")).toBeNull();
});
test("an expired deadline takes priority over stale prices and requires a new comparison", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-12-15T19:00:00Z") });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ colorScheme: "dark" });
  await openTestWallet(page, "quoted");
  await page.getByLabel("Time limit").selectOption("900");
  await page.getByLabel("Max sale · Test A").fill("400");
  await externalRecipient(page);
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  const submit = page.getByRole("button", { name: "Approve and fund" });
  await expect(submit).toBeVisible();
  const previous = await metric(page, "foliocash.review");
  await page.clock.fastForward(900_000);
  const edit = page.getByRole("link", { name: "Set a new deadline" });
  await expect(edit).toHaveAttribute("href", "/planner?edit=mandate");
  await expect(page.getByText(/Reference prices have expired/)).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Refresh review" }),
  ).toHaveCount(0);
  await expect(submit).toHaveCount(0);
  await checkLayout(page);
  await checkAccessibility(page);
  await capture(page, "review-expired");
  await page.reload();
  await expect(edit).toBeInViewport();
  expect(await metric(page, "foliocash.review")).toBe(previous);
  await edit.click();
  await expect(page.getByLabel("Recipient wallet address")).toHaveValue(
    recipient,
  );
  await expect(page.getByLabel("Max sale · Test A")).toHaveValue("400");
  await expect(page.getByLabel("Time limit")).toHaveValue("900");
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await expect(submit).toBeVisible();
  const next = JSON.parse((await metric(page, "foliocash.review"))!).params;
  const old = JSON.parse(previous!).params;
  expect(BigInt(next.terms.expiresAtUnixSeconds)).toBeGreaterThan(
    BigInt(old.terms.expiresAtUnixSeconds),
  );
  expect(next.terms).toEqual({
    ...old.terms,
    expiresAtUnixSeconds: next.terms.expiresAtUnixSeconds,
  });
  expect(next.recipient).toBe(recipient);
  expect(await metric(page, "prompt")).toBeNull();
  expect(await metric(page, "sends")).toBeNull();
});
test("a price refresh between clock ticks immediately replaces the stale notice", async ({
  page,
}) => {
  const start = new Date("2026-12-15T19:00:00Z");
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 10_000));
  await openTestWallet(page, "stale");
  const notice = page.getByText(/Current benchmark prices are unavailable/);
  await expect(notice).toBeVisible();
  await page.clock.setSystemTime(new Date(start.getTime() + 10_750));
  await page.evaluate(() => sessionStorage.setItem("scenario", "quoted"));
  await page
    .getByRole("button", { name: "Refresh", exact: true })
    .dispatchEvent("click");
  await expect(notice).toHaveCount(0, { timeout: 2500 });
  await expect(
    page.getByRole("button", { name: "Use 95% benchmark for Test A" }),
  ).toBeEnabled();
  await page.evaluate(() => sessionStorage.setItem("scenario", "stale"));
  await page
    .getByRole("button", { name: "Refresh", exact: true })
    .dispatchEvent("click");
  await expect(notice).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Use 95% benchmark for Test A" }),
  ).toBeDisabled();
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
  const summary = page.getByRole("region", { name: "Mandate progress" });
  await expect(summary).toContainText("0 of 750 Test USD raised");
  await page.locator(".connected").click();
  await page.getByRole("button", { name: "Use this wallet" }).click();
  await expect(summary).toHaveCount(0);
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
test("an empty wallet keeps its draft and gets usable limits only once starter balances arrive", async ({
  page,
}) => {
  await openTestWallet(page, "first-visit");
  const target = page.getByLabel("Additional cash target");
  const submit = page.getByRole("button", { name: "Compare plans" });
  const checkEmpty = async () => {
    await expect(submit).toBeDisabled();
    await expect(
      page.getByRole("button", { name: /^No balance in/ }),
    ).toHaveCount(3);
    await page
      .getByRole("form", { name: "Cash request" })
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect(
      await page.evaluate(() =>
        Object.keys(sessionStorage).some((key) =>
          key.startsWith("foliocash.limits."),
        ),
      ),
    ).toBe(false);
    expect(await metric(page, "quotes")).toBeNull();
  };
  await target.fill("700.125");
  await page.getByText("Complete only", { exact: true }).click();
  await expect(submit).toHaveAccessibleDescription(
    /choose Claim starter assets/,
  );
  await checkEmpty();
  await checkLayout(page);
  await checkAccessibility(page);
  await capture(page, "empty-wallet");
  await page.getByRole("button", { name: "Claim starter assets" }).click();
  await expect(page.getByText("submitted", { exact: true })).toBeVisible();
  await expect(submit).toHaveAccessibleDescription(
    /Waiting for starter assets/,
  );
  await checkEmpty();
  await expect(page.getByText(/^Received ·/)).toHaveCount(0);
  await expect(page.getByText("finalized", { exact: true })).toBeVisible();
  await expect(page.getByText(/^Received ·/)).toBeVisible();
  await expect(submit).toBeEnabled();
  await expect(target).toHaveValue("700.125");
  await expect(page.getByLabel("Max surplus")).toHaveValue("7.00125");
  await expect(
    page.getByRole("radio", { name: "Complete only" }),
  ).toBeChecked();
  for (const token of ["Test A", "Test B", "Test C"]) {
    await expect(page.getByLabel("Max sale · " + token)).toHaveValue("500");
    await expect(page.getByLabel("Min Test USD per " + token)).toHaveValue(
      "0.95",
    );
  }
  await expect(
    page.getByRole("region", { name: "Mandate progress" }),
  ).toHaveCount(0);
  await compare(page);
  await expect(
    page.getByRole("button", { name: "Review mandate" }),
  ).toBeEnabled();
  expect(await metric(page, "prompt")).toBeNull();
  expect(await metric(page, "claims")).toBe("1");
  await page.evaluate(() =>
    sessionStorage.setItem("scenario", "claimed-empty"),
  );
  await page.reload();
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveAccessibleDescription(
    /You’ve claimed starter assets/,
  );
  await expect(
    page.getByRole("button", { name: "Claim starter assets" }),
  ).toHaveCount(0);
  await page.evaluate(() => sessionStorage.setItem("scenario", "exhausted"));
  await page.reload();
  await expect(page.getByText("Exhausted", { exact: true })).toBeVisible();
  await expect(submit).toHaveAccessibleDescription(
    /Starter claims are unavailable/,
  );
  await expect(submit).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Claim starter assets" }),
  ).toHaveCount(0);
});
test("saved empty-wallet caps are replaced only on request, keeping typed rates and the draft", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ colorScheme: "dark" });
  await openTestWallet(page, "quoted");
  const target = page.getByLabel("Additional cash target");
  const floor = page.getByLabel("Min Test USD per Test A");
  const restore = page.getByRole("button", {
    name: "Use wallet balances as caps",
  });
  await target.fill("42");
  await floor.fill("99/100");
  await page.evaluate(() => {
    const key = Object.keys(sessionStorage).find((name) =>
      name.startsWith("foliocash.limits."),
    )!;
    const limits = JSON.parse(sessionStorage.getItem(key)!);
    for (const item of limits) {
      item.cap = "0";
      item.protected = true;
    }
    sessionStorage.setItem(key, JSON.stringify(limits));
  });
  await page.reload();
  await expect(restore).toBeVisible();
  await checkLayout(page);
  await checkAccessibility(page);
  await capture(page, "saved-zero");
  await expect(
    page.getByRole("button", { name: /^Protected Test/ }),
  ).toHaveCount(3);
  await expect(
    page.getByRole("button", { name: "Compare plans" }),
  ).toBeDisabled();
  await restore.click();
  await expect(restore).toHaveCount(0);
  await expect(target).toHaveValue("42");
  await expect(floor).toHaveValue("99/100");
  await expect(page.getByLabel("Max sale · Test A")).toHaveValue("500");
  await page.getByLabel("Max sale · Test A").fill("145.004");
  await page.getByRole("button", { name: "Protect Test C" }).click();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Protected Test C" }),
  ).toBeVisible();
  await expect(page.getByLabel("Max sale · Test A")).toHaveValue("145.004");
  await expect(floor).toHaveValue("99/100");
  await expect(restore).toHaveCount(0);
  expect(await metric(page, "prompt")).toBeNull();
});
test("discovery order alone cannot identify the most recent mandate", async ({
  page,
}) => {
  await openTestWallet(page, "unordered");
  const all = page.getByRole("link", { name: "View all mandates" });
  await expect(all).toHaveAttribute("href", "/portfolio");
  await expect(
    page.getByRole("region", { name: "Mandate progress" }),
  ).toHaveCount(0);
  await all.click();
  await expect(page.locator(".record-link")).toHaveCount(2);
});
test("a service snapshot alone gives no confirmed funding or browser closure guidance", async ({
  page,
}) => {
  await openTestWallet(page, "service-only");
  await page.getByRole("link", { name: /View mandate/ }).click();
  await expect(page.getByText(/Service snapshot/)).toBeVisible();
  await expect(
    page.getByText(/Funding confirmed|You can close your browser/),
  ).toHaveCount(0);
});
test("a fresh tab matches the signed request to its sale proceeds and external recipient", async ({
  page,
  context,
}) => {
  await openTestWallet(page, "quoted");
  const target = page.getByLabel("Additional cash target");
  await target.fill("4");
  await externalRecipient(page);
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await page
    .getByRole("checkbox", { name: /confirm this exact recipient/ })
    .check();
  const request = JSON.parse((await metric(page, "foliocash.review"))!).params;
  await page.getByRole("button", { name: "Approve and fund" }).click();
  await expect(page.getByText("submitted", { exact: true })).toBeVisible();
  await expect(page.getByText(/You can close your browser/)).toHaveCount(0);
  expect(await metric(page, "prompt")).toBe("1");
  expect(await metric(page, "sends")).toBe("1");
  const address = new URL(page.url()).pathname;
  await page.close();

  // Simulate a later portfolio read. Only the owner's IndexedDB journal
  // survives the old tab. Discovery returns an older mandate first.
  const back = await context.newPage();
  await back.addInitScript((params) => {
    sessionStorage.setItem("settledParams", JSON.stringify(params));
  }, request);
  await openTestWallet(back, "settled");
  const summary = back.getByRole("region", { name: "Mandate progress" });
  await expect(summary).toContainText("4.000001 of 4 Test USD raised");
  await expect(summary).toContainText("completed");
  await expect(summary).toContainText("Includes 0.000001 Test USD surplus");
  await expect(summary.getByTitle(recipient)).toBeVisible();
  const progress = summary.getByRole("link", { name: /View mandate/ });
  await expect(progress).toHaveAttribute("href", address);
  await checkLayout(back);
  await checkAccessibility(back);
  await capture(back, "return");
  await back.setViewportSize({ width: 320, height: 720 });
  await back.emulateMedia({ colorScheme: "dark" });
  await checkLayout(back);
  await checkAccessibility(back);
  await capture(back, "return");
  await progress.click();
  await expect(back.locator("h1")).toHaveText(
    "4 Test USD is in the recipient’s wallet",
  );
  await expect(back.locator(".request-sales tfoot")).toContainText("4.000001");
  await expect(back.locator(".request-terms")).toContainText("0.000001 taken");
  await back.getByRole("button", { name: "Technical details" }).click();
  await expect(
    back.getByText(recipient, { exact: true }).first(),
  ).toBeVisible();
  await back.goto("/portfolio");
  const completed = back
    .locator(".record-link")
    .filter({ hasText: "completed" });
  await expect(completed).toHaveAttribute("href", address);
  await expect(completed).toContainText(
    "4.000001 Test USD paid to 3ZKue…miDFw",
  );
  await expect(completed).not.toContainText("your wallet");
  await expect(completed).toContainText("View receipts and vaults");
  await checkLayout(back);
  await checkAccessibility(back);
  expect(await metric(back, "prompt")).toBeNull();
  expect(await metric(back, "sends")).toBeNull();
});
test("the completed row explains direct payment and opens receipts without a new wallet request", async ({
  page,
}) => {
  await openTestWallet(page, "paid-owner", "/portfolio");
  const completed = page.getByRole("link", {
    name: /View receipts and vaults/,
  });
  // This wallet's current balance is lower than the historical proceeds.
  await expect(page.getByText(/Wallet cash · 42/)).toBeVisible();
  await expect(completed).toContainText("750 Test USD paid to your wallet");
  await expect(completed).toContainText("completed");
  await expect(completed).not.toContainText("expired");
  await expect(completed).toContainText("No claim needed");
  await expect(completed).not.toContainText("0 remaining");
  await checkLayout(page);
  await checkAccessibility(page);
  await capture(page, "paid-owner");
  await page.setViewportSize({ width: 320, height: 740 });
  await page.emulateMedia({ colorScheme: "dark" });
  await checkLayout(page);
  await checkAccessibility(page);
  await capture(page, "paid-owner");
  await completed.click();
  await expect(
    page.getByRole("heading", { name: "Take back your unsold tokens" }),
  ).toBeVisible();
  await expect(page.locator("h1")).toHaveText("750 Test USD is in your wallet");
  await expect(
    page.getByRole("button", { name: "Cancel request" }),
  ).toHaveCount(0);
  await expect(page.getByText(/One wallet signature each/)).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Sold by token" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Technical details" }).click();
  const previous = page.getByText("Waiting for new qualifying prices.");
  const last = page.getByText("Last planner message", { exact: true });
  await expect(last).toBeVisible();
  await expect(previous).toBeHidden();
  await last.click();
  await expect(previous).toBeVisible();
  await last.click();
  await expect(
    page.getByRole("button", {
      name: "Close vault for Test A",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: "Return 250.000001 Test B",
      exact: true,
    }),
  ).toBeVisible();
  await capture(page, "paid-detail");
  await expect(
    page.getByText(/Verify the receipt to see the sale breakdown/),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Verify receipt", exact: true }),
  ).toBeVisible();
  await checkLayout(page);
  await checkAccessibility(page);
  expect(await metric(page, "prompt")).toBeNull();
  expect(await metric(page, "sends")).toBeNull();
});
test("confirmed mandate totals distinguish a fill from donations, spending and wallet cash", async ({
  page,
}) => {
  await openTestWallet(page, "receipt");
  const summary = page.getByRole("region", { name: "Mandate progress" });
  await expect(summary).toContainText("99.5 of 750 Test USD raised");
  await expect(summary).toContainText("active");
  await expect(summary).not.toContainText("completed");
  await page.goto("/portfolio");
  await expect(page.getByText(/Wallet cash · 42/)).toBeVisible();
  await expect(page.locator(".record-link")).toContainText(
    "650.5 Test USD left to raise",
  );
  await expect(page.locator(".record-link")).not.toContainText(
    "No claim needed",
  );
  await page.locator(".record-link").click();
  await expect(page.locator("h1")).toHaveText(
    "99.50 of 750 Test USD received so far",
  );
  await expect(page.locator(".outcome p")).toContainText(
    "Still watching for the remaining 650.50.",
  );
  await expect(page.locator(".request-sales tfoot")).toContainText("99.500000");
  await expect(page.getByText("400.000001", { exact: true })).toBeVisible();
  await expect(page.getByText("100.000000", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Verify receipt", exact: true }),
  ).toBeVisible();
  await checkLayout(page);
  await capture(page, "receipt");
  await checkAccessibility(page);
  await page
    .getByRole("button", { name: "Verify receipt", exact: true })
    .click();
  await expect(
    page.getByText(
      /Unable to confirm the listed receipt|couldn’t verify this transaction/,
    ),
  ).toBeVisible();
  await expect(
    page.getByText("Receipt checked against devnet history"),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Technical details" }).click();
  await page
    .getByRole("button", { name: "Check sales directly on devnet" })
    .click();
  await expect(page.getByText(/Couldn’t verify every sale/)).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Verified devnet sales" }),
  ).toHaveCount(0);
  expect(await metric(page, "prompt")).toBeNull();
  expect(await metric(page, "sends")).toBeNull();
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
        page.getByText(
          scenario === "offline"
            ? /You can still cancel directly on devnet/
            : /Check cash receipts and recover funds directly/,
        ),
      ).toBeVisible();
      await checkLayout(page);
      await capture(page, "recovery-" + scenario);
      const cancel = scenario === "offline";
      await page
        .getByRole("button", {
          name: cancel ? "Cancel request" : "Recover 400.000001 Test A",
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
    page.getByRole("button", { name: "Cancel request" }),
  ).toBeEnabled();
  expect(await metric(page, "sends")).toBeNull();
  expect(await metric(page, "prompt")).toBeNull();
});

test("cash surplus and vault deposits change independently and agree with review", async ({
  page,
}) => {
  await openTestWallet(page, "waiting");
  const target = page.getByLabel("Additional cash target");
  const extra = page.getByLabel("Max surplus");
  const summary = page.locator(".deposit-summary");
  const maxSale = (token: string) =>
    page.getByLabel("Max sale · Test " + token);
  await target.fill("100");
  await page.getByText("Complete only", { exact: true }).click();
  await page.getByLabel("Time limit").selectOption("900");
  await expect(extra).toHaveValue("1");
  await expect(extra).toHaveAccessibleDescription(
    /extra Test USD above your target/,
  );
  await extra.fill("40");
  await expect(page.getByText("140 Test USD", { exact: true })).toBeVisible();
  await expect(summary).toHaveText(
    "On approval, you deposit 500 Test A, 500 Test B, and 500 Test C into vaults.",
  );
  await maxSale("A").fill("500.000001");
  await expect(summary).toHaveCount(0);
  for (const token of ["A", "B", "C"]) await maxSale(token).fill("40");
  await expect(extra).toHaveValue("40");
  await page.getByRole("button", { name: "Reset to 1%" }).click();
  await expect(extra).toHaveValue("1");
  await expect(page.getByText("101 Test USD", { exact: true })).toBeVisible();
  const deposits = "40 Test A, 40 Test B, and 40 Test C";
  await expect(summary).toContainText(deposits);
  await page.getByRole("button", { name: "Protect Test C" }).click();
  await expect(summary).toHaveText(
    "On approval, you deposit 40 Test A and 40 Test B into vaults.",
  );
  await page.getByRole("button", { name: "Protected Test C" }).click();
  await expect(summary).toContainText(deposits);
  await page.setViewportSize({ width: 320, height: 760 });
  await checkLayout(page);
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await expect(page.getByText(deposits, { exact: true })).toBeVisible();
  await expect(page.getByText("101 Test USD", { exact: true })).toBeVisible();
  await checkLayout(page);
  expect(await metric(page, "prompt")).toBeNull();
});

test("a long suggested fraction stays exact through preview, editing and review", async ({
  page,
}) => {
  await openTestWallet(page, "waiting");
  const rate = page.getByLabel("Min Test USD per Test A");
  const exact = "10000000000000000001/10000000000000000002";
  const preview = page.getByText("≈0.999999", { exact: true });
  await rate.fill(exact);
  await rate.blur();
  await expect(preview).toBeVisible();
  await expect(rate).toHaveAccessibleDescription("≈0.999999");
  await expect(rate).toHaveValue(exact);
  await expect(
    page.getByText("Exact rate " + exact, { exact: true }),
  ).toBeVisible();
  await checkLayout(page);
  await page.setViewportSize({ width: 320, height: 760 });
  await page.emulateMedia({ colorScheme: "dark" });
  await checkLayout(page);
  await checkAccessibility(page);
  await rate.click();
  await expect(preview).toBeHidden();
  await expect(rate).toHaveValue(exact);
  const suggest = page.getByRole("button", {
    name: "Use 95% benchmark for Test A",
  });
  await rate.press("Tab");
  await expect(suggest).toBeFocused();
  await expect(preview).toBeVisible();
  await suggest.press("Shift+Tab");
  await expect(rate).toBeFocused();
  await expect(preview).toBeHidden();
  await expect(rate).toHaveValue(exact);
  await rate.fill("10000000000000000001/");
  await rate.blur();
  await expect(preview).toHaveCount(0);
  await expect(page.locator(".exact-floor")).toHaveCount(0);
  await rate.fill(exact);
  await compare(page);
  await page.getByRole("button", { name: "Review mandate" }).click();
  await expect(page.getByText(exact, { exact: true })).toBeVisible();
  await checkLayout(page);
  await page.getByRole("link", { name: "Edit request" }).click();
  await expect(rate).toHaveValue(exact);
  await suggest.click();
  await expect(rate).toHaveValue("0.95");
  await expect(preview).toHaveCount(0);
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
