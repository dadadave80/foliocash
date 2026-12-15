/** Test-only Chromium journey. No live identity provider, wallet, references
 * or external RPC. Run in the same isolated environment as test:validator. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { chromium, type Page, type BrowserContext } from "@playwright/test";
import { ComputeBudgetProgram } from "@solana/web3.js";
import {
  DEVNET_GENESIS_HASH,
  PortfolioSchema,
  SOURCE_INDICES,
  type PolicyMode,
} from "@foliocash/contracts";
import {
  decodeTransaction,
  deriveAta,
  validateTokenAccount,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { walletBundle } from "../apps/web/tests/browser/build";
import { readPosition } from "../apps/web/lib/owner/chain";
import { signatureURL, units } from "../apps/web/lib/format";
import { amount6 } from "../apps/web/lib/requestFormat";
import {
  origin,
  withServiceLab,
  waitFor,
  type ServiceLab,
} from "./service-lab";
import type { LocalValidator } from "./program-tests/loopback";
import { browserEvidence } from "./evidence/local";

const reads = new Set([
  "getGenesisHash",
  "getAccountInfo",
  "getMultipleAccounts",
  "getProgramAccounts",
  "getLatestBlockhash",
  "getSignatureStatuses",
  "getSignaturesForAddress",
  "getTransaction",
  "getBlockHeight",
  "getFeeForMessage",
  "getMinimumBalanceForRentExemption",
  "simulateTransaction",
  "isBlockhashValid",
  "getSlot",
  "getBalance",
]);

function automation(
  h: LocalValidator,
  lab: ServiceLab,
  source: string,
  html: string,
) {
  const { owner, ownerId, registry } = h;
  const signed: string[] = [],
    delivered: string[] = [],
    sizes: number[] = [];
  let context: BrowserContext | undefined;

  async function close() {
    if (!context) return;
    const browser = context.browser();
    const connected = browser?.isConnected();
    await context.close();
    assert(browser && connected && !browser.isConnected());
    assert.equal(context.pages().length, 0);
    context = undefined;
  }
  async function open(path: string) {
    assert(!context);
    const ctx = await chromium.launchPersistentContext(join(h.tmp, "profile"), {
      env: {
        HOME: h.tmp,
        TMPDIR: process.env.TMPDIR ?? h.tmp,
        PATH: process.env.PATH ?? "/usr/bin:/bin",
      },
      offline: true,
      headless: true,
      serviceWorkers: "block",
      viewport: { width: 1350, height: 940 },
    });
    context = ctx;
    ctx.setDefaultTimeout(18000);
    await ctx.addInitScript(
      (v) => {
        Object.defineProperty(window, "validatorTest", { value: v });
      },
      { owner: ownerId, genesis: h.genesis },
    );
    await ctx.exposeFunction("validatorRpc", async (body: string) => {
      const { method, params } = JSON.parse(body);
      if (method === "sendTransaction") {
        const signature = await verifySignedTransaction(
          Buffer.from(params[0], "base64"),
        );
        delivered.push(signature);
        assert.deepEqual(delivered, signed);
      } else assert(reads.has(method));
      // Never honor a URL or RPC credentials from the page.
      const response = await fetch(h.url, {
        method: "POST",
        body,
        headers: { "content-type": "application/json" },
        redirect: "error",
      });
      return response.text();
    });
    await ctx.exposeFunction("validatorSign", async (data: number[]) => {
      const tx = decodeTransaction(Uint8Array.from(data));
      const keys = tx.message.staticAccountKeys;
      assert.equal(tx.message.version, 0);
      assert.equal(tx.signatures.length, 1);
      assert.equal(keys[0].toBase58(), ownerId);
      const programs = tx.message.compiledInstructions.map((ix) =>
        keys[ix.programIdIndex].toBase58(),
      );
      assert.deepEqual(
        programs.filter((p) => p !== ComputeBudgetProgram.programId.toBase58()),
        [registry.programAddress],
      );
      tx.sign([owner]);
      const raw = tx.serialize();
      signed.push(await verifySignedTransaction(raw));
      sizes.push(raw.length);
      return Array.from(raw);
    });
    await ctx.route("**/*", async (route) => {
      const request = route.request(),
        url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/owner.js")
        return route.fulfill({ contentType: "text/javascript", body: source });
      if (request.isNavigationRequest())
        return route.fulfill({ contentType: "text/html", body: html });
      if (!url.pathname.startsWith("/api/")) return route.abort();
      const response = await lab.web(
        new Request(url, {
          method: request.method(),
          headers: await request.allHeaders(),
          body: request.postData() ?? undefined,
        }),
      );
      await route.fulfill({
        status: response.status,
        body: await response.text(),
        contentType: "application/json",
      });
    });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(origin + path);
    await page
      .getByRole("note")
      .filter({ hasText: "Isolated browser test" })
      .waitFor();
    await page
      .getByRole("banner")
      .getByRole("button", { name: "Sign in", exact: true })
      .click();
    return page;
  }
  return { open, close, signed, delivered, sizes };
}

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const assets = ["Test A", "Test B", "Test C"] as const;
async function request(page: Page, h: LocalValidator, patient: boolean) {
  await page.getByLabel("Additional cash target").fill(patient ? "750" : "700");
  if (!patient) await page.getByText("Complete only", { exact: true }).click();
  assert(
    await page
      .locator(
        patient ? 'input[value="patient"]' : 'input[value="complete_only"]',
      )
      .isChecked(),
  );
  for (const [i, label] of assets.entries()) {
    if (patient && i > 0) await button(page, "Protect " + label).click();
    else {
      await page
        .getByLabel("Max sale · " + label)
        .fill(patient ? "100" : "300");
      await page.getByLabel("Min Test USD per " + label).fill("9/10");
    }
  }
  if (patient) {
    await page
      .getByLabel("Cash recipient", { exact: true })
      .selectOption("other");
    await page.getByLabel("Recipient wallet address").fill(h.recipient);
  }
  await button(page, "Compare plans").click();
  await button(page, "Review mandate").click();
  await page.getByRole("heading", { name: "Fund this mandate" }).waitFor();
  const approval = button(page, "Approve and fund");
  if (patient) {
    assert(await approval.isDisabled());
    assert.equal(
      await page.locator(".recipient-confirm code").textContent(),
      h.recipient,
    );
    await page
      .getByRole("checkbox", { name: /confirm this exact recipient/ })
      .check();
  }
  await approval.click();
  await page.waitForURL(/\/mandates\/[A-Za-z0-9]{32,44}$/, {
    waitUntil: "commit",
  });
  return new URL(page.url()).pathname.split("/").pop()!;
}
async function balance(
  h: LocalValidator,
  authority: string,
  mint: string,
  minimum?: string,
) {
  const address = deriveAta(authority, mint);
  const account = await h.rpc.getAccount(address, {
    commitment: "finalized",
    minContextSlot: minimum,
  });
  return account
    ? BigInt(validateTokenAccount(account, { address, authority, mint }).amount)
    : 0n;
}
async function finalized(h: LocalValidator, signature: string) {
  const end = Date.now() + 25000;
  do {
    const status = await h.rpc.getSignatureStatus(signature);
    if (status?.confirmationStatus === "finalized") {
      assert.equal(status.err, null);
      return status.slot;
    }
    await Bun.sleep(400);
  } while (Date.now() < end);
  throw Error("Owner signature has not finalized");
}

