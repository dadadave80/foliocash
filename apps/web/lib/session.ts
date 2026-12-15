import { AddressSchema } from "@foliocash/contracts";
import { ensure } from "./draft";

export type WalletOption = { address: string; name: string };
export type Account = {
  address: string;
  active: () => boolean;
  token: () => Promise<string | null>;
  sign: (unsigned: Uint8Array) => Promise<Uint8Array>;
};
export interface WalletSession {
  configured: boolean;
  walletOnly?: boolean;
  ready: boolean;
  delayed: boolean;
  authenticated: boolean;
  account: Account | null;
  choices: WalletOption[];
  login: () => void;
  reconnect: () => void;
  logout: () => Promise<void>;
  select: (address: string) => void;
}
export function checkSelected(account: Account) {
  ensure(
    account.active() && AddressSchema.safeParse(account.address).success,
    "Your operating wallet changed. Reopen this page with the intended wallet.",
  );
}
export function linkedWallets(connected: WalletOption[], linked: string[]) {
  const eligible = new Set(linked);
  return connected.filter(
    ({ address }) =>
      AddressSchema.safeParse(address).success && eligible.delete(address),
  );
}
export function selectWallet(
  choices: WalletOption[],
  chosen?: string,
  preferred?: string,
) {
  if (chosen) return choices.find((w) => w.address === chosen) ?? null;
  return (
    choices.find((w) => w.address === preferred) ??
    (choices.length === 1 ? choices[0] : null)
  );
}
