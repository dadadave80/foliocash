import Image from "next/image";
import Link from "next/link";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Check,
  Plus,
} from "lucide-react";
import { Logo, ThemeToggle } from "../components/Shell";
import envelope from "./folio-envelope.webp";
import styles from "./landing.module.css";

export const metadata = {
  title: { absolute: "FolioCash · Raise cash from your crypto on your terms" },
  description:
    "Set a cash target and protect the tokens you want to keep. See how one approval raised 100 Test USD on Solana devnet, then try the planner.",
};

// Finalized 15 Dec 2026, documented in docs/PROGRESS.md. Historical sale
// amounts only. Keep the owner, their wallet activity and signatures private.
const swaps = [
  { token: "Test A", sold: "40", received: "39.899505" },
  { token: "Test B", sold: "40", received: "39.898009" },
  { token: "Test C", sold: "20.360116", received: "20.202486" },
] as const;

function Receipt() {
  return (
    <figure
      className={styles.folio}
      aria-label="Sale receipt from the Solana devnet demo"
    >
      <Image
        src={envelope}
        alt=""
        unoptimized
        preload
        className={styles.envelope}
      />
      <figcaption className={styles.paper}>
        <div className={styles.topline}>
          <strong>Sale receipt</strong>
          <time dateTime="2026-12-15">15 Dec 2026</time>
        </div>
        <strong className={styles.amount}>100 Test USD</strong>
        <span className={styles.paid}>
          <Check aria-hidden="true" /> Paid to wallet
        </span>
        <dl>
          {swaps.map(({ token, received }) => (
            <div key={token}>
              <dt>{token}</dt>
              <dd>
                {received}
                <span className="sr-only"> Test USD</span>
              </dd>
            </div>
          ))}
        </dl>
        <a href="#receipt" className={styles.breakdown}>
          View breakdown <ArrowUpRight aria-hidden="true" />
        </a>
      </figcaption>
    </figure>
  );
}

