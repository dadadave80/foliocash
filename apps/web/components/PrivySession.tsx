"use client";
import {
  useMemo,
  useState,
  useLayoutEffect,
  useEffect,
  useRef,
  type ReactNode,
} from "react";
import {
  PrivyProvider,
  usePrivy,
  type PrivyClientConfig,
} from "@privy-io/react-auth";
import {
  toSolanaWalletConnectors,
  useWallets,
  useSignTransaction,
} from "@privy-io/react-auth/solana";
import { createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import { DEVNET_HTTP, DEVNET_WS } from "../lib/owner/chain";
import { linkedWallets, selectWallet, type Account } from "../lib/session";
import { WalletContext } from "./PrivyProvider";

const walletOnly = process.env.NEXT_PUBLIC_WALLET_ONLY === "true";

const config = {
  loginMethods: ["email", "google", "wallet"],
  appearance: {
    walletChainType: "solana-only",
    walletList: ["phantom", "solflare"],
  },
  embeddedWallets: { solana: { createOnLogin: "users-without-wallets" } },
  externalWallets: {
    solana: {
      connectors: toSolanaWalletConnectors({ shouldAutoConnect: false }),
    },
  },
  solana: {
    rpcs: {
      "solana:devnet": {
        rpc: createSolanaRpc(DEVNET_HTTP),
        rpcSubscriptions: createSolanaRpcSubscriptions(DEVNET_WS),
        blockExplorerUrl: "https://explorer.solana.com",
      },
    },
  },
} satisfies PrivyClientConfig;

function Session({ children }: { children: ReactNode }) {
  const {
    user,
    ready,
    authenticated,
    getAccessToken,
    login,
    logout,
    connectWallet,
  } = usePrivy();
  const { wallets, ready: walletsReady } = useWallets();
  const { signTransaction } = useSignTransaction();
  const [choice, setChoice] = useState<{
    userId: string;
    address: string;
  } | null>(null);
  const isReady = ready && (!authenticated || walletsReady);
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    if (isReady) {
      setDelayed(false);
      return;
    }
    const timer = setTimeout(() => setDelayed(true), 5_000);
    return () => clearTimeout(timer);
  }, [isReady]);
  const linked =
    user?.linkedAccounts.flatMap((a) =>
      a.type === "wallet" && a.chainType === "solana" ? [a.address] : [],
    ) ?? [];
  const choices =
    isReady && authenticated
      ? linkedWallets(
          wallets.map((w) => ({
            address: w.address,
            name: w.standardWallet.name,
          })),
          linked,
        )
      : [];
  const chosen =
    choice && choice.userId === user?.id ? choice.address : undefined;
  const operation = selectWallet(choices, chosen, user?.wallet?.address);
  const wallet = wallets.find((w) => w.address === operation?.address);
  const address = wallet?.address;
  const current = useRef<Account | null>(null);
  const handlers = useRef({ wallet, signTransaction, getAccessToken });
  useLayoutEffect(() => {
    handlers.current = { wallet, signTransaction, getAccessToken };
  }, [wallet, signTransaction, getAccessToken]);
  const account = useMemo<Account | null>(() => {
    if (!address || !user?.id) return null;
    const value: Account = {
      address,
      active: () =>
        current.current === value &&
        handlers.current.wallet?.address === address,
      token: () => handlers.current.getAccessToken(),
      sign: async (transaction) => {
        if (walletOnly) throw Error("This site only reads devnet balances.");
        const wallet = handlers.current.wallet;
        if (!value.active() || !wallet) throw Error("Wallet changed");
        const { signedTransaction } = await handlers.current.signTransaction({
          transaction,
          wallet,
          chain: "solana:devnet",
        });
        return signedTransaction;
      },
    };
    return value;
  }, [address, user?.id]);
  useLayoutEffect(() => {
    current.current = account;
    return () => {
      current.current = null;
    };
  }, [account]);
  return (
    <WalletContext.Provider
      value={{
        configured: true,
        walletOnly,
        ready: isReady,
        delayed: !isReady && delayed,
        authenticated,
        account,
        choices,
        login: () => login(),
        logout: async () => {
          current.current = null;
          try {
            await logout();
            setChoice(null);
          } catch (error) {
            if (
              !current.current &&
              handlers.current.wallet?.address === account?.address
            )
              current.current = account;
            throw error;
          }
        },
        reconnect: () => connectWallet({ walletChainType: "solana-only" }),
        select: (next) => {
          if (
            user &&
            next !== address &&
            choices.some((c) => c.address === next)
          ) {
            current.current = null;
            setChoice({ userId: user.id, address: next });
          }
        },
      }}
    >
      {children}
    </WalletContext.Provider>
  );
}
export default function PrivySession({
  children,
  appId,
}: {
  children: ReactNode;
  appId: string;
}) {
  return (
    <PrivyProvider
      appId={appId}
      clientId={process.env.NEXT_PUBLIC_PRIVY_CLIENT_ID || undefined}
      config={config}
    >
      <Session>{children}</Session>
    </PrivyProvider>
  );
}
