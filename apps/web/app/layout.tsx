import "@fontsource-variable/onest";
import "./globals.css";
import "./workspace.css";
import "./request.css";
import { AppFrame } from "../components/Shell";
import type { ReactNode } from "react";

export const metadata = {
  title: { default: "Cash planner · FolioCash", template: "%s · FolioCash" },
  description:
    "Plan a cash target, approve exact sale limits and track new Test USD receipts on Solana devnet.",
};
const earlyTheme = `try{let t=localStorage.getItem("foliocash.theme");if(t==="dark"||t==="light"){document.documentElement.dataset.theme=t}}catch{}`;
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: earlyTheme }} />
      </head>
      <body>
        <AppFrame>{children}</AppFrame>
      </body>
    </html>
  );
}
