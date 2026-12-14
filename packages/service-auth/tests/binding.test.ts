import { test, expect } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { verifyAccessToken } from "@privy-io/node";
import { WALLET_HEADER, SERVICE_HEADER } from "@foliocash/contracts";
import {
  authenticate,
  requireService,
  ServiceError,
  readJson,
  failure,
  RateLimit,
  type IdentityProvider,
  routeFor,
} from "../src";

const appId = "local-synthetic-app",
  user = "did:privy:isolatedtest",
  wallet = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const { publicKey, privateKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
});
const enc = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
function token(overrides: Record<string, unknown> = {}) {
  const body =
    enc({ alg: "ES256", typ: "JWT" }) +
    "." +
    enc({
      iss: "privy.io",
      aud: appId,
      sub: user,
      sid: "123",
      iat: now - 60,
      exp: now + 300,
      ...overrides,
    });
  return (
    body +
    "." +
    sign("sha256", Buffer.from(body), {
      key: privateKey,
      dsaEncoding: "ieee-p1363",
    }).toString("base64url")
  );
}
const headers = (bearer = token(), address = wallet) =>
  new Headers({ authorization: "Bearer " + bearer, [WALLET_HEADER]: address });
const linked = {
  type: "wallet",
  chain_type: "solana",
  verified_at: now - 120,
  address: wallet,
};
const profile = { id: user, is_guest: false, linked_accounts: [linked] };
const provider: IdentityProvider = {
  verify: (access_token) =>
    verifyAccessToken({
      access_token,
      app_id: appId,
      verification_key: publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
    }),
  user: async (id) => {
    expect(id).toBe(user);
    return profile;
  },
};
test("the pinned Privy verifier checks an isolated ES256 token and binds a currently linked wallet", async () => {
  const result = await authenticate(headers(), appId, provider);
  expect(result.owner).toBe(wallet);
  expect(result.userHash).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(result)).not.toContain(user);
  expect(
    (await authenticate(headers(token({ sid: "456" })), appId, provider))
      .userHash,
  ).toBe(result.userHash);
});
test("reject invalid signatures, audience, issuer, expiry and wallet mismatch", async () => {
  const t = token().split(".");
  for (const h of [
    headers(t[0] + "." + t[1] + ".aaaa"),
    headers(token({ iss: "other" })),
    headers(token({ aud: "other" })),
    headers(token({ exp: now - 1 })),
    headers(token(), "11111111111111111111111111111111"),
    headers("xxx"),
    new Headers(),
  ]) {
    await expect(authenticate(h, appId, provider)).rejects.toBeInstanceOf(
      ServiceError,
    );
  }
});
test("a bearer token alone cannot claim as an unlinked, unverified or frozen user", async () => {
  for (const partial of [
    { is_guest: true },
    { frozen_at: now },
    { id: "foreign" },
    { linked_accounts: [] },
    ...[
      { type: "email" },
      { chain_type: "ethereum" },
      { verified_at: 0 },
      { user_can_sign: false },
    ].map((b) => ({ linked_accounts: [{ ...linked, ...b }] })),
  ])
    await expect(
      authenticate(headers(), appId, {
        ...provider,
        user: async () => ({ ...profile, ...partial }),
      }),
    ).rejects.toBeInstanceOf(ServiceError);
});
test("a service credential is separate from owner identity, and failures redact private values", async () => {
  const key = "s".repeat(43);
  for (const h of [
    new Headers(),
    headers(),
    new Headers({ [SERVICE_HEADER]: key + "x" }),
  ])
    expect(() => requireService(h, key)).toThrow();
  expect(() =>
    requireService(new Headers({ [SERVICE_HEADER]: "short" }), "short"),
  ).toThrow();
  requireService(new Headers({ [SERVICE_HEADER]: key }), key);
  expect(await failure(Error(key)).text()).not.toContain(key);
});
test("bounded reads and a closed method/path list prevent generic forwarding", async () => {
  expect(routeFor("GET", "/api/mandates/" + wallet)?.kind).toBe("mandate");
  expect(routeFor("GET", "/api/grants/" + crypto.randomUUID())?.kind).toBe(
    "grant",
  );
  expect(routeFor("POST", "/api/plans")?.kind).toBe("plans");
  for (const path of [
    "/api/../../healthz",
    "//external",
    "/api/mandates/%2f",
    "/api/research/3",
    "/api/grants/starter",
    "/api/status?url=extra",
  ])
    expect(routeFor("GET", path)).toBeNull();
  expect(routeFor("DELETE", "/api/portfolio")).toBeNull();
  expect(await readJson(Response.json({ x: "9007199254740993" }), 64)).toEqual({
    x: "9007199254740993",
  });
  await expect(
    readJson(Response.json(["a".repeat(50)]), 20),
  ).rejects.toBeInstanceOf(ServiceError);
  await expect(readJson(new Response("{}"), 20)).rejects.toBeInstanceOf(
    ServiceError,
  );
  const limits = new RateLimit(1);
  expect(limits.take("u", 1, 10, 100)).toBe(true);
  expect(limits.take("u", 1, 10, 109)).toBe(false);
  expect(limits.take("v", 1, 10, 109)).toBe(false);
  expect(limits.take("v", 1, 10, 110)).toBe(true);
});
