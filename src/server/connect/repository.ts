import { eq, isNull, and, or } from "drizzle-orm";
import { db } from "@/server/db/client";
import { auditLog, deletedAccounts, googleConnections, metaConnections, oauthTokens, planGrants, users, youtubeConnections } from "@/server/db/schema";
import type { Plan } from "@/config/plans";

export interface UpsertUserInput {
  googleSub: string;
  email: string;
  name: string | null;
  now: Date;
  /** Applied only when the user is created. */
  newUser: { plan: Plan; trialEndsAt: Date | null };
}

export interface UpsertConnectionInput {
  userId: string;
  googleSub: string;
  googleEmail: string;
  refreshTokenEnc: string;
  encKeyVersion: number;
  scopes: string[];
  now: Date;
}

export interface UpsertYoutubeInput {
  userId: string;
  channelId: string;
  channelTitle: string | null;
  googleEmail: string;
  refreshTokenEnc: string;
  encKeyVersion: number;
  scopes: string[];
  now: Date;
}

export interface YoutubeConnectionView {
  id: string;
  channelId: string;
  channelTitle: string | null;
  googleEmail: string;
  status: "active" | "revoked" | "error";
  isDefault: boolean;
}

export interface UpsertMetaInput {
  userId: string;
  metaUserId: string;
  metaName: string | null;
  tokenEnc: string;
  encKeyVersion: number;
  scopes: string[];
  expiresAt: Date | null;
  now: Date;
}

export interface MetaConnectionView {
  id: string;
  metaUserId: string;
  metaName: string | null;
  status: "active" | "reauth_required";
  expiresAt: Date | null;
}

export interface AccountView {
  userId: string;
  email: string;
  plan: Plan;
  trialEndsAt: Date | null;
  googleEmail: string | null;
  connectionStatus: "active" | "revoked" | "error" | null;
  /** Scopes granted on the Google connection (empty when not connected). */
  scopes: string[];
  youtube: YoutubeConnectionView[];
  meta: MetaConnectionView[];
}

export interface ConnectRepository {
  upsertUser(i: UpsertUserInput): Promise<{ id: string; email: string; created: boolean }>;
  /** Updates and returns an already registered user, or null. Never creates one. */
  signInExistingUser(i: { googleSub: string; email: string; name: string | null; now: Date }): Promise<{ id: string; email: string } | null>;
  upsertConnection(i: UpsertConnectionInput): Promise<void>;
  getAccount(userId: string): Promise<AccountView | null>;
  getConnectionTokenEnc(userId: string): Promise<string | null>;
  /** Adds or refreshes one YouTube channel; the user's first channel becomes the default. */
  upsertYoutubeConnection(i: UpsertYoutubeInput): Promise<void>;
  listYoutubeConnections(userId: string): Promise<YoutubeConnectionView[]>;
  /** Returns false when the connection does not belong to the user. */
  setDefaultYoutube(userId: string, id: string): Promise<boolean>;
  /** Deletes one channel connection and returns its encrypted token (to revoke at Google), or null when not found. */
  removeYoutubeConnection(userId: string, id: string): Promise<string | null>;
  getYoutubeTokensEnc(userId: string): Promise<string[]>;
  /** Adds or refreshes one Facebook login (a user can hold several). */
  upsertMetaConnection(i: UpsertMetaInput): Promise<void>;
  listMetaConnections(userId: string): Promise<MetaConnectionView[]>;
  /** Deletes one Facebook login and returns its encrypted token and Meta user id (to revoke at Meta), or null when not found. */
  removeMetaConnection(userId: string, id: string): Promise<{ tokenEnc: string; metaUserId: string } | null>;
  getMetaTokensEnc(userId: string): Promise<{ tokenEnc: string; metaUserId: string }[]>;
  deleteConnection(userId: string): Promise<void>;
  revokeOAuthTokens(userId: string, now: Date): Promise<number>;
  /**
   * Deletes the user (cascades) and everything that identifies them outside the cascade: audit rows about or by
   * them and pre-approvals for their email. Plan state survives only as a one-way-hash tombstone (see below).
   */
  deleteUser(userId: string): Promise<void>;
  /** Plan state remembered for a deleted account (keyed by sha256 of the Google sub), or null. */
  findTombstone(subHash: string): Promise<{ plan: Plan; trialEndsAt: Date | null } | null>;
  recordTombstone(t: { subHash: string; plan: Plan; trialEndsAt: Date | null; now: Date }): Promise<void>;
  /** Everything needed to write a tombstone before deletion. */
  getDeletionFacts(userId: string): Promise<{ googleSub: string; plan: Plan; trialEndsAt: Date | null } | null>;
  /** Unapplied pre-approved plan for this (lower-cased) email, set by an admin before first sign-in. */
  findPendingGrant(email: string): Promise<{ plan: Plan } | null>;
  markGrantApplied(email: string, now: Date): Promise<void>;
  audit(e: { actor: string; action: string; target?: string; meta?: Record<string, unknown> }): Promise<void>;
}

