import { describe, expect, it } from "vitest";
import { ToolError } from "@/server/errors";
import { loadMetaPages, pickInstagram, pickPage, publicPage, type MetaAuthDeps, type MetaPage, type MetaRow } from "@/server/meta/auth";
import type { GraphGetFn, MetaClient } from "@/server/meta/graph";

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const DAY = 86_400_000;

const row = (over: Partial<MetaRow> = {}): MetaRow => ({
  id: "conn-1",
  metaUserId: "fb-1",
  metaName: "Fay",
  tokenEnc: "enc(token-a)",
  status: "active",
  expiresAt: new Date(NOW + 50 * DAY),
  ...over,
});

const accounts = (...pages: { id: string; name: string; token?: string; ig?: { id: string; username: string } }[]) => ({
  data: pages.map((p) => ({
    id: p.id,
    name: p.name,
    access_token: p.token ?? `page-token-${p.id}`,
    followers_count: 1234,
    ...(p.ig ? { instagram_business_account: { id: p.ig.id, username: p.ig.username, followers_count: 99, media_count: 7 } } : {}),
  })),
});

function setup(rowsByUser: Record<string, MetaRow[]>, graph: GraphGetFn, client: MetaClient | null = null) {
  const marked: string[] = [];
  const saved: { id: string; tokenEnc: string; expiresAt: Date | null }[] = [];
  const asked: string[] = [];
  const deps: MetaAuthDeps = {
    store: {
      list: async (userId) => {
        asked.push(userId);
        return rowsByUser[userId] ?? [];
      },
      markReauth: async (id) => void marked.push(id),
      saveExtended: async (i) => void saved.push({ id: i.id, tokenEnc: i.tokenEnc, expiresAt: i.expiresAt }),
    },
    client,
    graph,
    decrypt: (p) => p.replace(/^enc\((.*)\)$/, "$1"),
    encrypt: (p) => ({ payload: `enc(${p})`, keyVersion: 1 }),
    now: () => NOW,
  };
  return { deps, marked, saved, asked };
}

