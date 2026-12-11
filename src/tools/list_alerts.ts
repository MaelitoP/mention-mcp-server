import type { McpServer } from "@modelcontextprotocol/server";
import { apiPath, type MentionAPIClient, MentionApiError, parseResponse } from "../api-client.js";
import { logInfo } from "../logger.js";
import { type Alert, AlertsResponseSchema, ListAlertsArgsSchema } from "../types.js";

const MAX_QUERY_SUMMARY_LENGTH = 100;

function formatKeyword(keyword: string) {
  const collapsed = keyword.replace(/\s+/g, " ");
  return /, |[;"]/.test(collapsed) ? JSON.stringify(collapsed) : collapsed;
}

function keywordClause(label: string, words: string[] | null | undefined) {
  return words?.length ? `${label}: ${words.map(formatKeyword).join(", ")}` : undefined;
}

function querySummary(query: Alert["query"]) {
  const full =
    query.query_string ||
    [
      keywordClause("included", query.included_keywords),
      keywordClause("required", query.required_keywords),
      keywordClause("excluded", query.excluded_keywords),
    ]
      .filter((clause) => clause !== undefined)
      .join("; ");
  const chars = Array.from(full.replace(/\s+/g, " ").trim());
  if (chars.length <= MAX_QUERY_SUMMARY_LENGTH) {
    return chars.join("") || undefined;
  }
  return `${chars.slice(0, MAX_QUERY_SUMMARY_LENGTH - 1).join("")}…`;
}

function compactAlert(alert: Alert) {
  return {
    id: alert.id,
    name: alert.name,
    group_id: alert.group_id || undefined,
    paused: alert.paused || undefined,
    query: querySummary(alert.query),
    sources: alert.sources?.length ? alert.sources : undefined,
    languages: alert.languages?.length ? alert.languages : undefined,
    quota_used: alert.quota_used || undefined,
  };
}

async function fetchAlerts(
  apiClient: MentionAPIClient,
  endpoint: string,
  { cursor, signal }: { cursor: string | undefined; signal: AbortSignal }
) {
  try {
    return await apiClient.makeRequest(endpoint, { signal });
  } catch (error) {
    if (cursor && error instanceof MentionApiError && error.status === 500) {
      throw new Error(
        `${error.message}\nThe cursor may be invalid or expired: call list_alerts without cursor to start again from the first page.`,
        { cause: error }
      );
    }
    throw error;
  }
}

export function registerListAlertsTool(server: McpServer, apiClient: MentionAPIClient) {
  server.registerTool(
    "list_alerts",
    {
      title: "List Alerts",
      description: `List the account's alerts. Each alert has id, name, group_id, paused, query, sources, languages and quota_used; a field that is missing, empty, false or zero is left out. query is a one-line summary cut at ${MAX_QUERY_SUMMARY_LENGTH} characters: an advanced alert's query string, or a basic alert's included, required and excluded keywords. get_alert returns an alert's untruncated query and its settings. When the result has a cursor, more alerts remain: pass it back as cursor, with the same limit if one was given, to get the following page.`,
      inputSchema: ListAlertsArgsSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ limit, cursor }, ctx) => {
      const accountId = await apiClient.getAccountId();

      const queryParams = new URLSearchParams();
      if (limit) queryParams.append("limit", limit.toString());
      if (cursor) queryParams.append("cursor", cursor);

      const path = apiPath`/accounts/${accountId}/alerts`;
      const endpoint = queryParams.size ? `${path}?${queryParams}` : path;
      const data = parseResponse(
        AlertsResponseSchema,
        await fetchAlerts(apiClient, endpoint, { cursor, signal: ctx.mcpReq.signal }),
        "alert list"
      );

      logInfo("Alerts listed", { accountId, limit, cursor });

      const result = {
        alerts: data.alerts.map(compactAlert),
        cursor: data._links?.more?.params.cursor,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    }
  );
}
