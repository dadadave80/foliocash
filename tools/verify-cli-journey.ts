/** Public readback of this launch's independent demo. No signer, journal,
 * service or apply path. Generic clients use verifyCliJourney directly. */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  decodeInstruction,
  PositiveU64Schema,
  SignatureSchema,
  type MandateView,
  type RegistryView,
} from "@foliocash/contracts";
import {
  buildExecuteBatchInstruction,
  buildTransaction,
  decodeTransaction,
  deriveAta,
  DevnetRpc,
  readMandate,
  verifyMandate,
  verifySignedTransaction,
} from "@foliocash/sdk";
import { readLaunch } from "@foliocash/service-auth";
import { costsSchema } from "./bootstrap/audit";
import { ensure, json, sha } from "./evidence/files";
import { CliJourneyEvidenceSchema, verifyCliJourney } from "./evidence/journey";
import { cases } from "./program-tests/gate-input";
import {
  checkExecutionEffects,
  checkTrace,
  resultFor,
  type Confirmed,
} from "./program-tests/gate-evidence";

// Fixed to the reviewed historical operation. These values are not future
// rent quotes or permission to create a new mandate.
const approval =
  "b17b1a0d2c95e0365cfa04b88f05f13aad5176281b3ccc89ed40a2a1932b5d9b";
const payer = "5ocX3RcFhvLVurFWWyDcsWrQeSstC9xjkXS67whqugmG";
export const DemoRecord = CliJourneyEvidenceSchema.extend({
  stale: z.strictObject({
    signature: SignatureSchema,
    slot: PositiveU64Schema,
  }),
  intentSha256: z.literal(approval),
  ownerGrossLamports: PositiveU64Schema,
  relayerFeesLamports: PositiveU64Schema,
  ownerRefundLamports: PositiveU64Schema,
}).superRefine(({ cli, stale }, ctx) => {
  const refs = [
    cli.setup,
    cli.fills[0],
    stale,
    cli.cancellation,
    ...cli.recoveries,
  ];
  if (
    cli.relayer !== payer ||
    cli.setup.bytes !== 931 ||
    cli.fills[0].mandate !== cli.mandate ||
    cli.fills[0].kind !== "partial" ||
    cli.fills[0].sequenceBefore !== "0" ||
    cli.fills[0].sequenceAfter !== "1" ||
    cli.fills[0].raisedBefore !== "0" ||
    cli.fills[0].legs.length !== 1 ||
    cli.fills[0].legs[0].credit !== cli.fills[0].raisedAfter ||
    cli.fills[0].legs[0].sourceIndex === 2 ||
    BigInt(cli.fills[0].raisedAfter) >= 4000000n ||
    cli.maxAttemptFeeLamports !== "10000" ||
    !isDeepStrictEqual(
      cli.recoveries.map((x) => x.sourceIndex),
      [0, 1],
    ) ||
    new Set(refs.map((x) => x.signature)).size !== refs.length ||
    refs.some((x, i) => i > 0 && BigInt(x.slot) <= BigInt(refs[i - 1].slot))
  ) {
    ctx.addIssue({
      code: "custom",
      message: "Invalid demo chronology or signer",
    });
  }
});

export function checkDemoFile(raw: unknown, costs: unknown) {
  const record = DemoRecord.parse(raw);
  const c = costsSchema.parse(costs);
  const vaultRent = BigInt(c.ata),
    mandateRent = BigInt(c.mandate),
    ownerFee = BigInt(c.baseFee),
    executionFee = 2n * ownerFee;
  const cost = mandateRent + 3n * vaultRent + ownerFee;
  const gross = cost + 3n * ownerFee;
  ensure(
    BigInt(record.ownerGrossLamports) === gross &&
      gross <= 5880550n &&
      executionFee <= BigInt(record.cli.maxAttemptFeeLamports) &&
      BigInt(record.relayerFeesLamports) === 2n * executionFee &&
      BigInt(record.ownerRefundLamports) === 2n * vaultRent &&
      gross + 2n * executionFee <= 5900550n,
    "DEMO_BUDGET",
  );
  const leg = record.cli.fills[0].legs[0];
  ensure(
    BigInt(leg.credit) * 20n >= BigInt(leg.debit) * 19n &&
      record.cli.recoveries.every(
        ({ sourceIndex, returned }) =>
          BigInt(returned) +
            (sourceIndex === leg.sourceIndex ? BigInt(leg.debit) : 0n) ===
          3000000n,
      ),
    "DEMO_INVENTORY",
  );
  return {
    record,
    vaultRent,
    mandateRent,
    ownerFee,
    executionFee,
    cost,
    gross,
  };
}

