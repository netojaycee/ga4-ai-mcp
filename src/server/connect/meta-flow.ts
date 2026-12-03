import { getSessionUserFromCookieHeader, verifyCsrf } from "@/server/auth/session";
import { META_REQUIRED_PERMISSIONS, type MetaClient } from "@/server/meta/graph";
import { randomToken, safeEqual } from "@/server/security/hash";
import { originOk, type AccountDeps } from "./account";
import { sessionUser, type ConnectDeps } from "./flow";
import { escapeHtml, htmlPage, redirect } from "./html";
import { readCookie, serializeCookie, signPayload, verifyPayload } from "./signed";

export const META_STATE_COOKIE = "ga_meta_state";
export const META_CALLBACK_PATH = "/api/connect/meta/callback";
const STATE_COOKIE_PATH = "/api/connect/meta";
const STATE_TTL_SECONDS = 10 * 60;

export interface MetaConnectDeps extends Pick<ConnectDeps, "repo" | "baseUrl" | "sessionSecret" | "encrypt" | "now" | "secure"> {
  /** Null when Meta is not configured in the environment. */
  meta: MetaClient | null;
}

interface MetaStatePayload {
  /** Domain separation from the session cookie and the Google state cookie, which share the signing secret. */
  typ: "meta_state";
  state: string;
  exp: number;
}

const stateCookie = (value: string, maxAge: number, d: Pick<MetaConnectDeps, "secure">) =>
  serializeCookie(META_STATE_COOKIE, value, { maxAgeSeconds: maxAge, path: STATE_COOKIE_PATH, secure: d.secure });

const notConfigured = () =>
  htmlPage({
    title: "Facebook and Instagram are not available",
    status: 503,
    bodyHtml: "<p>This service has not been set up for Facebook and Instagram yet.</p>",
  });

/** GET /api/connect/meta/start: needs a signed-in user; sends them to Facebook to share their Pages and Instagram (read-only). */
export async function handleMetaStart(req: Request, d: MetaConnectDeps): Promise<Response> {
  if (!d.meta) return notConfigured();
  const user = await sessionUser(req, d);
  if (!user) return redirect(`${d.baseUrl}/api/connect/google/start?return_to=${encodeURIComponent("/account")}`);
  const state = randomToken(24);
  const exp = Math.floor(d.now() / 1000) + STATE_TTL_SECONDS;
  const cookie = stateCookie(signPayload({ typ: "meta_state", state, exp } satisfies MetaStatePayload, d.sessionSecret), STATE_TTL_SECONDS, d);
  return redirect(d.meta.authUrl({ redirectUri: `${d.baseUrl}${META_CALLBACK_PATH}`, state }), [cookie]);
}

