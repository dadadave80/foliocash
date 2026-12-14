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
  await page.goto("/");
  await expect(page.getByLabel("Cash recipient", { exact: true })).toHaveValue(
    "owner",
  );
  await expect(page.getByLabel("Recipient wallet address")).toHaveCount(0);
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
  await page.goto("/?edit=unrelated");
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
