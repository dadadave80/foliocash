import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
  U64Schema,
  PositiveU64Schema,
  type RegistryView,
  type MandateView,
  type ExecuteBatchParams,
} from "@foliocash/contracts";
import {
  buildExecuteBatchInstruction,
  buildTransaction,
  readExecutionReceipt,
  verifySignedTransaction,
  sameBytes,
  type DevnetRpc,
  type LatestBlockhash,
  type readLookupTable,
} from "@foliocash/sdk";
import type { Keypair } from "@solana/web3.js";
import {
  cases,
  campaignHash,
  paramsFor,
  requireGate,
  Blocked,
  type GateCase,
  type GateInput,
  type Options,
} from "./gate-input";
import {
  checkTrace,
  checkExecutionEffects,
  checkSimulation,
  checkRollback,
  digest,
  resultFor,
  measurements,
  capture,
  tradingAccounts,
  type Confirmed,
} from "./gate-evidence";
import {
  checkContinuity,
  claimSigningPosition,
  type GateJournal,
  type Attempt,
  type Row,
} from "./gate-journal";
import {
  checkPayerHistory,
  checkProbeBalance,
  type PayerOpening,
} from "./gate-history";
import { dispatchNegative } from "./gate-dispatch";

type Table = Awaited<ReturnType<typeof readLookupTable>>;
export type Campaign = {
  opening: PayerOpening;
  input: GateInput;
  registry: RegistryView;
  table: Table;
  journal: GateJournal;
  markerDirectory: string;
  rpc: Pick<
    DevnetRpc,
    | "assertDevnet"
    | "getMultipleAccounts"
    | "getAccount"
    | "getLatestBlockhash"
    | "getSignatureStatus"
    | "request"
    | "simulate"
    | "send"
    | "sendStaleSequenceProbe"
  >;
  readKey: (role: "planner" | "payer") => Promise<Keypair>;
  settings: Options;
  rpcUrl: string;
  policies: Record<GateCase["mandate"], MandateView>;
};
function compile(
  s: Campaign,
  m: MandateView,
  p: ExecuteBatchParams,
  v: LatestBlockhash,
) {
  return buildTransaction({
    feePayer: s.input.relayer,
    blockhash: v.blockhash,
    instructions: [buildExecuteBatchInstruction(s.registry, m, p)],
    computeUnitLimit: 400000,
    priorityFeeMicroLamports: 0n,
    lookupTable: p.legs.length === 3 ? s.table : undefined,
  });
}
async function feeFor(
  s: Campaign,
  message: Uint8Array,
  slot: string,
  prior: ReturnType<GateJournal["prefix"]>,
) {
  const [quoted, payer, rent] = await Promise.all([
    s.rpc.request("getFeeForMessage", [
      Buffer.from(message).toString("base64"),
      { commitment: "confirmed", minContextSlot: BigInt(slot) },
    ]),
    s.rpc.getAccount(s.input.relayer, {
      commitment: "confirmed",
      minContextSlot: slot,
    }),
    s.rpc.request("getMinimumBalanceForRentExemption", [
      0,
      { commitment: "confirmed" },
    ]),
  ]);
  const { value } = z.object({ value: PositiveU64Schema }).parse(quoted);
  checkProbeBalance(
    s.input,
    s.opening,
    prior,
    payer,
    PositiveU64Schema.parse(rent),
    value,
    slot,
  );
  return value;
}

// Block a slow signing or dispatch path before it incurs a fee. The signed
// program deadline and blockhash remain authoritative, including after restart.
export async function deadlineGuard(
  rpc: Pick<Campaign["rpc"], "request">,
  validity: LatestBlockhash,
  params: ExecuteBatchParams,
  minContextSlot: string,
  stage: "sign" | "send",
  now: () => number = () => performance.now(),
) {
  const start = now();
  const bank = z
    .object({ absoluteSlot: PositiveU64Schema, blockHeight: PositiveU64Schema })
    .parse(
      await rpc.request("getEpochInfo", [
        { commitment: "confirmed", minContextSlot: BigInt(minContextSlot) },
      ]),
    );
  const buffer = stage === "sign" ? 25n : 10n;
  requireGate(
    BigInt(bank.absoluteSlot) >= BigInt(minContextSlot) &&
      BigInt(bank.absoluteSlot) >= BigInt(validity.contextSlot) &&
      BigInt(bank.absoluteSlot) + buffer <= BigInt(params.validUntilSlot) &&
      BigInt(bank.blockHeight) + buffer <=
        BigInt(validity.lastValidBlockHeight),
    "Insufficient time remains for this probe. Reconcile any signed identity.",
  );
  return (): undefined => {
    const elapsed = now() - start;
    requireGate(
      elapsed >= 0 && elapsed < 3000,
      "The chain clock observation expired before the probe could proceed.",
    );
    return undefined;
  };
}

