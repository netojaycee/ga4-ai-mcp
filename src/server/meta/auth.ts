import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/server/db/client";
import { metaConnections } from "@/server/db/schema";
import { ToolError, isToolError } from "@/server/errors";
import { decryptSecret, encryptSecret, payloadVersion } from "@/server/security/crypto";
import { graphGet, type GraphGetFn, type MetaClient } from "./graph";
import { metaClientFromEnv } from "./config";

export interface MetaRow {
  id: string;
  metaUserId: string;
  metaName: string | null;
  tokenEnc: string;
  status: "active" | "reauth_required";
  expiresAt: Date | null;
}

/** Persistence the tools need. Always scoped by user id, so one user can never reach another's token. */
export interface MetaStore {
  list(userId: string): Promise<MetaRow[]>;
  markReauth(id: string): Promise<void>;
  saveExtended(i: { id: string; tokenEnc: string; encKeyVersion: number; expiresAt: Date | null; at: Date }): Promise<void>;
}

export interface MetaAuthDeps {
  store: MetaStore;
  client: MetaClient | null;
  graph: GraphGetFn;
  decrypt: (payload: string) => string;
  encrypt: (plaintext: string) => { payload: string; keyVersion: number };
  now: () => number;
}

export interface MetaInstagram {
  id: string;
  username: string | null;
  followers: number | null;
  mediaCount: number | null;
}

export interface MetaPage {
  connectionId: string;
  facebookUser: string | null;
  pageId: string;
  pageName: string | null;
  /** Page access token derived from the user's token on every call; never stored. */
  pageToken: string;
  followers: number | null;
  instagram: MetaInstagram | null;
}

export interface MetaIssue {
  facebookUser: string | null;
  problem: string;
}

/** Re-extend a long-lived token once it has less than this left. */
const EXTEND_WITHIN_MS = 14 * 86_400_000;

export function defaultMetaAuthDeps(): MetaAuthDeps {
  return {
    store: {
      async list(userId) {
        return db()
          .select({
            id: metaConnections.id,
            metaUserId: metaConnections.metaUserId,
            metaName: metaConnections.metaName,
            tokenEnc: metaConnections.tokenEnc,
            status: metaConnections.status,
            expiresAt: metaConnections.expiresAt,
          })
          .from(metaConnections)
          .where(eq(metaConnections.userId, userId))
          .orderBy(metaConnections.connectedAt);
      },
      async markReauth(id) {
        await db().update(metaConnections).set({ status: "reauth_required" }).where(eq(metaConnections.id, id));
      },
      async saveExtended(i) {
        await db()
          .update(metaConnections)
          .set({ tokenEnc: i.tokenEnc, encKeyVersion: i.encKeyVersion, expiresAt: i.expiresAt, lastExtendedAt: i.at })
          .where(eq(metaConnections.id, i.id));
      },
    },
    client: metaClientFromEnv(),
    graph: graphGet,
    decrypt: decryptSecret,
    encrypt: (plaintext) => {
      const payload = encryptSecret(plaintext);
      return { payload, keyVersion: Number(payloadVersion(payload)) };
    },
    now: () => Date.now(),
  };
}

const accountsBody = z
  .object({
    data: z
      .array(
        z
          .object({
            id: z.string().min(1),
            name: z.string().optional(),
            access_token: z.string().min(1).optional(),
            followers_count: z.number().optional(),
            fan_count: z.number().optional(),
            instagram_business_account: z
              .object({
                id: z.string().min(1),
                username: z.string().optional(),
                followers_count: z.number().optional(),
                media_count: z.number().optional(),
              })
              .loose()
              .optional(),
          })
          .loose(),
      )
      .default([]),
  })
  .loose();

const NOT_CONNECTED =
  "Facebook and Instagram are not connected for this account. Ask the user to open their account page on this service and click 'Connect Facebook and Instagram' (read-only), then try again.";

/** Extends a token that is close to expiring. Failure is not fatal: the current token may still work. */
async function extendIfNeeded(row: MetaRow, token: string, d: MetaAuthDeps): Promise<string> {
  if (!d.client || !row.expiresAt || row.expiresAt.getTime() - d.now() > EXTEND_WITHIN_MS) return token;
  try {
    const next = await d.client.extendToken(token);
    const enc = d.encrypt(next.accessToken);
    await d.store.saveExtended({
      id: row.id,
      tokenEnc: enc.payload,
      encKeyVersion: enc.keyVersion,
      expiresAt: next.expiresInSec ? new Date(d.now() + next.expiresInSec * 1000) : null,
      at: new Date(d.now()),
    });
    return next.accessToken;
  } catch {
    return token;
  }
}

