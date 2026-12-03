import { defaultMetaAuthDeps, loadMetaPages, pickInstagram, pickPage, publicPage } from "@/server/meta/auth";
import * as meta from "@/server/meta/insights";
import { defineTool } from "./types";
import { asOutput } from "./google";

export const metaListAccounts = defineTool({
  name: "meta_list_accounts",
  title: "List connected Facebook Pages and Instagram accounts",
  description:
    "List the Facebook Pages the user connected and the Instagram professional account linked to each (ids, names, follower counts). Call this first: the other fb_* and ig_* tools take a pageId or instagramId from this list when more than one is connected.",
  inputSchema: meta.listAccountsInput.shape,
  async handler(_args, { user, limits }) {
    const { pages, issues } = await loadMetaPages(user.id);
    const shown = pages.slice(0, Math.max(1, limits.maxRowsPerCall));
    return asOutput({
      returned: shown.length,
      pages: shown.map(publicPage),
      issues,
      ...(pages.length === 0
        ? { hint: "No Pages are visible. The person who connected needs a role on the Page (Analyst or higher) and must grant every requested permission." }
        : {}),
    });
  },
});

export const fbPageInsights = defineTool({
  name: "fb_page_insights",
  title: "Facebook Page insights",
  description:
    "Time series of Facebook Page insights for a connected Page: views of Page content (page_media_view), unique viewers (page_total_media_view_unique), Page views, post engagements, follows and unfollows. Defaults to the last 28 days by day. Page insights only exist for Pages with 100 or more likes, and data can lag about a day. Use fb_recent_posts for per-post results.",
  inputSchema: meta.fbPageInsightsInput.shape,
  async handler(args, { user, limits }) {
    const d = defaultMetaAuthDeps();
    const { pages } = await loadMetaPages(user.id, d);
    const page = pickPage(pages, args.pageId);
    return asOutput(await meta.fbPageInsights(d.graph, page, args, { maxRows: limits.maxRowsPerCall }), page.pageId);
  },
});

export const fbRecentPosts = defineTool({
  name: "fb_recent_posts",
  title: "Recent Facebook Page posts",
  description:
    "The most recent posts of a connected Facebook Page with reactions, comments, shares and (where Meta provides them) views and clicks per post. Use it to find top or weak posts; summarise rather than quoting long messages.",
  inputSchema: meta.fbRecentPostsInput.shape,
  async handler(args, { user, limits }) {
    const d = defaultMetaAuthDeps();
    const { pages } = await loadMetaPages(user.id, d);
    const page = pickPage(pages, args.pageId);
    return asOutput(await meta.fbRecentPosts(d.graph, page, args, { maxRows: limits.maxRowsPerCall }), page.pageId);
  },
});

export const igAccountInsights = defineTool({
  name: "ig_account_insights",
  title: "Instagram account insights",
  description:
    "Instagram professional account insights for a date range of up to 30 days (default: the last 28): totals for reach, views, accounts_engaged, total_interactions, likes, comments, shares, saves, profile_views, and a daily follower_count series. Instagram now calls impressions "views". Set breakdown=media_product_type to split a total by content type (REELS = video, FEED, STORY) or follow_type for followers vs non-followers. Some metrics need 100 or more followers. For individual posts use ig_recent_media.",
  inputSchema: meta.igAccountInsightsInput.shape,
  async handler(args, { user, limits }) {
    const d = defaultMetaAuthDeps();
    const { pages } = await loadMetaPages(user.id, d);
    const { page, ig } = pickInstagram(pages, args.instagramId);
    return asOutput(await meta.igAccountInsights(d.graph, page, ig, args, { maxRows: limits.maxRowsPerCall }), ig.id);
  },
});

export const igRecentMedia = defineTool({
  name: "ig_recent_media",
  title: "Recent Instagram posts and reels",
  description:
    "The most recent Instagram posts, reels and stories of a connected professional account with likes, comments and, where Meta provides them, reach, views, saves, shares and total interactions. Use it to compare content performance; summarise rather than quoting long captions.",
  inputSchema: meta.igRecentMediaInput.shape,
  async handler(args, { user, limits }) {
    const d = defaultMetaAuthDeps();
    const { pages } = await loadMetaPages(user.id, d);
    const { page, ig } = pickInstagram(pages, args.instagramId);
    return asOutput(await meta.igRecentMedia(d.graph, page, ig, args, { maxRows: limits.maxRowsPerCall }), ig.id);
  },
});

export const META_TOOLS = [metaListAccounts, fbPageInsights, fbRecentPosts, igAccountInsights, igRecentMedia];
