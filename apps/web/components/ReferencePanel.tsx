"use client";
import { useState } from "react";
import {
  SOURCE_INDICES,
  type StoredReferenceObservation,
  type SourceIndex,
} from "@foliocash/contracts";
import { ArrowUpRight, ChartNoAxesColumn } from "lucide-react";
import { api } from "../lib/api";
import { assets, group, moment, decimalPreview } from "../lib/format";
import { useResource } from "../lib/useResource";
import { Credit, Disclosure, Loading, Notice } from "./Common";
import { Dialog } from "./Shell";
import { useWallet } from "./PrivyProvider";
import { ensure } from "../lib/draft";

function Research({
  index,
  reference,
}: {
  index: SourceIndex;
  reference: string;
}) {
  const { account } = useWallet();
  const query = useResource(
    account ? account.address + ":" + index : null,
    async () => {
      const panel = await api.research(account!, index);
      ensure(
        panel.referenceMint === reference,
        "The selected market no longer matches this reference.",
      );
      return panel;
    },
    "Production pool details are unavailable. This does not affect approval.",
  );
  if (query.loading) return <Loading label="Reading production markets" />;
  if (!query.data)
    return <Notice>{query.error || "Sign in to view market research."}</Notice>;
  const p = query.data;
  return (
    <div className="stack">
      <p>
        Production Solana pools for {assets[index].reference}. These are
        separate from the devnet pools and the aggregate benchmark.
      </p>
      {p.pools.map((pool) => (
        <div className="market" key={pool.pool}>
          <h3>{pool.name}</h3>
          <code>{pool.pool}</code>
          <dl className="pairs">
            <div>
              <dt>Reserve in USD</dt>
              <dd>
                {pool.reserveUsd === null
                  ? "Unavailable"
                  : group(pool.reserveUsd)}
              </dd>
            </div>
            <div>
              <dt>Volume in USD · 24h</dt>
              <dd>
                {pool.volume24hUsd === null
                  ? "Unavailable"
                  : group(pool.volume24hUsd)}
              </dd>
            </div>
          </dl>
        </div>
      ))}
      <Disclosure title="Hourly activity for the selected pool">
        <code>{p.selectedPool}</code>
        <div
          className="table-wrap"
          tabIndex={0}
          role="region"
          aria-label="Hourly data"
        >
          <table>
            <thead>
              <tr>
                {["UTC", "Open", "High", "Low", "Close", "Volume"].map((v) => (
                  <th key={v}>{v}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {p.hourly.map((h) => (
                <tr key={h.unixSeconds}>
                  <th>{moment(h.unixSeconds * 1000)}</th>
                  {[h.open, h.high, h.low, h.close, h.volumeUsd].map((v, i) => (
                    <td key={i}>{group(v)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="help">
          USD prices and volume. Gaps can reflect sparse activity.
        </p>
      </Disclosure>
      <p className="help">Fetched {moment(p.fetchedAt)}</p>
      <Credit />
    </div>
  );
}
export function ReferencePanel({
  values,
}: {
  values: StoredReferenceObservation[];
}) {
  const [requested, setRequested] = useState<SourceIndex | null>(null);
  return (
    <>
      <Disclosure title="How benchmarks are calculated">
        <p>
          Each reference tracks a production token’s aggregate USD price
          relative to its launch price. One test token started at one benchmark
          unit. This series helps compare plans and suggest floors.
        </p>
        <p>
          A benchmark does not determine your devnet payout. Approved floors
          stay fixed.
        </p>
        {SOURCE_INDICES.map((i) => {
          const q = values[i];
          return (
            <div className="market" key={q.sourceMint}>
              <div className="row between wrap">
                <strong>
                  {assets[i].short} · {assets[i].reference}
                </strong>
                <button
                  type="button"
                  className="text-link"
                  onClick={() => setRequested(i)}
                >
                  <ChartNoAxesColumn />
                  Production pools
                </button>
              </div>
              <dl className="pairs">
                <div>
                  <dt>Reference price</dt>
                  <dd>{group(q.priceUsdDecimal)} USD</dd>
                </div>
                <div>
                  <dt>Fixed factor</dt>
                  <dd>
                    {q.factorNum}/{q.factorDen}
                  </dd>
                </div>
                <div>
                  <dt>Provider updated</dt>
                  <dd>{moment(q.providerUpdatedAt * 1000)}</dd>
                </div>
                <div>
                  <dt>Fetched</dt>
                  <dd>{moment(q.fetchedAt)}</dd>
                </div>
                <div>
                  <dt>Reference mint</dt>
                  <dd>
                    <code>{q.referenceMint}</code>
                  </dd>
                </div>
              </dl>
            </div>
          );
        })}
        <div className="help">
          Mapping {values[0].mappingVersion} · {values[0].endpoint}
        </div>
        <a
          className="text-link"
          href="https://www.coingecko.com/en/api"
          target="_blank"
          rel="noopener noreferrer"
        >
          Data provided by CoinGecko
          <ArrowUpRight />
        </a>
      </Disclosure>
      {requested !== null && (
        <Dialog
          title={assets[requested].reference + " market research"}
          close={() => setRequested(null)}
        >
          <Research
            index={requested}
            reference={values[requested].referenceMint}
          />
        </Dialog>
      )}
    </>
  );
}
