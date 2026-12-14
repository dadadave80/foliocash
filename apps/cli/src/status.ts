import {
  deriveAta,
  validateTokenAccount,
  verifyMandateAccount,
} from "@foliocash/sdk";
import { SOURCE_INDICES } from "@foliocash/contracts";
import { check, mandateAt, registryFor, type Context } from "./common";

export async function status(ctx: Context, address: string) {
  const prior = await mandateAt(ctx, address);
  const r = await registryFor(ctx, prior);
  const keys = [
    address,
    prior.recipientAta,
    ...r.sources.map((s) => deriveAta(prior.address, s.mint)),
    ...r.sources.map((s) => deriveAta(prior.owner, s.mint)),
  ];
  const { contextSlot, accounts } = await ctx.rpc.getMultipleAccounts(keys, {
    commitment: "confirmed",
  });
  check(accounts[0], "Mandate unavailable.");
  const m = verifyMandateAccount(accounts[0], address, r);
  function balance(i: number, mint: string, authority: string) {
    const a = accounts[i];
    return a
      ? validateTokenAccount(a, { address: keys[i], mint, authority }).amount
      : null;
  }
  const missing = BigInt(m.terms.target) - BigInt(m.accounting.raised);
  return {
    network: "devnet",
    contextSlot,
    mandate: m,
    remaining: missing > 0n ? String(missing) : "0",
    recipientBalance: balance(1, r.settlementMint, m.recipient),
    sources: SOURCE_INDICES.map((i) => ({
      mint: r.sources[i].mint,
      vault: keys[2 + i],
      vaultBalance: balance(2 + i, r.sources[i].mint, m.address),
      walletBalance: balance(5 + i, r.sources[i].mint, m.owner),
      remainingCap: String(
        BigInt(m.terms.caps[i]) - BigInt(m.accounting.spent[i]),
      ),
    })),
  };
}