// Keep the browser and all API clients disconnected. The real scheduler has to
// discover the stale prices, back off and eventually notice fresh data unaided.
async function staleWindow(
  h: LocalValidator,
  lab: ServiceLab,
  mandate: string,
  fundingSignature: string,
) {
  const { db, markets } = lab;
  const start = performance.now();
  const startedAt = Date.now();
  const prices = markets.data.references;
  const staleReads: number[] = [];
  lab.stale = true;
  markets.data.references = async () => {
    const refs = await prices();
    const now = Date.now();
    assert(refs.every((ref) => now - ref.providerUpdatedAt * 1000 > 120000));
    staleReads.push(now);
    return refs;
  };
  // Navigation only attests submission. Observe setup on the ledger before
  // comparing its state across the outage, with stale prices already in place.
  const setupSlot = await finalized(h, fundingSignature);
  const firstSlot = await h.slot();
  assert(firstSlot >= BigInt(setupSlot));
  const before = await h.state(mandate);
  assert.equal(before.accounting.lifecycle, "active");
  assert.equal(before.accounting.raised, "0");
  const beats = new Set<number>();
  let pausedAt: number | undefined;
  let maxHeartbeatAgeMs = 0;
  let reported = 0;
  while (performance.now() - start < 605000) {
    await Bun.sleep(5000);
    const now = Date.now();
    const health = markets.health.read(now);
    const age = now - health.heartbeatAt;
    assert(age >= 0 && age <= 45000);
    maxHeartbeatAgeMs = Math.max(maxHeartbeatAgeMs, age);
    beats.add(health.heartbeatAt);
    if (staleReads.length) {
      assert(!health.ready);
      pausedAt ??= now;
    }
    assert.equal(db.usage("attempt").signedOrReserved, 0n);
    assert.equal(db.usage("attempt").count, 0n);
    const minute = Math.floor((performance.now() - start) / 60000);
    if (minute > reported) {
      reported = minute;
      console.log(
        "LOCAL closed minutes",
        minute,
        "stale reads",
        staleReads.length,
        "heartbeats observed",
        beats.size,
        "no signing positions used",
      );
    }
  }
  assert(pausedAt && staleReads.length >= 3 && beats.size >= 40);
  const lastSlot = await h.slot();
  assert(lastSlot > firstSlot);
  assert.deepEqual(await h.state(mandate), before);
  assert.equal(db.usage("attempt").count, 0n);
  const restoredAt = Date.now();
  markets.data.references = prices;
  lab.stale = false;
  console.log(
    "LOCAL references restored, awaiting scheduled discovery with no client requests",
  );
  return {
    startedAt,
    pausedAt,
    restoredAt,
    staleReads,
    observedHeartbeats: beats.size,
    maxHeartbeatAgeMs,
    firstSlot: String(firstSlot),
    lastSlot: String(lastSlot),
    signedOrReserved: "0",
    raised: before.accounting.raised,
  };
}

