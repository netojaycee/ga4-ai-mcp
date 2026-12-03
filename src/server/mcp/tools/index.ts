import { accountStatusTool } from "./account";
import { GOOGLE_TOOLS } from "./google";
import { META_TOOLS } from "./meta";
import { YOUTUBE_TOOLS } from "./youtube";
import type { ToolDefinition } from "./types";

/** Add new tools here. Each one runs through runTool. */
export const TOOLS: ToolDefinition[] = [accountStatusTool, ...GOOGLE_TOOLS, ...YOUTUBE_TOOLS, ...META_TOOLS];

export type { ToolDefinition } from "./types";
export { defineTool } from "./types";
