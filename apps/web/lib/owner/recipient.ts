import { PublicKey } from "@solana/web3.js";
import {
  AddressSchema,
  registryRoles,
  SYSTEM_PROGRAM,
  type DevnetConfig,
} from "@foliocash/contracts";
import { ensure } from "../draft";
import type { BrowserRpc } from "./chain";

// Only the explicit "My wallet" choice resolves to the owner. An empty or
// malformed address in the other branch must never redirect a payment.
export function recipientWallet(
  owner: string,
  config: DevnetConfig,
  selected: string | null,
) {
  if (selected === null) return owner;
  const address = selected.trim();
  ensure(
    address.length <= 44 &&
      AddressSchema.safeParse(address).success &&
      PublicKey.isOnCurve(address),
    "Enter the full Solana wallet address for the recipient.",
  );
  ensure(
    address !== owner,
    "This is your selected wallet. Choose My wallet to receive the cash yourself.",
  );
  const r = config.registry;
  ensure(
    ![
      config.planner,
      r.address,
      r.programAddress,
      ...registryRoles(r),
    ].includes(address),
    "Choose a recipient wallet separate from the planner and market accounts.",
  );
  return address;
}

export async function checkRecipientAccount(
  rpc: BrowserRpc,
  address: string,
  minContextSlot: string,
) {
  const account = await rpc.getAccount(address, {
    commitment: "confirmed",
    minContextSlot,
  });
  // A wallet that has never held SOL may have no account yet. The funding
  // instruction creates its Test USD ATA, paid for by the mandate owner.
  ensure(
    account === null ||
      (account.address === address &&
        !account.executable &&
        account.owner === SYSTEM_PROGRAM &&
        account.data.length === 0 &&
        BigInt(account.contextSlot) >= BigInt(minContextSlot)),
    "The recipient address is not a Solana wallet. Check that you entered the wallet address.",
  );
}
