import { handleYoutubeManage } from "@/server/connect/account";
import { accountDeps } from "@/server/connect/deps";

export const dynamic = "force-dynamic";

export function POST(req: Request) {
  return handleYoutubeManage(req, accountDeps());
}
