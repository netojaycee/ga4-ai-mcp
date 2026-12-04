import { createGoogleClient, parseIdToken, REQUIRED_SCOPES, type GoogleClient, type GoogleTokens } from "@/server/connect/google";
import type { ConnectDeps } from "@/server/connect/flow";
import type { MetaConnectDeps } from "@/server/connect/meta-flow";
import { META_REQUIRED_PERMISSIONS, type MetaClient, type MetaTokens } from "@/server/meta/graph";
import type {
  AccountView,
  ConnectRepository,
  MetaConnectionView,
  UpsertMetaInput,
  UpsertConnectionInput,
  UpsertUserInput,
  UpsertYoutubeInput,
  YoutubeConnectionView,
} from "@/server/connect/repository";

export const SECRET = "s".repeat(40);
export const CLIENT_ID = "client-id.apps.googleusercontent.com";
export const BASE = "https://insights.example.com";
export const NOW = Date.UTC(2026, 9, 6, 12, 0, 0);

export function idToken(claims: Record<string, unknown> = {}): string {
  const body = {
    iss: "https://accounts.google.com",
    aud: CLIENT_ID,
    exp: Math.floor(NOW / 1000) + 3600,
    sub: "sub-1",
    email: "a@example.com",
    email_verified: true,
    name: "Ann",
    ...claims,
  };
  return `h.${Buffer.from(JSON.stringify(body)).toString("base64url")}.sig`;
}

export class FakeRepo implements ConnectRepository {
  users = new Map<string, { id: string; googleSub: string; email: string; name: string | null; plan: string; trialEndsAt: Date | null; lastSeenAt: Date }>();
  connections = new Map<string, UpsertConnectionInput>();
  tokens: { userId: string; revokedAt: Date | null }[] = [];
  audits: { actor: string; action: string; target?: string; meta?: Record<string, unknown> }[] = [];
  private n = 0;

