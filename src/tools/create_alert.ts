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
  type UnsavedAlert,
  UnsavedAlertResponseSchema,
} from "../types.js";
import { alertSettings, unsavedAlertSettings } from "./alert_settings.js";
import { textResult } from "./text_result.js";

function probablyCreatedMessage(reason: string, id?: string) {
  return `${reason}\nThe alert was probably created anyway${id === undefined ? "" : `, with id ${id}`}. Do not call create_alert again for it: call list_alerts to find it.`;
}

function mayHaveBeenCreatedMessage(reason: string) {
  return `${reason}\nThe alert may have been created. Call list_alerts to check before calling create_alert again.`;
}

function hasAlertId(response: unknown): boolean {
  return (
    typeof response === "object" &&
    response !== null &&
    "alert" in response &&
    typeof response.alert === "object" &&
    response.alert !== null &&
    "id" in response.alert &&
    response.alert.id !== undefined &&
    response.alert.id !== null
  );
}

async function dryRun(
  apiClient: MentionApiClient,
  endpoint: string,
  { body, signal }: { body: string; signal: AbortSignal }
): Promise<UnsavedAlert> {
  const dryRunEndpoint = `${endpoint}?validate_only=true`;
  let response: unknown;
  try {
    response = await apiClient.makeRequest(dryRunEndpoint, { method: "POST", body, signal });
  } catch (error) {
    if (error instanceof MentionApiError && error.status === 500) {
      throw new Error(
        `${error.message}\nNothing was created. On a dry run, the Mention API has so far answered an alert without errors with HTTP 500 instead of returning it, and an alert with errors with HTTP 400 and the errors.`,
        { cause: error }
      );
    }
    throw error;
  }
  if (hasAlertId(response)) {
    throw new Error(
      mayHaveBeenCreatedMessage("The Mention API answered the dry run with an alert that has an id")
    );
  }
  return parseResponse(UnsavedAlertResponseSchema, response, {
    what: "alert",
    endpoint: dryRunEndpoint,
  }).alert;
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
        dry_run,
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
      const body = JSON.stringify({ ...requestData, query });

      if (dry_run) {
        const alert = await dryRun(apiClient, endpoint, { body, signal: ctx.mcpReq.signal });
        logInfo("Alert creation dry run", { accountId, alertName: requestData.name });
        return textResult(
          "Dry run: nothing was created. This is the alert as create_alert would create it.",
          JSON.stringify(unsavedAlertSettings(alert))
        );
      }

      let response: unknown;
      try {
        response = await apiClient.makeRequest(endpoint, {
          method: "POST",
          body,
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
          return textResult(probablyCreatedMessage(error.message));
        }
        throw error;
      }

      let alert: Alert;
      try {
        alert = parseResponse(AlertResponseSchema, response, { what: "alert", endpoint }).alert;
      } catch (error) {
        const id = AlertIdResponseSchema.safeParse(response).data?.alert.id;
        const reason = error instanceof Error ? error.message : String(error);
        return textResult(probablyCreatedMessage(reason, id));
      }

      logInfo("Alert created", {
        accountId,
        alertName: requestData.name,
        alertId: alert.id,
      });

      return textResult(JSON.stringify(alertSettings(alert)));
    }
  );
}