async function prepare(s: Campaign, c: GateCase) {
  requireGate(
    s.settings.apply && !s.settings.rebroadcast,
    "Read-only gate audit is missing a confirmed case. No transaction was signed.",
  );
  const m = s.policies[c.mandate];
  const previous = c.name === "stale" ? s.journal.get(cases[0]) : null;
  const pre = await capture(s.rpc, m, s.registry, previous?.post?.slot);
  checkContinuity(pre, c, s.journal.prefix());
  const validity = await s.rpc.getLatestBlockhash({
    commitment: "confirmed",
    minContextSlot: pre.slot,
  });
  if (previous)
    requireGate(
      previous.validity.blockhash !== validity.blockhash,
      "Await a new blockhash before the fresh stale-sequence probe.",
    );
  const params = paramsFor(s.input, c, pre.mandate, validity.contextSlot);
  const tx = compile(s, pre.mandate, params, validity);
  const message = tx.message.serialize();
  const fee = await feeFor(
    s,
    message,
    validity.contextSlot,
    s.journal.prefix(),
  );
  requireGate(
    s.journal.reserved() + BigInt(fee) <= s.settings.budget,
    "Fee would exceed the cumulative campaign limit.",
  );
  const simulation = await s.rpc.simulate(tx.serialize(), {
    minContextSlot: validity.contextSlot,
  });
  checkSimulation(
    c,
    s.registry.programAddress,
    simulation,
    pre.mandate,
    params,
  );
  await checkPayerHistory(
    s.rpc,
    s.input,
    s.journal.prefix(),
    c,
    validity.contextSlot,
    s.opening.slot,
  );
  await s.rpc.assertDevnet();
  const planner = await s.readKey("planner"),
    relayer = await s.readKey("payer");
  requireGate(
    planner.publicKey.toBase58() === s.input.planner &&
      relayer.publicKey.toBase58() === s.input.relayer,
    "CLI keypair public addresses disagree with the dedicated gate roles.",
  );
  s.journal.assertInput(s.input);
  const guard = await deadlineGuard(
    s.rpc,
    validity,
    params,
    simulation.contextSlot,
    "sign",
  );
  guard();
  claimSigningPosition(s.markerDirectory, s.input, c, message, fee);
  guard();
  tx.sign([planner, relayer]);
  const bytes = tx.serialize(),
    signature = await verifySignedTransaction(bytes, message);
  s.journal.prepare(
    c,
    { signature, bytes, fee, pre, params, validity },
    s.settings.budget,
  );
  console.error(
    JSON.stringify({
      name: c.name,
      stage: "prepared",
      signature,
      reservedLamports: fee,
    }),
  );
}

async function validateStored(s: Campaign, c: GateCase, a: Attempt) {
  checkContinuity(a.pre, c, s.journal.prefix());
  const expected = paramsFor(s.input, c, a.pre.mandate, a.validity.contextSlot);
  requireGate(
    equal(expected, a.params),
    "A signed gate input changed. Restore the original approved parameters.",
  );
  const tx = compile(s, a.pre.mandate, expected, a.validity);
  requireGate(
    (await verifySignedTransaction(a.bytes, tx.message.serialize())) ===
      a.signature,
    "Stored probe bytes no longer match the approved instruction.",
  );
  if (c.name === "stale") {
    const prior = s.journal.get(cases[0]);
    requireGate(
      prior?.post &&
        prior.signature !== a.signature &&
        prior.validity.blockhash !== a.validity.blockhash &&
        BigInt(prior.post.slot) <= BigInt(a.pre.slot),
      "Replay must be a fresh transaction after the first confirmed Partial.",
    );
  }
}

