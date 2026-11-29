import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWeeklyBrandReportPrompt } from "./weekly-brand-report.js";

export function registerPrompts(server: McpServer) {
  registerWeeklyBrandReportPrompt(server);
}
