import { describe, expect, it, vi } from "vitest";
import type { GoogleAuth } from "@/server/google/auth";
import { getYoutubeAuth, type YoutubeRow } from "@/server/google/youtube-auth";

const row = (over: Partial<YoutubeRow>): YoutubeRow => ({
  id: "r1",
  channelId: "UCaaaaaaaaaaaaaaaaaaaaaa",
  channelTitle: "A",
  status: "active",
  isDefault: false,
  ...over,
});
const authFor = (label: string): GoogleAuth => ({ getAccessToken: async () => label, scopes: [] });

function deps(rows: YoutubeRow[]) {
  return {
    listRows: async () => rows,
    authFor: vi.fn(async (_u: string, r: YoutubeRow) => authFor(`token-${r.id}`)),
    legacyAuth: vi.fn(async () => authFor("legacy")),
  };
}

describe("getYoutubeAuth", () => {
  it("uses the default channel when none is named", async () => {
    const d = deps([row({ id: "r1" }), row({ id: "r2", channelId: "UCbbbbbbbbbbbbbbbbbbbbbb", isDefault: true })]);
    const { auth, row: used } = await getYoutubeAuth("u1", undefined, d);
    expect(used!.id).toBe("r2");
    expect(await auth.getAccessToken()).toBe("token-r2");
  });

  it("uses the named channel", async () => {
    const d = deps([row({ id: "r1", isDefault: true }), row({ id: "r2", channelId: "UCbbbbbbbbbbbbbbbbbbbbbb" })]);
    expect((await getYoutubeAuth("u1", "UCbbbbbbbbbbbbbbbbbbbbbb", d)).row!.id).toBe("r2");
  });

  it("an unknown channel is refused with the connected list, never a silent fallback", async () => {
    const d = deps([row({ isDefault: true })]);
    await expect(getYoutubeAuth("u1", "UCzzzzzzzzzzzzzzzzzzzzzz", d)).rejects.toMatchObject({ code: "not_found", userMessage: expect.stringContaining("UCaaaaaaaaaaaaaaaaaaaaaa") });
    expect(d.authFor).not.toHaveBeenCalled();
  });

  it("a broken channel asks for a re-add", async () => {
    const d = deps([row({ status: "error", isDefault: true })]);
    await expect(getYoutubeAuth("u1", undefined, d)).rejects.toMatchObject({ code: "reconnect_required" });
  });

  it("users with no channel rows fall back to their main Google connection (pre multi-channel)", async () => {
    const d = deps([]);
    const { auth, row: used } = await getYoutubeAuth("u1", undefined, d);
    expect(used).toBeNull();
    expect(await auth.getAccessToken()).toBe("legacy");
    await expect(getYoutubeAuth("u1", "UCaaaaaaaaaaaaaaaaaaaaaa", d)).rejects.toMatchObject({ code: "not_found" });
  });
});
