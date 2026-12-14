import {
  SOURCE_INDICES,
  type CreateMandateParams,
  type DevnetConfig,
} from "@foliocash/contracts";
import { deriveAta, deriveMandateAddress } from "@foliocash/sdk";
import { assets, deadline, ratioPreview, units } from "../lib/format";
import { Address } from "./Shell";
import { Disclosure, SourceName } from "./Common";

export function Terms({
  config,
  params,
  approval = false,
}: {
  config: DevnetConfig;
  params: CreateMandateParams;
  approval?: boolean;
}) {
  const { registry: r } = config;
  const { owner, recipient, planner, terms: t, nonceHex } = params;
  const mandate = deriveMandateAddress(r.programAddress, owner, nonceHex);
  return (
    <section className="panel inset stack">
      <h2>{approval ? "Proposed sale limits" : "Fixed sale limits"}</h2>
      <p>
        The full cap goes to a dedicated mandate vault. Protected assets stay in
        your wallet. Each sale must meet its minimum net rate.
      </p>
      <div>
        {SOURCE_INDICES.map((i) => {
          const floor = t.floors[i];
          const protectedAsset = t.caps[i] === "0";
          return (
            <div key={i} className="limit-review">
              <div className="row between wrap">
                <SourceName index={i} />
                {protectedAsset ? (
                  <span className="tag positive">Protected · 0 deposited</span>
                ) : (
                  <strong>
                    Up to {units(t.caps[i])} {assets[i].short}
                  </strong>
                )}
              </div>
              {!protectedAsset && (
                <div className="rate-line">
                  <span>
                    Min. {ratioPreview(floor)} Test USD per {assets[i].short}
                  </span>
                  <span>
                    Exact rate{" "}
                    <code>
                      {floor.num}/{floor.den}
                    </code>
                  </span>
                </div>
              )}
              <div className="help">
                Mint{" "}
                <Address
                  full
                  value={r.sources[i].mint}
                  label={assets[i].short + " mint"}
                />
              </div>
            </div>
          );
        })}
      </div>
      <dl className="pairs">
        <div>
          <dt>Mode</dt>
          <dd>
            {t.mode === "patient"
              ? "Patient · partial sales allowed"
              : "Complete only · full target per attempt"}
          </dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd>{deadline(t.expiresAtUnixSeconds)}</dd>
        </div>
        <div>
          <dt>Owner</dt>
          <dd>
            <Address full value={owner} label="owner" />
          </dd>
        </div>
        <div>
          <dt>Recipient</dt>
          <dd>
            <Address full value={recipient} label="recipient" />
          </dd>
        </div>
        <div>
          <dt>Authorized planner</dt>
          <dd>
            <Address full value={planner} label="planner" />
          </dd>
        </div>
        <div>
          <dt>Test USD mint</dt>
          <dd>
            <Address full value={r.settlementMint} label="settlement mint" />
          </dd>
        </div>
        <div>
          <dt>Recipient account</dt>
          <dd>
            <Address
              full
              value={deriveAta(recipient, r.settlementMint)}
              label="recipient token account"
            />
          </dd>
        </div>
      </dl>
      <Disclosure title="Program, markets and vault addresses">
        <dl className="pairs">
          <div>
            <dt>Program</dt>
            <dd>
              <Address full value={r.programAddress} label="program" />
            </dd>
          </div>
          <div>
            <dt>Mandate</dt>
            <dd>
              <Address full value={mandate} label="mandate" />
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
            <dt>Raydium CPMM</dt>
            <dd>
              <Address full value={r.cpmmProgram} label="pool program" />
            </dd>
          </div>
          {SOURCE_INDICES.map((i) => (
            <div key={i}>
              <dt>{assets[i].short} pool</dt>
              <dd>
                <Address full value={r.sources[i].pool} label="pool" />
              </dd>
            </div>
          ))}
          {SOURCE_INDICES.map((i) => (
            <div key={i}>
              <dt>{assets[i].short} vault</dt>
              <dd>
                <Address
                  full
                  value={deriveAta(mandate, r.sources[i].mint)}
                  label="vault"
                />
              </dd>
            </div>
          ))}
        </dl>
      </Disclosure>
    </section>
  );
}
