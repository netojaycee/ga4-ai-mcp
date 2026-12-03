import { z } from "zod";

const base64Key32 = z.string().refine((v) => Buffer.from(v, "base64").length === 32, {
  message: "must be base64 for exactly 32 bytes",
});

const keyring = z
  .string()
  .transform((raw, ctx) => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "must be JSON like {\"1\":\"<base64>\"}" });
      return z.NEVER;
    }
  })
  .pipe(z.record(z.string().regex(/^\d+$/), base64Key32))
  .refine((k) => Object.keys(k).length > 0, { message: "must contain at least one key" });

const emailList = z
  .string()
  .default("")
  .transform((v) =>
    v
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );

const schema = z
  .object({
    PUBLIC_BASE_URL: z.url().transform((u) => u.replace(/\/+$/, "")),
    DATABASE_URL: z.string().min(1),
    DATABASE_URL_UNPOOLED: z.string().min(1).optional(),
    GOOGLE_CLIENT_ID: z.string().min(1),
    GOOGLE_CLIENT_SECRET: z.string().min(1),
    TOKEN_ENC_KEYS: keyring,
    TOKEN_ENC_CURRENT: z.string().regex(/^\d+$/),
    SESSION_SECRET: z.string().min(32),
    ADMIN_EMAILS: emailList,
    RESEND_API_KEY: z.string().optional(),
    MAIL_FROM: z.string().optional(),
    SUPPORT_EMAIL: z.email().optional(),
    CRON_SECRET: z.string().min(16).optional(),
    BRAND_NAME: z.string().min(1).default("Insights Connector"),
    TRIAL_DAYS: z.coerce.number().int().min(0).max(365).default(14),
    /** Meta (Facebook + Instagram) is off until all three are set. */
    META_APP_ID: z.string().regex(/^\d+$/, "must be the numeric Meta app id").optional(),
    META_APP_SECRET: z.string().min(16).optional(),
    META_LOGIN_CONFIG_ID: z.string().regex(/^\d+$/, "must be the numeric Facebook Login for Business configuration id").optional(),
  })
  .refine((e) => e.TOKEN_ENC_CURRENT in e.TOKEN_ENC_KEYS, {
    path: ["TOKEN_ENC_CURRENT"],
    message: "does not match any version in TOKEN_ENC_KEYS",
  })
  .refine((e) => [e.META_APP_ID, e.META_APP_SECRET, e.META_LOGIN_CONFIG_ID].filter(Boolean).length % 3 === 0, {
    path: ["META_APP_ID"],
    message: "META_APP_ID, META_APP_SECRET and META_LOGIN_CONFIG_ID must be set together",
  });

export type Env = z.infer<typeof schema>;

/** Tools like `vercel env pull` write KEY="value"; copying that verbatim bakes literal quotes into the value. */
const wrappedInQuotes = (v: string) => /^(["']).*\1$/.test(v.trim());

export function parseEnv(source: Record<string, string | undefined>): Env {
  const quoted = Object.keys(schema.shape).filter((k) => {
    const v = source[k];
    return v !== undefined && wrappedInQuotes(v);
  });
  if (quoted.length) {
    throw new Error(
      `Invalid environment configuration:\n${quoted.map((k) => `  - ${k}: value is wrapped in literal quote characters; remove them`).join("\n")}`,
    );
  }
  const result = schema.safeParse(source);
  if (!result.success) {
    // Report variable names and reasons only, never values.
    const lines = result.error.issues.map((i) => `  - ${i.path.join(".") || "(env)"}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join("\n")}`);
  }
  return result.data;
}

let cached: Env | undefined;

/** Validated env, parsed on first use so builds without secrets still succeed. */
export function env(): Env {
  return (cached ??= parseEnv(process.env));
}
