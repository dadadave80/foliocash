/** Test-only wallet journal and transactions. No RPC leaves the intercepted browser. */
import { base64 } from "@scure/base";
import {
  AttemptStatusSchema,
  type AttemptStatus,
  type CreateMandateParams,
  type SourceIndex,
} from "@foliocash/contracts";
import { verifySignedTransaction } from "@foliocash/sdk";
import { config, params, mandate, owner, blockhash } from "../fixtures";
import { partial } from "../flows";
import { browserRpc } from "../../lib/owner/chain";
import { BrowserJournal } from "../../lib/owner/journal";
import { compose, type Action } from "../../lib/owner/orders";

const time = (clock: string) => Date.parse("2026-12-15T" + clock + "Z");
const created = time("21:45:06");
const legs = [
  { sourceIndex: 0, debit: "20000000", credit: "19949513" },
  { sourceIndex: 1, debit: "20000000", credit: "19947809" },
  { sourceIndex: 2, debit: "10243717", credit: "10102678" },
] as const;
export function example(mode: string) {
  const watching =
    mode === "request-watching" ||
    mode === "request-expired" ||
    mode === "request-failed";
  const patient = mode === "request-partial" || mode === "request-many";
  const request: CreateMandateParams = {
    ...params,
    terms: {
      target: "50000000",
      surplus: "500000",
      mode: patient ? "patient" : "complete_only",
      expiresAtUnixSeconds: String(time("21:59:20") / 1000),
      caps: ["20000000", "20000000", "20000000"],
      floors: [
        { num: "34734222047611719", den: "36422211552152590" },
        { num: "142440592904184013", den: "149386423110027840" },
        { num: "2793734481057497", den: "2895525357729770" },
      ],
    },
  };
  const current = mandate(config.registry, request);
  const attempts: AttemptStatus[] = [];
  function recordSale(
    index: 0 | 1,
    at: number,
    parts: { sourceIndex: SourceIndex; debit: string; credit: string }[],
  ) {
    const sample = partial(index);
    const before = current.accounting.raised;
    const next = parts.reduce(
      (acc, leg) => acc + BigInt(leg.credit),
      BigInt(before),
    );
    const kind = patient ? "partial" : "complete";
    const a = AttemptStatusSchema.parse({
      ...sample,
      kind,
      mandate: current.address,
      snapshot: { ...sample.snapshot, fetchedAt: at },
      progress: {
        ...sample.progress,
        createdAt: at,
        updatedAt: at + 1000,
        submittedAt: at + 100,
      },
      legs: parts.map((leg) => ({
        sourceIndex: leg.sourceIndex,
        amountIn: leg.debit,
        minOut: leg.credit,
      })),
      receipt: {
        ...sample.receipt!,
        kind,
        mandate: current.address,
        raisedBefore: before,
        raisedAfter: String(next),
        legs: parts,
      },
    });
    attempts.push(a);
    current.accounting.raised = String(next);
    current.accounting.sequence = a.receipt!.sequenceAfter;
    if (next >= BigInt(request.terms.target))
      current.accounting.lifecycle = "completed";
    for (const { sourceIndex: i, debit } of parts)
      current.accounting.spent[i] = String(
        BigInt(current.accounting.spent[i]) + BigInt(debit),
      );
  }
  if (mode === "request-partial") {
    recordSale(0, time("19:26:24"), [
      { sourceIndex: 0, debit: "10111000", credit: "10000000" },
    ]);
    recordSale(1, time("19:42:11"), [
      { sourceIndex: 1, debit: "8460000", credit: "8400000" },
    ]);
  } else if (mode === "request-many") {
    recordSale(0, created + 10000, [legs[0]]);
    recordSale(1, created + 47000, [legs[1], legs[2]]);
  } else if (!watching) {
    recordSale(0, created + 47000, [...legs]);
  }
  if (mode === "request-failed") {
    const a = partial();
    attempts.push(
      AttemptStatusSchema.parse({
        ...a,
        kind: "complete",
        receipt: null,
        progress: {
          stage: "failed",
          createdAt: created + 5000,
          updatedAt: created + 6000,
          error: {
            code: "SERVICE_PAUSED",
            message: "Rolled back",
            retryable: false,
          },
        },
      }),
    );
  }
  const clock = time(
    mode === "request-partial"
      ? "19:49:10"
      : mode === "request-expired"
        ? "22:10:00"
        : "21:46:53",
  );
  return {
    current,
    request,
    attempts,
    clock,
    created: mode === "request-partial" ? time("19:19:30") : created,
  };
}

export async function fundExample(mode: string) {
  const { request, current, created } = example(mode);
  const db = new BrowserJournal();
  if ((await db.list(params.owner)).length) return;
  async function confirmed(
    action: Action,
    at: number,
    slot: string,
    returned: string | null = null,
  ) {
    const tx = await compose(browserRpc(), action, blockhash);
    tx.sign([owner]);
    const bytes = tx.serialize();
    const signature = await verifySignedTransaction(bytes);
    const row = await db.record({
      action,
      blockhash,
      contextSlot: "89",
      lastValidBlockHeight: "250",
      feeLamports: "5000",
      maximumDebitLamports: "5000",
      owner: params.owner,
      signature,
      signedBase64: base64.encode(bytes),
      stage: "prepared",
      createdAt: at,
      updatedAt: at,
      submittedAt: null,
      slot: null,
      returned: null,
    });
    await db.update(row, {
      stage: "finalized",
      submittedAt: at,
      slot,
      returned,
    });
  }
  await confirmed(
    { kind: "create", params: request, config, lookupTableAddress: null },
    created,
    "90",
  );
  if (mode === "request-closed" || mode === "request-returned") {
    for (const index of [2, 0, 1] as const) {
      const amount = index === 2 ? "9756283" : "0";
      await confirmed(
        {
          kind: "recover",
          mandate: current,
          index,
          registry: config.registry,
          amount,
        },
        created + (index === 2 ? 58000 : 65000 + index * 1000),
        index === 2 ? "94" : String(95 + index),
        amount,
      );
      if (mode === "request-returned") break;
    }
  }
}
