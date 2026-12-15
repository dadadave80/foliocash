# Integrate FolioCash v1

An independent client can prepare, fund, execute, inspect and unwind a devnet mandate using workspace packages. No public package registry, hosted service or deployed program address is assumed. The [CLI](../examples/cli/README.md) is the runnable example. The [wallet walkthrough](../examples/sdk/README.md) shows the transaction review boundary.

## Choose the minimum dependency

| Need | Entry point |
| --- | --- |
| Encode a request and read fixed account layouts | [@foliocash/contracts](../packages/contracts/src/index.ts), [wire vectors](../test-vectors/wire/v1.json) and [protocol](protocol-v1.md) |
| Derive addresses, prepare instructions or check receipts | [@foliocash/sdk](../packages/sdk/src/index.ts) |
| Compare holdings against executable estimates | [@foliocash/planner](../packages/planner/src/index.ts) and [market semantics](data-semantics.md) |
| Operate without the app | [CLI source](../apps/cli/src/) and [recovery instructions](../examples/cli/README.md#cancel-and-recover-independently) |

Use the pinned root install and `workspace:*` dependencies. Keep request schemas and byte order shared. Test an adapter against `bun run test:contracts` and `bun run test:sdk` before using a signer.

## Identify the deployment

Start with the independently approved program ID, bootstrap signer, release hash, upgrade authority, signed launch bundle and devnet endpoint. [Verify the release](funding.md) before trusting it. Reject a different genesis, registry, executable or mint set. Compare the supplied program ID with the reviewed pin before handing the bundle to an SDK. A correctly encoded address can still identify the wrong deployment.

This read-only example uses caller-supplied, reviewed inputs. It does not request any signing key.

```ts
import { DevnetConfigSchema } from "@foliocash/contracts";
import {
  DevnetRpc, sdk, verifyDeployment, verifyMandate, formatUnits,
} from "@foliocash/sdk";

export async function inspect(
  endpoint: string, trustedProgram: string, launch: unknown, address: string,
) {
  const config = DevnetConfigSchema.parse(launch);
  if (config.registry.programAddress !== trustedProgram) throw Error("Wrong program");
  const rpc = new DevnetRpc(endpoint);
  const registry = await verifyDeployment(rpc, config);
  const account = await sdk.readMandate(rpc, address, { commitment: "finalized" });
  if (!account) return null;
  const mandate = verifyMandate(account, registry);
  return { mandate, target: formatUnits(mandate.terms.target) };
}
```

Keep the owner, nonce, recipient ATA, planner, registry hash and terms with the signed approval. A missing account needs investigation. Never substitute an empty mandate or zero inventory when an RPC request fails.

## Construct an authorization

- Keep token amounts, slots, heights and counters as canonical integer strings across JSON. All four test mints have six decimals. `parseUnits("3.500001")` yields `"3500001"`. A minimum rate is a positive ratio of settlement minor units to source minor units. For a protected holding use cap `"0"` and floor `{num:"0", den:"1"}`.
- Generate a new nonce for each intentional authorization. Parse the owner’s exact terms with `CreateMandateParamsSchema`. Compute the mandate address with `sdk.deriveMandateAddress`. Use `sdk.buildCreateAndFundInstruction` once. Preserve the same nonce and signed bytes across uncertainty.
- Show the selected owner, recipient, planner, allowed sources, locked quantities, floors, target, absolute surplus allowance, expiry, mode, fees and deposits. Validate source inventory and chain time. Changing any field invalidates the review.
- Recheck proposal inputs and simulate the whole message, including compute budget and address lookups. Count serialized bytes with all signature slots and check the 1,232-byte ceiling. Verify the returned signed transaction against the reviewed message. Persist the complete identity before sending. Verify actual creation, ownership and funding after it lands.

## Execute and account

Load a fresh snapshot for the specific mandate. Respect the authorized sequence, exact-input legs, per-leg minimum, slot deadline and policy. Each distinct source can occur once per attempt. Partial requires Patient. A Complete attempt must reach the remaining target atomically. A favorable fill that crosses the surplus ceiling fails. An unneeded leg after reaching the target receives no credit.

Build `sdk.buildExecuteBatchInstruction` from the authenticated registry, pre-attempt mandate and validated `ExecuteBatchParams`. Simulate the full composition and recheck freshness before planner and fee-payer signing. Keep the payer’s budget separate from the owner's authorization. Preserve the signed bytes, signature, validity, budget reservation, terms, plan, snapshot and pre-state in a durable transaction. Commit the submission marker before network I/O.

When freshness depends on a short window, use the optional synchronous callback in `DevnetRpc.send(bytes, beforeDispatch)`. It runs after the final devnet identity check and transport pacing, immediately before the request. Inside a local write transaction, set the submission marker and recheck freshness before committing. Return `undefined` to proceed. A throw or any other return value blocks dispatch. The [independent client](../apps/cli/src/transaction.ts) preserves never-sent guarded bytes for reconciliation when this check fails.

Use the SDK reader on the same pre-attempt state. The fee limit here checks the relayer's identity, network charge and actual native debit.

```ts
const receipt = await readExecutionReceipt(rpc, {
  registry, signature, transactionBytes, mandate: before, params,
  feeLimit: { payer: relayer, maxLamports: approvedAttemptLimit },
  commitment: "finalized",
});
```

A null result leaves the requested commitment unresolved. Treat a thrown validation failure as a discrepancy. Preserve the history and hold the reservation. Retry only the original signed bytes during validity when permitted. Follow the [reconciliation rules](worker-runbook.md#pending-signatures) before releasing any budget. Attribute a custom error to its actual failing program before calling `describeProgramError`.

For a rejection, match the finalized signature, slot, signed message and error to the same transaction. Verify the exact payer fee and unchanged native balances on all other accounts. The SDK’s `isTransactionFailure` checks known lossless RPC error shapes and indices. `verifyRollbackTokens` binds reported token rows to their possible accounts and mints and verifies unchanged amounts and owners. Account loading can fail before any token observation. Both helpers require the caller to authenticate the original signed intent, resolve any lookup table and check finality.

Index a successful receipt idempotently by mandate, execution sequence and signature. Reconcile each `debit` and `credit`, `raisedBefore`, `raisedAfter`, slot and cumulative spent totals to program state. Never replace raised cash with a wallet balance. A later payout withdrawal changes the wallet balance only. A grant, a vault donation or a log from a failed transaction creates no receipt.

## Verify recent sales without the worker

Import `readFinalizedSales` from `@foliocash/sdk`. With the verified inputs from [the read-only example](#identify-the-deployment), call `await readFinalizedSales(rpc, mandate, registry)`. This needs no wallet connection. The SDK checks a finalized account against the displayed mandate, searches its 12 most recent signatures and verifies the entire sale sequence from zero. Receipts come back in execution order. Every sale must match its signed instructions, swap calls, balance changes and the mandate’s cumulative totals.

An empty result means a verified mandate has no sales. A missing transaction, an incomplete sequence, a changed account or an unfinalized update prevents a complete result. Refresh the account before retrying. For a longer history, use the retained attempts and the individual receipt verifier. The direct check cannot reconstruct historical quotes or the worker’s reasons for skipping a sale.

## Recover during an outage

Save the trusted program address, owner wallet identity and mandate address outside the dashboard. Keep control of the same signer. A CLI file signer works for a file-controlled owner. For a wallet-controlled owner, use the SDK through that wallet’s signing interface.

1. Read finalized mandate state on devnet. If active, sign `sdk.buildCancelInstruction(mandate)` as owner and reconcile. The signed instruction needs only the owner and mandate. A competing trade may have committed first.
2. After cancellation, completion or expiry, authenticate the program registry and inspect each actual vault. Use `sdk.buildRecoverInstruction(registry, mandate, sourceIndex, true)` for each existing source. The owner must cover fees and possible ATA recreation. The returned inventory includes donations.
3. Verify destination, mint, transferred amount and requested closure in landed history. Check all source vaults again. Keep the terminal mandate record and receipts. Later deposits may require another recovery.

These instructions require a functioning devnet, the trusted deployed program and owner access. They have no dependency on the planner, worker, pricing service, Raydium availability or website. [The independent client transcript](../artifacts/cli-local.json) demonstrates this path on an isolated ledger. A devnet run remains a release requirement.