  async upsertUser(i: UpsertUserInput) {
    const existing = [...this.users.values()].find((u) => u.googleSub === i.googleSub);
    if (existing) {
      Object.assign(existing, { email: i.email, name: i.name, lastSeenAt: i.now });
      return { id: existing.id, email: existing.email, created: false };
    }
    const id = `user-${++this.n}`;
    this.users.set(id, { id, googleSub: i.googleSub, email: i.email, name: i.name, plan: i.newUser.plan, trialEndsAt: i.newUser.trialEndsAt, lastSeenAt: i.now });
    return { id, email: i.email, created: true };
  }
  async signInExistingUser(i: { googleSub: string; email: string; name: string | null; now: Date }) {
    const u = [...this.users.values()].find((x) => x.googleSub === i.googleSub);
    if (!u) return null;
    Object.assign(u, { email: i.email, name: i.name, lastSeenAt: i.now });
    return { id: u.id, email: u.email };
  }
  async upsertConnection(i: UpsertConnectionInput) {
    this.connections.set(i.userId, i);
  }
  async getAccount(userId: string): Promise<AccountView | null> {
    const u = this.users.get(userId);
    if (!u) return null;
    const c = this.connections.get(userId);
    return { userId, email: u.email, plan: u.plan as AccountView["plan"], trialEndsAt: u.trialEndsAt, googleEmail: c?.googleEmail ?? null, connectionStatus: c ? "active" : null, scopes: c?.scopes ?? [], youtube: await this.listYoutubeConnections(userId), meta: await this.listMetaConnections(userId) };
  }
  youtube: (UpsertYoutubeInput & { id: string; isDefault: boolean })[] = [];
  private ytn = 0;
  async upsertYoutubeConnection(i: UpsertYoutubeInput) {
    const existing = this.youtube.find((y) => y.userId === i.userId && y.channelId === i.channelId);
    if (existing) return void Object.assign(existing, i);
    const isDefault = !this.youtube.some((y) => y.userId === i.userId && y.isDefault);
    this.youtube.push({ ...i, id: `00000000-0000-4000-8000-${String(++this.ytn).padStart(12, "0")}`, isDefault });
  }
  async listYoutubeConnections(userId: string): Promise<YoutubeConnectionView[]> {
    return this.youtube.filter((y) => y.userId === userId).map((y) => ({ id: y.id, channelId: y.channelId, channelTitle: y.channelTitle, googleEmail: y.googleEmail, status: "active", isDefault: y.isDefault }));
  }
  async setDefaultYoutube(userId: string, id: string) {
    if (!this.youtube.some((y) => y.userId === userId && y.id === id)) return false;
    for (const y of this.youtube.filter((y) => y.userId === userId)) y.isDefault = y.id === id;
    return true;
  }
  async removeYoutubeConnection(userId: string, id: string) {
    const i = this.youtube.findIndex((y) => y.userId === userId && y.id === id);
    if (i < 0) return null;
    const [gone] = this.youtube.splice(i, 1);
    const next = this.youtube.find((y) => y.userId === userId);
    if (gone.isDefault && next) next.isDefault = true;
    return gone.refreshTokenEnc;
  }
  async getYoutubeTokensEnc(userId: string) {
    return this.youtube.filter((y) => y.userId === userId).map((y) => y.refreshTokenEnc);
  }
  async getConnectionTokenEnc(userId: string) {
    return this.connections.get(userId)?.refreshTokenEnc ?? null;
  }
  metaRows: (UpsertMetaInput & { id: string })[] = [];
  private mn = 0;
  async upsertMetaConnection(i: UpsertMetaInput) {
    const existing = this.metaRows.find((m) => m.userId === i.userId && m.metaUserId === i.metaUserId);
    if (existing) return void Object.assign(existing, i);
    this.metaRows.push({ ...i, id: `00000000-0000-4000-9000-${String(++this.mn).padStart(12, "0")}` });
  }
  async listMetaConnections(userId: string): Promise<MetaConnectionView[]> {
    return this.metaRows.filter((m) => m.userId === userId).map((m) => ({ id: m.id, metaUserId: m.metaUserId, metaName: m.metaName, status: "active", expiresAt: m.expiresAt }));
  }
  async removeMetaConnection(userId: string, id: string) {
    const i = this.metaRows.findIndex((m) => m.userId === userId && m.id === id);
    if (i < 0) return null;
    const [gone] = this.metaRows.splice(i, 1);
    return { tokenEnc: gone.tokenEnc, metaUserId: gone.metaUserId };
  }
  async getMetaTokensEnc(userId: string) {
    return this.metaRows.filter((m) => m.userId === userId).map((m) => ({ tokenEnc: m.tokenEnc, metaUserId: m.metaUserId }));
  }
  async deleteConnection(userId: string) {
    this.connections.delete(userId);
    this.youtube = this.youtube.filter((y) => y.userId !== userId);
    this.metaRows = this.metaRows.filter((m) => m.userId !== userId);
  }
  async revokeOAuthTokens(userId: string, now: Date) {
    let n = 0;
    for (const t of this.tokens) {
      if (t.userId === userId && !t.revokedAt) {
        t.revokedAt = now;
        n++;
      }
    }
    return n;
  }
  async deleteUser(userId: string) {
    const u = this.users.get(userId);
    this.users.delete(userId);
    this.connections.delete(userId);
    this.tokens = this.tokens.filter((t) => t.userId !== userId);
    // mirrors the real repository: audit rows about/by the user and pre-approvals for their email are purged
    this.audits = this.audits.filter((a) => a.target !== userId && a.actor !== `user:${userId}`);
    if (u) this.grants.delete(u.email.toLowerCase());
  }
  tombstones = new Map<string, { plan: AccountView["plan"]; trialEndsAt: Date | null }>();
  async findTombstone(subHash: string) {
    return this.tombstones.get(subHash) ?? null;
  }
  async recordTombstone(t: { subHash: string; plan: AccountView["plan"]; trialEndsAt: Date | null; now: Date }) {
    this.tombstones.set(t.subHash, { plan: t.plan, trialEndsAt: t.trialEndsAt });
  }
  async getDeletionFacts(userId: string) {
    const u = this.users.get(userId);
    return u ? { googleSub: u.googleSub, plan: u.plan as AccountView["plan"], trialEndsAt: u.trialEndsAt } : null;
  }
  grants = new Map<string, { plan: string; appliedAt: Date | null }>();
  async findPendingGrant(email: string) {
    const g = this.grants.get(email);
    return g && !g.appliedAt ? { plan: g.plan as AccountView["plan"] } : null;
  }
  async markGrantApplied(email: string, now: Date) {
    const g = this.grants.get(email);
    if (g) g.appliedAt = now;
  }
  async audit(e: { actor: string; action: string; target?: string; meta?: Record<string, unknown> }) {
    this.audits.push(e);
  }
}

