import { expect, test } from "bun:test";
import { base58 } from "@scure/base";
import { key } from "../../../packages/sdk/tests/fixtures";
import { finishDemo } from "../src/demo";
import type { Result } from "../src/transaction";

const address = key("demo"),
  program = key("program"),
  signature = base58.encode(new Uint8Array(64).fill(11));

function sale(credit = "1994999"): Result {
  return {
    action: "execute",
    stage: "confirmed",
    mandate: address,
    signature,
    slot: "120",
    evidence: {
      receipt: {
        mandate: address,
        signature,
        slot: "120",
        kind: "partial",
        sequenceBefore: "0",
        sequenceAfter: "1",
        raisedBefore: "0",
        raisedAfter: credit,
        legs: [{ sourceIndex: 0, debit: "2000000", credit }],
      },
    },
  };
}

function returned(sourceIndex: number, amount?: string): Result {
  return amount === undefined
    ? {
        action: "recover",
        stage: "skipped",
        mandate: address,
        details: { sourceIndex, reason: "No initialized vault" },
      }
    : {
        action: "recover",
        stage: "finalized",
        mandate: address,
        slot: String(141 + sourceIndex),
        evidence: { sourceIndex, returned: amount },
      };
}

function fixture() {
  const activation: Result = {
    action: "create",
    stage: "confirmed",
    mandate: address,
    slot: "100",
    evidence: { fundedCaps: ["3000000", "3000000", "0"] },
  };
  const state = {
    trade: sale(),
    probe: {
      action: "stale-probe",
      stage: "failed",
      mandate: address,
      slot: "135",
      evidence: { expectedRejection: "StaleSequence", customCode: 6110 },
    } as Result,
    active: true,
    pending: false,
    finalized: true,
    cancelStage: "confirmed",
    recoveries: [returned(0, "1000000"), returned(1, "3000000"), returned(2)],
    failAt: "",
  };
  const calls: string[] = [];
  function call(op: string, value: string) {
    calls.push(op + " " + value);
    if (state.failAt === op) throw Error("sensitive provider detail");
  }
  const finish = () =>
    finishDemo(activation, program, "4000000", {
      async sell(min) {
        call("sell", min);
        return state.trade;
      },
      async probe(sig) {
        call("probe", sig);
        return state.probe;
      },
      pending: () => state.pending,
      finalized: (s) => s === signature && state.finalized,
      async active(min) {
        call("active", min);
        return state.active;
      },
      async cancel(min) {
        call("cancel", min);
        return {
          stage: state.cancelStage,
          action: "cancel",
          mandate: address,
          slot: "140",
        };
      },
      async recover(min) {
        call("recover", min);
        return state.recoveries;
      },
    });
  return { activation, state, calls, finish };
}

test("verified partial sale, exact stale rejection, and excess deposit return preserve each receipt slot", async () => {
  const { finish, calls, state } = fixture();
  state.recoveries[0] = returned(0, "1000007");
  const rows = await finish();
  expect(calls).toEqual([
    "sell 100",
    "probe " + signature,
    "active 135",
    "cancel 135",
    "recover 140",
  ]);
  expect(rows.map((row) => row.action)).toEqual([
    "create",
    "execute",
    "stale-probe",
    "cancel",
    "recover",
    "recover",
    "recover",
  ]);
});

test("an unsigned interruption or proven failed sale can use the reviewed exit without claiming a sale", async () => {
  for (const failure of ["sell", "finalized failure"]) {
    const { finish, calls, state } = fixture();
    state.failAt = failure;
    state.trade = {
      action: "execute",
      stage: "failed",
      slot: "119",
      mandate: address,
      evidence: { error: "TRANSACTION_REJECTED" },
    };
    state.recoveries[0] = returned(0, "3000000");
    const rows = await finish();
    expect(calls).toEqual([
      "sell 100",
      "active " + (failure === "sell" ? "100" : "119"),
      "cancel " + (failure === "sell" ? "100" : "119"),
      "recover 140",
    ]);
    expect(rows.at(-1)).toMatchObject({
      action: "demo",
      stage: "incomplete",
      details: { ownerReview: false },
    });
    expect(JSON.stringify(rows)).not.toContain("sensitive provider");
  }
});

