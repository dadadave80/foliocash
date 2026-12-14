import { WalletProvider } from "../components/PrivyProvider";
import type { ReactNode } from "react";
export const metadata = {
  title: "FolioCash",
  description:
    "Raise additional test cash on Solana devnet under fixed sale limits.",
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <WalletProvider>{children}</WalletProvider>
      </body>
    </html>
  );
}