const youtubeCols = {
  id: youtubeConnections.id,
  channelId: youtubeConnections.channelId,
  channelTitle: youtubeConnections.channelTitle,
  googleEmail: youtubeConnections.googleEmail,
  status: youtubeConnections.status,
  isDefault: youtubeConnections.isDefault,
};

async function listYoutube(userId: string): Promise<YoutubeConnectionView[]> {
  return db().select(youtubeCols).from(youtubeConnections).where(eq(youtubeConnections.userId, userId)).orderBy(youtubeConnections.connectedAt);
}

async function listMeta(userId: string): Promise<MetaConnectionView[]> {
  return db()
    .select({
      id: metaConnections.id,
      metaUserId: metaConnections.metaUserId,
      metaName: metaConnections.metaName,
      status: metaConnections.status,
      expiresAt: metaConnections.expiresAt,
    })
    .from(metaConnections)
    .where(eq(metaConnections.userId, userId))
    .orderBy(metaConnections.connectedAt);
}

export function drizzleConnectRepository(): ConnectRepository {
  return {
    async upsertUser(i) {
      const [existing] = await db().select({ id: users.id }).from(users).where(eq(users.googleSub, i.googleSub)).limit(1);
      const [row] = await db()
        .insert(users)
        .values({
          googleSub: i.googleSub,
          email: i.email,
          name: i.name,
          plan: i.newUser.plan,
          trialEndsAt: i.newUser.trialEndsAt,
          lastSeenAt: i.now,
        })
        .onConflictDoUpdate({
          target: users.googleSub,
          set: { email: i.email, name: i.name, lastSeenAt: i.now },
        })
        .returning({ id: users.id, email: users.email });
      return { id: row.id, email: row.email, created: !existing };
    },
    async signInExistingUser(i) {
      const [row] = await db()
        .update(users)
        .set({ email: i.email, name: i.name, lastSeenAt: i.now })
        .where(eq(users.googleSub, i.googleSub))
        .returning({ id: users.id, email: users.email });
      return row ?? null;
    },
    async upsertConnection(i) {
      const values = {
        userId: i.userId,
        googleSub: i.googleSub,
        googleEmail: i.googleEmail,
        refreshTokenEnc: i.refreshTokenEnc,
        encKeyVersion: i.encKeyVersion,
        scopes: i.scopes,
        status: "active" as const,
        connectedAt: i.now,
        lastRefreshAt: null,
      };
      await db()
        .insert(googleConnections)
        .values(values)
        .onConflictDoUpdate({ target: googleConnections.userId, set: values });
    },
    async getAccount(userId) {
      const [u] = await db().select().from(users).where(eq(users.id, userId)).limit(1);
      if (!u) return null;
      const [c] = await db().select().from(googleConnections).where(eq(googleConnections.userId, userId)).limit(1);
      return {
        userId: u.id,
        email: u.email,
        plan: u.plan,
        trialEndsAt: u.trialEndsAt,
        googleEmail: c?.googleEmail ?? null,
        connectionStatus: c?.status ?? null,
        scopes: c?.scopes ?? [],
        youtube: await listYoutube(userId),
        meta: await listMeta(userId),
      };
    },
    async getConnectionTokenEnc(userId) {
      const [c] = await db()
        .select({ t: googleConnections.refreshTokenEnc })
        .from(googleConnections)
        .where(eq(googleConnections.userId, userId))
        .limit(1);
      return c?.t ?? null;
    },
    async upsertYoutubeConnection(i) {
      const [hasDefault] = await db()
        .select({ id: youtubeConnections.id })
        .from(youtubeConnections)
        .where(and(eq(youtubeConnections.userId, i.userId), eq(youtubeConnections.isDefault, true)))
        .limit(1);
      const values = {
        userId: i.userId,
        channelId: i.channelId,
        channelTitle: i.channelTitle,
        googleEmail: i.googleEmail,
        refreshTokenEnc: i.refreshTokenEnc,
        encKeyVersion: i.encKeyVersion,
        scopes: i.scopes,
        status: "active" as const,
        connectedAt: i.now,
        lastRefreshAt: null,
      };
      await db()
        .insert(youtubeConnections)
        .values({ ...values, isDefault: !hasDefault })
        .onConflictDoUpdate({ target: [youtubeConnections.userId, youtubeConnections.channelId], set: values });
    },
    listYoutubeConnections: listYoutube,
    async setDefaultYoutube(userId, id) {
      const [row] = await db()
        .select({ id: youtubeConnections.id })
        .from(youtubeConnections)
        .where(and(eq(youtubeConnections.userId, userId), eq(youtubeConnections.id, id)))
        .limit(1);
      if (!row) return false;
      await db().update(youtubeConnections).set({ isDefault: false }).where(eq(youtubeConnections.userId, userId));
      await db().update(youtubeConnections).set({ isDefault: true }).where(eq(youtubeConnections.id, id));
      return true;
    },
    async removeYoutubeConnection(userId, id) {
      const [row] = await db()
        .delete(youtubeConnections)
        .where(and(eq(youtubeConnections.userId, userId), eq(youtubeConnections.id, id)))
        .returning({ t: youtubeConnections.refreshTokenEnc, wasDefault: youtubeConnections.isDefault });
      if (!row) return null;
      if (row.wasDefault) {
        const [next] = await db()
          .select({ id: youtubeConnections.id })
          .from(youtubeConnections)
          .where(eq(youtubeConnections.userId, userId))
          .orderBy(youtubeConnections.connectedAt)
          .limit(1);
        if (next) await db().update(youtubeConnections).set({ isDefault: true }).where(eq(youtubeConnections.id, next.id));
      }
      return row.t;
    },
    async getYoutubeTokensEnc(userId) {
      const rows = await db().select({ t: youtubeConnections.refreshTokenEnc }).from(youtubeConnections).where(eq(youtubeConnections.userId, userId));
      return rows.map((r) => r.t);
    },
    async upsertMetaConnection(i) {
      const values = {
        userId: i.userId,
        metaUserId: i.metaUserId,
        metaName: i.metaName,
        tokenEnc: i.tokenEnc,
        encKeyVersion: i.encKeyVersion,
        scopes: i.scopes,
        status: "active" as const,
        expiresAt: i.expiresAt,
        connectedAt: i.now,
        lastExtendedAt: null,
      };
      await db()
        .insert(metaConnections)
        .values(values)
        .onConflictDoUpdate({ target: [metaConnections.userId, metaConnections.metaUserId], set: values });
    },
    listMetaConnections: listMeta,
    async removeMetaConnection(userId, id) {
      const [row] = await db()
        .delete(metaConnections)
        .where(and(eq(metaConnections.userId, userId), eq(metaConnections.id, id)))
        .returning({ tokenEnc: metaConnections.tokenEnc, metaUserId: metaConnections.metaUserId });
      return row ?? null;
    },
    async getMetaTokensEnc(userId) {
      return db()
        .select({ tokenEnc: metaConnections.tokenEnc, metaUserId: metaConnections.metaUserId })
        .from(metaConnections)
        .where(eq(metaConnections.userId, userId));
    },
    async deleteConnection(userId) {
      await db().delete(googleConnections).where(eq(googleConnections.userId, userId));
      await db().delete(youtubeConnections).where(eq(youtubeConnections.userId, userId));
      await db().delete(metaConnections).where(eq(metaConnections.userId, userId));
    },
    async revokeOAuthTokens(userId, now) {
      const rows = await db()
        .update(oauthTokens)
        .set({ revokedAt: now })
        .where(and(eq(oauthTokens.userId, userId), isNull(oauthTokens.revokedAt)))
        .returning({ h: oauthTokens.tokenHash });
      return rows.length;
    },
    async deleteUser(userId) {
      const [u] = await db().select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
      await db().delete(users).where(eq(users.id, userId));
      await db()
        .delete(auditLog)
        .where(or(eq(auditLog.target, userId), eq(auditLog.actor, `user:${userId}`)));
      if (u) await db().delete(planGrants).where(eq(planGrants.email, u.email.toLowerCase()));
    },
    async findTombstone(subHash) {
      const [t] = await db()
        .select({ plan: deletedAccounts.plan, trialEndsAt: deletedAccounts.trialEndsAt })
        .from(deletedAccounts)
        .where(eq(deletedAccounts.subHash, subHash))
        .limit(1);
      return t ?? null;
    },
    async recordTombstone(t) {
      await db()
        .insert(deletedAccounts)
        .values({ subHash: t.subHash, plan: t.plan, trialEndsAt: t.trialEndsAt, deletedAt: t.now })
        .onConflictDoUpdate({
          target: deletedAccounts.subHash,
          set: { plan: t.plan, trialEndsAt: t.trialEndsAt, deletedAt: t.now },
        });
    },
    async getDeletionFacts(userId) {
      const [u] = await db()
        .select({ googleSub: users.googleSub, plan: users.plan, trialEndsAt: users.trialEndsAt })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return u ?? null;
    },
    async findPendingGrant(email) {
      const [g] = await db()
        .select({ plan: planGrants.plan })
        .from(planGrants)
        .where(and(eq(planGrants.email, email), isNull(planGrants.appliedAt)))
        .limit(1);
      return g ?? null;
    },
    async markGrantApplied(email, now) {
      await db()
        .update(planGrants)
        .set({ appliedAt: now })
        .where(and(eq(planGrants.email, email), isNull(planGrants.appliedAt)));
    },
    async audit(e) {
      await db().insert(auditLog).values({ actor: e.actor, action: e.action, target: e.target ?? null, meta: e.meta ?? null });
    },
  };
}
