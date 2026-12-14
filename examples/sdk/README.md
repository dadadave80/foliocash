# Use FolioCash from an independent client

The workspace package `@foliocash/sdk` exposes the five v1 instruction builders, neutral account metadata, strict readers and exact conversion helpers. It has no knowledge of a dashboard, Privy session or service signer. The [CLI](../cli/README.md) is a runnable integration. The [protocol](../../docs/protocol-v1.md) defines units, account order, roles and error domains.

## Prepare an owner's review

Use a trusted devnet launch manifest. The registration hash covers exactly 747 bytes. Verify the configured program address independently. A self-consistent registry from an arbitrary program is insufficient.

```ts
import { DevnetConfigSchema, CreateMandateParamsSchema } from "@foliocash/contracts";
import {
  DevnetRpc, verifyDeployment, sdk, buildTransaction, verifySignedTransaction,
} from "@foliocash/sdk";

const config = DevnetConfigSchema.parse(publicManifest);
const rpc = new DevnetRpc(devnetHttpsEndpoint);
const registry = await verifyDeployment(rpc, config);
const intent = CreateMandateParamsSchema.parse(reviewedIntent);
const address = sdk.deriveMandateAddress(registry.programAddress, intent.owner, intent.nonceHex);
const instruction = sdk.buildCreateAndFundInstruction(registry, intent);
const validity = await rpc.getLatestBlockhash();
const tx = buildTransaction({
  feePayer: intent.owner, blockhash: validity.blockhash, instructions: [instruction],
  computeUnitLimit: 400_000, priorityFeeMicroLamports: 0n,
});
const simulation = await rpc.simulate(tx.serialize(), {minContextSlot: validity.contextSlot});
if (simulation.err !== null) throw Error("Creation simulation failed");
const reviewedMessage = tx.message.serialize();
const bytes = await wallet.signTransaction(tx.serialize(), "solana:devnet");
const signature = await verifySignedTransaction(bytes, reviewedMessage);
await durableJournal.prepare({address, validity, signature, bytes, intent});
```

The caller supplies the public manifest, a secure endpoint, reviewed input, wallet adapter and durable journal. Treat the compute limit as an example. Derive an appropriate limit from a simulation of the complete composition. The browser must never receive private provider credentials. Check the active wallet, expiry against chain Clock, caps against wallet inventory, all mint identities and total funding costs before approval. A protected holding uses cap `"0"` and floor `{"num":"0","den":"1"}`.

All monetary and approval inputs are strings. `parseUnits("3.500001")` returns `"3500001"`. `formatUnits("3500001")` reverses that conversion. `minimumReceipt("2", {num:"2", den:"3"})` returns `"2"`. Round-tripping through JavaScript floating point is unsafe. RPC numeric tokens are decoded losslessly to strings, including slot and fee values.

## Broadcast and reconcile

1. Persist the exact signed bytes, signature, budget reservation, request identity, blockhash and last valid block height before calling `rpc.send(bytes)`.
2. Persist the broadcast attempt before entering the network call. An exception may have occurred after the node received the transaction. Preserve this identity even if the call times out. Never sign a replacement merely because a response is missing.
3. Query `rpc.getSignatureStatus(signature)`. Require a confirmed or finalized response with `err === null`, then verify state from a bank at least as new as the landed slot. Reconcile pending, failed and unknown outcomes separately.
4. `sdk.readMandate(rpc, address, {commitment:"confirmed", minContextSlot: status.slot})` checks actual owner, address, stored program and PDA. Call `verifyMandate(view, registry)` to bind the result to the approved deployment and fixed recipient ATA. Reconcile all immutable fields with the approval.
5. The planner signs the final complete message. Refresh reference observations and the pool snapshot, simulate the full transaction and preserve the verified pre-attempt mandate, signed legs and slot deadline. For receipts call `readExecutionReceipt(rpc, {signature, registry, mandate, params, transactionBytes})`. It accepts a top-level ExecuteBatch with optional Compute Budget instructions, a single binary record, successful nested swaps, verified token deltas and authoritative post-state. A null result means the requested commitment is unavailable. Missing or ambiguous evidence must stay unresolved.

`verifyDeployment` authenticates the registry, executable programs for custody and mint metadata. Read fresh pool relationships separately using the planner's `loadSnapshot`. This keeps cancellation and recovery independent of the DEX. A stale or intentionally invalid policy may be encoded by a low-level builder for testing. Builder success does not establish transaction eligibility.

## Capacity and recovery

`buildTransaction` returns an unsigned web3.js `VersionedTransaction`. A lookup table selects v0. Otherwise the default is legacy. Use `readLookupTable` to check an active onchain table and verify its contents. Inspect the [local byte matrix](../../artifacts/transaction-capacity.json) before selecting a format. The tested v1 three-leg and initialization compositions need address compression. Always remeasure actual signed bytes and compute on the selected deployment. An oversized Complete attempt must stay unavailable as a whole.

`sdk.buildCancelInstruction(view)` requires the owner and mandate only. After cancellation, completion or expiry, `sdk.buildRecoverInstruction(registry, view, sourceIndex, true)` returns the entire real balance to the owner's canonical source ATA and requests empty vault closure. A missing source ATA may be skipped after a confirmed read. The mandate record remains. A sale committed before cancellation remains committed.

## Verification

Run `bun run test:sdk`, `bun run test:contracts` and `bun tools/measure-capacity.ts`. The deterministic accounts and signatures stay in tests. Local serialization and event parsing cannot establish live deployment, landing or wallet behavior. The [Solana transaction reference](https://solana.com/docs/core/transactions), [RPC transaction retrieval](https://solana.com/docs/rpc/http/gettransaction) and [Raydium exact-input implementation](https://github.com/raydium-io/raydium-cp-swap/blob/master/programs/cp-swap/src/instructions/swap_base_input.rs) describe the underlying boundaries.
