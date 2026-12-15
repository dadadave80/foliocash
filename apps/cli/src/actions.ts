import {
  type CreateMandateParams,
  type ExecuteBatchParams,
  type MandateView,
  type RegistryView,
  type SourceIndex,
  type QuoteSnapshot,
  type StoredReferenceObservation,
  type InstructionPlan,
} from "@foliocash/contracts";
import { sdk } from "@foliocash/sdk";

export type Action =
  | {
      kind: "create";
      registry: RegistryView;
      intent: CreateMandateParams;
      demo?: true;
    }
  | {
      kind: "execute";
      registry: RegistryView;
      mandate: MandateView;
      params: ExecuteBatchParams;
      snapshot: QuoteSnapshot;
      references: StoredReferenceObservation[];
    }
  | {
      kind: "stale-probe";
      registry: RegistryView;
      mandate: MandateView;
      params: ExecuteBatchParams;
    }
  | { kind: "cancel"; mandate: MandateView }
  | {
      kind: "recover";
      registry: RegistryView;
      mandate: MandateView;
      sourceIndex: SourceIndex;
      closeEmpty: boolean;
    };

export function instruction(a: Action): InstructionPlan {
  switch (a.kind) {
    case "create":
      return sdk.buildCreateAndFundInstruction(a.registry, a.intent);
    case "execute":
    case "stale-probe":
      return sdk.buildExecuteBatchInstruction(a.registry, a.mandate, a.params);
    case "cancel":
      return sdk.buildCancelInstruction(a.mandate);
    case "recover":
      return sdk.buildRecoverInstruction(
        a.registry,
        a.mandate,
        a.sourceIndex,
        a.closeEmpty,
      );
  }
}
export function addressOf(a: Action) {
  return a.kind === "create"
    ? sdk.deriveMandateAddress(
        a.registry.programAddress,
        a.intent.owner,
        a.intent.nonceHex,
      )
    : a.mandate.address;
}
export function operationId(a: Action) {
  const suffix =
    a.kind === "execute" || a.kind === "stale-probe"
      ? a.params.expectedSequence
      : a.kind === "recover"
        ? String(a.sourceIndex)
        : "";
  return [a.kind, addressOf(a), suffix].join("/");
}
export function ownerOf(a: Action) {
  return a.kind === "create" ? a.intent.owner : a.mandate.owner;
}
