import { DEFAULT_PLAN_FOR_NEW_USERS, type Plan } from "@/config/plans";
import { createSessionCookie, getSessionUserFromCookieHeader } from "@/server/auth/session";
import { pkceS256, randomToken, safeEqual, sha256Hex } from "@/server/security/hash";
import { escapeHtml, htmlPage, redirect } from "./html";
import {
  EmailNotVerifiedError,
  GOOGLE_SCOPE_YOUTUBE,
  GOOGLE_SCOPE_YOUTUBE_ANALYTICS,
  missingScopes,
  SCOPE_PACKS,
  packScopes,
  parsePacks,
  type GoogleClient,
  REQUIRED_SCOPES,
  type ScopePack,
} from "./google";
import type { ConnectRepository } from "./repository";
import { sanitizeReturnTo } from "./returnTo";
import { readCookie, serializeCookie, signPayload, verifyPayload } from "./signed";

export const STATE_COOKIE = "ga_oauth_state";
export const CALLBACK_PATH = "/api/connect/google/callback";
const STATE_COOKIE_PATH = "/api/connect/google";
const STATE_TTL_SECONDS = 10 * 60;

export interface ConnectDeps {
  google: GoogleClient;
  repo: ConnectRepository;
  baseUrl: string;
  sessionSecret: string;
  trialDays: number;
  defaultPlan?: Plan;
  /** Returns the encrypted payload and its key version. */
  encrypt: (plaintext: string) => { payload: string; keyVersion: number };
  now: () => number;
  secure: boolean;
}

interface StatePayload {
  /** Domain separation from the session cookie, which shares the signing secret. */
  typ: "oauth_state";
  state: string;
  verifier: string;
  returnTo: string;
  /** Optional scope packs this sign-in asked for (e.g. "youtube"). */
  add?: ScopePack[];
  /**
   * "youtube_channel": attach one more YouTube channel to the signed-in user without touching the session.
   * "signin": only start a session for an already registered user; no data scopes, connections untouched.
   */
  mode?: "youtube_channel" | "signin";
  exp: number;
}

const stateCookie = (value: string, maxAge: number, d: ConnectDeps) =>
  serializeCookie(STATE_COOKIE, value, { maxAgeSeconds: maxAge, path: STATE_COOKIE_PATH, secure: d.secure });

const retryLink = (returnTo: string, signInOnly = false) =>
  `<p><a class="btn primary" href="/api/connect/google/start?return_to=${encodeURIComponent(returnTo)}${signInOnly ? "&mode=signin" : ""}">${signInOnly ? "Try signing in again" : "Try connecting again"}</a></p>`;

export function handleStart(req: Request, d: ConnectDeps): Response {
  const q = new URL(req.url).searchParams;
  const returnTo = sanitizeReturnTo(q.get("return_to"));
  const signInOnly = q.get("mode") === "signin";
  const add = signInOnly ? [] : parsePacks(q.getAll("add"));
  const state = randomToken(24);
  const verifier = randomToken(48);
  const exp = Math.floor(d.now() / 1000) + STATE_TTL_SECONDS;
  const payload = { typ: "oauth_state", state, verifier, returnTo, add, ...(signInOnly ? { mode: "signin" as const } : {}), exp } satisfies StatePayload;
  const cookie = stateCookie(signPayload(payload, d.sessionSecret), STATE_TTL_SECONDS, d);
  const url = d.google.authUrl({
    redirectUri: `${d.baseUrl}${CALLBACK_PATH}`,
    state,
    codeChallenge: pkceS256(verifier),
    extraScopes: packScopes(add),
    signInOnly,
  });
  return redirect(url, [cookie]);
}

/** GET /api/connect/youtube/start: needs a signed-in user; sends them to Google to pick a channel. */
export async function handleYoutubeStart(req: Request, d: ConnectDeps): Promise<Response> {
  const user = await sessionUser(req, d);
  if (!user) return redirect(`${d.baseUrl}/api/connect/google/start?return_to=${encodeURIComponent("/account")}`);
  const state = randomToken(24);
  const verifier = randomToken(48);
  const exp = Math.floor(d.now() / 1000) + STATE_TTL_SECONDS;
  const payload = { typ: "oauth_state", state, verifier, returnTo: "/account", add: ["youtube"], mode: "youtube_channel", exp } satisfies StatePayload;
  const url = d.google.authUrl({
    redirectUri: `${d.baseUrl}${CALLBACK_PATH}`,
    state,
    codeChallenge: pkceS256(verifier),
    onlyScopes: ["openid", "email", ...SCOPE_PACKS.youtube],
  });
  return redirect(url, [stateCookie(signPayload(payload, d.sessionSecret), STATE_TTL_SECONDS, d)]);
}

