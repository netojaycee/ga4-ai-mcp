import { describe, expect, it } from "vitest";
import { ToolError } from "@/server/errors";
import type { MetaInstagram, MetaPage } from "@/server/meta/auth";
import type { GraphGetFn } from "@/server/meta/graph";
import {
  fbPageInsights,
  fbPageInsightsInput,
  fbRecentPosts,
  igAccountInsights,
  igAccountInsightsInput,
  igRecentMedia,
} from "@/server/meta/insights";

const NOW = new Date(Date.UTC(2026, 11, 3, 12, 0, 0));
const opts = { maxRows: 100, now: () => NOW };

const page: MetaPage = { connectionId: "c", facebookUser: null, pageId: "111111", pageName: "Shop", pageToken: "PAGE-TOKEN", followers: null, instagram: null };
const ig: MetaInstagram = { id: "17841400000000001", username: "shop", followers: 10, mediaCount: 3 };

type Call = { token: string; path: string; params: Record<string, string> };
function recorder(respond: (path: string, params: Record<string, string>) => unknown) {
  const calls: Call[] = [];
  const get: GraphGetFn = async (token, path, params = {}) => {
    calls.push({ token, path, params });
    const out = respond(path, params);
    if (out instanceof Error) throw out;
    return out;
  };
  return { get, calls };
}
const unix = (iso: string) => String(Math.floor(Date.parse(`${iso}T00:00:00Z`) / 1000));

describe("Facebook Page insights", () => {
  it("asks Meta for the chosen metrics over the default 28 days ending yesterday, using the Page token", async () => {
    const { get, calls } = recorder(() => ({ data: [{ name: "page_media_view", period: "day", values: [{ value: 5, end_time: "2026-12-01T08:00:00+0000" }] }] }));
    const out = await fbPageInsights(get, page, {}, opts);
    expect(calls).toHaveLength(1);
    expect(calls[0].token).toBe("PAGE-TOKEN");
    expect(calls[0].path).toBe("111111/insights");
    expect(calls[0].params).toMatchObject({
      metric: "page_media_view,page_total_media_view_unique,page_post_engagements",
      period: "day",
      since: unix("2026-11-05"),
      until: String(Number(unix("2026-12-02")) + 86_400),
    });
    expect(out).toMatchObject({ pageId: "111111", startDate: "2026-11-05", endDate: "2026-12-02", returned: 1 });
    expect(out.metrics[0].points[0]).toEqual({ endTime: "2026-12-01T08:00:00+0000", value: 5 });
  });

  it("caps points per metric by the plan row limit and says so", async () => {
    const values = Array.from({ length: 10 }, (_, i) => ({ value: i, end_time: `2026-11-${10 + i}T08:00:00+0000` }));
    const { get } = recorder(() => ({ data: [{ name: "page_media_view", values }] }));
    const out = await fbPageInsights(get, page, {}, { ...opts, maxRows: 3 });
    expect(out.metrics[0].points).toHaveLength(3);
    expect(out.metrics[0]).toMatchObject({ truncated: true });
  });

  it("rejects metrics Meta removed, reversed dates and ranges over 90 days before any call", () => {
    expect(fbPageInsightsInput.safeParse({ metrics: ["page_impressions_unique"] }).success).toBe(false);
    expect(fbPageInsightsInput.safeParse({ metrics: ["page_fans"] }).success).toBe(false);
    expect(fbPageInsightsInput.safeParse({ startDate: "2026-02-01", endDate: "2026-01-01" }).success).toBe(false);
    expect(fbPageInsightsInput.safeParse({ startDate: "2026-01-01", endDate: "2026-06-01" }).success).toBe(false);
    expect(fbPageInsightsInput.safeParse({ startDate: "2026-01-01", endDate: "2026-03-31" }).success).toBe(true);
    expect(fbPageInsightsInput.safeParse({ pageId: "../me" }).success).toBe(false);
  });
});

