import type { McpServer } from "@modelcontextprotocol/server";
import { type MentionAPIClient, parseResponse } from "../api-client.js";
import { logInfo } from "../logger.js";
import { AccountDetailsResponseSchema, AppDataResponseSchema } from "../types.js";

export function registerGetAccountTool(server: McpServer, apiClient: MentionAPIClient) {
  server.registerTool(
    "get_account",
    {
      title: "Get Account",
      description:
        "Get the account's ID, groups, plan and the codes that alerts accept: account_id; groups, each with id, name and alert_count; advanced_query_access, statistics_access and search_access, whether the plan includes advanced queries, statistics and search; max_alerts, the plan's alert limit; languages and sources, each code mapped to its name; countries, the country codes. A field that is missing or empty is left out.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      // Not getAccountInfo(): its cache would return alert counts from before a create.
      const [rawAccount, rawAppData] = await Promise.all([
        apiClient.makeRequest("/accounts/me"),
        apiClient.makeRequest("/app/data"),
      ]);
      const { account } = parseResponse(AccountDetailsResponseSchema, rawAccount, "account");
      const appData = parseResponse(
        AppDataResponseSchema,
        rawAppData,
        "list of languages, countries and sources"
      );

      const languageEntries = Object.entries(appData.alert_languages ?? {}).map(
        ([code, language]) => [code, language.name] as const
      );
      const visibleSourceEntries = Object.entries(appData.alert_sources ?? {}).flatMap(
        ([code, source]) => (source.hidden ? [] : [[code, source.name] as const])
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
        advanced_query_access: account.subscription.advanced_query_access,
        statistics_access: account.subscription.statistics_access ?? undefined,
        search_access: account.subscription.search_access ?? undefined,
        max_alerts: account.subscription.max_alerts ?? undefined,
        languages: languageEntries.length ? Object.fromEntries(languageEntries) : undefined,
        sources: visibleSourceEntries.length ? Object.fromEntries(visibleSourceEntries) : undefined,
        countries: countries.length ? countries : undefined,
      };

      logInfo("Account retrieved", { accountId: account.id });

      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    }
  );
}
