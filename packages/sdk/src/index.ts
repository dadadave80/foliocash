import type { FolioCashSdk } from "@foliocash/contracts";
import { deriveMandateAddress } from "./addresses";
import * as builders from "./builders";
import { decodeMandate } from "./codec";
import { readMandate } from "./reader";

export * from "./addresses";
export * from "./builders";
export * from "./codec";
export * from "./decimals";
export * from "./errors";
export * from "./reader";
export * from "./transaction";
export { isTransactionFailure } from "./transaction-error";
export { verifyRollbackTokens, type RollbackAction } from "./rollback";
export {
  DevnetRpc,
  isStaleRejection,
  parseRpcJson,
  type RpcOptions,
  type RpcFetch,
  type SignatureStatus,
  type LatestBlockhash,
  type SimulationResult,
} from "./rpc";
export type {
  FolioCashSdk,
  RpcReader,
  ReadOptions,
  AccountRead,
  InstructionPlan,
  ExecuteBatchParams,
  CreateMandateParams,
  MandateView,
  RegistryView,
  MandateTerms,
  ExecutionReceipt,
} from "@foliocash/contracts";

export const sdk = {
  deriveMandateAddress,
  decodeMandate,
  readMandate,
  ...builders,
} satisfies FolioCashSdk;

export * from "./receipts";
export { readFinalizedSales, FINALIZED_SALES_WINDOW } from "./history";
