import { PublicKey } from "@solana/web3.js";
import { hex } from "@scure/base";
import {
  AddressSchema,
  ATA_PROGRAM,
  CPMM_PROGRAM,
  NonceSchema,
  TOKEN_PROGRAM,
} from "@foliocash/contracts";

const bytes = (x: string) => new TextEncoder().encode(x);
const key = (x: string) => new PublicKey(AddressSchema.parse(x));
function pda(program: string, seeds: Uint8Array[]) {
  const [pk, bump] = PublicKey.findProgramAddressSync(seeds, key(program));
  return { address: pk.toBase58(), bump };
}

export function mandatePda(program: string, owner: string, nonceHex: string) {
  return pda(program, [
    bytes("mandate"),
    key(owner).toBytes(),
    hex.decode(NonceSchema.parse(nonceHex)),
  ]);
}
export function deriveMandateAddress(
  program: string,
  owner: string,
  nonceHex: string,
) {
  return mandatePda(program, owner, nonceHex).address;
}
export function registryPda(program: string) {
  return pda(program, [bytes("registry"), Uint8Array.of(1, 0)]);
}
export function deriveRegistryAddress(program: string) {
  return registryPda(program).address;
}
export function deriveAta(owner: string, mint: string) {
  return pda(ATA_PROGRAM, [
    key(owner).toBytes(),
    key(TOKEN_PROGRAM).toBytes(),
    key(mint).toBytes(),
  ]).address;
}
export function cpmmAuthorityPda() {
  return pda(CPMM_PROGRAM, [bytes("vault_and_lp_mint_auth_seed")]);
}
