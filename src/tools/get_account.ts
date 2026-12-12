import type { McpServer } from "@modelcontextprotocol/server";
import { type MentionApiClient, parseResponse } from "../api-client.js";
import { logInfo } from "../logger.js";
import { AccountDetailsResponseSchema, AppDataResponseSchema } from "../types.js";
import { textResult } from "./text_result.js";

// /app/data marks these hidden, yet alerts accept them; reviews, also hidden, is dropped from an alert's sources.
const HIDDEN_SOURCES_ALERTS_ACCEPT: ReadonlySet<string> = new Set([
  "youtube",
  "tiktok",
  "pinterest",
  "radio",
  "tv",
  "linkedin",
]);

export function registerGetAccountTool(server: McpServer, apiClient: MentionApiClient) {
  server.registerTool(
    "get_account",
    {
      title: "Get Account",
      description:
        "Get the account's ID, groups, plan limits and the codes that alerts accept: account_id; groups, each with id, name and alert_count; max_alerts, the plan's alert limit; max_languages_per_alert, how many languages an alert can have; languages and sources, each code mapped to its name; countries, the country codes. A field that is missing or empty is left out; a limit left out is unknown, not unlimited.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (ctx) => {
      const { signal } = ctx.mcpReq;
      const accountEndpoint = "/accounts/me";
      const appDataEndpoint = "/app/data";
      const [rawAccount, rawAppData] = await Promise.all([
        apiClient.makeRequest(accountEndpoint, { signal }),
        apiClient.makeRequest(appDataEndpoint, { signal }),
      ]);
      const { account } = parseResponse(AccountDetailsResponseSchema, rawAccount, {
        what: "account",
        endpoint: accountEndpoint,
      });
      const appData = parseResponse(AppDataResponseSchema, rawAppData, {
        what: "list of languages, sources and countries",
        endpoint: appDataEndpoint,
      });
      apiClient.cacheAccountId(account.id);

      const languageEntries = Object.entries(appData.alert_languages ?? {}).map(
        ([code, language]) => [code, language.name] as const
      );
      const sourceEntries = Object.entries(appData.alert_sources ?? {}).flatMap(([code, source]) =>
        source.hidden && !HIDDEN_SOURCES_ALERTS_ACCEPT.has(code)
          ? []
          : [[code, source.name] as const]
      );
      const countries = Object.keys(appData.alert_countries ?? {});

      const result = {
        account_id: account.id,
        groups: account.groups?.length
          ? account.groups.map((group) => ({
              id: group.id,
              name: group.name,
              alert_count: group.number_of_alerts ?? undefined,
            }))
          : undefined,
        max_alerts: account.subscription?.max_alerts ?? undefined,
        max_languages_per_alert: account.subscription?.max_languages_per_alert ?? undefined,
        languages: languageEntries.length ? Object.fromEntries(languageEntries) : undefined,
        sources: sourceEntries.length ? Object.fromEntries(sourceEntries) : undefined,
        countries: countries.length ? countries : undefined,
      };

      logInfo("Account retrieved", { accountId: account.id });

      return textResult(JSON.stringify(result));
    }
  );
}
