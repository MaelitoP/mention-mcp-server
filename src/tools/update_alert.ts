import type { McpServer } from "@modelcontextprotocol/server";
import { apiPath, errorReason, type MentionApiClient, MentionApiError } from "../api-client.js";
import { logInfo } from "../logger.js";
import { type Alert, UpdateAlertArgsSchema } from "../types.js";
import { parseRequestedAlert } from "./alert_response.js";
import { alertSettings } from "./alert_settings.js";
import { textResult } from "./text_result.js";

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

async function dryRun(
  apiClient: MentionApiClient,
  endpoint: string,
  { body, alertId, signal }: { body: string; alertId: string; signal: AbortSignal }
): Promise<Alert> {
  const dryRunEndpoint = `${endpoint}?validate_only=true`;
  const response = await apiClient.makeRequest(dryRunEndpoint, { method: "PUT", body, signal });
  try {
    return parseRequestedAlert(response, { alertId, endpoint: dryRunEndpoint });
  } catch (error) {
    const reason = messageInsteadOfAlert(response);
    if (reason === undefined) {
      throw error;
    }
    throw new Error(reason, { cause: error });
  }
}

export function registerUpdateAlertTool(server: McpServer, apiClient: MentionApiClient) {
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
        dry_run,
        ...updateData
      },
      ctx
    ) => {
      const hasKeywords =
        included_keywords !== undefined ||
        required_keywords !== undefined ||
        excluded_keywords !== undefined;

      const accountId = await apiClient.getAccountId({ signal: ctx.mcpReq.signal });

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
      const body = JSON.stringify(requestBody);

      if (dry_run) {
        const alert = await dryRun(apiClient, endpoint, {
          body,
          alertId: alert_id,
          signal: ctx.mcpReq.signal,
        });
        logInfo("Alert update dry run", { accountId, alertId: alert_id });
        return textResult(
          "Dry run: nothing was saved. This is the alert as update_alert would leave it.",
          JSON.stringify(alertSettings(alert))
        );
      }

      let response: unknown;
      try {
        response = await apiClient.makeRequest(endpoint, {
          method: "PUT",
          body,
          signal: ctx.mcpReq.signal,
        });
      } catch (error) {
        if (error instanceof MentionApiError && error.status !== undefined && error.status < 300) {
          return textResult(updatedButUnreadableMessage(error.message));
        }
        throw error;
      }

      let alert: Alert;
      try {
        alert = parseRequestedAlert(response, { alertId: alert_id, endpoint });
      } catch (error) {
        const reason =
          messageInsteadOfAlert(response) ??
          (error instanceof Error ? error.message : String(error));
        return textResult(updatedButUnreadableMessage(reason));
      }

      logInfo("Alert updated", { accountId, alertId: alert_id });

      return textResult(JSON.stringify(alertSettings(alert)));
    }
  );
}
