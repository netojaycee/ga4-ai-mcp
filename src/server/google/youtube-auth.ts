import { eq } from "drizzle-orm";
import { db } from "@/server/db/client";
import { youtubeConnections } from "@/server/db/schema";
import { ToolError } from "@/server/errors";
import { createYoutubeConnectionStore, getGoogleAuth, type AuthDeps, type GoogleAuth } from "./auth";

export interface YoutubeRow {
  id: string;
  channelId: string;
  channelTitle: string | null;
  status: "active" | "revoked" | "error";
  isDefault: boolean;
}

export interface YoutubeAuthDeps {
  listRows(userId: string): Promise<YoutubeRow[]>;
  /** Builds a GoogleAuth for one stored channel connection. */
  authFor(userId: string, row: YoutubeRow): Promise<GoogleAuth>;
  /** The user's main Google connection, which may carry YouTube scopes from before multi-channel support. */
  legacyAuth(userId: string): Promise<GoogleAuth>;
}

const defaultDeps: YoutubeAuthDeps = {
  async listRows(userId) {
    return db()
      .select({
        id: youtubeConnections.id,
        channelId: youtubeConnections.channelId,
        channelTitle: youtubeConnections.channelTitle,
        status: youtubeConnections.status,
        isDefault: youtubeConnections.isDefault,
      })
      .from(youtubeConnections)
      .where(eq(youtubeConnections.userId, userId))
      .orderBy(youtubeConnections.connectedAt);
  },
  authFor: (userId, row) =>
    getGoogleAuth(userId, { store: createYoutubeConnectionStore(row.id), cacheKey: `yt:${row.id}` } satisfies Partial<AuthDeps>),
  legacyAuth: (userId) => getGoogleAuth(userId),
};

export const describeChannels = (rows: YoutubeRow[]) =>
  rows.map((r) => `${r.channelTitle ?? "(untitled)"} (${r.channelId})`).join(", ");

/**
 * Picks the YouTube connection for a tool call: the named channel, else the user's default channel. Users who
 * connected YouTube before multi-channel support have no rows and fall back to their main Google connection.
 */
export async function getYoutubeAuth(
  userId: string,
  channelId?: string,
  overrides: Partial<YoutubeAuthDeps> = {},
): Promise<{ auth: GoogleAuth; row: YoutubeRow | null }> {
  const deps = { ...defaultDeps, ...overrides };
  const rows = await deps.listRows(userId);
  if (rows.length === 0) {
    if (channelId) {
      throw new ToolError(
        "not_found",
        "No separate YouTube channels are connected yet, so a channel id cannot be selected. Omit channelId to use the connected channel.",
      );
    }
    return { auth: await deps.legacyAuth(userId), row: null };
  }
  const row = channelId ? rows.find((r) => r.channelId === channelId) : (rows.find((r) => r.isDefault) ?? rows[0]);
  if (!row) {
    throw new ToolError(
      "not_found",
      `That channel is not connected. Connected channels: ${describeChannels(rows)}. Use one of these channel ids, or ask the user to add the channel on their account page.`,
    );
  }
  if (row.status !== "active") {
    throw new ToolError(
      "reconnect_required",
      `The connection for YouTube channel "${row.channelTitle ?? row.channelId}" is no longer valid. Ask the user to remove it and add the channel again on their account page.`,
    );
  }
  return { auth: await deps.authFor(userId, row), row };
}

export async function listYoutubeRows(userId: string, deps: Partial<YoutubeAuthDeps> = {}) {
  return (deps.listRows ?? defaultDeps.listRows)(userId);
}

