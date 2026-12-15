import {
  SOURCE_INDICES,
  type AttemptStatus,
  type ExecutionReceipt,
  type Health,
  type MandateView,
  type SourceIndex,
} from "@foliocash/contracts";
import { assets, positiveDifference, three, units } from "./format";
import { phase, type ChainPosition } from "./owner/chain";
import { unresolved, type Entry } from "./owner/journal";
import {
  amount6,
  cash,
  dash,
  duration,
  eventTime,
  requestDate,
  requestDeadline,
} from "./requestFormat";

export type Transaction = {
  label: string;
  time: number | null;
  signature: string;
  slot: string;
  confirmation: "confirmed" | "finalized";
};

export type Sale = Transaction & { receipt: ExecutionReceipt };

export function successful(entry: Entry) {
  return entry.stage === "confirmed" || entry.stage === "finalized";
}

function journalTransaction(entry: Entry, label: string): Transaction {
  return {
    label,
    signature: entry.signature,
    slot: entry.slot ?? dash,
    confirmation: entry.stage === "finalized" ? "finalized" : "confirmed",
    time: entry.createdAt,
  };
}

// A fragment of the history cannot price a token. Keep the account total
// independent and show a breakdown only when the full sequence reconciles.
export function reconcileSales(
  m: MandateView,
  history: AttemptStatus[],
  finalized: ExecutionReceipt[] | null,
) {
  const recorded = new Map<string, AttemptStatus["progress"]>();
  const rows = history.flatMap(({ receipt, progress }) => {
    if (!receipt) return [];
    recorded.set(receipt.signature, progress);
    return [receipt];
  });
  const ordered = (finalized ?? rows).toSorted((a, b) =>
    BigInt(a.sequenceBefore) < BigInt(b.sequenceBefore) ? -1 : 1,
  );
  const spent = three(() => 0n),
    credits = three(() => 0n);
  const signatures = new Set<string>();
  const sales: Sale[] = [];
  let raised = 0n;
  for (const r of ordered) {
    if (
      r.mandate !== m.address ||
      signatures.has(r.signature) ||
      r.sequenceBefore !== String(sales.length) ||
      r.sequenceAfter !== String(sales.length + 1) ||
      r.raisedBefore !== String(raised)
    )
      return null;
    signatures.add(r.signature);
    for (const leg of r.legs) {
      const i = leg.sourceIndex;
      const minimum = m.terms.floors[i];
      if (
        BigInt(leg.credit) * BigInt(minimum.den) <
        BigInt(leg.debit) * BigInt(minimum.num)
      )
        return null;
      spent[i] += BigInt(leg.debit);
      credits[i] += BigInt(leg.credit);
      raised += BigInt(leg.credit);
    }
    if (String(raised) !== r.raisedAfter) return null;
    const progress = recorded.get(r.signature);
    sales.push({
      label: "Sale",
      receipt: r,
      signature: r.signature,
      slot: r.slot,
      time: progress?.createdAt ?? null,
      confirmation:
        finalized || progress?.stage === "finalized"
          ? "finalized"
          : "confirmed",
    });
  }
  const a = m.accounting;
  if (
    String(raised) !== a.raised ||
    String(sales.length) !== a.sequence ||
    spent.some((v, i) => String(v) !== a.spent[i])
  )
    return null;
  return { sales, received: three((i) => String(credits[i])) };
}

function vaultJobs(position: ChainPosition, entries: Entry[]) {
  const jobs = SOURCE_INDICES.flatMap((index) => {
    const value = position.vaults[index];
    const matching = entries.filter(
      (e) => e.action.kind === "recover" && e.action.index === index,
    );
    const returned = matching.find(successful);
    // A protected token normally never had a vault. An actual extra deposit
    // still belongs to the owner and must remain accessible.
    if (
      value === null &&
      !returned &&
      position.mandate.terms.caps[index] === "0"
    )
      return [];
    const amount =
      value === null || value === "unavailable" ? null : amount6(value);
    const hasTokens = amount !== null && value !== "0";
    const name = assets[index].short;
    const done = value === null;
    const status =
      returned?.returned && returned.returned !== "0"
        ? amount6(returned.returned) + " returned to wallet"
        : "Vault closed";
    return [
      {
        index,
        name,
        value,
        amount,
        done,
        hasTokens,
        status,
        pending: matching.some(unresolved),
        action: hasTokens ? "Return " + amount + " " + name : "Close vault",
      },
    ];
  });
  return jobs.toSorted((a, b) =>
    a.hasTokens === b.hasTokens ? 0 : a.hasTokens ? -1 : 1,
  );
}

export type VaultJob = ReturnType<typeof vaultJobs>[number];

export type TimelineRow = {
  marker: "done" | "target" | "todo" | "deadline";
  time?: string;
  text: string;
  signature?: string;
};

function returnName(index: SourceIndex, returned: string | null) {
  return returned !== null && returned !== "0"
    ? amount6(returned) + " " + assets[index].short + " returned to wallet"
    : assets[index].short + " vault closed";
}