export function sessionUser(req: Request, d: Pick<ConnectDeps, "sessionSecret" | "now" | "repo">) {
  return getSessionUserFromCookieHeader(req.headers.get("cookie"), {
    secret: () => d.sessionSecret,
    now: d.now,
    userExists: async (id) => (await d.repo.getAccount(id)) !== null,
  });
}

export async function handleCallback(req: Request, d: ConnectDeps): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const clearState = stateCookie("", 0, d);
  const fail = (title: string, body: string, status = 400, returnTo = "/account") =>
    htmlPage({ title, status, bodyHtml: body + retryLink(returnTo, saved?.mode === "signin"), setCookies: [clearState] });

  const verified = verifyPayload<StatePayload>(
    readCookie(req.headers.get("cookie"), STATE_COOKIE),
    d.sessionSecret,
    Math.floor(d.now() / 1000),
  );
  const saved = verified?.typ === "oauth_state" ? verified : null;
  const returnTo = saved ? sanitizeReturnTo(saved.returnTo) : "/account";

  if (params.get("error") === "access_denied") {
    if (saved?.mode === "signin") return fail("Sign-in cancelled", "<p>You did not complete the Google sign-in, so nothing changed.</p>", 200, returnTo);
    return fail(
      "Google access was not granted",
      "<p>You chose not to share access, so nothing was connected. We only ever request read-only access to Google Analytics and Search Console, and you can disconnect at any time.</p>",
      200,
      returnTo,
    );
  }

  const stateParam = params.get("state");
  if (!saved || !stateParam || !safeEqual(stateParam, saved.state)) {
    return fail(
      "Sign-in link expired or invalid",
      "<p>We could not confirm this sign-in request (it may have expired or been opened in a different browser). Please start again.</p>",
    );
  }
  if (params.get("error")) {
    return fail("Google sign-in failed", "<p>Google reported a problem during sign-in. Please try again.</p>", 400, returnTo);
  }
  const code = params.get("code");
  if (!code) return fail("Google sign-in failed", "<p>Google did not return an authorization code. Please try again.</p>", 400, returnTo);

  let tokens;
  let identity;
  try {
    tokens = await d.google.exchangeCode({ code, redirectUri: `${d.baseUrl}${CALLBACK_PATH}`, codeVerifier: saved.verifier });
    identity = d.google.verifyIdToken(tokens.idToken);
  } catch (err) {
    if (err instanceof EmailNotVerifiedError) {
      return fail(
        "Verify your Google email first",
        "<p>The email address on this Google account is not verified, so we cannot sign you in with it. Verify it in your Google account settings, or use a different Google account.</p>",
        403,
        returnTo,
      );
    }
    return fail("Google sign-in failed", "<p>We could not complete the sign-in with Google. Please try again.</p>", 502, returnTo);
  }

  if (saved.mode === "youtube_channel") return finishYoutubeChannel(req, d, { tokens, identity, returnTo, fail, clearState });
  if (saved.mode === "signin") return finishSignIn(d, { identity, returnTo, fail, clearState });

  const missing = missingScopes(tokens.scope, packScopes(parsePacks(saved.add ?? [])));
  if (missing.length > 0) {
    const names: Record<string, string> = {
      [REQUIRED_SCOPES[0]]: "Google Analytics (read-only)",
      [REQUIRED_SCOPES[1]]: "Search Console (read-only)",
      [GOOGLE_SCOPE_YOUTUBE]: "YouTube channel data (read-only)",
      [GOOGLE_SCOPE_YOUTUBE_ANALYTICS]: "YouTube Analytics (read-only)",
    };
    const list = missing.map((s) => `<li>${escapeHtml(names[s] ?? s)}</li>`).join("");
    return fail(
      "Permissions missing",
      `<p>Google did not grant everything we need. Missing access:</p><ul>${list}</ul><p>On the Google consent screen, leave all of the requested checkboxes ticked, then continue.</p>`,
      400,
      returnTo,
    );
  }
  if (!tokens.refreshToken) {
    return fail(
      "Google did not allow offline access",
      "<p>Google did not give us a refresh token, so we could not keep reading your data between sessions. Please try again and approve all of the requested access. If it keeps happening, remove this app at myaccount.google.com/permissions and connect again.</p>",
      400,
      returnTo,
    );
  }

  const now = new Date(d.now());
  const grant = await d.repo.findPendingGrant(identity.email.toLowerCase());
  // A returning account that deleted its data keeps its previous plan state (no fresh trial, no lifted suspension).
  // An explicit admin grant still wins.
  const tomb = grant ? null : await d.repo.findTombstone(sha256Hex(identity.sub));
  const plan = grant?.plan ?? tomb?.plan ?? d.defaultPlan ?? DEFAULT_PLAN_FOR_NEW_USERS;
  const trialEndsAt = tomb
    ? tomb.trialEndsAt
    : plan === "internal"
      ? null
      : new Date(now.getTime() + d.trialDays * 86_400_000);
  const user = await d.repo.upsertUser({
    googleSub: identity.sub,
    email: identity.email,
    name: identity.name,
    now,
    newUser: { plan, trialEndsAt },
  });
  if (grant && user.created) {
    await d.repo.markGrantApplied(identity.email.toLowerCase(), now);
    await d.repo.audit({ actor: "system", action: "admin.grant.applied", target: user.id, meta: { plan: grant.plan } });
  }
  const enc = d.encrypt(tokens.refreshToken);
  await d.repo.upsertConnection({
    userId: user.id,
    googleSub: identity.sub,
    googleEmail: identity.email,
    refreshTokenEnc: enc.payload,
    encKeyVersion: enc.keyVersion,
    scopes: tokens.scope.split(/\s+/).filter(Boolean),
    now,
  });
  await d.repo.audit({ actor: `user:${user.id}`, action: "google.connect", target: user.id, meta: { newUser: user.created } });

  const session = createSessionCookie({ userId: user.id, email: user.email }, { secret: () => d.sessionSecret, now: d.now });
  return redirect(`${d.baseUrl}${returnTo}`, [session, clearState]);
}