describe("loadMetaPages", () => {
  it("says to connect when the user has no Facebook login", async () => {
    const { deps } = setup({}, async () => ({}));
    await expect(loadMetaPages("u1", deps)).rejects.toMatchObject({ code: "auth_required" });
  });

  it("only ever reads the asking user's own logins: each token reaches only its owner's Pages", async () => {
    const graph: GraphGetFn = async (token) =>
      token === "token-a" ? accounts({ id: "111111", name: "A Page" }) : accounts({ id: "222222", name: "B Page" });
    const { deps, asked } = setup({ ua: [row()], ub: [row({ id: "conn-2", tokenEnc: "enc(token-b)" })] }, graph);
    const a = await loadMetaPages("ua", deps);
    expect(a.pages.map((p) => p.pageName)).toEqual(["A Page"]);
    const b = await loadMetaPages("ub", deps);
    expect(b.pages.map((p) => p.pageName)).toEqual(["B Page"]);
    expect(asked).toEqual(["ua", "ub"]);
  });

  it("returns Pages with their linked Instagram account", async () => {
    const { deps } = setup({ u: [row()] }, async () => accounts({ id: "111111", name: "Shop", ig: { id: "17841400000000001", username: "shop" } }, { id: "222222", name: "Blog" }));
    const { pages } = await loadMetaPages("u", deps);
    expect(pages[0].instagram).toEqual({ id: "17841400000000001", username: "shop", followers: 99, mediaCount: 7 });
    expect(pages[1].instagram).toBeNull();
  });

  it("marks a login Meta rejects (code 190) and reports it, while other logins still work", async () => {
    const graph: GraphGetFn = async (token) => {
      if (token === "dead") throw new ToolError("reconnect_required", "expired");
      return accounts({ id: "111111", name: "Ok Page" });
    };
    const { deps, marked } = setup({ u: [row({ id: "bad", tokenEnc: "enc(dead)" }), row({ id: "good", tokenEnc: "enc(live)" })] }, graph);
    const out = await loadMetaPages("u", deps);
    expect(marked).toEqual(["bad"]);
    expect(out.pages).toHaveLength(1);
    expect(out.issues).toHaveLength(1);
  });

  it("asks to reconnect when every login is dead or already flagged", async () => {
    const { deps, marked } = setup({ u: [row({ status: "reauth_required" })] }, async () => {
      throw new Error("must not be called for a flagged login");
    });
    await expect(loadMetaPages("u", deps)).rejects.toMatchObject({ code: "reconnect_required" });
    expect(marked).toEqual([]);
  });

  it("re-extends a token that is close to expiring and uses the new one", async () => {
    const tokensSeen: string[] = [];
    const client = { extendToken: async () => ({ accessToken: "fresh", expiresInSec: 5_184_000 }) } as unknown as MetaClient;
    const { deps, saved } = setup({ u: [row({ expiresAt: new Date(NOW + 3 * DAY) })] }, async (t) => {
      tokensSeen.push(t);
      return accounts({ id: "111111", name: "P" });
    }, client);
    await loadMetaPages("u", deps);
    expect(tokensSeen).toEqual(["fresh"]);
    expect(saved).toEqual([{ id: "conn-1", tokenEnc: "enc(fresh)", expiresAt: new Date(NOW + 5_184_000 * 1000) }]);
  });

  it("does not extend a token with plenty of time left, and survives an extension failure", async () => {
    let extended = 0;
    const client = { extendToken: async () => (extended++, Promise.reject(new Error("no"))) } as unknown as MetaClient;
    const plenty = setup({ u: [row()] }, async () => accounts({ id: "111111", name: "P" }), client);
    await loadMetaPages("u", plenty.deps);
    expect(extended).toBe(0);

    const tokensSeen: string[] = [];
    const failing = setup({ u: [row({ expiresAt: new Date(NOW + DAY) })] }, async (t) => (tokensSeen.push(t), accounts({ id: "111111", name: "P" })), client);
    await loadMetaPages("u", failing.deps);
    expect(extended).toBe(1);
    expect(tokensSeen).toEqual(["token-a"]);
    expect(failing.saved).toEqual([]);
  });

  it("propagates other errors (permission, rate limit) without flagging the login", async () => {
    const { deps, marked } = setup({ u: [row()] }, async () => {
      throw new ToolError("rate_limited", "slow down");
    });
    await expect(loadMetaPages("u", deps)).rejects.toMatchObject({ code: "rate_limited" });
    expect(marked).toEqual([]);
  });
});

describe("what reaches the model", () => {
  it("publicPage never includes the Page access token or the connection id", () => {
    const page: MetaPage = {
      connectionId: "conn-secret-id",
      facebookUser: "Fay",
      pageId: "111111",
      pageName: "Shop",
      pageToken: "PAGE-TOKEN-SECRET",
      followers: 5,
      instagram: null,
    };
    const json = JSON.stringify(publicPage(page));
    expect(json).not.toContain("PAGE-TOKEN-SECRET");
    expect(json).not.toContain("conn-secret-id");
    expect(json).toContain("111111");
  });
});

describe("picking an account", () => {
  const page = (id: string, ig?: string): MetaPage => ({
    connectionId: "c",
    facebookUser: null,
    pageId: id,
    pageName: `Page ${id}`,
    pageToken: "t",
    followers: null,
    instagram: ig ? { id: ig, username: `u${ig}`, followers: null, mediaCount: null } : null,
  });

  it("a single Page needs no id; several need one; unknown ids list what is available", () => {
    expect(pickPage([page("111111")]).pageId).toBe("111111");
    expect(() => pickPage([page("111111"), page("222222")])).toThrow(/Several Pages/);
    expect(pickPage([page("111111"), page("222222")], "222222").pageId).toBe("222222");
    expect(() => pickPage([page("111111")], "999999")).toThrow(/Page 111111/);
    expect(() => pickPage([])).toThrow(/No Facebook Pages/);
  });

  it("Instagram picks only Pages that have a linked account", () => {
    expect(pickInstagram([page("111111"), page("222222", "17841400000000009")]).ig.id).toBe("17841400000000009");
    expect(() => pickInstagram([page("111111")])).toThrow(/No Instagram professional/);
    expect(() => pickInstagram([page("1", "10000001"), page("2", "10000002")])).toThrow(/Several Instagram/);
    expect(() => pickInstagram([page("1", "10000001")], "99999999")).toThrow(/not available/);
  });
});