export function checkDemoCosts(
  row: Pick<Confirmed["meta"], "preBalances" | "postBalances" | "fee">,
  keys: string[],
  expected: ReadonlyMap<string, bigint>,
  fee: bigint,
) {
  ensure(
    new Set(keys).size === keys.length &&
      keys.length === row.preBalances.length &&
      keys.length === row.postBalances.length &&
      BigInt(row.fee) === fee &&
      [...expected.keys()].every((k) => keys.includes(k)),
    "DEMO_NATIVE_LAYOUT",
  );
  for (const [i, key] of keys.entries()) {
    const change = expected.get(key) ?? 0n;
    const before = BigInt(row.preBalances[i]),
      after = BigInt(row.postBalances[i]);
    ensure(
      after - before === change &&
        (i === 0 ||
          change === 0n ||
          (change > 0n ? before === 0n : after === 0n)),
      "DEMO_NATIVE_EFFECT",
    );
  }
}

function approvedIntent(m: MandateView) {
  const { owner, planner, recipient, nonceHex, terms } = m;
  const { target, surplus, expiresAtUnixSeconds, mode, caps, floors } = terms;
  const data = {
    owner,
    planner,
    recipient,
    nonceHex,
    terms: {
      target,
      surplus,
      expiresAtUnixSeconds,
      mode,
      caps,
      floors: floors.map(({ num, den }) => ({ num, den })),
    },
  };
  ensure(sha(JSON.stringify(data, null, 2) + "\n") === approval, "DEMO_TERMS");
}

// Both transactions must carry the same economic instruction and two real
// signatures. The replay needs a fresh blockhash and still-valid deadline.
export async function checkDemoPair(
  tx: Confirmed[],
  m: MandateView,
  r: RegistryView,
  refs: { signature: string; slot: string }[],
) {
  let firstHash: string | undefined, firstTerms: unknown;
  ensure(tx.length === 2 && refs.length === 2, "DEMO_PAIR");
  for (const [i, t] of tx.entries()) {
    const bytes = Buffer.from(t.transaction[0], "base64");
    const { message } = decodeTransaction(bytes);
    const ix = message.compiledInstructions.at(-1);
    ensure(
      ix &&
        message.version === "legacy" &&
        message.recentBlockhash !== firstHash &&
        t.slot === refs[i].slot,
      "DEMO_BLOCKHASH",
    );
    const decoded = decodeInstruction(ix.data);
    ensure(decoded.tag === "execute", "DEMO_EXECUTE");
    const { validUntilSlot, ...terms } = decoded.params;
    ensure(
      terms.kind === "partial" &&
        terms.legs.length === 1 &&
        terms.expectedSequence === "0" &&
        BigInt(validUntilSlot) >= BigInt(t.slot) &&
        (!firstTerms || isDeepStrictEqual(firstTerms, terms)),
      "DEMO_STALE_TERMS",
    );
    const expected = buildTransaction({
      feePayer: payer,
      blockhash: message.recentBlockhash,
      instructions: [buildExecuteBatchInstruction(r, m, decoded.params)],
      computeUnitLimit: 400000,
      priorityFeeMicroLamports: 0n,
    });
    ensure(
      (await verifySignedTransaction(bytes, expected.message.serialize())) ===
        refs[i].signature,
      "DEMO_SIGNATURE",
    );
    checkTrace(cases[i], r.programAddress, t.meta.err, t.meta.logMessages);
    checkExecutionEffects(t.meta, bytes, m, r, decoded.params, payer);
    firstHash = message.recentBlockhash;
    firstTerms = terms;
  }
}

