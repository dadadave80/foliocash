/** Synthetic test-only identities. Never use these deterministic signers on any network. */
import { sha256 } from "@noble/hashes/sha2.js";
import { base58, hex } from "@scure/base";
import { Keypair, AddressLookupTableProgram } from "@solana/web3.js";
import {
  SOURCE_INDICES,
  TOKEN_PROGRAM,
  U64_MAX,
  registryRoles,
  type AccountRead,
  type CreateMandateParams,
  type ExecuteBatchParams,
  type MandateView,
  type RegistryView,
  type Triple,
  type RegistrySource,
} from "@foliocash/contracts";
import vectors from "../../../test-vectors/wire/v1.json";
import {
  decodeRegistry,
  deriveAta,
  mandatePda,
  registryPayloadHash,
  registryPayload,
  verifyLookupTableAccount,
} from "../src";

export const hashKey = (name: string) =>
  sha256(new TextEncoder().encode("foliocash/isolated-fixture/" + name));
export const key = (name: string) => base58.encode(hashKey(name));
export const signer = (name: string) =>
  Keypair.fromSeed(hashKey("signer/" + name));
export const owner = signer("owner"),
  planner = signer("planner"),
  recipient = signer("recipient"),
  payer = signer("payer"),
  bootstrap = signer("bootstrap");
export const blockhash = key("blockhash");
export function registry(separateConfigs = false) {
  const r = decodeRegistry(
    vectors.registry,
    hex.decode(vectors.accounts.registry),
  );
  if (separateConfigs) {
    r.sources = r.sources.map((s, i) => ({
      ...s,
      ammConfig: key("config-" + i),
    })) as Triple<RegistrySource>;
    r.registryHash = registryPayloadHash(registryPayload(r));
  }
  return r;
}
export const create: CreateMandateParams = {
  owner: owner.publicKey.toBase58(),
  planner: planner.publicKey.toBase58(),
  recipient: recipient.publicKey.toBase58(),
  nonceHex: "132435465768798a9bacbdcedfe00112",
  terms: {
    target: "750000000",
    surplus: "7500000",
    expiresAtUnixSeconds: "1818181818",
    mode: "patient",
    caps: ["500000000", "500000000", "500000000"],
    floors: [
      { num: "19", den: "20" },
      { num: "19", den: "20" },
      { num: "19", den: "20" },
    ],
  },
};
export function mandate(r = registry(), params = create): MandateView {
  return {
    ...params,
    ...mandatePda(r.programAddress, params.owner, params.nonceHex),
    programAddress: r.programAddress,
    registryAddress: r.address,
    registryHash: r.registryHash,
    recipientAta: deriveAta(params.recipient, r.settlementMint),
    accounting: {
      lifecycle: "active",
      raised: "0",
      spent: ["0", "0", "0"],
      sequence: "0",
    },
  };
}
export function execute(n = 3): ExecuteBatchParams {
  return {
    expectedSequence: "0",
    validUntilSlot: "309",
    kind: n === 1 ? "partial" : "complete",
    legs: SOURCE_INDICES.slice(0, n).map((i) => ({
      sourceIndex: i,
      amountIn: n === 2 ? "390000000" : "260000000",
      minOut: "250000000",
    })),
  };
}
export function account(
  address: string,
  data: Uint8Array,
  program: string = TOKEN_PROGRAM,
): AccountRead {
  return {
    address,
    data,
    owner: program,
    lamports: "5000000",
    contextSlot: "100",
    executable: false,
  };
}
export function lookupFixture(r: RegistryView) {
  // Shared launch table. No private wallet, mandate, payout or source-ATA keys.
  const keys = [r.address, ...registryRoles(r)];
  const data = new Uint8Array(56 + 32 * keys.length);
  const view = new DataView(data.buffer);
  view.setUint32(0, 1, true);
  view.setBigUint64(4, U64_MAX, true);
  view.setBigUint64(12, 30n, true);
  keys.forEach((k, i) => data.set(base58.decode(k), 56 + i * 32));
  return account(
    key("lookup-table"),
    data,
    AddressLookupTableProgram.programId.toBase58(),
  );
}
export function lookup(r: RegistryView) {
  const raw = lookupFixture(r);
  return verifyLookupTableAccount(raw, raw.address, [
    r.address,
    ...registryRoles(r),
  ]);
}