// The SDK deliberately exposes no general skip-preflight method. Only three
// fixed negative cases need this test-only send after a signed simulation.
// Successful trades and the stale-sequence probe use the SDK directly.
async function broadcast(s: Campaign, c: GateCase, a: Attempt) {
  requireGate(
    s.settings.apply && s.journal.reserved() <= s.settings.budget,
    "Explicit cumulative fee authorization required.",
  );
  const current = await capture(s.rpc, a.pre.mandate, s.registry, a.pre.slot);
  requireGate(
    equal(current.accounts, a.pre.accounts),
    "Accounts changed after preparation. Preserve the signed attempt and reconcile.",
  );
  const height = U64Schema.parse(
    await s.rpc.request("getBlockHeight", [{ commitment: "confirmed" }]),
  );
  requireGate(
    BigInt(height) <= BigInt(a.validity.lastValidBlockHeight) &&
      BigInt(current.slot) <= BigInt(a.params.validUntilSlot),
    "The exact signed probe expired. Retain the identity for reconciliation.",
  );
  const message = compile(
    s,
    a.pre.mandate,
    a.params,
    a.validity,
  ).message.serialize();
  const prefix = s.journal.prefix();
  requireGate(
    prefix.at(-1)?.attempt.signature === a.signature,
    "Unexpected pending gate identity.",
  );
  const previous = prefix.slice(0, -1);
  requireGate(
    (await feeFor(s, message, current.slot, previous)) === a.fee,
    "The network fee no longer matches the signed reservation.",
  );
  await s.rpc.assertDevnet();
  const simulation = await s.rpc.simulate(a.bytes, {
    sigVerify: true,
    minContextSlot: current.slot,
  });
  checkSimulation(
    c,
    s.registry.programAddress,
    simulation,
    a.pre.mandate,
    a.params,
  );
  await checkPayerHistory(
    s.rpc,
    s.input,
    previous,
    c,
    simulation.contextSlot,
    s.opening.slot,
  );
  await s.rpc.assertDevnet();
  const guard = await deadlineGuard(
    s.rpc,
    a.validity,
    a.params,
    simulation.contextSlot,
    "send",
  );
  guard();
  s.journal.transition(a.signature, "submitted");
  try {
    if (!c.error) {
      requireGate(
        (await s.rpc.send(a.bytes, guard)) === a.signature,
        "Unexpected signature.",
      );
    } else if (c.name === "stale") {
      requireGate(
        (await s.rpc.sendStaleSequenceProbe(
          a.bytes,
          s.registry.programAddress,
          guard,
        )) === a.signature,
        "Unexpected stale probe signature.",
      );
    } else {
      await dispatchNegative(s.rpcUrl, c.name, a.bytes, a.signature, guard);
    }
  } catch {
    s.journal.transition(a.signature, "unknown");
    // A timeout can coincide with success. Read back this identity only.
  }
}

