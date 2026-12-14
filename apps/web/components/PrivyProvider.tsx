"use client";
import { createContext, useContext, type ReactNode } from "react";
import dynamic from "next/dynamic";
import type { WalletSession } from "../lib/session";

const empty: WalletSession = {
  configured: false,
  ready: true,
  delayed: false,
  authenticated: false,
  account: null,
  choices: [],
  login: () => {},
  logout: async () => {},
  reconnect: () => {},
  select: () => {},
};
export const WalletContext = createContext<WalletSession>(empty);
export function useWallet() {
  return useContext(WalletContext);
}
const PrivySession = dynamic(() => import("./PrivySession"));

export function WalletProvider({ children }: { children: ReactNode }) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID;
  if (!appId || process.env.NEXT_PUBLIC_SOLANA_CLUSTER !== "devnet")
    return children;
  return <PrivySession appId={appId}>{children}</PrivySession>;
}
