"use client";
import { PrivyProvider, type PrivyClientConfig } from "@privy-io/react-auth";
import { toSolanaWalletConnectors } from "@privy-io/react-auth/solana";
import { createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import type { ReactNode } from "react";

const config = {
  loginMethods: ["email", "google", "wallet"],
  appearance: {
    walletChainType: "solana-only",
    walletList: ["phantom", "solflare"],
  },
  embeddedWallets: { solana: { createOnLogin: "users-without-wallets" } },
  externalWallets: { solana: { connectors: toSolanaWalletConnectors() } },
  solana: {
    rpcs: {
      "solana:devnet": {
        rpc: createSolanaRpc("https://api.devnet.solana.com"),
        rpcSubscriptions: createSolanaRpcSubscriptions(
          "wss://api.devnet.solana.com",
        ),
        blockExplorerUrl: "https://explorer.solana.com",
      },
    },
  },
} satisfies PrivyClientConfig;

export function WalletProvider({ children }: { children: ReactNode }) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID;
  if (!appId || process.env.NEXT_PUBLIC_SOLANA_CLUSTER !== "devnet")
    return (
      <main>
        <h1>FolioCash</h1>
        <p>Devnet sign-in is unavailable. No wallet is connected.</p>
      </main>
    );
  return (
    <PrivyProvider
      appId={appId}
      clientId={process.env.NEXT_PUBLIC_PRIVY_CLIENT_ID || undefined}
      config={config}
    >
      {children}
    </PrivyProvider>
  );
}
