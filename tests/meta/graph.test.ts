import { describe, expect, it } from "vitest";
import { GRAPH_BASE, createGraphGet, createMetaClient, mapMetaError } from "@/server/meta/graph";

const cfg = { appId: "1234567890", appSecret: "app-secret-value-0123456789", configId: "98765" };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("authUrl", () => {
  it("uses the configuration id, the code flow and our state, and never a scope parameter", () => {
    const url = new URL(createMetaClient(cfg).authUrl({ redirectUri: "https://x.example/api/connect/meta/callback", state: "st" }));
    expect(url.origin + url.pathname).toBe("https://www.facebook.com/v27.0/dialog/oauth");
    expect(url.searchParams.get("client_id")).toBe(cfg.appId);
    expect(url.searchParams.get("config_id")).toBe(cfg.configId);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("st");
    expect(url.searchParams.get("redirect_uri")).toBe("https://x.example/api/connect/meta/callback");
    expect(url.searchParams.has("scope")).toBe(false);
    expect(url.toString()).not.toContain(cfg.appSecret);
  });
});

describe("token exchange", () => {
  it("posts the secret in the body, not the URL, and returns the token and lifetime", async () => {
    const calls: { url: string; body: string }[] = [];
    const client = createMetaClient({
      ...cfg,
      fetchImpl: (async (url: URL | string, init?: RequestInit) => {
        calls.push({ url: String(url), body: String(init?.body) });
        return jsonResponse({ access_token: "tok", expires_in: 3600 });
      }) as typeof fetch,
    });
    const out = await client.exchangeCode({ code: "abc", redirectUri: "https://x.example/cb" });
    expect(out).toEqual({ accessToken: "tok", expiresInSec: 3600 });
    expect(calls[0].url).toBe(`${GRAPH_BASE}/oauth/access_token`);
    expect(calls[0].body).toContain("client_secret=");
    expect(calls[0].url).not.toContain("client_secret");
  });

  it("extends with fb_exchange_token", async () => {
    let body = "";
    const client = createMetaClient({
      ...cfg,
      fetchImpl: (async (_u: URL | string, init?: RequestInit) => {
        body = String(init?.body);
        return jsonResponse({ access_token: "long", expires_in: 5_184_000 });
      }) as typeof fetch,
    });
    expect((await client.extendToken("short")).accessToken).toBe("long");
    expect(body).toContain("grant_type=fb_exchange_token");
    expect(body).toContain("fb_exchange_token=short");
  });

  it("never puts the response body in errors", async () => {
    const client = createMetaClient({
      ...cfg,
      fetchImpl: (async () => jsonResponse({ error: { message: "secret-detail access_token=LEAK" } }, 400)) as typeof fetch,
    });
    await expect(client.exchangeCode({ code: "c", redirectUri: "r" })).rejects.toThrow(/HTTP 400/);
    await expect(client.exchangeCode({ code: "c", redirectUri: "r" })).rejects.not.toThrow(/LEAK|secret-detail/);
  });

  it("only counts permissions with status granted", async () => {
    const client = createMetaClient({
      ...cfg,
      fetchImpl: (async () =>
        jsonResponse({ data: [{ permission: "read_insights", status: "granted" }, { permission: "pages_show_list", status: "declined" }] })) as typeof fetch,
    });
    expect(await client.grantedPermissions("t")).toEqual(["read_insights"]);
  });

  it("revoke is best effort and never throws", async () => {
    const client = createMetaClient({ ...cfg, fetchImpl: (async () => Promise.reject(new Error("offline"))) as typeof fetch });
    expect(await client.revoke("t", "123")).toBe(false);
  });
});

describe("Graph errors", () => {
  it.each([
    [190, "reconnect_required"],
    [10, "permission_denied"],
    [200, "permission_denied"],
    [4, "rate_limited"],
    [80001, "rate_limited"],
    [100, "invalid_input"],
    [2, "upstream_error"],
  ])("maps Meta code %s to %s", (code, expected) => {
    expect(mapMetaError({ error: { message: "m", code } }, 400).code).toBe(expected);
  });

  it("redacts tokens from Meta's message and never mentions the URL", () => {
    const e = mapMetaError({ error: { message: "bad access_token=SECRET123 here", code: 100 } }, 400);
    expect(e.userMessage).not.toContain("SECRET123");
    expect(e.userMessage).not.toContain("graph.facebook.com");
  });

  it("sends the token only on the request and turns failures into tool errors without it", async () => {
    let seen = "";
    const get = createGraphGet((async (url: URL) => {
      seen = String(url);
      return jsonResponse({ error: { code: 190, message: "expired" } }, 401);
    }) as typeof fetch);
    const err = await get("my-token", "me", { fields: "id" }).catch((e: unknown) => e);
    expect(seen).toContain("access_token=my-token");
    expect((err as { code: string }).code).toBe("reconnect_required");
    expect((err as { userMessage: string }).userMessage).not.toContain("my-token");
  });

  it("reports an unreachable Meta without details", async () => {
    const get = createGraphGet((async () => Promise.reject(new Error("ECONNRESET to https://graph.facebook.com/?access_token=TOK-LEAK-1"))) as typeof fetch);
    const err = (await get("TOK-LEAK-1", "me").catch((e: unknown) => e)) as { userMessage: string };
    expect(err.userMessage).not.toContain("ECONNRESET");
    expect(err.userMessage).not.toContain("TOK-LEAK-1");
  });
});