export class FakeGoogle implements GoogleClient {
  tokens: GoogleTokens = {
    idToken: idToken(),
    refreshToken: "refresh-secret",
    scope: ["openid", "email", "profile", ...REQUIRED_SCOPES].join(" "),
  };
  revoked: string[] = [];
  channel: { channelId: string; title: string | null } | null = { channelId: "UCaaaaaaaaaaaaaaaaaaaaaa", title: "Test Channel" };
  async fetchChannel() {
    return this.channel;
  }
  exchanged: { code: string; redirectUri: string; codeVerifier: string }[] = [];
  private real = createGoogleClient({ clientId: CLIENT_ID, clientSecret: "x", now: () => NOW });
  authUrl = this.real.authUrl;
  verifyIdToken = (t: string) => parseIdToken(t, CLIENT_ID, Math.floor(NOW / 1000));
  async exchangeCode(p: { code: string; redirectUri: string; codeVerifier: string }) {
    this.exchanged.push(p);
    return this.tokens;
  }
  async revoke(token: string) {
    this.revoked.push(token);
    return true;
  }
}

export function makeDeps(repo = new FakeRepo(), google = new FakeGoogle(), over: Partial<ConnectDeps> = {}): ConnectDeps {
  return {
    google,
    repo,
    baseUrl: BASE,
    sessionSecret: SECRET,
    trialDays: 14,
    encrypt: (p) => ({ payload: `v1.enc(${p})`, keyVersion: 1 }),
    now: () => NOW,
    secure: true,
    ...over,
  };
}

/** Runs handleStart and returns the state cookie header value plus the state sent to Google. */
export function cookieFrom(res: Response, name: string): string {
  const c = res.headers.getSetCookie().find((h) => h.startsWith(`${name}=`));
  if (!c) throw new Error(`no ${name} cookie`);
  return c.split(";")[0];
}

export const META_APP_ID = "1234567890";

/** Records calls and returns canned results. Tokens are visible here on purpose so tests can assert they never leak. */
export class FakeMeta implements MetaClient {
  exchanged: { code: string; redirectUri: string }[] = [];
  extended: string[] = [];
  revoked: { token: string; metaUserId: string }[] = [];
  firstToken: MetaTokens = { accessToken: "short-lived-token", expiresInSec: 3600 };
  longToken: MetaTokens = { accessToken: "long-lived-token", expiresInSec: 5_184_000 };
  extendFails = false;
  exchangeFails = false;
  identity = { id: "fb-user-1", name: "Fay Book" };
  permissions: string[] = [...META_REQUIRED_PERMISSIONS];
  authUrl({ redirectUri, state }: { redirectUri: string; state: string }) {
    return `https://www.facebook.com/v27.0/dialog/oauth?client_id=${META_APP_ID}&config_id=111&state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`;
  }
  async exchangeCode(p: { code: string; redirectUri: string }) {
    this.exchanged.push(p);
    if (this.exchangeFails) throw new Error("exchange failed");
    return this.firstToken;
  }
  async extendToken(token: string) {
    this.extended.push(token);
    if (this.extendFails) throw new Error("extend failed");
    return this.longToken;
  }
  async me() {
    return this.identity;
  }
  async grantedPermissions() {
    return this.permissions;
  }
  async revoke(token: string, metaUserId: string) {
    this.revoked.push({ token, metaUserId });
    return true;
  }
}

export function makeMetaDeps(repo = new FakeRepo(), meta: FakeMeta | null = new FakeMeta(), over: Partial<MetaConnectDeps> = {}): MetaConnectDeps {
  return {
    meta,
    repo,
    baseUrl: BASE,
    sessionSecret: SECRET,
    encrypt: (p) => ({ payload: `v1.enc(${p})`, keyVersion: 1 }),
    now: () => NOW,
    secure: true,
    ...over,
  };
}
