import { metaConnectDeps } from "@/server/connect/deps";
import { handleMetaStart } from "@/server/connect/meta-flow";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return handleMetaStart(req, metaConnectDeps());
}
