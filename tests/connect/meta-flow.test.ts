import { describe, expect, it } from "vitest";
import { SESSION_COOKIE, createSessionCookie, csrfTokenFor } from "@/server/auth/session";
import { disconnectUser, type AccountDeps } from "@/server/connect/account";
import { META_STATE_COOKIE, handleMetaCallback, handleMetaManage, handleMetaStart } from "@/server/connect/meta-flow";
import { META_REQUIRED_PERMISSIONS } from "@/server/meta/graph";
import { BASE, FakeGoogle, FakeMeta, FakeRepo, NOW, SECRET, cookieFrom, makeMetaDeps } from "./fakes";

async function world() {
  const repo = new FakeRepo();
  const meta = new FakeMeta();
  const { id } = await repo.upsertUser({ googleSub: "sub-1", email: "a@example.com", name: "Ann", now: new Date(NOW), newUser: { plan: "trial", trialEndsAt: null } });
  const session = createSessionCookie({ userId: id, email: "a@example.com" }, { secret: () => SECRET, now: () => NOW }).split(";")[0];
  return { repo, meta, deps: makeMetaDeps(repo, meta), id, session };
}
type World = Awaited<ReturnType<typeof world>>;

const startReq = (session: string | null) => new Request(`${BASE}/api/connect/meta/start`, { headers: session ? { cookie: session } : {} });

async function connect(w: World, query = "") {
  const start = await handleMetaStart(startReq(w.session), w.deps);
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const stateCookie = cookieFrom(start, META_STATE_COOKIE);
  const res = await handleMetaCallback(
    new Request(`${BASE}/api/connect/meta/callback?code=c&state=${state}${query}`, { headers: { cookie: `${stateCookie}; ${w.session}` } }),
    w.deps,
  );
  return { start, state, stateCookie, res };
}

describe("starting the Meta connection", () => {
  it("is off when Meta is not configured", async () => {
    const w = await world();
    const res = await handleMetaStart(startReq(w.session), makeMetaDeps(w.repo, null));
    expect(res.status).toBe(503);
  });

  it("sends a signed-out visitor to normal sign-in first", async () => {
    const w = await world();
    const res = await handleMetaStart(startReq(null), w.deps);
    expect(res.headers.get("location")).toContain("/api/connect/google/start?return_to=%2Faccount");
  });

  it("redirects a signed-in user to Facebook with our callback and a signed, httpOnly state cookie", async () => {
    const w = await world();
    const res = await handleMetaStart(startReq(w.session), w.deps);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.origin).toBe("https://www.facebook.com");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${BASE}/api/connect/meta/callback`);
    const cookie = res.headers.getSetCookie()[0];
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
  });
});

describe("Meta callback", () => {
  it("stores one encrypted long-lived token for the signed-in user, never the raw token or a Facebook name in the audit log", async () => {
    const w = await world();
    const { res } = await connect(w);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${BASE}/account?msg=meta_added`);
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
    expect(w.meta.extended).toEqual(["short-lived-token"]);
    expect(w.repo.metaRows).toHaveLength(1);
    expect(w.repo.metaRows[0]).toMatchObject({
      userId: w.id,
      metaUserId: "fb-user-1",
      tokenEnc: "v1.enc(long-lived-token)",
      scopes: [...META_REQUIRED_PERMISSIONS],
      expiresAt: new Date(NOW + 5_184_000 * 1000),
    });
    expect(JSON.stringify(w.repo.metaRows)).not.toContain('"long-lived-token"');
    expect(JSON.stringify(w.repo.metaRows)).not.toContain("short-lived-token");
    expect(w.repo.audits.at(-1)).toMatchObject({ action: "meta.connect", target: w.id });
    expect(JSON.stringify(w.repo.audits)).not.toContain("Fay Book");
  });

  it("falls back to the short-lived token when extending fails", async () => {
    const w = await world();
    w.meta.extendFails = true;
    await connect(w);
    expect(w.repo.metaRows[0]).toMatchObject({ tokenEnc: "v1.enc(short-lived-token)", expiresAt: new Date(NOW + 3600 * 1000) });
  });

  it("connecting the same Facebook account twice updates one row; a second account adds another", async () => {
    const w = await world();
    await connect(w);
    await connect(w);
    w.meta.identity = { id: "fb-user-2", name: "Second" };
    await connect(w);
    expect(w.repo.metaRows.map((m) => m.metaUserId)).toEqual(["fb-user-1", "fb-user-2"]);
  });

  it("rejects a state mismatch or missing cookie without exchanging the code", async () => {
    const w = await world();
    const start = await handleMetaStart(startReq(w.session), w.deps);
    const cookie = cookieFrom(start, META_STATE_COOKIE);
    const bad = await handleMetaCallback(new Request(`${BASE}/api/connect/meta/callback?code=c&state=wrong`, { headers: { cookie: `${cookie}; ${w.session}` } }), w.deps);
    const none = await handleMetaCallback(new Request(`${BASE}/api/connect/meta/callback?code=c&state=x`, { headers: { cookie: w.session } }), w.deps);
    expect(bad.status).toBe(400);
    expect(none.status).toBe(400);
    expect(w.meta.exchanged).toHaveLength(0);
    expect(w.repo.metaRows).toHaveLength(0);
  });

  it("an expired state cookie is rejected", async () => {
    const w = await world();
    const start = await handleMetaStart(startReq(w.session), w.deps);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const late = makeMetaDeps(w.repo, w.meta, { now: () => NOW + 11 * 60_000 });
    const res = await handleMetaCallback(
      new Request(`${BASE}/api/connect/meta/callback?code=c&state=${state}`, { headers: { cookie: `${cookieFrom(start, META_STATE_COOKIE)}; ${w.session}` } }),
      late,
    );
    expect(res.status).toBe(400);
    expect(w.meta.exchanged).toHaveLength(0);
  });

  it("will not attach a Facebook login to anyone without a session", async () => {
    const w = await world();
    const start = await handleMetaStart(startReq(w.session), w.deps);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const res = await handleMetaCallback(
      new Request(`${BASE}/api/connect/meta/callback?code=c&state=${state}`, { headers: { cookie: cookieFrom(start, META_STATE_COOKIE) } }),
      w.deps,
    );
    expect(res.status).toBe(401);
    expect(w.meta.exchanged).toHaveLength(0);
    expect(w.repo.metaRows).toHaveLength(0);
  });

  it("shows a friendly page when the person declines", async () => {
    const w = await world();
    const res = await handleMetaCallback(new Request(`${BASE}/api/connect/meta/callback?error=access_denied&error_reason=user_denied`, { headers: { cookie: w.session } }), w.deps);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("not granted");
    expect(w.repo.metaRows).toHaveLength(0);
  });

  it.each(META_REQUIRED_PERMISSIONS)("requires the %s permission to be granted", async (dropped) => {
    const w = await world();
    w.meta.permissions = META_REQUIRED_PERMISSIONS.filter((p) => p !== dropped);
    const { res } = await connect(w);
    const body = await res.text();
    expect(res.status).toBe(400);
    expect(body).toContain("Permissions missing");
    expect(body).toContain(dropped);
    expect(w.repo.metaRows).toHaveLength(0);
  });

  it("a failing code exchange stores nothing and shows no upstream detail", async () => {
    const w = await world();
    w.meta.exchangeFails = true;
    const { res } = await connect(w);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("exchange failed");
    expect(w.repo.metaRows).toHaveLength(0);
  });
});

