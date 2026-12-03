import { z } from "zod";
import { ToolError } from "@/server/errors";

export const GRAPH_VERSION = "v27.0";
export const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const DIALOG_URL = `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`;

/** Read-only. Must match the permissions of the Facebook Login for Business configuration in the Meta app. */
export const META_REQUIRED_PERMISSIONS = [
  "pages_show_list",
  "pages_read_engagement",
  "read_insights",
  "instagram_basic",
  "instagram_manage_insights",
] as const;

export interface MetaTokens {
  accessToken: string;
  /** Seconds until the token expires, when Meta says. */
  expiresInSec: number | null;
}

/** Everything the connect flow needs from Meta. Fakeable in tests. */
export interface MetaClient {
  authUrl(p: { redirectUri: string; state: string }): string;
  exchangeCode(p: { code: string; redirectUri: string }): Promise<MetaTokens>;
  /** Trades a user token for a long-lived one (about 60 days). */
  extendToken(token: string): Promise<MetaTokens>;
  me(token: string): Promise<{ id: string; name: string | null }>;
  /** Permissions the person actually granted. */
  grantedPermissions(token: string): Promise<string[]>;
  /** Best effort; never throws. */
  revoke(token: string, metaUserId: string): Promise<boolean>;
}

export type GraphGetFn = (token: string, path: string, params?: Record<string, string>) => Promise<unknown>;

const errorBody = z
  .object({
    error: z.object({ message: z.string().optional(), code: z.number().optional(), error_subcode: z.number().optional() }).loose(),
  })
  .loose();

const safeMessage = (m: string | undefined) =>
  (m ?? "").replace(/access_token=[^&\s"]+/gi, "access_token=[hidden]").replace(/\s+/g, " ").slice(0, 300);

/** Turns a Meta error response into something an LLM and its user can act on. Never includes the request URL or any token. */
export function mapMetaError(json: unknown, status: number): ToolError {
  const parsed = errorBody.safeParse(json);
  const code = parsed.success ? parsed.data.error.code : undefined;
  const msg = parsed.success ? safeMessage(parsed.data.error.message) : "";
  if (code === 190) {
    return new ToolError(
      "reconnect_required",
      "Meta no longer accepts the saved Facebook login (it expired or access was removed). Ask the user to reconnect Facebook and Instagram on their account page.",
    );
  }
  if (code === 10 || (code !== undefined && code >= 200 && code <= 299)) {
    return new ToolError(
      "permission_denied",
      `Meta refused access: the Facebook login lacks a permission or the person has no role on this Page or Instagram account. ${msg}`.trim(),
    );
  }
  if (code !== undefined && ([4, 17, 32, 613].includes(code) || (code >= 80000 && code <= 80014))) {
    return new ToolError("rate_limited", "Meta is rate limiting this app or account. Wait a few minutes and try again, or ask for a smaller date range.");
  }
  if (code === 100 || code === 33) {
    return new ToolError("invalid_input", `Meta rejected the request: ${msg || "an input was not valid for this account"}`);
  }
  return new ToolError("upstream_error", `Meta returned an error (HTTP ${status}${code !== undefined ? `, code ${code}` : ""}). ${msg}`.trim());
}

/** GET against the Graph API. The token goes in the query string only for the request itself and is never logged or put in errors. */
export function createGraphGet(fetchImpl: typeof fetch = fetch): GraphGetFn {
  return async (token, path, params = {}) => {
    const url = new URL(`${GRAPH_BASE}/${path.replace(/^\/+/, "")}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set("access_token", token);
    let res: Response;
    try {
      res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new ToolError("upstream_error", "Could not reach Meta right now. Try again in a moment.");
    }
    const json: unknown = await res.json().catch(() => undefined);
    if (!res.ok) throw mapMetaError(json, res.status);
    return json;
  };
}

export const graphGet: GraphGetFn = (token, path, params) => createGraphGet()(token, path, params);

const tokenBody = z.object({ access_token: z.string().min(1), expires_in: z.number().positive().optional() }).loose();
const meBody = z.object({ id: z.string().min(1), name: z.string().optional() }).loose();
const permissionsBody = z.object({ data: z.array(z.object({ permission: z.string(), status: z.string() }).loose()).default([]) }).loose();

export function createMetaClient(cfg: { appId: string; appSecret: string; configId: string; fetchImpl?: typeof fetch }): MetaClient {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const get = createGraphGet(fetchImpl);

  async function tokenRequest(params: Record<string, string>): Promise<MetaTokens> {
    let res: Response;
    try {
      res = await fetchImpl(`${GRAPH_BASE}/oauth/access_token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ client_id: cfg.appId, client_secret: cfg.appSecret, ...params }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error("Meta token endpoint was unreachable");
    }
    // Never put the body in errors: it can carry tokens.
    if (!res.ok) throw new Error(`Meta token endpoint returned HTTP ${res.status}`);
    const parsed = tokenBody.safeParse(await res.json().catch(() => undefined));
    if (!parsed.success) throw new Error("Meta token response was not in the expected shape");
    return { accessToken: parsed.data.access_token, expiresInSec: parsed.data.expires_in ?? null };
  }

  return {
    authUrl({ redirectUri, state }) {
      const u = new URL(DIALOG_URL);
      u.search = new URLSearchParams({
        client_id: cfg.appId,
        redirect_uri: redirectUri,
        state,
        // The configuration fixes the (read-only) permissions; scope is intentionally not sent.
        config_id: cfg.configId,
        response_type: "code",
        override_default_response_type: "true",
      }).toString();
      return u.toString();
    },
    exchangeCode: ({ code, redirectUri }) => tokenRequest({ code, redirect_uri: redirectUri }),
    extendToken: (token) => tokenRequest({ grant_type: "fb_exchange_token", fb_exchange_token: token }),
    async me(token) {
      const parsed = meBody.parse(await get(token, "me", { fields: "id,name" }));
      return { id: parsed.id, name: parsed.name ?? null };
    },
    async grantedPermissions(token) {
      const parsed = permissionsBody.parse(await get(token, "me/permissions"));
      return parsed.data.filter((p) => p.status === "granted").map((p) => p.permission);
    },
    async revoke(token, metaUserId) {
      try {
        const url = new URL(`${GRAPH_BASE}/${encodeURIComponent(metaUserId)}/permissions`);
        url.searchParams.set("access_token", token);
        const res = await fetchImpl(url, { method: "DELETE", signal: AbortSignal.timeout(15_000) });
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}
