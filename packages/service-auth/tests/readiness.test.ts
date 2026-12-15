import { expect, test } from "bun:test";
import { checkPrivySettings } from "../src/readiness";

const origin = new URL("https://app.example.test:8443");
const app = {
  id: "synthetic-app",
  email_auth: true,
  google_oauth: true,
  solana_wallet_auth: true,
  external_wallets_for_signup_enabled: true,
  allowed_domains: [origin.origin],
  embedded_wallet_config: { solana: { create_on_login: "off" } },
  verification_key: "never copy provider material into evidence",
};

test("exact origin or host with port returns only approved evidence", () => {
  for (const allowed of [origin.origin, origin.host]) {
    for (const embeddedSetting of ["off", "users-without-wallets"] as const) {
      const settings = {
        ...app,
        allowed_domains: ["other.example.test", allowed],
        embedded_wallet_config: {
          solana: { create_on_login: embeddedSetting },
        },
      };
      expect(checkPrivySettings(settings, app.id, origin)).toEqual({
        ok: true,
        evidence: {
          origin: origin.origin,
          email: true,
          google: true,
          solana: true,
          embeddedSetting,
        },
      });
    }
  }
});

test("missing, wildcard, partial, other scheme and other port fail closed", () => {
  for (const allowed_domains of [
    [],
    ["*.example.test:8443"],
    [origin.hostname],
    [origin.origin + "/"],
    ["http://app.example.test:8443"],
    ["https://app.example.test:443"],
    ["https://app.example.test.attacker.test:8443"],
  ]) {
    expect(
      checkPrivySettings({ ...app, allowed_domains }, app.id, origin),
    ).toEqual({
      ok: false,
      issues: ["ORIGIN_NOT_ALLOWED"],
    });
  }
});

test("each required login feature and identity is independently enforced", () => {
  for (const [overrides, issue] of [
    [{ id: "another-app" }, "APP_ID_MISMATCH"],
    [{ email_auth: false }, "EMAIL_AUTH_DISABLED"],
    [{ google_oauth: false }, "GOOGLE_OAUTH_DISABLED"],
    [
      { wallet_auth: true, solana_wallet_auth: false },
      "SOLANA_WALLET_AUTH_DISABLED",
    ],
    [
      { external_wallets_for_signup_enabled: false },
      "EXTERNAL_WALLET_SIGNUP_DISABLED",
    ],
    [
      { embedded_wallet_config: { solana: { create_on_login: "all-users" } } },
      "EMBEDDED_WALLET_FORCED",
    ],
  ] as const) {
    expect(
      checkPrivySettings({ ...app, ...overrides }, app.id, origin),
    ).toEqual({
      ok: false,
      issues: [issue],
    });
  }
});

test("simultaneous problems return all relevant static codes without raw settings", () => {
  const disabled = {
    ...app,
    google_oauth: false,
    solana_wallet_auth: false,
    allowed_domains: ["private.example.test"],
    embedded_wallet_config: { solana: { create_on_login: "all-users" } },
  };
  expect(checkPrivySettings(disabled, app.id, origin)).toEqual({
    ok: false,
    issues: [
      "GOOGLE_OAUTH_DISABLED",
      "SOLANA_WALLET_AUTH_DISABLED",
      "ORIGIN_NOT_ALLOWED",
      "EMBEDDED_WALLET_FORCED",
    ],
  });
});

test("malformed settings and unknown creation policies never echo provider data", () => {
  for (const malformed of [
    null,
    { ...app, google_oauth: "false" },
    { ...app, allowed_domains: [origin.host, null] },
    { ...app, embedded_wallet_config: { create_on_login: "off" } },
    {
      ...app,
      embedded_wallet_config: { solana: { create_on_login: "unknown" } },
    },
  ]) {
    expect(checkPrivySettings(malformed, app.id, origin)).toEqual({
      ok: false,
      issues: ["INVALID_APP_SETTINGS"],
    });
  }
});
