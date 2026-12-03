import { z } from "zod";
import { isToolError } from "@/server/errors";
import type { GraphGetFn } from "./graph";
import type { MetaInstagram, MetaPage } from "./auth";

export interface CallOptions {
  /** Row cap from the user's plan. */
  maxRows: number;
  now?: () => Date;
}

// ---------------------------------------------------------------- input schemas

const isRealDate = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine(isRealDate, { message: "Not a real calendar date" })
  .describe("YYYY-MM-DD");

const dateRange = z.object({
  startDate: dateSchema.optional().describe("Default: 28 days ending yesterday"),
  endDate: dateSchema.optional(),
});

const spanDays = (v: { startDate?: string; endDate?: string }) =>
  v.startDate && v.endDate ? (Date.parse(`${v.endDate}T00:00:00Z`) - Date.parse(`${v.startDate}T00:00:00Z`)) / 86_400_000 + 1 : 0;
const ordered = (v: { startDate?: string; endDate?: string }) => !(v.startDate && v.endDate) || v.startDate <= v.endDate;
const orderedMsg = { message: "startDate must not be after endDate", path: ["startDate"] };
const within = (max: number) => (v: { startDate?: string; endDate?: string }) => spanDays(v) <= max;
const withinMsg = (max: number) => ({ message: `The range can be at most ${max} days for this tool`, path: ["startDate"] });

const pageIdSchema = z
  .string()
  .regex(/^\d{5,25}$/, "Use a Page id from meta_list_accounts")
  .describe("Which connected Facebook Page (from meta_list_accounts). Omit when only one Page is connected");
const instagramIdSchema = z
  .string()
  .regex(/^\d{5,25}$/, "Use an Instagram id from meta_list_accounts")
  .describe("Which connected Instagram account (from meta_list_accounts). Omit when only one is connected");

/** Page Insights metrics confirmed valid against live Meta (Graph v27.0) in Dec 2026. Meta's docs also list page_fans and page_fan_adds_unique, but the live API rejects them; the old impressions/reach "_unique" variants were removed in June 2026. */
export const FB_PAGE_METRICS = [
  "page_media_view",
  "page_total_media_view_unique",
  "page_views_total",
  "page_post_engagements",
  "page_daily_follows_unique",
  "page_daily_unfollows_unique",
] as const;

export const IG_ACCOUNT_METRICS = [
  "reach",
  "views",
  "accounts_engaged",
  "total_interactions",
  "likes",
  "comments",
  "shares",
  "saves",
  "profile_views",
  "follower_count",
] as const;

export const listAccountsInput = z.object({});

export const fbPageInsightsInput = dateRange
  .extend({
    pageId: pageIdSchema.optional(),
    metrics: z
      .array(z.enum(FB_PAGE_METRICS))
      .min(1)
      .max(6)
      .default(["page_media_view", "page_total_media_view_unique", "page_post_engagements"])
      .describe("page_media_view = views of Page content; page_total_media_view_unique = unique viewers (reach)"),
    period: z.enum(["day", "week", "days_28"]).default("day").describe("Aggregation window of each data point"),
  })
  .refine(ordered, orderedMsg)
  .refine(within(90), withinMsg(90));
export type FbPageInsightsInput = z.input<typeof fbPageInsightsInput>;

export const fbRecentPostsInput = z.object({
  pageId: pageIdSchema.optional(),
  limit: z.number().int().min(1).max(25).default(10).describe("How many recent posts (max 25)"),
});
export type FbRecentPostsInput = z.input<typeof fbRecentPostsInput>;

export const igAccountInsightsInput = dateRange
  .extend({
    instagramId: instagramIdSchema.optional(),
    metrics: z
      .array(z.enum(IG_ACCOUNT_METRICS))
      .min(1)
      .max(10)
      .default(["reach", "views", "accounts_engaged", "total_interactions"])
      .describe("follower_count returns a daily series; every other metric returns one total for the range"),
    breakdown: z
      .enum(["media_product_type", "follow_type"])
      .optional()
      .describe(
        "Split each total: media_product_type = by content type (FEED, REELS, STORY...), follow_type = followers vs non-followers. Works for views, reach, likes, comments, shares, saves and total_interactions; not for follower_count",
      ),
  })
  .refine(ordered, orderedMsg)
  .refine(within(30), withinMsg(30));
export type IgAccountInsightsInput = z.input<typeof igAccountInsightsInput>;

export const igRecentMediaInput = z.object({
  instagramId: instagramIdSchema.optional(),
  limit: z.number().int().min(1).max(25).default(10).describe("How many recent posts, reels or stories (max 25)"),
});
export type IgRecentMediaInput = z.input<typeof igRecentMediaInput>;

// ---------------------------------------------------------------- helpers

const iso = (d: Date) => d.toISOString().slice(0, 10);
const daysBefore = (d: Date, n: number) => new Date(d.getTime() - n * 86_400_000);
const unix = (isoDate: string) => Math.floor(Date.parse(`${isoDate}T00:00:00Z`) / 1000);

