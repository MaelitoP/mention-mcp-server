import type { McpServer } from "@modelcontextprotocol/server";
import { apiPath, errorReason, type MentionAPIClient, MentionApiError } from "../api-client.js";
import { logInfo } from "../logger.js";
import { type Alert, UpdateAlertArgsSchema } from "../types.js";
import { parseRequestedAlert } from "./alert_response.js";
import { alertSettings } from "./alert_settings.js";

function messageInsteadOfAlert(response: unknown): string | undefined {
  if (typeof response === "object" && response !== null && "alert" in response) {
    return undefined;
  }
  const reason = errorReason(response);
  return reason ? `The Mention API returned a message instead of the alert: ${reason}` : undefined;
}

function updatedButUnreadableMessage(reason: string) {
  return `${reason}\nThe API accepted the update, so it was probably saved, but the updated alert could not be read; get_alert may fail on it too. Do not repeat this update.`;
}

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
    async (
      {
        alert_id,
        included_keywords,
        required_keywords,
        excluded_keywords,
        query_string,
        ...updateData
      },
      ctx
    ) => {
      const hasKeywords =
        included_keywords !== undefined ||
        required_keywords !== undefined ||
        excluded_keywords !== undefined;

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

      const endpoint = apiPath`/accounts/${accountId}/alerts/${alert_id}`;
      let response: unknown;
      try {
        response = await apiClient.makeRequest(endpoint, {
          method: "PUT",
          body: JSON.stringify(requestBody),
          // Node returns a 3xx as is: following it would re-send the update, or turn a 303 into a GET.
          redirect: "manual",
          signal: ctx.mcpReq.signal,
        });
      } catch (error) {
        if (error instanceof MentionApiError && error.status !== undefined && error.status < 300) {
          return { content: [{ type: "text", text: updatedButUnreadableMessage(error.message) }] };
        }
        throw error;
      }

      let alert: Alert;
      try {
        alert = parseRequestedAlert(response, { alertId: alert_id, endpoint });
      } catch (error) {
        if (!(error instanceof MentionApiError)) {
          throw error;
        }
        const reason = messageInsteadOfAlert(response) ?? error.message;
        return { content: [{ type: "text", text: updatedButUnreadableMessage(reason) }] };
      }

      logInfo("Alert updated", { accountId, alertId: alert_id });

      return {
        content: [{ type: "text", text: JSON.stringify(alertSettings(alert)) }],
      };
    }
  );
}
