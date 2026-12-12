import type { McpServer } from "@modelcontextprotocol/server";
import { apiPath, type MentionApiClient } from "../api-client.js";
import { logInfo } from "../logger.js";
import { SetAlertPausedArgsSchema } from "../types.js";
import { textResult } from "./text_result.js";

export function registerSetAlertPausedTool(server: McpServer, apiClient: MentionApiClient) {
  server.registerTool(
    "set_alert_paused",
    {
      title: "Set Alert Paused",
      description:
        "Pause monitoring for an alert with paused true, or resume it with paused false. list_alerts and get_alert show whether an alert is paused.",
      inputSchema: SetAlertPausedArgsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ alert_id, paused }, ctx) => {
      const accountId = await apiClient.getAccountId({ signal: ctx.mcpReq.signal });
      const action = paused ? "pause" : "unpause";
      const state = paused ? "paused" : "unpaused";

      await apiClient.makeRequest(apiPath`/accounts/${accountId}/alerts/${alert_id}/${action}`, {
        method: "POST",
        signal: ctx.mcpReq.signal,
      });

      logInfo(`Alert ${state}`, { accountId, alertId: alert_id });

      return textResult(`Alert ${alert_id} ${state}.`);
    }
  );
}
