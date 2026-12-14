import {
  AddressSchema,
  DecimalSchema,
  HashSchema,
  ReferenceObservationSchema,
  SOURCE_INDICES,
  StoredReferenceObservationSchema,
  U64Schema,
  U64_MAX,
  distinct,
  triple,
  type FloorRatio,
  type ReferenceObservation,
  type StoredReferenceObservation,
  type Triple,
} from "@foliocash/contracts";
import { z } from "zod";
import type { BenchmarkManifest, LaunchPrice, ReferenceSeries } from "../types";
import {
  displayDecimal,
  parseDecimal,
  plainDecimal,
  reduce,
  type Ratio,
} from "./decimal";
import {
  digest,
  PlannerError,
  REFERENCES,
  requireFreshPrice,
  TOKEN_PRICE_ENDPOINT,
} from "./provenance";

const launchPriceSchema = z.strictObject({
  referenceMint: AddressSchema,
  priceUsdDecimal: DecimalSchema.refine((p) => /[1-9]/.test(p)),
  rawPrice: z.string().min(1).max(256),
  providerUpdatedAt: z.int().positive(),
  fetchedAt: z.int().positive(),
  endpoint: z.literal(TOKEN_PRICE_ENDPOINT),
});
const sourceSchema = z.strictObject({
  sourceMint: AddressSchema,
  sourceDecimals: z.literal(6),
  referenceSymbol: z.string(),
  referenceId: z.string(),
  referenceDecimals: z.int(),
  factorNum: ReferenceObservationSchema.shape.factorNum,
  factorDen: ReferenceObservationSchema.shape.factorDen,
  launch: launchPriceSchema,
});
const manifestSchema = z.strictObject({
  version: z.literal(1),
  network: z.literal("devnet"),
  referenceNetwork: z.literal("solana"),
  scale: z.literal("1"),
  mappingVersion: HashSchema,
  sources: triple(sourceSchema),
});

function mismatch(): never {
  throw new PlannerError(
    "MAPPING_MISMATCH",
    "Expected one fixed launch mapping for each registered source in A, B, C order.",
  );
}
function checkMintOrder(sourceMints: readonly string[]) {
  if (
    sourceMints.length !== 3 ||
    !distinct([...sourceMints, ...REFERENCES.map((r) => r.mint)]) ||
    sourceMints.some((m) => !AddressSchema.safeParse(m).success)
  )
    mismatch();
}
function pricesInOrder(
  prices: readonly LaunchPrice[],
  now?: number,
): Triple<LaunchPrice> {
  const rows = triple(launchPriceSchema).safeParse(prices);
  if (!rows.success) mismatch();
  for (const i of SOURCE_INDICES) {
    const p = rows.data[i];
    if (
      p.referenceMint !== REFERENCES[i].mint ||
      p.fetchedAt !== rows.data[0].fetchedAt ||
      plainDecimal(p.rawPrice) !== p.priceUsdDecimal
    )
      mismatch();
    requireFreshPrice(p.providerUpdatedAt, p.fetchedAt, now ?? p.fetchedAt);
  }
  return rows.data;
}

function build(
  sourceMints: readonly string[],
  prices: Triple<LaunchPrice>,
): BenchmarkManifest {
  checkMintOrder(sourceMints);
  const raw = SOURCE_INDICES.map((i) => {
    const { num, den } = parseDecimal(prices[i].priceUsdDecimal);
    return {
      sourceMint: sourceMints[i],
      sourceDecimals: 6,
      referenceSymbol: REFERENCES[i].symbol,
      referenceId: REFERENCES[i].id,
      referenceDecimals: REFERENCES[i].decimals,
      factorNum: String(den),
      factorDen: String(num),
      launch: prices[i],
    };
  });
  const parsed = triple(sourceSchema).safeParse(raw);
  if (!parsed.success) mismatch();
  return {
    version: 1,
    network: "devnet",
    referenceNetwork: "solana",
    scale: "1",
    mappingVersion: digest(parsed.data),
    sources: parsed.data,
  };
}

/** Call once at launch with prices from the same fresh aggregate response. */
export function createBenchmarks(
  sourceMints: readonly string[],
  prices: readonly LaunchPrice[],
  now = Date.now(),
): BenchmarkManifest {
  return build(sourceMints, pricesInOrder(prices, now));
}

