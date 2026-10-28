import { connectDeps } from "@/server/connect/deps";
import { handleYoutubeStart } from "@/server/connect/flow";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return handleYoutubeStart(req, connectDeps());
}
