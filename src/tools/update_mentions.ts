import type { McpServer } from "@modelcontextprotocol/server";
import { apiPath, type MentionApiClient, MentionApiError, parseResponse } from "../api-client.js";
import { logInfo } from "../logger.js";
import { AlertTagsResponseSchema, UpdateMentionsArgsSchema } from "../types.js";
import { textResult } from "./text_result.js";

async function resolveTagNames(
  apiClient: MentionApiClient,
  {
    accountId,
    alertId,
    names,
    signal,
  }: {
    accountId: string;
    alertId: string;
    names: string[];
    signal: AbortSignal;
  }
) {
  if (names.length === 0) {
    return [];
  }
  const endpoint = apiPath`/accounts/${accountId}/alerts/${alertId}/tags`;
  const response = await apiClient.makeRequest(endpoint, { signal });
  const { tags } = parseResponse(AlertTagsResponseSchema, response, {
    what: "tag list",
    endpoint,
  });
  const unknownNames = names.filter((name) => !tags.some((tag) => tag.name === name));
  if (unknownNames.length > 0) {
    throw new Error(
      `Alert ${alertId} has no tag named ${unknownNames.map((name) => JSON.stringify(name)).join(", ")}. update_mentions gives mentions only tags the alert already has. No mention was changed.`
    );
  }
  return tags.filter((tag) => names.includes(tag.name)).map(({ id }) => ({ id }));
}

function acceptedByApi(error: unknown): boolean {
  return error instanceof MentionApiError && error.status !== undefined && error.status < 300;
}

export function registerUpdateMentionsTool(server: McpServer, apiClient: MentionApiClient) {
  server.registerTool(
    "update_mentions",
    {
      title: "Update Mentions",
      description:
        "Triage mentions of one alert: set read, favorite, folder, tone or tags on each mention in mention_ids, ids from search_mentions. A field left out keeps each mention's value. The mentions are updated one at a time, in order, and the call stops at the first that fails. The result gives updated, the ids changed; after a failure it is an error that also gives failed, the id that failed with its error, and not_sent, the ids after it, which were not changed. A failed mention whose error is a timeout, a network failure or HTTP 502 or 504 may have changed anyway. An error without updated, such as an unknown tag name, changed no mention, but a call that ends without any result, as when the client stops waiting, may have changed some. Repeating an update is safe: it sets the same values.",
      inputSchema: UpdateMentionsArgsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ alert_id, mention_ids, tags, ...fields }, ctx) => {
      const { signal } = ctx.mcpReq;
      const accountId = await apiClient.getAccountId({ signal });
      const tagRefs =
        tags === undefined
          ? undefined
          : await resolveTagNames(apiClient, { accountId, alertId: alert_id, names: tags, signal });
      const body = JSON.stringify({ ...fields, tags: tagRefs });

      const updated: string[] = [];
      let failed: { id: string; error: string } | undefined;
      for (const mentionId of mention_ids) {
        try {
          await apiClient.makeRequest(
            apiPath`/accounts/${accountId}/alerts/${alert_id}/mentions/${mentionId}`,
            { method: "PUT", body, signal }
          );
        } catch (error) {
          if (!acceptedByApi(error)) {
            failed = {
              id: mentionId,
              error: error instanceof Error ? error.message : String(error),
            };
            break;
          }
        }
        updated.push(mentionId);
      }

      logInfo("Mentions updated", { accountId, alertId: alert_id, count: updated.length });

      if (failed === undefined) {
        return textResult(JSON.stringify({ updated }));
      }
      const notSent = mention_ids.slice(updated.length + 1);
      return {
        ...textResult(JSON.stringify({ updated, failed, not_sent: notSent })),
        isError: true,
      };
    }
  );
}
