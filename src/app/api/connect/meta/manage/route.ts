import { accountDeps } from "@/server/connect/deps";
import { handleMetaManage } from "@/server/connect/meta-flow";

export const dynamic = "force-dynamic";

export function POST(req: Request) {
  return handleMetaManage(req, accountDeps());
}