class HistoryReader extends DevnetRpc {
  private readonly finalized = new Map<string, unknown>();
  override async request(
    method: string,
    params: readonly unknown[] = [],
  ): Promise<unknown> {
    if (method !== "getTransaction") return super.request(method, params);
    const key = JSON.stringify(params);
    if (!this.finalized.has(key))
      this.finalized.set(key, await super.request(method, params));
    return this.finalized.get(key);
  }
}

export async function verifyDemo(url: string, raw: unknown) {
  const {
    config,
    budget,
    report: launch,
  } = await readLaunch(
    {
      FOLIOCASH_BOOTSTRAP_AUTHORITY: process.env.FOLIOCASH_BOOTSTRAP_AUTHORITY,
      FOLIOCASH_PROGRAM_ID: process.env.FOLIOCASH_PROGRAM_ID,
    },
    process.cwd(),
  );
  const {
    record: report,
    vaultRent,
    mandateRent,
    ownerFee,
    executionFee,
    cost,
    gross,
  } = checkDemoFile(raw, launch.costs);
  const { cli, stale, programAddress, version, registryHash, genesisHash } =
    report;
  const rpc = new HistoryReader(url);
  await verifyCliJourney(rpc, config, budget, {
    version,
    genesisHash,
    registryHash,
    programAddress,
    cli,
  });
  const r = config.registry;
  const mandate = await readMandate(rpc, cli.mandate, {
    commitment: "finalized",
    minContextSlot: cli.recoveries[1].slot,
  });
  ensure(mandate, "DEMO_MANDATE");
  const m = verifyMandate(mandate, r);
  approvedIntent(m);
  const vaults = r.sources.slice(0, 2).map((s) => deriveAta(m.address, s.mint));
  const deltas: Map<string, bigint>[] = [
    new Map([
      [m.owner, -cost],
      [m.address, mandateRent],
      [m.recipientAta, vaultRent],
      [vaults[0], vaultRent],
      [vaults[1], vaultRent],
    ]),
    new Map([[payer, -executionFee]]),
    new Map([[payer, -executionFee]]),
    new Map([[m.owner, -ownerFee]]),
    ...vaults.map(
      (a) =>
        new Map([
          [m.owner, vaultRent - ownerFee],
          [a, -vaultRent],
        ]),
    ),
  ];
  const refs = [
    cli.setup,
    cli.fills[0],
    stale,
    cli.cancellation,
    ...cli.recoveries,
  ];
  const tx: Confirmed[] = [];
  for (const [i, ref] of refs.entries()) {
    const t = await resultFor(rpc, ref.signature);
    ensure(t && t.slot === ref.slot, "DEMO_SLOT");
    const { message } = decodeTransaction(
      Buffer.from(t.transaction[0], "base64"),
    );
    const keys = message.staticAccountKeys.map((k) => k.toBase58());
    const execute = i === 1 || i === 2;
    ensure(keys[0] === (execute ? payer : m.owner), "DEMO_PAYER");
    checkDemoCosts(t.meta, keys, deltas[i], execute ? executionFee : ownerFee);
    tx.push(t);
  }
  await checkDemoPair(tx.slice(1, 3), m, r, refs.slice(1, 3));
  return {
    status: "finalized",
    mandate: m.address,
    recipient: m.recipient,
    credited: m.accounting.raised,
    staleCode: "6110",
    refundedLamports: report.ownerRefundLamports,
    grossLamports: String(gross + 2n * executionFee),
    transactions: refs.length,
  };
}

if (import.meta.main) {
  try {
    ensure(process.argv.length === 2, "INVALID_ARGUMENTS");
    console.log(
      JSON.stringify(
        await verifyDemo(
          process.env.SOLANA_RPC_URL ?? "",
          json("artifacts/devnet/cli.json"),
        ),
        null,
        2,
      ),
    );
  } catch (e) {
    const reason =
      e instanceof Error && /^[A-Z_]{4,60}$/.test(e.message)
        ? e.message
        : "INVALID_OR_UNAVAILABLE_HISTORY";
    console.error(JSON.stringify({ status: "blocked", reason }));
    process.exitCode = 1;
  }
}
