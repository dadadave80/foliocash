import { programErrorName, type ProgramErrorCode } from "@foliocash/contracts";

export type SdkErrorCode =
  | "WRONG_CLUSTER"
  | "INVALID_ACCOUNT"
  | "INVALID_BINDING"
  | "INVALID_AMOUNT"
  | "INVALID_ARGUMENT"
  | "INVALID_RECEIPT"
  | "BAD_SIGNATURE"
  | "CAPACITY_EXCEEDED"
  | "RPC_UNAVAILABLE"
  | "RPC_REJECTED"
  | "MALFORMED_RPC";

export class SdkError extends Error {
  constructor(
    readonly code: SdkErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SdkError";
  }
}

export function invariant(
  condition: unknown,
  code: SdkErrorCode,
  message: string,
): asserts condition {
  if (!condition) throw new SdkError(code, message);
}

/** A CPI can return its own custom error in exactly the same numeric range. */
export function describeProgramError(
  program: string,
  failingProgram: string,
  code: number,
) {
  if (program !== failingProgram) return undefined;
  const name = programErrorName(code);
  if (name === undefined) return undefined;
  const action =
    code === 6110 || code === 6111
      ? "refresh"
      : [6122, 6123, 6125, 6128].includes(code)
        ? "review_constraints"
        : "inspect";
  return { code: code as ProgramErrorCode, name, action };
}
