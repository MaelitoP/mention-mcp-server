import type { McpServer } from "@modelcontextprotocol/server";
import type { MentionApiClient } from "../api-client.js";
import { registerCreateAlertTool } from "./create_alert.js";
import { registerGetAccountTool } from "./get_account.js";
import { registerGetAlertTool } from "./get_alert.js";
import { registerGetAlertStatsTool } from "./get_alert_stats.js";
import { registerListAlertsTool } from "./list_alerts.js";
import { registerSearchMentionsTool } from "./search_mentions.js";
import { registerSetAlertPausedTool } from "./set_alert_paused.js";
import { registerUpdateAlertTool } from "./update_alert.js";
import { registerUpdateMentionsTool } from "./update_mentions.js";

export function registerTools(server: McpServer, apiClient: MentionApiClient, readOnly: boolean) {
  registerGetAccountTool(server, apiClient);
  registerListAlertsTool(server, apiClient);
  registerGetAlertTool(server, apiClient);
  if (!readOnly) {
    registerCreateAlertTool(server, apiClient);
    registerUpdateAlertTool(server, apiClient);
    registerSetAlertPausedTool(server, apiClient);
    registerUpdateMentionsTool(server, apiClient);
  }
  registerSearchMentionsTool(server, apiClient);
  registerGetAlertStatsTool(server, apiClient);
}