function SaleBreakdown() {
  return (
    <section
      id="receipt"
      className={styles.sale}
      aria-labelledby="sale-title"
      tabIndex={-1}
    >
      <div className={styles.inner}>
        <div>
          <h2 id="sale-title">
            How 100 Test USD reached <span>one wallet.</span>
          </h2>
          <p>
            One approval funded the sale. Three swaps paid the wallet 44 seconds
            later.
          </p>
          <p className={styles.date}>
            Solana devnet · <time dateTime="2026-12-15">15 Dec 2026</time>
          </p>
        </div>
        <div className={styles.ledger}>
          <table>
            <caption className="sr-only">
              Finalized sale amounts for the 100 Test USD target
            </caption>
            <thead>
              <tr>
                <th scope="col">Token</th>
                <th scope="col">Sold</th>
                <th scope="col">Test USD received</th>
              </tr>
            </thead>
            <tbody>
              {swaps.map(({ token, sold, received }) => (
                <tr key={token}>
                  <th scope="row">{token}</th>
                  <td>{sold}</td>
                  <td>{received}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colSpan={2}>
                  Total received
                </th>
                <td>100 Test USD</td>
              </tr>
            </tfoot>
          </table>
          <p>
            Of the 40 Test C approved, 19.639884 stayed in the vault for the
            owner to recover.
          </p>
        </div>
      </div>
    </section>
  );
}

const questions = [
  [
    "Is Test USD real money?",
    <>
      No. This demo uses test tokens on Solana devnet. The transactions are
      real, but the tokens have no cash value.
    </>,
  ],
  [
    "Can I receive part of my target?",
    <>
      Yes, in <strong>Patient</strong> mode. You keep each payment and FolioCash
      can continue until you reach your target. Choose{" "}
      <strong>Complete only</strong> if you need the full amount in one
      transaction. If that attempt falls short, the trades roll back. A network
      fee may still apply.
    </>,
  ],
  [
    "How are prices checked?",
    <>
      FolioCash uses CoinGecko prices to suggest minimum rates, then compares
      quotes from Raydium pools. You set the final limits. Solana checks the
      tokens sold and the amount actually paid. Existing cash never counts
      toward your target.{" "}
      <a
        href="https://www.coingecko.com/en/api"
        target="_blank"
        rel="noopener noreferrer"
      >
        Data provided by CoinGecko <ArrowUpRight aria-hidden="true" />
      </a>
    </>,
  ],
  [
    "What if my tokens don’t sell?",
    <>
      A sale is never guaranteed. Your tokens may stay in their vaults until the
      deadline. You can cancel an active request at any time. A sale that
      finishes first still counts, and you keep the proceeds.
    </>,
  ],
  [
    "Can I get my tokens back without FolioCash?",
    <>
      Yes. After completion, cancellation or expiry, the owner can return unsold
      tokens and close each vault with a separate signature. If the site or
      planner is offline, you can do this directly through Solana with the{" "}
      <Link href="/evidence#recovery">independent recovery tools</Link>.
    </>,
  ],
] as const;

function Questions() {
  return (
    <section className={styles.faq} aria-labelledby="questions">
      <div>
        <h2 id="questions">Before you approve.</h2>
        <Link href="/planner" className={styles.primary}>
          Open planner<span className="sr-only"> to set your cash target</span>
          <ArrowRight aria-hidden="true" />
        </Link>
      </div>
      <div>
        {questions.map(([question, answer], index) => (
          <details key={question} open={index === 0}>
            <summary>
              {question}
              <Plus aria-hidden="true" />
            </summary>
            <p>{answer}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

export default function Home() {
  return (
    <div id="top" className={styles.home}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className={styles.mast}>
        <div className={styles.inner}>
          <Logo />
          <nav aria-label="Main navigation">
            <a href="#how">How it works</a>
            <a href="#receipt">Sale receipt</a>
            <Link href="/evidence">Evidence</Link>
          </nav>
          <div className={styles.actions}>
            <ThemeToggle />
            <Link href="/planner" className={styles.primary}>
              Open planner <ArrowUpRight aria-hidden="true" />
            </Link>
          </div>
        </div>
      </header>
      <main id="main">
        <div className={styles.hero}>
          <div className={styles.copy}>
            <h1>
              Raise cash from
              <br /> your crypto
              <br /> <span>on your terms.</span>
            </h1>
            <p>
              Set a target, choose what can be sold and approve your limits
              once. FolioCash watches prices and pays your wallet when a sale
              meets your terms.
            </p>
            <div className={styles.actions}>
              <Link href="/planner" className={styles.primary}>
                Open planner <ArrowRight aria-hidden="true" />
              </Link>
              <a className={styles.secondary} href="#how">
                How it works <ArrowDown aria-hidden="true" />
              </a>
            </div>
            <p className={styles.disclaimer}>
              {!process.env.NEXT_PUBLIC_PRIVY_APP_ID
                ? "Draft preview · "
                : process.env.NEXT_PUBLIC_WALLET_ONLY === "true" &&
                  "Wallet balances and drafts · Sales paused · "}
              Solana devnet · Test tokens have no cash value.
            </p>
          </div>
          <Receipt />
        </div>
        <section
          className={styles.how}
          id="how"
          aria-labelledby="how-title"
          tabIndex={-1}
        >
          <h2 id="how-title">From a cash target to your wallet.</h2>
          <ol>
            <li>
              <h3>Set a target</h3>
              <p>
                Choose how much new cash you need. Select Protect for any token
                you want to keep in your wallet.
              </p>
            </li>
            <li>
              <h3>Approve once</h3>
              <p>
                Set minimum prices, sale caps and a deadline. Only the amounts
                you approve move into separate vaults.
              </p>
            </li>
            <li>
              <h3>Come back to cash</h3>
              <p>
                Close the browser. If prices qualify, FolioCash sells within
                your limits and pays your chosen wallet.
              </p>
            </li>
          </ol>
        </section>
        <SaleBreakdown />
        <Questions />
      </main>
      <footer className={styles.foot}>
        <Logo />
        <nav aria-label="Resources">
          <Link href="/evidence">Evidence</Link>
          <a
            href="https://github.com/dadadave80/foliocash"
            target="_blank"
            rel="noopener noreferrer"
          >
            GitHub <ArrowUpRight aria-hidden="true" />
          </a>
          <Link href="/evidence#recovery">Owner recovery</Link>
          <a href="#top">
            Back to top <ArrowUp aria-hidden="true" />
          </a>
        </nav>
      </footer>
    </div>
  );
}