async function verify(s: Campaign, c: GateCase, a: Row, result: Confirmed) {
  const { meta } = result;
  requireGate(
    sameBytes(a.bytes, Buffer.from(result.transaction[0], "base64")) &&
      meta.fee === a.fee &&
      BigInt(result.slot) >= BigInt(a.validity.contextSlot) &&
      BigInt(result.slot) <= BigInt(a.params.validUntilSlot),
    "The landed bytes, fee or slot differ from the persisted attempt.",
  );
  checkTrace(c, s.registry.programAddress, meta.err, meta.logMessages);
  checkExecutionEffects(
    meta,
    a.bytes,
    a.pre.mandate,
    s.registry,
    a.params,
    s.input.relayer,
  );
  const pre = a.pre;
  const post =
    a.post ??
    (await capture(s.rpc, pre.mandate, s.registry, result.slot, "finalized"));
  requireGate(
    BigInt(pre.slot) <= BigInt(a.validity.contextSlot) &&
      BigInt(post.slot) >= BigInt(result.slot) &&
      [pre.mandate, post.mandate].every((m) =>
        equal(
          { ...m, accounting: s.policies[c.mandate].accounting },
          s.policies[c.mandate],
        ),
      ),
    "Snapshot time or mandate terms differ from the finalized policy.",
  );
  const accounts = tradingAccounts(pre.mandate, s.registry);
  requireGate(
    [pre, post].every(
      (v) => Object.keys(v.accounts).length === accounts.addresses.length,
    ),
    "Unexpected trading account set.",
  );
  for (const k of accounts.addresses)
    requireGate(
      pre.accounts[k] && post.accounts[k],
      "Incomplete trading state digest.",
    );
  const receipt = c.error
    ? null
    : await readExecutionReceipt(
        {
          assertDevnet: () => s.rpc.assertDevnet(),
          getAccount: (address, opts) => s.rpc.getAccount(address, opts),
          // Use the same finalized receipt for SDK verification and fee accounting.
          async request(method, params) {
            requireGate(
              method === "getTransaction" && params?.[0] === a.signature,
              "Unexpected gate receipt request.",
            );
            return result;
          },
        },
        {
          commitment: "finalized",
          mandate: pre.mandate,
          registry: s.registry,
          signature: a.signature,
          feeLimit: { payer: s.input.relayer, maxLamports: a.fee },
          transactionBytes: a.bytes,
          params: a.params,
        },
      );
  if (c.error) checkRollback(meta, pre, post);
  else {
    requireGate(
      receipt &&
        receipt.slot === result.slot &&
        receipt.legs.length === c.successCount &&
        receipt.raisedAfter === post.mandate.accounting.raised &&
        receipt.sequenceAfter === post.mandate.accounting.sequence &&
        post.mandate.accounting.lifecycle ===
          (c.kind === "complete" ? "completed" : "active"),
      "Committed accounting does not match this exact receipt or expected lifecycle.",
    );
    const used = new Set(receipt.legs.map((l) => l.sourceIndex));
    const spent = pre.mandate.accounting.spent.map((n) => BigInt(n));
    for (const leg of receipt.legs) spent[leg.sourceIndex] += BigInt(leg.debit);
    requireGate(
      equal(spent.map(String), post.mandate.accounting.spent),
      "Committed source debits differ from mandate accounting.",
    );
    for (const l of a.params.legs)
      if (!used.has(l.sourceIndex)) {
        for (const key of accounts.groups[l.sourceIndex]) {
          requireGate(
            pre.accounts[key] === post.accounts[key],
            "A skipped leg's trading accounts changed.",
          );
        }
      }
  }
  const evidence = {
    name: c.name,
    signature: a.signature,
    mandate: pre.mandate.address,
    ...measurements(a.bytes, result),
    params: a.params,
    preSlot: pre.slot,
    postSlot: post.slot,
    preStateDigest: digest(pre.accounts),
    postStateDigest: digest(post.accounts),
    observedError: c.error,
    successfulSwapCpis: c.successCount,
    receipt,
  };
  if (a.stage !== "verified") s.journal.verified(a.signature, post, evidence);
  return evidence;
}

export async function runCase(s: Campaign, c: GateCase) {
  s.journal.assertInput(s.input);
  requireGate(
    !s.settings.apply ||
      (s.settings.approval === campaignHash(s.input) &&
        s.settings.budget <= BigInt(s.input.budgetLamports) &&
        s.journal.reserved() <= s.settings.budget),
    "Reviewed campaign or command fee ceiling changed.",
  );
  const saved = s.journal.get(c);
  if (!saved) await prepare(s, c);
  const a = s.journal.get(c);
  requireGate(a, "No signed probe.");
  await validateStored(s, c, a);
  const pending = a.stage !== "landed" && a.stage !== "verified";
  const fetchFinalized = async () => {
    try {
      return await resultFor(s.rpc, a.signature);
    } catch {
      if (pending) s.journal.transition(a.signature, "unknown");
      throw new Blocked(
        "Transaction history unavailable. Keep the exact identity " +
          a.signature,
      );
    }
  };
  let result = await fetchFinalized();
  if (!result && pending) {
    if (
      !saved ||
      (s.settings.rebroadcast && !(await s.rpc.getSignatureStatus(a.signature)))
    ) {
      await broadcast(s, c, a);
      for (let i = 0; i < 55 && !result; i++) {
        await Bun.sleep(850);
        result = await fetchFinalized();
        // Surface an unobserved signature while identical-byte recovery may
        // still be possible. A missing acknowledgement never permits another
        // signature. A visible status still needs the full finalized receipt.
        if (
          !result &&
          i === 3 &&
          !(await s.rpc.getSignatureStatus(a.signature))
        )
          break;
      }
    }
  }
  if (!result) {
    if (pending) s.journal.transition(a.signature, "unknown");
    throw new Blocked(
      "Evidence unavailable. Retain the exact signed identity " + a.signature,
    );
  }
  if (pending)
    s.journal.landed(
      a.signature,
      result.slot,
      result.meta.fee,
      result.meta.err,
    );
  return verify(s, c, a, result);
}
