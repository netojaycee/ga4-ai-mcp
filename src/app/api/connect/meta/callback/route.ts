import { metaConnectDeps } from "@/server/connect/deps";
import { handleMetaCallback } from "@/server/connect/meta-flow";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return handleMetaCallback(req, metaConnectDeps());
}
