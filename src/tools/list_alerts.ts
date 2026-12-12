import type { McpServer } from "@modelcontextprotocol/server";
import {
  apiPath,
  type MentionApiClient,
  MentionApiError,
  MentionApiResponseTooLargeError,
  parseResponse,
  safeParseAbortEarly,
  withFirstIssuePath,
} from "../api-client.js";
import { logInfo, logWarn } from "../logger.js";
import {
  AlertsResponseSchema,
  idForLog,
  ListAlertsArgsSchema,
  type ListedAlert,
  ListedAlertSchema,
} from "../types.js";
import { textResult } from "./text_result.js";

const MAX_QUERY_SUMMARY_LENGTH = 100;
const MAX_NAMED_LEFT_OUT_ALERTS = 10;

function formatKeyword(keyword: string) {
  const collapsed = keyword.replace(/\s+/g, " ");
  return /, |[;"]/.test(collapsed) ? JSON.stringify(collapsed) : collapsed;
}

function keywordClause(label: string, words: string[] | null | undefined) {
  return words?.length ? `${label}: ${words.map(formatKeyword).join(", ")}` : undefined;
}

function querySummary(query: ListedAlert["query"]) {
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

function compactAlert(alert: ListedAlert) {
  return {
    id: alert.id,
    name: alert.name || undefined,
    group_id: alert.group_id || undefined,
    paused: alert.paused || undefined,
    query: querySummary(alert.query),
    sources: alert.sources?.length ? alert.sources : undefined,
    languages: alert.languages?.length ? alert.languages : undefined,
    quota_used: alert.quota_used || undefined,
  };
}

function parseAlerts(items: unknown[]) {
  const alerts: ListedAlert[] = [];
  const named: string[] = [];
  for (const [index, item] of items.entries()) {
    const result = safeParseAbortEarly(ListedAlertSchema, item);
    if (result.success) {
      alerts.push(result.data);
      continue;
    }
    if (named.length === MAX_NAMED_LEFT_OUT_ALERTS) {
      continue;
    }
    const rawId = typeof item === "object" && item !== null && "id" in item ? item.id : undefined;
    const id = ListedAlertSchema.shape.id.safeParse(rawId).data;
    const label =
      id === undefined
        ? `the alert at position ${index + 1} on this page of the Mention API response`
        : `alert ${id}`;
    logWarn("Unexpected alert in a Mention API alert list", result.error.issues, {
      alert: label,
      id: idForLog(rawId),
    });
    named.push(withFirstIssuePath(label, result.error));
  }
  const others = items.length - alerts.length - named.length;
  if (others > 0) {
    logWarn("More unexpected alerts in a Mention API alert list", undefined, { count: others });
  }
  return { alerts, named, others };
}

async function fetchAlerts(
  apiClient: MentionApiClient,
  endpoint: string,
  {
    limit,
    cursor,
    signal,
  }: { limit: number | undefined; cursor: string | undefined; signal: AbortSignal }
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
    if (error instanceof MentionApiResponseTooLargeError && (limit === undefined || limit > 1)) {
      const limitAdvice = limit === undefined ? "a limit such as 10" : `a limit below ${limit}`;
      const cursorAdvice = cursor
        ? " and without cursor, which starts again from the first page"
        : "";
      throw new Error(
        `${error.message}\nCall list_alerts again with ${limitAdvice}${cursorAdvice}: fewer alerts per page make a smaller response.`,
        { cause: error }
      );
    }
    throw error;
  }
}

export function registerListAlertsTool(server: McpServer, apiClient: MentionApiClient) {
  server.registerTool(
    "list_alerts",
    {
      title: "List Alerts",
      description: `List the account's alerts. Each alert has id, name, group_id, paused, query, sources, languages and quota_used; a field that is missing, empty, false or zero is left out. query is a one-line summary cut at ${MAX_QUERY_SUMMARY_LENGTH} characters: an advanced alert's query string, or a basic alert's included, required and excluded keywords. get_alert returns an alert's untruncated query and its settings. An alert that the Mention API returns in an unexpected shape is left out and named in a note before the result, by id or by its position on that page of the Mention API response; get_alert fails on it too. After the first ${MAX_NAMED_LEFT_OUT_ALERTS}, the note gives only the number of the other alerts left out. When the result has a cursor, more alerts remain: pass it back as cursor, with the same limit if one was given, to get the following page.`,
      inputSchema: ListAlertsArgsSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ limit, cursor }, ctx) => {
      const accountId = await apiClient.getAccountId({ signal: ctx.mcpReq.signal });

      const queryParams = new URLSearchParams();
      if (limit) queryParams.append("limit", limit.toString());
      if (cursor) queryParams.append("cursor", cursor);

      const path = apiPath`/accounts/${accountId}/alerts`;
      const endpoint = queryParams.size ? `${path}?${queryParams}` : path;
      const data = parseResponse(
        AlertsResponseSchema,
        await fetchAlerts(apiClient, endpoint, { limit, cursor, signal: ctx.mcpReq.signal }),
        { what: "alert list", endpoint }
      );

      const { alerts, named, others } = parseAlerts(data.alerts);
      const leftOut = others > 0 ? [...named, `and ${others} more`] : named;

      logInfo("Alerts listed", {
        accountId,
        limit,
        cursor,
        count: alerts.length,
        leftOut: named.length + others,
      });

      const result = {
        alerts: alerts.map(compactAlert),
        cursor: data._links?.more?.params.cursor || undefined,
      };
      return textResult(
        ...(leftOut.length > 0
          ? [
              `Left out of alerts because of an unexpected shape in the Mention API response: ${leftOut.join(", ")}.`,
            ]
          : []),
        JSON.stringify(result)
      );
    }
  );
}
