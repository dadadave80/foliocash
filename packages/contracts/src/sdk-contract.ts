import type {
  AddressString,
  U64String,
  SourceIndex,
  RegistryView,
  MandateView,
  CreateMandateParams,
  ExecuteBatchParams,
} from "./domain";

export type AccountMeta = {
  address: AddressString;
  writable: boolean;
  signer: boolean;
};
export type InstructionPlan = {
  programAddress: AddressString;
  accounts: AccountMeta[];
  data: Uint8Array;
};
export type ReadOptions = {
  commitment: "confirmed" | "finalized";
  minContextSlot?: U64String;
};
export type AccountRead = {
  address: AddressString;
  owner: AddressString;
  lamports: U64String;
  executable: boolean;
  data: Uint8Array;
  contextSlot: U64String;
};
export interface RpcReader {
  getAccount(
    address: AddressString,
    options?: ReadOptions,
  ): Promise<AccountRead | null>;
}

export interface FolioCashSdk {
  deriveMandateAddress(
    program: AddressString,
    owner: AddressString,
    nonceHex: string,
  ): AddressString;
  decodeMandate(address: AddressString, data: Uint8Array): MandateView;
  buildCreateAndFundInstruction(
    registry: RegistryView,
    p: CreateMandateParams,
  ): InstructionPlan;
  buildExecuteBatchInstruction(
    registry: RegistryView,
    mandate: MandateView,
    p: ExecuteBatchParams,
  ): InstructionPlan;
  buildCancelInstruction(mandate: MandateView): InstructionPlan;
  buildRecoverInstruction(
    registry: RegistryView,
    mandate: MandateView,
    sourceIndex: SourceIndex,
    closeEmpty: boolean,
  ): InstructionPlan;
  buildInitializeRegistryInstruction(
    registry: RegistryView,
    bootstrap: AddressString,
  ): InstructionPlan;
  readMandate(
    rpc: RpcReader,
    address: AddressString,
    options?: ReadOptions,
  ): Promise<MandateView | null>;
}
