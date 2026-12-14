import { base58 } from "@scure/base";
import { z } from "zod";

export const U64_MAX = (1n << 64n) - 1n;
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const CPMM_PROGRAM = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
export const CPMM_AUTHORITY = "CXniRufdq5xL8t8jZAPxsPZDpuudwuJSPWnbcD5Y5Nxq";
export const DEVNET_GENESIS_HASH =
  "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const SOURCE_INDICES = [0, 1, 2] as const;
export type SourceIndex = (typeof SOURCE_INDICES)[number];
export type Triple<T> = [T, T, T];
export const triple = <T extends z.ZodType>(schema: T) =>
  z.tuple([schema, schema, schema]);
export const SourceIndexSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
]);
function encoded(bytes: number) {
  return z
    .string()
    .min(bytes)
    .max(Math.ceil(bytes * 1.37))
    .refine((x) => {
      try {
        return x.length <= bytes * 2 && base58.decode(x).length === bytes;
      } catch {
        return false;
      }
    }, "Invalid base58 length");
}
export const AddressSchema = encoded(32);
export const SignatureSchema = encoded(64);
export const HashSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const NonceSchema = z.string().regex(/^[0-9a-f]{32}$/);
export const U64Schema = z
  .string()
  .refine(
    (x) => /^(?:0|[1-9][0-9]{0,19})$/.test(x) && BigInt(x) <= U64_MAX,
    "Expected canonical u64",
  );
export const PositiveU64Schema = U64Schema.refine(
  (x) => x !== "0",
  "Expected positive amount",
);
export const I64Schema = z
  .string()
  .refine(
    (x) =>
      /^(?:0|-?[1-9][0-9]{0,18})$/.test(x) &&
      BigInt(x) >= -(1n << 63n) &&
      BigInt(x) < 1n << 63n,
    "Expected canonical i64",
  );
export const PolicyModeSchema = z.enum(["patient", "complete_only"]);
export const ExecutionKindSchema = z.enum(["partial", "complete"]);
export const LifecycleSchema = z.enum(["active", "completed", "cancelled"]);
export const FloorRatioSchema = z.strictObject({
  num: U64Schema,
  den: PositiveU64Schema,
});
export const MandateTermsSchema = z
  .strictObject({
    target: PositiveU64Schema,
    surplus: U64Schema,
    expiresAtUnixSeconds: I64Schema,
    mode: PolicyModeSchema,
    caps: triple(U64Schema),
    floors: triple(FloorRatioSchema),
  })
  .refine((t) => t.caps.some((x) => x !== "0"), "No permitted inventory")
  .refine(
    (t) =>
      t.caps.every((x, i) =>
        x === "0"
          ? t.floors[i].num === "0" && t.floors[i].den === "1"
          : t.floors[i].num !== "0",
      ),
    "Invalid protected or eligible floor",
  )
  .refine((t) => sumFits(t.target, t.surplus), "target + surplus overflows");
function sumFits(a: string, b: string) {
  return (
    U64Schema.safeParse(a).success &&
    U64Schema.safeParse(b).success &&
    BigInt(a) + BigInt(b) <= U64_MAX
  );
}
export const CreateMandateParamsSchema = z.strictObject({
  owner: AddressSchema,
  planner: AddressSchema,
  recipient: AddressSchema,
  nonceHex: NonceSchema,
  terms: MandateTermsSchema,
});
export const ExecutionLegSchema = z.strictObject({
  sourceIndex: SourceIndexSchema,
  amountIn: PositiveU64Schema,
  minOut: U64Schema,
});
export const LegsSchema = z
  .array(ExecutionLegSchema)
  .min(1)
  .max(3)
  .refine(
    (legs) => new Set(legs.map((l) => l.sourceIndex)).size === legs.length,
    "Duplicate source",
  );
export const ExecuteBatchParamsSchema = z.strictObject({
  expectedSequence: U64Schema,
  validUntilSlot: U64Schema,
  kind: ExecutionKindSchema,
  legs: LegsSchema,
});
const bump = z.int().min(0).max(255);
export const AccountingSchema = z.strictObject({
  raised: U64Schema,
  spent: triple(U64Schema),
  sequence: U64Schema,
  lifecycle: LifecycleSchema,
});
export const MandateViewSchema = z
  .strictObject({
    ...CreateMandateParamsSchema.shape,
    address: AddressSchema,
    programAddress: AddressSchema,
    bump,
    recipientAta: AddressSchema,
    registryAddress: AddressSchema,
    registryHash: HashSchema,
    accounting: AccountingSchema,
  })
  .refine((m) => {
    const a = m.accounting,
      t = m.terms;
    if (
      !AccountingSchema.safeParse(a).success ||
      !MandateTermsSchema.safeParse(t).success
    )
      return false;
    return (
      BigInt(a.raised) <= BigInt(t.target) + BigInt(t.surplus) &&
      a.spent.every((x, i) => BigInt(x) <= BigInt(t.caps[i])) &&
      (a.lifecycle === "completed") === BigInt(a.raised) >= BigInt(t.target)
    );
  }, "Inconsistent accounting");
