import { isToolError } from "@/server/errors";
import * as yt from "@/server/google/youtube";
import { getYoutubeAuth, listYoutubeRows } from "@/server/google/youtube-auth";
import { defineTool } from "./types";
import { asOutput } from "./google";

export const ytListChannels = defineTool({
  name: "yt_list_channels",
  title: "List connected YouTube channels",
  description:
    "Show the YouTube channels the user connected (title, channel id, subscribers, video count, lifetime views) and which one is the default. Call this first. The other yt_* tools read the default channel unless you pass a channelId from this list.",
  inputSchema: yt.listChannelsInput.shape,
  async handler(_args, { user, limits }) {
    const rows = await listYoutubeRows(user.id);
    if (rows.length === 0) {
      const { auth } = await getYoutubeAuth(user.id);
      return asOutput(await yt.listChannels(auth, { maxRows: limits.maxRowsPerCall }));
    }
    const channels: Record<string, unknown>[] = [];
    for (const row of rows.slice(0, Math.max(1, Math.min(limits.maxRowsPerCall, 10)))) {
      try {
        const { auth } = await getYoutubeAuth(user.id, row.channelId);
        const live = await yt.listChannels(auth, { maxRows: 1 });
        channels.push(...live.channels.map((c) => ({ ...c, isDefault: row.isDefault })));
      } catch (e) {
        if (!isToolError(e)) throw e;
        channels.push({ channelId: row.channelId, title: row.channelTitle ?? undefined, isDefault: row.isDefault, error: e.userMessage });
      }
    }
    return asOutput({ returned: channels.length, channels });
  },
});

export const ytAnalyticsReport = defineTool({
  name: "yt_analytics_report",
  title: "YouTube Analytics report",
  description:
    "Run a YouTube Analytics report for the connected channel, or for one video via `videoId`: choose metrics (views, estimatedMinutesWatched, subscribersGained, ...) and optional dimensions (day, month, country, deviceType, insightTrafficSourceType). Defaults to the last 28 days. YouTube data lags about 2 days. Rows come back as arrays in the order of `columns`.",
  inputSchema: yt.analyticsReportInput.shape,
  async handler(args, { user, limits }) {
    const { auth } = await getYoutubeAuth(user.id, args.channelId);
    return asOutput(await yt.analyticsReport(auth, args, { maxRows: limits.maxRowsPerCall }), args.videoId);
  },
});

export const ytTopVideos = defineTool({
  name: "yt_top_videos",
  title: "Top YouTube videos",
  description:
    "Rank the connected channel's videos for a period by views, watch time, likes, comments, shares or subscribers gained, with titles. Use it to find video ids for yt_analytics_report. Defaults to the top 10 over the last 28 days.",
  inputSchema: yt.topVideosInput.shape,
  async handler(args, { user, limits }) {
    const { auth } = await getYoutubeAuth(user.id, args.channelId);
    return asOutput(await yt.topVideos(auth, args, { maxRows: limits.maxRowsPerCall }));
  },
});

export const YOUTUBE_TOOLS = [ytListChannels, ytAnalyticsReport, ytTopVideos];
