import { z } from "zod";
import { PositiveU64Schema as positive } from "@foliocash/contracts";
import { DevnetRpc } from "@foliocash/sdk";

const publicHost = "api.devnet.solana.com";
export function recoveryWitness(primaryUrl: string) {
  if (new URL(primaryUrl).hostname.replace(/\.$/, "") === publicHost)
    throw Error("Recovery needs a separate devnet reader");
  return new DevnetRpc("https://" + publicHost);
}

function requireRecovery(ok: boolean, detail: string) {
  if (!ok) throw Error("Expiry check blocked. " + detail);
}

// Read expiry first. Never treat an RPC error, a lagging bank, or a missing
// receipt alone as evidence that a previously signed message cannot land.
export async function absent(
  rpc: Pick<DevnetRpc, "request">,
  sig: string,
  min: string,
) {
  const state = z
    .object({
      context: z.object({ slot: positive }),
      value: z.tuple([z.null()]),
    })
    .parse(
      await rpc.request("getSignatureStatuses", [
        [sig],
        { searchTransactionHistory: true },
      ]),
    );
  requireRecovery(
    BigInt(state.context.slot) >= BigInt(min) &&
      (await rpc.request("getTransaction", [
        sig,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ])) === null,
    "signature history is stale or nonempty",
  );
  return state.context.slot;
}

export async function observeExpiry(
  rpc: Pick<DevnetRpc, "request" | "assertDevnet">,
  pending: { last_height: string; signature: string },
  blockhash: string,
  previousSlot: string,
) {
  await rpc.assertDevnet();
  const { blockHeight: height, absoluteSlot: slot } = z
    .object({
      blockHeight: positive,
      absoluteSlot: positive,
    })
    .parse(await rpc.request("getEpochInfo", [{ commitment: "finalized" }]));
  requireRecovery(
    BigInt(height) > BigInt(pending.last_height) &&
      BigInt(slot) > BigInt(previousSlot),
    "transaction is not past finalized expiry",
  );
  const config = { commitment: "finalized", minContextSlot: BigInt(slot) };
  const valid = z
    .object({
      context: z.object({ slot: positive }),
      value: z.literal(false),
    })
    .parse(await rpc.request("isBlockhashValid", [blockhash, config]));
  requireRecovery(
    BigInt(valid.context.slot) >= BigInt(slot),
    "stale blockhash check",
  );
  const {
    context: { slot: confirmedSlot },
  } = z
    .object({
      context: z.object({ slot: positive }),
      value: z.literal(false),
    })
    .parse(
      await rpc.request("isBlockhashValid", [
        blockhash,
        { ...config, commitment: "confirmed" },
      ]),
    );
  requireRecovery(
    BigInt(confirmedSlot) >= BigInt(slot),
    "stale confirmed blockhash check",
  );
  const statusSlot = await absent(rpc, pending.signature, slot);
  return {
    height,
    slot,
    blockhashSlot: valid.context.slot,
    confirmedSlot,
    statusSlot,
  };
}
