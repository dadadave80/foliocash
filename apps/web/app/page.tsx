"use client";
import { usePrivy } from "@privy-io/react-auth";
export default function Home() {
  const { ready, authenticated, login, logout } = usePrivy();
  return (
    <main>
      <h1>FolioCash</h1>
      <p>Solana devnet</p>
      <button
        disabled={!ready}
        onClick={() => (authenticated ? logout() : login())}
      >
        {authenticated ? "Sign out" : "Sign in"}
      </button>
    </main>
  );
}
