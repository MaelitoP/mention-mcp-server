import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MentionAPIClient } from "./api-client.js";
import { registerPrompts } from "./prompts/index.js";
import { registerTools } from "./tools/index.js";

const alertAuthoringInstructions = [
  "Call get_account first. Its groups give the group_id that create_basic_alert and create_advanced_alert require, and advanced_query_access says whether the account can use create_advanced_alert; when it is false, use create_basic_alert.",
  "get_account also lists the language and source codes that alerts accept, and the country codes that update_alert accepts.",
];

const readOnlyAccountInstruction =
  "get_account says whether the plan includes search and statistics, and lists the language, source and country codes that get_alert_stats filters on; search_mentions filters on source and country codes only.";

const listAlertsInstruction =
  "list_alerts returns the alert IDs that the other alert, mention and stats tools take.";

export function createServer(
  apiClient: MentionAPIClient,
  version: string,
  { readOnly }: { readOnly: boolean }
): McpServer {
  const instructions = (
    readOnly
      ? [readOnlyAccountInstruction, listAlertsInstruction]
      : [...alertAuthoringInstructions, listAlertsInstruction]
  ).join("\n");
  const server = new McpServer({ name: "mention-mcp-server", version }, { instructions });
  registerTools(server, apiClient, readOnly);
  registerPrompts(server);
  return server;
}
