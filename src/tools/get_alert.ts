import type { McpServer } from "@modelcontextprotocol/server";
import { apiPath, type MentionApiClient } from "../api-client.js";
import { logInfo } from "../logger.js";
import { GetAlertArgsSchema } from "../types.js";
import { parseRequestedAlert } from "./alert_response.js";
import { alertSettings, MAX_LISTED_PAGES_PER_NETWORK } from "./alert_settings.js";
import { textResult } from "./text_result.js";

export function registerGetAlertTool(server: McpServer, apiClient: MentionApiClient) {
  server.registerTool(
    "get_alert",
    {
      title: "Get Alert",
      description: `Get an alert's query and settings: id, name, description, color, group_id, paused, quota_used, query_type (basic or advanced, fixed at creation), included_keywords, required_keywords, excluded_keywords and monitored_website for a basic alert, query_string for an advanced alert, languages, countries, sources, blocked_sites and monitored_pages. monitored_pages lists the social pages the alert monitors, each as "network: page name", or "network: page URL" for a page without a name, followed by " (Mention marks this page as not valid)" when the Mention API marks it so; network is facebook, twitter, instagram or linkedin. A network with more than ${MAX_LISTED_PAGES_PER_NETWORK} pages lists its first ${MAX_LISTED_PAGES_PER_NETWORK}, then one entry such as "facebook: and 5 more" with the number of the others. A field that is missing, empty, false or zero is left out. name, description, color, the three keyword lists, query_string, languages, countries, sources and blocked_sites are the editable settings, named as the parameters that edit them; update_alert cannot change monitored_pages.`,
      inputSchema: GetAlertArgsSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ alert_id }, ctx) => {
      const accountId = await apiClient.getAccountId({ signal: ctx.mcpReq.signal });

      const endpoint = apiPath`/accounts/${accountId}/alerts/${alert_id}`;
      const alert = parseRequestedAlert(
        await apiClient.makeRequest(endpoint, { signal: ctx.mcpReq.signal }),
        { alertId: alert_id, endpoint }
      );

      logInfo("Alert retrieved", { accountId, alertId: alert_id });

      return textResult(JSON.stringify(alertSettings(alert)));
    }
  );
}