test("a better-than-quoted receipt that completes the target cannot authorize a stale probe or cancel", async () => {
  const { finish, calls, state } = fixture();
  state.trade = sale("4000000");
  state.active = false;
  const rows = await finish();
  expect(calls).toEqual(["sell 100", "active 120", "recover 120"]);
  expect(rows.at(-1)).toMatchObject({
    stage: "incomplete",
    details: { ownerReview: false },
  });
});

test("ambiguity during any signed operation prevents later automatic owner instructions", async () => {
  for (const block of [
    "activation",
    "sell",
    "prepared",
    "probe",
    "finality",
    "cancel",
  ]) {
    const { finish, activation, calls, state } = fixture();
    if (block === "activation") activation.stage = "unknown";
    if (block === "sell") state.trade.stage = "unknown";
    if (block === "prepared") {
      state.failAt = "sell";
      state.pending = true;
    }
    if (block === "probe") state.probe.stage = "unknown";
    if (block === "finality") {
      state.failAt = "probe";
      state.finalized = false;
    }
    if (block === "cancel") state.cancelStage = "unknown";
    const rows = await finish();
    expect(calls.some((c) => c.startsWith("recover "))).toBeFalse();
    expect(calls.some((c) => c.startsWith("cancel "))).toBe(block === "cancel");
    if (block === "activation") {
      expect(calls).toEqual([]);
      expect(rows).toEqual([activation]);
    } else {
      expect(rows.at(-1)).toMatchObject({
        stage: "incomplete",
        details: { ownerReview: true },
      });
      const review = JSON.stringify(rows.at(-1)?.details);
      expect(review).toContain(program);
      expect(review).toContain(address);
      expect(review).not.toContain("--apply");
    }
  }
});

test("a different definitive rejection permits exit while leaving the stale gate open", async () => {
  const { finish, calls, state } = fixture();
  state.probe.evidence = { error: "TRANSACTION_REJECTED" };
  const rows = await finish();
  expect(calls.at(-1)).toBe("recover 140");
  expect(rows.at(-1)).toMatchObject({
    stage: "incomplete",
    details: { ownerReview: false },
  });
});

test("missing, underpaid, unfinalized or swapped recoveries cannot complete the demo", async () => {
  for (const change of [
    "all missing",
    "one short",
    "order",
    "unknown",
    "different mandate",
    "no debit",
  ]) {
    const { finish, state } = fixture();
    if (change === "all missing")
      state.recoveries = [returned(0), returned(1), returned(2)];
    if (change === "one short") state.recoveries[0] = returned(0, "999999");
    if (change === "order") state.recoveries.reverse();
    if (change === "unknown") state.recoveries[1].stage = "unknown";
    if (change === "different mandate")
      state.recoveries[1].mandate = key("other");
    if (change === "no debit") state.failAt = "sell";
    expect((await finish()).at(-1)).toMatchObject({
      stage: "incomplete",
      details: { ownerReview: true },
    });
  }
});

test("a mismatched sale or source funding record cannot trigger a negative probe", async () => {
  for (const change of ["address", "signature", "slot", "deposit", "debit"]) {
    const { finish, activation, calls, state } = fixture();
    if (change === "address") state.trade.mandate = key("other");
    if (change === "signature")
      state.trade.signature = base58.encode(new Uint8Array(64).fill(12));
    if (change === "slot") state.trade.slot = "122";
    if (change === "deposit") activation.evidence = {};
    if (change === "debit")
      activation.evidence = { fundedCaps: ["1000000", "3000000", "0"] };
    const rows = await finish();
    expect(rows.at(-1)).toMatchObject({
      stage: "incomplete",
      details: { ownerReview: true },
    });
    expect(calls.some((c) => c.startsWith("probe "))).toBeFalse();
  }
});