export const RegistrySourceSchema = z.strictObject({
  mint: AddressSchema,
  decimals: z.literal(6),
  pool: AddressSchema,
  ammConfig: AddressSchema,
  sourceVault: AddressSchema,
  settlementVault: AddressSchema,
  observation: AddressSchema,
  sourceTokenIndex: z.union([z.literal(0), z.literal(1)]),
});
const payloadShape = {
  version: z.literal(1),
  network: z.literal("devnet"),
  tokenProgram: z.literal(TOKEN_PROGRAM),
  associatedTokenProgram: z.literal(ATA_PROGRAM),
  cpmmProgram: z.literal(CPMM_PROGRAM),
  cpmmAuthority: z.literal(CPMM_AUTHORITY),
  settlementMint: AddressSchema,
  settlementDecimals: z.literal(6),
  sources: triple(RegistrySourceSchema),
};
type Roles = {
  sources: z.infer<typeof RegistrySourceSchema>[];
  settlementMint: string;
};
export function registryRoles(r: Roles) {
  return [
    TOKEN_PROGRAM,
    ATA_PROGRAM,
    SYSTEM_PROGRAM,
    CPMM_PROGRAM,
    CPMM_AUTHORITY,
    r.settlementMint,
    ...r.sources.flatMap((s) => [
      s.mint,
      s.pool,
      s.sourceVault,
      s.settlementVault,
      s.observation,
    ]),
    ...new Set(r.sources.map((s) => s.ammConfig)),
  ];
}
export function distinct(keys: string[]) {
  return new Set(keys).size === keys.length;
}
export const RegistryPayloadSchema = z
  .strictObject(payloadShape)
  .refine((r) => distinct(registryRoles(r)), "Forbidden registry alias");
export const RegistryViewSchema = z
  .strictObject({
    ...payloadShape,
    address: AddressSchema,
    programAddress: AddressSchema,
    bump,
    registryHash: HashSchema,
    clientMetadata: z
      .strictObject({
        lookupTableAddress: AddressSchema.optional(),
        label: z.string().min(1).max(100).optional(),
      })
      .optional(),
  })
  .refine(
    (r) =>
      distinct([
        ...registryRoles(r),
        r.address,
        r.programAddress,
        ...(r.clientMetadata?.lookupTableAddress
          ? [r.clientMetadata.lookupTableAddress]
          : []),
      ]),
    "Forbidden registry alias",
  );
export const DevnetConfigSchema = z
  .strictObject({
    genesisHash: z.literal(DEVNET_GENESIS_HASH),
    registry: RegistryViewSchema,
    planner: AddressSchema,
  })
  .refine(
    (c) =>
      ![
        ...registryRoles(c.registry),
        c.registry.address,
        c.registry.programAddress,
        c.registry.clientMetadata?.lookupTableAddress,
      ].includes(c.planner),
    "Planner aliases a protocol role",
  );
export type AddressString = string;
export type U64String = string;
export type PolicyMode = z.infer<typeof PolicyModeSchema>;
export type ExecutionKind = z.infer<typeof ExecutionKindSchema>;
export type Lifecycle = z.infer<typeof LifecycleSchema>;
export type FloorRatio = z.infer<typeof FloorRatioSchema>;
export type MandateTerms = z.infer<typeof MandateTermsSchema>;
export type CreateMandateParams = z.infer<typeof CreateMandateParamsSchema>;
export type ExecutionLeg = z.infer<typeof ExecutionLegSchema>;
export type ExecuteBatchParams = z.infer<typeof ExecuteBatchParamsSchema>;
export type Accounting = z.infer<typeof AccountingSchema>;
export type MandateView = z.infer<typeof MandateViewSchema>;
export type RegistrySource = z.infer<typeof RegistrySourceSchema>;
export type RegistryPayload = z.infer<typeof RegistryPayloadSchema>;
export type RegistryView = z.infer<typeof RegistryViewSchema>;
export type DevnetConfig = z.infer<typeof DevnetConfigSchema>;
