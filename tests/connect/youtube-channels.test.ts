import { describe, expect, it } from "vitest";
import { SESSION_COOKIE, createSessionCookie, csrfTokenFor } from "@/server/auth/session";
import { handleAccountAction, handleYoutubeManage, type AccountDeps } from "@/server/connect/account";
import { STATE_COOKIE, handleCallback, handleYoutubeStart } from "@/server/connect/flow";
import { SCOPE_PACKS } from "@/server/connect/google";
import { BASE, FakeGoogle, FakeRepo, NOW, SECRET, cookieFrom, makeDeps } from "./fakes";

const YT_SCOPES = ["openid", "email", ...SCOPE_PACKS.youtube];

async function world() {
  const repo = new FakeRepo();
  const google = new FakeGoogle();
  const { id } = await repo.upsertUser({
    googleSub: "sub-1",
    email: "a@example.com",
    name: "Ann",
    now: new Date(NOW),
    newUser: { plan: "trial", trialEndsAt: null },
  });
  const session = createSessionCookie({ userId: id, email: "a@example.com" }, { secret: () => SECRET, now: () => NOW }).split(";")[0];
  const deps = makeDeps(repo, google);
  google.tokens = { ...google.tokens, accessToken: "access-1", refreshToken: "refresh-yt-1", scope: YT_SCOPES.join(" ") };
  return { repo, google, deps, id, session };
}

const startReq = (session: string | null) =>
  new Request(`${BASE}/api/connect/youtube/start`, { headers: session ? { cookie: session } : {} });

async function addChannel(w: Awaited<ReturnType<typeof world>>) {
  const start = await handleYoutubeStart(startReq(w.session), w.deps);
  const loc = new URL(start.headers.get("location")!);
  const state = loc.searchParams.get("state")!;
  const stateCookie = cookieFrom(start, STATE_COOKIE);
  const res = await handleCallback(
    new Request(`${BASE}/api/connect/google/callback?code=c&state=${state}`, { headers: { cookie: `${stateCookie}; ${w.session}` } }),
    w.deps,
  );
  return { start, loc, res };
}

