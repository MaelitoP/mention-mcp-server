import type { McpServer } from "@modelcontextprotocol/server";
import { registerWeeklyBrandReportPrompt } from "./weekly-brand-report.js";

export function registerPrompts(server: McpServer) {
  registerWeeklyBrandReportPrompt(server);
}
