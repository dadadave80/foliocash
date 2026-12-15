import type { Keypair } from "@solana/web3.js";
import {
  registryRoles,
  type RegistryView,
  type LaunchBudget,
  type ExecuteBatchParams,
} from "@foliocash/contracts";
import {
  readLookupTable,
  buildTransaction,
  buildExecuteBatchInstruction,
  verifyMandateAccount,
} from "@foliocash/sdk";
import {
  assertFresh,
  chooseForExecution,
  plan,
  validUntilSlot,
  type MarketSnapshot,
} from "@foliocash/planner";
import { feeFor, nativeBalance, spendable, rent, type Chain } from "./chain";
import { Jobs, type AttemptIntent } from "./jobs";

export type Signers = { planner: Keypair; relayer: Keypair; treasury: Keypair };
export async function attemptTx(
  rpc: Pick<Chain, "getAccount">,
  r: RegistryView,
  b: LaunchBudget,
  intent: AttemptIntent,
  blockhash: string,
) {
  const { mandate, params } = intent;
  if (
    mandate.planner !== b.planner ||
    r.registryHash !== b.registryHash ||
    intent.snapshot.registryHash !== r.registryHash
  )
    throw Error("Planner or launch mismatch");
  const address = r.clientMetadata?.lookupTableAddress;
  const table =
    params.legs.length === 3 && address
      ? await readLookupTable(rpc, address, [r.address, ...registryRoles(r)])
      : undefined;
  if (table?.state.authority)
    throw Error("Expected immutable launch lookup table");
  return buildTransaction({
    blockhash,
    instructions: [buildExecuteBatchInstruction(r, mandate, params)],
    feePayer: b.relayer,
    computeUnitLimit: 600_000,
    priorityFeeMicroLamports: 0n,
    lookupTable: table,
  });
}

export async function prepareAttempt(
  jobs: Jobs,
  rpc: Chain,
  market: MarketSnapshot,
  keys: Signers,
) {
  const { snapshot, registry: r, mandate: m } = market,
    b = jobs.budget;
  if (
    !m ||
    m.planner !== b.planner ||
    keys.planner.publicKey.toBase58() !== m.planner ||
    keys.relayer.publicKey.toBase58() !== b.relayer
  )
    throw Error("Refusing foreign execution");
  if (jobs.busy(m.address)) return null;
  assertFresh(market);
  const ranked = plan(market),
    winner = chooseForExecution(ranked);
  if (!winner) {
    const message =
      ranked.feasibility === "feasible"
        ? "The qualifying amount is below the unattended minimum of 1 Test USD."
        : (ranked.reasons[0] ?? "No qualifying sale was found.");
    jobs.checkpoint("activity:" + m.address, { at: Date.now(), message });
    return null;
  }
  const params: ExecuteBatchParams = {
    expectedSequence: m.accounting.sequence,
    kind: winner.kind,
    legs: winner.legs,
    validUntilSlot: validUntilSlot(market),
  };
  const intent = { mandate: m, params, snapshot };
  await rpc.assertDevnet();
  const validity = await rpc.getLatestBlockhash({
    commitment: "confirmed",
    minContextSlot: snapshot.contextSlot,
  });
  const tx = await attemptTx(rpc, r, b, intent, validity.blockhash);
  const message = tx.message.serialize();
  const [fee, walletRent, simulation] = await Promise.all([
    feeFor(rpc, message),
    rent(rpc, 0),
    rpc.simulate(tx.serialize(), {
      minContextSlot: validity.contextSlot,
      accounts: [m.address],
    }),
  ]);
  if (simulation.err !== null || !simulation.accounts?.[0])
    throw Error("Whole batch simulation failed");
  const simulated = verifyMandateAccount(simulation.accounts[0], m.address, r);
  if (
    BigInt(simulated.accounting.sequence) !==
      BigInt(m.accounting.sequence) + 1n ||
    BigInt(simulated.accounting.raised) <= BigInt(m.accounting.raised) ||
    (params.kind === "complete" &&
      simulated.accounting.lifecycle !== "completed")
  )
    throw Error("Unexpected simulated accounting");
  const {
    accounts: [state, payer],
    contextSlot,
  } = await rpc.getMultipleAccounts([m.address, b.relayer], {
    commitment: "confirmed",
    minContextSlot: simulation.contextSlot,
  });
  if (
    !state ||
    BigInt(contextSlot) > BigInt(params.validUntilSlot) ||
    JSON.stringify(verifyMandateAccount(state, m.address, r)) !==
      JSON.stringify(m)
  )
    throw Error("Stale unsigned work");
  assertFresh(market);
  // A previously terminal attempt can still be returned by the same bank.
  // Reconciliation alone may resend the stored transaction.
  if (jobs.hasAttemptMessage(message, validity.blockhash)) return null;
  jobs.remember(
    snapshot,
    {
      pools: market.pools,
      balances: market.balances,
      unixTimestamp: market.unixTimestamp,
      owner: m.owner,
      mandate: m,
      snapshot,
      winner,
      search: {
        evaluated: ranked.evaluated,
        elapsedMs: ranked.elapsedMs,
        searchTruncated: ranked.searchTruncated,
      },
    },
    market.references,
  );
  const job = jobs.reserveAttempt(
    intent,
    String(fee),
    spendable(nativeBalance(payer, b.relayer), walletRent),
  );
  try {
    assertFresh(market);
    await jobs.signAttempt(
      job.id,
      message,
      () => assertFresh(market),
      () => tx.sign([keys.relayer, keys.planner]),
    );
    return await jobs.prepare(job.id, tx.serialize(), validity, message);
  } catch (e) {
    if (jobs.get(job.id).progress.stage === "created")
      jobs.fail(job.id, "UNSIGNED_STALE");
    throw e;
  }
}
