import {
  AddressSchema,
  ATA_PROGRAM,
  CPMM_AUTHORITY,
  CPMM_PROGRAM,
  DevnetConfigSchema,
  MandateViewSchema,
  RegistryViewSchema,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  U64Schema,
  decodeMandate,
  decodeRegistry,
  distinct,
  registryRoles,
  verifyRegistryHash,
  type AccountRead,
  type DevnetConfig,
  type MandateView,
  type ReadOptions,
  type RegistryView,
  type RpcReader,
} from "@foliocash/contracts";
import { base58 } from "@scure/base";
import {
  cpmmAuthorityPda,
  deriveAta,
  mandatePda,
  registryPda,
} from "./addresses";
import { invariant } from "./errors";

export type MultipleAccounts = {
  /** Start of the underlying read when an adapter shares one result inside a pass. */
  readStartedAt?: number;
  contextSlot: string;
  accounts: (AccountRead | null)[];
};
export interface MultiAccountReader {
  assertDevnet(): Promise<void>;
  getMultipleAccounts(
    addresses: readonly string[],
    options?: ReadOptions,
  ): Promise<MultipleAccounts>;
}

export function verifyRegistry(registry: RegistryView): RegistryView {
  const r = RegistryViewSchema.parse(registry);
  const canonical = registryPda(r.programAddress);
  invariant(
    r.address === canonical.address && r.bump === canonical.bump,
    "INVALID_BINDING",
    "Registry PDA mismatch",
  );
  invariant(
    cpmmAuthorityPda().address === r.cpmmAuthority,
    "INVALID_BINDING",
    "Pool authority mismatch",
  );
  invariant(
    verifyRegistryHash(r),
    "INVALID_BINDING",
    "Registry payload hash mismatch",
  );
  return r;
}

/** Only identity roles may coincide. Reserve, ATA, PDA and program aliases are forbidden. */
export function verifyParticipantRoles(
  registry: RegistryView,
  mandate: string,
  owner: string,
  planner: string,
  recipient: string,
) {
  const keys = [
    ...registryRoles(registry),
    registry.programAddress,
    registry.address,
    mandate,
    ...new Set([owner, planner, recipient]),
    deriveAta(recipient, registry.settlementMint),
    ...registry.sources.flatMap((s) => [
      deriveAta(owner, s.mint),
      deriveAta(mandate, s.mint),
    ]),
  ];
  invariant(distinct(keys), "INVALID_BINDING", "Forbidden protocol role alias");
}

export function verifyMandate(
  mandate: MandateView,
  registry?: RegistryView,
): MandateView {
  const m = MandateViewSchema.parse(mandate);
  const canonical = mandatePda(m.programAddress, m.owner, m.nonceHex);
  invariant(
    m.address === canonical.address && m.bump === canonical.bump,
    "INVALID_BINDING",
    "Mandate PDA mismatch",
  );
  invariant(
    m.registryAddress === registryPda(m.programAddress).address,
    "INVALID_BINDING",
    "Stored registry PDA mismatch",
  );
  invariant(
    distinct([
      m.address,
      m.programAddress,
      m.registryAddress,
      m.recipientAta,
      ...new Set([m.owner, m.planner, m.recipient]),
      TOKEN_PROGRAM,
      ATA_PROGRAM,
      SYSTEM_PROGRAM,
      CPMM_PROGRAM,
      CPMM_AUTHORITY,
    ]),
    "INVALID_BINDING",
    "Forbidden mandate role alias",
  );
  if (registry) {
    const r = verifyRegistry(registry);
    invariant(
      m.programAddress === r.programAddress &&
        m.registryAddress === r.address &&
        m.registryHash === r.registryHash,
      "INVALID_BINDING",
      "Mandate belongs to a different deployment",
    );
    invariant(
      m.recipientAta === deriveAta(m.recipient, r.settlementMint),
      "INVALID_BINDING",
      "Recipient ATA mismatch",
    );
    verifyParticipantRoles(r, m.address, m.owner, m.planner, m.recipient);
  }
  return m;
}

export function checkAccountRead(
  a: AccountRead,
  address: string,
  minContextSlot?: string,
) {
  invariant(
    a.address === AddressSchema.parse(address) &&
      a.data instanceof Uint8Array &&
      typeof a.executable === "boolean" &&
      AddressSchema.safeParse(a.owner).success &&
      U64Schema.safeParse(a.lamports).success &&
      U64Schema.safeParse(a.contextSlot).success,
    "INVALID_ACCOUNT",
    "Account does not match the read request",
  );
  if (minContextSlot !== undefined)
    invariant(
      BigInt(a.contextSlot) >= BigInt(U64Schema.parse(minContextSlot)),
      "INVALID_ACCOUNT",
      "Stale account context",
    );
}

export function verifyMandateAccount(
  account: AccountRead,
  expectedAddress: string,
  registry?: RegistryView,
): MandateView {
  checkAccountRead(account, expectedAddress);
  invariant(
    !account.executable,
    "INVALID_ACCOUNT",
    "Unexpected executable mandate",
  );
  const m = decodeMandate(expectedAddress, account.data);
  invariant(
    account.owner === m.programAddress,
    "INVALID_ACCOUNT",
    "Mandate account owner mismatch",
  );
  return verifyMandate(m, registry);
}
export function verifyRegistryAccount(
  account: AccountRead,
  expectedAddress: string,
  expectedProgram?: string,
): RegistryView {
  checkAccountRead(account, expectedAddress);
  invariant(
    !account.executable,
    "INVALID_ACCOUNT",
    "Unexpected executable registry",
  );
  const r = decodeRegistry(expectedAddress, account.data);
  invariant(
    account.owner === r.programAddress &&
      (!expectedProgram || expectedProgram === account.owner),
    "INVALID_ACCOUNT",
    "Registry account owner mismatch",
  );
  return verifyRegistry(r);
}