async function scenario(
  mode: PolicyMode,
  source: string,
  html: string,
  soak = false,
  captures?: string,
) {
  const walletDemo = !!captures;
  return withServiceLab(async (h, lab) => {
    const patient = mode === "patient";
    const { db, config, budget, api } = lab;
    const { rpc, registry, ownerId } = h;
    assert(h.genesis && h.genesis !== DEVNET_GENESIS_HASH);
    assert.match(h.url, /^http:\/\/127\.0\.0\.1:[0-9]{4,5}$/);
    await rpc.assertDevnet();
    await lab.loop.runOnce();
    assert(lab.markets.health.read().ready);
    lab.loop.start();
    const ui = automation(h, lab, source, html);
    try {
      const draft = await ui.open("/planner");
      await button(draft, "Claim starter assets").click();
      await button(draft, "Protect Test A").waitFor({ timeout: 70000 });
      const before = PortfolioSchema.parse(await api("portfolio"));
      assert.deepEqual(before.balances, budget.sourceAmounts);
      assert(before.grant);
      const claim = before.grant.idempotencyKey;
      await waitFor(
        () => db.get(claim).progress.stage === "finalized",
        65000,
        "grant",
      );
      const grant = db.get(claim).progress;
      assert(grant.stage === "finalized");
      assert.equal(ui.signed.length, 0);
      const recipient = patient ? h.recipient : ownerId;
      const opening = await balance(h, recipient, registry.settlementMint);
      const mandate = await request(draft, h, patient);
      assert.deepEqual(ui.sizes, [patient ? 933 : 901]);
      assert.deepEqual(ui.delivered, ui.signed);
      if (walletDemo) {
        await draft
          .getByText(/You can close this tab/)
          .waitFor({ timeout: 45000 });
        await draft.screenshot({
          path: join(captures!, mode + "-confirmed.png"),
          fullPage: true,
        });
      }
      await ui.close();
      const closedAt = Date.now();
      assert.equal(db.attempts(mandate).length, 0);
      console.log(
        "LOCAL",
        mode,
        "Chromium closed before the first attempt. Setup bytes",
        ui.sizes[0],
      );
      const outage = soak
        ? await staleWindow(h, lab, mandate, ui.signed[0])
        : undefined;
      if (!soak) await finalized(h, ui.signed[0]);
      await waitFor(
        () => db.attempts(mandate)[0]?.progress.stage === "finalized",
        soak ? 420000 : 120000,
        "unattended fill",
      );
      assert.equal(db.attempts(mandate).length, 1);
      const { receipt, progress } = db.attempts(mandate)[0];
      assert(receipt && progress.stage === "finalized");
      assert(progress.createdAt > closedAt);
      if (outage) {
        assert(progress.createdAt >= outage.restoredAt);
        assert(BigInt(receipt.slot) > BigInt(outage.lastSlot));
      }
      assert.equal(receipt.signature, progress.signature);
      assert.equal(receipt.slot, progress.slot);
      assert.equal(receipt.mandate, mandate);
      assert.equal(receipt.kind, patient ? "partial" : "complete");
      assert.equal(receipt.legs.length, patient ? 1 : 3);
      assert.equal(receipt.raisedAfter, patient ? "99748010" : "700000000");
      const payout = await balance(
        h,
        recipient,
        registry.settlementMint,
        progress.slot,
      );
      assert.equal(String(payout - opening), receipt.raisedAfter);
      const after = PortfolioSchema.parse(await api("portfolio"));
      if (patient) {
        assert.equal(after.settlement, before.settlement);
        assert.deepEqual(after.balances.slice(1), before.balances.slice(1));
      } else assert.equal(BigInt(after.settlement), payout);
      assert.equal(ui.signed.length, 1);
      console.log(
        "LOCAL",
        mode,
        "verified finalized credit while Chromium was closed",
        receipt.raisedAfter,
      );
      const restartAt = Date.now();
      const status = await ui.open("/planner");
      const summary = status.getByRole("region", { name: "Mandate progress" });
      await summary
        .getByText(
          patient
            ? "99.74801 of 750 Test USD raised"
            : "700 of 700 Test USD raised",
          { exact: true },
        )
        .waitFor();
      const details = summary.getByRole("link", { name: /View mandate/ });
      assert.equal(await details.getAttribute("href"), "/mandates/" + mandate);
      if (captures)
        await status.screenshot({
          path: join(captures, mode + "-return.png"),
          fullPage: true,
        });
      await details.click();
      await status.waitForURL("**/mandates/" + mandate);
      const activity = status
        .locator(".request-timeline li")
        .filter({ hasText: "You approved and funded the request" });
      await activity.locator('a[title="' + ui.signed[0] + '"]').waitFor();
      assert.equal(
        await activity
          .locator('a[title="' + ui.signed[0] + '"]')
          .getAttribute("href"),
        signatureURL(ui.signed[0]),
      );
      const credit = patient ? "99.748010" : "700.000000";
      const checkSale = async () => {
        const link = status.locator(
          '.request-timeline a[title="' + receipt.signature + '"]',
        );
        await link.waitFor();
        assert.equal(await link.count(), 1);
        assert.equal(
          await link.getAttribute("href"),
          signatureURL(receipt.signature),
        );
        assert.equal(
          await status.locator(".request-sales tfoot td").nth(1).textContent(),
          credit,
        );
        const sourceCredits = await status
          .locator(".request-sales tbody td:nth-child(3)")
          .allTextContents();
        assert.deepEqual(
          sourceCredits,
          SOURCE_INDICES.map((i) => {
            const leg = receipt.legs.find((l) => l.sourceIndex === i);
            return leg ? amount6(leg.credit) : "–";
          }),
        );
      };
      await checkSale();
      await button(status, "Verify receipt").click();
      await status
        .getByText("Receipt checked against devnet history")
        .waitFor();
      if (captures)
        await status.screenshot({
          path: join(captures, mode + "-receipt.png"),
          fullPage: true,
        });
      if (walletDemo) {
        await button(status, "Technical details").click();
        await button(status, "Check sales directly on devnet").click();
        await status.getByText("Finalized sales verified on devnet").waitFor();
        await checkSale();
        await button(status, "Show planner history").click();
        await button(status, "Verify receipt").waitFor();
        await checkSale();
      }
      await lab.stop();
      lab.stale = true;
      if (walletDemo) {
        await status.goto(origin + "/planner");
        await summary.getByText("Read directly from devnet").waitFor();
        const walletBalances = status
          .getByLabel("Verified wallet balances")
          .locator("dd");
        await walletBalances.last().waitFor();
        assert.deepEqual(
          await walletBalances.allTextContents(),
          [...after.balances, after.settlement].map((amount) => units(amount)),
        );
        assert(await button(status, "Compare plans").isDisabled());
        assert.equal(
          await details.getAttribute("href"),
          "/mandates/" + mandate,
        );
        await summary
          .getByText(
            patient
              ? "99.74801 of 750 Test USD raised"
              : "700 of 700 Test USD raised",
            { exact: true },
          )
          .waitFor();
        await details.click();
        await status.waitForURL("**/mandates/" + mandate);
      } else await status.reload();
      {
        await status
          .getByText(/Verify the receipt to see the sale breakdown/)
          .waitFor();
        await button(status, "Verify receipt").click();
        await status.getByText("Finalized sales verified on devnet").waitFor();
        await checkSale();
        assert.equal(ui.signed.length, 1);
        if (captures)
          await status.screenshot({
            path: join(captures, mode + "-direct.png"),
            fullPage: true,
          });
        console.log(
          "LOCAL",
          mode,
          "receipt independently verified after worker shutdown",
        );
      }
      if (patient) {
        await button(status, "Stop here and take back the rest").click();
        await button(status, "Confirm cancellation").click();
      }
      for (const i of SOURCE_INDICES) {
        if (patient && i > 0) continue;
        const amount = await balance(
          h,
          mandate,
          registry.sources[i].mint,
          receipt.slot,
        );
        // Cancellation returns to the existing cancelled request page.
        const recovery = patient
          ? amount === 0n
            ? "Close empty vault for " + assets[i]
            : "Recover " + units(String(amount)) + " " + assets[i]
          : amount === 0n
            ? "Close vault for " + assets[i]
            : "Return " + amount6(String(amount)) + " " + assets[i];
        await button(status, recovery).click();
        await button(
          status,
          patient
            ? "Recover and close vault"
            : "Return to wallet and close vault",
        ).click();
        await status.getByRole("dialog").waitFor({ state: "hidden" });
      }
      const count = patient ? 3 : 4;
      await waitFor(() => ui.delivered.length >= count, 20000, "vault closure");
      assert.equal(ui.signed.length, count);
      assert.deepEqual(ui.signed, ui.delivered);
      assert.equal(new Set(ui.delivered).size, count);
      const slots = await Promise.all(
        ui.signed.map((sig) => finalized(h, sig)),
      );
      const recovered = await readPosition(
        rpc,
        config,
        ownerId,
        mandate,
        slots.at(-1),
      );
      assert.deepEqual(recovered.vaults, [null, null, null]);
      const m = recovered.mandate;
      assert.equal(m.owner, ownerId);
      assert.equal(m.planner, h.plannerId);
      assert.equal(m.recipient, recipient);
      assert.equal(
        m.recipientAta,
        deriveAta(recipient, registry.settlementMint),
      );
      assert.equal(m.terms.mode, mode);
      assert.equal(m.terms.target, patient ? "750000000" : "700000000");
      assert.equal(m.terms.surplus, patient ? "7500000" : "7000000");
      assert.deepEqual(
        m.terms.caps,
        patient
          ? ["100000000", "0", "0"]
          : ["300000000", "300000000", "300000000"],
      );
      assert.deepEqual(
        m.terms.floors,
        m.terms.caps.map((c) =>
          c === "0" ? { num: "0", den: "1" } : { num: "9", den: "10" },
        ),
      );
      assert.equal(m.accounting.sequence, "1");
      assert.equal(
        recovered.mandate.accounting.lifecycle,
        patient ? "cancelled" : "completed",
      );
      assert.equal(recovered.mandate.accounting.raised, receipt.raisedAfter);
      const remaining: string[] = [];
      for (const i of SOURCE_INDICES) {
        const spent: bigint = BigInt(
          receipt.legs.find((l) => l.sourceIndex === i)?.debit ?? "0",
        );
        const held = await balance(
          h,
          ownerId,
          registry.sources[i].mint,
          slots.at(-1),
        );
        assert.equal(held + spent, BigInt(before.balances[i]));
        assert.equal(m.accounting.spent[i], String(spent));
        remaining.push(String(held));
      }
      assert.equal(db.usage("grant").count, 1n);
      assert.equal(db.usage("attempt").count, 1n);
      assert.equal(db.pending().length, 0);
      console.log(
        "LOCAL",
        mode,
        "receipt verified, worker stopped, all vaults recovered. Finalized owner transaction sizes:",
        ui.sizes.join(","),
      );
      return {
        mode,
        genesis: h.genesis,
        programHash: h.programHash,
        cpmmHash: h.cpmmHash,
        starter: {
          signature: grant.signature,
          slot: grant.slot,
          stage: grant.stage,
        },
        holdingsBefore: before.balances,
        holdingsAfter: remaining,
        ownerCashBefore: before.settlement,
        ownerCashAfter: after.settlement,
        settlementBefore: String(opening),
        settlementAfter: String(payout),
        closedAt,
        ...(outage ? { outage } : {}),
        attemptCreatedAt: progress.createdAt,
        finalizedBy: progress.updatedAt,
        restartAt,
        receipt,
        mandate: m,
        recoveredVaults: recovered.vaults,
        ownerTransactions: ui.signed.map((signature, i) => ({
          signature,
          slot: slots[i],
          bytes: ui.sizes[i],
          stage: "finalized",
        })),
      };
    } finally {
      await ui.close();
    }
  }, walletDemo);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const soak = args[0] === "--soak";
  const walletDemo = args[0] === "--wallet-demo";
  assert(
    args.length === 0 ||
      (walletDemo && args.length === 1) ||
      (soak &&
        (args.length === 1 || (args.length === 2 && args[1] === "--record"))),
    "Expected no flags, --wallet-demo or --soak [--record]",
  );
  const source = await walletBundle("validator");
  const css = (
    await Promise.all(
      ["globals", "workspace", "request"].map((p) =>
        Bun.file("apps/web/app/" + p + ".css").text(),
      ),
    )
  ).join("\n");
  const font = Buffer.from(
    await Bun.file(
      require.resolve(
        "@fontsource-variable/onest/files/onest-latin-wght-normal.woff2",
      ),
    ).arrayBuffer(),
  ).toString("base64");
  const html =
    '<!doctype html><html lang="en"><head><title>Local validator test</title><style>' +
    '@font-face{font-family:"Onest Variable";font-weight:100 900;src:url("data:font/woff2;base64,' +
    font +
    '") format("woff2")}' +
    css +
    ' #root{display:contents}</style></head><body><div id="root"></div><script type="module" src="/owner.js"></script></body></html>';
  let captures: string | undefined;
  if (walletDemo) {
    await mkdir(".local/verification", { recursive: true, mode: 0o700 });
    captures = await mkdtemp(".local/verification/wallet-rehearsal-");
    console.log("LOCAL disposable validator screenshots", captures);
  }
  const flows = [
    await scenario("patient", source, html, soak, captures),
    await scenario("complete_only", source, html, false, captures),
  ];
  const record = {
    scope:
      "Local Chromium and disposable validators with a test signer, injected authentication and synthetic references",
    checkedAt: new Date().toISOString(),
    flows,
  };
  browserEvidence(record, soak);
  if (args[1] === "--record") {
    await writeFile(
      "artifacts/browser-local.json",
      JSON.stringify(record, null, 2) + "\n",
    );
  }
}