describe("adding a YouTube channel", () => {
  it("sends a signed-in user to Google asking only for identity + YouTube scopes", async () => {
    const w = await world();
    const { loc } = await addChannel(w);
    expect(loc.searchParams.get("scope")!.split(" ").sort()).toEqual([...YT_SCOPES].sort());
    expect(loc.searchParams.get("prompt")).toBe("select_account consent");
  });

  it("a signed-out visitor is sent to normal sign-in first", async () => {
    const w = await world();
    const res = await handleYoutubeStart(startReq(null), w.deps);
    expect(res.headers.get("location")).toContain("/api/connect/google/start?return_to=%2Faccount");
  });

  it("stores the channel (encrypted), makes the first one default, and does not touch the session or main connection", async () => {
    const w = await world();
    const { res } = await addChannel(w);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${BASE}/account?msg=youtube_added`);
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
    expect(w.repo.youtube).toHaveLength(1);
    expect(w.repo.youtube[0]).toMatchObject({ userId: w.id, channelId: "UCaaaaaaaaaaaaaaaaaaaaaa", isDefault: true, refreshTokenEnc: "v1.enc(refresh-yt-1)" });
    expect(JSON.stringify(w.repo.youtube)).not.toContain('"refresh-yt-1"');
    expect(w.repo.connections.size).toBe(0);
    expect(w.repo.audits.at(-1)).toMatchObject({ action: "youtube.connect" });
  });

  it("a second channel is added without becoming default; the same channel twice only updates", async () => {
    const w = await world();
    await addChannel(w);
    w.google.channel = { channelId: "UCbbbbbbbbbbbbbbbbbbbbbb", title: "Second" };
    await addChannel(w);
    await addChannel(w);
    expect(w.repo.youtube.map((y) => [y.channelId, y.isDefault])).toEqual([
      ["UCaaaaaaaaaaaaaaaaaaaaaa", true],
      ["UCbbbbbbbbbbbbbbbbbbbbbb", false],
    ]);
  });

  it("refuses when Google did not grant the YouTube scopes, or the account has no channel", async () => {
    const w = await world();
    w.google.tokens = { ...w.google.tokens, scope: "openid email" };
    expect((await addChannel(w)).res.status).toBe(400);
    w.google.tokens = { ...w.google.tokens, scope: YT_SCOPES.join(" ") };
    w.google.channel = null;
    const noChannel = await addChannel(w);
    expect(noChannel.res.status).toBe(400);
    expect(await noChannel.res.text()).toContain("No YouTube channel");
    expect(w.repo.youtube).toHaveLength(0);
  });

  it("refuses when the session ended on the way back", async () => {
    const w = await world();
    const start = await handleYoutubeStart(startReq(w.session), w.deps);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const res = await handleCallback(
      new Request(`${BASE}/api/connect/google/callback?code=c&state=${state}`, { headers: { cookie: cookieFrom(start, STATE_COOKIE) } }),
      w.deps,
    );
    expect(res.status).toBe(401);
    expect(w.repo.youtube).toHaveLength(0);
  });
});

describe("managing channels", () => {
  async function two() {
    const w = await world();
    await addChannel(w);
    w.google.channel = { channelId: "UCbbbbbbbbbbbbbbbbbbbbbb", title: "Second" };
    await addChannel(w);
    const accountDeps: AccountDeps = {
      google: w.google,
      repo: w.repo,
      baseUrl: BASE,
      sessionSecret: SECRET,
      decrypt: (p) => p.replace(/^v1\.enc\((.*)\)$/, "$1"),
      now: () => NOW,
    };
    return { ...w, accountDeps, csrf: csrfTokenFor(w.session, SECRET)! };
  }
  const post = (cookie: string, fields: Record<string, string>, origin: string | null = BASE) =>
    new Request(`${BASE}/api/connect/youtube/manage`, { method: "POST", headers: { cookie, ...(origin ? { origin } : {}) }, body: new URLSearchParams(fields) });

  it("make default switches the default", async () => {
    const t = await two();
    const second = t.repo.youtube[1];
    const res = await handleYoutubeManage(post(t.session, { csrf: t.csrf, op: "default", id: second.id }), t.accountDeps);
    expect(res.status).toBe(303);
    expect(t.repo.youtube.map((y) => y.isDefault)).toEqual([false, true]);
  });

  it("remove revokes that channel's token at Google, keeps the other, and promotes a new default", async () => {
    const t = await two();
    const first = t.repo.youtube[0];
    await handleYoutubeManage(post(t.session, { csrf: t.csrf, op: "remove", id: first.id }), t.accountDeps);
    expect(t.google.revoked).toEqual(["refresh-yt-1"]);
    expect(t.repo.youtube).toHaveLength(1);
    expect(t.repo.youtube[0].isDefault).toBe(true);
  });

  it("rejects missing csrf, foreign origin, other users' ids and junk", async () => {
    const t = await two();
    const id = t.repo.youtube[0].id;
    expect((await handleYoutubeManage(post(t.session, { op: "remove", id }), t.accountDeps)).status).toBe(403);
    expect((await handleYoutubeManage(post(t.session, { csrf: t.csrf, op: "remove", id }, "https://evil.example"), t.accountDeps)).status).toBe(403);
    expect(t.repo.youtube).toHaveLength(2);

    const other = await t.repo.upsertUser({ googleSub: "sub-2", email: "b@example.com", name: null, now: new Date(NOW), newUser: { plan: "trial", trialEndsAt: null } });
    await t.repo.upsertYoutubeConnection({ userId: other.id, channelId: "UCcccccccccccccccccccccc", channelTitle: "Theirs", googleEmail: "b@example.com", refreshTokenEnc: "v1.enc(theirs)", encKeyVersion: 1, scopes: [], now: new Date(NOW) });
    const theirs = t.repo.youtube.find((y) => y.userId === other.id)!;
    await handleYoutubeManage(post(t.session, { csrf: t.csrf, op: "remove", id: theirs.id }), t.accountDeps);
    await handleYoutubeManage(post(t.session, { csrf: t.csrf, op: "default", id: theirs.id }), t.accountDeps);
    expect(t.repo.youtube.find((y) => y.id === theirs.id)).toBeDefined();
    expect(t.google.revoked).toEqual([]);
    expect((await handleYoutubeManage(post(t.session, { csrf: t.csrf, op: "nuke", id }), t.accountDeps)).status).toBe(303);
    expect(t.repo.youtube.filter((y) => y.userId === t.id)).toHaveLength(2);
  });

  it("Disconnect Google also revokes and deletes every channel token", async () => {
    const t = await two();
    await t.repo.upsertConnection({ userId: t.id, googleSub: "sub-1", googleEmail: "a@example.com", refreshTokenEnc: "v1.enc(main)", encKeyVersion: 1, scopes: [], now: new Date(NOW) });
    const res = await handleAccountAction(
      new Request(`${BASE}/x`, { method: "POST", headers: { cookie: t.session, origin: BASE }, body: new URLSearchParams({ csrf: t.csrf }) }),
      t.accountDeps,
      "disconnect",
    );
    expect(res.status).toBe(303);
    expect([...t.google.revoked].sort()).toEqual(["main", "refresh-yt-1", "refresh-yt-1"]);
    expect(t.repo.youtube.filter((y) => y.userId === t.id)).toHaveLength(0);
  });
});