function resolveRange(input: { startDate?: string; endDate?: string }, opts: CallOptions) {
  const today = (opts.now ?? (() => new Date()))();
  const endDate = input.endDate ?? iso(daysBefore(today, 1));
  const startDate = input.startDate ?? iso(daysBefore(new Date(`${endDate}T00:00:00Z`), 27));
  return { startDate, endDate };
}

/** `until` is exclusive in Meta's APIs, so cover the whole end day. */
const sinceUntil = (r: { startDate: string; endDate: string }) => ({ since: String(unix(r.startDate)), until: String(unix(r.endDate) + 86_400) });

const trunc = (s: string | undefined, n: number) => (s === undefined ? undefined : s.length > n ? `${s.slice(0, n)}…` : s);

const insightsList = z
  .object({
    data: z
      .array(
        z
          .object({
            name: z.string(),
            values: z.array(z.object({ value: z.unknown(), end_time: z.string().optional() }).loose()).default([]),
            total_value: z.object({ value: z.unknown() }).loose().optional(),
          })
          .loose(),
      )
      .default([]),
  })
  .loose();

// ---------------------------------------------------------------- Facebook Page

export async function fbPageInsights(get: GraphGetFn, page: MetaPage, input: FbPageInsightsInput, opts: CallOptions) {
  const args = fbPageInsightsInput.parse(input);
  const range = resolveRange(args, opts);
  const body = insightsList.parse(
    await get(page.pageToken, `${page.pageId}/insights`, { metric: args.metrics.join(","), period: args.period, ...sinceUntil(range) }),
  );
  let returned = 0;
  const metrics = body.data.map((m) => {
    const points = m.values.slice(0, opts.maxRows).map((v) => ({ endTime: v.end_time ?? null, value: v.value }));
    returned += points.length;
    return { name: m.name, points, ...(m.values.length > points.length ? { truncated: true } : {}) };
  });
  return { pageId: page.pageId, pageName: page.pageName, period: args.period, ...range, returned, metrics };
}

const postsBody = z
  .object({
    data: z
      .array(
        z
          .object({
            id: z.string().min(1),
            created_time: z.string().optional(),
            message: z.string().optional(),
            permalink_url: z.string().optional(),
            status_type: z.string().optional(),
            shares: z.object({ count: z.number().optional() }).loose().optional(),
            reactions: z.object({ summary: z.object({ total_count: z.number().optional() }).loose().optional() }).loose().optional(),
            comments: z.object({ summary: z.object({ total_count: z.number().optional() }).loose().optional() }).loose().optional(),
          })
          .loose(),
      )
      .default([]),
  })
  .loose();

/** Runs `fn` for each item, never failing the whole call when one item has no insights (e.g. too new or a type without them). */
async function withEachInsight<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<(R | { error: string })[]> {
  const out: (R | { error: string })[] = [];
  for (let i = 0; i < items.length; i += 5) {
    const settled = await Promise.allSettled(items.slice(i, i + 5).map(fn));
    for (const s of settled) {
      if (s.status === "fulfilled") out.push(s.value);
      else out.push({ error: isToolError(s.reason) ? s.reason.userMessage : "Insights were not available for this item." });
    }
  }
  return out;
}

const insightMap = (raw: unknown): Record<string, unknown> => {
  const body = insightsList.parse(raw);
  const out: Record<string, unknown> = {};
  for (const m of body.data) out[m.name] = m.total_value?.value ?? m.values[0]?.value;
  return out;
};

const POST_FIELDS_BASIC = "id,created_time,message,permalink_url,status_type,shares";
const POST_FIELDS_FULL = `${POST_FIELDS_BASIC},reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)`;

export async function fbRecentPosts(get: GraphGetFn, page: MetaPage, input: FbRecentPostsInput, opts: CallOptions) {
  const args = fbRecentPostsInput.parse(input);
  const limit = Math.min(args.limit, opts.maxRows);
  // published_posts needs only Page-reading access; the older /posts edge demands pages_read_user_content, which we never request.
  const fetchPosts = async (fields: string) =>
    postsBody.parse(await get(page.pageToken, `${page.pageId}/published_posts`, { fields, limit: String(limit) }));
  let body: z.infer<typeof postsBody>;
  let countsNote: string | undefined;
  try {
    body = await fetchPosts(POST_FIELDS_FULL);
  } catch (e) {
    if (!isToolError(e) || e.code !== "permission_denied") throw e;
    body = await fetchPosts(POST_FIELDS_BASIC);
    countsNote = "Reaction and comment counts are not available for this Page with the permissions granted, so they are omitted.";
  }
  const posts = body.data.slice(0, limit);
  const insights = await withEachInsight(posts, async (p) =>
    insightMap(await get(page.pageToken, `${encodeURIComponent(p.id)}/insights`, { metric: "post_media_view,post_clicks" })),
  );
  return {
    pageId: page.pageId,
    returned: posts.length,
    ...(countsNote ? { note: countsNote } : {}),
    posts: posts.map((p, i) => {
      const ins = insights[i];
      return {
        id: p.id,
        createdTime: p.created_time ?? null,
        type: p.status_type ?? null,
        message: trunc(p.message, 280),
        permalink: p.permalink_url ?? null,
        ...(countsNote ? {} : { reactions: p.reactions?.summary?.total_count ?? 0, comments: p.comments?.summary?.total_count ?? 0 }),
        shares: p.shares?.count ?? 0,
        insights: "error" in ins ? undefined : ins,
        insightsNote: "error" in ins ? ins.error : undefined,
      };
    }),
  };
}

