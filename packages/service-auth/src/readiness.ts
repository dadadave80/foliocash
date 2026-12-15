import { z } from "zod";

const settings = z.object({
  id: z.string().min(1),
  email_auth: z.boolean(),
  google_oauth: z.boolean(),
  solana_wallet_auth: z.boolean(),
  external_wallets_for_signup_enabled: z.boolean(),
  allowed_domains: z.array(z.string()),
  embedded_wallet_config: z.object({
    solana: z.object({
      create_on_login: z.enum(["off", "users-without-wallets", "all-users"]),
    }),
  }),
});

export type PrivyIssue =
  | "INVALID_APP_SETTINGS"
  | "APP_ID_MISMATCH"
  | "EMAIL_AUTH_DISABLED"
  | "GOOGLE_OAUTH_DISABLED"
  | "SOLANA_WALLET_AUTH_DISABLED"
  | "EXTERNAL_WALLET_SIGNUP_DISABLED"
  | "ORIGIN_NOT_ALLOWED"
  | "EMBEDDED_WALLET_FORCED";

export type PrivyReadiness =
  | {
      ok: true;
      evidence: {
        origin: string;
        email: true;
        google: true;
        solana: true;
        embeddedSetting: "off" | "users-without-wallets";
      };
    }
  | { ok: false; issues: PrivyIssue[] };

/** Check app defaults only. Client overrides and sign-in require separate checks. */
export function checkPrivySettings(
  app: unknown,
  expectedAppId: string,
  origin: URL,
): PrivyReadiness {
  const parsed = settings.safeParse(app);
  if (!parsed.success) return { ok: false, issues: ["INVALID_APP_SETTINGS"] };

  const data = parsed.data;
  const issues: PrivyIssue[] = [];
  if (data.id !== expectedAppId) issues.push("APP_ID_MISMATCH");
  if (!data.email_auth) issues.push("EMAIL_AUTH_DISABLED");
  if (!data.google_oauth) issues.push("GOOGLE_OAUTH_DISABLED");
  if (!data.solana_wallet_auth) issues.push("SOLANA_WALLET_AUTH_DISABLED");
  if (!data.external_wallets_for_signup_enabled)
    issues.push("EXTERNAL_WALLET_SIGNUP_DISABLED");
  if (
    !data.allowed_domains.some((d) => d === origin.origin || d === origin.host)
  )
    issues.push("ORIGIN_NOT_ALLOWED");

  // The React client requests creation for users without wallets even when
  // automatic creation is off in the app defaults.
  const embeddedSetting = data.embedded_wallet_config.solana.create_on_login;
  if (embeddedSetting === "all-users")
    return { ok: false, issues: [...issues, "EMBEDDED_WALLET_FORCED"] };
  if (issues.length) return { ok: false, issues };
  return {
    ok: true,
    evidence: {
      origin: origin.origin,
      email: true,
      google: true,
      solana: true,
      embeddedSetting,
    },
  };
}
