// Known fieldless variants from the pinned Solana RPC types. This client
// decodes JSON numbers as lossless decimal strings. An unknown or malformed
// result must leave the original signed identity pending for reconciliation.
const instructionErrors = new Set([
  "AccountAlreadyInitialized",
  "AccountBorrowFailed",
  "AccountBorrowOutstanding",
  "AccountDataSizeChanged",
  "AccountDataTooSmall",
  "AccountNotExecutable",
  "AccountNotRentExempt",
  "ArithmeticOverflow",
  "BorshIoError",
  "BuiltinProgramsMustConsumeComputeUnits",
  "CallDepth",
  "ComputationalBudgetExceeded",
  "DuplicateAccountIndex",
  "DuplicateAccountOutOfSync",
  "ExecutableAccountNotRentExempt",
  "ExecutableDataModified",
  "ExecutableLamportChange",
  "ExecutableModified",
  "ExternalAccountDataModified",
  "ExternalAccountLamportSpend",
  "GenericError",
  "IllegalOwner",
  "Immutable",
  "IncorrectAuthority",
  "IncorrectProgramId",
  "InsufficientFunds",
  "InvalidAccountData",
  "InvalidAccountOwner",
  "InvalidArgument",
  "InvalidError",
  "InvalidInstructionData",
  "InvalidRealloc",
  "InvalidSeeds",
  "MaxAccountsDataAllocationsExceeded",
  "MaxAccountsExceeded",
  "MaxInstructionTraceLengthExceeded",
  "MaxSeedLengthExceeded",
  "MissingAccount",
  "MissingRequiredSignature",
  "ModifiedProgramId",
  "NotEnoughAccountKeys",
  "PrivilegeEscalation",
  "ProgramEnvironmentSetupFailure",
  "ProgramFailedToCompile",
  "ProgramFailedToComplete",
  "ReadonlyDataModified",
  "ReadonlyLamportChange",
  "ReentrancyNotAllowed",
  "RentEpochModified",
  "UnbalancedInstruction",
  "UninitializedAccount",
  "UnsupportedProgramId",
  "UnsupportedSysvar",
]);
const transactionErrors = new Set([
  "AccountBorrowOutstanding",
  "AccountInUse",
  "AccountLoadedTwice",
  "AccountNotFound",
  "AddressLookupTableNotFound",
  "AlreadyProcessed",
  "BlockhashNotFound",
  "CallChainTooDeep",
  "ClusterMaintenance",
  "InsufficientFundsForFee",
  "InvalidAccountForFee",
  "InvalidAccountIndex",
  "InvalidAddressLookupTableData",
  "InvalidAddressLookupTableIndex",
  "InvalidAddressLookupTableOwner",
  "InvalidLoadedAccountsDataSizeLimit",
  "InvalidProgramForExecution",
  "InvalidRentPayingAccount",
  "InvalidWritableAccount",
  "MaxLoadedAccountsDataSizeExceeded",
  "MissingSignatureForFee",
  "ProgramAccountNotFound",
  "ResanitizationNeeded",
  "SanitizeFailure",
  "SignatureFailure",
  "TooManyAccountLocks",
  "UnbalancedTransaction",
  "UnsupportedVersion",
  "WouldExceedAccountDataBlockLimit",
  "WouldExceedAccountDataTotalLimit",
  "WouldExceedMaxAccountCostLimit",
  "WouldExceedMaxBlockCostLimit",
  "WouldExceedMaxVoteCostLimit",
]);

function index(value: unknown, count: number) {
  return (
    typeof value === "string" &&
    /^(0|[1-9][0-9]{0,2})$/.test(value) &&
    BigInt(value) < BigInt(count)
  );
}
function single(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1
  );
}
function instructionError(value: unknown) {
  if (typeof value === "string") return instructionErrors.has(value);
  return (
    single(value) &&
    Object.hasOwn(value, "Custom") &&
    typeof value.Custom === "string" &&
    /^(0|[1-9][0-9]{0,9})$/.test(value.Custom) &&
    BigInt(value.Custom) <= 0xffffffffn
  );
}

/** Check only the RPC error discriminant and its bounded payload. The caller
 * still verifies finality, transaction identity, fees and rollback effects. */
export function isTransactionFailure(
  err: unknown,
  instructionCount: number,
  accountCount: number,
): boolean {
  if (
    ![instructionCount, accountCount].every(
      (n) => Number.isSafeInteger(n) && n > 0 && n <= 256,
    )
  )
    return false;
  if (typeof err === "string") return transactionErrors.has(err);
  if (!single(err)) return false;
  const tag = Object.keys(err)[0];
  const detail = err[tag];
  switch (tag) {
    case "DuplicateInstruction":
      return index(detail, instructionCount);
    case "InstructionError":
      return (
        Array.isArray(detail) &&
        detail.length === 2 &&
        index(detail[0], instructionCount) &&
        instructionError(detail[1])
      );
    case "InsufficientFundsForRent":
    case "ProgramExecutionTemporarilyRestricted":
      return (
        single(detail) &&
        Object.hasOwn(detail, "account_index") &&
        index(detail.account_index, accountCount)
      );
    default:
      return false;
  }
}
