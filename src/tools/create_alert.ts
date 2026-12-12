import type { McpServer } from "@modelcontextprotocol/server";
import {
  apiPath,
  type MentionApiClient,
  MentionApiError,
  MentionApiNoResponseError,
  parseResponse,
} from "../api-client.js";
import { logInfo } from "../logger.js";
import {
  type Alert,
  AlertIdResponseSchema,
  AlertResponseSchema,
  CreateAlertArgsSchema,
} from "../types.js";
import { alertSettings } from "./alert_settings.js";

function probablyCreatedMessage(reason: string, id?: string) {
  return `${reason}\nThe alert was probably created anyway${id === undefined ? "" : `, with id ${id}`}. Do not call create_alert again for it: call list_alerts to find it.`;
}

function mayHaveBeenCreatedMessage(reason: string) {
  return `${reason}\nThe alert may have been created. Call list_alerts to check before calling create_alert again.`;
}

export function registerCreateAlertTool(server: McpServer, apiClient: MentionApiClient) {
  server.registerTool(
    "create_alert",
    {
      title: "Create Alert",
      description: `Create an alert and return it as get_alert does. Pass either included_keywords, with the optional required_keywords, excluded_keywords and monitored_website, for a basic alert, or query_string for an advanced alert, not both. The query type is fixed at creation: update_alert cannot change it. query_string syntax: join clauses with AND or OR, with parentheses around a clause that mixes them. A clause is a term (letters and digits, may start with @ or #), a "quoted term" whose words must appear in order, punctuation included (escape " and \\ with \\), or a nested (query). Negate a clause with NOT or a leading - (no space after it). * matches one or more characters and ? exactly one. "a b"~N allows up to N positions between the quoted words, and a NEAR/N b between two terms or quoted terms; N is 1 to 6. Selectors restrict a clause to a field: title:"SpaceX", body:, url:nasa.gov, lang:(en OR fr), source_country:(US OR CA), source:twitter, source_name:, source_username:, influence: (author score, 40 to 100), twitter_followers:1000, has:source_country. Limits: at most 1700 characters and 128 per term; a query cannot be only negative clauses, and an OR cannot contain a negative clause or a lone stop word such as a, and, the.`,
      inputSchema: CreateAlertArgsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      {
        included_keywords,
        required_keywords,
        excluded_keywords,
        monitored_website,
        query_string,
        ...requestData
      },
      ctx
    ) => {
      const accountId = await apiClient.getAccountId({ signal: ctx.mcpReq.signal });

      const query =
        query_string !== undefined
          ? { type: "advanced", query_string }
          : {
              type: "basic",
              included_keywords,
              required_keywords,
              excluded_keywords,
              monitored_website,
            };

      const endpoint = apiPath`/accounts/${accountId}/alerts`;
      let response: unknown;
      try {
        response = await apiClient.makeRequest(endpoint, {
          method: "POST",
          body: JSON.stringify({ ...requestData, query }),
          signal: ctx.mcpReq.signal,
        });
      } catch (error) {
        if (!(error instanceof MentionApiError)) {
          throw error;
        }
        // No response, or a gateway's 502 or 504: the API may have created the alert.
        if (
          error instanceof MentionApiNoResponseError ||
          error.status === 502 ||
          error.status === 504
        ) {
          throw new Error(mayHaveBeenCreatedMessage(error.message), { cause: error });
        }
        // A 2xx status here means the API accepted the request but its body could not be read.
        if (error.status !== undefined && error.status < 300) {
          return { content: [{ type: "text", text: probablyCreatedMessage(error.message) }] };
        }
        throw error;
      }

      let alert: Alert;
      try {
        alert = parseResponse(AlertResponseSchema, response, { what: "alert", endpoint }).alert;
      } catch (error) {
        const id = AlertIdResponseSchema.safeParse(response).data?.alert.id;
        const reason = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: probablyCreatedMessage(reason, id) }] };
      }

      logInfo("Alert created", {
        accountId,
        alertName: requestData.name,
        alertId: alert.id,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(alertSettings(alert)) }],
      };
    }
  );
}
