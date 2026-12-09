import type { McpServer } from "@modelcontextprotocol/server";
import { apiPath, type MentionAPIClient, parseResponse } from "../api-client.js";
import { logInfo } from "../logger.js";
import { AlertResponseSchema, UpdateAlertArgsSchema } from "../types.js";
import { alertSettings } from "./alert_settings.js";

export function registerUpdateAlertTool(server: McpServer, apiClient: MentionAPIClient) {
  server.registerTool(
    "update_alert",
    {
      title: "Update Alert",
      description:
        "Update an existing alert with new criteria or settings and return it as get_alert does; a field the update empties is left out. An alert's query type is fixed at creation: included_keywords, required_keywords and excluded_keywords apply only to basic alerts, and query_string only to advanced alerts. Sending a field of the other type rejects the whole update; to change the query type, create a new alert with create_alert.",
      inputSchema: UpdateAlertArgsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({
      alert_id,
      included_keywords,
      required_keywords,
      excluded_keywords,
      query_string,
      ...updateData
    }) => {
      const hasKeywords =
        included_keywords !== undefined ||
        required_keywords !== undefined ||
        excluded_keywords !== undefined;

      // Not a .refine: McpServer lists a zod v3 ZodEffects input schema as an object without properties.
      if (query_string !== undefined && hasKeywords) {
        throw new Error(
          "query_string cannot be combined with included_keywords, required_keywords or excluded_keywords"
        );
      }

      const accountId = await apiClient.getAccountId();

      const requestBody: Record<string, unknown> = { ...updateData };

      if (query_string !== undefined) {
        requestBody.query = {
          type: "advanced",
          query_string,
        };
      } else if (hasKeywords) {
        requestBody.query = {
          type: "basic",
          included_keywords,
          required_keywords,
          excluded_keywords,
        };
      }

      const data = parseResponse(
        AlertResponseSchema,
        await apiClient.makeRequest(apiPath`/accounts/${accountId}/alerts/${alert_id}`, {
          method: "PUT",
          body: JSON.stringify(requestBody),
        }),
        "alert"
      );

      logInfo("Alert updated", { accountId, alertId: alert_id });

      return {
        content: [{ type: "text", text: JSON.stringify(alertSettings(data.alert)) }],
      };
    }
  );
}