/**
 * Session for an existing account only. Never creates a user or touches stored connections, and the tokens Google
 * returns are discarded (revoking them would revoke the whole grant, including the stored refresh token).
 */
async function finishSignIn(
  d: ConnectDeps,
  c: {
    identity: { sub: string; email: string; name: string | null };
    returnTo: string;
    fail: (title: string, body: string, status?: number, returnTo?: string) => Response;
    clearState: string;
  },
): Promise<Response> {
  const user = await d.repo.signInExistingUser({ googleSub: c.identity.sub, email: c.identity.email, name: c.identity.name, now: new Date(d.now()) });
  if (!user) {
    return c.fail(
      "No account found",
      '<p>There is no account here for that Google address yet. Pick the address you used before, or <a href="/account">go to the account page</a> and choose Connect Google to register.</p>',
      404,
      c.returnTo,
    );
  }
  await d.repo.audit({ actor: `user:${user.id}`, action: "google.signin", target: user.id });
  const session = createSessionCookie({ userId: user.id, email: user.email }, { secret: () => d.sessionSecret, now: d.now });
  return redirect(`${d.baseUrl}${c.returnTo}`, [session, c.clearState]);
}

async function finishYoutubeChannel(
  req: Request,
  d: ConnectDeps,
  c: {
    tokens: { accessToken?: string; refreshToken?: string; scope: string };
    identity: { email: string };
    returnTo: string;
    fail: (title: string, body: string, status?: number, returnTo?: string) => Response;
    clearState: string;
  },
): Promise<Response> {
  const user = await sessionUser(req, d);
  if (!user) {
    return c.fail("Sign in first", "<p>Your session ended while you were on Google. Sign in again, then add the channel.</p>", 401, "/account");
  }
  const granted = new Set(c.tokens.scope.split(/\s+/).filter(Boolean));
  const missing = SCOPE_PACKS.youtube.filter((s) => !granted.has(s));
  if (missing.length > 0) {
    return c.fail(
      "Permissions missing",
      "<p>Google did not grant the YouTube access we need. On the Google screen, leave all of the requested checkboxes ticked, then try again.</p>",
      400,
      "/account",
    );
  }
  if (!c.tokens.refreshToken || !c.tokens.accessToken) {
    return c.fail(
      "Google did not allow offline access",
      "<p>Google did not give us what we need to keep reading this channel between sessions. Please try again and approve all of the requested access.</p>",
      400,
      "/account",
    );
  }
  let channel;
  try {
    channel = await d.google.fetchChannel(c.tokens.accessToken);
  } catch {
    return c.fail("Could not read the channel", "<p>We could not read your YouTube channel from Google. Please try again in a moment.</p>", 502, "/account");
  }
  if (!channel) {
    return c.fail(
      "No YouTube channel found",
      "<p>The Google account or channel you picked has no YouTube channel. Pick the account and channel you want to share, then try again.</p>",
      400,
      "/account",
    );
  }
  const now = new Date(d.now());
  const enc = d.encrypt(c.tokens.refreshToken);
  await d.repo.upsertYoutubeConnection({
    userId: user.userId,
    channelId: channel.channelId,
    channelTitle: channel.title,
    googleEmail: c.identity.email,
    refreshTokenEnc: enc.payload,
    encKeyVersion: enc.keyVersion,
    scopes: c.tokens.scope.split(/\s+/).filter(Boolean),
    now,
  });
  await d.repo.audit({ actor: `user:${user.userId}`, action: "youtube.connect", target: user.userId, meta: { channelId: channel.channelId } });
  return redirect(`${d.baseUrl}/account?msg=youtube_added`, [c.clearState]);
}