export function checkReadOptions(options?: ReadOptions) {
  if (options === undefined) return;
  invariant(
    options !== null &&
      typeof options === "object" &&
      (options.commitment === "confirmed" ||
        options.commitment === "finalized") &&
      Object.keys(options).every(
        (x) => x === "commitment" || x === "minContextSlot",
      ),
    "INVALID_ARGUMENT",
    "Invalid account commitment",
  );
  if (options.minContextSlot !== undefined)
    U64Schema.parse(options.minContextSlot);
}
async function accountAt(
  rpc: RpcReader,
  address: string,
  options?: ReadOptions,
) {
  checkReadOptions(options);
  const account = await rpc.getAccount(AddressSchema.parse(address), options);
  if (account !== null)
    checkAccountRead(account, address, options?.minContextSlot);
  return account;
}
export async function readMandate(
  rpc: RpcReader,
  address: string,
  options?: ReadOptions,
): Promise<MandateView | null> {
  const account = await accountAt(rpc, address, options);
  return account === null ? null : verifyMandateAccount(account, address);
}
export async function readRegistry(
  rpc: RpcReader,
  address: string,
  options?: ReadOptions,
): Promise<RegistryView | null> {
  const account = await accountAt(rpc, address, options);
  return account === null ? null : verifyRegistryAccount(account, address);
}

function tokenData(account: AccountRead, address: string, size: number) {
  checkAccountRead(account, address);
  invariant(
    !account.executable &&
      account.owner === TOKEN_PROGRAM &&
      account.data.byteLength === size,
    "INVALID_ACCOUNT",
    "Expected exact legacy Token account",
  );
  return new DataView(
    account.data.buffer,
    account.data.byteOffset,
    account.data.byteLength,
  );
}
const pubkey = (d: Uint8Array, offset: number) =>
  base58.encode(d.subarray(offset, offset + 32));
export function validateMint(account: AccountRead, expectedMint: string) {
  const v = tokenData(account, expectedMint, 82);
  const hasAuthority = v.getUint32(0, true);
  invariant(
    hasAuthority <= 1 &&
      v.getUint8(44) === 6 &&
      v.getUint8(45) === 1 &&
      v.getUint32(46, true) === 0,
    "INVALID_ACCOUNT",
    "Mint must be initialized, six-decimal and free of freeze authority",
  );
  return {
    address: expectedMint,
    decimals: 6 as const,
    supply: v.getBigUint64(36, true).toString(),
    mintAuthority: hasAuthority === 1 ? pubkey(account.data, 4) : null,
  };
}
export type TokenBinding = { address: string; mint: string; authority: string };
export function validateTokenAccount(
  account: AccountRead,
  expected: TokenBinding,
) {
  const v = tokenData(account, expected.address, 165);
  invariant(
    pubkey(account.data, 0) === expected.mint &&
      pubkey(account.data, 32) === expected.authority,
    "INVALID_ACCOUNT",
    "Unexpected token mint or authority",
  );
  invariant(
    v.getUint32(72, true) === 0 &&
      v.getUint8(108) === 1 &&
      v.getUint32(109, true) === 0 &&
      v.getBigUint64(121, true) === 0n &&
      v.getUint32(129, true) === 0,
    "INVALID_ACCOUNT",
    "Expected initialized non-native token account without delegation or close authority",
  );
  return {
    address: expected.address,
    mint: expected.mint,
    authority: expected.authority,
    amount: v.getBigUint64(64, true).toString(),
  };
}

/** Verify custody identities without requiring a DEX or the planner to be up. */
export async function verifyDeployment(
  rpc: MultiAccountReader,
  config: DevnetConfig,
): Promise<RegistryView> {
  const r = verifyRegistry(DevnetConfigSchema.parse(config).registry);
  await rpc.assertDevnet();
  const mints = [r.settlementMint, ...r.sources.map((s) => s.mint)];
  const addresses = [
    r.programAddress,
    r.address,
    TOKEN_PROGRAM,
    ATA_PROGRAM,
    ...mints,
  ];
  const { accounts, contextSlot } = await rpc.getMultipleAccounts(addresses, {
    commitment: "confirmed",
  });
  invariant(
    accounts.length === addresses.length &&
      U64Schema.safeParse(contextSlot).success,
    "INVALID_ACCOUNT",
    "Incomplete deployment read",
  );
  const present = accounts.map((a, i) => {
    invariant(
      a && a.contextSlot === contextSlot,
      "INVALID_ACCOUNT",
      "Missing or inconsistent deployment account",
    );
    checkAccountRead(a, addresses[i]);
    return a;
  });
  invariant(
    present[0].executable && present[2].executable && present[3].executable,
    "INVALID_ACCOUNT",
    "Deployment program is unavailable",
  );
  const actual = verifyRegistryAccount(present[1], r.address, r.programAddress);
  invariant(
    actual.registryHash === r.registryHash,
    "INVALID_BINDING",
    "Local registry differs from chain",
  );
  mints.forEach((mint, i) => validateMint(present[4 + i], mint));
  return r;
}