export async function handleMetaCallback(req: Request, d: MetaConnectDeps): Promise<Response> {
  if (!d.meta) return notConfigured();
  const meta = d.meta;
  const params = new URL(req.url).searchParams;
  const clear = stateCookie("", 0, d);
  const fail = (title: string, body: string, status = 400) =>
    htmlPage({
      title,
      status,
      bodyHtml: `${body}<p><a class="btn primary" href="/api/connect/meta/start">Try connecting again</a></p>`,
      setCookies: [clear],
    });

  if (params.get("error")) {
    return fail(
      "Facebook access was not granted",
      "<p>You chose not to share access, so nothing was connected. We only ever request read-only access to Page and Instagram insights, and you can remove the connection at any time.</p>",
      200,
    );
  }

  const verified = verifyPayload<MetaStatePayload>(readCookie(req.headers.get("cookie"), META_STATE_COOKIE), d.sessionSecret, Math.floor(d.now() / 1000));
  const saved = verified?.typ === "meta_state" ? verified : null;
  const stateParam = params.get("state");
  if (!saved || !stateParam || !safeEqual(stateParam, saved.state)) {
    return fail("Connect link expired or invalid", "<p>We could not confirm this request (it may have expired or been opened in a different browser). Please start again.</p>");
  }
  const code = params.get("code");
  if (!code) return fail("Facebook did not respond", "<p>Facebook did not return an authorization code. Please try again.</p>");

  const user = await sessionUser(req, d);
  if (!user) return fail("Sign in first", "<p>Your session ended while you were on Facebook. Sign in again on the account page, then connect.</p>", 401);

  let token: string;
  let expiresInSec: number | null;
  let me: { id: string; name: string | null };
  let granted: string[];
  try {
    const first = await meta.exchangeCode({ code, redirectUri: `${d.baseUrl}${META_CALLBACK_PATH}` });
    // A failed extension is not fatal: the short-lived token works for now and the account page will ask for a reconnect.
    const long = await meta.extendToken(first.accessToken).catch(() => first);
    token = long.accessToken;
    expiresInSec = long.expiresInSec;
    me = await meta.me(token);
    granted = await meta.grantedPermissions(token);
  } catch {
    return fail("Could not complete the Facebook connection", "<p>We could not finish connecting with Facebook. Please try again in a moment.</p>", 502);
  }

  const missing = META_REQUIRED_PERMISSIONS.filter((p) => !granted.includes(p));
  if (missing.length > 0) {
    const list = missing.map((p) => `<li>${escapeHtml(p)}</li>`).join("");
    return fail(
      "Permissions missing",
      `<p>Facebook did not grant everything we need (all read-only). Missing:</p><ul>${list}</ul><p>On the Facebook screen, leave every permission switched on and choose the Pages and Instagram accounts to share, then continue.</p>`,
    );
  }

  const now = new Date(d.now());
  const enc = d.encrypt(token);
  await d.repo.upsertMetaConnection({
    userId: user.userId,
    metaUserId: me.id,
    metaName: me.name,
    tokenEnc: enc.payload,
    encKeyVersion: enc.keyVersion,
    scopes: granted,
    expiresAt: expiresInSec ? new Date(d.now() + expiresInSec * 1000) : null,
    now,
  });
  await d.repo.audit({ actor: `user:${user.userId}`, action: "meta.connect", target: user.userId, meta: { permissions: granted.length } });
  return redirect(`${d.baseUrl}/account?msg=meta_added`, [clear]);
}

/** POST /api/connect/meta/manage: removes one Facebook login (revokes it at Meta). CSRF and Origin checked. */
export async function handleMetaManage(req: Request, d: AccountDeps): Promise<Response> {
  const cookie = req.headers.get("cookie");
  const user = await getSessionUserFromCookieHeader(cookie, {
    secret: () => d.sessionSecret,
    now: d.now,
    userExists: async (id) => (await d.repo.getAccount(id)) !== null,
    ...d.session,
  });
  if (!user) return redirect(`${d.baseUrl}/account`, [], 303);

  let form: FormData | null = null;
  try {
    form = await req.formData();
  } catch {
    form = null;
  }
  const token = String(form?.get("csrf") ?? "") || null;
  if (!originOk(req, d.baseUrl) || !verifyCsrf(cookie, token, d.sessionSecret)) {
    return htmlPage({
      title: "Request could not be verified",
      status: 403,
      bodyHtml: '<p>The security check for this request failed. Go back to your <a href="/account">account page</a>, reload it and try again.</p>',
    });
  }
  const id = String(form?.get("id") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id) || String(form?.get("op") ?? "") !== "remove") return redirect(`${d.baseUrl}/account`, [], 303);

  const removed = await d.repo.removeMetaConnection(user.userId, id);
  if (removed) {
    let revoked = false;
    try {
      revoked = d.meta ? await d.meta.revoke(d.decrypt(removed.tokenEnc), removed.metaUserId) : false;
    } catch {
      revoked = false;
    }
    await d.repo.audit({ actor: `user:${user.userId}`, action: "meta.remove", target: user.userId, meta: { metaRevoked: revoked } });
  }
  return redirect(`${d.baseUrl}/account?msg=meta_removed`, [], 303);
}
