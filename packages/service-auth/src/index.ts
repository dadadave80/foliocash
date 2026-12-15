import { createHash, timingSafeEqual } from "node:crypto";
import { PrivyClient } from "@privy-io/node";
export { checkPrivySettings, type PrivyIssue } from "./readiness";
import {
  AddressSchema,
  ApiErrorSchema,
  WALLET_HEADER,
  SERVICE_HEADER,
  type ApiError,
} from "@foliocash/contracts";

export type Principal = { userHash: string; owner: string };
type Verified = {
  app_id: string;
  issuer: string;
  expiration: number;
  session_id: string;
  user_id: string;
};
type Profile = {
  id: string;
  is_guest: boolean;
  frozen_at?: number | null;
  linked_accounts: readonly {
    type: string;
    chain_type?: string;
    address?: string;
    verified_at?: number;
    user_can_sign?: boolean;
  }[];
};
export type IdentityProvider = {
  verify(token: string): Promise<Verified>;
  user(id: string): Promise<Profile>;
};
export class ServiceError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public retryable = false,
  ) {
    super(message);
  }
}
export function json(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
export function failure(e: unknown) {
  const safe =
    e instanceof ServiceError
      ? e
      : new ServiceError(
          503,
          "SERVICE_UNAVAILABLE",
          "Service temporarily unavailable. You can still cancel or recover with your wallet.",
          true,
        );
  const result: ApiError = {
    code: safe.code,
    message: safe.message,
    retryable: safe.retryable,
  };
  return json(ApiErrorSchema.parse(result), safe.status);
}

function unauthorized(): never {
  throw new ServiceError(
    401,
    "SIGN_IN_REQUIRED",
    "Sign in again to access this wallet.",
  );
}
function wrongWallet(): never {
  throw new ServiceError(
    403,
    "WALLET_UNVERIFIED",
    "Select a verified Solana wallet linked to this account.",
  );
}
function sha(input: string) {
  return createHash("sha256").update(input).digest();
}
export function requireService(headers: Headers, expected: string) {
  const value = headers.get(SERVICE_HEADER);
  if (
    !validServiceKey(expected) ||
    !value ||
    value.length > 256 ||
    !timingSafeEqual(sha(value), sha(expected))
  )
    unauthorized();
}
export function workerUrl(raw: string | undefined) {
  if (!raw) throw Error();
  const u = new URL(raw);
  if (
    !["http:", "https:"].includes(u.protocol) ||
    u.pathname !== "/" ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (!["localhost", "127.0.0.1", "[::1]", "worker"].includes(u.hostname) &&
      !/^[a-z0-9][a-z0-9-]*\.railway\.internal$/.test(u.hostname))
  )
    throw Error();
  return u.origin;
}

export function validServiceKey(value: string | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_+/=-]{32,256}$/.test(value);
}
export function privyProvider(
  appId: string,
  appSecret: string,
): IdentityProvider {
  if (!appId.trim() || !appSecret.trim())
    throw new ServiceError(
      503,
      "LOGIN_UNAVAILABLE",
      "Sign-in is awaiting operator configuration.",
    );
  const client = new PrivyClient({
    appId,
    appSecret,
    apiUrl: "https://api.privy.io",
    maxRetries: 0,
    timeout: 8000,
    logLevel: "off",
  });
  return {
    verify: (token) => client.utils().auth().verifyAccessToken(token),
    user: (id) => client.users()._get(id),
  };
}

/** Take identity from the authenticated service record, never an HTTP body or a client-decoded JWT. */
export async function authenticate(
  headers: Headers,
  appId: string,
  provider: IdentityProvider,
  now = Date.now(),
): Promise<Principal> {
  const auth = headers.get("authorization");
  if (
    !auth ||
    auth.length > 8192 ||
    !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(auth)
  )
    unauthorized();
  const wallet = AddressSchema.safeParse(headers.get(WALLET_HEADER));
  if (!wallet.success) wrongWallet();
  let session: Verified;
  try {
    session = await provider.verify(auth.slice(7));
  } catch {
    unauthorized();
  }
  if (
    session.issuer !== "privy.io" ||
    !appId ||
    session.app_id !== appId ||
    !session.user_id ||
    !session.session_id ||
    !Number.isSafeInteger(session.expiration) ||
    session.expiration * 1000 <= now
  )
    unauthorized();
  let p: Profile;
  try {
    p = await provider.user(session.user_id);
  } catch {
    throw new ServiceError(
      503,
      "IDENTITY_UNAVAILABLE",
      "Wallet verification is temporarily unavailable.",
      true,
    );
  }
  if (
    p.id !== session.user_id ||
    p.is_guest !== false ||
    p.frozen_at != null ||
    !Array.isArray(p.linked_accounts)
  )
    unauthorized();
  if (
    !p.linked_accounts.some(
      (a) =>
        a.type === "wallet" &&
        a.chain_type === "solana" &&
        a.address === wallet.data &&
        a.user_can_sign !== false &&
        typeof a.verified_at === "number" &&
        Number.isSafeInteger(a.verified_at) &&
        a.verified_at > 0,
    )
  )
    wrongWallet();
  // A rotating service secret must not reset the one-time claim limit.
  const userHash = sha(
    JSON.stringify(["foliocash/privy", appId, session.user_id]),
  ).toString("hex");
  return { owner: wallet.data, userHash };
}

export async function readJson(
  input: Request | Response,
  maxBytes: number,
): Promise<unknown> {
  const reject = (): never => {
    throw new ServiceError(
      400,
      "INVALID_BODY",
      "A bounded JSON request is required.",
    );
  };
  const declared = input.headers.get("content-length");
  if (
    input.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
      "application/json" ||
    (declared &&
      (!/^\d+$/.test(declared) || BigInt(declared) > BigInt(maxBytes))) ||
    !input.body
  )
    return reject();
  const reader = input.body.getReader(),
    chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maxBytes) {
        await reader.cancel();
        return reject();
      }
      chunks.push(value);
    }
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
  } catch {
    return reject();
  } finally {
    reader.releaseLock();
  }
}

/** Fixed-window upper bound on per-process work. Never substitutes for the persistent grant or fee ledger. */
export class RateLimit {
  #entries = new Map<string, { count: number; until: number }>();
  constructor(private maxKeys = 1024) {}
  take(key: string, limit: number, windowMs = 60_000, now = Date.now()) {
    const entry = this.#entries.get(key);
    if (!entry || entry.until <= now) {
      if (this.#entries.size >= this.maxKeys) {
        for (const [k, v] of this.#entries)
          if (v.until <= now) this.#entries.delete(k);
        if (this.#entries.size >= this.maxKeys && !this.#entries.has(key))
          return false;
      }
      this.#entries.set(key, { count: 1, until: now + windowMs });
      return true;
    }
    if (entry.count >= limit) return false;
    entry.count++;
    return true;
  }
}
export function limitOrThrow(limits: RateLimit, key: string, limit: number) {
  if (!limits.take(key, limit))
    throw new ServiceError(
      429,
      "RATE_LIMITED",
      "Too many requests. Wait a minute and retry.",
      true,
    );
}
export * from "./routes";
export * from "./launch";
