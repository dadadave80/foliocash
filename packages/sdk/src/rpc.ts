import {
  AddressSchema,
  CPMM_PROGRAM,
  decodeInstruction,
  DEVNET_GENESIS_HASH,
  SignatureSchema,
  U64Schema,
  type AccountRead,
  type ReadOptions,
  type RpcReader,
} from "@foliocash/contracts";
import { ComputeBudgetProgram } from "@solana/web3.js";
import { base64 } from "@scure/base";
import { parse, stringify } from "lossless-json";
import { SdkError, invariant } from "./errors";
import { pacerFor, type HeliusPacer } from "./rpc-pacing";
import {
  checkReadOptions,
  verifyMandateAccount,
  type MultiAccountReader,
  type MultipleAccounts,
} from "./reader";
import { decodeTransaction, verifySignedTransaction } from "./transaction";
import { isTransactionFailure } from "./transaction-error";

export type RpcFetch = (url: string, init: RequestInit) => Promise<Response>;
export type SignatureStatus = {
  slot: string;
  confirmationStatus: "processed" | "confirmed" | "finalized";
  err: unknown | null;
};
export type SimulationResult = {
  contextSlot: string;
  err: unknown | null;
  logs: string[] | null;
  unitsConsumed: string | null;
  accounts?: (AccountRead | null)[];
};
export type LatestBlockhash = {
  contextSlot: string;
  blockhash: string;
  lastValidBlockHeight: string;
};
export type RpcOptions = { fetch?: RpcFetch; timeoutMs?: number };

// A caller may throw an error containing private state. Never relay its text,
// even when the thrown value is itself an SdkError.
function checkDispatch(beforeDispatch: () => undefined) {
  try {
    const result: unknown = beforeDispatch();
    if (result === undefined) return;
    // JavaScript callers can supply async functions despite the signature.
    // Suppress an unhandled rejection without waiting or permitting a send.
    if (result instanceof Promise) void result.catch(() => undefined);
  } catch {
    // Report every refusal identically.
  }
  throw new SdkError(
    "INVALID_ARGUMENT",
    "Transaction dispatch blocked by the local guard.",
  );
}

export function record(x: unknown): Record<string, unknown> {
  invariant(
    typeof x === "object" && x !== null && !Array.isArray(x),
    "MALFORMED_RPC",
    "Expected RPC object",
  );
  return x as Record<string, unknown>;
}

/** An expected top-level rejection for the dedicated devnet replay test. */
export function isStaleRejection(
  program: string,
  index: number,
  err: unknown,
  logs: unknown,
): boolean {
  if (
    !err ||
    typeof err !== "object" ||
    !Array.isArray(logs) ||
    !isTransactionFailure(err, index + 1, 1)
  )
    return false;
  const instruction = record(err).InstructionError;
  if (
    !Array.isArray(instruction) ||
    instruction.length !== 2 ||
    instruction[0] !== String(index) ||
    !instruction[1] ||
    typeof instruction[1] !== "object" ||
    record(instruction[1]).Custom !== "6110"
  )
    return false;
  const begin = logs.indexOf("Program " + program + " invoke [1]");
  const failure = logs.indexOf(
    "Program " +
      program +
      " failed: custom program error: 0x" +
      (6110).toString(16),
  );
  return (
    begin >= 0 &&
    failure > begin &&
    logs.every(
      (l) =>
        typeof l === "string" &&
        !l.startsWith("Program " + CPMM_PROGRAM + " invoke"),
    ) &&
    !logs.slice(begin + 1, failure).some((l) => /^Program \S+ invoke/.test(l))
  );
}
function readConfig(options: ReadOptions = { commitment: "confirmed" }) {
  checkReadOptions(options);
  const config: { commitment: string; minContextSlot?: bigint } = {
    commitment: options.commitment,
  };
  if (options.minContextSlot !== undefined)
    config.minContextSlot = BigInt(options.minContextSlot);
  return config;
}
function context(obj: unknown, min?: string) {
  const { context, value } = record(obj);
  const contextSlot = U64Schema.parse(record(context).slot);
  invariant(
    min === undefined || BigInt(contextSlot) >= BigInt(min),
    "MALFORMED_RPC",
    "Response predates requested context",
  );
  return { contextSlot, value };
}
function accountRead(
  address: string,
  raw: unknown,
  contextSlot: string,
): AccountRead | null {
  if (raw === null) return null;
  const { owner, executable, data, lamports } = record(raw);
  invariant(
    typeof executable === "boolean" &&
      Array.isArray(data) &&
      data.length === 2 &&
      typeof data[0] === "string" &&
      data[1] === "base64",
    "MALFORMED_RPC",
    "Invalid account payload",
  );
  return {
    address,
    owner: AddressSchema.parse(owner),
    executable,
    data: base64.decode(data[0]),
    lamports: U64Schema.parse(lamports),
    contextSlot,
  };
}

