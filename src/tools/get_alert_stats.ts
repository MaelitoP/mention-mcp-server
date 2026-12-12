import type { McpServer } from "@modelcontextprotocol/server";
import {
  apiPath,
  type MentionApiClient,
  MentionApiError,
  parseResponse,
  safeParseAbortEarly,
} from "../api-client.js";
import { logError, logInfo } from "../logger.js";
import {
  type GetAlertStatsArgs,
  GetAlertStatsArgsSchema,
  MentionsPerIntervalSchema,
  omitInfinity,
  PerIntervalSeriesSchema,
  type StatsResponse,
  StatsResponseSchema,
} from "../types.js";
import { textResult } from "./text_result.js";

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

function widenedRangeEnd(to: string, interval: GetAlertStatsArgs["interval"]): string | undefined {
  const day = new Date(`${to}T00:00:00Z`);
  switch (interval) {
    case "P1D":
      return undefined;
    case "P1W":
      day.setUTCDate(day.getUTCDate() + ((7 - day.getUTCDay()) % 7));
      break;
    case "P1M":
      day.setUTCMonth(day.getUTCMonth() + 1, 0);
      break;
    default: {
      const unreachable: never = interval;
      return unreachable;
    }
  }
  return day.toISOString().slice(0, 10);
}

const TONES_AND_REACH_SERIES = [
  "tones_per_interval",
  "direct_reach_per_interval",
  "cumulative_reach_per_interval",
  "domain_reach_per_interval",
] as const;

function withoutDay<T>(buckets: Record<string, T>, day: string): Record<string, T> {
  return Object.fromEntries(Object.entries(buckets).filter(([key]) => key !== day));
}

// P1W and P1M answers end every series with an empty bucket on the range's last day, which the API
// counts in the avg and min of mentions_per_interval. It is dropped from every series when that
// day's mentions count is 0.
function withoutRangeEndBucket(response: StatsResponse, rangeEnd: string): StatsResponse {
  const copy = {
    ...response,
    stats: Object.fromEntries(
      Object.entries(response.stats).map(([alertId, alertStats]) => [alertId, { ...alertStats }])
    ),
  };
  for (const alertStats of Object.values(copy.stats)) {
    const mentions = safeParseAbortEarly(
      MentionsPerIntervalSchema,
      alertStats.mentions_per_interval
    );
    if (!mentions.success || mentions.data.data[rangeEnd] !== 0) continue;
    const data = withoutDay(mentions.data.data, rangeEnd);
    const counts = Object.values(data);
    const sum = counts.reduce((total, count) => total + count, 0);
    alertStats.mentions_per_interval = {
      ...mentions.data,
      data,
      avg: counts.length === 0 ? 0 : sum / counts.length,
      min: counts.length === 0 ? 0 : Math.min(...counts),
    };
    for (const name of TONES_AND_REACH_SERIES) {
      const series = safeParseAbortEarly(PerIntervalSeriesSchema, alertStats[name]);
      if (!series.success) continue;
      alertStats[name] = { ...series.data, data: withoutDay(series.data.data, rangeEnd) };
    }
  }
  return copy;
}

function parseRequestedStats(
  data: unknown,
  { alerts, endpoint, partial }: { alerts: readonly string[]; endpoint: string; partial: boolean }
) {
  const context = { what: "stats response", endpoint, partial };
  const response = parseResponse(StatsResponseSchema, data, context);
  // The schema has rejected any key that is not an alert id, so the error can name this one.
  const unrequestedAlertId = Object.keys(response.stats).find((key) => !alerts.includes(key));
  if (unrequestedAlertId !== undefined) {
    logError("Unexpected Mention API response", undefined, {
      ...context,
      returnedAlertId: unrequestedAlertId,
    });
    throw new MentionApiError(
      `The Mention API returned statistics for alert ${unrequestedAlertId}, which is not in alerts`
    );
  }
  const missingAlertId = alerts.find((alertId) => !Object.hasOwn(response.stats, alertId));
  if (missingAlertId !== undefined) {
    logError("Unexpected Mention API response", undefined, { ...context, missingAlertId });
    throw new MentionApiError(
      `The Mention API returned no statistics for alert ${missingAlertId}, which is in alerts`
    );
  }
  return response;
}

export function registerGetAlertStatsTool(server: McpServer, apiClient: MentionApiClient) {
  server.registerTool(
    "get_alert_stats",
    {
      title: "Get Alert Stats",
      description:
        "Get mention statistics for one or more alerts per day, week or month. Without from and to, the range is the 7 days ending today in timezone, which P1W and P1M widen to whole weeks or months. stats has an entry per alert id with mentions_per_interval (mentions per interval, keyed by its first day, with avg, max, min and total), tones_total (mentions per tone: -1 negative, 0 neutral, 1 positive), languages_total and sources_total. The interval that contains today is not over: it counts only the mentions found so far, and the avg and min of mentions_per_interval include it like a complete interval. tones_per_interval_stats replaces tones_total with tones_per_interval. reach_per_interval_stats, influencers, country_stats and week_day_stats add what their descriptions say. from and to give the range the statistics cover, and partial: true means they are still being generated, so call again later.",
      inputSchema: GetAlertStatsArgsSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      const timezone = args.timezone ?? "UTC";
      const today = todayIn(timezone);
      const to = args.to?.slice(0, 10) ?? today;
      if (to > today) {
        throw new Error(`to cannot be after today, ${today} in ${timezone}`);
      }
      const from = args.from?.slice(0, 10) ?? sixDaysBefore(to);
      if (from > today) {
        throw new Error(`from cannot be after today, ${today} in ${timezone}`);
      }
      const rangeEnd = widenedRangeEnd(to, args.interval);

      const accountId = await apiClient.getAccountId({ signal: ctx.mcpReq.signal });

      const searchParams = new URLSearchParams();

      for (const alertId of args.alerts) {
        searchParams.append("alerts[]", alertId);
      }
      // The stats endpoint rejects a Z, an offset, or a date-time without fractional seconds.
      searchParams.append("from", `${from}T00:00:00.0`);
      searchParams.append("to", `${to}T23:59:59.0`);
      searchParams.append("interval", args.interval);

      const optionalParams = {
        timezone: args.timezone,
        favorite: args.favorite,
        week_day_stats: args.week_day_stats,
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

      const path = apiPath`/accounts/${accountId}/stats`;
      const endpoint = `${path}?${searchParams}`;

      const body = await apiClient.makeRequest(endpoint, { signal: ctx.mcpReq.signal });
      const partial =
        typeof body === "object" && body !== null && "partial" in body && body.partial === true;
      const response = parseRequestedStats(body, { alerts: args.alerts, endpoint, partial });
      const data = rangeEnd === undefined ? response : withoutRangeEndBucket(response, rangeEnd);

      logInfo("Alert statistics fetched successfully", {
        accountId,
        alertIds: args.alerts,
        endpoint,
        from,
        to,
        partial,
      });

      return textResult(JSON.stringify(data, omitInfinity));
    }
  );
}