// ---------------------------------------------------------------- Instagram

export async function igAccountInsights(get: GraphGetFn, page: MetaPage, ig: MetaInstagram, input: IgAccountInsightsInput, opts: CallOptions) {
  const args = igAccountInsightsInput.parse(input);
  const range = resolveRange(args, opts);
  const totalsWanted = args.metrics.filter((m) => m !== "follower_count");
  const wantsFollowers = args.metrics.includes("follower_count");

  const totals: { name: string; value: unknown; breakdown?: { dimension: string; value: unknown }[] }[] = [];
  if (totalsWanted.length > 0) {
    const body = insightsList.parse(
      await get(page.pageToken, `${ig.id}/insights`, {
        metric: totalsWanted.join(","),
        metric_type: "total_value",
        period: "day",
        ...(args.breakdown ? { breakdown: args.breakdown } : {}),
        ...sinceUntil(range),
      }),
    );
    for (const m of body.data) {
      const entry: (typeof totals)[number] = { name: m.name, value: m.total_value?.value ?? m.values[0]?.value ?? null };
      if (args.breakdown) {
        const parsed = breakdownResults.safeParse(m);
        const results = parsed.success ? (parsed.data.total_value.breakdowns[0]?.results ?? []) : [];
        entry.breakdown = results.slice(0, opts.maxRows).map((r) => ({ dimension: r.dimension_values.join(" / "), value: r.value }));
      }
      totals.push(entry);
    }
  }
  let followerSeries: { endTime: string | null; value: unknown }[] | undefined;
  if (wantsFollowers) {
    const body = insightsList.parse(await get(page.pageToken, `${ig.id}/insights`, { metric: "follower_count", period: "day", ...sinceUntil(range) }));
    followerSeries = (body.data[0]?.values ?? []).slice(0, opts.maxRows).map((v) => ({ endTime: v.end_time ?? null, value: v.value }));
  }
  return {
    instagramId: ig.id,
    username: ig.username,
    ...range,
    returned: totals.length + (followerSeries?.length ?? 0),
    totals,
    ...(followerSeries ? { followerCountDaily: followerSeries } : {}),
  };
}

const breakdownResults = z
  .object({
    total_value: z
      .object({
        breakdowns: z
          .array(z.object({ results: z.array(z.object({ dimension_values: z.array(z.string()), value: z.unknown() }).loose()).default([]) }).loose())
          .default([]),
      })
      .loose(),
  })
  .loose();

const mediaBody = z
  .object({
    data: z
      .array(
        z
          .object({
            id: z.string().min(1),
            caption: z.string().optional(),
            media_type: z.string().optional(),
            media_product_type: z.string().optional(),
            timestamp: z.string().optional(),
            permalink: z.string().optional(),
            like_count: z.number().optional(),
            comments_count: z.number().optional(),
          })
          .loose(),
      )
      .default([]),
  })
  .loose();

export async function igRecentMedia(get: GraphGetFn, page: MetaPage, ig: MetaInstagram, input: IgRecentMediaInput, opts: CallOptions) {
  const args = igRecentMediaInput.parse(input);
  const limit = Math.min(args.limit, opts.maxRows);
  const body = mediaBody.parse(
    await get(page.pageToken, `${ig.id}/media`, {
      fields: "id,caption,media_type,media_product_type,timestamp,permalink,like_count,comments_count",
      limit: String(limit),
    }),
  );
  const media = body.data.slice(0, limit);
  const insights = await withEachInsight(media, async (m) =>
    insightMap(await get(page.pageToken, `${encodeURIComponent(m.id)}/insights`, { metric: "reach,views,saved,shares,total_interactions" })),
  );
  return {
    instagramId: ig.id,
    username: ig.username,
    returned: media.length,
    media: media.map((m, i) => {
      const ins = insights[i];
      return {
        id: m.id,
        timestamp: m.timestamp ?? null,
        mediaType: m.media_type ?? null,
        product: m.media_product_type ?? null,
        caption: trunc(m.caption, 280),
        permalink: m.permalink ?? null,
        likes: m.like_count ?? null,
        comments: m.comments_count ?? null,
        insights: "error" in ins ? undefined : ins,
        insightsNote: "error" in ins ? ins.error : undefined,
      };
    }),
  };
}
