"use client";
import Link from "next/link";
import { ArrowRight, Download, RefreshCw } from "lucide-react";
import { SOURCE_INDICES, type DevnetConfig } from "@foliocash/contracts";
import { api, proofInProgress, verifiedCore } from "../lib/api";
import { assets } from "../lib/format";
import { useResource } from "../lib/useResource";
import {
  Credit,
  Disclosure,
  Loading,
  Notice,
  PageHeading,
  SourceName,
} from "./Common";
import { ServiceHealth } from "./ServiceHealth";
import { useWallet } from "./PrivyProvider";
import { Address, CopyButton } from "./Shell";

function Launch({ config }: { config: DevnetConfig }) {
  const r = config.registry;
  return (
    <>
      <dl className="pairs">
        <div>
          <dt>FolioCash program</dt>
          <dd>
            <Address full value={r.programAddress} label="program" />
          </dd>
        </div>
        <div>
          <dt>Registry</dt>
          <dd>
            <Address full value={r.address} label="registry" />
          </dd>
        </div>
        <div>
          <dt>Registry hash</dt>
          <dd>
            <code>{r.registryHash}</code>
          </dd>
        </div>
        <div>
          <dt>Devnet genesis</dt>
          <dd>
            <code>{config.genesisHash}</code>
          </dd>
        </div>
        <div>
          <dt>App planner</dt>
          <dd>
            <Address full value={config.planner} label="planner" />
          </dd>
        </div>
        <div>
          <dt>Raydium CPMM</dt>
          <dd>
            <Address full value={r.cpmmProgram} label="pool program" />
          </dd>
        </div>
        <div>
          <dt>Test USD mint</dt>
          <dd>
            <Address full value={r.settlementMint} label="settlement mint" />
          </dd>
        </div>
      </dl>
      <Disclosure title="Source mints and pools">
        {SOURCE_INDICES.map((i) => (
          <div key={i} className="market">
            <SourceName index={i} />
            <dl className="pairs">
              <div>
                <dt>Mint</dt>
                <dd>
                  <Address
                    full
                    value={r.sources[i].mint}
                    label={assets[i].short + " mint"}
                  />
                </dd>
              </div>
              <div>
                <dt>Pool</dt>
                <dd>
                  <Address
                    full
                    value={r.sources[i].pool}
                    label={assets[i].short + " pool"}
                  />
                </dd>
              </div>
            </dl>
          </div>
        ))}
      </Disclosure>
      <a
        className="btn secondary"
        href={
          "data:application/json;charset=utf-8," +
          encodeURIComponent(JSON.stringify(config, null, 2))
        }
        download="foliocash-devnet.json"
      >
        <Download />
        Save public configuration
      </a>
    </>
  );
}
function Command({ children, label }: { children: string; label: string }) {
  return (
    <div className="command">
      <code>{children}</code>
      <CopyButton text={children} label={label + " command"} />
    </div>
  );
}
function IndependentRecovery() {
  const { configured, walletOnly } = useWallet();
  return (
    <section className="panel inset stack" id="recovery">
      <h2>Independent recovery</h2>
      <p>
        {walletOnly
          ? "This site can read your vaults. Use the SDK or CLI for owner recovery."
          : configured
            ? "In Mandates, the owner can cancel and recover directly on Solana devnet."
            : "This preview cannot sign transactions. Owners can still recover their tokens directly on Solana devnet."}{" "}
        The public SDK also works without this website, the planner, market data
        or liquidity.
      </p>
      {configured && (
        <Link className="text-link" href="/portfolio">
          Open your mandates <ArrowRight />
        </Link>
      )}
      <h3>Using the CLI</h3>
      <p>
        Save your mandate address and the trusted program address before going
        offline. The CLI is for a dedicated devnet file signer that owns the
        mandate. For an embedded wallet, use that wallet’s signer with the SDK.
        Keep private keys off this page.
      </p>
      <ol className="steps">
        <li>
          From the FolioCash repository root, install dependencies with{" "}
          <code>bun install --frozen-lockfile --ignore-scripts</code>. Set{" "}
          <code>SOLANA_RPC_URL</code> to an HTTPS devnet endpoint and{" "}
          <code>OWNER_KEYPAIR_PATH</code> to your private owner file with
          permissions <code>0600</code>.
        </li>
        <li>
          Set the shell variables <code>PROGRAM</code> and <code>MANDATE</code>{" "}
          to the public addresses. Choose a finite <code>BUDGET</code> in
          lamports for fees and possible account deposits. Read the current
          state.
          <Command label="status">
            {
              'bun run cli -- status --network devnet --program "$PROGRAM" --mandate "$MANDATE"'
            }
          </Command>
        </li>
        <li>
          If still active, cancel and wait for confirmation. A trade that lands
          first will count.
          <Command label="cancel">
            {
              'bun run cli -- cancel --network devnet --program "$PROGRAM" --mandate "$MANDATE" --apply --budget-lamports "$BUDGET"'
            }
          </Command>
        </li>
        <li>
          After completion, cancellation or expiry, return the actual balance of
          each source vault and close it. Each source uses a separate owner
          transaction.
          <Command label="recover">
            {
              'bun run cli -- recover --network devnet --program "$PROGRAM" --mandate "$MANDATE" --source all --close-empty --apply --budget-lamports "$BUDGET"'
            }
          </Command>
        </li>
      </ol>
      <Disclosure title="If the outcome is unknown">
        <p>
          Use the original CLI journal and check the original signature. Replace{" "}
          <code>SIGNATURE</code> with that signature. Wait for a verified result
          before retrying.
        </p>
        <Command label="pending">
          bun run cli -- pending --network devnet
        </Command>
        <Command label="reconcile">
          {'bun run cli -- reconcile --network devnet --signature "$SIGNATURE"'}
        </Command>
        <p>
          For transactions signed here, reopen Wallet activity with the same
          browser and wallet. A timeout alone cannot establish a failure.
        </p>
      </Disclosure>
    </section>
  );
}
function Accounting() {
  const proof = useResource(
    "verification",
    api.verification,
    "The verification report is unavailable.",
  );
  const v = proof.data;
  return (
    <section className="panel inset stack">
      <h2>Accounting checks</h2>
      {proof.loading ? (
        <Loading label="Checking proof report" />
      ) : v?.label === verifiedCore ? (
        <div className="stack tight">
          <strong>{v.label}</strong>
          <dl className="pairs">
            <div>
              <dt>Theorems</dt>
              <dd>{v.theoremCount}</dd>
            </div>
            <div>
              <dt>Checked at</dt>
              <dd>{v.checkedAt}</dd>
            </div>
            <div>
              <dt>Source commit</dt>
              <dd>
                <code>{v.sourceCommit}</code>
              </dd>
            </div>
          </dl>
        </div>
      ) : (
        <div className="stack tight">
          <strong>{proofInProgress}</strong>
          {proof.error && <p>{proof.error}</p>}
        </div>
      )}
      <p>
        The proof scope covers selected arithmetic and state transitions in the
        accounting core. It assumes the wrapper passes authenticated accounts
        and correct token movements.
      </p>
      <p>
        Compiler correctness, account authentication, custody, external swaps,
        the Solana runtime and deployed binary are outside that scope. Confirmed
        transactions and receipts provide separate chain evidence.
      </p>
      <dl className="pairs">
        <div>
          <dt>Program upgrade authority</dt>
          <dd>
            {v?.upgradeAuthority ? (
              <Address
                full
                value={v.upgradeAuthority}
                label="upgrade authority"
              />
            ) : (
              "Launch evidence unavailable"
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}
function DataGuide() {
  return (
    <section className="panel inset stack" id="benchmarks">
      <h2>Prices and receipts</h2>
      <div>
        <h3>Reference values</h3>
        <p>
          CoinGecko supplies market prices for JUP, JTO and BONK. Each maps to a
          devnet test token through a fixed conversion factor. Open the
          reference details in your holdings to see the mint, rate and
          timestamp. Stale or missing prices pause new authorizations.
        </p>
      </div>
      <div>
        <h3>Executable quotes</h3>
        <p>
          Quotes use a snapshot of the registered Raydium pools on devnet. Swap
          fees, liquidity and the size of a sale affect the net amount. A quote
          may change before the transaction lands.
        </p>
      </div>
      <div>
        <h3>New cash receipts</h3>
        <p>
          The mandate tracks the Test USD added by successful trades. Starting
          cash, grants, transfers and failed swaps add nothing to that total.
          Review individual transaction signatures under Mandates.
        </p>
      </div>
      <Credit />
    </section>
  );
}
export function Evidence() {
  const { configured, walletOnly } = useWallet();
  const status = useResource(
    configured && !walletOnly ? "status" : null,
    api.health,
    "The planner service is unavailable.",
    30_000,
  );
  const config = useResource(
    "deployment",
    api.config,
    "The public deployment is unavailable.",
  );
  return (
    <>
      <PageHeading
        title="Evidence"
        description="Check devnet addresses, service availability and the limits of verification."
      >
        <Link className="btn secondary" href="#recovery">
          Owner recovery <ArrowRight />
        </Link>
      </PageHeading>
      <div className="planner-layout evidence">
        <div className="stack">
          <section className="panel inset stack">
            <h2>Solana devnet</h2>
            <p>
              All FolioCash assets are test tokens with no redemption value or
              dollar backing. Use these public identities to check a deployment
              before signing.
            </p>
            {config.loading ? (
              <Loading label="Loading public configuration" />
            ) : config.data ? (
              <Launch config={config.data} />
            ) : (
              <>
                <Notice>
                  {config.error} No launch addresses are available here.
                </Notice>
                <button
                  className="text-link"
                  type="button"
                  onClick={config.refresh}
                >
                  Refresh configuration
                </button>
              </>
            )}
          </section>
          <IndependentRecovery />
        </div>
        <div className="stack">
          <section id="status" className="panel inset stack">
            <div className="row wrap between">
              <h2>Service status</h2>
              {configured && !walletOnly && (
                <button
                  className="btn bare small"
                  type="button"
                  onClick={status.refresh}
                  disabled={status.pending}
                >
                  <RefreshCw />
                  Refresh
                </button>
              )}
            </div>
            {walletOnly ? (
              <p>
                Sign in to view balances and mandates on Solana devnet. Drafts
                stay on your device. Starter assets, live quotes and automatic
                sales are paused.
              </p>
            ) : !configured ? (
              <p>
                Public preview. You can save a draft and inspect the{" "}
                <Link href="/#receipt" prefetch={false}>
                  <u>completed devnet sale</u>
                </Link>
                . Wallet sign-in, live quotes and automatic sales are off here.
              </p>
            ) : status.loading ? (
              <Loading label="Checking planner" />
            ) : status.data ? (
              <ServiceHealth health={status.data} />
            ) : (
              <Notice>
                {status.error}{" "}
                <Link href="#recovery">
                  <u>View recovery steps</u>
                </Link>
              </Notice>
            )}
          </section>
          <DataGuide />
          <Accounting />
        </div>
      </div>
    </>
  );
}
