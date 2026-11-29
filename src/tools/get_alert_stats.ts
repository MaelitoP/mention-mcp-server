import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MentionAPIClient } from "../api-client.js";
import { logInfo } from "../logger.js";
import { GetAlertStatsArgsSchema } from "../types.js";

function todayIn(timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function sixDaysBefore(day: string): string {
  return new Date(Date.parse(day) - 6 * 86_400_000).toISOString().slice(0, 10);
}

export function registerGetAlertStatsTool(server: McpServer, apiClient: MentionAPIClient) {
  server.registerTool(
    "get_alert_stats",
    {
      title: "Get Alert Stats",
      description:
        "Get mention statistics for one or more alerts per day, week or month. Without from and to, the range is the 7 days ending today in timezone, which P1W and P1M widen to whole weeks or months. stats has an entry per alert ID with mentions_per_interval (mentions per interval, keyed by its first day, with avg, max, min and total), tones_total (mentions per tone: -1 negative, 0 neutral, 1 positive), languages_total and sources_total; tones_per_interval_stats, reach_per_interval_stats, influencers, country_stats, week_day_stats and week_day_by_hour_stats add what their descriptions say. from and to give the range the statistics cover, and partial: true means they are still being generated, so call again later.",
      inputSchema: GetAlertStatsArgsSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      // Not a .refine: McpServer lists a zod v3 ZodEffects input schema as an object without properties.
      if (args.week_day_stats === true && args.week_day_by_hour_stats === true) {
        throw new Error("week_day_stats cannot be combined with week_day_by_hour_stats");
      }
      const to = args.to ?? `${todayIn(args.timezone ?? "UTC")}T23:59:59.0`;
      const from = args.from ?? `${sixDaysBefore(to.slice(0, 10))}T00:00:00.0`;

      const accountId = await apiClient.getAccountId();

      const searchParams = new URLSearchParams();

      for (const alertId of args.alerts) {
        searchParams.append("alerts[]", alertId);
      }
      searchParams.append("from", from);
      searchParams.append("to", to);
      searchParams.append("interval", args.interval);

      const optionalParams = {
        timezone: args.timezone,
        favorite: args.favorite,
        week_day_stats: args.week_day_stats,
        week_day_by_hour_stats: args.week_day_by_hour_stats,
        influencers: args.influencers,
        tones_per_interval_stats: args.tones_per_interval_stats,
        reach_per_interval_stats: args.reach_per_interval_stats,
        "author_influence.score": args["author_influence.score"],
      };

      for (const [key, value] of Object.entries(optionalParams)) {
        if (value !== undefined && value !== null) {
          searchParams.append(key, String(value));
        }
      }

      const arrayParams = {
        "tones[]": args.tones,
        "languages[]": args.languages,
        "sources[]": args.sources,
        "countries[]": args.countries,
        "tags[]": args.tags,
      };

      for (const [key, values] of Object.entries(arrayParams)) {
        if (values && Array.isArray(values)) {
          for (const value of values) {
            searchParams.append(key, String(value));
          }
        }
      }

      if (args.country_stats !== undefined) {
        if (typeof args.country_stats === "boolean") {
          searchParams.append("country_stats", args.country_stats ? "10" : "0");
        } else {
          searchParams.append("country_stats", String(args.country_stats));
        }
      }

      const queryString = searchParams.toString();
      const endpoint = `/accounts/${accountId}/stats${queryString ? `?${queryString}` : ""}`;

      const data = await apiClient.makeRequest(endpoint);

      logInfo("Alert statistics fetched successfully", {
        accountId,
        alertIds: args.alerts,
        endpoint,
        from,
        to,
        partial: (data as { partial?: boolean })?.partial || false,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(data) }],
      };
    }
  );
}
