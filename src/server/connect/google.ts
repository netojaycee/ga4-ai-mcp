import { z } from "zod";

export const GOOGLE_SCOPE_ANALYTICS = "https://www.googleapis.com/auth/analytics.readonly";
export const GOOGLE_SCOPE_SEARCH_CONSOLE = "https://www.googleapis.com/auth/webmasters.readonly";
export const REQUIRED_SCOPES = [GOOGLE_SCOPE_ANALYTICS, GOOGLE_SCOPE_SEARCH_CONSOLE] as const;
const IDENTITY_SCOPES = ["openid", "email", "profile"] as const;
export const REQUESTED_SCOPES = [...IDENTITY_SCOPES, ...REQUIRED_SCOPES] as const;

export const GOOGLE_SCOPE_YOUTUBE = "https://www.googleapis.com/auth/youtube.readonly";
export const GOOGLE_SCOPE_YOUTUBE_ANALYTICS = "https://www.googleapis.com/auth/yt-analytics.readonly";

/** Optional read-only add-ons, requested only when the user clicks their Connect button (incremental consent). */
export const SCOPE_PACKS = {
  youtube: [GOOGLE_SCOPE_YOUTUBE, GOOGLE_SCOPE_YOUTUBE_ANALYTICS],
} as const;
export type ScopePack = keyof typeof SCOPE_PACKS;

/** Unknown names are dropped, never passed through to Google. */
export function parsePacks(values: readonly string[]): ScopePack[] {
  const out = new Set<ScopePack>();
  for (const v of values) if (Object.hasOwn(SCOPE_PACKS, v)) out.add(v as ScopePack);
  return [...out];
}

export const packScopes = (packs: readonly ScopePack[]): string[] => packs.flatMap((p) => [...SCOPE_PACKS[p]]);

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

export interface GoogleTokens {
  accessToken?: string;
  refreshToken?: string;
  idToken: string;
  /** Space-separated scopes actually granted. */
  scope: string;
}

export interface GoogleIdentity {
  sub: string;
  email: string;
  name: string | null;
}

/** Everything the flow needs from Google. Fakeable in tests. */
export interface GoogleClient {
  authUrl(p: {
    redirectUri: string;
    state: string;
    codeChallenge: string;
    extraScopes?: readonly string[];
    /** Replaces the default scope list (used when adding a YouTube channel: no GA4/Search Console needed). */
    onlyScopes?: readonly string[];
    /** Identity only: no sensitive scopes (not even previously granted ones) and no offline access. */
    signInOnly?: boolean;
  }): string;
  exchangeCode(p: { code: string; redirectUri: string; codeVerifier: string }): Promise<GoogleTokens>;
  /** Verifies the ID token (audience, issuer, expiry) and returns the identity. Throws if invalid. */
  verifyIdToken(idToken: string): GoogleIdentity;
  /** The YouTube channel the access token acts as (`mine=true`), or null when the account has no channel. */
  fetchChannel(accessToken: string): Promise<{ channelId: string; title: string | null } | null>;
  /** Best effort; never throws. */
  revoke(token: string): Promise<boolean>;
}

const tokenResponse = z.object({
  access_token: z.string().min(1).optional(),
  id_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().default(""),
});

const channelLookup = z
  .object({ items: z.array(z.object({ id: z.string().min(1), snippet: z.object({ title: z.string().optional() }).loose().optional() }).loose()).default([]) })
  .loose();

const idClaims = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  exp: z.number(),
  sub: z.string().min(1),
  email: z.string().min(3),
  /** Google sends a boolean; some token paths have been seen to send the string "true". */
  email_verified: z.union([z.boolean(), z.enum(["true", "false"])]).optional(),
  name: z.string().optional(),
});

/** The Google account's email is not verified, so it must not drive plan grants or admin access. */
export class EmailNotVerifiedError extends Error {
  constructor() {
    super("Google account email is not verified");
    this.name = "EmailNotVerifiedError";
  }
}

/**
 * Validates ID token claims. The token comes straight from Google's token endpoint over TLS in exchange
 * for our authorization code, so per Google's OpenID Connect docs signature verification may be skipped;
 * we still enforce issuer, audience and expiry.
 */
export function parseIdToken(idToken: string, clientId: string, nowSeconds: number): GoogleIdentity {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Malformed ID token");
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new Error("Malformed ID token");
  }
  const c = idClaims.safeParse(raw);
  if (!c.success) throw new Error("ID token is missing required claims");
  const { iss, aud, exp, sub, email, name, email_verified } = c.data;
  if (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") throw new Error("ID token issuer mismatch");
  if (!(Array.isArray(aud) ? aud.includes(clientId) : aud === clientId)) throw new Error("ID token audience mismatch");
  if (exp <= nowSeconds) throw new Error("ID token expired");
  if (email_verified !== true && email_verified !== "true") throw new EmailNotVerifiedError();
  return { sub, email, name: name ?? null };
}

export function createGoogleClient(cfg: { clientId: string; clientSecret: string; now?: () => number }): GoogleClient {
  const now = cfg.now ?? (() => Date.now());
  return {
    authUrl({ redirectUri, state, codeChallenge, extraScopes = [], onlyScopes, signInOnly }) {
      const u = new URL(AUTH_URL);
      u.search = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: (signInOnly ? IDENTITY_SCOPES : (onlyScopes ?? [...REQUESTED_SCOPES, ...extraScopes])).join(" "),
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        ...(signInOnly ? { prompt: "select_account" } : { access_type: "offline", prompt: "select_account consent", include_granted_scopes: "true" }),
      }).toString();
      return u.toString();
    },
    async exchangeCode({ code, redirectUri, codeVerifier }) {
      const res = await fetch(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
          code_verifier: codeVerifier,
        }),
      });
      // Never include the response body in errors: it can carry tokens.
      if (!res.ok) throw new Error(`Google token exchange failed (HTTP ${res.status})`);
      const parsed = tokenResponse.safeParse(await res.json());
      if (!parsed.success) throw new Error("Google token response was not in the expected shape");
      return {
        accessToken: parsed.data.access_token,
        idToken: parsed.data.id_token,
        refreshToken: parsed.data.refresh_token,
        scope: parsed.data.scope,
      };
    },
    verifyIdToken: (idToken) => parseIdToken(idToken, cfg.clientId, Math.floor(now() / 1000)),
    async fetchChannel(accessToken) {
      const res = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
        headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`YouTube channels lookup failed with HTTP ${res.status}`);
      const parsed = channelLookup.parse(await res.json());
      const first = parsed.items[0];
      return first ? { channelId: first.id, title: first.snippet?.title ?? null } : null;
    },
    async revoke(token) {
      try {
        const res = await fetch(REVOKE_URL, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token }),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}

export function missingScopes(granted: string, extra: readonly string[] = []): string[] {
  const set = new Set(granted.split(/\s+/).filter(Boolean));
  return [...REQUIRED_SCOPES, ...extra].filter((s) => !set.has(s));
}
