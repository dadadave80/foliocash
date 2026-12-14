import {
  ATA_PROGRAM,
  AddressSchema,
  CPMM_AUTHORITY,
  CPMM_PROGRAM,
  CreateMandateParamsSchema,
  ExecuteBatchParamsSchema,
  SYSTEM_PROGRAM,
  SourceIndexSchema,
  TOKEN_PROGRAM,
  encodeCancel,
  encodeCreate,
  encodeExecute,
  encodeInitialize,
  encodeRecover,
  registryPayload,
  registryRoles,
  type AccountMeta,
  type CreateMandateParams,
  type ExecuteBatchParams,
  type InstructionPlan,
  type MandateView,
  type RegistryView,
  type SourceIndex,
} from "@foliocash/contracts";
import { deriveAta, deriveMandateAddress } from "./addresses";
import { invariant } from "./errors";
import {
  verifyMandate,
  verifyParticipantRoles,
  verifyRegistry,
} from "./reader";

const r = (address: string): AccountMeta => ({
  address,
  writable: false,
  signer: false,
});
const w = (address: string): AccountMeta => ({
  address,
  writable: true,
  signer: false,
});
const signer = (address: string, writable = false): AccountMeta => ({
  address,
  writable,
  signer: true,
});

export function buildCreateAndFundInstruction(
  registry: RegistryView,
  params: CreateMandateParams,
): InstructionPlan {
  const v = verifyRegistry(registry);
  const { owner, planner, recipient, terms, nonceHex } =
    CreateMandateParamsSchema.parse(params);
  const mandate = deriveMandateAddress(v.programAddress, owner, nonceHex);
  verifyParticipantRoles(v, mandate, owner, planner, recipient);
  return {
    programAddress: v.programAddress,
    data: encodeCreate({ nonceHex, terms }),
    accounts: [
      signer(owner, true),
      r(planner),
      r(recipient),
      r(v.address),
      w(mandate),
      r(v.settlementMint),
      w(deriveAta(recipient, v.settlementMint)),
      r(TOKEN_PROGRAM),
      r(ATA_PROGRAM),
      r(SYSTEM_PROGRAM),
      ...v.sources.flatMap(({ mint }) => [
        r(mint),
        w(deriveAta(owner, mint)),
        w(deriveAta(mandate, mint)),
      ]),
    ],
  };
}

/** The builder does not substitute fresh terms for a signed or intentionally stale request. */
export function buildExecuteBatchInstruction(
  registry: RegistryView,
  mandate: MandateView,
  params: ExecuteBatchParams,
): InstructionPlan {
  const m = verifyMandate(mandate, registry);
  const p = ExecuteBatchParamsSchema.parse(params);
  return {
    programAddress: m.programAddress,
    data: encodeExecute(p),
    accounts: [
      signer(m.planner),
      r(m.registryAddress),
      w(m.address),
      w(m.recipientAta),
      r(TOKEN_PROGRAM),
      r(CPMM_PROGRAM),
      r(CPMM_AUTHORITY),
      r(registry.settlementMint),
      ...p.legs.flatMap(({ sourceIndex }) => {
        const s = registry.sources[sourceIndex];
        return [
          r(s.mint),
          w(deriveAta(m.address, s.mint)),
          w(s.pool),
          r(s.ammConfig),
          w(s.sourceVault),
          w(s.settlementVault),
          w(s.observation),
        ];
      }),
    ],
  };
}

export function buildCancelInstruction(mandate: MandateView): InstructionPlan {
  const m = verifyMandate(mandate);
  return {
    programAddress: m.programAddress,
    data: encodeCancel(),
    accounts: [signer(m.owner), w(m.address)],
  };
}

export function buildRecoverInstruction(
  registry: RegistryView,
  mandate: MandateView,
  sourceIndex: SourceIndex,
  closeEmpty: boolean,
): InstructionPlan {
  const m = verifyMandate(mandate, registry);
  const mint = registry.sources[SourceIndexSchema.parse(sourceIndex)].mint;
  return {
    programAddress: m.programAddress,
    data: encodeRecover(sourceIndex, closeEmpty),
    accounts: [
      signer(m.owner, true),
      r(m.registryAddress),
      r(m.address),
      r(mint),
      w(deriveAta(m.address, mint)),
      w(deriveAta(m.owner, mint)),
      r(TOKEN_PROGRAM),
      r(ATA_PROGRAM),
      r(SYSTEM_PROGRAM),
    ],
  };
}

export function buildInitializeRegistryInstruction(
  registry: RegistryView,
  bootstrap: string,
): InstructionPlan {
  const v = verifyRegistry(registry);
  AddressSchema.parse(bootstrap);
  invariant(
    ![v.programAddress, v.address, ...registryRoles(v)].includes(bootstrap),
    "INVALID_BINDING",
    "Bootstrap signer aliases registry data",
  );
  return {
    programAddress: v.programAddress,
    data: encodeInitialize(registryPayload(v)),
    accounts: [
      signer(bootstrap, true),
      w(v.address),
      r(SYSTEM_PROGRAM),
      r(TOKEN_PROGRAM),
      r(ATA_PROGRAM),
      r(CPMM_PROGRAM),
      r(CPMM_AUTHORITY),
      r(v.settlementMint),
      ...v.sources.flatMap((s) => [
        r(s.mint),
        r(s.pool),
        r(s.ammConfig),
        r(s.sourceVault),
        r(s.settlementVault),
        r(s.observation),
      ]),
    ],
  };
}
