import { env } from "@/config/env";
import { createMetaClient, type MetaClient } from "./graph";

/** Meta is optional: with no app credentials in the environment the connect buttons and tools stay off. */
export function metaClientFromEnv(): MetaClient | null {
  const e = env();
  if (!e.META_APP_ID || !e.META_APP_SECRET || !e.META_LOGIN_CONFIG_ID) return null;
  return createMetaClient({ appId: e.META_APP_ID, appSecret: e.META_APP_SECRET, configId: e.META_LOGIN_CONFIG_ID });
}

export const metaConfigured = (): boolean => metaClientFromEnv() !== null;