/** Reproduce the original reciprocal factors and mapping hash without rebasing them. */
export function parseBenchmarks(
  raw: unknown,
  sourceMints?: readonly string[],
): BenchmarkManifest {
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) mismatch();
  const m = parsed.data;
  const expected = build(
    sourceMints ?? m.sources.map((s) => s.sourceMint),
    pricesInOrder(m.sources.map((s) => s.launch)),
  );
  if (
    m.mappingVersion !== expected.mappingVersion ||
    digest(m.sources) !== expected.mappingVersion
  )
    mismatch();
  return expected;
}

export function observePrices(
  manifest: BenchmarkManifest,
  prices: readonly LaunchPrice[],
  now = Date.now(),
): ReferenceSeries {
  const m = parseBenchmarks(manifest);
  const rows = pricesInOrder(prices, now);
  return triple(StoredReferenceObservationSchema).parse(
    SOURCE_INDICES.map((i) => {
      const p = rows[i],
        s = m.sources[i];
      if (
        p.providerUpdatedAt < s.launch.providerUpdatedAt ||
        p.fetchedAt < s.launch.fetchedAt
      )
        mismatch();
      const obs = ReferenceObservationSchema.parse({
        mappingVersion: m.mappingVersion,
        sourceMint: s.sourceMint,
        referenceMint: p.referenceMint,
        priceUsdDecimal: p.priceUsdDecimal,
        factorNum: s.factorNum,
        factorDen: s.factorDen,
        providerUpdatedAt: p.providerUpdatedAt,
        fetchedAt: p.fetchedAt,
        endpoint: p.endpoint,
      });
      return { ...obs, id: digest(obs) };
    }),
  );
}

export function checkReferences(
  refs: readonly StoredReferenceObservation[],
  sourceMints: readonly string[],
  now = Date.now(),
): ReferenceSeries {
  checkMintOrder(sourceMints);
  const parsed = triple(StoredReferenceObservationSchema).safeParse(refs);
  if (!parsed.success)
    throw new PlannerError(
      "REFERENCE_MISSING",
      "Three complete CoinGecko references are required.",
    );
  for (const i of SOURCE_INDICES) {
    const { id, ...obs } = parsed.data[i];
    if (
      obs.sourceMint !== sourceMints[i] ||
      obs.referenceMint !== REFERENCES[i].mint ||
      obs.endpoint !== TOKEN_PRICE_ENDPOINT ||
      obs.fetchedAt !== parsed.data[0].fetchedAt ||
      obs.mappingVersion !== parsed.data[0].mappingVersion ||
      !HashSchema.safeParse(obs.mappingVersion).success ||
      digest(obs) !== id
    )
      mismatch();
    requireFreshPrice(obs.providerUpdatedAt, obs.fetchedAt, now);
  }
  return parsed.data;
}

/** One whole devnet source is represented by a fixed number of whole reference units.
 * Production mint precision never enters this whole-token USD price conversion. */
export function benchmarkRate(obs: ReferenceObservation): Ratio {
  const p = parseDecimal(obs.priceUsdDecimal);
  if (
    !ReferenceObservationSchema.shape.factorNum.safeParse(obs.factorNum)
      .success ||
    !ReferenceObservationSchema.shape.factorDen.safeParse(obs.factorDen)
      .success ||
    p.num === 0n
  )
    mismatch();
  return reduce(p.num * BigInt(obs.factorNum), p.den * BigInt(obs.factorDen));
}

export function benchmarkValue(
  amountMinor: string,
  obs: ReferenceObservation,
): string {
  const r = benchmarkRate(obs);
  return displayDecimal({
    num: BigInt(U64Schema.parse(amountMinor)) * r.num,
    den: 1_000_000n * r.den,
  });
}

export function suggestedFloor(obs: ReferenceObservation): FloorRatio {
  const r = benchmarkRate(obs);
  let { num, den } = reduce(r.num * 95n, r.den * 100n);
  if (num > U64_MAX || den > U64_MAX) {
    // Only a suggestion. Choose the largest denominator that leaves room for
    // an upward-rounded numerator. Never round a signed or manually entered floor.
    const scale = num <= den ? U64_MAX : (U64_MAX * den) / num;
    if (!scale)
      throw new PlannerError(
        "DECIMAL_RANGE",
        "Suggested floor exceeds protocol precision.",
      );
    const product = num * scale;
    ({ num, den } = reduce(
      product / den + (product % den === 0n ? 0n : 1n),
      scale,
    ));
    if (num > U64_MAX)
      throw new PlannerError(
        "DECIMAL_RANGE",
        "Suggested floor exceeds protocol precision.",
      );
  }
  return { num: String(num), den: String(den) };
}
