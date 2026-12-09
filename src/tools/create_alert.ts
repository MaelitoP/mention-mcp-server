import { type McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { apiPath, httpStatus, type MentionAPIClient, parseResponse } from "../api-client.js";
import { logInfo } from "../logger.js";
import {
  type Alert,
  AlertIdResponseSchema,
  AlertResponseSchema,
  CreateAlertArgsSchema,
} from "../types.js";
import { alertSettings } from "./alert_settings.js";

function probablyCreatedMessage(reason: string, id?: string | number) {
  return `${reason}\nThe alert was probably created anyway${id === undefined ? "" : `, with id ${id}`}. Do not call create_alert again for it: call list_alerts to find it.`;
}

export function registerCreateAlertTool(server: McpServer, apiClient: MentionAPIClient) {
  server.registerTool(
    "create_alert",
    {
      title: "Create Alert",
      description: `Create an alert and return it as get_alert does. Pass either included_keywords, with the optional required_keywords, excluded_keywords and monitored_website, for a basic alert, or query_string for an advanced alert, not both. The query type is fixed at creation: update_alert cannot change it. query_string syntax: join clauses with AND or OR, with parentheses around a clause that mixes them. A clause is a term (letters and digits, may start with @ or #), a "quoted term" whose words must appear in order, punctuation included (escape " and \\ with \\), or a nested (query). Negate a clause with NOT or a leading - (no space after it). * matches one or more characters and ? exactly one; not every account has wildcards. "a b"~N allows up to N positions between the quoted words, and a NEAR/N b between two terms or quoted terms; N is 1 to 6. Selectors restrict a clause to a field: title:"SpaceX", body:, url:nasa.gov, lang:(en OR fr), source_country:(US OR CA), source:twitter, source_name:, source_username:, influence: (author score, 40 to 100), twitter_followers:1000, has:source_country. Limits: at most 1700 characters and 128 per term; a query cannot be only negative clauses, and an OR cannot contain a negative clause or a lone stop word such as a, and, the.`,
      inputSchema: CreateAlertArgsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      included_keywords,
      required_keywords,
      excluded_keywords,
      monitored_website,
      query_string,
      ...requestData
    }) => {
      const hasBasicFields =
        included_keywords !== undefined ||
        required_keywords !== undefined ||
        excluded_keywords !== undefined ||
        monitored_website !== undefined;

      // Not a .refine: McpServer lists a zod v3 ZodEffects input schema as an object without properties.
      if (query_string !== undefined && hasBasicFields) {
        throw new Error(
          "query_string cannot be combined with included_keywords, required_keywords, excluded_keywords or monitored_website"
        );
      }
      if (query_string === undefined && included_keywords === undefined) {
        throw new Error(
          "Pass included_keywords for a basic alert or query_string for an advanced alert"
        );
      }

      const accountId = await apiClient.getAccountId();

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

      let response: unknown;
      try {
        response = await apiClient.makeRequest(apiPath`/accounts/${accountId}/alerts`, {
          method: "POST",
          body: JSON.stringify({ ...requestData, query }),
        });
      } catch (error) {
        const status = httpStatus(error);
        // A 2xx status here means the API accepted the request but its body is not JSON.
        if (error instanceof Error && status !== undefined && status < 300) {
          return { content: [{ type: "text", text: probablyCreatedMessage(error.message) }] };
        }
        throw error;
      }

      let alert: Alert;
      try {
        alert = parseResponse(AlertResponseSchema, response, "alert").alert;
      } catch (error) {
        if (!(error instanceof ProtocolError)) {
          throw error;
        }
        const id = AlertIdResponseSchema.safeParse(response).data?.alert.id;
        return { content: [{ type: "text", text: probablyCreatedMessage(error.message, id) }] };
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
