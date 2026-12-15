# FolioCash recording guide

## Show the product in 30 seconds

Open the [public receipt](https://foliocash.up.railway.app/#receipt). Show the three sales, then open the [planner](https://foliocash.up.railway.app/planner) and save a target of 100. The receipt is a past devnet result. Saving a draft does not start a sale.

> Imagine you need $100 and your savings are split across three tokens. Which do you sell, how much, and at what price? With FolioCash you choose what to protect and set your limits once. In this test, one approval let the planner sell parts of three holdings. The wallet received exactly 100 Test USD 44 seconds later. The owner could take back the unused tokens.

For a technical audience, open [Evidence](https://foliocash.up.railway.app/evidence) and distinguish the onchain limits from the planner's choices. Only new proceeds from the approved sales count.

## Show why a sale limit matters

Use the [second local run](../README.md#inspect-a-completed-run) to explain the difference between a limit and a sale. Open the completed **50 Test USD target**, show **Vault balances and sales**, then choose **View sale receipts**. Leave the owner's identifiers out of any recording.

> I already had 100 Test USD. I needed 50 more. I let FolioCash sell up to 20 of each of three tokens and approved once. It sold all 20 of the first two, but only about 10 of the third. My wallet reached 150. The rest of that third token was still mine to take back.

The receipt shows 10.243717 Test C sold and 9.756283 left. All three swaps paid exactly 50 Test USD together, 43 seconds after funding. Show the separate recovery controls without asking the owner to sign again for the proceeds.

## Full walkthrough

**Recording pending.** This is a script for an authorized devnet demonstration. No public video is available. Use only observed execution, genuine quotes and verified explorer links. Record with a natural, conversational voice, preferably a female narrator. Keep the finished video under three minutes including the closing frame.

## Before recording

- Complete the [live journeys](acceptance.md#collect-live-evidence-after-authorization) first. Keep finalized signatures and a private record of timestamps. If the markets do not support a scene, explain the actual constraint and keep that gate open.
- Use dedicated devnet identities. Hide personal information, provider dashboards, sign-in codes, endpoints, keys and private logs. Show the selected wallet’s public abbreviation and the devnet label. Check the full program, wallet and transaction identities privately before editing.
- Keep [Data provided by CoinGecko](https://www.coingecko.com/en/api) legible. Preserve provider timestamps, pool observations, reasons, status and units. Test USD has no redemption value.
- Use labelled cuts to earlier recorded devnet footage for variable waits. Keep each mandate identifiable across cuts. Give a failed attempt its own slot, error source, fees and before/after evidence. Never use isolated previews as settlement footage.

## Narration and shots

| Time | Screen | Suggested narration after verification |
| --- | --- | --- |
| 0:00–0:22 | Start on the real portfolio. Point to the cash target, existing cash and a positive holding. Protect that holding. | “I need additional cash, and I want to keep this position intact. I’m using test assets on Solana devnet. The cash already in my wallet stays separate. I choose which holdings I’ll make available and how much I’ll sell.” |
| 0:22–0:49 | Compare the same cash goal across feasible choices. Show a binding floor or limited pool, the observation time and the baseline. | “CoinGecko gives me a reference for each holding. The pool quotes show what a sale could actually return after fees. I can compare the same cash target across the choices FolioCash evaluated and see why some holdings contribute less.” |
| 0:49–1:12 | Open separate review. Read the actual cap, rate, surplus, recipient and expiry. For an alternate recipient, show the full address and its separate confirmation. Show wallet approval and finalized creation. | “I’m choosing Patient because I can use some cash now. Here’s the lowest rate I’ll accept and how much extra cash I’ll allow. I approve these terms and deposit the permitted amounts into dedicated vaults. Only this planner can propose sales for this mandate.” |
| 1:12–1:48 | Close the browser. Cut to a **labelled elapsed interval**. Show Patient partial receipt. Switch to a separate Complete success and a separate failed batch after a successful swap. | “While the browser was closed, this sale credited my recipient. Patient keeps that progress. Complete has a stricter rule. Here the full target landed in one transaction. In this other attempt, the swaps fell short. The trading balances rolled back together. The network still charged a fee.” |
| 1:48–2:14 | Return to the original Patient mandate. Show actual debits, net payout, progress and a devnet explorer record. Cancel, then inspect each returned balance. | “Here’s the receipt. I can trace what left the vault and what reached the recipient. I’m cancelling the remaining request. The cash already raised stays recorded, and the unsold inventory returns to my wallet when I recover it.” |
| 2:14–2:39 | Show the independent client using its own planner and a different beneficiary. Inspect status and a recovered source while the service is unavailable. | “A separate client uses the same SDK and program. This mandate pays another beneficiary. Even with the service offline, the owner can cancel and recover using a devnet connection and the owner’s signer.” |
| 2:39–2:55 | Open the verification page. Show exact scope, source revision, public app and repository once available. | “Lean checked properties of the translated Rust accounting core. The program, wallet and exchange integrations have separate tests. You can inspect the terms, the receipts and the evidence behind each claim.” |

Leave up to five seconds for transitions. Time the actual audio and final encode. Review links in a signed-out browser, verify every visible figure against the corresponding receipt and obtain separate permission for publication and submission.