export function requestView(
  position: ChainPosition,
  entries: Entry[],
  breakdown: ReturnType<typeof reconcileSales>,
  health: Health | null,
  now: number,
  walletOnly: boolean,
  planner: string,
) {
  const { mandate: m } = position;
  const { terms: t, accounting: a } = m;
  const completed = phase(m, position.unixTimestamp) === "completed";
  const sold = a.raised !== "0";
  const state = completed ? "Completed" : sold ? "Partly sold" : "Watching";
  const authorized = m.planner === planner;
  const watching = !walletOnly && authorized && health?.ready === true;
  const target = cash(t.target),
    received = cash(a.raised);
  const deadline = requestDeadline(t.expiresAtUnixSeconds);
  const seconds = BigInt(now) / 1000n;
  const left = BigInt(t.expiresAtUnixSeconds) - seconds;
  const until =
    left > 0n ? "Deadline in " + duration(left) : "Checking deadline";
  const checked = health?.lastReferenceAt;
  const priceAge =
    checked != null && checked <= now
      ? "Prices checked " +
        duration((BigInt(now) - BigInt(checked)) / 1000n) +
        " ago"
      : null;

  const confirmed = entries
    .filter(successful)
    .toSorted((x, y) => x.createdAt - y.createdAt);
  const created = confirmed.find((e) => e.action.kind === "create");
  const funding = created && journalTransaction(created, "Request funded");
  const sales = breakdown?.sales ?? [];
  const when = sales.length === 1 && completed ? sales[0].time : null;
  const elapsed =
    funding?.time != null && when != null && when >= funding.time
      ? BigInt(when) / 1000n - BigInt(funding.time) / 1000n
      : null;
  const account =
    m.recipient === m.owner ? "your wallet" : "the recipient’s wallet";
  const headline = completed
    ? target + " Test USD is in " + account
    : sold
      ? received + " of " + target + " Test USD received so far"
      : watching
        ? "Watching prices. Nothing sold yet."
        : "Nothing sold yet.";
  const sentence = completed
    ? (elapsed === null
        ? ""
        : "Sold in one transaction, " +
          duration(elapsed, true) +
          " after you funded this request. ") + "Nothing to claim."
    : !watching
      ? walletOnly
        ? "New sales are paused."
        : !authorized
          ? "This request uses a different planner."
          : (health?.reason ?? "Waiting for the latest planner status.")
      : sold
        ? "Still watching for the remaining " +
          cash(positiveDifference(t.target, a.raised)) +
          ". " +
          until +
          "."
        : "Your tokens are in their vaults. FolioCash sells only if every limit is met. You can close this tab.";

  const jobs = vaultJobs(position, entries);
  const open = jobs.filter((v) => !v.done);
  const empty = open.filter((v) => v.value === "0").length;
  const panel = {
    jobs,
    done: jobs.length - open.length,
    primary: open.find((v) => v.hasTokens)?.index,
    needsOwner: completed && !!open.length,
    title: completed
      ? open.length
        ? "Take back your unsold tokens"
        : "All vaults closed"
      : watching
        ? "FolioCash keeps watching until " + deadline.time
        : "Deadline " + deadline.time,
    stop: sold ? "Stop here and take back the rest" : "Cancel request",
    stopping: entries.some((e) => e.action.kind === "cancel" && unresolved(e)),
  };

  const timeline: TimelineRow[] = [];
  const transactions: Transaction[] = [];
  function event(tx: Transaction, text: string) {
    transactions.push(tx);
    timeline.push({
      marker: "done",
      time: eventTime(tx.time),
      text,
      signature: tx.signature,
    });
  }
  if (funding) event(funding, "You approved and funded the request");
  for (const sale of sales) {
    const r = sale.receipt;
    const amount = cash(positiveDifference(r.raisedAfter, r.raisedBefore));
    event(
      sale,
      "Sale: " +
        amount +
        " Test USD received" +
        (elapsed === null ? "" : ", " + duration(elapsed) + " later"),
    );
  }
  if (completed) {
    timeline.push({
      marker: "target",
      text: "Target reached. Selling stopped.",
    });
    for (const entry of confirmed) {
      if (entry.action.kind !== "recover") continue;
      const i = entry.action.index;
      event(
        journalTransaction(entry, assets[i].short + " vault closed"),
        returnName(i, entry.returned),
      );
    }
    for (const job of open) {
      if (job.hasTokens)
        timeline.push({ marker: "todo", time: "To do", text: job.action });
    }
    if (empty)
      timeline.push({
        marker: "todo",
        time: "To do",
        text: "Close " + empty + " empty vault" + (empty === 1 ? "" : "s"),
      });
  } else {
    timeline.push({
      marker: "deadline",
      time: deadline.time,
      text: "Deadline",
    });
  }
  const policy =
    t.mode === "patient"
      ? "Patient: sells in pieces over time"
      : "Complete only: all in one sale, or nothing";
  const taken = sold
    ? ", " + units(positiveDifference(a.raised, t.target)) + " taken"
    : "";
  return {
    state,
    completed,
    sold,
    watching,
    target,
    received,
    headline,
    sentence,
    date: requestDate(funding?.time ?? null),
    panel,
    transactions,
    timeline,
    until: !completed && (!sold || !watching) ? until : null,
    priceAge: completed || !watching ? null : priceAge,
    terms:
      policy +
      " · Up to " +
      units(t.surplus) +
      " Test USD extra allowed" +
      taken +
      " · Deadline " +
      deadline.label,
  };
}
export type RequestView = ReturnType<typeof requestView>;