/**
 * Every Facebook Page (and its linked Instagram professional account) the user can read, across all of THEIR
 * Facebook logins. A login Meta no longer accepts is marked for reconnecting and reported, not silently dropped.
 */
export async function loadMetaPages(userId: string, d: MetaAuthDeps = defaultMetaAuthDeps()): Promise<{ pages: MetaPage[]; issues: MetaIssue[] }> {
  const rows = await d.store.list(userId);
  if (rows.length === 0) throw new ToolError("auth_required", NOT_CONNECTED);

  const pages: MetaPage[] = [];
  const issues: MetaIssue[] = [];
  for (const row of rows) {
    if (row.status !== "active") {
      issues.push({ facebookUser: row.metaName, problem: "Needs to be reconnected on the account page." });
      continue;
    }
    try {
      const token = await extendIfNeeded(row, d.decrypt(row.tokenEnc), d);
      const body = accountsBody.parse(
        await d.graph(token, "me/accounts", {
          fields: "id,name,access_token,followers_count,fan_count,instagram_business_account{id,username,followers_count,media_count}",
          limit: "100",
        }),
      );
      for (const p of body.data) {
        if (!p.access_token) continue;
        const ig = p.instagram_business_account;
        pages.push({
          connectionId: row.id,
          facebookUser: row.metaName,
          pageId: p.id,
          pageName: p.name ?? null,
          pageToken: p.access_token,
          followers: p.followers_count ?? p.fan_count ?? null,
          instagram: ig ? { id: ig.id, username: ig.username ?? null, followers: ig.followers_count ?? null, mediaCount: ig.media_count ?? null } : null,
        });
      }
    } catch (e) {
      if (isToolError(e) && e.code === "reconnect_required") {
        await d.store.markReauth(row.id);
        issues.push({ facebookUser: row.metaName, problem: "Meta no longer accepts this login. Reconnect it on the account page." });
        continue;
      }
      throw e;
    }
  }
  if (pages.length === 0 && issues.length > 0) {
    throw new ToolError(
      "reconnect_required",
      "The saved Facebook login is no longer valid. Ask the user to reconnect Facebook and Instagram on their account page.",
    );
  }
  return { pages, issues };
}

/** The only view of a Page that may reach the model: field by field, so the Page access token can never leak through a spread. */
export const publicPage = (p: MetaPage) => ({
  pageId: p.pageId,
  name: p.pageName,
  followers: p.followers,
  facebookLogin: p.facebookUser,
  instagram: p.instagram,
});

const describePages = (pages: MetaPage[]) => pages.map((p) => `${p.pageName ?? "(unnamed)"} (${p.pageId})`).join(", ");

export function pickPage(pages: MetaPage[], pageId?: string): MetaPage {
  if (pages.length === 0) {
    throw new ToolError(
      "not_found",
      "No Facebook Pages are visible to this login. The person who connected needs a role on the Page (Analyst or higher) and must accept all requested permissions.",
    );
  }
  if (pageId) {
    const hit = pages.find((p) => p.pageId === pageId);
    if (!hit) throw new ToolError("not_found", `That Page is not available. Available Pages: ${describePages(pages)}. Use a pageId from meta_list_accounts.`);
    return hit;
  }
  if (pages.length > 1) {
    throw new ToolError("invalid_input", `Several Pages are connected: ${describePages(pages)}. Pass the pageId you want (see meta_list_accounts).`);
  }
  return pages[0];
}

export function pickInstagram(pages: MetaPage[], instagramId?: string): { page: MetaPage; ig: MetaInstagram } {
  const withIg = pages.filter((p): p is MetaPage & { instagram: MetaInstagram } => p.instagram !== null);
  const describe = () => withIg.map((p) => `@${p.instagram.username ?? "unknown"} (${p.instagram.id})`).join(", ");
  if (withIg.length === 0) {
    throw new ToolError(
      "not_found",
      "No Instagram professional (Business or Creator) account is linked to the connected Pages. Ask the user to link Instagram to the Page in Instagram settings, then reconnect.",
    );
  }
  if (instagramId) {
    const hit = withIg.find((p) => p.instagram.id === instagramId);
    if (!hit) throw new ToolError("not_found", `That Instagram account is not available. Available: ${describe()}. Use an instagramId from meta_list_accounts.`);
    return { page: hit, ig: hit.instagram };
  }
  if (withIg.length > 1) {
    throw new ToolError("invalid_input", `Several Instagram accounts are connected: ${describe()}. Pass the instagramId you want (see meta_list_accounts).`);
  }
  return { page: withIg[0], ig: withIg[0].instagram };
}