describe("managing Facebook logins", () => {
  async function connected() {
    const w = await world();
    await connect(w);
    const accountDeps: AccountDeps = {
      google: new FakeGoogle(),
      meta: w.meta,
      repo: w.repo,
      baseUrl: BASE,
      sessionSecret: SECRET,
      decrypt: (p) => p.replace(/^v1\.enc\((.*)\)$/, "$1"),
      now: () => NOW,
    };
    return { ...w, accountDeps, csrf: csrfTokenFor(w.session, SECRET)! };
  }
  const post = (cookie: string, fields: Record<string, string>, origin: string | null = BASE) =>
    new Request(`${BASE}/api/connect/meta/manage`, { method: "POST", headers: { cookie, ...(origin ? { origin } : {}) }, body: new URLSearchParams(fields) });

  it("remove deletes the login and revokes it at Meta", async () => {
    const t = await connected();
    const res = await handleMetaManage(post(t.session, { csrf: t.csrf, op: "remove", id: t.repo.metaRows[0].id }), t.accountDeps);
    expect(res.status).toBe(303);
    expect(t.repo.metaRows).toHaveLength(0);
    expect(t.meta.revoked).toEqual([{ token: "long-lived-token", metaUserId: "fb-user-1" }]);
    expect(t.repo.audits.at(-1)).toMatchObject({ action: "meta.remove" });
  });

  it("rejects missing csrf, foreign origin, junk, and another user's connection", async () => {
    const t = await connected();
    const id = t.repo.metaRows[0].id;
    expect((await handleMetaManage(post(t.session, { op: "remove", id }), t.accountDeps)).status).toBe(403);
    expect((await handleMetaManage(post(t.session, { csrf: t.csrf, op: "remove", id }, "https://evil.example"), t.accountDeps)).status).toBe(403);
    expect((await handleMetaManage(post(t.session, { csrf: t.csrf, op: "nuke", id }), t.accountDeps)).status).toBe(303);
    expect(t.repo.metaRows).toHaveLength(1);

    const other = await t.repo.upsertUser({ googleSub: "sub-2", email: "b@example.com", name: null, now: new Date(NOW), newUser: { plan: "trial", trialEndsAt: null } });
    await t.repo.upsertMetaConnection({ userId: other.id, metaUserId: "fb-other", metaName: "Other", tokenEnc: "v1.enc(theirs)", encKeyVersion: 1, scopes: [], expiresAt: null, now: new Date(NOW) });
    const theirs = t.repo.metaRows.find((m) => m.userId === other.id)!;
    await handleMetaManage(post(t.session, { csrf: t.csrf, op: "remove", id: theirs.id }), t.accountDeps);
    expect(t.repo.metaRows.find((m) => m.id === theirs.id)).toBeDefined();
    expect(t.meta.revoked).toEqual([]);
  });

  it("Disconnect also revokes and deletes every Facebook login", async () => {
    const t = await connected();
    const out = await disconnectUser(t.accountDeps, t.id, "account.disconnect");
    expect(out.metaRevoked).toBe(true);
    expect(t.meta.revoked).toEqual([{ token: "long-lived-token", metaUserId: "fb-user-1" }]);
    expect(t.repo.metaRows).toHaveLength(0);
  });

  it("Disconnect reports metaRevoked false when Meta is unavailable but still deletes our copy", async () => {
    const t = await connected();
    const out = await disconnectUser({ ...t.accountDeps, meta: null }, t.id, "account.disconnect");
    expect(out.metaRevoked).toBe(false);
    expect(t.repo.metaRows).toHaveLength(0);
  });
});
