import { expect, test } from "bun:test";
import { hex } from "@scure/base";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { CPMM_AUTHORITY } from "@foliocash/contracts";
import v from "../../../test-vectors/wire/v1.json";
import {
  cpmmAuthorityPda,
  decodeInstruction,
  decodeMandate,
  decodeRegistry,
  deriveAta,
  deriveMandateAddress,
  deriveRegistryAddress,
  describeProgramError,
  encodeMandate,
  encodeRegistry,
  verifyMandate,
  verifyRegistry,
} from "../src";

test("SDK and Rust v1 golden bytes agree on PDAs and token owner, including off-curve mandate", () => {
  const r = verifyRegistry(
    decodeRegistry(v.registry, hex.decode(v.accounts.registry)),
  );
  expect(hex.encode(encodeRegistry(r))).toBe(v.accounts.registry);
  expect(deriveRegistryAddress(r.programAddress)).toBe(v.registry);
  expect(cpmmAuthorityPda()).toEqual({ address: CPMM_AUTHORITY, bump: 255 });
  for (const state of ["active", "completed", "cancelled"] as const) {
    const m = verifyMandate(
      decodeMandate(v.mandate, hex.decode(v.accounts[state])),
      r,
    );
    expect(deriveMandateAddress(m.programAddress, m.owner, m.nonceHex)).toBe(
      v.mandate,
    );
    expect(deriveAta(m.recipient, r.settlementMint)).toBe(m.recipientAta);
    const mint = r.sources[0].mint;
    expect(deriveAta(m.address, mint)).toBe(
      getAssociatedTokenAddressSync(
        new PublicKey(mint),
        new PublicKey(m.address),
        true,
      ).toBase58(),
    );
    expect(hex.encode(encodeMandate(m))).toBe(v.accounts[state]);
    expect(() =>
      deriveMandateAddress(m.programAddress, m.owner, m.nonceHex.toUpperCase()),
    ).toThrow();
  }
  for (const invalid of Object.values(v.invalid))
    expect(() => decodeInstruction(hex.decode(invalid))).toThrow();
});
test("foreign CPI custom codes never inherit FolioCash labels", () => {
  expect(describeProgramError(v.program, v.registry, 6110)).toBeUndefined();
  expect(describeProgramError(v.program, v.program, 6110)?.name).toBe(
    "StaleSequence",
  );
  expect(describeProgramError(v.program, v.program, 6170)).toBeUndefined();
});