describe("recent Facebook posts", () => {
  const posts = {
    data: [
      { id: "111111_1", created_time: "2026-12-01T10:00:00+0000", message: "x".repeat(400), reactions: { summary: { total_count: 12 } }, comments: { summary: { total_count: 3 } }, shares: { count: 2 } },
      { id: "111111_2", message: "second" },
    ],
  };

  it("returns counts, truncates long messages, and fetches insights per post", async () => {
    const { get, calls } = recorder((path) =>
      path.endsWith("/published_posts") ? posts : { data: [{ name: "post_media_view", values: [{ value: 40 }] }, { name: "post_clicks", values: [{ value: 4 }] }] },
    );
    const out = await fbRecentPosts(get, page, { limit: 2 }, opts);
    expect(out.returned).toBe(2);
    expect(out.posts[0]).toMatchObject({ reactions: 12, comments: 3, shares: 2, insights: { post_media_view: 40, post_clicks: 4 } });
    expect(out.posts[0].message!.length).toBeLessThanOrEqual(281);
    expect(out.posts[1]).toMatchObject({ reactions: 0, comments: 0, shares: 0 });
    expect(calls.filter((c) => c.path.endsWith("/insights"))).toHaveLength(2);
    expect(calls.every((c) => c.token === "PAGE-TOKEN")).toBe(true);
  });

  it("one post without insights does not fail the call", async () => {
    const { get } = recorder((path) =>
      path.endsWith("/published_posts") ? posts : path.startsWith("111111_2") ? new ToolError("invalid_input", "no insights for this post") : { data: [{ name: "post_media_view", values: [{ value: 1 }] }] },
    );
    const out = await fbRecentPosts(get, page, {}, opts);
    expect(out.posts[0].insights).toEqual({ post_media_view: 1 });
    expect(out.posts[1].insights).toBeUndefined();
    expect(out.posts[1].insightsNote).toContain("no insights");
  });

  it("reads the published_posts edge, not /posts (which needs a permission we never request)", async () => {
    const { get, calls } = recorder((path) => (path.endsWith("/published_posts") ? posts : { data: [] }));
    await fbRecentPosts(get, page, {}, opts);
    expect(calls[0].path).toBe("111111/published_posts");
    expect(calls.some((c) => c.path.endsWith("/posts"))).toBe(false);
  });

  it("falls back to basic fields with a note when Meta refuses reaction and comment counts", async () => {
    const { get, calls } = recorder((path, params) =>
      path.endsWith("/published_posts")
        ? params.fields.includes("reactions") ? new ToolError("permission_denied", "needs more access") : { data: [{ id: "111111_1", message: "hi", shares: { count: 1 } }] }
        : { data: [] },
    );
    const out = await fbRecentPosts(get, page, {}, opts);
    expect(calls.filter((c) => c.path.endsWith("/published_posts"))).toHaveLength(2);
    expect(out.note).toContain("not available");
    expect(out.posts[0]).toMatchObject({ id: "111111_1", shares: 1 });
    expect(out.posts[0]).not.toHaveProperty("reactions");
  });

  it("other Meta errors are not swallowed by the fallback", async () => {
    const { get } = recorder(() => new ToolError("rate_limited", "slow down"));
    await expect(fbRecentPosts(get, page, {}, opts)).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("limit is capped by the plan row limit", async () => {
    const { get, calls } = recorder((path) => (path.endsWith("/published_posts") ? { data: [] } : { data: [] }));
    await fbRecentPosts(get, page, { limit: 25 }, { ...opts, maxRows: 5 });
    expect(calls[0].params.limit).toBe("5");
  });
});

describe("Instagram account insights", () => {
  it("fetches totals with metric_type=total_value and follower_count as its own daily series", async () => {
    const { get, calls } = recorder((_p, params) =>
      params.metric === "follower_count"
        ? { data: [{ name: "follower_count", values: [{ value: 3, end_time: "2026-12-01T08:00:00+0000" }] }] }
        : { data: [{ name: "reach", total_value: { value: 900 } }, { name: "views", total_value: { value: 4000 } }] },
    );
    const out = await igAccountInsights(get, page, ig, { metrics: ["reach", "views", "follower_count"] }, opts);
    expect(calls).toHaveLength(2);
    expect(calls[0].path).toBe(`${ig.id}/insights`);
    expect(calls[0].params).toMatchObject({ metric: "reach,views", metric_type: "total_value", period: "day" });
    expect(calls[1].params.metric).toBe("follower_count");
    expect(calls[1].params.metric_type).toBeUndefined();
    expect(out.totals).toEqual([{ name: "reach", value: 900 }, { name: "views", value: 4000 }]);
    expect(out.followerCountDaily).toEqual([{ endTime: "2026-12-01T08:00:00+0000", value: 3 }]);
  });

  it("passes a breakdown to Meta and returns each split, in plain rows", async () => {
    const { get, calls } = recorder(() => ({
      data: [
        {
          name: "views",
          total_value: {
            value: 1000,
            breakdowns: [{ dimension_keys: ["media_product_type"], results: [{ dimension_values: ["REELS"], value: 700 }, { dimension_values: ["FEED"], value: 300 }] }],
          },
        },
      ],
    }));
    const out = await igAccountInsights(get, page, ig, { metrics: ["views"], breakdown: "media_product_type" }, opts);
    expect(calls[0].params.breakdown).toBe("media_product_type");
    expect(out.totals[0]).toEqual({
      name: "views",
      value: 1000,
      breakdown: [{ dimension: "REELS", value: 700 }, { dimension: "FEED", value: 300 }],
    });
  });

  it("sends no breakdown unless asked, and never to the follower_count series", async () => {
    const { get, calls } = recorder((_p, params) => (params.metric === "follower_count" ? { data: [{ name: "follower_count", values: [] }] } : { data: [{ name: "reach", total_value: { value: 1 } }] }));
    await igAccountInsights(get, page, ig, { metrics: ["reach"] }, opts);
    expect(calls[0].params.breakdown).toBeUndefined();
    await igAccountInsights(get, page, ig, { metrics: ["reach", "follower_count"], breakdown: "follow_type" }, opts);
    expect(calls.at(-1)!.params.breakdown).toBeUndefined();
    expect(igAccountInsightsInput.safeParse({ breakdown: "country" }).success).toBe(false);
  });

  it("makes no total call when only follower_count is requested", async () => {
    const { get, calls } = recorder(() => ({ data: [{ name: "follower_count", values: [] }] }));
    await igAccountInsights(get, page, ig, { metrics: ["follower_count"] }, opts);
    expect(calls).toHaveLength(1);
  });

  it("limits the range to 30 days and rejects unknown metrics", () => {
    expect(igAccountInsightsInput.safeParse({ startDate: "2026-11-01", endDate: "2026-12-02" }).success).toBe(false);
    expect(igAccountInsightsInput.safeParse({ startDate: "2026-11-03", endDate: "2026-12-02" }).success).toBe(true);
    expect(igAccountInsightsInput.safeParse({ metrics: ["impressions"] }).success).toBe(false);
    expect(igAccountInsightsInput.safeParse({ instagramId: "abc" }).success).toBe(false);
  });
});

describe("recent Instagram media", () => {
  it("returns likes/comments and per-item insights, tolerating items without insights", async () => {
    const { get } = recorder((path) =>
      path.endsWith("/media")
        ? { data: [{ id: "9001", caption: "hello", media_type: "VIDEO", media_product_type: "REELS", like_count: 4, comments_count: 1 }, { id: "9002", media_type: "IMAGE" }] }
        : path.startsWith("9002")
          ? new ToolError("invalid_input", "metric not supported for this media")
          : { data: [{ name: "reach", values: [{ value: 70 }] }, { name: "views", values: [{ value: 120 }] }] },
    );
    const out = await igRecentMedia(get, page, ig, { limit: 2 }, opts);
    expect(out.media[0]).toMatchObject({ id: "9001", product: "REELS", likes: 4, comments: 1, insights: { reach: 70, views: 120 } });
    expect(out.media[1].insights).toBeUndefined();
    expect(out.media[1].insightsNote).toContain("not supported");
  });
});