/** Numeric JSON tokens remain their original lexemes, including lamports, slots and block heights. */
export function parseRpcJson(raw: string): unknown {
  return parse(raw, null, {
    parseNumber: (x) => x,
    onDuplicateKey() {
      throw new Error("Duplicate RPC key");
    },
  });
}

export class DevnetRpc implements RpcReader, MultiAccountReader {
  readonly #url: string;
  readonly #fetch: RpcFetch;
  readonly #timeout: number;
  readonly #pacer?: HeliusPacer;
  #id = 0;

  constructor(url: string, opts: RpcOptions = {}) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new SdkError("INVALID_ARGUMENT", "Invalid RPC URL");
    }
    invariant(
      parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        !parsed.hash,
      "INVALID_ARGUMENT",
      "Use an HTTPS devnet RPC URL",
    );
    this.#url = parsed.toString();
    this.#pacer = pacerFor(parsed.hostname);
    this.#fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeout = opts.timeoutMs ?? 15_000;
    invariant(
      Number.isSafeInteger(this.#timeout) && this.#timeout > 0,
      "INVALID_ARGUMENT",
      "Invalid RPC timeout",
    );
  }

  async #post(
    method: string,
    params: readonly unknown[],
    beforeDispatch?: () => undefined,
  ): Promise<unknown> {
    const id = String(++this.#id);
    try {
      const body = stringify({ jsonrpc: "2.0", id, method, params });
      const start = (remainingMs: number) => {
        const init: RequestInit = {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(remainingMs),
        };
        // Pacing can delay the start. No await may separate this last check
        // from dispatch of the already serialized, verified transaction.
        if (beforeDispatch !== undefined) checkDispatch(beforeDispatch);
        return this.#fetch(this.#url, init);
      };
      const response = await (this.#pacer
        ? this.#pacer.run(method, this.#timeout, start)
        : start(this.#timeout));
      if (!response.ok)
        throw new SdkError(
          "RPC_UNAVAILABLE",
          "RPC HTTP status " + response.status,
        );
      const payload = record(parseRpcJson(await response.text()));
      invariant(
        payload.id === id && payload.jsonrpc === "2.0",
        "MALFORMED_RPC",
        "RPC ID mismatch",
      );
      if (Object.hasOwn(payload, "error")) {
        const code = record(payload.error).code;
        throw new SdkError(
          "RPC_REJECTED",
          "RPC rejected " +
            method +
            (typeof code === "string" && /^-?[0-9]{1,8}$/.test(code)
              ? " (" + code + ")"
              : ""),
        );
      }
      invariant(
        Object.hasOwn(payload, "result"),
        "MALFORMED_RPC",
        "Missing RPC result",
      );
      return payload.result;
    } catch (error) {
      if (error instanceof SdkError) throw error;
      // Network/provider errors can include credentialed URLs, headers or request bytes.
      throw new SdkError(
        "RPC_UNAVAILABLE",
        "RPC unavailable or malformed response",
      );
    }
  }

  /** Read-only JSON RPC escape hatch. Signed sends use send(), never this method. */
  async request(
    method: string,
    params: readonly unknown[] = [],
  ): Promise<unknown> {
    invariant(
      /^(?:get[A-Z][a-zA-Z0-9]*|isBlockhashValid|minimumLedgerSlot)$/.test(
        method,
      ),
      "INVALID_ARGUMENT",
      "Only read-only RPC requests are supported",
    );
    return this.#post(method, params);
  }
  async assertDevnet() {
    invariant(
      (await this.request("getGenesisHash")) === DEVNET_GENESIS_HASH,
      "WRONG_CLUSTER",
      "RPC is not Solana devnet",
    );
  }
  async getAccount(
    address: string,
    options?: ReadOptions,
  ): Promise<AccountRead | null> {
    const result = await this.request("getAccountInfo", [
      AddressSchema.parse(address),
      { ...readConfig(options), encoding: "base64" },
    ]);
    const { value, contextSlot } = context(result, options?.minContextSlot);
    return accountRead(address, value, contextSlot);
  }
  async getMultipleAccounts(
    addresses: readonly string[],
    options?: ReadOptions,
  ): Promise<MultipleAccounts> {
    invariant(
      addresses.length > 0 && addresses.length <= 100,
      "INVALID_ARGUMENT",
      "Expected 1–100 accounts",
    );
    const keys = addresses.map((k) => AddressSchema.parse(k));
    const result = await this.request("getMultipleAccounts", [
      keys,
      { ...readConfig(options), encoding: "base64" },
    ]);
    const { value, contextSlot } = context(result, options?.minContextSlot);
    invariant(
      Array.isArray(value) && value.length === keys.length,
      "MALFORMED_RPC",
      "Wrong account count",
    );
    return {
      contextSlot,
      accounts: value.map((a, i) => accountRead(keys[i], a, contextSlot)),
    };
  }
  async getLatestBlockhash(options?: ReadOptions): Promise<LatestBlockhash> {
    const { contextSlot, value } = context(
      await this.request("getLatestBlockhash", [readConfig(options)]),
      options?.minContextSlot,
    );
    const v = record(value);
    return {
      contextSlot,
      blockhash: AddressSchema.parse(v.blockhash),
      lastValidBlockHeight: U64Schema.parse(v.lastValidBlockHeight),
    };
  }
  async getSignatureStatus(signature: string): Promise<SignatureStatus | null> {
    const { value, contextSlot } = context(
      await this.request("getSignatureStatuses", [
        [SignatureSchema.parse(signature)],
        { searchTransactionHistory: true },
      ]),
    );
    invariant(
      Array.isArray(value) && value.length === 1,
      "MALFORMED_RPC",
      "Expected one signature status",
    );
    if (value[0] === null) return null;
    const { slot, confirmationStatus, err, status } = record(value[0]);
    const observedSlot = U64Schema.parse(slot);
    invariant(
      BigInt(observedSlot) <= BigInt(contextSlot) &&
        (err === null || isTransactionFailure(err, 256, 256)) &&
        (status === undefined ||
          JSON.stringify(status) ===
            JSON.stringify(err === null ? { Ok: null } : { Err: err })) &&
        (confirmationStatus === "processed" ||
          confirmationStatus === "confirmed" ||
          confirmationStatus === "finalized"),
      "MALFORMED_RPC",
      "Unknown signature state",
    );
    return { slot: observedSlot, confirmationStatus, err };
  }
  async simulate(
    bytes: Uint8Array,
    options: {
      minContextSlot?: string;
      sigVerify?: boolean;
      accounts?: readonly string[];
    } = {},
  ): Promise<SimulationResult> {
    const raw = new Uint8Array(bytes);
    decodeTransaction(raw);
    const addresses = options.accounts?.map((k) => AddressSchema.parse(k));
    invariant(
      !addresses || (addresses.length > 0 && addresses.length <= 100),
      "INVALID_ARGUMENT",
      "Expected 1–100 simulation accounts",
    );
    const { contextSlot, value } = context(
      await this.#post("simulateTransaction", [
        base64.encode(raw),
        {
          ...readConfig({
            commitment: "confirmed",
            minContextSlot: options.minContextSlot,
          }),
          encoding: "base64",
          sigVerify: options.sigVerify ?? false,
          replaceRecentBlockhash: false,
          ...(addresses ? { accounts: { encoding: "base64", addresses } } : {}),
        },
      ]),
      options.minContextSlot,
    );
    const { err, logs, unitsConsumed, accounts } = record(value);
    invariant(
      err !== undefined &&
        (logs === null ||
          (Array.isArray(logs) && logs.every((l) => typeof l === "string"))),
      "MALFORMED_RPC",
      "Malformed simulation response",
    );
    if (addresses && err === null)
      invariant(
        Array.isArray(accounts) && accounts.length === addresses.length,
        "MALFORMED_RPC",
        "Missing requested simulation accounts",
      );
    return {
      contextSlot,
      err,
      logs,
      ...(addresses &&
      Array.isArray(accounts) &&
      accounts.length === addresses.length
        ? {
            accounts: accounts.map((a, i) =>
              accountRead(addresses[i], a, contextSlot),
            ),
          }
        : {}),
      unitsConsumed:
        unitsConsumed == null ? null : U64Schema.parse(unitsConsumed),
    };
  }
  /**
   * Persist the signed identity and validity before calling. The optional
   * guard must synchronously return undefined to permit the HTTP request.
   */
  async send(
    bytes: Uint8Array,
    beforeDispatch?: () => undefined,
  ): Promise<string> {
    const raw = new Uint8Array(bytes),
      signature = await verifySignedTransaction(raw);
    return this.#broadcast(raw, signature, false, beforeDispatch);
  }

  /**
   * Negative devnet replay test only. A fee can be charged even on failure.
   * There is deliberately no generic option to bypass preflight.
   * The same synchronous dispatch guard runs after the final devnet check.
   */
  async sendStaleSequenceProbe(
    bytes: Uint8Array,
    programAddress: string,
    beforeDispatch?: () => undefined,
  ): Promise<string> {
    const raw = new Uint8Array(bytes);
    const signature = await verifySignedTransaction(raw);
    const message = decodeTransaction(raw).message;
    const program = AddressSchema.parse(programAddress);
    const instructions = message.compiledInstructions;
    const index = instructions.length - 1;
    const ix = instructions[index];
    invariant(
      message.version === "legacy" &&
        ix &&
        message.staticAccountKeys[ix.programIdIndex]?.toBase58() === program &&
        instructions
          .slice(0, index)
          .every((c) =>
            message.staticAccountKeys[c.programIdIndex]?.equals(
              ComputeBudgetProgram.programId,
            ),
          ) &&
        decodeInstruction(ix.data).tag === "execute" &&
        message.isAccountSigner(ix.accountKeyIndexes[0]),
      "INVALID_ARGUMENT",
      "Expected a single planner-signed replay probe",
    );
    await this.assertDevnet();
    const requested = decodeInstruction(ix.data);
    const address =
      message.staticAccountKeys[ix.accountKeyIndexes[2]]?.toBase58();
    // A confirmed advance can roll back and make the old sequence executable.
    // Require irreversible progress before allowing this negative probe.
    const account =
      address && (await this.getAccount(address, { commitment: "finalized" }));
    invariant(
      account && requested.tag === "execute",
      "INVALID_ARGUMENT",
      "Replay requires a finalized mandate",
    );
    const mandate = verifyMandateAccount(account, address);
    invariant(
      mandate.programAddress === program &&
        mandate.planner ===
          message.staticAccountKeys[ix.accountKeyIndexes[0]].toBase58() &&
        mandate.accounting.lifecycle === "active" &&
        BigInt(requested.params.expectedSequence) <
          BigInt(mandate.accounting.sequence),
      "INVALID_ARGUMENT",
      "Replay requires an active mandate with an advanced sequence",
    );
    const simulation = await this.simulate(raw, {
      sigVerify: true,
      minContextSlot: account.contextSlot,
    });
    invariant(
      isStaleRejection(program, index, simulation.err, simulation.logs),
      "INVALID_ARGUMENT",
      "Expected a simulated FolioCash stale sequence rejection",
    );
    return this.#broadcast(raw, signature, true, beforeDispatch);
  }

  async #broadcast(
    raw: Uint8Array,
    signature: string,
    skipPreflight: boolean,
    beforeDispatch?: () => undefined,
  ): Promise<string> {
    await this.assertDevnet();
    const result = await this.#post(
      "sendTransaction",
      [
        base64.encode(raw),
        {
          encoding: "base64",
          skipPreflight,
          preflightCommitment: "confirmed",
          maxRetries: 0,
        },
      ],
      beforeDispatch,
    );
    invariant(
      result === signature,
      "MALFORMED_RPC",
      "Unexpected transaction signature. Reconcile the signed identity.",
    );
    return signature;
  }
}
