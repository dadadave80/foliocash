import { base58, hex } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { z } from "zod";
import {
  AddressSchema,
  NonceSchema,
  MandateTermsSchema,
  MandateViewSchema,
  RegistryViewSchema,
  RegistryPayloadSchema,
  ExecuteBatchParamsSchema,
  SourceIndexSchema,
  SOURCE_INDICES,
  type RegistryPayload,
  type RegistryView,
  type MandateTerms,
  type MandateView,
  type ExecuteBatchParams,
  type ExecutionLeg,
  type Triple,
  type SourceIndex,
} from "./domain";

class Writer {
  private pos = 0;
  readonly data: Uint8Array;
  private readonly v: DataView;
  constructor(size: number) {
    this.data = new Uint8Array(size);
    this.v = new DataView(this.data.buffer);
  }
  byte(x: number) {
    this.v.setUint8(this.pos++, x);
  }
  u(x: string) {
    this.v.setBigUint64(this.pos, BigInt(x), true);
    this.pos += 8;
  }
  i(x: string) {
    this.v.setBigInt64(this.pos, BigInt(x), true);
    this.pos += 8;
  }
  bytes(x: Uint8Array) {
    this.data.set(x, this.pos);
    this.pos += x.length;
  }
  key(x: string) {
    this.bytes(base58.decode(x));
  }
  finish() {
    if (this.pos !== this.data.length) throw Error("Codec length");
    return this.data;
  }
}
class Reader {
  private pos = 0;
  private readonly v: DataView;
  constructor(private readonly data: Uint8Array) {
    this.v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  byte() {
    return this.v.getUint8(this.pos++);
  }
  expect(x: number) {
    if (this.byte() !== x) throw Error("Unexpected wire value");
  }
  u() {
    const x = this.v.getBigUint64(this.pos, true);
    this.pos += 8;
    return x.toString();
  }
  i() {
    const x = this.v.getBigInt64(this.pos, true);
    this.pos += 8;
    return x.toString();
  }
  bytes(n: number) {
    if (this.pos + n > this.data.length) throw Error("Truncated data");
    this.pos += n;
    return this.data.subarray(this.pos - n, this.pos);
  }
  key() {
    return base58.encode(this.bytes(32));
  }
  choice<const T extends readonly unknown[]>(choices: T): T[number] {
    const n = this.byte();
    if (n >= choices.length) throw Error("Invalid enum");
    return choices[n];
  }
  end() {
    if (this.pos !== this.data.length) throw Error("Trailing bytes");
  }
}
const modes = ["patient", "complete_only"] as const,
  kinds = ["partial", "complete"] as const;
const lifecycle = ["active", "completed", "cancelled"] as const;
const createFields = z.strictObject({
  nonceHex: NonceSchema,
  terms: MandateTermsSchema,
});
const recoverFields = z.strictObject({
  sourceIndex: SourceIndexSchema,
  closeEmpty: z.boolean(),
});
type CreateFields = z.infer<typeof createFields>;
function writeTerms(w: Writer, t: MandateTerms, create: boolean) {
  if (create) w.byte(modes.indexOf(t.mode));
  w.u(t.target);
  w.u(t.surplus);
  w.i(t.expiresAtUnixSeconds);
  if (!create) w.byte(modes.indexOf(t.mode));
  for (const i of SOURCE_INDICES) {
    w.u(t.caps[i]);
    w.u(t.floors[i].num);
    w.u(t.floors[i].den);
  }
}
function readTerms(r: Reader, create: boolean) {
  const before = create ? r.choice(modes) : undefined;
  const target = r.u(),
    surplus = r.u(),
    expiresAtUnixSeconds = r.i(),
    mode = before ?? r.choice(modes);
  const groups = SOURCE_INDICES.map(() => ({
    cap: r.u(),
    floor: { num: r.u(), den: r.u() },
  }));
  return MandateTermsSchema.parse({
    target,
    surplus,
    expiresAtUnixSeconds,
    mode,
    caps: groups.map((g) => g.cap),
    floors: groups.map((g) => g.floor),
  });
}
export function encodeRegistryPayload(x: RegistryPayload) {
  const p = RegistryPayloadSchema.parse(x),
    w = new Writer(747);
  w.bytes(Uint8Array.of(1, 0, 1, 3));
  for (const key of [
    p.tokenProgram,
    p.associatedTokenProgram,
    p.cpmmProgram,
    p.cpmmAuthority,
    p.settlementMint,
  ])
    w.key(key);
  w.byte(6);
  for (const s of p.sources) {
    w.key(s.mint);
    w.byte(6);
    for (const key of [
      s.pool,
      s.ammConfig,
      s.sourceVault,
      s.settlementVault,
      s.observation,
    ])
      w.key(key);
    w.byte(s.sourceTokenIndex);
  }
  return w.finish();
}
export function registryPayload(view: RegistryView): RegistryPayload {
  const { address, programAddress, registryHash, bump, clientMetadata, ...p } =
    RegistryViewSchema.parse(view);
  return p;
}
export function registryPayloadHash(p: RegistryPayload) {
  return hex.encode(sha256(encodeRegistryPayload(p)));
}
export function verifyRegistryHash(view: RegistryView) {
  return registryPayloadHash(registryPayload(view)) === view.registryHash;
}
export function decodeRegistryPayload(data: Uint8Array) {
  const r = new Reader(data);
  r.expect(1);
  r.expect(0);
  r.expect(1);
  r.expect(3);
  const p = RegistryPayloadSchema.parse({
    version: 1,
    network: "devnet",
    tokenProgram: r.key(),
    associatedTokenProgram: r.key(),
    cpmmProgram: r.key(),
    cpmmAuthority: r.key(),
    settlementMint: r.key(),
    settlementDecimals: r.byte(),
    sources: SOURCE_INDICES.map(() => ({
      mint: r.key(),
      decimals: r.byte(),
      pool: r.key(),
      ammConfig: r.key(),
      sourceVault: r.key(),
      settlementVault: r.key(),
      observation: r.key(),
      sourceTokenIndex: r.byte(),
    })),
  });
  r.end();
  return p;
}

export type WireInstruction =
  | { tag: "create"; params: CreateFields }
  | { tag: "execute"; params: ExecuteBatchParams }
  | { tag: "cancel" }
  | { tag: "recover"; sourceIndex: SourceIndex; closeEmpty: boolean }
  | { tag: "initialize"; payload: RegistryPayload };

export function encodeCreate(params: CreateFields) {
  const p = createFields.parse(params),
    w = new Writer(115);
  w.byte(0);
  w.byte(1);
  w.bytes(hex.decode(p.nonceHex));
  writeTerms(w, p.terms, true);
  return w.finish();
}
export function encodeExecute(params: ExecuteBatchParams) {
  const p = ExecuteBatchParamsSchema.parse(params),
    w = new Writer(20 + 17 * p.legs.length);
  w.byte(1);
  w.byte(1);
  w.u(p.expectedSequence);
  w.u(p.validUntilSlot);
  w.byte(kinds.indexOf(p.kind));
  w.byte(p.legs.length);
  for (const l of p.legs) {
    w.byte(l.sourceIndex);
    w.u(l.amountIn);
    w.u(l.minOut);
  }
  return w.finish();
}
export function encodeCancel() {
  return Uint8Array.of(2, 1);
}
export function encodeRecover(sourceIndex: SourceIndex, closeEmpty: boolean) {
  recoverFields.parse({ sourceIndex, closeEmpty });
  return Uint8Array.of(3, 1, sourceIndex, closeEmpty ? 1 : 0);
}
export function encodeInitialize(p: RegistryPayload) {
  const w = new Writer(749);
  w.byte(4);
  w.byte(1);
  w.bytes(encodeRegistryPayload(p));
  return w.finish();
}
export function decodeInstruction(data: Uint8Array): WireInstruction {
  const r = new Reader(data),
    tag = r.byte();
  r.expect(1);
  let out: WireInstruction;
  switch (tag) {
    case 0:
      out = {
        tag: "create",
        params: {
          nonceHex: hex.encode(r.bytes(16)),
          terms: readTerms(r, true),
        },
      };
      break;
    case 1: {
      const expectedSequence = r.u(),
        validUntilSlot = r.u(),
        kind = r.choice(kinds),
        n = r.byte();
      if (n < 1 || n > 3) throw Error("Invalid leg count");
      const legs: ExecutionLeg[] = [];
      for (let i = 0; i < n; i++)
        legs.push({
          sourceIndex: r.choice(SOURCE_INDICES),
          amountIn: r.u(),
          minOut: r.u(),
        });
      out = {
        tag: "execute",
        params: ExecuteBatchParamsSchema.parse({
          expectedSequence,
          validUntilSlot,
          kind,
          legs,
        }),
      };
      break;
    }
    case 2:
      out = { tag: "cancel" };
      break;
    case 3:
      out = {
        tag: "recover",
        sourceIndex: r.choice(SOURCE_INDICES),
        closeEmpty: r.choice([false, true] as const),
      };
      break;
    case 4:
      out = { tag: "initialize", payload: decodeRegistryPayload(r.bytes(747)) };
      break;
    default:
      throw Error("Unknown instruction");
  }
  r.end();
  return out;
}
function header(w: Writer, magic: string, bump: number) {
  w.bytes(new TextEncoder().encode(magic));
  w.byte(1);
  w.byte(bump);
}
function readHeader(r: Reader, magic: string) {
  for (const c of new TextEncoder().encode(magic)) r.expect(c);
  r.expect(1);
  return r.byte();
}
export function encodeRegistry(view: RegistryView) {
  const p = registryPayload(view),
    w = new Writer(821);
  header(w, "FLCREG01", view.bump);
  w.key(view.programAddress);
  w.bytes(hex.decode(view.registryHash));
  w.bytes(encodeRegistryPayload(p));
  return w.finish();
}
export function decodeRegistry(address: string, data: Uint8Array) {
  const r = new Reader(data),
    bump = readHeader(r, "FLCREG01"),
    programAddress = r.key(),
    registryHash = hex.encode(r.bytes(32));
  const p = decodeRegistryPayload(r.bytes(747));
  r.end();
  return RegistryViewSchema.parse({
    ...p,
    address,
    bump,
    programAddress,
    registryHash,
  });
}
export function encodeMandate(view: MandateView) {
  const m = MandateViewSchema.parse(view),
    w = new Writer(388);
  header(w, "FLCMAND1", m.bump);
  w.bytes(hex.decode(m.nonceHex));
  for (const key of [
    m.programAddress,
    m.owner,
    m.planner,
    m.recipient,
    m.recipientAta,
    m.registryAddress,
  ])
    w.key(key);
  w.bytes(hex.decode(m.registryHash));
  writeTerms(w, m.terms, false);
  w.u(m.accounting.raised);
  for (const amount of m.accounting.spent) w.u(amount);
  w.u(m.accounting.sequence);
  w.byte(lifecycle.indexOf(m.accounting.lifecycle));
  return w.finish();
}
export function decodeMandate(address: string, data: Uint8Array) {
  const r = new Reader(data);
  const m = MandateViewSchema.parse({
    address: AddressSchema.parse(address),
    bump: readHeader(r, "FLCMAND1"),
    nonceHex: hex.encode(r.bytes(16)),
    programAddress: r.key(),
    owner: r.key(),
    planner: r.key(),
    recipient: r.key(),
    recipientAta: r.key(),
    registryAddress: r.key(),
    registryHash: hex.encode(r.bytes(32)),
    terms: readTerms(r, false),
    accounting: {
      raised: r.u(),
      spent: SOURCE_INDICES.map(() => r.u()) as Triple<string>,
      sequence: r.u(),
      lifecycle: r.choice(lifecycle),
    },
  });
  r.end();
  return m;
}
