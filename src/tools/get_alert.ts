import type { McpServer } from "@modelcontextprotocol/server";
import { apiPath, type MentionAPIClient, parseResponse } from "../api-client.js";
import { logInfo } from "../logger.js";
import { type Alert, AlertResponseSchema, GetAlertArgsSchema } from "../types.js";

function queryFields(query: Alert["query"]) {
  if (query.query_string) {
    return { query_string: query.query_string };
  }
  return {
    included_keywords: query.included_keywords?.length ? query.included_keywords : undefined,
    required_keywords: query.required_keywords?.length ? query.required_keywords : undefined,
    excluded_keywords: query.excluded_keywords?.length ? query.excluded_keywords : undefined,
    monitored_website: query.monitored_website
      ? {
          domain: query.monitored_website.domain,
          block_self: query.monitored_website.block_self || undefined,
        }
      : undefined,
  };
}

export function alertSettings(alert: Alert) {
  return {
    id: alert.id,
    name: alert.name,
    description: alert.description || undefined,
    color: alert.color || undefined,
    group_id: alert.group_id || undefined,
    paused: alert.paused || undefined,
    quota_used: alert.quota_used || undefined,
    query_type: alert.query.type,
    ...queryFields(alert.query),
    languages: alert.languages?.length ? alert.languages : undefined,
    countries: alert.countries?.length ? alert.countries : undefined,
    sources: alert.sources?.length ? alert.sources : undefined,
    blocked_sites: alert.blocked_sites?.length ? alert.blocked_sites : undefined,
  };
}

export function registerGetAlertTool(server: McpServer, apiClient: MentionAPIClient) {
  server.registerTool(
    "get_alert",
    {
      title: "Get Alert",
      description:
        "Get an alert's query and settings: id, name, description, color, group_id, paused, quota_used, query_type (basic or advanced, fixed at creation), included_keywords, required_keywords, excluded_keywords and monitored_website for a basic alert, query_string for an advanced alert, languages, countries, sources and blocked_sites. A field that is missing, empty, false or zero is left out. name, description, color, the three keyword lists, query_string, languages, countries, sources and blocked_sites are the editable settings, named as the parameters that edit them.",
      inputSchema: GetAlertArgsSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ alert_id }) => {
      const accountId = await apiClient.getAccountId();

      const data = parseResponse(
        AlertResponseSchema,
        await apiClient.makeRequest(apiPath`/accounts/${accountId}/alerts/${alert_id}`),
        "alert"
      );

      logInfo("Alert retrieved", { accountId, alertId: alert_id });

      return {
        content: [{ type: "text", text: JSON.stringify(alertSettings(data.alert)) }],
      };
    }
  );
}
